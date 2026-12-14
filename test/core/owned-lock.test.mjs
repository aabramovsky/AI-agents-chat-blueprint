import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { hostname } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { acquireOwnedLock, readLockOwner } from '../../src/core/owned-lock.mjs';
import { processDomain } from '../../src/core/process-domain.mjs';
import { acquireLock } from '../../src/editor/layout.mjs';
import { initChat, join, openChat, send, snapshot, unreadOf } from '../../src/core/chat.mjs';
import { scratch, cleanup } from './helpers.mjs';

const helper = fileURLToPath(new URL('./owned-lock-worker.mjs', import.meta.url));
const domain = processDomain();
const json = file => JSON.parse(readFileSync(file, 'utf8'));

function conversation(t) {
  const root = scratch('alock'), markers = path.join(root, 'gates');
  mkdirSync(markers);
  const ctx = initChat(root);
  join(ctx, { me: 'alice', session: 'sender' });
  join(ctx, { me: 'bob', session: 'receiver' });
  const tokens = ['aaa', 'bbb'];
  const ids = tokens.map(token => {
    const { id } = send(ctx, { me: 'alice', to: ['bob'], thread: 'work', body: token });
    const message = snapshot(ctx).index.byId.get(id);
    ctx.state.saveBatch({ participant: 'bob', token, createdAt: new Date().toISOString(), state: 'offered',
      session: 'receiver', inline: true, ids: [{ id, sha256: message.sha256 }] });
    return id;
  });
  const children = [];
  t.after(async () => {
    for (const { child, result } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await result;
    }
    cleanup(root);
  });
  function start(mode, token, label) {
    const child = spawn(process.execPath, [helper, mode, root, markers, token ?? '', label ?? ''], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', bytes => { stderr += bytes; });
    const result = new Promise(resolve => {
      child.once('error', error => resolve({ error }));
      child.once('close', (status, signal) => resolve({ status, signal, stderr }));
    });
    const worker = { child, result };
    children.push(worker);
    return worker;
  }
  async function marker(name) {
    const file = path.join(markers, name), limit = Date.now() + 18000;
    while (Date.now() < limit) {
      try { return json(file); }
      catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
      await wait(10);
    }
    throw new Error(`Missing test marker ${name}`);
  }
  return { root, ctx, ids, tokens, start, marker, release: name => writeFileSync(path.join(markers, name), '{}'),
    file: ctx.state.participantPath('bob'), lock: path.join(ctx.state.stateDir, 'lock.d') };
}

test('two contenders for one dead lock retain both real markInline receipts', { skip: !domain, timeout: 50000 }, async t => {
  const f = conversation(t);
  const old = f.start('hold');
  await f.marker('owner-held');
  old.child.kill('SIGKILL');
  assert.equal((await old.result).signal, 'SIGKILL');
  const dead = readLockOwner(f.lock);
  assert.equal(dead.pid, old.child.pid);
  const a = f.start('mark', f.tokens[0], 'A'), b = f.start('mark', f.tokens[1], 'B');
  for (const label of ['A', 'B']) assert.equal((await f.marker(`${label}-before`)).owner, dead.name);
  f.release('A-take');
  await f.marker('A-owns');
  f.release('B-take');
  assert.equal((await f.marker('B-lost')).code, 'ENOENT');
  assert.equal(readLockOwner(f.lock).pid, a.child.pid);
  f.release('A-finish');
  for (const worker of [a, b]) {
    const result = await worker.result;
    assert.equal(result.status, 0, result.stderr);
  }
  for (const label of ['A', 'B']) assert.equal((await f.marker(`${label}-result`)).receipt.marked, 1);
  const current = openChat(f.root), primary = json(f.file), checkpoint = json(`${f.file}.checkpoint`);
  assert.deepEqual(checkpoint.value, primary);
  assert.deepEqual(f.ids.map(id => primary.read[id].token), f.tokens);
  assert.deepEqual(unreadOf(current, snapshot(current), 'bob', primary).filter(message => f.ids.includes(message.id)), []);
  assert.deepEqual(f.tokens.map(token => current.state.batch('bob', token).state), ['read', 'read']);
});

for (const crash of [false, true]) {
  test(`a recovery reader waits between checkpoint and primary (${crash ? 'writer killed' : 'writer completes'})`, { skip: crash && !domain, timeout: 50000 }, async t => {
    const f = conversation(t), prior = f.ctx.state.participant('bob');
    const writer = f.start('write', f.tokens[0], 'writer');
    await f.marker('checkpoint-written');
    assert.equal(json(f.file).read[f.ids[0]], undefined);
    const reader = f.start('read');
    await f.marker('reader-reached-lock');
    assert.equal(readLockOwner(f.lock).pid, writer.child.pid);
    if (crash) writer.child.kill('SIGKILL');
    else f.release('writer-finish');
    const result = await reader.result;
    assert.equal(result.status, 0, result.stderr);
    const { value } = await f.marker('reader-result');
    assert.equal(value.baseline, prior.baseline);
    assert.deepEqual(value.session, prior.session);
    assert.equal(value.read[f.ids[0]].token, f.tokens[0]);
    assert.deepEqual(json(f.file), value);
  });
}

test('a primary rename failure from markInline leaves checkpoint and original bytes recoverable', async t => {
  const f = conversation(t), original = readFileSync(f.file);
  const worker = f.start('failure', f.tokens[0], 'unused');
  const result = await worker.result;
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /primary rename blocked by test/);
  assert.deepEqual(readFileSync(f.file), original);
  assert.equal(json(`${f.file}.checkpoint`).value.read[f.ids[0]].token, f.tokens[0]);
  assert.equal(openChat(f.root).state.participant('bob').read[f.ids[0]].token, f.tokens[0]);
  const saved = readdirSync(path.dirname(f.file)).find(name => name.startsWith('bob.json.recovery-'));
  assert.deepEqual(readFileSync(path.join(path.dirname(f.file), saved)), original);
});

test('both lock names release only their token, even after cleanup fails and a successor starts', t => {
  const root = scratch('alock'); t.after(() => cleanup(root));
  for (const name of ['lock.d', 'bridge-import.d']) {
    const lock = path.join(root, name);
    const busy = () => new Error('busy');
    let next;
    const first = acquireOwnedLock(lock, { waitMs: 0, busy, hooks: { afterRelease() {
      next = acquireOwnedLock(lock, { waitMs: 0, busy });
      throw new Error('private cleanup failed');
    } } });
    assert.deepEqual(first.release(), { released: true });
    assert.deepEqual(first.release(), { released: true });
    assert.equal(readLockOwner(lock).token, next.token);
    assert.ok(existsSync(`${lock}.${first.token}.gone`));
    next.release();
    assert.equal(existsSync(lock), false);
  }
});

test('an unconfirmed release can be retried by the same handle without touching a successor', t => {
  const root = scratch('alock'); t.after(() => cleanup(root));
  const lock = path.join(root, 'lock.d');
  const take = () => acquireOwnedLock(lock, { waitMs: 0, busy: () => new Error('busy') });
  const { readdirSync: list, renameSync: rename, unlinkSync: unlink, rmdirSync: remove } = fs;
  const refused = () => Object.assign(new Error('test release fault'), { code: 'EBUSY' });
  for (const fault of ['read', 'owner', 'empty']) {
    const first = take();
    const [owner] = list(lock);
    try {
      fs.readdirSync = (file, ...args) => { if (file === lock && fault === 'read') throw refused(); return list(file, ...args); };
      fs.renameSync = (source, destination) => { if (source === lock && fault !== 'read') throw refused(); return rename(source, destination); };
      fs.unlinkSync = file => { if (file === path.join(lock, owner) && fault === 'owner') throw refused(); return unlink(file); };
      fs.rmdirSync = file => { if (file === lock && fault === 'empty') throw refused(); return remove(file); };
      syncBuiltinESMExports();
      const result = first.release();
      assert.equal(result.released, false);
      assert.match(result.error.message, /test release fault/);
      assert.deepEqual(list(lock), fault === 'empty' ? [] : [owner]);
    } finally {
      fs.readdirSync = list; fs.renameSync = rename; fs.unlinkSync = unlink; fs.rmdirSync = remove;
      syncBuiltinESMExports();
    }
    assert.deepEqual(first.release(), { released: true });
    assert.equal(existsSync(lock), false);
    const successor = take();
    assert.deepEqual(first.release(), { released: true });
    assert.equal(readLockOwner(lock).token, successor.token);
    successor.release();
  }
});

test('legacy, aged live, foreign domain and unknown owners retain their bytes', t => {
  const root = scratch('alock'); t.after(() => cleanup(root));
  const local = domain ?? 'unknown';
  const foreign = local === 'a'.repeat(64) ? 'b'.repeat(64) : 'a'.repeat(64);
  for (const name of ['lock.d', 'bridge-import.d', 'manager.lock']) {
    const lock = path.join(root, name);
    mkdirSync(lock);
    for (const marker of ['owner.json', `owner.old-host.123.${'a'.repeat(16)}`, `owner.v2.${foreign}.65535.${'a'.repeat(16)}`,
      `owner.v2.unknown.65535.${'a'.repeat(16)}`, `owner.v2.${local}.${process.pid}.${'a'.repeat(16)}`]) {
      const file = path.join(lock, marker), note = JSON.stringify({ host: hostname(), pid: process.pid });
      writeFileSync(file, note);
      const age = new Date(Date.now() - 60 * 60 * 1000);
      utimesSync(file, age, age); utimesSync(lock, age, age);
      const reject = () => name === 'manager.lock' ? acquireLock(lock, { waitMs: 0 }) : acquireOwnedLock(lock, { waitMs: 0, busy: () => new Error('busy') });
      assert.throws(reject, /busy|directory is/);
      assert.deepEqual(readdirSync(lock), [marker]);
      assert.equal(readFileSync(file, 'utf8'), note);
      cleanup(file);
    }
    cleanup(lock);
  }
});
