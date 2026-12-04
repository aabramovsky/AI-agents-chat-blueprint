// The cutover of a chat to a shared conversation against a real concurrent writer in another process.
// The writer read its parent and passed the publication guard before the binding intent existed; it is
// held there (only inside its own process, by wrapping node:fs) while this process activates the binding.
// Won CAS: the writer moves the branch before the marker, so its message lies inside the boundary and its
// participants are in legacyMap. Lost CAS: the marker moves the branch first; the writer's retry reads the
// binding and is refused, and nothing of it enters the store, the boundary or the registry.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { scratch, cleanup, message } from './helpers.mjs';
import { initChat, openChat, join, snapshot } from '../../src/core/chat.mjs';
import { activateBinding, bridgeHead, exportBridgeRecords } from '../../src/core/bridge.mjs';
import { readBinding } from '../../src/core/identity.mjs';

const src = file => pathToFileURL(path.resolve(import.meta.dirname, '../../src/core', file)).href;
// The writer: one raw publication of a message from a participant nobody else has mentioned yet, as a
// writer of an older version or a Git import would make it. Its first read of the binding file inside
// publish() is answered with what the file held at that moment, and then held until `until` is true.
const WRITER = `
import fs, { existsSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
// A value, not the live named binding: after syncBuiltinESMExports that binding is the wrapper itself.
const original = fs.readFileSync;
const { Store } = await import(${JSON.stringify(src('store.mjs'))});
const [gitDir, until, pausedFile, id, bytes64] = process.argv.slice(2);
const bindingFile = gitDir.replace(/[\\\\/][^\\\\/]+$/, '') + '/.local/bridge.json';
const same = file => typeof file === 'string' && file.replace(/\\\\/g, '/').endsWith('/.local/bridge.json');
const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const state = () => { try { return JSON.parse(original(bindingFile, 'utf8')).state; } catch { return null; } };
let inPublish = false, held = false;
fs.readFileSync = function (file, ...rest) {
  if (!inPublish || held || !same(file)) return original.call(this, file, ...rest);
  held = true;
  let value, error;
  try { value = original.call(this, file, ...rest); } catch (e) { error = e; }
  writeFileSync(pausedFile, 'paused');
  const end = Date.now() + 60000;
  while (!(until === 'intent' ? existsSync(bindingFile) : state() === 'active')) { if (Date.now() > end) { process.stdout.write(JSON.stringify({ timeout: true })); process.exit(3); } nap(15); }
  if (error) throw error;
  return value;
};
syncBuiltinESMExports();
const store = new Store(gitDir);
try {
  inPublish = true;
  const result = store.publish({ id, bytes: Buffer.from(bytes64, 'base64'), author: 'ghost' });
  process.stdout.write(JSON.stringify({ commit: result.commit, held }));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error.message, kind: error.kind ?? null, held }));
}
`;

function runWriter(dir, ctx, until, draft) {
  const script = path.join(dir, 'writer.mjs'), paused = path.join(dir, `paused-${until}`);
  writeFileSync(script, WRITER);
  const child = spawn(process.execPath, [script, ctx.store.gitDir, until, paused, draft.id, Buffer.from(draft.bytes).toString('base64')], { windowsHide: true });
  let out = '', err = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { err += chunk; });
  const done = new Promise(resolve => child.on('close', code => resolve({ code, out, err })));
  const isPaused = async () => {
    const end = Date.now() + 30000;
    while (!existsSync(paused)) {
      if (Date.now() > end) { child.kill(); throw new Error(`the writer did not reach its guard: ${err}`); }
      await new Promise(resolve => setTimeout(resolve, 15));
    }
  };
  return { done, isPaused };
}

function chat(dir) {
  const ctx = initChat(path.join(dir, 'chat'));
  join(ctx, { me: 'coordinator', session: 's1' });
  join(ctx, { me: 'reader', session: 's2' });
  return ctx;
}
const plan = () => ({ conversationId: randomUUID(), installationId: randomUUID(), address: 'win', peers: [{ installationId: randomUUID(), address: 'mac' }] });

test('a writer that read its parent before the intent and won its CAS before the marker lies inside the boundary', { timeout: 90000 }, async () => {
  const dir = scratch('bridge-race-won');
  try {
    const ctx = chat(dir);
    const before = ctx.store.head();
    const draft = message({ from: 'ghost', to: ['reader'], thread: 'late', body: 'written before the cutover' });
    const writer = runWriter(dir, ctx, 'intent', draft);
    await writer.isPaused();                                   // parent read and guard passed: no binding yet
    assert.equal(readBinding(ctx.root), null);
    // The writer holds the publication queue; the marker waits for it and lands on top of the writer.
    const binding = activateBinding(ctx, plan());
    const result = await writer.done;
    const outcome = JSON.parse(result.out || '{}');
    assert.equal(result.code, 0, result.err);
    assert.equal(outcome.held, true);
    assert.ok(outcome.commit, JSON.stringify(outcome));

    assert.equal(binding.state, 'active');
    assert.equal(binding.boundaryCommit, outcome.commit, 'the boundary is the actual parent of the marker: the writer');
    assert.ok(ctx.store.isAncestor(before, binding.boundaryCommit));
    assert.ok(ctx.store.listMessages(binding.boundaryCommit).some(m => m.id === draft.id));
    assert.equal(binding.legacyMap.ghost, 'win-ghost', 'a participant known only from the writer is mapped');
    assert.equal(binding.registry['win-ghost'].installationId, binding.installationId);
    assert.ok(binding.activation.some(card => card.id.includes('_win-ghost_participant_')), 'and gets its participant card');

    // Reading through the boundary maps the old message into the shared domain; it is not a bridge record.
    const reopened = openChat(ctx.root);
    const seen = snapshot(reopened).messages.find(m => m.id === draft.id);
    assert.equal(seen.fields.from, 'win-ghost');
    assert.deepEqual(seen.fields.to, ['win-reader']);
    assert.ok(!exportBridgeRecords(reopened, { after: 0, limit: 20 }).some(record => record.id === draft.id));
    assert.equal(bridgeHead(reopened).seq, binding.activation.length, 'only the cards after the boundary are own records');
  } finally { cleanup(dir); }
});

test('a writer that lost its CAS to the marker is refused on its retry and nothing of it is mixed in', { timeout: 90000 }, async () => {
  const dir = scratch('bridge-race-lost');
  try {
    const ctx = chat(dir);
    const before = ctx.store.head();
    const draft = message({ from: 'ghost', to: ['reader'], thread: 'late', body: 'lost the race' });
    const writer = runWriter(dir, ctx, 'active', draft);
    await writer.isPaused();
    // The held writer keeps the advisory queue lock; correctness rests on the CAS, so it may be broken as stale.
    rmSync(path.join(ctx.store.gitDir, 'achat-queue.lock'), { recursive: true, force: true });
    const binding = activateBinding(ctx, plan());
    assert.equal(binding.state, 'active');
    const result = await writer.done;
    const outcome = JSON.parse(result.out || '{}');
    assert.equal(result.code, 0, result.err);
    assert.equal(outcome.held, true);
    assert.equal(outcome.kind, 'stale-draft', JSON.stringify(outcome));

    assert.equal(binding.boundaryCommit, before, 'the boundary is the parent the marker won against');
    assert.ok(!ctx.store.listMessages().some(m => m.id === draft.id), 'the loser is not in the store');
    assert.equal(Object.hasOwn(binding.legacyMap, 'ghost'), false);
    assert.equal(Object.hasOwn(binding.localMap, 'ghost'), false);
    assert.ok(!Object.keys(binding.registry).some(id => id.includes('ghost')));
    const after = readBinding(ctx.root);
    assert.deepEqual(after.registry, binding.registry);
    assert.equal(after.boundaryCommit, before);
    const reopened = openChat(ctx.root);
    assert.ok(!snapshot(reopened).messages.some(m => m.id === draft.id));
    assert.ok(!exportBridgeRecords(reopened, { after: 0, limit: 20 }).some(record => record.id === draft.id));
  } finally { cleanup(dir); }
});
