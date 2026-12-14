import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { openManager } from '../../src/editor/manager.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { openChat, join, leave, send, who } from '../../src/core/chat.mjs';
import { connect } from '../../src/adapters/cli.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) { const end = Date.now() + 60000; while (Date.now() < end) { if (check()) return; await sleep(25); } throw Error('condition timed out'); }
const member = (id, prompt = '') => ({ id, name: id, provider: 'fake', model: 'small', prompt });
async function setup(t, driver = fakeDriver({ step: 1 })) {
  const root = scratch('live-team');
  const manager = await openManager({ home: path.join(root, 'data'), drivers: { fake: driver }, pollMs: 40 });
  t.after(async () => { await manager.close({ stopAgents: true }); cleanup(root); });
  const project = manager.saveProject({ name: 'Project', paths: [root] });
  const chat = await manager.createChat({ projectId: project.id, name: 'Chat', agents: [member('lead')] });
  const log = id => manager.history(chat.id, id).events;
  const live = id => manager.agentRuntime(chat.id, id);
  return { manager, project, chat, root, log, live, ctx: openChat(chat.store) };
}

test('live addition preserves the active turn, starts only the newcomer, and sends roster changes with real input', async t => {
  const x = await setup(t), { manager: m, chat } = x;
  await m.addAgent(chat.id, member('before'));
  assert.equal(x.live('before').session, null);
  await m.startChat(chat.id);
  await m.sendInput(chat.id, 'lead', { text: '/hold' });
  const lead = x.live('lead').session, turn = x.live('lead').turn, before = x.live('before').session;
  const added = await m.addAgent(chat.id, member('later', 'Introduce yourself'));
  assert.equal(added.agents.length, 3);
  await until(() => x.live('later').state === 'idle');
  assert.equal(x.live('lead').session, lead); assert.equal(x.live('lead').turn, turn);
  assert.equal(x.live('before').session, before);
  assert.equal(x.log('lead').filter(e => e.type === 'input').length, 1, 'a role card does not start a turn');
  assert.equal(x.log('before').filter(e => e.type === 'input').length, 0);
  const initial = x.log('later').filter(e => e.type === 'input');
  assert.equal(initial.length, 1); assert.equal(initial[0].data.text, 'Introduce yourself');
  await m.sendInput(chat.id, 'lead', { text: 'Continue' });
  await until(() => x.live('lead').state === 'idle');
  assert.match(x.log('lead').filter(e => e.type === 'input').at(-1).data.membershipContext, /later/);
  await m.stopChat(chat.id); await m.startChat(chat.id);
  assert.equal(x.log('later').filter(e => e.type === 'input' && e.data.source === 'system').length, 1);
});

test('guest connects without project hooks; ordinary info arrives; subscription stop preserves history and permits reconnect by name', async t => {
  const x = await setup(t), { manager: m, chat } = x;
  const invitation = await m.inviteGuest(chat.id, { name: 'Ревьюер' });
  assert.equal(who(x.ctx).length, 0, 'opening instructions joins nobody');
  assert.match(invitation.text, /--guest --inform/);
  await m.startChat(chat.id);
  await connect({ chat: chat.store, as: invitation.id, harness: 'claude', guest: true, inform: true, name: invitation.name, project: x.root }, { env: { CLAUDE_CODE_SESSION_ID: 'outside' } });
  const guests = (await m.guests(chat.id)).guests;
  assert.equal(guests[0].subscription, 'external-wait');
  assert.equal(guests[0].name, 'Ревьюер');
  const context = await m.chatRuntime(chat.id).link.membership('lead');
  assert.ok(context.roster.some(p => p.name === 'Ревьюер' && p.id === invitation.id));
  const note = send(x.ctx, { me: invitation.id, session: 'outside', to: ['lead'], thread: 'hello', type: 'note', body: 'Hello from guest' });
  await until(() => x.log('lead').some(e => e.type === 'input' && e.data.source === 'chat' && e.data.text.includes('Hello from guest')));
  await until(() => x.live('lead').state === 'idle');
  assert.ok(x.ctx.state.participant('lead').read[note.id]);
  await m.stopChat(chat.id);
  assert.equal(x.ctx.state.participant(invitation.id).session.sid, 'outside', 'stopping the team does not own the guest session');
  await m.disconnectGuest(chat.id, invitation.id);
  assert.equal((await m.guests(chat.id)).guests[0].subscription, 'off');
  assert.equal(join(x.ctx, { me: invitation.id, session: 'outside' }).name, 'Ревьюер');
  assert.equal((await m.delivery(chat.id)).messages.some(row => row.id === note.id), true);
  assert.equal(join(x.ctx, { me: 'lead', session: 'outside' }).participant, 'lead');
});

test('failed save is retryable; removing from the launch team preserves history without assigning its old tab to a newcomer', async t => {
  const x = await setup(t), { manager: m, chat } = x;
  const save = m.storage.saveChat.bind(m.storage);
  m.storage.saveChat = () => { throw Error('disk failure'); };
  await assert.rejects(m.addAgent(chat.id, member('fresh')), /disk failure/);
  assert.equal(x.ctx.state.participant('fresh'), null);
  m.storage.saveChat = save;
  await m.addAgent(chat.id, member('fresh'));
  await m.startChat(chat.id);
  await m.stopChat(chat.id);
  const before = x.ctx.store.head();
  await m.updateChat(chat.id, { agents: [member('lead')] });
  assert.equal(x.ctx.store.head(), before);
  assert.ok(who(x.ctx).some(a => a.id === 'fresh'));
  await assert.rejects(m.addAgent(chat.id, member('fresh')), /уже используется/);
  assert.equal(join(x.ctx, { me: 'fresh', session: 'outside' }).participant, 'fresh', 'a former team participant can still return externally');
  assert.ok((await m.guests(chat.id)).guests.some(p => p.id === 'fresh'));
});

test('ordinary member removal keeps the original history and name across restart without touching exports', async t => {
  const { manager: m, chat, root } = await setup(t);
  await m.addAgent(chat.id, { ...member('second'), name: 'Другой агент' });
  await m.startChat(chat.id);
  await m.stopChat(chat.id);
  const home = m.storage.home;
  const oldArchive = path.join(home, 'deleted-chats-history');
  mkdirSync(oldArchive);
  writeFileSync(path.join(oldArchive, 'previous.txt'), 'keep me');
  const file = await m.attachments(chat.id, 'second').add({ name: 'документ', bytes: Buffer.from('saved') });
  m.record(chat.id, 'second', 'input', { source: 'owner', text: 'old message', attachments: [{ id: file.id }] });
  m.record(chat.id, 'second', 'turn-completed', { outcome: 'ok', usage: { input: 27, cached: 10, output: 3 } });
  const before = readFileSync(m.storage.journalFile(chat.id, 'second'));
  const binding = m.storage.bindingOf(chat.id, 'second');
  const result = await m.updateChat(chat.id, { agents: [member('lead')], teamRevision: m.chat(chat.id).teamRevision });
  assert.equal(result.archives, undefined);
  assert.deepEqual(readdirSync(oldArchive), ['previous.txt']);
  assert.equal(readFileSync(path.join(oldArchive, 'previous.txt'), 'utf8'), 'keep me');
  await m.close();
  const reopened = await openManager({ home: path.join(root, 'data'), drivers: { fake: fakeDriver() } });
  try {
    const saved = reopened.chat(chat.id);
    assert.deepEqual(saved.agents.map(a => a.id), ['lead']);
    assert.equal(saved.formerAgents[0].name, 'Другой агент');
    assert.equal(saved.formerAgents[0].id, 'second');
    assert.deepEqual(reopened.storage.bindingOf(chat.id, 'second'), binding);
    const journal = reopened.storage.journal(chat.id, 'second');
    assert.deepEqual(readFileSync(journal.file), before);
    assert.equal(journal.tokens.summary().cached, 10);
    assert.equal(readFileSync(file.path, 'utf8'), 'saved');
    assert.deepEqual(readdirSync(oldArchive), ['previous.txt']);
  } finally { await reopened.close(); }
});

test('only explicitly requested members are exported, leaving the remaining session intact', async t => {
  const { manager: m, chat, project, ctx } = await setup(t);
  await m.addAgent(chat.id, member('other', 'keep prompt'));
  await m.addAgent(chat.id, member('also-removed'));
  await m.startChat(chat.id);
  await m.stopChat(chat.id);
  const current = m.chat(chat.id);
  const other = current.agents[1];
  const nativeId = other.session.id;
  m.record(chat.id, other.id, 'text', { done: true, text: 'private-other-answer' });
  const journal = m.storage.journal(chat.id, 'lead');
  let seq = journal.last;
  const history = [];
  const add = (type, data) => history.push(JSON.stringify({ seq: ++seq, type, data, at: new Date().toISOString() }));
  add('input', { source: 'owner', text: 'first message — начало', attachments: [{ name: 'task.pdf' }] });
  add('input-status', { status: 'accepted', attemptId: 'delivery-metadata' });
  for (let n = 0; n < 4100; n++) add('text', { done: true, text: 'line-' + n + '-end' });
  add('tool', { title: 'test', status: 'completed', output: 'tool result' });
  add('input', { source: 'chat', text: 'from another agent' });
  for (let n = 0; n < 101; n++) add('turn-completed', { model: 'small', outcome: 'ok',
    contextWindow: { used: 100 + n, limit: 400 }, usage: { input: 10, cached: 3, output: 5, reasoning: 1 } });
  add('turn-completed', { outcome: 'interrupted', contextWindow: { used: 90 } });
  add('text', { done: true, text: 'last reply' });
  appendFileSync(journal.file, history.join('\n') + '\n');
  // The fixture just simulated an external append. A running writer must reject
  // that substitution. Open the completed fixture as it would be read on startup.
  assert.throws(() => Array.from(journal.iterate()), { code: 'storage-unavailable' });
  journal.load();
  assert.equal(journal.last, seq);
  const before = readFileSync(journal.file);
  const oldHead = ctx.store.head();
  const saving = m.updateChat(chat.id, { agents: [other], teamRevision: current.teamRevision }, ['lead']);
  await assert.rejects(m.setPermissions(chat.id, other.id, { permissions: other.permissions }), { code: 'conflict' });
  const view = await saving;
  assert.equal(view.agents.length, 1);
  assert.equal(view.agents[0].id, other.id);
  assert.equal(view.agents[0].coordinator, true);
  assert.equal(view.agents[0].prompt, 'keep prompt');
  assert.equal(view.agents[0].session.id, nativeId);
  assert.equal(ctx.store.head(), oldHead);
  assert.deepEqual(readFileSync(journal.file), before);
  assert.equal(view.archives.length, 1);
  const [archive] = view.archives;
  assert.equal(readdirSync(archive.folder).length, 2);
  assert.equal(archive.folder, path.join(m.storage.home, 'deleted-chats-history',
    'Project - ' + project.id, 'Chat - ' + chat.id));
  const text = readFileSync(archive.file, 'utf8');
  for (const content of ['first message — начало', 'task.pdf', 'tool result', 'from another agent', 'last reply'])
    assert.ok(text.includes(content), content);
  assert.equal(text.match(/line-\d+-end/g).length, 4100);
  assert.doesNotMatch(text, /private-other-answer|input-status|delivery-metadata/);
  const usage = JSON.parse(readFileSync(archive.usage, 'utf8'));
  assert.equal(usage.agentId, 'lead');
  assert.deepEqual(usage.summary, { turns: 102, measured: 101, input: 1010, cached: 303, output: 505 });
  assert.equal(usage.turns.length, 102);
  assert.equal(usage.turns[0].reasoning, 1);
  assert.equal(usage.turns[100].contextWindow.used, 200);
  assert.equal(usage.turns[101].input, undefined);
  assert.deepEqual(usage.turns[101].contextWindow, { used: 90, limit: null });
  await m.startChat(chat.id);
  assert.equal(m.chat(chat.id).agents[0].session.id, nativeId);
});

test('member archive counts known costs even when the provider omitted token counters', async t => {
  const { manager: m, chat } = await setup(t);
  await m.addAgent(chat.id, member('second'));
  const report = (cost, usage) => m.record(chat.id, 'second', 'turn-completed', { outcome: 'ok', model: 'p/m', cost, usage });
  const cost = { unit: 'USD', amount: 0.025, source: 'opencode-reported' };
  report(cost);
  report({ ...cost, amount: 0.010 }, { input: 12, cached: 2, output: 4 });
  report({ ...cost, amount: 0 }); // No verified zero price.
  const page = m.tokenHistory(chat.id, 'second');
  assert.deepEqual(page.rows.map(row => row.number), [2]);
  const patch = { agents: [member('lead')], teamRevision: m.chat(chat.id).teamRevision };
  const [archive] = (await m.updateChat(chat.id, patch, ['second'])).archives;
  const usage = JSON.parse(readFileSync(archive.usage, 'utf8'));
  assert.deepEqual(usage.turns[0].cost, cost);
  for (const key of ['input', 'cached', 'output', 'reasoning']) assert.ok(!(key in usage.turns[0]));
  assert.equal(usage.turns[1].cost.amount, 0.010);
  assert.equal(usage.turns[2].cost, undefined);
  assert.deepEqual(usage.summary, { turns: 3, measured: 1, input: 12, cached: 2, output: 4 });
  assert.deepEqual(usage.costs, [{ unit: 'USD', amount: 0.035, measured: 2 }]);
  assert.deepEqual(page.costs, usage.costs);
});

test('archive rejects stale, live, unrelated and damaged requests without losing the member', async t => {
  const { manager: m, chat } = await setup(t);
  await m.addAgent(chat.id, member('second'));
  const teamRevision = m.chat(chat.id).teamRevision;
  const patch = { agents: [member('lead')], teamRevision };
  const archiveRoot = path.join(m.storage.home, 'deleted-chats-history');
  await assert.rejects(m.updateChat(chat.id, { ...patch, teamRevision: 0 }, ['second']), { code: 'conflict' });
  for (const ids of [['lead'], ['second', 'second'], ['../x']])
    await assert.rejects(m.updateChat(chat.id, patch, ids), { code: 'invalid' });
  await assert.rejects(m.updateChat(chat.id, { agents: [], teamRevision }, ['lead']), { code: 'invalid' });
  await m.startChat(chat.id);
  assert.throws(() => m.updateChat(chat.id, patch, ['second']), { code: 'conflict' });
  await m.stopChat(chat.id);
  assert.equal(existsSync(archiveRoot), false);
  writeFileSync(archiveRoot, 'occupied');
  await assert.rejects(m.updateChat(chat.id, patch, ['second']), { code: 'conflict' });
  assert.equal(readFileSync(archiveRoot, 'utf8'), 'occupied');
  unlinkSync(archiveRoot);
  const file = m.storage.journalFile(chat.id, 'second');
  appendFileSync(file, '{"invalid":');
  await assert.rejects(m.updateChat(chat.id, patch, ['second']), { code: 'conflict' });
  assert.equal(m.chat(chat.id).teamRevision, teamRevision);
  assert.equal(m.chat(chat.id).agents.length, 2);
  // Strict verification can reject damage before even creating the export directory.
  const files = existsSync(archiveRoot) ? readdirSync(archiveRoot, { recursive: true }) : [];
  assert.deepEqual(files.filter(name => /\.(json|txt)$/.test(name)), []);
  await assert.rejects(m.updateChat(chat.id, patch, []), { code: 'conflict' });
  await assert.rejects(m.updateChat(chat.id, patch), { code: 'conflict' });
  assert.equal(m.chat(chat.id).agents.length, 2);
  assert.ok(existsSync(file));
});

test('a new tab without a journal can be archived, but export cannot follow a redirected destination', async t => {
  const { manager: m, chat, root } = await setup(t);
  await m.addAgent(chat.id, { ...member('second'), name: '../CON:/restricted*' });
  m.history(chat.id, 'second');
  const patch = { agents: [member('lead')], teamRevision: m.chat(chat.id).teamRevision };
  const archiveRoot = path.join(m.storage.home, 'deleted-chats-history');
  const other = path.join(root, 'elsewhere');
  mkdirSync(other);
  symlinkSync(other, archiveRoot, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(m.updateChat(chat.id, patch, ['second']), { code: 'conflict' });
  assert.deepEqual(readdirSync(other), []);
  unlinkSync(archiveRoot);
  const [item] = (await m.updateChat(chat.id, patch, ['second'])).archives;
  assert.equal(path.dirname(item.file), item.folder);
  assert.ok(item.folder.startsWith(archiveRoot + path.sep));
  assert.equal(JSON.parse(readFileSync(item.usage, 'utf8')).summary.turns, 0);
  assert.ok(readFileSync(item.file, 'utf8').includes('../CON:/restricted*'));
});

test('parallel invitation and live addition do not register anyone before starting', async t => {
  const x = await setup(t), { manager: m, chat } = x;
  m.chatRuntime(chat.id).link = null;
  const [added, invitation, guests] = await Promise.all([
    m.addAgent(chat.id, member('newcomer')), m.inviteGuest(chat.id, { name: 'Саша' }), m.guests(chat.id),
  ]);
  assert.ok(added.agents.some(a => a.id === 'newcomer'));
  assert.match(invitation.id, /^guest-/); assert.deepEqual(guests.guests, []);
  assert.equal(invitation.name, 'Саша'); assert.ok(invitation.text.includes(`--name-base64 ${Buffer.from('Саша').toString('base64')}`));
  assert.equal(x.ctx.state.participant('newcomer'), null);
});

test('stop interrupts a newcomer still waiting for provider readiness and never launches it afterwards', async t => {
  const driver = fakeDriver({ step: 1 }), original = driver.open;
  let closing = false;
  driver.open = (options, emit) => {
    const session = original(options, emit);
    if (options.model === 'delayed') {
      session.ready.catch(() => {});
      let rejectReady;
      session.ready = new Promise((resolve, reject) => { rejectReady = reject; });
      const close = session.close.bind(session);
      session.close = async () => { closing = true; rejectReady(Error('closed during startup')); await close(); };
    }
    return session;
  };
  const x = await setup(t, driver), { manager: m, chat } = x;
  await m.startChat(chat.id);
  await m.addAgent(chat.id, { ...member('slow'), model: 'delayed' });
  assert.equal(x.live('slow').state, 'starting');
  const stopping = m.stopChat(chat.id);
  await assert.rejects(async () => m.addAgent(chat.id, member('too-late')), /запуска или остановки/);
  await stopping;
  assert.equal(closing, true); assert.equal(x.live('slow').session, null);
  assert.equal(x.ctx.state.participant('slow').session, null);
  assert.equal(m.snapshot().chats[0].state, 'stopped');
  assert.equal(x.log('slow').some(e => e.type === 'input'), false);
  assert.equal(x.log('slow').some(e => e.type === 'session' && e.data.state === 'failed'), false);
});

test('owner input is synchronous and keeps steering when the chat helper is unavailable', async t => {
  const x = await setup(t), { manager: m, chat } = x;
  await m.startChat(chat.id);
  m.sendInput(chat.id, 'lead', { text: '/hold' });
  const turn = x.live('lead').turn;
  await m.worker.close();
  const result = m.sendInput(chat.id, 'lead', { text: 'Continue this turn' });
  assert.equal(result.queued, false, 'input is handed over without waiting for the worker');
  assert.equal(x.log('lead').filter(e => e.type === 'input').at(-1).data.delivery, 'steer');
  assert.equal(x.live('lead').turn, turn);
  await until(() => x.live('lead').state === 'idle');
});

test('lost local chat binding resumes the saved provider session without an ownership procedure', async t => {
  const x = await setup(t), { manager: m, chat } = x;
  await m.startChat(chat.id); const native = m.chat(chat.id).agents[0].session.id;
  await m.stopChat(chat.id); unlinkSync(x.ctx.state.participantPath('lead'));
  await m.startChat(chat.id);
  await until(() => x.live('lead').state === 'idle');
  assert.equal(m.chat(chat.id).agents[0].session.id, native);
});

test('an old full-team form cannot silently delete an added participant', async t => {
  const x = await setup(t), { manager: m, chat } = x;
  const revision = m.snapshot().chats[0].teamRevision;
  await m.addAgent(chat.id, member('newer'));
  await assert.rejects(m.updateChat(chat.id, { agents: [member('lead')], teamRevision: revision }), /другом окне/);
  assert.ok(m.chat(chat.id).agents.some(a => a.id === 'newer'));
});
