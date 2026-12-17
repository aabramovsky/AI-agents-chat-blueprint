import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync, readFileSync, readdirSync, writeFileSync, appendFileSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { openManager } from '../../src/editor/manager.mjs';
import { Journal } from '../../src/editor/storage.mjs';
import { core } from '../../src/editor/chat-bridge.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { claudeDriver } from '../../src/editor/providers/claude.mjs';
import { openChat, join, send } from '../../src/core/chat.mjs';
import { git } from '../../src/core/git.mjs';
import { BRANCH } from '../../src/core/store.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const member = id => ({ id, name: id, provider: 'fake', model: 'small' });
const confirm = (target, chats) => ({ name: target.name, chats: chats.map(({ id, name, teamRevision }) =>
  ({ id, name, teamRevision: teamRevision ?? 0 })) });
const files = folder => readdirSync(folder).map(name => path.join(folder, name));
async function setup(t) {
  const root = scratch('removal');
  const fake = fakeDriver({ step: 1 });
  const manager = await openManager({ home: path.join(root, 'data'), drivers: { fake }, pollMs: 100 });
  t.after(async () => {
    for (const job of manager.removalJobs.values()) { job.controller.abort(); await job.done; }
    await manager.close({ stopAgents: true });
    cleanup(root);
  });
  const project = manager.saveProject({ name: 'Проект', paths: [root] });
  const make = async (name, ...ids) => {
    const view = await manager.createChat({ projectId: project.id, name, agents: ids.map(member) });
    return manager.chat(view.id);
  };
  const begin = (target, chats = [target]) => {
    const { id } = manager.removeConfirmed(target.projectId ? 'chats' : 'projects', target.id, confirm(target, chats));
    return manager.removalJobs.get(id);
  };
  return { root, fake, m: manager, project, make, begin };
}

test('legacy chat without a journal floor cannot prove absence, new empty slot can',async t=>{
  const {m,make,begin}=await setup(t);
  const chat=await make('Legacy','a');
  delete chat.journalThrough;
  m.storage.saveChat(chat.id);
  const job=begin(chat);
  await job.done;
  assert.equal(job.result.stage,'failed');
  assert.deepEqual(job.result.removed,[]);
  assert.equal(m.chat(chat.id),chat);
  const empty=await make('Empty','a');
  const ok=begin(empty);
  await ok.done;
  assert.equal(ok.result.stage,'done',JSON.stringify(ok.result));
});

test('retiring a member does not depend on a live report and the old choice remains recoverable',async t=>{
  const {m,make}=await setup(t);
  const chat=await make('Offline','a','b');
  await m.startChat(chat.id);
  const ctx=m.taskInputs.context(chat.id,'b');
  const {member:slot,runId,boundary}=ctx;
  m.accounting.close();
  await m.sendInput(chat.id,'b',{text:'one',taskIntent:{version:1,id:randomUUID(),
    member:slot,runId,boundary,mode:'new',title:'B',source:'button'}});
  const live=m.agentRuntime(chat.id,'b');
  for(let i=0;i<200 && !live.session.isIdle();i++) await delay(10);
  assert.ok(live.session.isIdle());
  await m.stopChat(chat.id);
  const ensure=m.progress.ensure;
  m.progress.ensure=m.teamLinks.refresh=()=>assert.fail('report called during retirement');
  await m.updateChat(chat.id,{agents:[member('a')]});
  assert.equal(chat.agents.length,1);
  m.progress.ensure=ensure;
  // Evict the writer cached by verification during retirement, as on a cold open.
  m.storage.journals.delete(chat.id+'/b');
  await m.progress.retained(chat);
  assert.equal(m.storage.journals.has(chat.id+'/b'),false);
  const facts=m.tasks.read(m.project(chat.projectId),chat).data.facts;
  assert.equal(Object.values(facts)[0].member,slot);
});

test('removal waits for final events, retains the original journals, attachments and Git history without exporting', { timeout: 30000 }, async t => {
  const { m, make, begin, root, fake } = await setup(t);
  const chat = await make('Длинный ответ', 'a', 'b');
  await m.startChat(chat.id);
  const ctx = openChat(chat.store);
  join(ctx, { me: 'guest', session: 'outside' });
  send(ctx, { me: 'guest', session: 'outside', to: ['a'], thread: 'notes', type: 'note', body: 'shared-history' });
  const attachment = await m.attachments(chat.id, 'a').add({ name: 'note.txt', bytes: Buffer.from('retained copy') });
  m.record(chat.id, 'a', 'turn-completed', { outcome: 'ok', usage: { input: 41, cached: 9, output: 2 } });
  for (const agent of chat.agents) m.sendInput(chat.id, agent.id, { text: '/hold' });
  const originals = chat.agents.map(agent => m.storage.journalFile(chat.id, agent.id));
  const [a,b] = chat.agents.map(agent => m.agentRuntime(chat.id, agent.id).session);
  const cleaned = [], original = fake.deleteSession;
  fake.deleteSession = async options => {
    assert.equal(m.catalog.chats.some(c => c.id === chat.id), false);
    assert.ok(existsSync(path.join(job.result.folder, 'chat.json')));
    cleaned.push(options.binding.id);
    return original(options);
  };
  const job = begin(chat);
  assert.throws(() => m.sendInput(chat.id, 'a', { text: 'late' }), { code:'conflict' });
  assert.throws(() => begin(chat), { code:'conflict' });
  assert.throws(() => m.startChat(chat.id), { code:'conflict' });
  await delay(5200);
  assert.equal(job.result.stage, 'waiting');
  assert.equal(a.closed, false);
  a.release();
  await delay(60);
  assert.equal(job.result.stage, 'waiting');
  b.release();
  await job.done;
  assert.equal(job.result.stage, 'done', JSON.stringify(job.result));
  assert.equal(job.result.sessions, 2);
  assert.deepEqual(cleaned, chat.agents.map(agent => agent.session.id));
  assert.deepEqual(job.result.unconfirmed, []);
  assert.equal(m.catalog.chats.length, 0);
  assert.ok(existsSync(root));
  assert.equal(existsSync(path.join(m.storage.home, 'deleted-chats-history')), false);
  assert.match(path.basename(job.result.folder), /^\.removed-chat-/);
  const moved = old => path.join(job.result.folder, path.relative(chat.dir, old));
  assert.match(core.archive(moved(chat.store), { chatId: chat.id }).messages.join('\n'), /shared-history/);
  assert.equal(readFileSync(moved(attachment.path), 'utf8'), 'retained copy');
  const journals = originals.map(file => new Journal(moved(file)));
  for (const journal of journals) {
    const turns = journal.read().events.filter(event => event.type === 'turn-completed');
    assert.equal(turns.at(-1).data.outcome, 'ok');
    assert.ok(journal.read().events.some(event => event.type === 'input' && event.data.text === '/hold'));
  }
  assert.equal(journals[0].tokens.summary().input, 41);
  await m.removalAction(job.result.id, 'dismiss');
  assert.equal(m.snapshot().removals, undefined);
});

test('removal cannot discard a storage fault, including a failed input flush with no buffered output', async t => {
  const { m, make, begin, fake } = await setup(t);
  const chat = await make('Recovery', 'a');
  await m.startChat(chat.id);
  await m.stopChat(chat.id);
  const journal = m.storage.journal(chat.id, 'a'), last = journal.last;
  let cleaned = 0;
  fake.deleteSession = async () => { cleaned++; };
  const sync = fs.fsyncSync;
  fs.fsyncSync = () => { throw Error('injected flush fault'); };
  syncBuiltinESMExports();
  try {
    assert.throws(() => m.record(chat.id, 'a', 'input', { text: 'unsent' }, { required: true }), { code: 'storage-unavailable' });
    assert.equal(m.health(chat.id).view().buffered, 0);
    await assert.rejects(m.retryStorage(chat.id), { code: 'storage-unavailable' });
    assert.equal(journal.last, last);
    m.record(chat.id, 'a', 'turn-completed', { outcome: 'ok', usage: { input: 1, cached: 0, output: 7 } });
    const job = begin(chat);
    await job.done;
    assert.equal(job.result.stage, 'failed');
    assert.equal(cleaned, 0);
    assert.equal(m.chat(chat.id), chat);
  } finally { fs.fsyncSync = sync; syncBuiltinESMExports(); }
  await m.retryStorage(chat.id);
  assert.equal(journal.pendingWrite, null);
  const retry = begin(chat);
  await retry.done;
  assert.equal(retry.result.stage, 'done', JSON.stringify(retry.result));
  const saved = new Journal(path.join(retry.result.folder, 'sessions', 'journal', 'a.ndjson'));
  assert.equal(saved.read().events.filter(e => e.data.text === 'unsent').length, 1);
  assert.equal(saved.tokens.summary().output, 7);
  assert.equal(cleaned, 1);
});

test('a guest publication after the worker head check keeps the chat and sessions until a complete retry', async t => {
  const { m, make, begin, fake } = await setup(t);
  m.storage.journalOptions = { partBytes: 170 };
  const chat = await make('Shared', 'a');
  await m.startChat(chat.id);
  await m.stopChat(chat.id);
  const journal = m.storage.journal(chat.id, 'a');
  assert.ok(journal.number > 0);
  const events = [...journal.iterate()];
  const guest = openChat(chat.store);
  join(guest, { me: 'guest', session: 'external' });
  const post = body => send(guest, { me: 'guest', session: 'external', to: ['a'], thread: 'history', type: 'note', body });
  post('before removal');
  let late, cleaned = 0;
  fake.deleteSession = async () => { cleaned++; return true; };
  const link = m.chatRuntime(chat.id).link, call = link.call.bind(link);
  link.call = async (op, args) => {
    const answer = await call(op, args);
    if (op === 'archive') assert.equal(answer.messages, undefined);
    if (!late && op === 'archive' && args.checkHead && answer.matches) late = post('before retirement');
    return answer;
  };
  const job = begin(chat);
  await job.done;
  assert.ok(late);
  assert.equal(job.result.stage, 'failed');
  assert.equal(m.chat(chat.id), chat);
  assert.equal(cleaned, 0);
  const retry = begin(chat);
  await retry.done;
  assert.equal(retry.result.stage, 'done', JSON.stringify(retry.result));
  assert.equal(cleaned, 1);
  const retained = path.join(retry.result.folder, path.relative(chat.dir, chat.store));
  const retainedJournal = new Journal(path.join(retry.result.folder, path.relative(chat.dir, journal.file)));
  assert.deepEqual([...retainedJournal.iterate()], events);
  const content = core.archive(retained, { chatId: chat.id }).messages.join('\n');
  assert.ok(content.includes(late.id) && content.includes('before removal') && content.includes('before retirement'));
  assert.equal(existsSync(path.join(m.storage.home, 'deleted-chats-history')), false);
});

test('a second Git writer cannot commit between final verification and rename, and both paths release the ref', async t => {
  const { m, make, begin } = await setup(t);
  const chat = await make('Locked', 'a'), guest = openChat(chat.store);
  const dir = guest.store.gitDir, head = guest.store.head();
  const verify = gitDir => git(gitDir, ['update-ref', '--stdin'], { input: 'verify ' + BRANCH + ' ' + head + '\n', allowFail: true });
  assert.equal(verify(dir).status, 0);
  let fail = true, retired;
  const remove = m.storage.removeChat.bind(m.storage);
  m.storage.removeChat = id => {
    assert.notEqual(verify(dir).status, 0);
    if (fail) throw Error('injected rename failure');
    retired = remove(id);
    return retired;
  };
  const failed = begin(chat);
  await failed.done;
  assert.equal(failed.result.stage, 'failed');
  assert.equal(verify(dir).status, 0);
  fail = false;
  const retry = begin(chat);
  await retry.done;
  assert.equal(retry.result.stage, 'done', JSON.stringify(retry.result));
  const moved = verify(path.join(retired.path, path.relative(chat.dir, dir)));
  assert.equal(moved.status, 0, moved.stderr);
});

test('a pending Git publication leaves its own lock intact and the chat available', async t => {
  const { m, make, begin } = await setup(t);
  const chat = await make('Writer', 'a');
  const lock = path.join(openChat(chat.store).store.gitDir, BRANCH + '.lock');
  writeFileSync(lock, 'external', { flag: 'wx' });
  const job = begin(chat);
  await job.done;
  assert.equal(job.result.stage, 'failed');
  assert.equal(m.chat(chat.id), chat);
  assert.equal(readFileSync(lock, 'utf8'), 'external');
});

test('a pending chat removal allows project ordering and still protects the chat list', { timeout: 30000 }, async t => {
  const { m, project, root, make, begin } = await setup(t);
  const [a,b] = ['A','B'].map(name => m.saveProject({ name, paths: [root] }).id);
  const ids = () => m.snapshot().projects.map(p => p.id);
  const chat = await make('Pending', 'a');
  await m.startChat(chat.id);
  const live = m.agentRuntime(chat.id, 'a'), session = live.session;
  m.sendInput(chat.id, 'a', { text: '/ask' });
  while (!live.approvals.size) await delay(10);
  const job = begin(chat);
  const previous = ids(), order = [project.id,b,a];
  m.reorderProjects({ previous, order });
  assert.equal(job.result.stage, 'waiting');
  assert.deepEqual(ids(), order);
  assert.throws(() => m.reorderProjects({ previous, order }), { code: 'conflict' });
  assert.throws(() => m.reorderChats(project.id, { previous: [chat.id], order: [chat.id] }), { code: 'conflict' });
  await m.removalAction(job.result.id, 'cancel');
  assert.equal(job.result.stage, 'cancelled');
  assert.equal(live.session, session);
  assert.equal(m.chat(chat.id).projectId, project.id);
  assert.deepEqual(JSON.parse(readFileSync(m.storage.paths.settingsFile)).projectOrder, order);

  const whole = begin(project, [chat]);
  m.reorderProjects({ previous: order, order: [b,a,project.id] });
  m.resolveApproval(chat.id, 'a', [...live.approvals.keys()][0], { decision: 'allow' });
  await whole.done;
  assert.equal(whole.result.stage, 'done', JSON.stringify(whole.result));
  assert.deepEqual(ids(), [b,a]);
  assert.throws(() => m.reorderProjects({ previous: [b,a,project.id], order }), { code: 'conflict' });
});

test('cancel while waiting for approval leaves the session live and allows the owner to approve', { timeout: 20000 }, async t => {
  const { m, make, begin } = await setup(t);
  const chat = await make('Approval', 'a');
  await m.startChat(chat.id);
  const live = m.agentRuntime(chat.id,'a');
  m.sendInput(chat.id,'a',{ text:'/ask' });
  while (!live.approvals.size) await delay(10);
  const job = begin(chat);
  await m.removalAction(job.result.id, 'cancel');
  assert.equal(job.result.stage,'cancelled');
  assert.ok(live.session);
  assert.equal(existsSync(path.join(m.storage.home,'deleted-chats-history')),false);
  const again = begin(chat);
  m.resolveApproval(chat.id,'a', [...live.approvals.keys()][0], { decision:'allow' });
  await again.done;
  assert.equal(again.result.stage,'done', JSON.stringify(again.result));
});

test('project removal checks the confirmation, includes former agents, and stops at a damaged journal', async t => {
  const { m, make, begin, project, root } = await setup(t);
  const a = await make('A', 'lead', 'old');
  const b = await make('B', 'lead');
  await m.startChat(a.id); await m.stopChat(a.id);
  await m.updateChat(a.id, { agents:[member('lead')], teamRevision:a.teamRevision ?? 0 });
  const c = await make('C', 'lead');
  assert.throws(() => begin(project, [a,b]), { code: 'conflict' });
  m.record(b.id, 'lead', 'text', { text:'answer' });
  appendFileSync(m.storage.journalFile(b.id,'lead'), '{bad');
  const job = begin(project,[a,b,c]);
  await job.done;
  assert.equal(job.result.stage,'failed');
  assert.deepEqual(job.result.removed,[], JSON.stringify(job.result));
  assert.equal(job.result.sessions,0);
  assert.deepEqual(m.catalog.chats.map(row => row.id), [a.id,b.id,c.id]);
  assert.equal(m.project(project.id).id,project.id);
  assert.ok(existsSync(root));
});

for (const archived of [false,true]) test('project preflight includes missing former journal, archived='+archived, async t=>{
  const {m,make,project,begin} = await setup(t);
  const first = await make('First','a');
  let second = await make('Second','a','b');
  m.record(second.id,'b','text',{text:'retain'});
  let file = m.storage.journalFile(second.id,'b');
  await m.updateChat(second.id,{agents:[member('a')],teamRevision:second.teamRevision ?? 0});
  second = m.chat(second.id);
  if (archived) {
    const removed = begin(second);
    await removed.done;
    assert.equal(removed.result.stage,'done',JSON.stringify(removed.result));
    file = path.join(removed.result.folder,path.relative(second.dir,file));
  }
  renameSync(file,file+'.away');
  const job = begin(project,archived ? [first] : [first,second]);
  await job.done;
  assert.equal(job.result.stage,'failed');
  assert.deepEqual(job.result.removed,[]);
  assert.equal(m.chat(first.id),first);
  renameSync(file+'.away',file);
  const retry = begin(project,archived ? [first] : [first,second]);
  await retry.done;
  assert.equal(retry.result.stage,'done',JSON.stringify(retry.result));
});

test('split former member history is exported once on request and retained through failed and retried removal', async t => {
  const { m, make, begin, project } = await setup(t);
  m.storage.journalOptions = { partBytes: 200 };
  const chat = await make('Parts', 'lead', 'former');
  const journals = ['lead', 'former'].map(id => m.storage.journal(chat.id, id));
  for (const journal of journals) for (let i = 1; i <= 4; i++)
    journal.append('input', { text: 'line ' + i + ' → ' + 'я'.repeat(75), source: 'owner' });
  const confirmTeam = { agents: [member('lead')], teamRevision: chat.teamRevision ?? 0 };
  const result = await m.updateChat(chat.id, confirmTeam, ['former']);
  const [exported] = result.archives;
  const transcript = readFileSync(exported.file, 'utf8');
  assert.deepEqual([...transcript.matchAll(/line (\d) →/g)].map(m => m[1]), ['1', '2', '3', '4']);
  assert.throws(() => m.requireNewId(chat, 'former'), { code: 'conflict' });

  const former = journals[1];
  const closedPart = former.parts.pathOf(1);
  const original = readFileSync(closedPart);
  writeFileSync(closedPart, Buffer.from(original.toString('utf8').replace('line 2', 'line X')));
  const failed = begin(project, [chat]);
  await failed.done;
  assert.equal(failed.result.stage, 'failed');
  assert.ok(m.catalog.chats.some(candidate => candidate.id === chat.id));
  assert.equal(readFileSync(exported.file, 'utf8'), transcript);
  writeFileSync(closedPart, original);
  const retry = begin(project, [chat]);
  await retry.done;
  assert.equal(retry.result.stage, 'done', JSON.stringify(retry.result));
  const [moved] = files(path.join(retry.result.folder, 'chats'));
  const retained = new Journal(path.join(moved, 'sessions', 'journal', 'former.ndjson'));
  assert.deepEqual([...retained.iterate()].map(event => event.seq), [1, 2, 3, 4]);
  assert.deepEqual(readFileSync(retained.parts.pathOf(1)), original);
  assert.equal(readFileSync(exported.file, 'utf8'), transcript);
});

for (const change of ['replacement', 'in-place', 'before-retirement']) {
  test('retirement rejects a changed active part (' + change + ') and keeps the original session', async t => {
    const { m, make, begin, fake } = await setup(t);
    m.storage.journalOptions = { partBytes: 1200 };
    const chat = await make('Active part', 'a');
    await m.startChat(chat.id);
    await m.stopChat(chat.id);
    const journal = m.storage.journal(chat.id, 'a');
    journal.append('text', { text: 'padding '.repeat(165), done: true });
    journal.append('text', { text: 'stable first record', done: true });
    const last = journal.append('text', { text: 'retained answer A', done: true }).seq;
    assert.ok(journal.number > 0 && journal.previous < last - 1);
    const file = journal.activeFile;
    const original = readFileSync(file);
    const modified = Buffer.from(String(original).replace('retained answer A', 'retained answer B'));
    assert.equal(original.length, modified.length);
    assert.notDeepEqual(original, modified);
    const backup = path.join(path.dirname(journal.file), 'original-active-backup');
    const binding = m.storage.bindingOf(chat.id, 'a');
    let cleaned = 0;
    fake.deleteSession = async () => { cleaned++; return true; };
    if (change === 'replacement') renameSync(file, backup);
    if (change === 'before-retirement') {
      const link = m.chatRuntime(chat.id).link, call = link.call.bind(link);
      let injected = false;
      link.call = async (op, args) => {
        const reply = await call(op, args);
        if (!injected && op === 'archive' && args.checkHead && reply.matches) {
          injected = true;
          writeFileSync(file, modified);
        }
        return reply;
      };
    } else writeFileSync(file, modified);
    const job = begin(chat);
    await job.done;
    assert.equal(job.result.stage, 'failed');
    assert.deepEqual(readFileSync(file), modified);
    assert.equal(cleaned, 0);
    assert.equal(m.chat(chat.id), chat);
    assert.deepEqual(m.storage.bindingOf(chat.id, 'a'), binding);
    await assert.rejects(m.retryStorage(chat.id), { code: 'storage-unavailable' });
    assert.equal(cleaned, 0);
    assert.equal(m.storage.journal(chat.id, 'a'), journal);
    assert.equal(journal.last, last);

    if (change === 'replacement') { unlinkSync(file); renameSync(backup, file); }
    else writeFileSync(file, original);
    await m.retryStorage(chat.id);
    const retry = begin(chat);
    await retry.done;
    assert.equal(retry.result.stage, 'done', JSON.stringify(retry.result));
    assert.equal(cleaned, 1);
    const retained = new Journal(path.join(retry.result.folder, path.relative(chat.dir, journal.file)));
    const saved = [...retained.iterate()].at(-1);
    assert.equal(saved.seq, last);
    assert.equal(saved.data.text, 'retained answer A');
  });
}

test('project retires chats sequentially, reports unsuccessful native cleanup and leaves work files alone', async t => {
  const { m, fake, make, begin, project, root } = await setup(t);
  const work = path.join(root, 'work-file.txt');
  writeFileSync(work,'mine');
  const a = await make('A', 'a'), b = await make('B', 'b');
  await m.startChat(a.id); await m.startChat(b.id);
  const seen = [];
  fake.deleteSession = async ({ binding }) => { seen.push(binding.chatId); if (binding.agentId === 'a') throw Error('offline'); return true; };
  const job = begin(project,[a,b]);
  await assert.rejects(make('Late', 'x'), { code: 'conflict' });
  await job.done;
  assert.equal(job.result.stage,'done', JSON.stringify(job.result));
  assert.deepEqual(seen,[a.id,b.id]);
  assert.equal(job.result.unconfirmed.length,1);
  assert.equal(job.result.unconfirmed[0].agent, 'a');
  assert.match(path.basename(job.result.folder), /^\.removed-p-/);
  const retired = files(path.join(job.result.folder, 'chats'));
  assert.equal(retired.length, 2);
  for (const [chat, id] of [[a,'a'], [b,'b']]) {
    const folder = retired.find(f => path.basename(f).startsWith('.removed-' + chat.id));
    assert.ok(new Journal(path.join(folder, 'sessions', 'journal', id + '.ndjson')).last > 0);
    assert.ok(existsSync(path.join(folder, 'conversation', 'store.git', 'HEAD')));
  }
  assert.equal(existsSync(path.join(m.storage.home,'deleted-chats-history')),false);
  assert.equal(m.catalog.chats.length,0);
  assert.equal(m.catalog.projects.length,0);
  assert.equal(readFileSync(work,'utf8'),'mine');
});

test('an unconfirmed Stop keeps both the listing and provider binding for retry', async t => {
  const { m, make, begin, fake } = await setup(t);
  const chat = await make('Stop', 'a');
  await m.startChat(chat.id);
  const live = m.agentRuntime(chat.id, 'a'), id = chat.agents[0].session.id;
  const close = live.session.close.bind(live.session);
  live.session.close = async () => { throw Error('lost stop'); };
  let cleaned = 0;
  fake.deleteSession = async () => { cleaned++; return true; };
  const job = begin(chat);
  await job.done;
  assert.equal(job.result.stage, 'failed');
  assert.equal(m.chat(chat.id).agents[0].session.id, id);
  assert.equal(cleaned, 0);
  live.session.close = close;
  const next = begin(chat);
  await next.done;
  assert.equal(next.result.stage, 'done', JSON.stringify(next.result));
  assert.equal(cleaned, 1);
});

test('a session also referenced by another chat is never passed to the provider for deletion', async t => {
  const { m, make, begin, fake } = await setup(t);
  const first = await make('One','a'), second = await make('Two','b');
  await m.startChat(first.id);
  await m.stopChat(first.id);
  second.agents[0].session = { ...first.agents[0].session, chatId:second.id, agentId:'b' };
  m.storage.saveBindings(second.id);
  let called = false;
  fake.deleteSession = async () => { called = true; return true; };
  const job = begin(first);
  await job.done;
  assert.equal(job.result.stage, 'done');
  assert.equal(job.result.unconfirmed.length, 1);
  assert.equal(called, false);
});

test('an unlisted child blocks project retirement and an empty project needs no session cleanup', async t => {
  const { m, begin, project, root } = await setup(t);
  const newProject = m.saveProject({ name: 'Empty', paths: [root] });
  const job = begin(newProject, []);
  await job.done;
  assert.equal(job.result.stage,'done');
  mkdirSync(path.join(m.project(project.id).dir,'chats','unknown'));
  assert.throws(() => begin(project, []), { code:'conflict' });
  assert.ok(m.project(project.id));
});

test('Claude cleanup only unlinks a single matching local transcript and rejects a changed identity', async t => {
  const root = scratch('cc-removal');
  t.after(() => cleanup(root));
  const folder = path.join(root, 'projects', 'encoded-root');
  mkdirSync(folder, { recursive: true });
  const binding = { id:randomUUID(), cwd:root };
  const file = path.join(folder,binding.id + '.jsonl'), other = path.join(folder,randomUUID()+'.jsonl');
  const remove = () => claudeDriver().deleteSession({ binding, env:{ CLAUDE_CONFIG_DIR:root } });
  writeFileSync(other,'other');
  writeFileSync(file, JSON.stringify({ sessionId:randomUUID(), cwd:root }));
  assert.equal(await remove(),false);
  writeFileSync(file, JSON.stringify({ sessionId:binding.id, cwd:root }));
  assert.equal(await remove(),true);
  assert.ok(!existsSync(file));
  assert.equal(readFileSync(other,'utf8'),'other');
});
