// Storage of the editor on the agreed layout: descriptors in the folders they describe, no catalog file,
// and nothing made anew in the place of something that has gone.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { StorageHealth } from '../../src/editor/storage-health.mjs';
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, readdirSync, renameSync, rmSync, cpSync } from 'node:fs';
import path from 'node:path';
import { Storage, Journal } from '../../src/editor/storage.mjs';
import { removedName, removedChatRoom, PATH_BUDGET, CHAT_TAIL } from '../../src/editor/layout.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const json = file => JSON.parse(readFileSync(file, 'utf8'));
const list = dir => readdirSync(dir).sort();
/** Stands in for the message store: the storage only needs it to be there. The real one is made in the bridge tests. */
const fakeStore = root => { mkdirSync(path.join(root, 'store.git')); writeFileSync(path.join(root, 'store.git', 'HEAD'), 'ref: refs/heads/main\n'); };
const team = (...ids) => ids.map((id, index) => ({ id, name: `Участник ${id}`, provider: 'fake', model: 'standard', effort: null, prompt: `Роль ${id}`,
  coordinator: index === 0, permissions: 'full', generation: `g-${id}-1`, session: null }));
const unavailable = (kind, definite) => error => error.code === 'storage-unavailable' && error.details.kind === kind && error.details.definite === definite;

function opened(t, label = 'als') {
  const home = path.join(scratch(label), 'data');
  const storages = [];
  t.after(() => { for (const s of storages) s.close(); cleanup(path.dirname(home)); });
  const open = () => { const s = new Storage(home, { language: 'ru' }).open(); storages.push(s); return s; };
  return { home, open, storage: open() };
}
async function seeded(t, label) {
  const ctx = opened(t, label);
  const project = ctx.storage.createProject({ name: 'Новый продукт', paths: [path.resolve('/src/product')] });
  const chat = await ctx.storage.createChat({ projectId: project.id, name: 'Архитектура и реализация', agents: team('lead', 'worker') }, { createStore: fakeStore });
  return { ...ctx, project, chat };
}

test('storage: a project and a chat give the agreed tree, and a restart reads the same view from the descriptors', async t => {
  const { home, open, storage, project, chat } = await seeded(t);
  assert.match(project.id, /^p-[0-9a-f]{16}$/);
  assert.match(chat.id, /^chat-[0-9a-f]{16}$/);
  const projectDir = path.join(home, 'projects', 'Новый продукт');
  const chatDir = path.join(projectDir, 'chats', 'Архитектура и реализация');
  assert.equal(project.dir, projectDir);
  assert.deepEqual([chat.dir, chat.store, chat.projectId, chat.bindings], [chatDir, path.join(chatDir, 'conversation'), project.id, 'ok']);
  assert.deepEqual(list(path.join(home, 'projects')), ['Новый продукт']);
  assert.deepEqual(list(projectDir), ['chats', 'project.json']);
  assert.deepEqual(list(path.join(projectDir, 'chats')), ['Архитектура и реализация'], 'the service folder of the creation is gone');
  assert.deepEqual(list(chatDir), ['chat.json', 'conversation', 'sessions']);
  assert.deepEqual(list(path.join(chatDir, 'sessions')), ['bindings.json', 'journal']);
  assert.deepEqual(json(path.join(projectDir, 'project.json')), { schema: 1, id: project.id, name: 'Новый продукт', paths: project.paths, createdAt: project.createdAt, updatedAt: project.updatedAt });
  const written = json(path.join(chatDir, 'chat.json'));
  assert.deepEqual(Object.keys(written), ['schema', 'id', 'name', 'conversation', 'agents', 'journalThrough', 'createdAt', 'updatedAt'], 'nothing derived is written');
  assert.deepEqual(written.journalThrough, { lead: 0, worker: 0 }, 'each participant starts at an explicit empty journal boundary');
  assert.deepEqual(written.conversation, { kind: 'managed', path: 'conversation' });
  assert.deepEqual(written.agents.map(a => [a.id, a.generation, 'session' in a]), [['lead', 'g-lead-1', false], ['worker', 'g-worker-1', false]]);
  assert.deepEqual(json(path.join(chatDir, 'sessions', 'bindings.json')), { schema: 1, chatId: chat.id, agents: {} }, 'a valid empty file from the start');
  assert.deepEqual([storage.chatDir(chat.id), storage.chatStore(chat.id)], [chat.dir, chat.store]);
  assert.equal(storage.journalFile(chat.id, 'lead'), path.join(chatDir, 'sessions', 'journal', 'lead.ndjson'));
  assert.deepEqual(storage.attachmentDirs(chat.id), { files: path.join(chatDir, 'attachments', 'files'), records: path.join(chatDir, 'attachments', 'records') });
  assert.equal(existsSync(path.join(chatDir, 'attachments')), false, 'asking for a path creates nothing');
  assert.equal(storage.providerDir('fake'), path.join(home, 'state', 'providers', 'fake'));

  // What the manager changes, it saves by name. A new title changes the descriptor, never the folder.
  chat.name = 'Новое название чата';
  chat.agents[0].model = 'careful';
  chat.agents[0].session = { session: 'native-1', generation: 'g-lead-1', cwd: project.paths[0] };
  chat.updatedAt = '2026-12-02T10:00:00.000Z';
  storage.saveChat(chat.id);
  storage.saveBindings(chat.id);
  project.name = 'Продукт 2';
  project.paths.push(path.resolve('/src/tools'));
  storage.saveProject(project.id);
  storage.catalog.settings.executables = { fake: { path: '/bin/fake', source: 'explicit' } };
  storage.saveSettings();
  storage.journal(chat.id, 'lead').append('input', { text: 'привет' });
  assert.deepEqual(list(path.join(projectDir, 'chats')), ['Архитектура и реализация']);
  assert.equal(json(path.join(chatDir, 'chat.json')).agents[0].model, 'careful');
  assert.equal('session' in json(path.join(chatDir, 'chat.json')).agents[0], false);
  assert.deepEqual(json(path.join(home, 'config', 'settings.json')), { schema: 1, language: 'ru', executables: { fake: { path: '/bin/fake', source: 'explicit' } } });

  const view = JSON.parse(JSON.stringify(storage.catalog));
  storage.close();
  const again = open();
  assert.deepEqual(JSON.parse(JSON.stringify(again.catalog)), view);
  assert.deepEqual(again.problems, []);
  assert.deepEqual(again.journal(chat.id, 'lead').read().events.map(e => e.data.text), ['привет']);
  assert.equal(again.hasJournal(chat.id, 'lead'), true);
  assert.equal(again.hasJournal(chat.id, 'worker'), false);
});

test('storage: chats and projects are listed by age; a second one with the same title gets the tail of its id', async t => {
  const { home, storage, project, chat } = await seeded(t);
  const twin = await storage.createChat({ projectId: project.id, name: 'Архитектура и реализация', agents: team('lead') }, { createStore: fakeStore });
  assert.equal(path.basename(twin.dir), `Архитектура и реализация ${twin.id.slice(-6)}`);
  const odd = await storage.createChat({ projectId: project.id, name: '***', agents: team('lead') }, { createStore: fakeStore });
  assert.equal(path.basename(odd.dir), odd.id, 'a title that leaves no folder name is named by the id');
  assert.equal(odd.name, '***', 'and keeps its title');
  const other = storage.createProject({ name: 'новый ПРОДУКТ', paths: [] });
  assert.equal(path.basename(other.dir), `новый ПРОДУКТ ${other.id.slice(-6)}`, 'letter case does not make another folder');
  assert.deepEqual(storage.catalog.chats.map(c => c.id), [chat.id, twin.id, odd.id]);
  assert.deepEqual(storage.catalog.projects.map(p => p.id), [project.id, other.id]);
  assert.deepEqual(list(path.join(home, 'projects')).length, 2);
});

test('storage: a creation that fails leaves nothing; one that was cut short is reported and not touched', async t => {
  const { open, storage, project, chat } = await seeded(t);
  const chats = path.dirname(chat.dir);
  await assert.rejects(storage.createChat({ projectId: project.id, name: 'Не выйдет', agents: team('lead') }, { createStore: () => { throw new Error('git is not installed'); } }), /git is not installed/);
  await assert.rejects(storage.createChat({ projectId: project.id, name: 'Без хранилища', agents: team('lead') }, { createStore: () => {} }), error => error.code === 'invalid');
  await assert.rejects(storage.createChat({ projectId: project.id, name: 'Без поколения', agents: [{ id: 'lead', provider: 'fake' }] }, { createStore: fakeStore }), error => error.code === 'invalid');
  await assert.rejects(storage.createChat({ projectId: project.id, name: 'Дважды', agents: team('lead', 'lead') }, { createStore: fakeStore }), error => error.code === 'invalid');
  await assert.rejects(storage.createChat({ projectId: 'p-0000000000000000', name: 'Нет проекта', agents: team('lead') }, { createStore: fakeStore }), error => error.code === 'not-found');
  assert.throws(() => storage.createProject({ name: '  ', paths: [] }), error => error.code === 'invalid');
  assert.deepEqual(list(chats), [path.basename(chat.dir)], 'no service folder is left by a failure');
  assert.equal(storage.catalog.chats.length, 1);

  // The program died while a chat was being put together.
  const stage = path.join(chats, '.new-chat-0123456789abcdef');
  mkdirSync(path.join(stage, 'conversation'), { recursive: true });
  writeFileSync(path.join(stage, 'operation.json'), JSON.stringify({ schema: 1, kind: 'create-chat', chatId: 'chat-0123456789abcdef' }));
  storage.close();
  const again = open();
  assert.deepEqual(again.catalog.chats.map(c => c.id), [chat.id]);
  assert.deepEqual(again.problems.map(p => [p.kind, p.path]), [['interrupted-create', stage]]);
  assert.equal(existsSync(path.join(stage, 'operation.json')), true, 'nothing is removed by its name alone');
});

test('storage: what cannot be used is reported with its place, and everything else works', async t => {
  const { open, storage, project, chat } = await seeded(t);
  const chats = path.dirname(chat.dir);
  const good = await storage.createChat({ projectId: project.id, name: 'Рабочий', agents: team('lead') }, { createStore: fakeStore });
  const torn = await storage.createChat({ projectId: project.id, name: 'Оборванный', agents: team('lead') }, { createStore: fakeStore });
  const later = await storage.createChat({ projectId: project.id, name: 'Из будущего', agents: team('lead') }, { createStore: fakeStore });
  const zero = await storage.createChat({ projectId: project.id, name: 'Нулевая схема', agents: team('lead') }, { createStore: fakeStore });
  const second = storage.createProject({ name: 'Второй проект', paths: [] });
  const lost = await storage.createChat({ projectId: second.id, name: 'В повреждённом проекте', agents: team('lead') }, { createStore: fakeStore });
  storage.close();

  writeFileSync(path.join(torn.dir, 'chat.json'), '{"schema":1,"id":"chat-');
  writeFileSync(path.join(later.dir, 'chat.json'), JSON.stringify({ ...json(path.join(later.dir, 'chat.json')), schema: 2 }));
  writeFileSync(path.join(zero.dir, 'chat.json'), JSON.stringify({ ...json(path.join(zero.dir, 'chat.json')), schema: 0 }));
  cpSync(chat.dir, path.join(chats, 'Копия вручную'), { recursive: true });           // the owner copied a chat folder in Explorer
  writeFileSync(path.join(second.dir, 'project.json'), 'not json');
  mkdirSync(path.join(chats, 'Пустая папка'));
  writeFileSync(path.join(chats, 'заметка.txt'), 'a file between the chat folders');
  const copy = path.join(chats, 'Копия вручную');

  const again = open();
  assert.deepEqual(again.catalog.projects.map(p => p.id), [project.id]);
  assert.deepEqual(again.catalog.chats.map(c => c.id), [good.id], 'only the chat that is whole and single');
  const found = Object.fromEntries(again.problems.map(p => [p.path, p]));
  assert.equal(found[torn.dir].kind, 'damaged-descriptor');
  assert.equal(found[later.dir].kind, 'unknown-schema');
  assert.equal(found[zero.dir].kind, 'damaged-descriptor', 'a schema below the one this program writes is damage, not an earlier format');
  assert.equal(found[second.dir].kind, 'damaged-descriptor');
  assert.equal(found[path.join(chats, 'Пустая папка')].kind, 'damaged-descriptor');
  const twice = again.problems.find(p => p.kind === 'duplicate-id');
  assert.deepEqual(twice.ids, [chat.id]);
  assert.ok(twice.detail.includes(chat.dir) && twice.detail.includes(copy), 'both folders are named; neither gets a new id');
  assert.equal(again.problems.length, 6, 'the chat of the damaged project is covered by the report on its project');
  assert.throws(() => again.chatDir(lost.id), error => error.code === 'not-found');
  assert.equal(json(path.join(copy, 'chat.json')).id, chat.id);
  assert.equal(readFileSync(path.join(torn.dir, 'chat.json'), 'utf8'), '{"schema":1,"id":"chat-', 'a damaged file is left as found');
  // The rest is usable as usual.
  again.journal(good.id, 'lead').append('input', { text: 'работает' });
  again.catalog.chats[0].name = 'Рабочий, переименован';
  again.saveChat(good.id);
  assert.equal(json(path.join(good.dir, 'chat.json')).name, 'Рабочий, переименован');
});

test('storage: bindings are kept by participant; a lost or damaged file is not an empty one', async t => {
  const { open, storage, chat } = await seeded(t);
  const file = path.join(chat.dir, 'sessions', 'bindings.json');
  const [lead, worker] = chat.agents;
  lead.session = { session: 'native-lead', generation: lead.generation };
  worker.session = { session: 'native-worker', generation: worker.generation };
  storage.saveBindings(chat.id);
  assert.deepEqual(json(file).agents, { lead: lead.session, worker: worker.session });
  assert.deepEqual(storage.bindingOf(chat.id, 'worker'), worker.session);
  assert.notEqual(storage.bindingOf(chat.id, 'worker'), worker.session, 'a copy, not the object of the view');

  // The worker leaves the team. Its record stays in the file, and saving the others does not drop it.
  chat.agents = [lead];
  storage.saveChat(chat.id);
  lead.session = { session: 'native-lead-2', generation: lead.generation, previous: { session: 'native-lead' } };
  storage.saveBindings(chat.id);
  assert.deepEqual(Object.keys(json(file).agents).sort(), ['lead', 'worker']);
  assert.equal(json(file).agents.lead.session, 'native-lead-2');
  // It comes back under a new generation: the manager finds the earlier record and sees that it does not match.
  chat.agents = [lead, { ...team('worker')[0], generation: 'g-worker-2', session: null }];
  storage.saveChat(chat.id);
  assert.deepEqual(storage.bindingOf(chat.id, 'worker'), { session: 'native-worker', generation: 'g-worker-1' });
  storage.saveBindings(chat.id);
  assert.equal(json(file).agents.worker.session, 'native-worker', 'a null session in the view leaves the stored record alone');
  assert.equal(storage.bindingOf(chat.id, 'nobody'), null);
  assert.throws(() => { chat.agents[1].session = 'native'; storage.saveBindings(chat.id); }, error => error.code === 'invalid');
  chat.agents[1].session = null;
  storage.close();

  // After a restart the record is attached by id, whatever its generation.
  let again = open();
  assert.deepEqual(again.catalog.chats[0].agents.map(a => [a.id, a.generation, a.session?.session]), [['lead', 'g-lead-1', 'native-lead-2'], ['worker', 'g-worker-2', 'native-worker']]);
  assert.equal(again.catalog.chats[0].bindings, 'ok');
  again.close();

  const broken = [['missing', () => rmSync(file)], ['damaged', () => writeFileSync(file, '{"schema":1,"chatId":')],
    ['damaged', () => writeFileSync(file, JSON.stringify({ schema: 1, chatId: 'chat-ffffffffffffffff', agents: { lead: { session: 'foreign' } } }))],
    ['damaged', () => writeFileSync(file, JSON.stringify({ schema: 1, chatId: chat.id }))]];
  for (const [state, make] of broken) {
    make();
    again = open();
    const view = again.catalog.chats[0];
    assert.equal(view.bindings, state);
    assert.deepEqual(view.agents.map(a => a.session), [null, null], 'no session is offered');
    assert.equal(again.problems.some(p => p.kind === 'damaged-bindings' && p.path === file), true);
    view.agents[0].session = { session: 'fresh', generation: 'g-lead-1' };
    const before = existsSync(file) ? readFileSync(file, 'utf8') : null;
    assert.throws(() => again.saveBindings(chat.id), error => error.code === 'conflict' && error.details.bindings === state, 'and none is started anew on that ground');
    assert.equal(existsSync(file) ? readFileSync(file, 'utf8') : null, before);
    again.close();
  }
  // The owner decides to go on: the explicit recovery writes a new file.
  again = open();
  again.catalog.chats[0].agents[0].session = { session: 'recovered', generation: 'g-lead-1' };
  again.saveBindings(chat.id, { recover: true });
  assert.deepEqual(json(file), { schema: 1, chatId: chat.id, agents: { lead: { session: 'recovered', generation: 'g-lead-1' } } });
  assert.equal(again.catalog.chats[0].bindings, 'ok');

  // A write that fails leaves what is remembered as it was: the manager can roll its own change back.
  const stored = readFileSync(file, 'utf8');
  rmSync(file);
  mkdirSync(file);                                                 // a folder where the file should be: the replacing rename fails
  again.catalog.chats[0].agents[0].session = { session: 'never written', generation: 'g-lead-1' };
  assert.throws(() => again.saveBindings(chat.id));
  assert.deepEqual(again.bindingOf(chat.id, 'lead'), { session: 'recovered', generation: 'g-lead-1' });
  assert.deepEqual(list(path.dirname(file)), ['bindings.json', 'journal'], 'and no temporary file is left');
  rmSync(file, { recursive: true });
  writeFileSync(file, stored);
  again.close();

  // One record is damaged, the others are whole. The damaged one is not an absent one: its participant gets
  // a marker that calls for an explicit recovery; the whole ones are used; nothing is dropped from the file.
  writeFileSync(file, JSON.stringify({ schema: 1, chatId: chat.id, agents: { lead: 'damaged', worker: { session: 'native-worker', generation: 'g-worker-2' }, ghost: 5 } }));
  again = open();
  const mixed = again.catalog.chats[0];
  assert.equal(mixed.bindings, 'ok');
  assert.equal(mixed.agents[0].session.recoveryRequired, true);
  assert.equal(typeof mixed.agents[0].session.reason, 'string');
  assert.deepEqual(mixed.agents[1].session, { session: 'native-worker', generation: 'g-worker-2' });
  assert.deepEqual(again.problems.map(p => [p.kind, p.path, /participant lead/.test(p.detail)]), [['damaged-bindings', file, true]]);
  assert.equal(again.bindingOf(chat.id, 'ghost').recoveryRequired, true, 'the same for a participant that is not in the team now');
  mixed.agents[1].session = { session: 'native-worker-3', generation: 'g-worker-2' };
  again.saveBindings(chat.id);
  const after = json(file).agents;
  assert.equal(after.worker.session, 'native-worker-3');
  assert.equal(after.lead.recoveryRequired, true, 'the marker is what is stored now: the need for a recovery outlives a restart');
  assert.equal(after.ghost, 5, 'a value that is not ours to understand is written back as it was');
});

test('storage: the chat folder is looked at before every write, and a folder that has gone is never made anew', async t => {
  const { storage, chat } = await seeded(t);
  const journal = storage.journal(chat.id, 'lead');
  journal.append('input', { text: 'first' });
  assert.deepEqual(storage.checkChat(chat.id), { ok: true });

  journal.append('input', { text: 'second' });
  assert.equal(storage.ensureChatDir(chat.id, 'attachments', 'records'), path.join(chat.dir, 'attachments', 'records'));
  for (const bad of ['..', '.', '', 'a/b', 'a\\b']) assert.throws(() => storage.ensureChatDir(chat.id, bad), error => error.code === 'invalid', JSON.stringify(bad));

  // The message store has gone: seen without starting Git.
  const head = path.join(chat.store, 'store.git', 'HEAD');
  renameSync(head, `${head}.away`);
  assert.deepEqual(storage.checkChat(chat.id), { ok: false, kind: 'missing', definite: true, detail: 'the message store is missing',
    detailI18n: { key: 'errors.storage.look.storeMissing', params: {} } });
  assert.throws(() => journal.append('input', { text: 'no store' }), unavailable('missing', true));
  renameSync(`${head}.away`, head);

  // chat.json cannot be read for the moment: nothing is concluded from one look.
  const descriptor = readFileSync(path.join(chat.dir, 'chat.json'), 'utf8');
  writeFileSync(path.join(chat.dir, 'chat.json'), descriptor.slice(0, 20));
  assert.deepEqual([storage.checkChat(chat.id).kind, storage.checkChat(chat.id).definite], ['unreadable', false]);
  assert.throws(() => storage.guardChat(chat.id), unavailable('unreadable', false));
  writeFileSync(path.join(chat.dir, 'chat.json'), descriptor);

  // A descriptor of a later program in the same folder: not ours to judge from one look, and not to write next to.
  writeFileSync(path.join(chat.dir, 'chat.json'), JSON.stringify({ ...JSON.parse(descriptor), schema: 2 }));
  assert.throws(() => journal.append('input', { text: 'later schema' }), unavailable('unreadable', false));
  writeFileSync(path.join(chat.dir, 'chat.json'), descriptor);
  assert.deepEqual(storage.checkChat(chat.id), { ok: true });

  // The folder was renamed by hand.
  const moved = path.join(path.dirname(chat.dir), 'Переименовано вручную');
  renameSync(chat.dir, moved);
  const gone = storage.checkChat(chat.id);
  assert.deepEqual({ ...gone, detailI18n: undefined }, { ok: false, kind: 'missing', definite: true, detail: `the folder of chat ${chat.id} is missing`, detailI18n: undefined });
  assert.deepEqual([gone.detailI18n.key, gone.detailI18n.labels.what.key], ['errors.storage.look.folderMissing', 'errors.storage.subject.chat']);
  assert.throws(() => journal.append('input', { text: 'third' }), unavailable('missing', true));
  assert.throws(() => storage.saveChat(chat.id), unavailable('missing', true));
  assert.throws(() => storage.saveBindings(chat.id), unavailable('missing', true));
  assert.throws(() => storage.ensureChatDir(chat.id, 'attachments'), unavailable('missing', true));
  assert.throws(() => storage.holdChat(chat.id), unavailable('missing', true));
  assert.equal(existsSync(chat.dir), false, 'the old folder is not made anew by any of them');
  assert.deepEqual(journal.read().events.map(e => e.data.text), ['first', 'second'], 'and the refused record took no number');

  // Another chat now stands at the old path.
  mkdirSync(path.join(chat.dir, 'conversation', 'store.git'), { recursive: true });
  writeFileSync(path.join(chat.dir, 'conversation', 'store.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(path.join(chat.dir, 'chat.json'), JSON.stringify({ ...JSON.parse(descriptor), id: 'chat-ffffffffffffffff' }));
  assert.deepEqual([storage.checkChat(chat.id).kind, storage.checkChat(chat.id).definite], ['replaced', true]);
  assert.throws(() => journal.append('input', { text: 'into a stranger' }), unavailable('replaced', true));
  assert.equal(existsSync(path.join(chat.dir, 'sessions')), false, 'nothing is written into the other chat');
});

test('storage: a held chat keeps a file open; on Windows its folder cannot be renamed until it is released', async t => {
  const { storage, chat } = await seeded(t);
  storage.holdChat(chat.id);
  storage.holdChat(chat.id);                                       // holding twice is holding
  const hold = path.join(chat.dir, 'sessions', 'in-use');
  assert.equal(existsSync(hold), true);
  assert.throws(() => storage.removeChat(chat.id), error => error.code === 'conflict');
  const moved = `${chat.dir} 2`;
  if (process.platform === 'win32') {
    assert.throws(() => renameSync(chat.dir, moved), error => ['EPERM', 'EBUSY', 'EACCES'].includes(error.code));
    assert.throws(() => renameSync(path.dirname(path.dirname(chat.dir)), `${path.dirname(path.dirname(chat.dir))} 2`), error => ['EPERM', 'EBUSY', 'EACCES'].includes(error.code),
      'nor the folder of its project');
  }
  storage.releaseChat(chat.id);
  storage.releaseChat(chat.id);
  assert.equal(existsSync(hold), false);
  renameSync(chat.dir, moved);
  assert.equal(existsSync(path.join(moved, 'chat.json')), true);
});

test('storage: removing takes out of the list and keeps every file; the old name is not given again', async t => {
  const { home, open, storage, project, chat } = await seeded(t);
  storage.journal(chat.id, 'lead').append('input', { text: 'keep me' });
  assert.throws(() => storage.removeProject(project.id), error => error.code === 'conflict');
  const chats = path.join(project.dir, 'chats');
  // How much of the name the removed folder keeps depends on how deep the data directory of this run lies.
  const hidden = path.join(chats, removedName(chat.id, 'Архитектура и реализация', removedChatRoom(project.dir)));
  assert.ok(path.basename(hidden).startsWith(`.removed-${chat.id}`));
  // While the folder cannot be checked, nothing is removed and the chat stays in the list.
  const descriptor = readFileSync(path.join(chat.dir, 'chat.json'), 'utf8');
  writeFileSync(path.join(chat.dir, 'chat.json'), descriptor.slice(0, 15));
  assert.throws(() => storage.removeChat(chat.id), unavailable('unreadable', false));
  assert.equal(storage.catalog.chats.length, 1);
  writeFileSync(path.join(chat.dir, 'chat.json'), descriptor);
  assert.deepEqual(storage.removeChat(chat.id), { path: hidden, retained: true }, 'the answer says where the files are now');
  assert.deepEqual(list(chats), [path.basename(hidden)]);
  assert.equal(json(path.join(hidden, 'chat.json')).id, chat.id);
  assert.equal(json(path.join(hidden, 'removed.json')).folder, 'Архитектура и реализация');
  assert.equal(readFileSync(path.join(hidden, 'sessions', 'journal', 'lead.ndjson'), 'utf8').includes('keep me'), true, 'the journal is kept as well');
  assert.equal(existsSync(path.join(hidden, 'conversation', 'store.git', 'HEAD')), true);
  assert.deepEqual(storage.catalog.chats, []);
  assert.throws(() => storage.chatDir(chat.id), error => error.code === 'not-found');

  // A new chat with the old title must not stand at the old path: an agent may still remember that command.
  const next = await storage.createChat({ projectId: project.id, name: 'Архитектура и реализация', agents: team('lead') }, { createStore: fakeStore });
  assert.equal(path.basename(next.dir), `Архитектура и реализация ${next.id.slice(-6)}`);
  storage.removeChat(next.id);
  const goneProject = storage.removeProject(project.id);
  assert.equal(goneProject.retained, true);
  assert.ok(path.basename(goneProject.path).startsWith(`.removed-${project.id}`));
  assert.equal(json(path.join(goneProject.path, 'removed.json')).folder, 'Новый продукт', 'the full name is kept inside, whatever the folder name had room for');
  assert.equal(json(path.join(goneProject.path, 'project.json')).id, project.id);
  assert.deepEqual(list(path.join(home, 'projects')), [path.basename(goneProject.path)]);
  assert.deepEqual(storage.catalog.projects, []);
  const reborn = storage.createProject({ name: 'Новый продукт', paths: [] });
  assert.equal(path.basename(reborn.dir), `Новый продукт ${reborn.id.slice(-6)}`);
  storage.close();
  const again = open();
  assert.deepEqual(again.catalog.projects.map(p => p.id), [reborn.id]);
  assert.deepEqual(again.catalog.chats, []);
  assert.deepEqual(again.problems, [], 'removed folders are not problems');

  // A chat whose folder has gone, or holds another chat, only leaves the list: there is nothing of ours to rename.
  const gone = await again.createChat({ projectId: reborn.id, name: 'Пропавший', agents: team('lead') }, { createStore: fakeStore });
  rmSync(gone.dir, { recursive: true });
  assert.deepEqual(again.removeChat(gone.id), { path: null, retained: false });
  const taken = await again.createChat({ projectId: reborn.id, name: 'Подменённый', agents: team('lead') }, { createStore: fakeStore });
  writeFileSync(path.join(taken.dir, 'chat.json'), JSON.stringify({ ...json(path.join(taken.dir, 'chat.json')), id: 'chat-ffffffffffffffff' }));
  assert.deepEqual(again.removeChat(taken.id), { path: null, retained: false });
  assert.deepEqual(list(path.join(reborn.dir, 'chats')), ['Подменённый'], 'the folder of the other chat is left where it is');
  assert.deepEqual(again.catalog.chats, []);
  // A chat that lost only its message store is still ours, and its files are kept like any other's.
  const hollow = await again.createChat({ projectId: reborn.id, name: 'Без хранилища', agents: team('lead') }, { createStore: fakeStore });
  rmSync(path.join(hollow.store, 'store.git'), { recursive: true });
  assert.equal(again.checkChat(hollow.id).detail, 'the message store is missing');
  assert.equal(again.removeChat(hollow.id).retained, true);
  // A project whose folder has gone only leaves the list.
  rmSync(reborn.dir, { recursive: true });
  assert.deepEqual(again.removeProject(reborn.id), { path: null, retained: false });
});

test('storage: on Windows no path outgrows the budget through the whole life of a chat, also in the deepest data directory', async t => {
  if (process.platform !== 'win32') return t.skip('the path budget is a matter of Windows');
  const base = scratch('alq');
  t.after(() => cleanup(base));
  const deepest = 79;                                              // the longest data directory a project still fits into
  if (base.length + 2 + 5 > deepest) return t.skip(`the scratch folder is too deep for this case: ${base.length}`);
  const home = path.join(base, 'h'.repeat(deepest - base.length - 1 - 5), 'data');
  assert.equal(home.length, deepest);
  const storage = new Storage(home).open();
  t.after(() => storage.close());
  const longest = dir => dir.length + CHAT_TAIL;                   // the chat folder and the longest path below it
  const project = storage.createProject({ name: 'Очень длинное название проекта для проверки длины пути', paths: [] });
  const chat = await storage.createChat({ projectId: project.id, name: 'Очень длинное название чата для проверки длины пути', agents: team('lead') }, { createStore: fakeStore });
  assert.ok(path.basename(project.dir).length >= 27 && path.basename(chat.dir).length >= 30, 'the names are cut, not refused');
  assert.equal(project.name, 'Очень длинное название проекта для проверки длины пути', 'and the titles stay whole');
  assert.ok(longest(chat.dir) <= PATH_BUDGET, `in the list: ${longest(chat.dir)}`);
  // What the attachment store and the journal write lies within the same tail.
  assert.ok(path.join(storage.attachmentDirs(chat.id).records, `${'0'.repeat(36)}.json`).length <= PATH_BUDGET);
  assert.ok(storage.journalFile(chat.id, 'a'.repeat(32)).length <= PATH_BUDGET);

  const chatGone = storage.removeChat(chat.id);
  assert.ok(longest(chatGone.path) <= PATH_BUDGET, `the chat removed: ${longest(chatGone.path)}`);
  const projectGone = storage.removeProject(project.id);
  const both = path.join(projectGone.path, 'chats', path.basename(chatGone.path));
  assert.equal(existsSync(path.join(both, 'chat.json')), true);
  assert.ok(longest(both) <= PATH_BUDGET, `the project removed as well: ${longest(both)}`);
  assert.equal(json(path.join(both, 'removed.json')).folder, path.basename(chat.dir));
  assert.equal(json(path.join(projectGone.path, 'removed.json')).folder, path.basename(project.dir));

  // One character deeper, and a project is refused before anything is created.
  const deeper = path.join(base, 'h'.repeat(deepest - base.length - 1 - 5 + 1), 'data');
  const other = new Storage(deeper).open();
  t.after(() => other.close());
  assert.throws(() => other.createProject({ name: 'Проект', paths: [] }), error => error.code === 'invalid' && /более коротким путём/.test(error.message));
  assert.deepEqual(list(path.join(deeper, 'projects')), []);
});

test('storage: a chat id that survived is not enough when the project or the data directory around it was replaced', async t => {
  const { home, storage, project, chat } = await seeded(t);
  const journal = storage.journal(chat.id, 'lead');
  journal.append('input', { text: 'before' });
  const files = { marker: path.join(home, 'storage.json'), project: path.join(project.dir, 'project.json') };
  const text = { marker: readFileSync(files.marker, 'utf8'), project: readFileSync(files.project, 'utf8') };
  const writers = [
    ['journal', () => journal.append('input', { text: 'must not be written' })],
    ['saveChat', () => storage.saveChat(chat.id)],
    ['saveBindings', () => storage.saveBindings(chat.id)],
    ['saveProject', () => storage.saveProject(project.id)],
    ['ensureChatDir', () => storage.ensureChatDir(chat.id, 'attachments')],
    ['holdChat', () => storage.holdChat(chat.id)],
  ];
  const cases = [
    // The same path now holds another data directory.
    ['marker', JSON.stringify({ ...JSON.parse(text.marker), rootId: 'f'.repeat(32) }), 'replaced', true],
    ['marker', text.marker.slice(0, 12), 'unreadable', false],
    ['marker', JSON.stringify({ ...JSON.parse(text.marker), schema: 3 }), 'unreadable', false],
    ['marker', JSON.stringify({ ...JSON.parse(text.marker), schema: 0 }), 'unreadable', false],
    ['marker', null, 'missing', true],
    // The project folder now holds another project.
    ['project', JSON.stringify({ ...JSON.parse(text.project), id: 'p-ffffffffffffffff' }), 'replaced', true],
    ['project', 'not json', 'unreadable', false],
    ['project', JSON.stringify({ ...JSON.parse(text.project), schema: 2 }), 'unreadable', false],
    ['project', JSON.stringify({ ...JSON.parse(text.project), schema: 0 }), 'unreadable', false],
    ['project', null, 'missing', true],
  ];
  for (const [which, content, kind, definite] of cases) {
    if (content === null) rmSync(files[which]); else writeFileSync(files[which], content);
    const found = storage.checkChat(chat.id);
    assert.deepEqual([found.ok, found.kind, found.definite], [false, kind, definite], `${which}: ${content}`);
    for (const [name, write] of writers) assert.throws(write, unavailable(kind, definite), `${name} with ${which} ${kind}`);
    await assert.rejects(storage.createChat({ projectId: project.id, name: 'Новый', agents: team('lead') }, { createStore: fakeStore }), unavailable(kind, definite));
    if (which === 'marker') {
      assert.throws(() => storage.saveSettings(), unavailable(kind, definite));
      assert.throws(() => storage.createProject({ name: 'Ещё проект', paths: [] }), unavailable(kind, definite));
    }
    writeFileSync(files[which], text[which]);
  }
  assert.equal(existsSync(path.join(chat.dir, 'attachments')), false);
  assert.deepEqual(list(path.dirname(chat.dir)), [path.basename(chat.dir)], 'no chat was started in a project that is not ours');
  assert.deepEqual(storage.checkChat(chat.id), { ok: true });
  assert.equal(journal.append('input', { text: 'after' }).seq, 2, 'put back, everything works and no number was spent');

  // Letting go of a chat removes its marker file only from a folder that is still this chat's, and never fails.
  storage.holdChat(chat.id);
  const hold = path.join(chat.dir, 'sessions', 'in-use');
  const descriptor = readFileSync(path.join(chat.dir, 'chat.json'), 'utf8');
  writeFileSync(path.join(chat.dir, 'chat.json'), JSON.stringify({ ...JSON.parse(descriptor), id: 'chat-ffffffffffffffff' }));
  storage.releaseChat(chat.id);
  assert.equal(existsSync(hold), true, 'what stands at the path now is not ours to tidy');
  writeFileSync(path.join(chat.dir, 'chat.json'), descriptor);
  storage.holdChat(chat.id);
  storage.releaseChat(chat.id);
  assert.equal(existsSync(hold), false);
});

test('storage: settings that cannot be read are reported and not replaced', async t => {
  const { home, open, storage } = await seeded(t);
  const file = path.join(home, 'config', 'settings.json');
  storage.close();
  writeFileSync(file, '{"schema":1,"executables":');
  const again = open();
  assert.deepEqual(again.catalog.settings, {});
  assert.deepEqual(again.problems.map(p => [p.kind, p.path]), [['damaged-settings', file]]);
  again.catalog.settings.executables = {};
  assert.throws(() => again.saveSettings(), error => error.code === 'invalid');
  assert.equal(readFileSync(file, 'utf8'), '{"schema":1,"executables":');
  assert.equal(again.catalog.projects.length, 1, 'projects and chats are read all the same');
  again.close();
  // Settings written under another schema are not ours to read, and not ours to rewrite as schema 1.
  for (const content of [{ schema: 99, executables: { fake: { path: '/later' } } }, { schema: 0, executables: {} }, { executables: {} }, []]) {
    const text = JSON.stringify(content);
    writeFileSync(file, text);
    const other = open();
    assert.deepEqual(other.catalog.settings, {}, text);
    assert.deepEqual(other.problems.map(p => p.kind), ['damaged-settings'], text);
    assert.throws(() => other.saveSettings(), error => error.code === 'invalid', text);
    assert.equal(readFileSync(file, 'utf8'), text);
    other.close();
  }
});

test('storage: two hundred chats are found from their descriptors alone, without starting Git', async t => {
  const { open, storage } = opened(t, 'alm');
  const projects = [storage.createProject({ name: 'Первый', paths: [] }), storage.createProject({ name: 'Второй', paths: [] })];
  for (let i = 0; i < 200; i++) {
    const chat = await storage.createChat({ projectId: projects[i % 2].id, name: `Чат ${i + 1}`, agents: team('lead', 'worker') }, { createStore: fakeStore });
    chat.agents[0].session = { session: `native-${i}`, generation: chat.agents[0].generation };
    storage.saveBindings(chat.id);
  }
  storage.close();
  const git = process.env.ACHAT_GIT;
  process.env.ACHAT_GIT = path.join(path.dirname(projects[0].dir), 'no-such-git');       // any start of Git would fail loudly
  t.after(() => { if (git === undefined) delete process.env.ACHAT_GIT; else process.env.ACHAT_GIT = git; });
  const started = performance.now();
  const again = open();
  const took = performance.now() - started;
  t.diagnostic(`opening a data directory with 200 chats took ${Math.round(took)} ms`);
  assert.equal(again.catalog.chats.length, 200);
  assert.equal(again.catalog.chats.every(chat => chat.agents[0].session?.session.startsWith('native-')), true);
  assert.deepEqual(again.problems, []);
  assert.ok(took < 5000, `took ${Math.round(took)} ms`);
});

test('journal: fsync precedes publication for every event, a failed flush retries the same bytes once', async t => {
  const dir = scratch('journal-flush');
  const file = path.join(dir, 'agent.ndjson'), journal = new Journal(file);
  const stored = [];
  const health = new StorageHealth({
    check: () => ({ ok: true }), changed() {}, resumed() {}, suspend() {}, delays: [60000],
    append: (_, type, data, at) => stored.push(journal.append(type, data, at)),
  });
  const sync = fs.fsyncSync;
  let calls = 0, fail = false;
  fs.fsyncSync = fd => {
    calls++;
    assert.equal(journal.last, stored.length);
    assert.equal(fs.fstatSync(fd).size, fs.statSync(file).size);
    if (fail) throw Object.assign(new Error('injected flush fault'), { code: 'EIO' });
    sync(fd);
  };
  syncBuiltinESMExports();
  try {
    health.record('one', 'input', { text: 'question' }, { required: true });
    health.record('one', 'text', { done: true, text: 'ответ' });
    assert.equal(calls, 2);
    fail = true;
    health.record('one', 'turn-completed', { outcome: 'ok', usage: { input: 10, cached: 3, output: 2 } });
    assert.equal(journal.last, 2);
    assert.equal(journal.tokens.turns, 0);
    assert.equal(health.view().buffered, 1);
    const onDisk = readFileSync(file);
    assert.equal(onDisk.toString().trimEnd().split('\n').length, 3);
    fail = false;
    await health.retry();
    assert.equal(health.view(), null);
    assert.equal(calls, 4);
    assert.deepEqual(readFileSync(file), onDisk);
    assert.deepEqual(stored.map(e => e.seq), [1, 2, 3]);
    assert.deepEqual(new Journal(file).tokens.summary(), { turns: 1, measured: 1, input: 10, cached: 3, output: 2 });
    assert.equal(journal.tokens.turns, 1);
  } finally {
    fs.fsyncSync = sync;
    syncBuiltinESMExports();
    health.close();
    cleanup(dir);
  }
});

test('journal: a partial append resumes only the missing suffix and refuses a different tail', t => {
  const dir = scratch('journal-short');
  const file = path.join(dir, 'agent.ndjson'), journal = new Journal(file);
  const append = fs.appendFileSync, data = { text: 'файлы чата' }, at = new Date().toISOString();
  const failOnce = () => {
    fs.appendFileSync = (fd, bytes) => {
      append(fd, bytes.subarray(0, bytes.length - 8));
      throw new Error('short write');
    };
    syncBuiltinESMExports();
    try { assert.throws(() => journal.append('text', data, at), /short write/); }
    finally { fs.appendFileSync = append; syncBuiltinESMExports(); }
  };
  try {
    failOnce();
    assert.equal(journal.append('text', data, at).seq, 1);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).data, data);
    failOnce();
    append(file, '?');
    const changed = readFileSync(file);
    assert.throws(() => journal.append('text', data, at), /journal tail/i);
    assert.deepEqual(readFileSync(file), changed);
  } finally { cleanup(dir); }
});

test('journal: numbering continues after reopening; a torn last line leaves the intact prefix readable', t => {
  const dir = scratch('alj');
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'agent.ndjson');
  const journal = new Journal(file);
  assert.deepEqual(journal.read(), { events: [], last: 0 });
  for (let i = 1; i <= 5; i++) assert.equal(journal.append('text', { n: i }).seq, i);
  assert.deepEqual(journal.read({ after: 3 }).events.map(e => e.data.n), [4, 5]);
  assert.deepEqual(journal.read({ after: 0, limit: 2 }).events.map(e => e.seq), [1, 2]);
  assert.deepEqual(journal.read({ tail: 2 }).events.map(e => e.seq), [4, 5]);
  assert.equal(journal.read({ after: 5 }).last, 5);

  const intact = readFileSync(file);
  appendFileSync(file, '{"seq":6,"at":"2026-11-30T00:00:00.000Z","type":"text","da');
  const reopened = new Journal(file);
  assert.equal(reopened.last, 5);
  assert.deepEqual(reopened.read({ tail: 2 }).events.map(e => e.seq), [4, 5]);
  const damaged = readFileSync(file);
  assert.throws(() => reopened.append('text', { n: 6 }), { code: 'storage-unavailable' });
  assert.deepEqual(readFileSync(file), damaged);
  writeFileSync(file, intact);
  const again = new Journal(file);
  assert.equal(again.append('text', { n: 6 }).seq, 6);
  assert.deepEqual(again.read({ limit: 100 }).events.map(e => [e.seq, e.data.n]), [[1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6]]);
  assert.deepEqual(again.read({ tail: 0 }).events, []);
  // A journal on its own makes no folder: where its file lives is for its owner to see to.
  const nowhere = new Journal(path.join(dir, 'no such folder', 'agent.ndjson'));
  assert.throws(() => nowhere.append('text', { n: 1 }), error => error.code === 'ENOENT');
  assert.equal(existsSync(path.join(dir, 'no such folder')), false);
  assert.equal(nowhere.last, 0, 'and a record that was not written takes no number');
  // A record that waited in memory is stored with the time it happened, not the time it was written.
  const late = again.append('text', { n: 7 }, '2026-12-01T10:00:00.000Z');
  assert.deepEqual([late.seq, late.at], [7, '2026-12-01T10:00:00.000Z']);
  assert.equal(new Journal(file).read({ tail: 1 }).events[0].at, '2026-12-01T10:00:00.000Z');
});

test('journal: only the latest events stay in memory; older ones are still served from the file', t => {
  const dir = scratch('alj');
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'agent.ndjson');
  const journal = new Journal(file, { cache: 10 });
  for (let i = 1; i <= 45; i++) journal.append('text', { n: i });
  assert.ok(journal.events.length <= 20, `kept in memory: ${journal.events.length}`);
  assert.deepEqual(journal.read({ after: 43 }).events.map(e => e.seq), [44, 45]);
  assert.deepEqual(journal.read({ after: 2, limit: 3 }).events.map(e => e.seq), [3, 4, 5], 'a reader far behind gets what it asked for');
  assert.deepEqual(journal.read({ tail: 3 }).events.map(e => e.seq), [43, 44, 45]);
  assert.deepEqual(journal.read({ tail: 40 }).events.map(e => e.seq), Array.from({ length: 40 }, (_, i) => i + 6));
  const reopened = new Journal(file, { cache: 10 });
  assert.deepEqual([reopened.events.length, reopened.last, reopened.append('text', { n: 46 }).seq], [10, 45, 46]);
  // Paging through everything from the start loses nothing and repeats nothing.
  const seen = [];
  for (let after = 0; ;) {
    const page = reopened.read({ after, limit: 7 }).events;
    if (!page.length) break;
    seen.push(...page.map(e => e.seq));
    after = page.at(-1).seq;
  }
  assert.deepEqual(seen, Array.from({ length: 46 }, (_, i) => i + 1));
});
