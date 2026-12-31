// Session manager on the provider without a model: catalog, sessions, input, approvals, resume, chat delivery.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, openSync, ftruncateSync, closeSync } from 'node:fs';
import path from 'node:path';
import { openManager } from '../../src/editor/manager.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { core } from '../../src/editor/chat-bridge.mjs';
import { openChat, send, reply, snapshot } from '../../src/core/chat.mjs';
import { read } from '../../src/core/delivery.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const until = async (check, what, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

/** A manager on a scratch data directory with one project of two folders. */
async function setup(t, { step = 3, driver = fakeDriver({ step }), home = null } = {}) {
  const root = home ? path.dirname(home) : scratch('achat-editor');
  if (!home) t.after(() => cleanup(root));
  const dataDir = home ?? path.join(root, 'editor data');
  const manager = await openManager({ home: dataDir, language: 'ru', drivers: { fake: driver }, pollMs: 25 });
  t.after(() => manager.close({ stopAgents: true }).catch(() => {}));
  const seen = [];
  manager.events.on('event', event => seen.push(event));
  const folders = [path.join(root, 'repo one'), path.join(root, 'repo two')];
  for (const dir of folders) mkdirSync(dir, { recursive: true });
  const stateOf = (chatId, agentId) => manager.snapshot().chats.find(c => c.id === chatId).agents.find(a => a.id === agentId).state;
  const idle = (chatId, agentId) => until(() => stateOf(chatId, agentId) === 'idle', `${agentId} idle`);
  const log = (chatId, agentId) => manager.history(chatId, agentId, { limit: 10000 }).events;
  const texts = (chatId, agentId) => log(chatId, agentId).filter(e => e.type === 'text').map(e => e.data.text);
  return { manager, root, home: dataDir, folders, seen, driver, stateOf, idle, log, texts };
}

const team = (extra = {}) => [
  { id: 'worker', name: 'Исполнитель', provider: 'fake', model: 'small', prompt: '' },
  { id: 'lead', name: 'Координатор', provider: 'fake', model: 'large', effort: 'high', prompt: 'Веди команду.', coordinator: true, ...extra },
];

test('only new sessions receive a single-line title made from the three display names', async t => {
  const driver = fakeDriver(), original = driver.open, launches = [];
  driver.open = (options, emit) => {
    launches.push(options);
    return original(options, emit);
  };
  const { manager, folders } = await setup(t, { driver });
  const project = manager.saveProject({ name: 'Демо\nпроект', paths: folders });
  const { id } = await manager.createChat({ projectId: project.id, name: 'Общий чат', agents: team({ name: 'Тест автора', prompt: '' }) });
  await manager.startChat(id);
  assert.deepEqual(launches.map(o => o.sessionTitle).sort(), [
    '[AC]Демо проект-Общий чат-Исполнитель', '[AC]Демо проект-Общий чат-Тест автора',
  ]);
  await manager.stopChat(id);
  await manager.startChat(id);
  assert.equal(launches.length, 4);
  assert.ok(launches.slice(2).every(o => o.resume && !o.sessionTitle));
});

test('sound cues require a new request or the matching completion, with separate installation preferences', async t => {
  const { manager, folders, home, log } = await setup(t);
  const project = manager.saveProject({ name: 'Sounds', paths: folders });
  const { id } = await manager.createChat({ projectId: project.id, name: 'Sounds', agents: team({ prompt: '' }) });
  await manager.startChat(id);
  const live = manager.agentRuntime(id, 'lead'), chat = manager.chat(id), agent = manager.agent(chat, 'lead');
  const event = (type, data) => manager.onDriver(chat, agent, live.session, type, data);
  const sounds = [];
  manager.events.on('sound', kind => sounds.push(kind));
  const question = { nativeId: 'q', fields: [{ prompt: 'Choose', options: [{ label: 'One' }] }] };
  event('question', question);
  event('turn-started', { turnId: 't1' });
  event('text', { channel: 'answer', itemId: 'a', delta: 'Is that OK?' });
  manager.onDriver(chat, agent, {}, 'question', question);
  assert.deepEqual(sounds, []);
  event('question', question);
  event('question', question);
  event('approval', { approvalId: 'a', title: 'Allow?' });
  event('approval', { approvalId: 'a', title: 'Allow?' });
  assert.deepEqual(sounds, ['attention', 'attention']);
  event('turn-completed', { turnId: 't1', outcome: 'ok' });
  event('turn-completed', { turnId: 't1', outcome: 'ok' });
  event('turn-started', { turnId: 't2' });
  event('turn-completed', { turnId: 't2', outcome: 'interrupted' });
  assert.deepEqual(sounds.splice(0), ['attention', 'attention', 'finished']);

  assert.deepEqual(manager.sounds.finished, { enabled: true, path: '' });
  assert.equal(manager.soundRevision, 0);
  const custom = { enabled: true, path: path.join(home, 'My file.wav') };
  manager.configureSounds({ finished: { path: custom.path } });
  manager.configureSounds({ finished: { enabled: false } });
  assert.deepEqual(manager.sounds.finished, { ...custom, enabled: false });
  manager.configureSounds({ finished: { enabled: true } });
  manager.configureSounds({ attention: { enabled: false, path: '' } });
  const saved = JSON.parse(readFileSync(path.join(home, 'config', 'settings.json'), 'utf8')).sounds;
  assert.deepEqual(saved, { finished: custom, attention: { enabled: false, path: '' } });
  for (const changes of [null, [], { attention: {} }, { surprise: custom }, { finished: { enabled: 1 } },
    { finished: { ...custom, extra: 1 } }, { attention: { path: null } },
    { finished: { enabled: true, path: 'https://example.org/chime.mp3' } }])
    assert.throws(() => manager.configureSounds(changes), { code: 'invalid' });
  const original = manager.storage.saveSettings;
  try {
    manager.storage.saveSettings = () => { throw new Error('write error'); };
    manager.configureSounds(saved);
    assert.throws(() => manager.configureSounds({ attention: custom }), /write error/);
    assert.deepEqual(manager.sounds, saved);
    assert.equal(manager.soundRevision, 4);
  } finally { manager.storage.saveSettings = original; }
  event('turn-started', { turnId: 't3' });
  event('question', question);
  event('approval', { approvalId: 'b' });
  event('turn-completed', { turnId: 't3', outcome: 'failed' });
  manager.configureSounds({ finished: { ...custom, enabled: false } });
  event('turn-started', { turnId: 't4' });
  event('turn-completed', { turnId: 't4', outcome: 'ok' });
  assert.deepEqual(sounds, ['finished']);
  assert.ok(!log(id, 'lead').some(e => e.type === 'sound'));
});

test('sound settings distinguish an early failure from a late directory flush failure', async t => {
  const { manager, home } = await setup(t);
  const updates = [];
  manager.events.on('state', data => { if (data.scope === 'sounds') updates.push(manager.sounds); });
  const { storage } = manager;
  const write = storage.saveSettings.bind(storage);
  const reconcile = storage.reconcilePublishedSounds.bind(storage);
  let reads = 0;
  storage.reconcilePublishedSounds = () => { reads++; reconcile(); };
  storage.saveSettings = () => { throw new Error('before rename'); };
  assert.throws(() => manager.configureSounds({ finished: { enabled: false } }), /before rename/);
  assert.equal(manager.sounds.finished.enabled, true);
  assert.deepEqual(updates, []);
  assert.equal(reads, 0);
  storage.saveSettings = () => {
    write();
    throw Object.assign(new Error('after rename'), { atomicPublished: true });
  };
  assert.throws(() => manager.configureSounds({ finished: { enabled: false } }), { code: 'storage-unavailable' });
  assert.equal(reads, 1);
  assert.equal(manager.sounds.finished.enabled, false);
  assert.deepEqual(updates, [manager.sounds]);
  assert.equal(manager.soundRevision, 1);
  const repeat = () => manager.configureSounds({ finished: { enabled: false } });
  assert.throws(repeat, { code: 'storage-unavailable' });
  assert.equal(reads, 2);
  storage.saveSettings = () => { throw new Error('retry before rename'); };
  assert.throws(repeat, /retry before rename/);
  assert.equal(manager.sounds.finished.enabled, false);
  let writes = 0;
  storage.saveSettings = () => { writes++; write(); };
  const revision = manager.soundRevision;
  repeat();
  assert.equal(writes, 1);
  repeat();
  assert.equal(writes, 1);
  assert.equal(manager.soundRevision, revision);
  manager.configureSounds({ attention: { enabled: false } });
  assert.equal(writes, 2);
  assert.equal(reads, 2);
  const disk = JSON.parse(readFileSync(path.join(home, 'config', 'settings.json'), 'utf8'));
  assert.deepEqual(disk.sounds, manager.sounds);
  assert.equal(disk.sounds.finished.enabled, false);
});

test('thinking is a live edge of the current session and turn, never a journal entry', async t => {
  const { manager, folders, log } = await setup(t);
  const project = manager.saveProject({ name: 'Activity', paths: folders });
  const { id } = await manager.createChat({ projectId: project.id, name: 'Activity', agents: team({ prompt: '' }) });
  await manager.startChat(id);
  const live = manager.agentRuntime(id, 'lead'), chat = manager.chat(id), agent = manager.agent(chat, 'lead');
  const event = (type, data) => manager.onDriver(chat, agent, live.session, type, data);
  const edges = [];
  manager.events.on('thinking', e => edges.push(e));
  const turn = { turnId: 't1' };
  event('turn-started', turn);
  event('thinking', { turnId: 'old' });
  manager.onDriver(chat, agent, {}, 'thinking', turn);
  assert.deepEqual(edges, []);
  const count = log(id, 'lead').length;
  event('thinking', turn);
  event('thinking', turn);
  assert.deepEqual(edges, [{ chatId: id, agentId: 'lead', active: true }]);
  assert.equal(log(id, 'lead').length, count);
  event('text', { channel: 'reasoning', itemId: 'r', delta: 'reasoning' });
  assert.deepEqual(manager.thinkingAgents(id), ['lead']);
  assert.deepEqual(manager.thinkingAgents('another'), []);
  event('tool', { itemId: 'cmd', name: 'read', title: 'Read', status: 'started' });
  event('thinking', turn);
  event('tool', { itemId: 'cmd', name: 'read', title: 'Read', status: 'completed' });
  assert.deepEqual(manager.thinkingAgents(id), []);
  event('thinking', turn);
  event('text', { channel: 'answer', itemId: 'a', delta: 'answer' });
  assert.deepEqual(manager.thinkingAgents(id), []);
  event('thinking', turn);
  event('turn-completed', { ...turn, status: 'completed' });
  event('thinking', turn);
  assert.deepEqual(manager.thinkingAgents(id), []);
  assert.deepEqual(edges.map(e => e.active), [true, false, true, false, true, false]);
  assert.ok(!log(id, 'lead').some(e => e.type === 'thinking'));
});

test('question cards are scoped to the live turn and never grant actions or persist secret replies',async t=>{
  const {manager,folders,log}=await setup(t);
  const project=manager.saveProject({name:'Questions',paths:folders});
  const {id}=await manager.createChat({projectId:project.id,name:'Questions',agents:team({prompt:''})});
  await manager.startChat(id);
  const live=manager.agentRuntime(id,'lead'), chat=manager.chat(id), agent=manager.agent(chat,'lead');
  const request=()=>manager.snapshot({withQuestions:true}).chats.find(c=>c.id===id).agents.find(a=>a.id==='lead').questions?.[0];
  const event=(name,data)=>manager.onDriver(chat,agent,live.session,name,data);
  const field={header:'Theme',prompt:'Which theme?',other:true,options:[{label:'Dark'},{label:'Light'}]};
  const asked=[],answers=[];
  manager.events.on('question',e=>asked.push(e));
  event('turn-started',{turnId:'t1'});
  event('thinking',{turnId:'t1'});
  assert.deepEqual(manager.thinkingAgents(id),['lead']);
  event('question',{nativeId:'1',fields:[field],reply:a=>answers.push(a)});
  event('thinking',{turnId:'t1'});
  assert.deepEqual(manager.thinkingAgents(id),[]);
  const q=request();
  const submit=data=>manager.answerQuestion(id,'lead',q.id,data);
  assert.equal(asked.length,1);
  assert.deepEqual(Object.keys(q).sort(),['fields','id']);
  assert.throws(()=>manager.resolveApproval(id,'lead',q.id,{decision:'allow'}));
  for(const choices of [[],[2],[0,0],[0,1],['0']])
    await assert.rejects(submit({answers:[{choices}]}),{code:'invalid'});
  const response={answers:[{choices:[1]}]};
  await assert.rejects(manager.answerQuestion(id,'worker',q.id,response));
  manager.chatRuntime(id).state='starting';
  await Promise.all([submit(response),assert.rejects(submit(response))]);
  manager.chatRuntime(id).state='running';
  assert.deepEqual(answers,[[['Light']]]);
  assert.equal(request(),undefined);
  assert.match(log(id,'lead').find(e=>e.data.code==='question-result').data.text,/Which theme\?[\s\S]*Light/);
  event('question',{nativeId:'1',fields:[{...field,secret:true}],reply:()=>{}});
  assert.deepEqual(asked[1],{id:request().id,chatId:id,agentId:'lead',editorOnly:true});
  assert.deepEqual([...manager.pendingQuestionNotices()],[asked[1]]);
  const status=manager.snapshot().chats.find(c=>c.id===id).agents.find(a=>a.id==='lead');
  assert.equal(status.awaitingAnswer,true);
  assert.equal(status.questions,undefined,'command status cannot serialize the question');
  assert.equal(manager.viewChat(chat).agents.find(a=>a.id==='lead').questions,undefined);
  await assert.rejects(submit(response));
  await manager.answerQuestion(id,'lead',request().id,{answers:[{text:'do-not-store'}]});
  assert.ok(!JSON.stringify(log(id,'lead')).includes('do-not-store'));
  assert.deepEqual([...manager.pendingQuestionNotices()],[]);
  let fail=true;
  event('question',{nativeId:'2',fields:[field],reply:a=>{
    if (fail) throw Object.assign(new Error('offline'),{questionPending:true});
    answers.push(a);
  }});
  const retry=request().id;
  await assert.rejects(manager.answerQuestion(id,'lead',retry,response),{code:'conflict'});
  assert.equal(request().id,retry);
  const interrupt=live.session.interrupt;
  live.session.interrupt=async()=>{
    await assert.rejects(manager.answerQuestion(id,'lead',retry,response),{code:'conflict'});
    throw new Error('interruption failed');
  };
  fail=false;
  await assert.rejects(manager.interrupt(id,'lead'),/interruption failed/);
  live.session.interrupt=interrupt;
  assert.equal(request().id,retry);
  await manager.answerQuestion(id,'lead',retry,response);
  assert.equal(answers.length,2);
  for (const early of [true,false]) {
    const nativeId='lost'+early;
    let probe=false;
    const close=()=>event('question-closed',{nativeId});
    event('question',{nativeId,fields:[field],reply:()=>{
      if (early) close();
      throw Object.assign(new Error('offline'),{questionUnknown:true,questionProbe:probe});
    }});
    await assert.rejects(manager.answerQuestion(id,'lead',request().id,response,'telegram'));
    if (!early) {
      probe=true;
      await assert.rejects(manager.answerQuestion(id,'lead',request().id,{skip:true}));
      close();
    }
    close();
    assert.equal(request(),undefined);
  }
  const lost=log(id,'lead').filter(e=>e.data.code==='question-unconfirmed');
  assert.equal(lost.length,2);
  for (const e of lost) assert.match(e.data.text,/Light/);
  for (const early of [true,false]) {
    const nativeId='terminal'+early;
    const close=()=>event('question-closed',{nativeId});
    event('question',{nativeId,fields:[field],reply:answers=>{
      if (answers) throw Object.assign(Error(),{questionUnknown:true});
      if (early) close();
      throw Object.assign(Error(),{previousQuestionClosed:true});
    }});
    await assert.rejects(manager.answerQuestion(id,'lead',request().id,response,early?'telegram':undefined));
    await assert.rejects(manager.answerQuestion(id,'lead',request().id,{skip:true},early?undefined:'telegram'));
    close();
    assert.equal(request(),undefined);
  }
  const terminal=log(id,'lead').filter(e=>e.data.code==='question-unconfirmed');
  assert.equal(terminal.length,4);
  assert.deepEqual(terminal.map(e=>e.data.via),['telegram','telegram','telegram',undefined]);
  for(const e of terminal) assert.match(e.data.text,/Light/);
  event('question',{nativeId:'wide',fields:[field,field,field],reply:()=>{}});
  await manager.answerQuestion(id,'lead',request().id,{answers:Array(3).fill({text:'s'.repeat(4000)})});
  const saved=log(id,'lead').filter(e=>e.data.code==='question-result').at(-1);
  assert.ok(saved.data.text.length<8300 && saved.data.text.endsWith('…'));
  event('question',{nativeId:'1',fields:[field],reply:()=>{}});
  event('question-closed',{nativeId:'1'});
  assert.equal(request(),undefined);
  event('question',{nativeId:'1',fields:[field],reply:()=>{}});
  const stale=request().id;
  event('turn-completed',{turnId:'t1',outcome:'interrupted'});
  assert.equal(request(),undefined);
  await assert.rejects(manager.answerQuestion(id,'lead',stale,response));
});

test('attachments persist in journal and provider input; queued missing references fail visibly without blocking later input', async t => {
  const s = await setup(t);
  const project = s.manager.saveProject({ name: 'Files', paths: s.folders });
  const chat = await s.manager.createChat({ projectId: project.id, name: 'Files', agents: team({ prompt: '' }) });
  const store = s.manager.attachments(chat.id, 'lead');
  const file = await store.add({ name: 'notes.txt', bytes: Buffer.from('retained') });
  await s.manager.startChat(chat.id);
  assert.deepEqual(s.manager.agentRuntime(chat.id, 'lead').session.options.addDirs, [s.folders[1], chat.store], 'only this conversation is granted in addition to project roots');
  assert.throws(() => s.manager.sendInput(chat.id, 'worker', { attachments: [file.id] }), /другому участнику/);
  await s.manager.sendInput(chat.id, 'lead', { attachments: [file.id] });
  await s.idle(chat.id, 'lead');
  assert.ok(s.texts(chat.id, 'lead').at(-1).includes(JSON.stringify(file.path)));
  const input = s.log(chat.id, 'lead').find(e => e.type === 'input' && e.data.attachments);
  const generation = chat.agents.find(a => a.id === 'lead').generation;
  assert.ok(generation);
  assert.deepEqual(input.data.attachments, [{ id: file.id, name: file.name, size: file.size, mode: file.mode,
    mime: file.mime, memberGeneration: generation }]);
  const bigPath = path.join(s.root, 'large.bin'), fd = openSync(bigPath, 'w'); ftruncateSync(fd, 21 * 1024 * 1024); closeSync(fd);
  const big = await store.add({ path: bigPath });
  await s.manager.sendInput(chat.id, 'lead', { text: '/hold' });
  await s.manager.sendInput(chat.id, 'lead', { text: 'missing attachment', attachments: [big.id], whenBusy: 'queue' });
  await s.manager.sendInput(chat.id, 'lead', { text: 'next valid input', attachments: [file.id], whenBusy: 'queue' });
  unlinkSync(bigPath);
  await s.manager.sendInput(chat.id, 'lead', { text: 'release' });
  await until(() => s.texts(chat.id, 'lead').some(text => text.includes('next valid input')), 'next queued input');
  await s.idle(chat.id, 'lead');
  assert.ok(s.log(chat.id, 'lead').some(e => e.type === 'notice' && e.data.code === 'input-failed' && e.data.text.includes('large.bin')));
  const id = s.manager.snapshot().chats[0].agents.find(a => a.id === 'lead').session.id;
  await s.manager.stopChat(chat.id); await s.manager.startChat(chat.id);
  assert.equal(s.manager.snapshot().chats[0].agents.find(a => a.id === 'lead').session.id, id);
  assert.equal(store.resolve([file.id])[0].path, file.path);
  assert.ok(s.log(chat.id, 'lead').some(e => e.data.attachments?.[0]?.id === file.id));
});

test('permission changes persist per participant across stop/resume, with the same session and no hidden approval', async t => {
  const s = await setup(t);
  const project = s.manager.saveProject({ name: 'Modes', paths: s.folders });
  const chat = await s.manager.createChat({ projectId: project.id, name: 'Modes', agents: team({ prompt: '' }) });
  await s.manager.setPermissions(chat.id, 'lead', { permissions: 'ask' });
  await s.manager.startChat(chat.id);
  const view = () => s.manager.snapshot().chats.find(c => c.id === chat.id);
  const before = view().agents.map(a => a.session.id);
  assert.equal(view().agents[0].permissionState.effective, 'ask');
  await s.manager.sendInput(chat.id, 'lead', { text: '/ask' });
  await until(() => s.stateOf(chat.id, 'lead') === 'waiting-approval', 'approval');
  const approvalId = view().agents[0].approvals[0].approvalId;
  await s.manager.setPermissions(chat.id, 'lead', { permissions: 'full' });
  assert.equal(view().agents[0].approvals[0].approvalId, approvalId);
  s.manager.resolveApproval(chat.id, 'lead', approvalId, { decision: 'deny' });
  await s.idle(chat.id, 'lead');
  await s.manager.stopChat(chat.id);
  await s.manager.startChat(chat.id);
  assert.deepEqual(view().agents.map(a => a.session.id), before);
  assert.equal(view().agents[0].permissionState.effective, 'full');
  assert.equal(view().agents[1].permissions, 'full');
  assert.equal(JSON.parse(readFileSync(path.join(s.manager.storage.chatDir(chat.id), 'chat.json'), 'utf8')).agents[0].permissions, 'full');
});

test('permission update queues input, rejects concurrent changes, and does not persist a refused mode', async t => {
  const driver = fakeDriver({ step: 1 }), open = driver.open;
  let rejectSwitch;
  driver.open = (...args) => {
    const session = open(...args);
    session.setPermissions = () => new Promise((resolve, reject) => { rejectSwitch = reject; });
    return session;
  };
  const s = await setup(t, { driver });
  const project = s.manager.saveProject({ name: 'Modes', paths: s.folders });
  const chat = await s.manager.createChat({ projectId: project.id, name: 'Modes', agents: team({ prompt: '' }) });
  await s.manager.startChat(chat.id);
  const switching = s.manager.setPermissions(chat.id, 'lead', { permissions: 'ask' });
  await assert.rejects(s.manager.setPermissions(chat.id, 'lead', { permissions: 'edits' }), e => e.code === 'conflict');
  assert.equal(s.manager.sendInput(chat.id, 'lead', { text: 'after settings' }).queued, true);
  assert.equal(s.log(chat.id, 'lead').filter(e => e.type === 'input').length, 0);
  rejectSwitch(new Error('mode unavailable'));
  await assert.rejects(switching, /mode unavailable/);
  await s.idle(chat.id, 'lead');
  assert.equal(s.manager.snapshot().chats[0].agents[0].permissions, 'full');
  assert.ok(s.texts(chat.id, 'lead').some(text => text.includes('after settings')));
});

test('projects and chats persist; the coordinator comes first; a second manager on the same data is refused', async t => {
  const s = await setup(t);
  const project = s.manager.saveProject({ name: 'Проект А', paths: s.folders });
  const chat = await s.manager.createChat({ projectId: project.id, name: 'Первый чат', agents: team() });
  assert.deepEqual(chat.agents.map(a => a.id), ['lead', 'worker']);
  assert.equal(chat.state, 'stopped');
  assert.deepEqual(chat.agents.map(a => [a.permissions, a.state, a.session]), [['full', 'stopped', null], ['full', 'stopped', null]]);
  assert.equal(chat.agents[0].effort, 'high');
  assert.deepEqual(s.manager.snapshot().projects[0].paths, s.folders.map(p => path.resolve(p)));

  // The directory has an owner: a second manager is refused and told who holds it.
  await assert.rejects(openManager({ home: s.home, drivers: { fake: s.driver } }), error => error.code === 'conflict' && error.details.pid === process.pid);

  await s.manager.close();
  const again = await openManager({ home: s.home, drivers: { fake: s.driver } });
  t.after(() => again.close({ stopAgents: true }).catch(() => {}));
  const snap = again.snapshot();
  assert.equal(snap.projects[0].name, 'Проект А');
  assert.deepEqual(snap.chats[0].agents.map(a => [a.id, a.name, a.model, a.coordinator]), [['lead', 'Координатор', 'large', true], ['worker', 'Исполнитель', 'small', false]]);
});

test('validation: ids, coordinator, provider, folders, and what a running chat refuses', async t => {
  const s = await setup(t);
  const code = expected => error => error.code === expected;
  assert.throws(() => s.manager.saveProject({ name: 'x', paths: [path.join(s.root, 'missing')] }), code('invalid'));
  assert.throws(() => s.manager.saveProject({ name: '', paths: s.folders }), code('invalid'));
  const project = s.manager.saveProject({ name: 'Проект', paths: s.folders });
  const create = agents => s.manager.createChat({ projectId: project.id, name: 'чат', agents });
  await assert.rejects(create([{ id: 'Bad Id', provider: 'fake', model: 'large' }]), code('invalid'));
  await assert.rejects(create([{ id: 'a', provider: 'fake', model: 'large' }, { id: 'a', provider: 'fake', model: 'large' }]), code('invalid'));
  await assert.rejects(create([{ id: 'a', provider: 'nope', model: 'large' }]), code('invalid'));
  await assert.rejects(create([{ id: 'a', provider: 'fake', model: '' }]), code('invalid'));
  await assert.rejects(create([{ id: 'a', provider: 'fake', model: 'large', coordinator: true }, { id: 'b', provider: 'fake', model: 'large', coordinator: true }]), code('invalid'));
  await assert.rejects(create([{ id: 'a', provider: 'fake', model: 'large', permissions: 'root' }]), code('invalid'));
  await assert.rejects(s.manager.createChat({ projectId: 'p-none', name: 'чат', agents: team() }), code('not-found'));

  const chat = await create([{ id: 'solo', provider: 'fake', model: 'large' }]);
  assert.equal(chat.agents[0].coordinator, true, 'without a marked coordinator the first agent is one');
  assert.throws(() => s.manager.deleteProject(project.id), code('conflict'));
  assert.throws(() => s.manager.sendInput(chat.id, 'solo', { text: 'привет' }), code('not-running'));
  await s.manager.startChat(chat.id);
  assert.throws(() => s.manager.updateChat(chat.id, { agents: team() }), code('conflict'));
  assert.throws(() => s.manager.deleteChat(chat.id), code('conflict'));
  assert.throws(() => s.manager.sendInput(chat.id, 'solo', { text: '  ' }), code('invalid'));
  assert.throws(() => s.manager.sendInput(chat.id, 'ghost', { text: 'x' }), code('not-found'));
  await assert.rejects(s.manager.close(), code('conflict'));
  await s.manager.stopChat(chat.id);
  s.manager.deleteChat(chat.id);
  s.manager.deleteProject(project.id);
  assert.deepEqual(s.manager.snapshot(), {
    schema: 1, language: 'ru',
    appearance: { theme: 'sage', fontFamily: 'default', fontSize: 13, backgroundColor: '#f4eedf', textColor: '#33382c' },
    sidebar: { width: null, collapsed: false },
    projects: [], chats: [], problems: [],
  });
});

test('discovery lists the provider with its models and remembers the executable', async t => {
  const s = await setup(t);
  const [fake] = await s.manager.discover();
  assert.equal(fake.ok, true);
  assert.deepEqual(fake.models.map(m => [m.id, m.efforts.length, m.isDefault]), [['large', 2, true], ['small', 0, false]]);
  assert.deepEqual(fake.permissions, ['full', 'edits', 'ask']);
  assert.equal(JSON.parse(readFileSync(path.join(s.home, 'config', 'settings.json'), 'utf8')).executables.fake.source, 'detected');
});

test('an explicit executable is passed to the driver as such and survives a restart; null returns to detection', async t => {
  const calls = [];
  const driver = { ...fakeDriver({ step: 3 }), async discover(options) {
    calls.push({ executable: options.executable, explicit: options.explicit });
    return options.explicit ? { ok: false, error: `missing: ${options.executable}`, executable: options.executable }
      : { ok: true, error: null, executable: '/found/agent', version: '1', models: [], permissions: ['full'] };
  } };
  const s = await setup(t, { driver });
  assert.equal((await s.manager.discover())[0].executable, '/found/agent');
  const chosen = path.resolve(s.root, 'my agent.exe');
  const [refused] = await s.manager.configure({ executables: { fake: chosen } });
  assert.deepEqual([refused.ok, refused.error, refused.executable], [false, `missing: ${chosen}`, chosen], 'a named executable that is missing is an error, not a silent replacement');
  await s.manager.close();
  const again = await setup(t, { driver, home: s.home });
  await again.manager.discover();
  assert.deepEqual(calls.at(-1), { executable: chosen, explicit: true });
  const [found] = await again.manager.configure({ executables: { fake: null } });
  assert.deepEqual([found.ok, found.executable, calls.at(-1).explicit], [true, '/found/agent', false]);
  await assert.rejects(again.manager.configure({ executables: { nope: 'x' } }), error => error.code === 'invalid');
});

test('editing a stopped team: an agent that keeps its id and provider keeps its session; journals follow the chat', async t => {
  const other = { ...fakeDriver({ step: 3 }), id: 'other', label: 'Другой провайдер' };
  const root = scratch('achat-editor');
  t.after(() => cleanup(root));
  const manager = await openManager({ home: path.join(root, 'data'), language: 'ru', drivers: { fake: fakeDriver({ step: 3 }), other }, pollMs: 25 });
  t.after(() => manager.close({ stopAgents: true }).catch(() => {}));
  const folder = path.join(root, 'repo');
  mkdirSync(folder);
  const project = manager.saveProject({ name: 'Проект', paths: [folder] });
  const chat = await manager.createChat({ projectId: project.id, name: 'Чат', agents: [
    { id: 'lead', provider: 'fake', model: 'large', coordinator: true }, { id: 'worker', provider: 'fake', model: 'small' }, { id: 'extra', provider: 'fake', model: 'small' }] });
  await manager.startChat(chat.id);
  const sessions = Object.fromEntries(manager.snapshot().chats[0].agents.map(a => [a.id, a.session.id]));
  await manager.stopChat(chat.id);

  const edited = await manager.updateChat(chat.id, { name: 'Чат, второй состав', agents: [
    { id: 'worker', name: 'Новый координатор', provider: 'fake', model: 'large', coordinator: true },   // renamed, another model, now first
    { id: 'lead', provider: 'other', model: 'large' },                                                   // another provider
    { id: 'fresh', provider: 'fake', model: 'small' }] });                                                // new; `extra` is gone
  assert.equal(edited.name, 'Чат, второй состав');
  assert.deepEqual(edited.agents.map(a => [a.id, a.coordinator, a.session?.id ?? null]), [['worker', true, sessions.worker], ['lead', false, sessions.lead], ['fresh', false, null]]);
  assert.throws(() => manager.history(chat.id, 'extra'), error => error.code === 'not-found');
  assert.ok(manager.history(chat.id, 'worker').events.length > 0, 'the journal of a kept agent is still there');
  await manager.startChat(chat.id);
  assert.equal(manager.snapshot().chats[0].agents.find(a => a.id === 'lead').state, 'needs-recovery');
  await manager.recover(chat.id, 'lead');
  const after = Object.fromEntries(manager.snapshot().chats[0].agents.map(a => [a.id, [a.session.origin, a.session.id === sessions[a.id]]]));
  assert.deepEqual(after, { worker: ['resumed', true], lead: ['recovered', false], fresh: ['new', false] });
  await manager.stopChat(chat.id);

  const store = manager.snapshot().chats[0].store;
  const removed = manager.deleteChat(chat.id);
  assert.deepEqual(manager.snapshot().chats, []);
  assert.equal(existsSync(store), false);
  assert.equal(existsSync(path.join(removed.path, 'conversation', 'store.git')), true, 'removed folders retain the messages');
  assert.equal(existsSync(path.join(removed.path, 'sessions', 'journal', 'worker.ndjson')), true);
});

test('starting a chat opens the sessions, sends the entry prompt and journals the turn', async t => {
  const s = await setup(t);
  const project = s.manager.saveProject({ name: 'Проект', paths: s.folders });
  const chat = await s.manager.createChat({ projectId: project.id, name: 'Чат', agents: team() });
  const started = await s.manager.startChat(chat.id);
  assert.equal(started.state, 'running');
  await s.idle(chat.id, 'lead');
  await s.idle(chat.id, 'worker');

  const lead = s.manager.snapshot().chats[0].agents[0];
  assert.equal(lead.inChat, true);
  assert.equal(lead.session.origin, 'new');
  assert.equal(lead.session.model, 'fake-large-1', 'the exact model is stored next to the requested one');
  assert.equal(lead.model, 'large');
  assert.equal(lead.session.cwd, path.resolve(s.folders[0]));

  const events = s.log(chat.id, 'lead');
  assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i + 1));
  assert.deepEqual(events.map(e => e.type), ['session', 'input', 'input-status', 'turn-started', 'input-status', 'text', 'turn-completed']);
  assert.match(events[0].data.runId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(events[0].data, { provider: 'fake', runId: events[0].data.runId, state: 'idle', origin: 'new', model: 'fake-large-1', effort: 'high' });
  assert.deepEqual([events[1].data.source, events[1].data.delivery, events[1].data.text], ['system', 'turn', 'Веди команду.']);
  assert.ok(events[5].data.text.startsWith('Эхо: Веди команду.'));
  assert.match(events[1].data.membershipContext, /worker/);
  assert.equal(events[2].data.status, 'sent');
  assert.equal(events[4].data.status, 'accepted');
  assert.equal(events[4].data.turnKey, events[3].data.turnKey);
  assert.equal(events[6].data.outcome, 'ok');
  // An agent without an entry prompt is not given a turn of its own.
  assert.deepEqual(s.log(chat.id, 'worker').map(e => e.type), ['session']);

  // Increments are shown live and are not stored; the stored result replaces them.
  const partial = s.seen.filter(e => e.agentId === 'lead' && e.type === 'text' && e.seq === null);
  assert.ok(partial.length > 1);
  assert.equal(partial.map(e => e.data.delta).join(''), events[5].data.text);
  assert.equal(new Set(partial.map(e => e.data.itemId)).size, 1);
  assert.equal(partial[0].data.itemId, events[5].data.itemId);

  // The standing instructions name the folders, the team and the chat commands.
  const text = s.manager.chatRuntime(chat.id).link.instructions({ project, chat: s.manager.chat(chat.id), agent: s.manager.chat(chat.id).agents[1] });
  for (const part of [...s.folders.map(p => path.resolve(p)), 'AGENTS.md', 'lead — Координатор, координатор', 'worker — Исполнитель (это ты; --as worker)', 'send --as worker', 'Координатор команды — lead']) {
    assert.ok(text.includes(part), `instructions lack: ${part}`);
  }
});

test('owner input while a turn runs: into the turn, after it, or instead of it', async t => {
  const s = await setup(t);
  const project = s.manager.saveProject({ name: 'Проект', paths: s.folders });
  const chat = await s.manager.createChat({ projectId: project.id, name: 'Чат', agents: [{ id: 'solo', provider: 'fake', model: 'large' }] });
  await s.manager.startChat(chat.id);
  await s.idle(chat.id, 'solo');
  const turns = () => s.log(chat.id, 'solo').filter(e => e.type === 'turn-completed').map(e => e.data.outcome);
  const inputs = () => s.log(chat.id, 'solo').filter(e => e.type === 'input').map(e => [e.data.source, e.data.delivery, e.data.text]);

  await s.manager.sendInput(chat.id, 'solo', { text: '/slow' });
  assert.equal(s.stateOf(chat.id, 'solo'), 'busy', 'the agent is busy from the moment the input is sent');
  assert.deepEqual((await s.manager.sendInput(chat.id, 'solo', { text: 'поправка' })).queued, false);
  await s.idle(chat.id, 'solo');
  assert.deepEqual(turns(), ['ok'], 'one input is not one turn: both went into a single turn');
  assert.deepEqual(inputs(), [['owner', 'turn', '/slow'], ['owner', 'steer', 'поправка']]);
  assert.equal(s.texts(chat.id, 'solo').at(-1), 'Учтено по ходу: поправка');

  await s.manager.sendInput(chat.id, 'solo', { text: '/slow' });
  assert.deepEqual(s.manager.sendInput(chat.id, 'solo', { text: 'после', whenBusy: 'queue' }).queued, true);
  await until(() => turns().length === 3, 'the queued turn');
  await s.idle(chat.id, 'solo');
  assert.deepEqual(turns(), ['ok', 'ok', 'ok']);
  assert.deepEqual(inputs().at(-1), ['owner', 'turn', 'после']);
  assert.equal(s.texts(chat.id, 'solo').at(-1), 'Эхо: после');

  await s.manager.sendInput(chat.id, 'solo', { text: '/slow' });
  await s.manager.sendInput(chat.id, 'solo', { text: 'вместо', whenBusy: 'interrupt' });
  await until(() => turns().length === 5, 'the turn after the interrupt');
  await s.idle(chat.id, 'solo');
  assert.deepEqual(turns().slice(-2), ['interrupted', 'ok']);
  assert.equal(s.texts(chat.id, 'solo').at(-1), 'Эхо: вместо');

  await s.manager.sendInput(chat.id, 'solo', { text: '/slow' });
  await s.manager.interrupt(chat.id, 'solo');
  await s.idle(chat.id, 'solo');
  assert.equal(turns().at(-1), 'interrupted');
  await s.manager.sendInput(chat.id, 'solo', { text: '/fail' });
  await s.idle(chat.id, 'solo');
  assert.deepEqual([turns().at(-1), s.log(chat.id, 'solo').at(-1).data.error], ['failed', 'simulated provider failure']);
});

test('an approval request waits for the owner; deny and allow both reach the agent', async t => {
  const s = await setup(t);
  const project = s.manager.saveProject({ name: 'Проект', paths: s.folders });
  const chat = await s.manager.createChat({ projectId: project.id, name: 'Чат', agents: [{ id: 'solo', provider: 'fake', model: 'large', permissions: 'ask' }] });
  await s.manager.startChat(chat.id);
  await s.idle(chat.id, 'solo');
  const agent = () => s.manager.snapshot().chats[0].agents[0];

  await s.manager.sendInput(chat.id, 'solo', { text: '/ask' });
  await until(() => agent().state === 'waiting-approval', 'the approval request');
  const [request] = agent().approvals;
  assert.equal(request.title, 'Shell: remove-item demo.txt');
  assert.throws(() => s.manager.resolveApproval(chat.id, 'solo', request.approvalId, { decision: 'maybe' }), error => error.code === 'invalid');
  s.manager.resolveApproval(chat.id, 'solo', request.approvalId, { decision: 'deny' });
  assert.throws(() => s.manager.resolveApproval(chat.id, 'solo', request.approvalId, { decision: 'deny' }), error => error.code === 'not-found');
  await s.idle(chat.id, 'solo');
  assert.equal(s.texts(chat.id, 'solo').at(-1), 'Действие отклонено.');
  assert.deepEqual(agent().approvals, []);

  await s.manager.sendInput(chat.id, 'solo', { text: '/ask' });
  await until(() => agent().state === 'waiting-approval', 'the second approval request');
  s.manager.resolveApproval(chat.id, 'solo', agent().approvals[0].approvalId, { decision: 'allow' });
  await s.idle(chat.id, 'solo');
  assert.equal(s.texts(chat.id, 'solo').at(-1), 'Действие разрешено и выполнено.');
  const approvals = s.log(chat.id, 'solo').filter(e => e.type === 'approval').map(e => [e.data.status, e.data.decision ?? null]);
  assert.deepEqual(approvals, [['requested', null], ['resolved', 'deny'], ['requested', null], ['resolved', 'allow']]);
  const tools = s.log(chat.id, 'solo').filter(e => e.type === 'tool').map(e => [e.data.status, e.data.output ?? null]);
  assert.deepEqual(tools, [['started', null], ['completed', 'removed']]);
});

test('stop keeps the provider sessions; start resumes them, also in a new manager', async t => {
  const s = await setup(t);
  const project = s.manager.saveProject({ name: 'Проект', paths: s.folders });
  const chat = await s.manager.createChat({ projectId: project.id, name: 'Чат', agents: [{ id: 'solo', provider: 'fake', model: 'large', prompt: 'первое' }] });
  await s.manager.startChat(chat.id);
  await s.idle(chat.id, 'solo');
  await s.manager.sendInput(chat.id, 'solo', { text: 'второе' });
  await s.idle(chat.id, 'solo');
  const sessionId = s.manager.snapshot().chats[0].agents[0].session.id;

  const stopped = await s.manager.stopChat(chat.id);
  assert.deepEqual([stopped.state, stopped.agents[0].state, stopped.agents[0].inChat, stopped.agents[0].session.id], ['stopped', 'stopped', false, sessionId]);
  assert.deepEqual(s.log(chat.id, 'solo').at(-1).data, { state: 'stopped' });

  await s.manager.startChat(chat.id);
  await s.idle(chat.id, 'solo');
  let agent = s.manager.snapshot().chats[0].agents[0];
  assert.deepEqual([agent.session.id, agent.session.origin], [sessionId, 'resumed']);
  assert.equal(s.log(chat.id, 'solo').filter(e => e.type === 'input' && e.data.source === 'system').length, 1, 'the entry prompt is not sent again');
  await s.manager.sendInput(chat.id, 'solo', { text: '/recall' });
  await s.idle(chat.id, 'solo');
  assert.equal(s.texts(chat.id, 'solo').at(-1), 'В этой сессии получено вводов: 3.');
  const before = s.log(chat.id, 'solo').length;

  // The manager process ends and a new one opens the same data.
  await s.manager.close({ stopAgents: true });
  const next = await setup(t, { home: s.home });
  agent = next.manager.snapshot().chats[0].agents[0];
  assert.deepEqual([agent.state, agent.session.id], ['stopped', sessionId]);
  assert.equal(next.log(chat.id, 'solo').length, before + 1, 'the journal is the history of the window');
  await next.manager.startChat(chat.id);
  await next.idle(chat.id, 'solo');
  next.manager.sendInput(chat.id, 'solo', { text: '/recall' });
  await next.idle(chat.id, 'solo');
  assert.equal(next.texts(chat.id, 'solo').at(-1), 'В этой сессии получено вводов: 4.');
  const seqs = next.log(chat.id, 'solo').map(e => e.seq);
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1), 'numbering continues across managers');
  assert.deepEqual(next.manager.history(chat.id, 'solo', { tail: 2 }).events.map(e => e.type), ['text', 'turn-completed']);
  assert.deepEqual(next.manager.history(chat.id, 'solo', { after: seqs.at(-1) - 1 }).events.map(e => e.seq), [seqs.at(-1)]);
});

test('a refused resume asks for recovery; a new session starts only by an explicit call', async t => {
  const s = await setup(t);
  const project = s.manager.saveProject({ name: 'Проект', paths: s.folders });
  const chat = await s.manager.createChat({ projectId: project.id, name: 'Чат', agents: [{ id: 'solo', provider: 'fake', model: 'large', prompt: 'исходное поручение' }] });
  await s.manager.startChat(chat.id);
  await s.idle(chat.id, 'solo');
  const lost = s.manager.snapshot().chats[0].agents[0].session.id;
  await s.manager.stopChat(chat.id);
  s.driver.forget(lost);

  const count = s.log(chat.id, 'solo').length;
  await s.manager.startChat(chat.id);
  let agent = s.manager.snapshot().chats[0].agents[0];
  assert.equal(agent.state, 'needs-recovery');
  assert.match(agent.error, /no session/);
  assert.equal(agent.session.id, lost, 'the lost session reference is kept until recovery');
  assert.deepEqual(s.log(chat.id, 'solo').slice(count).map(e => [e.type, e.data.state]), [['session', 'needs-recovery']]);
  assert.throws(() => s.manager.sendInput(chat.id, 'solo', { text: 'привет' }), error => error.code === 'not-running');
  // Starting the chat again does not replace the agent either.
  await s.manager.startChat(chat.id);
  assert.equal(s.manager.snapshot().chats[0].agents[0].state, 'needs-recovery');

  await s.manager.recover(chat.id, 'solo');
  await s.idle(chat.id, 'solo');
  agent = s.manager.snapshot().chats[0].agents[0];
  assert.equal(agent.session.origin, 'recovered');
  assert.notEqual(agent.session.id, lost);
  const input = s.log(chat.id, 'solo').filter(e => e.type === 'input').at(-1).data;
  assert.equal(input.source, 'system');
  for (const part of ['не восстановилась', lost, 'join --as solo --session editor', 'solo.ndjson', 'исходное поручение']) assert.ok(input.text.includes(part), `recovery text lacks: ${part}`);
  await assert.rejects(s.manager.recover(chat.id, 'solo'), error => error.code === 'conflict');
});

test('a provider process that ends is reported; retrying that participant resumes the agent', async t => {
  const s = await setup(t);
  const project = s.manager.saveProject({ name: 'Проект', paths: s.folders });
  const chat = await s.manager.createChat({ projectId: project.id, name: 'Чат', agents: [{ id: 'solo', provider: 'fake', model: 'large' }] });
  await s.manager.startChat(chat.id);
  await s.idle(chat.id, 'solo');
  const sounds = [];
  s.manager.events.on('sound', kind => sounds.push(kind));
  await s.manager.sendInput(chat.id, 'solo', { text: '/crash' });
  await until(() => s.stateOf(chat.id, 'solo') === 'failed', 'the failure');
  assert.deepEqual(sounds, ['finished']);
  const agent = s.manager.snapshot().chats[0].agents[0];
  assert.equal(agent.error, 'процесс провайдера завершился с кодом 1');
  assert.deepEqual(s.log(chat.id, 'solo').slice(-2).map(e => [e.type, e.data.outcome ?? e.data.state]), [['turn-completed', 'failed'], ['session', 'failed']]);
  const [turn, session] = s.log(chat.id, 'solo').slice(-2);
  assert.deepEqual([turn.data.error, turn.data.errorI18n.key], ['the provider process ended', 'errors.agent.providerEnded']);
  assert.deepEqual([session.data.reason, session.data.reasonI18n.key], ['the provider process ended with code 1', 'errors.agent.providerEndedCode']);
  s.manager.configureLanguage({ language: 'en' });
  assert.equal(s.manager.snapshot().chats[0].agents[0].error, 'the provider process ended with code 1');
  s.manager.configureLanguage({ language: 'ru' });
  assert.equal(s.manager.snapshot().chats[0].state, 'running');
  await s.manager.startMember(chat.id, 'solo');
  await s.idle(chat.id, 'solo');
  assert.equal(s.manager.snapshot().chats[0].agents[0].session.origin, 'resumed');
});

test('chat delivery: a request reaches the other agent as input once; an urgent one enters a running turn', async t => {
  const s = await setup(t);
  const project = s.manager.saveProject({ name: 'Проект', paths: s.folders });
  const chat = await s.manager.createChat({ projectId: project.id, name: 'Чат', agents: [
    { id: 'lead', provider: 'fake', model: 'large', coordinator: true }, { id: 'worker', provider: 'fake', model: 'small' }] });
  await s.manager.startChat(chat.id);
  await s.idle(chat.id, 'lead');
  await s.idle(chat.id, 'worker');
  const ctx = openChat(chat.store);
  const fromChat = id => s.log(chat.id, id).filter(e => e.type === 'input' && e.data.source === 'chat');
  // The core has been asked about the current state of the store for each of these agents and has answered.
  const link = s.manager.chatRuntime(chat.id).link;
  const settled = ids => until(() => ids.every(id => link.seen.get(id)?.signal === link.signal() && !s.manager.agentRuntime(chat.id, id).deliveryTask), 'the chat checks');

  // The two cards of the team are information: nobody is given a turn for them.
  await settled(['lead', 'worker']);
  assert.deepEqual([fromChat('lead').length, fromChat('worker').length], [0, 0]);

  send(ctx, { me: 'lead', to: ['worker'], thread: 'work/plan', type: 'question', needsReply: true, body: 'Проверь сборку на второй машине.' });
  await until(() => fromChat('worker').length === 1, 'delivery to worker');
  await s.idle(chat.id, 'worker');
  const [note] = fromChat('worker');
  assert.equal(note.data.delivery, 'turn');
  assert.ok(note.data.text.includes('Проверь сборку на второй машине.'), 'a short message is delivered in full');
  assert.ok(note.data.text.includes('[agents-chat]'));
  await settled(['lead', 'worker']);
  assert.equal(fromChat('worker').length, 1, 'delivered in full means read: no reminder follows');
  assert.equal(fromChat('lead').length, 0);

  // The answer reaches the coordinator without anyone passing it on by hand.
  const question = snapshot(ctx).messages.find(m => m.fields.from === 'lead' && m.fields.type === 'question');
  reply(ctx, { me: 'worker', ref: question.id, body: 'Сборка на второй машине проходит.' });
  await until(() => fromChat('lead').length === 1, 'the answer for the coordinator');
  assert.ok(fromChat('lead')[0].data.text.includes('Сборка на второй машине проходит.'));
  await s.idle(chat.id, 'lead');
  await settled(['lead', 'worker']);
  assert.deepEqual([fromChat('lead').length, fromChat('worker').length], [1, 1]);

  // A plain note needs no reply and is passed on at once all the same: the owner's choice for the editor.
  send(ctx, { me: 'lead', to: ['worker'], thread: 'work/plan', type: 'note', body: 'К сведению: ветка обновлена.' });
  await until(() => fromChat('worker').length === 2, 'the note for worker');
  assert.equal(fromChat('worker')[1].data.delivery, 'turn');
  assert.ok(fromChat('worker')[1].data.text.includes('К сведению: ветка обновлена.'));
  assert.ok(fromChat('worker')[1].data.text.includes('отвечать на них не обязательно'));
  await s.idle(chat.id, 'worker');

  // During a turn only an urgent message is passed on, into that turn.
  await s.manager.sendInput(chat.id, 'worker', { text: '/hold' });
  await until(() => s.manager.agentRuntime(chat.id, 'worker').turn, 'the held turn');
  send(ctx, { me: 'lead', to: ['worker'], thread: 'work/plan', type: 'question', needsReply: true, body: 'Обычный вопрос подождёт.' });
  send(ctx, { me: 'lead', to: ['worker'], thread: 'work/plan', type: 'note', body: 'И заметка подождёт.' });
  await settled(['worker']);
  assert.equal(s.stateOf(chat.id, 'worker'), 'busy');
  assert.equal(fromChat('worker').length, 2, 'neither an ordinary request nor a note enters a running turn');
  const waiting = (await s.manager.delivery(chat.id)).messages.slice(-2).map(m => [m.type, m.recipients[0].status, m.recipients[0].reason]);
  assert.deepEqual(waiting, [['question', 'pending', 'busy'], ['note', 'pending', 'busy']]);
  send(ctx, { me: 'lead', to: ['worker'], thread: 'work/plan', type: 'question', needsReply: true, urgent: true, body: 'Срочно остановись.' });
  await until(() => fromChat('worker').length >= 3, 'the urgent delivery');
  assert.equal(fromChat('worker')[2].data.delivery, 'steer');
  assert.ok(fromChat('worker')[2].data.text.includes('Срочно остановись.'));
  assert.ok(!fromChat('worker')[2].data.text.includes('Обычный вопрос подождёт.'));
  // After the turn the ordinary request and the note come as one more input.
  await until(() => fromChat('worker').length === 4, 'the delivery after the turn');
  assert.equal(fromChat('worker')[3].data.delivery, 'turn');
  assert.ok(fromChat('worker')[3].data.text.includes('Обычный вопрос подождёт.'));
  assert.ok(fromChat('worker')[3].data.text.includes('И заметка подождёт.'));
  await s.idle(chat.id, 'worker');
  await settled(['worker']);
  assert.equal(fromChat('worker').length, 4);

  // What arrives while the chat is stopped is delivered when the agent is resumed.
  await s.manager.stopChat(chat.id);
  send(openChat(chat.store), { me: 'lead', to: ['worker'], thread: 'work/plan', type: 'note', body: 'Пришло, пока чат стоял.' });
  const stopped = (await s.manager.delivery(chat.id)).messages.at(-1);
  assert.deepEqual(stopped.recipients, [{ id: 'worker', status: 'pending', reason: 'stopped', at: null }], 'the panel works for a stopped chat');
  await s.manager.startChat(chat.id);
  await until(() => fromChat('worker').length === 5, 'the delivery after the resume');
  assert.ok(fromChat('worker')[4].data.text.includes('Пришло, пока чат стоял.'));
  assert.equal(fromChat('lead').length, 1);
});

test('the conversation view keeps every text of a page when its cache of texts is renewed', t => {
  const dir = scratch('achat-editor');
  t.after(() => cleanup(dir));
  const root = path.join(dir, 'store');
  mkdirSync(root);
  core.create(root, { chatId: 'test-conversation' });
  for (const id of ['lead', 'worker']) core.join(root, { id, role: `Участник ${id}`, harness: 'editor:fake' });
  const ctx = openChat(root);
  for (let i = 1; i <= 7; i++) send(ctx, { me: 'lead', to: ['worker'], thread: 'work/plan', type: 'note', body: `Текст ${i}.` });
  const texts = options => core.delivery(root, options).messages.map(m => m.text);
  // A small page fills the cache almost to its limit; the next, larger page does not fit beside it.
  assert.deepEqual(texts({ limit: 3, cacheLimit: 4 }), ['Текст 5.', 'Текст 6.', 'Текст 7.']);
  assert.deepEqual(texts({ limit: 7, cacheLimit: 4 }), [1, 2, 3, 4, 5, 6, 7].map(i => `Текст ${i}.`));
  assert.deepEqual(texts({ limit: 4, cacheLimit: 4 }), ['Текст 4.', 'Текст 5.', 'Текст 6.', 'Текст 7.']);
  assert.deepEqual(texts({ limit: 2, cacheLimit: 4 }), ['Текст 6.', 'Текст 7.']);
});

test('the conversation panel: every message with its recipients, what reached them and why something waits', async t => {
  const s = await setup(t);
  const project = s.manager.saveProject({ name: 'Проект', paths: s.folders });
  const chat = await s.manager.createChat({ projectId: project.id, name: 'Чат', agents: [
    { id: 'lead', provider: 'fake', model: 'large', coordinator: true }, { id: 'worker', provider: 'fake', model: 'small' },
    // The last to join: its card, with the whole role text, is unread for the two who joined before it.
    { id: 'tester', provider: 'fake', model: 'small', prompt: 'Длинная роль проверяющего. '.repeat(120) }] });
  assert.deepEqual(await s.manager.delivery(chat.id), { chatId: chat.id, total: 0, messages: [], participants: [] }, 'cards are not part of the conversation');
  await s.manager.startChat(chat.id);
  for (const id of ['lead', 'worker', 'tester']) await s.idle(chat.id, id);
  const ctx = openChat(chat.store);
  const fromChat = id => s.log(chat.id, id).filter(e => e.type === 'input' && e.data.source === 'chat');
  const states = [];
  s.manager.events.on('state', event => states.push(event.chatId));

  // One note to two recipients: both get it in full although the cards of the team are long.
  const note = send(ctx, { me: 'lead', to: ['worker', 'tester'], thread: 'work/plan', type: 'note', body: 'План на сегодня: сборка и проверка.' });
  await until(() => fromChat('worker').length === 1 && fromChat('tester').length === 1, 'the note for both');
  for (const id of ['worker', 'tester']) {
    assert.ok(fromChat(id)[0].data.text.includes('Они приведены ниже целиком'), 'a card does not push the note out of the full form');
    assert.ok(!fromChat(id)[0].data.text.includes('Длинная роль проверяющего'), 'cards are not delivered to sessions of the editor');
    await s.idle(chat.id, id);
  }
  assert.equal(openChat(chat.store).state.participant('worker').read[
    snapshot(ctx).messages.find(m => m.fields.type === 'participant' && m.fields.from === 'tester').id].by, 'membership-context', 'the card is read after handing its context to the agent');
  await until(() => !s.manager.agentRuntime(chat.id, 'worker').deliveryTask && !s.manager.agentRuntime(chat.id, 'tester').deliveryTask, 'the marks');
  let view = await s.manager.delivery(chat.id);
  assert.equal(view.total, 1);
  const [shown] = view.messages;
  assert.deepEqual([shown.id, shown.from, shown.to, shown.thread, shown.type, shown.needsReply, shown.urgent, shown.inReplyTo, shown.text, shown.truncated],
    [note.id, 'lead', ['worker', 'tester'], 'work/plan', 'note', false, false, null, 'План на сегодня: сборка и проверка.', false]);
  assert.match(shown.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(shown.recipients.map(r => [r.id, r.status, r.reason, typeof r.at]), [['worker', 'received', 'inline', 'string'], ['tester', 'received', 'inline', 'string']]);
  assert.ok(states.includes(chat.id), 'the window is told that the conversation changed');
  assert.deepEqual(fromChat('lead'), [], 'the sender gets nothing back');

  // An agent that reads with a chat command is `read`; a replaced message is skipped for who has not read it.
  await s.manager.stopChat(chat.id);
  const first = send(ctx, { me: 'lead', to: ['worker', 'tester'], thread: 'work/plan', type: 'question', needsReply: true, body: 'Черновик вопроса.' });
  read(ctx, { me: 'worker', id: first.id }).commit();
  send(ctx, { me: 'lead', to: ['worker', 'tester'], thread: 'work/plan', type: 'question', needsReply: true, supersedes: first.id, body: 'Вопрос в окончательном виде. ' + 'я'.repeat(7000) });
  view = await s.manager.delivery(chat.id, { limit: 2 });
  assert.deepEqual([view.total, view.messages.length], [3, 2]);
  assert.deepEqual(view.messages[0].recipients.map(r => [r.id, r.status, r.reason]), [['worker', 'received', 'read'], ['tester', 'skipped', 'superseded']]);
  assert.deepEqual(view.messages[1].recipients.map(r => [r.id, r.status, r.reason]), [['worker', 'pending', 'stopped'], ['tester', 'pending', 'stopped']]);
  assert.deepEqual([view.messages[1].text.length, view.messages[1].truncated], [6000, true]);
  const { bodySha } = view.messages[1];
  assert.match(bodySha, /^[0-9a-f]{64}$/);
  assert.equal(view.messages[0].bodySha, undefined);
  assert.deepEqual(await s.manager.deliveryBody(chat.id, bodySha), { body: 'Вопрос в окончательном виде. ' + 'я'.repeat(7000) });
  await assert.rejects(s.manager.deliveryBody(chat.id, 'unlisted'), error => error.code === 'conflict');
  assert.equal(openChat(chat.store).state.participant('tester').read[view.messages[1].id], undefined, 'export does not acknowledge a message');
  assert.equal(openChat(chat.store).state.participant('tester').read[first.id], undefined, 'looking at the panel marks nothing as read');
  await assert.rejects(s.manager.delivery('c-none'), error => error.code === 'not-found');
});
