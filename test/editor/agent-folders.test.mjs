import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { openManager } from '../../src/editor/manager.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const member = (id, paths = null) => ({ id, name: id, provider: 'fake', model: 'small', paths });
async function setup(t) {
  const root = scratch('agent-folders'), home = path.join(root, 'data');
  const folders = ['MainProject', 'Library', 'Library docs', 'extra'].map(name => path.join(root, name));
  folders.forEach(p => mkdirSync(p));
  const opened = [], driver = fakeDriver({ step: 1 });
  const recording = { ...driver, open(options, emit) { opened.push(options); return driver.open(options, emit); } };
  const x = { root, folders, home, opened };
  x.reopen = async () => {
    await x.m?.close({ stopAgents: true });
    x.m = await openManager({ home, drivers: { fake: recording }, pollMs: 40 });
  };
  t.after(async () => { await x.m?.close({ stopAgents: true }); cleanup(root); });
  await x.reopen();
  x.project = x.m.saveProject({ name: 'MainProject', paths: [folders[0]] });
  x.chat = await x.m.createChat({ projectId: x.project.id, name: 'Team', agents: [member('lead'), member('library', folders.slice(1, 3))] });
  return x;
}

test('agent folders replace project roots in cwd, provider options and instructions, survive reload and copy', async t => {
  const x = await setup(t), { folders: [mainFolder, library, docs], chat } = x;
  await x.reopen();
  const stored = x.m.chat(chat.id);
  assert.equal(stored.agents[0].paths, null);
  assert.deepEqual(stored.agents[1].paths, [library, docs]);
  const copied = await x.m.createChat({ projectId: x.project.id, name: 'Copy', agents: stored.agents });
  assert.deepEqual(copied.agents[1].paths, [library, docs]);
  assert.equal(copied.agents[1].session, null);
  await x.m.startChat(chat.id);
  const main = x.opened.find(o => o.cwd === mainFolder), expert = x.opened.find(o => o.cwd === library);
  assert.deepEqual(main.addDirs, [chat.store]);
  assert.deepEqual(expert.addDirs, [docs, chat.store]);
  assert.ok(expert.instructions.includes(library) && expert.instructions.includes(docs));
  assert.ok(!expert.instructions.includes(mainFolder));
  assert.ok(!main.instructions.includes(library));
  assert.match(expert.instructions, /AGENTS\.md/);
  assert.deepEqual(x.m.chat(chat.id).agents[1].session.projectRoots, [library, docs]);
});

test('inheritance follows project edits; extra roots resume; cwd changes keep the old binding until explicit recovery', async t => {
  const x = await setup(t), { chat, folders: [mainFolder, library, docs, extra] } = x;
  await x.m.startChat(chat.id);
  const previous = x.m.chat(chat.id).agents.map(a => a.session.id);
  await x.m.stopChat(chat.id);
  x.m.saveProject({ ...x.project, paths: [extra, mainFolder] });
  await x.m.updateChat(chat.id, { agents: [member('lead'), member('library', [library, extra])] });
  await x.m.startChat(chat.id);
  assert.deepEqual(x.m.chat(chat.id).agents.map(a => a.session.id), previous);
  assert.deepEqual(x.opened.at(-2).addDirs, [extra, chat.store]);
  assert.equal(x.opened.at(-2).cwd, mainFolder, 'reordering shared project defaults preserves the native cwd');
  assert.ok(x.opened.at(-2).instructions.includes(`- ${mainFolder} (рабочая папка сессии)`));
  assert.ok(!x.opened.at(-2).instructions.includes(`- ${extra} (рабочая папка сессии)`));
  assert.deepEqual(x.opened.at(-1).addDirs, [extra, chat.store]);
  assert.ok(!x.opened.at(-1).instructions.includes(docs));
  await x.m.stopChat(chat.id);
  await x.m.updateChat(chat.id, { agents: [member('lead'), member('library', [extra, library])] });
  await x.m.startChat(chat.id);
  assert.equal(x.m.agentRuntime(chat.id, 'library').state, 'needs-recovery');
  assert.equal(x.m.chat(chat.id).agents[1].session.id, previous[1]);
  await x.m.recover(chat.id, 'library');
  assert.equal(x.opened.at(-1).cwd, extra);
  assert.notEqual(x.m.chat(chat.id).agents[1].session.id, previous[1]);
  await x.m.stopChat(chat.id);
  await x.m.updateChat(chat.id, { agents: [member('lead'), member('library')] });
  assert.equal(x.m.chat(chat.id).agents[1].paths, null, 'reset is inheritance, not a copy');
  x.m.saveProject({ ...x.project, paths: [extra] });
  await x.m.startChat(chat.id);
  assert.equal(x.m.agentRuntime(chat.id, 'library').state, 'idle');
  assert.equal(x.opened.at(-1).cwd, extra);
});

test('an unavailable additional folder is retryable without replacing a saved session', async t => {
  const x = await setup(t), { chat, folders: [mainFolder, library, docs] } = x;
  x.m.saveProject({ ...x.project, paths: [mainFolder, docs] });
  await x.m.startChat(chat.id);
  const before = x.m.chat(chat.id).agents.map(a => a.session.id);
  await x.m.stopChat(chat.id);
  renameSync(docs, `${docs}-offline`);
  await x.m.startChat(chat.id);
  for (const id of ['lead', 'library']) assert.equal(x.m.agentRuntime(chat.id, id).state, 'failed');
  assert.deepEqual(x.m.chat(chat.id).agents.map(a => a.session.id), before);
  renameSync(`${docs}-offline`, docs);
  await x.m.stopChat(chat.id); await x.m.startChat(chat.id);
  for (const id of ['lead', 'library']) assert.equal(x.m.agentRuntime(chat.id, id).state, 'idle');
  assert.deepEqual(x.m.chat(chat.id).agents.map(a => a.session.id), before);
});

test('live add uses the newcomer folders only; invalid lists do not mutate the team', async t => {
  const x = await setup(t), { chat, folders: [mainFolder, library, docs] } = x;
  await x.m.startChat(chat.id);
  const leader = x.m.agentRuntime(chat.id, 'lead').session;
  await x.m.addAgent(chat.id, member('expert', [docs, library]));
  assert.equal(x.m.agentRuntime(chat.id, 'lead').session, leader);
  assert.equal(x.opened.at(-1).cwd, docs);
  assert.deepEqual(x.opened.at(-1).addDirs, [library, chat.store]);
  for (const paths of [[], 'bad', [''], [42], [path.join(x.root, 'missing')]]) {
    await assert.rejects(x.m.addAgent(chat.id, member('invalid', paths)), { code: 'invalid' });
  }
  assert.equal(x.m.chat(chat.id).agents.length, 3);
  assert.throws(() => x.m.updateChat(chat.id, { agents: [member('lead', [library])] }), { code: 'conflict' });
  await x.m.stopChat(chat.id);
  await x.m.updateChat(chat.id, { agents: [member('lead', [mainFolder]), member('library', [library, docs]), member('expert', [docs, library])] });
  const descriptor = JSON.parse(readFileSync(path.join(x.m.storage.chatDir(chat.id), 'chat.json'), 'utf8'));
  assert.deepEqual(descriptor.agents[0].paths, [mainFolder]);
});
