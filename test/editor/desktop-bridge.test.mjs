import test from "node:test";
import assert from "node:assert/strict";
import { revealInDesktop, readClipboardInDesktop, filePathsInDesktop, pickFolderInDesktop, saveMessageInDesktop } from "../../src/editor/ui/desktop.js";
import { useCatalogs, setLanguage } from "../../src/editor/ui/i18n.js";
import { catalogs } from "../../src/i18n/node.mjs";

// The window renders its messages from the catalogs; these checks read the Russian texts.
useCatalogs(catalogs);
setLanguage("ru");

function bridge() {
  const listeners = new Set(), sent = [];
  return {
    listeners, sent,
    addEventListener: (_, listener) => listeners.add(listener),
    removeEventListener: (_, listener) => listeners.delete(listener),
    postMessage: message => sent.push(message),
    reply: data => { for (const listener of listeners) listener({ data }); },
  };
}

test('save a message: content without a destination, correlated success, cancel and failure', async () => {
  const b = bridge();
  const first = saveMessageInDesktop('html', '<strong>Пример</strong>', { bridge: b });
  const { id } = b.sent[0];
  assert.deepEqual(b.sent[0], { type: 'save-message', id, format: 'html', content: '<strong>Пример</strong>' });
  b.reply({ type: 'folder-result', id, ok: true });
  b.reply({ type: 'save-result', id: 'unrelated', ok: true, saved: false });
  assert.equal(b.listeners.size, 1);
  b.reply({ type: 'save-result', id, ok: true, saved: true });
  assert.equal(await first, true);
  const second = saveMessageInDesktop('txt', 'Ж', { bridge: b });
  b.reply({ type: 'save-result', id: b.sent[1].id, ok: true, saved: false });
  assert.equal(await second, false);
  const failed = saveMessageInDesktop('txt', 'Ж', { bridge: b });
  b.reply({ type: 'save-result', id: b.sent[2].id, ok: false, code: 'picker-busy' });
  await assert.rejects(failed, { code: 'picker-busy' });
  assert.equal(b.listeners.size, 0);
  assert.equal(b.sent.length, 3);
});

test('desktop folder picker: selected path and cancellation resolve only their own request', async () => {
  const b = bridge();
  const first = pickFolderInDesktop('P:\\проект (1)', { bridge: b });
  const second = pickFolderInDesktop('', { bridge: b });
  assert.equal(b.sent[0].type, 'pick-folder');
  assert.equal(b.sent[0].path, 'P:\\проект (1)');
  let completed = false;
  first.then(() => { completed = true; });
  b.reply({ type: 'reveal-result', id: b.sent[0].id, ok: true, path: 'wrong' });
  b.reply({ type: 'folder-result', id: 'unrelated', ok: true, path: 'wrong' });
  b.reply({ type: 'folder-result', id: b.sent[1].id, ok: true, path: null });
  assert.deepEqual(await second, { path: null }, 'Cancel is a successful no-op');
  assert.equal(completed, false);
  b.reply({ type: 'folder-result', id: b.sent[0].id, ok: true, path: 'P:\\выбрано & папка' });
  assert.deepEqual(await first, { path: 'P:\\выбрано & папка' });
  assert.equal(b.listeners.size, 0);
});

test('desktop folder picker: native errors and failed dispatch release listeners without retrying', async () => {
  const b = bridge();
  const pending = pickFolderInDesktop('', { bridge: b });
  b.reply({ type: 'folder-result', id: b.sent[0].id, ok: false, error: 'Выбор папки уже открыт.' });
  await assert.rejects(pending, /уже открыт/);
  await assert.rejects(pickFolderInDesktop('', { bridge: b, timeoutMs: 5 }), /не ответило/);
  assert.equal(b.sent.length, 2);
  b.postMessage = () => { throw new Error('Window closed'); };
  await assert.rejects(pickFolderInDesktop('', { bridge: b }), /Window closed/);
  assert.equal(b.listeners.size, 0);
});

test('desktop attachments: native clipboard and File objects use correlated responses and clean listeners', async () => {
  const b = bridge(), files = [{ name: 'large.bin', size: 1000000000 }];
  let objects;
  b.postMessageWithAdditionalObjects = (message, values) => { b.sent.push(message); objects = values; };
  const clipboard = readClipboardInDesktop({ bridge: b });
  const drop = filePathsInDesktop(files, { bridge: b });
  assert.equal(objects, files);
  b.reply({ type: 'attachment-result', id: b.sent[1].id, ok: true, data: { paths: ['P:\\large.bin'] } });
  assert.deepEqual(await drop, { paths: ['P:\\large.bin'] });
  b.reply({ type: 'attachment-result', id: b.sent[0].id, ok: true, data: { text: 'обычный текст' } });
  assert.deepEqual(await clipboard, { text: 'обычный текст' });
  await assert.rejects(readClipboardInDesktop({ bridge: b, timeoutMs: 5 }), /не ответило/);
  assert.equal(b.listeners.size, 0);
});

test("desktop reveal: wait for the matching native result, not just message dispatch", async () => {
  const b = bridge();
  const first = revealInDesktop("P:\\one.txt", { bridge: b });
  const second = revealInDesktop("P:\\отчёт (1), &.txt", { bridge: b });
  let completed = false;
  first.then(() => { completed = true; });
  b.reply({ type: "other", id: b.sent[0].id, ok: true });
  b.reply({ type: "reveal-result", id: "unknown", ok: true });
  b.reply({ type: "reveal-result", id: b.sent[1].id, ok: true });
  await second;
  assert.equal(completed, false);
  assert.equal(b.listeners.size, 1);
  assert.equal(b.sent[1].path, "P:\\отчёт (1), &.txt");
  b.reply({ type: "reveal-result", id: b.sent[0].id, ok: true });
  await first;
  assert.equal(b.listeners.size, 0);
});

test("desktop reveal: report native failure and timeout, clean up, never retry an uncertain action", async () => {
  const b = bridge();
  const failed = revealInDesktop("P:\\missing.txt", { bridge: b });
  b.reply({ type: "reveal-result", id: b.sent[0].id, ok: false, error: "Файл удалён" });
  await assert.rejects(failed, /Файл удалён/);
  await assert.rejects(revealInDesktop("P:\\one.txt", { bridge: b, timeoutMs: 10 }), /не подтвердил/);
  assert.equal(b.listeners.size, 0);
  assert.equal(b.sent.length, 2);
  b.postMessage = () => { throw new Error("Окно закрыто"); };
  await assert.rejects(revealInDesktop("P:\\one.txt", { bridge: b }), /Окно закрыто/);
  assert.equal(b.listeners.size, 0);
});
