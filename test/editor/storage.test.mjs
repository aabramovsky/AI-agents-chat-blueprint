// Editor data directory: the exclusive lock and the journal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { Storage, Journal } from '../../src/editor/storage.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const CONTENDER = fileURLToPath(new URL('./lock-contender.mjs', import.meta.url));

test('lock: of several processes that start together exactly one takes the directory', async t => {
  const home = path.join(scratch('achat-lock'), 'data');
  t.after(() => cleanup(path.dirname(home)));
  const startAt = Date.now() + 1500;
  const contenders = Array.from({ length: 6 }, () => {
    const child = spawn(process.execPath, [CONTENDER, home, String(startAt)], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    const outcome = new Promise(resolve => child.stdout.once('data', data => resolve(String(data).trim())));
    return { child, outcome, exited: new Promise(resolve => child.once('exit', resolve)) };
  });
  t.after(() => contenders.forEach(c => c.child.kill()));
  const outcomes = await Promise.all(contenders.map(c => c.outcome));
  const holders = contenders.filter((_, i) => outcomes[i] === 'held');
  assert.equal(holders.length, 1, `outcomes: ${outcomes.join(', ')}`);
  assert.deepEqual([...new Set(outcomes.filter(o => o !== 'held'))], [`conflict:${holders[0].child.pid}`], 'every other contender is told who holds the directory');

  // The owner is alive: this process is refused as well.
  assert.throws(() => new Storage(home).open(), error => error.code === 'conflict' && error.details.pid === holders[0].child.pid);
  // The owner ends without releasing. Its lock is stale and is taken over.
  for (const c of contenders) c.child.stdin.end();
  await Promise.all(contenders.map(c => c.exited));
  const storage = new Storage(home).open();
  assert.equal(JSON.parse(readFileSync(path.join(home, 'run', 'manager.lock', 'owner.json'), 'utf8')).pid, process.pid);
  storage.close();
  assert.equal(existsSync(path.join(home, 'run', 'manager.lock')), false);
});

test('lock: a second open in the same process is refused; closing releases only its own lock', t => {
  const home = path.join(scratch('achat-lock'), 'data');
  t.after(() => cleanup(path.dirname(home)));
  const first = new Storage(home).open();
  const second = new Storage(home);
  assert.throws(() => second.open(), error => error.code === 'conflict' && error.details.pid === process.pid);
  second.close();
  assert.equal(existsSync(path.join(home, 'run', 'manager.lock')), true, 'closing the refused one leaves the holder its lock');

  // The lock was taken over by another owner meanwhile: the old holder must not remove it on closing.
  const owner = path.join(home, 'run', 'manager.lock', 'owner.json');
  const foreign = { pid: process.ppid, host: os.hostname(), token: 'someone-else' };
  writeFileSync(owner, JSON.stringify(foreign));
  first.close();
  assert.deepEqual(JSON.parse(readFileSync(owner, 'utf8')), foreign);
  // A lock held on another machine cannot be checked for life: it is a conflict, never taken over.
  writeFileSync(owner, JSON.stringify({ pid: 1, host: 'another-host', token: 'x' }));
  assert.throws(() => new Storage(home).open(), error => error.code === 'conflict' && error.details.host === 'another-host');
});

test('lock: an unsupported data schema is refused and leaves no lock behind', t => {
  const home = path.join(scratch('achat-lock'), 'data');
  t.after(() => cleanup(path.dirname(home)));
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, 'catalog.json'), JSON.stringify({ schema: 99 }));
  assert.throws(() => new Storage(home).open(), error => error.code === 'invalid');
  assert.equal(existsSync(path.join(home, 'run', 'manager.lock')), false);
});

test('journal: numbering continues after reopening; a torn last line is skipped and not glued to', t => {
  const dir = scratch('achat-journal');
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'agent.ndjson');
  const journal = new Journal(file);
  assert.deepEqual(journal.read(), { events: [], last: 0 });
  for (let i = 1; i <= 5; i++) assert.equal(journal.append('text', { n: i }).seq, i);
  assert.deepEqual(journal.read({ after: 3 }).events.map(e => e.data.n), [4, 5]);
  assert.deepEqual(journal.read({ after: 0, limit: 2 }).events.map(e => e.seq), [1, 2]);
  assert.deepEqual(journal.read({ tail: 2 }).events.map(e => e.seq), [4, 5]);
  assert.equal(journal.read({ after: 5 }).last, 5);

  appendFileSync(file, '{"seq":6,"at":"2026-11-30T00:00:00.000Z","type":"text","da');     // the process died while writing
  const reopened = new Journal(file);
  assert.equal(reopened.last, 5);
  assert.equal(reopened.append('text', { n: 6 }).seq, 6);
  const again = new Journal(file);
  assert.deepEqual(again.read({ limit: 100 }).events.map(e => [e.seq, e.data.n]), [[1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6]]);
  assert.deepEqual(again.read({ tail: 0 }).events, []);
});

test('journal: only the latest events stay in memory; older ones are still served from the file', t => {
  const dir = scratch('achat-journal');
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
