import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, readFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { editorError } from '../../src/editor/layout.mjs';
import { claudeDriver } from '../../src/editor/providers/claude.mjs';
import { randomUUID, randomBytes } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { setup } from './turn-fixture.mjs';
import { taskMarker } from '../../src/editor/ui/task-marker.js';
import { openManager } from '../../src/editor/manager.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';

const base = '/../../tasks';
const fresh = async t => {
  const f = await setup(t);
  await f.manager.startChat(f.chat.id);
  f.live = f.manager.agentRuntime(f.chat.id, 'a');
  f.context = () => f.json('/task-context');
  return f;
};
async function until(condition) {
  for (let i=0; i<500; i++) {
    if (condition()) return;
    await pause(10);
  }
  assert.fail('condition not met');
}
const idle = f => until(() => f.live.session.isIdle() && !f.live.queue.length);
function message({ member, runId, boundary, revision, current, currentVersion }, text, mode = 'new', extra = {}) {
  return { text, taskIntent: { version: 1, id: randomUUID(), member, runId, boundary, revision,
    current, currentVersion, mode, ...(mode === 'new' && { title: 'Sample', source: 'button' }), ...extra } };
}
const queued = ctx => message(ctx, '[new task]\nB', 'new', { source: 'marker', defer: true, cancelKey: randomBytes(32).toString('hex') });
async function edit(f, taskId, closed) {
  const revision = (await f.json(base)).revision;
  const { previewId } = await f.json(base+'/preview',{ kind:'edit', taskId, revision, closed, title:'Sample', decision:'unrated', category:'', complexity:'', parent:null });
  return f.json(base+'/commit',{ previewId, revision, operationId: randomUUID() });
}

test('exact first content line, raw indentation, Russian, English, plain text examples', () => {
  for (const raw of ['[new task]', ' [НОВАЯ ЗАДАЧА] ', '\t \r\n   [Новая Задача]\t', '\r[New Task]'])
    assert.equal(taskMarker(raw + '\r\n body').body, 'body');
  for (const raw of ['    [NEW TASK]', '\t[new task]', 'a\n[new task]', '> [NEW TASK]', '[new  task]', '[new task] A', '~~~\n[NEW TASK]'])
    assert.equal(taskMarker(raw), null);
});

test('new, inherited, use, none and close/reopen. One input on retry across restart, independent teammate', async t => {
  const f = await fresh(t);
  const before = await f.context();
  const first = message(before, '  hi  ');
  const result = await f.json('/input', first);
  assert.equal(result.queued, false);
  assert.equal((await f.json('/input',first)).inputId, result.inputId);
  assert.equal((await f.api('/input',{...first,text:'other'})).status,409);
  await idle(f);
  const current = await f.context();
  assert.equal(current.title, 'Sample');
  assert.equal((await f.json('/../b/task-context')).current, null);
  assert.equal((await f.api('/input',message(before,'late'))).status,409);
  await f.json('/input', message(current, 'second','continue'));
  await idle(f);
  await f.json('/input', message(await f.context(), 'end','none'));
  await idle(f);
  assert.equal((await f.context()).current,null);
  await f.json('/input', message(await f.context(), 'back','use',{ taskId:current.current }));
  await idle(f);
  const detail = await f.json(base+'?taskId='+current.current);
  assert.deepEqual(detail.rows.map(r=>r.main.method).sort(),['choice','inherited','marker']);
  assert.equal(detail.rows.find(r=>r.main.method==='inherited').main.confirmed,false);
  await edit(f,current.current,true);
  await edit(f,current.current,false);
  assert.equal((await f.context()).current,null);
  await f.manager.close({stopAgents:true});
  const m = await openManager(f.options);
  try {
    assert.equal((await m.sendInput(f.chat.id,'a',first)).inputId,result.inputId);
    assert.equal(m.storage.journal(f.chat.id,'a').dialogue.state.rows.length,4);
    assert.equal(m.taskInputs.context(f.chat.id,'a').current,null);
  } finally { await m.close(); }
});

test('choosing A after an unprojected B keeps both continuations on A',async t=>{
  const f = await fresh(t);
  await f.json('/input',message(await f.context(),'first','new',{title:'A'}));
  await idle(f);
  const a=await f.context();
  f.manager.accounting.close();
  await f.json('/input',message(a,'second','new',{title:'B'}));
  await idle(f);
  const cached=()=>f.json('/task-context?cached=1&choices=1');
  const b=await cached();
  assert.equal(b.selectionPending,true);
  assert.notEqual(b.current,a.current);
  assert.ok(b.choices.some(c=>c.id===a.current));
  await f.json('/input',message(b,'back','use',{taskId:a.current}));
  await idle(f);
  assert.equal((await cached()).current,a.current);
  await f.json('/input',message(await cached(),'before projection','continue'));
  await idle(f);
  const after=await f.context();
  assert.equal(after.current,a.current);
  await f.json('/input',message(after,'after projection','continue'));
  await idle(f);
  assert.equal((await f.context()).current,a.current);
  const m=f.manager, chat=m.chat(f.chat.id);
  const data=m.tasks.read(m.project(chat.projectId),chat).data;
  const ordered=Object.keys(data.links).sort((x,y)=>data.facts[x].number-data.facts[y].number);
  assert.deepEqual(ordered.map(k=>data.links[k].main.taskId),[a.current,b.current,a.current,a.current,a.current]);
});

test('cancel is per request and tab, marker runs separately after the active turn, no secret in journal',async t=>{
  const f=await fresh(t);
  await f.json('/input',{text:'/hold'});
  await until(()=>f.live.session.held);
  const active=await f.context();
  assert.equal(active.immediate,false);
  assert.equal((await f.api('/input', message(active,'now'))).status,409);
  const b=queued(active), {id,cancelKey,runId}=b.taskIntent;
  const start=await f.json('/input',b);
  assert.equal(start.queued,true);
  assert.deepEqual(await f.json('/input',b),start);
  assert.equal((await f.api('/input',queued(active))).status,409);
  const cancel={ inputId:id,cancelKey,runId };
  for (const change of [{runId:randomUUID()},{cancelKey:'a'.repeat(64)},{inputId:randomUUID()}])
    assert.equal((await f.api('/task-context/cancel',{...cancel,...change})).status,409);
  assert.equal((await f.api('/task-context/cancel',cancel,await f.getCookie())).status,200);
  assert.equal((await f.json('/input',b)).status,'cancelled');
  const other=queued(active);
  await f.json('/input',other);
  await f.json('/input',{text:'clarification'});
  await idle(f);
  const events=f.journal.read({limit:100}).events;
  assert.ok(!JSON.stringify(events).includes(other.taskIntent.cancelKey));
  assert.equal(f.journal.dialogue.state.rows.length,2);
  assert.equal((await f.json(base)).count,1);
  assert.equal(events.filter(e=>e.type==='input').at(-1).data.text,other.text);
});

test('literal, legacy and external messages do not create tasks. Stop drops pending work',async t=>{
  const f=await fresh(t);
  const raw='[NEW TASK]';
  assert.equal((await f.api('/input',message(await f.context(),raw))).status,400);
  for (const spec of [{text:raw},{text:raw,origin:{source:'telegram'}},message(await f.context(),raw,'continue',{literal:true})]) {
    await f.json('/input',spec);
    await idle(f);
  }
  await f.json('/input',{text:'/hold'});
  await until(()=>f.live.session.held);
  const q=queued(await f.context());
  await f.json('/input',q);
  await f.manager.stopChat(f.chat.id);
  assert.equal((await f.json('/input',q)).status,'cancelled');
  assert.equal((await f.json(base)).count,0);
});

test('real Claude driver needs its own replay and actual model execution, not a local begin', async t => {
  const driver = claudeDriver();
  const executable = fileURLToPath(new URL('./stand-in-claude.mjs',import.meta.url));
  const f = await setup(t, { ...driver, discover: async () => ({ ok:true, executable,
    models:[{id:'p/m',label:'M',efforts:[]}], permissions:['ask'] }) });
  await f.manager.startChat(f.chat.id);
  f.live = f.manager.agentRuntime(f.chat.id,'a');
  const session = f.live.session;
  const ctx = () => f.manager.taskInputs.context(f.chat.id,'a');
  const send = text => f.manager.sendInput(f.chat.id,'a',message(ctx(),text));
  const count = () => Object.keys(f.manager.tasks.read(f.manager.project(f.chat.projectId),f.manager.chat(f.chat.id)).data.tasks).length;
  send('slow measure-usage');
  assert.equal(count(),0);
  await until(()=>session.candidate?.attempt);
  assert.equal(count(),0);
  const assistant = { type:'assistant', session_id:session.id, message:{id:'proof',model:'real',content:[]} };
  for (const extra of [{session_id:'wrong'}, {parent_tool_use_id:'child'},
    {error:true,message:{...assistant.message,id:'bad'}}, {message:{id:'synthetic',model:'<synthetic>'}}])
    session.onEvent({...assistant,...extra});
  assert.equal(count(),0);
  session.onEvent(assistant);
  await until(()=>count()===1);
  assert.equal(count(),1);
  await idle(f);
  send('slow fail');
  await until(()=>session.candidate?.attempt);
  session.onEvent(assistant);
  await idle(f);
  session.onEvent({ ...assistant, message:{id:'late',model:'model',content:[]} });
  assert.equal(count(),1);
  assert.equal(f.journal.dialogue.state.inputs.filter(i=>i.executing).length,1);
  assert.equal(ctx().pending,null);
  assert.equal((await f.json('/token-usage?scope=all')).rows[0].taskUnconfirmed,true);
});

test('a failed projection recovers from rotated primary events without sending, excluding or charging twice',async t=>{
  const f = await fresh(t);
  const { manager, chat, journal } = f;
  journal.partBytes = 1500n;
  const spec = message(await f.context(), 'only one');
  manager.accounting.close();
  const publish = manager.tasks.publish;
  manager.tasks.publish = () => { throw editorError('conflict','errors.tasks.storage'); };
  await f.json('/input',spec);
  await idle(f);
  assert.equal(journal.dialogue.state.rows.length,1);
  assert.equal(f.live.session.turns,1);
  assert.equal(manager.progress.failures.has(chat.id),false);
  assert.throws(()=>manager.progress.ensure(manager.chat(chat.id)), {code:'conflict'});
  const second = message({ ...spec.taskIntent, boundary:f.live.taskBoundary },'second');
  assert.equal((await f.api('/input',second)).status,200);
  await idle(f);
  assert.equal(f.live.session.turns,2);
  manager.tasks.publish = publish;
  const index = journal.parts.paths.index;
  await manager.close({stopAgents:true});
  unlinkSync(index);
  const m=await openManager(f.options);
  try {
    const ctx=m.taskInputs.context(chat.id,'a');
    assert.equal(ctx.title,'Sample');
    assert.equal((await m.sendInput(chat.id,'a',spec)).status,'accepted');
    const data=m.tasks.read(m.project(chat.projectId),m.chat(chat.id)).data;
    assert.equal(Object.keys(data.links).length,2);
    assert.equal(Object.keys(data.tasks).length,2);
    assert.equal(m.storage.journal(chat.id,'a').dialogue.state.rows.length,2);
  } finally { await m.close(); }
});

test('cached picker and follow-up use the accepted choice while the report is offline',async t=>{
  const f=await fresh(t);
  await f.json('/input',message(await f.context(),'first','new',{title:'A'}));
  await idle(f);
  const previous=await f.context();
  f.manager.accounting.close();
  const original=f.manager.tasks.read;
  f.manager.tasks.read=()=>assert.fail('the picker cannot open the report');
  try {
    await f.json('/input',message(previous,'second','new',{title:'B'}));
    await idle(f);
    const now=await f.json('/task-context?cached=1&choices=1');
    assert.equal(now.title,'B');
    assert.equal(now.selectionPending,true);
    assert.ok(now.current && now.current !== previous.current);
    assert.deepEqual(now.choices.map(c=>c.title),['A']);
    await f.json('/input',{text:'continue'});
    await idle(f);
    assert.equal(f.journal.dialogue.state.inputs.at(-1).request.taskId,now.current);
  } finally { f.manager.tasks.read=original; }
});

test('late receipt for a closed and reopened target records facts without replacing current',async t=>{
  const f=await fresh(t);
  const send=async title=>{
    await f.json('/input',message(await f.context(),title,'new',{title}));
    await idle(f);
    return (await f.context()).current;
  };
  const target=await send('B'), current=await send('A');
  const session=f.live.session;
  const sendOriginal=session.send;
  let ack;
  session.send=(_text,_files,{trace})=>{
    const receipt=trace.attempt('turn');
    session.emit('turn-started',{turnId:'late',turnKey:receipt.key});
    ack=()=>receipt.report('accepted');
  };
  await f.json('/input',message(await f.context(),'return','use',{taskId:target}));
  await edit(f,target,true);
  await edit(f,target,false);
  ack(); ack();
  session.emit('turn-completed',{turnId:'late',outcome:'failed',usage:{input:40,output:2,cached:1,reasoning:1}});
  assert.equal((await f.context()).current,current);
  session.send=sendOriginal;
  await f.json('/input',{text:'continue A'});
  await idle(f);
  assert.equal(f.journal.dialogue.state.inputs.at(-1).request.taskId,current);
  const rows=(await f.json(base+'?taskId='+target)).rows;
  assert.equal(rows.length,2);
  assert.equal(rows.find(row=>row.main.method==='choice').metrics.usage.total,42);
});

for (const scenario of ['late proof', 'closed before retry', 'explicitly empty']) test(
  'separate attempt resolves by journal order, ' + scenario, async t => {
  const f = await setup(t);
  const { manager: m, record, journal } = f;
  const chat = m.chat(f.chat.id), agent = m.agent(chat, 'a');
  const data = () => m.tasks.read(m.project(chat.projectId), chat).data;
  const input = (id, mode, taskId, after) => {
    const inputId = randomUUID(), runId = 'fixture';
    const delivery = mode === 'continue' ? 'steer' : 'turn';
    record('input', { runId, inputId, delivery, tracking: 1, source: 'owner', text: mode,
      taskRequest: { id, version: 1, member: agent.generation, name: agent.name, hash: 'a'.repeat(64),
        mode, title: 'Sample', taskId, after, seen: data().revision } });
    return { runId, inputId, attemptId: randomUUID(), delivery: 'turn', turnKey: randomUUID() };
  };
  const ack = attempt => record('input-status', { ...attempt, status: 'accepted' });
  function turn(attempt, accepted, snapshot = {}) {
    const { turnKey } = attempt;
    const turnId = randomUUID();
    record('input-status', { ...attempt, ...snapshot, status: 'sent' });
    record('turn-started', { turnKey, turnId });
    if (accepted) ack(attempt);
    record('turn-completed', { turnKey, turnId, outcome: 'ok', usage: { input: 40, cached: 1, output: 2 } });
  }
  const a = randomUUID(), b = randomUUID(), marker = randomUUID(), dependent = randomUUID();
  turn(input(randomUUID(), 'new', a), true);
  const c = input(dependent, 'continue', a, marker);
  const prior = input(marker, 'new', b);
  turn(prior, scenario !== 'late proof');
  if (scenario === 'closed before retry') {
    await edit(f, b, true);
    await edit(f, b, false);
  }
  turn(c, true, scenario === 'explicitly empty' ? { taskAtStart: null } : { taskAtStartUnknown: true });
  m.progress.ensure(chat);
  const item = journal.dialogue.byRequest.get(dependent);
  if (scenario === 'late proof') {
    assert.equal(Object.keys(data().links).length, 1);
    assert.equal(m.progress.settled.has(item), false);
    ack(prior);
  }
  m.progress.ensure(chat);
  const assigned = id => Object.values(data().links).filter(l => l.main.taskId === id).length;
  assert.equal(assigned(a), 1);
  assert.equal(assigned(b), scenario === 'late proof' ? 2 : 1);
  assert.ok(m.progress.settled.has(item));
});

function synchronousTurn(session, trace) {
  const attempt = trace.attempt('turn');
  const turnId = 'inline';
  session.emit('turn-started', { turnId, turnKey: attempt.key });
  attempt.report('accepted');
  session.emit('turn-completed', { turnId, outcome: 'ok', usage: { input: 40, cached: 1, output: 2 } });
}

test('synchronous marker completion drains the next head exactly once', async t => {
  const f = await fresh(t);
  const { live, manager, chat, journal } = f;
  const session = live.session;
  await until(() => !live.deliveryTask);
  manager.sendInput(chat.id, 'a', { text: '/hold' });
  await until(() => session.held);
  const send = session.send.bind(session);
  let marked = 0;
  session.send = (text, files, options) => {
    if (!text.includes('[new task]')) return send(text, files, options);
    marked++;
    synchronousTurn(session, options.trace);
  };
  assert.ok(manager.sendInput(chat.id, 'a', queued(await f.context())).queued);
  assert.ok(manager.sendInput(chat.id, 'a', { text: 'after', whenBusy: 'queue' }).queued);
  session.release();
  await idle(f);
  assert.equal(marked, 1);
  assert.equal(live.draining, false);
  assert.equal(journal.dialogue.state.rows.length, 3);
  const taskId = (await f.context()).current;
  const detail = await f.json(base + '?taskId=' + taskId);
  assert.deepEqual(detail.rows.map(row => row.number).sort(), [2, 3]);
});

test('cold receipt check returns immediately, shares its scan and reuses only the verified boundary',async t=>{
  const f = await fresh(t), {manager:m,chat:{id}} = f;
  const input = message(await f.context(),'receipt');
  await m.sendInput(id,'a',input);
  await idle(f);
  await m.stopChat(id);
  await f.host.close();
  const restored = await openManager(f.options);
  try {
    const check = async ()=>(await restored.taskInputs.result(id,'a',input.taskIntent.id)).result;
    assert.equal((await check()).status,'checking');
    assert.equal((await check()).status,'checking');
    assert.equal(restored.taskInputs.checking.size,1);
    await Promise.all(restored.taskInputs.checking.values());
    assert.equal((await check()).status,'accepted');
    const file = restored.storage.journalFile(id,'a');
    assert.ok(restored.chat(id).journalThrough.a > 0);
    renameSync(file,file+'.offline');
    try {
      assert.equal((await check()).status,'checking');
      await Promise.all(restored.taskInputs.checking.values());
      assert.equal((await check()).status,'unknown');
      assert.equal((await check()).status,'unknown');
      assert.equal(restored.taskInputs.checking.size,0);
      assert.equal((await restored.taskInputs.reserve(id,'a',input)).status,'unknown');
    } finally { renameSync(file+'.offline',file); }
    assert.equal((await check()).status,'checking');
    await Promise.all(restored.taskInputs.checking.values());
    assert.equal((await check()).status,'accepted');
    assert.equal(restored.storage.journals.size,0);
  } finally { await restored.close(); }
});

test('provider replacement preserves the prior generation in the journal even when reports are offline', async t => {
  const f = await fresh(t);
  const { manager: m, chat: { id }, live } = f;
  await until(() => !live.deliveryTask);
  const before = m.chat(id).agents[0].generation;
  const input = message(await f.context(), 'measured');
  const publish = m.tasks.publish;
  const team = { agents: [{ id: 'a', name: 'a', provider: 'codex', model: 'small' },
    { id: 'b', name: 'b', provider: 'fake', model: 'small' }] };
  m.tasks.publish = () => { throw editorError('conflict', 'errors.tasks.storage'); };
  try {
    live.session.send = (_text, _files, { trace }) => synchronousTurn(live.session, trace);
    await m.sendInput(id, 'a', input);
    assert.equal(m.progress.failures.has(id),false);
    await m.stopChat(id);
    f.options.drivers.codex = { ...fakeDriver(), id: 'codex' };
    await m.updateChat(id,team);
    assert.equal(m.chat(id).agents[0].provider,'codex');
  } finally { m.tasks.publish = publish; }
  assert.equal(m.storage.journal(id,'a').dialogue.state.inputs.at(-1).request.member,before);
  assert.notEqual(m.chat(id).agents[0].generation, before);
  await f.host.close();
  const restored = await openManager(f.options);
  try {
    assert.equal(restored.taskInputs.context(id, 'a').current, null);
    const data = restored.tasks.read(restored.project(f.chat.projectId), restored.chat(id)).data;
    assert.equal(Object.keys(data.tasks).length, 1);
    assert.equal(Object.keys(data.links).length, 1);
    const facts = Object.values(data.facts);
    assert.equal(facts.length, 1);
    assert.equal(facts[0].member, before);
    assert.equal(facts[0].metrics.usage.total, 42);
  } finally { await restored.close(); }
});

test('project checks the primary decisions of every chat before moving or cleaning its first chat', async t => {
  const f = await fresh(t);
  const { manager: m, live: a } = f;
  const first = m.chat(f.chat.id), project = m.project(first.projectId);
  const second = m.chat((await m.createChat({ name: 'Second', projectId: project.id,
    agents: [{ id: 'a', name: 'a', provider: 'fake', model: 'small' }] })).id);
  await m.startChat(second.id);
  const b = m.agentRuntime(second.id, 'a');
  await until(() => !a.deliveryTask && !b.deliveryTask);
  m.sendInput(first.id, 'a', { text: '/hold' });
  await m.sendInput(second.id, 'a', message(m.taskInputs.context(second.id, 'a'), '/hold'));
  await until(() => a.session.held && b.session.held);
  const { id } = m.removeConfirmed('projects', project.id, { name: project.name,
    chats: [first, second].map(c => ({ id: c.id, name: c.name, teamRevision: c.teamRevision ?? 0 })) });
  const job = m.removalJobs.get(id);
  assert.equal(job.result.stage, 'waiting');
  const snapshot = () => m.tasks.read(project, second);
  const before = snapshot().stamp;
  const cleaned = [];
  const primary = m.tasks.primary;
  m.tasks.primary = function (p, c, ...rest) {
    if (c.id === second.id) throw editorError('conflict', 'errors.tasks.storage');
    return primary.call(this, p, c, ...rest);
  };
  const remove = m.drivers.fake.deleteSession;
  m.drivers.fake.deleteSession = async ({ binding }) => { cleaned.push(binding.chatId); return true; };
  try {
    b.session.release();
    await until(() => b.session.isIdle());
    assert.equal(m.progress.failures.has(second.id),false);
    assert.equal(snapshot().stamp, before);
    a.session.release();
    await job.done;
    assert.equal(job.result.stage, 'failed');
    assert.deepEqual(job.result.removed, []);
    assert.deepEqual(cleaned, []);
    assert.equal(m.chat(first.id), first);
    assert.equal(m.chat(second.id), second);
  } finally {
    m.tasks.primary = primary;
    if (remove) m.drivers.fake.deleteSession = remove;
    else delete m.drivers.fake.deleteSession;
  }
  m.progress.ensure(second);
  assert.equal(Object.keys(snapshot().data.links).length, 1);
});

test('removal waits for actual completion and archives primary evidence with the report offline',async t=>{
  const f=await fresh(t);
  await f.json('/input',message(await f.context(),'/hold'));
  await until(()=>f.live.session.held);
  const {manager,chat}=f;
  const q=queued(await f.context());
  await f.json('/input',q);
  manager.accounting.close();
  manager.progress.ensure=manager.teamLinks.refresh=manager.tasks.publish=()=>assert.fail('archive must not calculate a report');
  const {id}=manager.removeConfirmed('chats',chat.id,{ name:chat.name, chats:[
    {id:chat.id,name:chat.name,teamRevision:chat.teamRevision??0}]});
  const job=manager.removalJobs.get(id);
  assert.equal(job.result.stage,'waiting');
  f.live.session.release();
  await job.done;
  assert.equal(job.result.stage,'done',JSON.stringify(job.result));
  const {chatPaths}=await import('../../src/editor/layout.mjs');
  const {Journal}=await import('../../src/editor/journal.mjs');
  const archive=new Journal(chatPaths(job.result.folder).journalFile('a'));
  assert.ok(!archive.problem);
  assert.equal(archive.dialogue.state.inputs.filter(i=>i.request?.mode==='new').length,1);
  assert.equal(archive.dialogue.state.rows.length,1);
});

test('missing attachment at dispatch drops only the queued marker and wakes the next input', async t => {
  const f=await fresh(t);
  await f.json('/input',message(await f.context(),'/hold'));
  await until(()=>f.live.session.held);
  const ctx=await f.context();
  const attachment=await f.manager.attachments(f.chat.id,'a').add({name:'missing.txt',bytes:Buffer.from('example')});
  const b={...queued(ctx),attachments:[attachment.id]};
  await f.json('/input',b);
  await f.json('/input',{text:'C',whenBusy:'queue'});
  unlinkSync(attachment.path);
  f.live.session.release();
  await idle(f);
  assert.equal((await f.json('/input',b)).status,'refused');
  assert.equal(f.live.session.turns,2);
  assert.equal((await f.context()).current,ctx.current);
  assert.equal((await f.json(base)).count,1);
  assert.equal(f.journal.events.filter(e=>e.type==='notice' && e.data.code==='input-failed').length,1);
});

test('post-preflight guard rejects changed selection and removal even with the original flight', async t => {
  const f=await fresh(t);
  await f.json('/input',message(await f.context(),'A'));
  await idle(f);
  const ctx=await f.context();
  let guard;
  f.live.session.send=(_text,_files,options)=>{ guard=options.beforePrompt; };
  await f.json('/input',message(ctx,'B','use',{taskId:ctx.current}));
  guard();
  const rt=f.manager.chatRuntime(f.chat.id);
  rt.removing=true;
  assert.throws(guard,{code:'conflict'});
  rt.removing=false;
  await edit(f,ctx.current,true);
  await edit(f,ctx.current,false);
  assert.throws(guard,{code:'conflict'});
  assert.equal((await f.context()).current,null);
});

test('reserve id before background delivery settles, duplicate cannot start a second turn', async t=>{
  const f=await fresh(t);
  await until(()=>!f.live.deliveryTask);
  const msg=message(await f.context(),'one');
  const {promise,resolve}=Promise.withResolvers();
  f.live.deliveryTask=promise;
  const one=f.manager.sendInput(f.chat.id,'a',msg);
  const duplicate=await f.json('/input',msg);
  assert.equal(duplicate.status,'checking');
  assert.equal((await f.api('/input',{...msg,text:'changed'})).status,409);
  f.live.deliveryTask=null;
  resolve();
  assert.equal((await one).inputId,duplicate.inputId);
  await idle(f);
  assert.equal(f.journal.dialogue.state.rows.length,1);
});
