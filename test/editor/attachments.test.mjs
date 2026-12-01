import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, unlinkSync, openSync, ftruncateSync, closeSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { AttachmentStore, COPY_LIMIT, IMAGE_LIMIT } from '../../src/editor/attachments.mjs';
import { claudeInput, codexInput } from '../../src/editor/providers/inputs.mjs';
import { AttachmentDrafts } from '../../src/editor/ui/attachments.js';
import { scratch, cleanup } from '../core/helpers.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');
function setup(t) { const dir = scratch('achat-attachments'); t.after(() => cleanup(dir)); return { dir, store: new AttachmentStore(dir) }; }

test('attachments: small files become independent copies; large files remain references', async t => {
  const { dir, store } = setup(t);
  const source = path.join(dir, 'отчёт (1) &.txt'); writeFileSync(source, 'original');
  const small = await store.add({ path: source });
  unlinkSync(source);
  assert.equal(small.mode, 'copy'); assert.equal(readFileSync(store.resolve([small.id])[0].path, 'utf8'), 'original');
  const bigPath = path.join(dir, 'large.bin'), fd = openSync(bigPath, 'w'); ftruncateSync(fd, COPY_LIMIT + 1); closeSync(fd);
  const big = await store.add({ path: bigPath });
  assert.equal(big.mode, 'reference'); assert.equal(big.path, bigPath);
  assert.deepEqual(readdirSync(path.join(store.root, big.id)), ['attachment.json']);
  unlinkSync(bigPath); assert.throws(() => store.resolve([big.id]), /недоступен/);
  assert.throws(() => new AttachmentStore(path.join(dir, 'other-chat')).get(small.id), /не найдено/);
});

test('attachments: names, metadata collisions, empty files, unsupported content and size boundaries', async t => {
  const { dir, store } = setup(t);
  const empty = await store.add({ name: '../attachment.json', bytes: Buffer.alloc(0) });
  assert.equal(empty.name, 'attachment.json'); assert.equal(path.basename(empty.path), 'file-attachment.json');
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
