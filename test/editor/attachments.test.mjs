import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, unlinkSync, openSync, ftruncateSync, closeSync, readdirSync, mkdirSync, renameSync, existsSync } from 'node:fs';
import path from 'node:path';
import { AttachmentStore, COPY_LIMIT, IMAGE_LIMIT } from '../../src/editor/attachments.mjs';
import { claudeInput, codexInput } from '../../src/editor/providers/inputs.mjs';
import { AttachmentDrafts } from '../../src/editor/ui/attachments.js';
import { Storage } from '../../src/editor/storage.mjs';
import { chatPaths, PATH_BUDGET, chatTail } from '../../src/editor/layout.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');
function storeAt(dir, agentId = null) { return new AttachmentStore(dir, agentId, {
  chatId: 'chat-attachments', paths: { files: path.join(dir, 'attachments', 'files'), records: path.join(dir, 'attachments', 'records') },
}); }
function setup(t) {
  const dir = scratch('achat-attachments'); t.after(() => cleanup(dir));
  writeFileSync(path.join(dir, 'chat.json'), JSON.stringify({ id: 'chat-attachments' }));
  return { dir, store: storeAt(dir) };
}

test('attachments: small files become independent copies; large files remain references', async t => {
  const { dir, store } = setup(t);
  const source = path.join(dir, 'отчёт (1) &.txt'); writeFileSync(source, 'original');
  const small = await store.add({ path: source });
  unlinkSync(source);
  assert.equal(small.mode, 'copy'); assert.equal(readFileSync(store.resolve([small.id])[0].path, 'utf8'), 'original');
  const bigPath = path.join(dir, 'large.bin'), fd = openSync(bigPath, 'w'); ftruncateSync(fd, COPY_LIMIT + 1); closeSync(fd);
  const big = await store.add({ path: bigPath });
  assert.equal(big.mode, 'reference'); assert.equal(big.path, bigPath);
  assert.ok(readdirSync(store.records).includes(`${big.id}.json`));
  unlinkSync(bigPath); assert.throws(() => store.resolve([big.id]), /недоступен/);
  assert.throws(() => storeAt(path.join(dir, 'other-chat')).get(small.id), /недоступна/);
});

test('attachments: recipient binding, metadata substitution and same-size copy edits are rejected', async t => {
  const { dir, store } = setup(t);
  const alice = storeAt(dir, 'alice'), bob = storeAt(dir, 'bob');
  const file = await alice.add({ name: 'notes.txt', bytes: Buffer.from('owner') });
  assert.throws(() => bob.resolve([file.id]), /другому участнику/);
  // Reproduce the old attack: payload-side attachment.json is not authoritative anymore.
  writeFileSync(path.join(path.dirname(file.path), 'attachment.json'), JSON.stringify({ ...file, mode: 'reference', path: '/foreign/file' }));
  assert.equal(storeAt(dir, 'alice').resolve([file.id])[0].path, file.path);
  const recordPath = path.join(store.records, `${file.id}.json`);
  const saved = readFileSync(recordPath), record = JSON.parse(saved);
  record.attachment.mode = 'reference'; record.attachment.path = '/foreign/file';
  writeFileSync(recordPath, JSON.stringify(record));
  assert.throws(() => alice.resolve([file.id]), /Запись вложения изменилась/);
  writeFileSync(recordPath, saved);
  writeFileSync(file.path, 'agent');
  assert.throws(() => alice.resolve([file.id]), /Копия вложения изменилась/);
});

test('attachments: unsigned legacy sidecars cannot replace signed records in the new layout', async t => {
  const { store } = setup(t), id = '12345678-1234-4123-8123-123456789abc';
  const folder = path.join(store.root, id); mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'old.png'); writeFileSync(file, png);
  writeFileSync(path.join(folder, 'attachment.json'), JSON.stringify({ id, name: 'old.png', path: file, size: png.length, mode: 'image' }));
  assert.throws(() => store.preview(id), /не найдено/);
  assert.throws(() => store.resolve([id]), /не найдено/);
});

test('attachments: bounded dimensions for every supported raster type and unambiguous filenames', async t => {
  const { store } = setup(t);
  const gif = Buffer.from('474946383961ffffffff', 'hex');
  const jpeg = Buffer.from('ffd8ffc00008087530753000', 'hex');
  const webp = Buffer.alloc(30); webp.write('RIFF'); webp.writeUInt32LE(22, 4); webp.write('WEBPVP8X', 8);
  webp.writeUInt32LE(10, 16); webp.writeUIntLE(29999, 24, 3); webp.writeUIntLE(29999, 27, 3);
  for (const bytes of [gif, jpeg, webp]) {
    const file = await store.add({ bytes, name: 'photo\u202egnp.exe' });
    assert.equal(file.mode, 'copy'); assert.equal(file.name.includes('\u202e'), false);
    assert.throws(() => store.preview(file.id), /Предпросмотр/);
  }
  gif.writeUInt16LE(1, 6); gif.writeUInt16LE(1, 8);
  jpeg.writeUInt16BE(1, 7); jpeg.writeUInt16BE(1, 9);
  webp.writeUIntLE(0, 24, 3); webp.writeUIntLE(0, 27, 3);
  for (const bytes of [gif, jpeg, webp]) assert.equal((await store.add({ bytes })).mode, 'image');
});

test('attachments: names, metadata collisions, empty files, unsupported content and size boundaries', async t => {
  const { dir, store } = setup(t);
  const empty = await store.add({ name: '../attachment.json', bytes: Buffer.alloc(0) });
  assert.equal(empty.name, 'attachment.json'); assert.equal(path.basename(empty.path), `${empty.id}--attachment.json`);
  assert.equal(store.resolve([empty.id])[0].size, 0);
  const svg = await store.add({ name: 'evil.png', bytes: Buffer.from('<svg onload="alert(1)"/>') });
  assert.equal(svg.mode, 'copy'); assert.throws(() => store.preview(svg.id), /Предпросмотр/);
  await assert.rejects(store.add({ path: dir }), /папки/);
  await assert.rejects(store.add({ path: '../relative' }), /полный путь/);
  await assert.rejects(store.add({ bytes: Buffer.alloc(COPY_LIMIT + 1) }), /20 МБ/);
  assert.throws(() => store.get('../../escape'), /идентификатор/);
  assert.throws(() => store.resolve([empty.id, empty.id]), /разных/);
  assert.throws(() => store.resolve(Array(11).fill(empty.id)), /10/);
  writeFileSync(empty.path, 'changed'); assert.throws(() => store.resolve([empty.id]), /изменилась/);
});

test('attachments: direct image blocks for both providers, path text for other files, bounded image batch', async t => {
  const { store } = setup(t);
  const image = await store.add({ name: 'screen.png', bytes: png });
  const doc = await store.add({ name: 'notes.txt', bytes: Buffer.from('notes') });
  assert.deepEqual(store.preview(image.id), { bytes: png, mime: 'image/png' });
  const claude = claudeInput('look', [image, doc]), codex = codexInput('look', [image, doc]);
  assert.deepEqual(claude[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } });
  assert.deepEqual(codex[1], { type: 'localImage', path: image.path });
  assert.equal(claude.length, 2); assert.equal(codex.length, 2);
  assert.ok(claude[0].text.includes(JSON.stringify(doc.path)));
  assert.deepEqual(codexInput('plain'), [{ type: 'text', text: 'plain', text_elements: [] }]);
  const fourMB = Buffer.alloc(IMAGE_LIMIT); png.copy(fourMB);
  const images = await Promise.all(Array.from({ length: 4 }, () => store.add({ name: 'big.png', bytes: fourMB })));
  assert.equal(store.resolve(images.slice(0, 3).map(f => f.id)).length, 3);
  assert.throws(() => store.resolve(images.map(f => f.id)), /12 МБ/);
  const wide = Buffer.from(png); wide.writeUInt32BE(8001, 16);
  assert.equal((await store.add({ bytes: wide, name: 'wide.png' })).mode, 'copy');
});

test('attachments: managed signatures survive moving a stopped chat; old writers never resurrect its root', async t => {
  const base = scratch('attachments-move'); t.after(() => cleanup(base));
  const before = path.join(base, 'before'), after = path.join(base, 'after');
  for (const target of [before, after]) assert.ok(!path.relative(base, target).startsWith('..'));
  mkdirSync(before); writeFileSync(path.join(before, 'chat.json'), JSON.stringify({ id: 'chat-attachments' }));
  const old = storeAt(before, 'alice');
  const file = await old.add({ name: 'отчёт.txt', bytes: Buffer.from('keep') });
  const record = readFileSync(path.join(old.records, `${file.id}.json`));
  assert.equal(path.isAbsolute(JSON.parse(record).attachment.path), false);
  renameSync(before, after);
  await assert.rejects(old.add({ name: 'late.txt', bytes: Buffer.from('late') }), /недоступна/);
  assert.equal(existsSync(before), false);
  const moved = storeAt(after, 'alice');
  assert.deepEqual(readFileSync(path.join(moved.records, `${file.id}.json`)), record);
  assert.equal(readFileSync(moved.resolve([file.id])[0].path, 'utf8'), 'keep');
  writeFileSync(path.join(after, 'chat.json'), JSON.stringify({ id: 'different' }));
  await assert.rejects(moved.add({ name: 'wrong.txt', bytes: Buffer.from('wrong') }), /другому чату/);
});

test('attachments: a long Unicode filename still fits after both chat and project retirement', async t => {
  const base = scratch('att-budget');
  const deepest = 79;
  if (process.platform === 'win32' && base.length + 2 > deepest) { cleanup(base); return t.skip('scratch path is too deep'); }
  const home = path.join(base, process.platform === 'win32' ? 'h'.repeat(deepest - base.length - 1) : 'data');
  const storage = new Storage(home).open();
  t.after(() => { storage.close(); cleanup(base); });
  const project = storage.createProject({ name: 'Проект с очень длинным названием для проверки', paths: [] });
  const chat = await storage.createChat({ projectId: project.id, name: 'Диалог с очень длинным названием для проверки', agents: [] }, {
    createStore: root => { mkdirSync(path.join(root, 'store.git')); writeFileSync(path.join(root, 'store.git', 'HEAD'), 'ref: refs/heads/main\n'); },
  });
  const options = dir => ({ chatId: chat.id, paths: { files: chatPaths(dir).attachmentFilesDir, records: chatPaths(dir).attachmentRecordsDir } });
  const attachmentStore = new AttachmentStore(chat.dir, null, options(chat.dir));
  const name = 'Очень длинное русское имя вложения '.repeat(5) + '.txt';
  const file = await attachmentStore.add({ name, bytes: Buffer.from('retained content') });
  assert.equal(file.name, name);
  assert.ok(Buffer.byteLength(path.basename(file.path), 'utf8') <= 255);
  assert.ok(path.relative(chat.dir, file.path).length + 1 <= chatTail());
  const relative = path.relative(chat.dir, file.path);
  const removedChat = storage.removeChat(chat.id);
  const removedProject = storage.removeProject(project.id);
  const moved = path.join(removedProject.path, 'chats', path.basename(removedChat.path));
  const restored = new AttachmentStore(moved, null, options(moved)).resolve([file.id])[0];
  assert.equal(restored.path, path.join(moved, relative));
  assert.equal(readFileSync(restored.path, 'utf8'), 'retained content');
  if (process.platform === 'win32') assert.ok(restored.path.length <= PATH_BUDGET);
});

test('attachment drafts: async uploads stay with their participant; removing pending never resurrects it', async () => {
  let complete; const errors = [];
  const drafts = new AttachmentDrafts({ upload: async (_, item) => item === 'slow' ? new Promise(resolve => { complete = resolve; }) : { id: item }, error: message => errors.push(message) });
  const work = drafts.add('chat/a', 'chat', ['slow', 'next']);
  const removed = drafts.get('chat/a')[0];
  drafts.remove('chat/a', removed);
  await drafts.add('chat/b', 'chat', ['second']);
  complete({ id: 'removed' }); await work;
  assert.deepEqual(drafts.get('chat/a').map(e => e.file.id), ['next']);
  assert.deepEqual(drafts.get('chat/b').map(e => e.file.id), ['second']);
  await drafts.add('chat/a', 'chat', Array.from({ length: 11 }, (_, i) => String(i)));
  assert.equal(drafts.get('chat/a').length, 10); assert.equal(errors.length, 1);
  drafts.clear('chat/a'); assert.deepEqual(drafts.get('chat/a'), []);
});
