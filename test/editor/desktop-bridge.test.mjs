import test from "node:test";
import assert from "node:assert/strict";
import { revealInDesktop, readClipboardInDesktop, filePathsInDesktop } from "../../src/editor/ui/desktop.js";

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
