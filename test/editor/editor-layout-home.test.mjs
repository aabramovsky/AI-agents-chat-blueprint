// The data directory of the editor: how it is recognised, created, and taken by exactly one manager.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { Storage } from '../../src/editor/storage.mjs';
import { classifyHome, prepareHome, homePaths, acquireLock, lockOwner, LAYOUT } from '../../src/editor/layout.mjs';
import { processDomain } from '../../src/core/process-domain.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';
import { inspectExitedFixture } from '../core/offline-fixture.mjs';

const CONTENDER = fileURLToPath(new URL('./lock-contender.mjs', import.meta.url));
const HOST = os.hostname();
const ownerName = (pid, token, domain = processDomain() ?? 'unknown') => `owner.v2.${domain}.${pid}.${token}`;
const json = file => JSON.parse(readFileSync(file, 'utf8'));
/** Every file and folder below `dir`, as relative paths: to show that a refusal has written nothing. */
function tree(dir, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap(entry => (entry.isDirectory() ? [`${prefix}${entry.name}/`, ...tree(path.join(dir, entry.name), `${prefix}${entry.name}/`)]
      : [`${prefix}${entry.name}=${readFileSync(path.join(dir, entry.name), 'utf8')}`]));
}
function home(t, label = 'alh') {
  const dir = path.join(scratch(label), 'data');
  t.after(() => cleanup(path.dirname(dir)));
  return dir;
}
const refusedAs = state => error => error.code === 'home' && error.details.state === state;

test('home: a new directory gets the guard first and storage.json last, with one root id', t => {
  const dir = home(t);
  assert.equal(classifyHome(dir).state, 'new');
  const storage = new Storage(dir, { language: 'ru' }).open();
  const paths = homePaths(dir);
  assert.deepEqual(readdirSync(dir).sort(), ['README.md', 'cache', 'catalog.json', 'config', 'logs', 'projects', 'run', 'state', 'storage.json']);
  const marker = json(paths.storageFile), guard = json(paths.guardFile);
  assert.equal(marker.schema, 1);
  assert.match(marker.rootId, /^[0-9a-f]{32}$/);
  assert.deepEqual(guard, { schema: 2, purpose: 'agents-chat-editor-layout', targetLayout: 1, rootId: marker.rootId });
  assert.equal(storage.rootId, marker.rootId);
  assert.deepEqual(storage.catalog, { schema: 1, settings: { language: 'ru' }, projects: [], chats: [] });
  assert.deepEqual(storage.problems, []);
  assert.deepEqual(classifyHome(dir), { state: 'ready', rootId: marker.rootId, layout: 1, reason: null, guard: 'ok', transient: false });
  storage.close();
  // An empty folder that exists already is new as well; opening the ready directory again changes nothing.
  const before = tree(dir);
  new Storage(dir).open().close();
  assert.deepEqual(tree(dir), before);
});

test('home: data of an earlier editor, a later layout, damaged and foreign folders are refused untouched', t => {
  const cases = [
    ['legacy', dir => writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify({ schema: 1, projects: [], chats: [] }))],
    ['legacy', dir => mkdirSync(path.join(dir, 'chats', 'c-0a1b2c3d', 'store'), { recursive: true })],
    ['newer', dir => writeFileSync(path.join(dir, 'storage.json'), JSON.stringify({ schema: LAYOUT + 1, rootId: 'later' }))],
    ['damaged', dir => writeFileSync(path.join(dir, 'storage.json'), JSON.stringify({ note: 'not a marker' }))],
    // Only the layout this program writes is opened: zero, a negative number and a string are damage, not an earlier format.
    ['damaged', dir => writeFileSync(path.join(dir, 'storage.json'), JSON.stringify({ schema: 0, rootId: 'zero' }))],
    ['damaged', dir => writeFileSync(path.join(dir, 'storage.json'), JSON.stringify({ schema: -1, rootId: 'negative' }))],
    ['damaged', dir => writeFileSync(path.join(dir, 'storage.json'), JSON.stringify({ schema: '1', rootId: 'text' }))],
    // Our guard for a later layout, without storage.json: a creation by a later program is not for this one to finish.
    ['newer', dir => writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify({ schema: 2, purpose: 'agents-chat-editor-layout', targetLayout: LAYOUT + 1, rootId: 'later' }))],
    ['unknown', dir => writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify({ schema: 2, purpose: 'agents-chat-editor-layout', targetLayout: 0, rootId: 'zero' }))],
    ['unknown', dir => writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify({ schema: 2, purpose: 'agents-chat-editor-layout', rootId: 'no layout' }))],
    // Folders with our names prove nothing: a stranger's `config` and `logs` are not a data directory.
    ['unknown', dir => { mkdirSync(path.join(dir, 'config')); mkdirSync(path.join(dir, 'logs')); writeFileSync(path.join(dir, 'config', 'settings.json'), '{"theirs":true}'); }],
    ['unknown', dir => writeFileSync(path.join(dir, 'notes.txt'), 'something else')],
    ['unknown', dir => writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify({ schema: 99 }))],
    // A lock folder alone, without our guard, is not a claim either.
    ['unknown', dir => mkdirSync(path.join(dir, 'run', 'manager.lock'), { recursive: true })],
  ];
  for (const [state, make] of cases) {
    const dir = home(t);
    mkdirSync(dir, { recursive: true });
    make(dir);
    const before = tree(dir);
    assert.equal(classifyHome(dir).state, state);
    assert.throws(() => new Storage(dir).open(), refusedAs(state), state);
    assert.throws(() => prepareHome(dir), refusedAs(state), state);
    assert.deepEqual(tree(dir), before, `${state}: nothing is written, no lock is left`);
  }
});

test('home: a storage.json that cannot be read is damage, not an empty directory', t => {
  const dir = home(t);
  new Storage(dir).open().close();
  writeFileSync(path.join(dir, 'storage.json'), '{"schema":1,"rootId":"cut sh');
  const before = tree(dir);
  assert.throws(() => new Storage(dir).open(), refusedAs('damaged'));
  assert.deepEqual(tree(dir), before);
});

test('home: a lost guard is put back from storage.json; a guard of another directory or an old catalog is a refusal', t => {
  const dir = home(t);
  new Storage(dir).open().close();
  const paths = homePaths(dir);
  const rootId = json(paths.storageFile).rootId;

  rmSync(paths.guardFile);
  assert.deepEqual([classifyHome(dir).state, classifyHome(dir).guard], ['ready', 'missing']);
  assert.deepEqual(prepareHome(dir), { home: paths.home, rootId, created: false });
  assert.equal(json(paths.guardFile).rootId, rootId, 'the preparing caller restores it');
  assert.equal(existsSync(paths.lockDir), false, 'and keeps no lock');
  rmSync(paths.guardFile);
  new Storage(dir).open().close();
  assert.equal(json(paths.guardFile).rootId, rootId, 'so does the manager');

  const foreign = JSON.stringify({ schema: 2, purpose: 'agents-chat-editor-layout', targetLayout: 1, rootId: 'another-directory' });
  writeFileSync(paths.guardFile, foreign);
  assert.throws(() => new Storage(dir).open(), refusedAs('damaged'));
  assert.equal(readFileSync(paths.guardFile, 'utf8'), foreign, 'the conflicting file is not replaced');
  const old = JSON.stringify({ schema: 1, projects: [], chats: [] });
  writeFileSync(paths.guardFile, old);
  assert.throws(() => new Storage(dir).open(), refusedAs('damaged'));
  assert.equal(readFileSync(paths.guardFile, 'utf8'), old);
  // The right directory, but the guard names a layout this program does not write.
  const later = JSON.stringify({ schema: 2, purpose: 'agents-chat-editor-layout', targetLayout: 99, rootId });
  writeFileSync(paths.guardFile, later);
  assert.throws(() => new Storage(dir).open(), refusedAs('damaged'));
  assert.throws(() => prepareHome(dir), refusedAs('damaged'));
  assert.equal(readFileSync(paths.guardFile, 'utf8'), later);
  assert.equal(existsSync(paths.lockDir), false);
});

test('home: a creation that was cut short is finished under the same root id and replaces nothing that is there', t => {
  const dir = home(t);
  mkdirSync(dir, { recursive: true });
  const guard = { schema: 2, purpose: 'agents-chat-editor-layout', targetLayout: 1, rootId: 'a1'.repeat(16) };
  writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(guard));
  assert.deepEqual([classifyHome(dir).state, classifyHome(dir).rootId], ['bootstrap', guard.rootId]);
  // The crash came after some folders and a readme were made.
  mkdirSync(path.join(dir, 'config'));
  mkdirSync(path.join(dir, 'logs'));
  writeFileSync(path.join(dir, 'logs', 'host.log'), 'started\n');
  writeFileSync(path.join(dir, 'README.md'), 'kept as it is');
  const result = prepareHome(dir);
  assert.deepEqual(result, { home: path.resolve(dir), rootId: guard.rootId, created: true });
  assert.equal(json(path.join(dir, 'storage.json')).rootId, guard.rootId);
  assert.equal(readFileSync(path.join(dir, 'README.md'), 'utf8'), 'kept as it is');
  assert.equal(readFileSync(path.join(dir, 'logs', 'host.log'), 'utf8'), 'started\n');
  assert.equal(classifyHome(dir).state, 'ready');

  // Our guard, no storage.json, and projects on disk: the marker was lost. Nothing is guessed.
  const lost = home(t);
  new Storage(lost).open().close();
  mkdirSync(path.join(lost, 'projects', 'Проект'));
  rmSync(path.join(lost, 'storage.json'));
  const before = tree(lost);
  assert.throws(() => new Storage(lost).open(), refusedAs('damaged'));
  assert.deepEqual(tree(lost), before);
});

test('home: preparing a directory that a running manager holds needs no lock and changes nothing', t => {
  const dir = home(t);
  const storage = new Storage(dir).open();
  const before = tree(dir);
  assert.equal(prepareHome(dir).rootId, storage.rootId);
  assert.deepEqual(tree(dir), before);
  // Even with the guard gone: putting it back is for the manager that holds the directory, at its next opening.
  rmSync(homePaths(dir).guardFile);
  assert.equal(prepareHome(dir).rootId, storage.rootId, 'the caller that only prepares is not refused');
  assert.equal(existsSync(homePaths(dir).guardFile), false);
  assert.equal(lockOwner(homePaths(dir).lockDir).pid, process.pid, 'and the holder keeps its lock');
  storage.close();
});

test('lock: of several processes that start together on a new directory exactly one takes it', async t => {
  const dir = home(t, 'all');
  const startAt = Date.now() + 1500;
  const contenders = Array.from({ length: 6 }, () => {
    const child = spawn(process.execPath, [CONTENDER, dir, String(startAt)], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    const outcome = new Promise(resolve => child.stdout.once('data', data => resolve(String(data).trim())));
    return { child, outcome, exited: new Promise(resolve => child.once('exit', resolve)) };
  });
  t.after(() => contenders.forEach(c => c.child.kill()));
  const outcomes = await Promise.all(contenders.map(c => c.outcome));
  const holders = contenders.filter((_, i) => outcomes[i] === 'held');
  assert.equal(holders.length, 1, `outcomes: ${outcomes.join(', ')}`);
  assert.deepEqual([...new Set(outcomes.filter(o => o !== 'held'))], [`conflict:${holders[0].child.pid}`], 'every other contender is told who holds the directory');
  assert.equal(classifyHome(dir).state, 'ready', 'and the directory was created once, whole');

  // The owner is alive: this process is refused as well.
  assert.throws(() => new Storage(dir).open(), error => error.code === 'conflict' && error.details.pid === holders[0].child.pid);
  // Reap all contenders before attempting recovery.
  for (const c of contenders) c.child.stdin.end();
  await Promise.all(contenders.map(c => c.exited));
  inspectExitedFixture(homePaths(dir).lockDir, holders[0].child.pid, () => new Storage(dir).open(), { code: 'conflict' });
  const storage = new Storage(dir).open();
  assert.equal(lockOwner(path.join(dir, 'run', 'manager.lock')).pid, process.pid);
  assert.equal(readdirSync(path.join(dir, 'run', 'manager.lock')).length, 1, 'the lock names one owner');
  storage.close();
  assert.equal(existsSync(path.join(dir, 'run', 'manager.lock')), false);
});

test('lock: a second open in the same process is refused; closing releases only its own lock', t => {
  const dir = home(t, 'all');
  const first = new Storage(dir).open();
  const second = new Storage(dir);
  assert.throws(() => second.open(), error => error.code === 'conflict' && error.details.pid === process.pid);
  second.close();
  assert.equal(existsSync(path.join(dir, 'run', 'manager.lock')), true, 'closing the refused one leaves the holder its lock');

  // The lock was taken over by another owner meanwhile: the old holder must not remove it on closing.
  const lockDir = path.join(dir, 'run', 'manager.lock');
  const [mine] = readdirSync(lockDir);
  const foreign = ownerName(process.ppid, 'a'.repeat(16));
  renameSync(path.join(lockDir, mine), path.join(lockDir, foreign));
  first.close();
  assert.deepEqual(readdirSync(lockDir), [foreign]);
  // A lock held on another machine cannot be checked for life: it is a conflict, never taken over.
  const remote = ownerName(1, 'b'.repeat(16), 'a'.repeat(64));
  renameSync(path.join(lockDir, foreign), path.join(lockDir, remote));
  writeFileSync(path.join(lockDir, remote), JSON.stringify({ host: 'another-host' }));
  assert.throws(() => new Storage(dir).open(), error => error.code === 'conflict' && error.details.host === 'another-host' && error.details.pid === 1);
  assert.deepEqual(readdirSync(lockDir), [remote]);
});

/** A process id that is surely not alive: of a process that has just ended. */
const deadPid = () => spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
const refusal = fn => { try { fn(); return null; } catch (error) { return error; } };
function lockPlace(t) {
  const run = path.join(scratch('all'), 'run');
  t.after(() => cleanup(path.dirname(run)));
  mkdirSync(run);
  return path.join(run, 'manager.lock');
}

test('lock: a contender that read a dead owner too early can neither carry the lock away nor take it from the one who came first', { skip: !processDomain() }, t => {
  const lockDir = lockPlace(t);
  mkdirSync(lockDir);
  const stale = ownerName(deadPid(), 'd'.repeat(16));
  writeFileSync(path.join(lockDir, stale), '');
  assert.equal(lockOwner(lockDir).token, 'd'.repeat(16));

  // A has read the dead owner. Before A acts, B takes the lock over, and C comes and looks.
  let second = null, third = null, seen = null;
  const first = refusal(() => acquireLock(lockDir, { waitMs: 300, hooks: { beforeTakeover: owner => {
    if (second) return;
    seen = owner.name;
    second = acquireLock(lockDir, { waitMs: 300 });
    third = refusal(() => acquireLock(lockDir, { waitMs: 300 }));
  } } }));
  assert.equal(seen, stale);
  assert.equal(lockOwner(lockDir).token, second.token, 'B holds the lock');
  assert.ok(first && first.code === 'conflict' && first.details.pid === process.pid, 'A, late, is refused and told who holds it');
  assert.ok(third && third.code === 'conflict' && third.details.pid === process.pid, 'C found the lock in its place the whole time: no gap to make one of its own');
  assert.equal(readdirSync(lockDir).length, 1, 'one owner, and no lock was moved aside');
  assert.deepEqual(readdirSync(path.dirname(lockDir)), ['manager.lock']);
  second.release();
  assert.equal(existsSync(lockDir), false);
  second.release();                                                // releasing twice is releasing
});

test('lock: the lock of a dead owner is taken over in its place, and then it is held like any other', { skip: !processDomain() }, t => {
  const lockDir = lockPlace(t);
  mkdirSync(lockDir);
  writeFileSync(path.join(lockDir, ownerName(deadPid(), 'd'.repeat(16))), '');
  const held = acquireLock(lockDir, { waitMs: 300 });
  assert.deepEqual(lockOwner(lockDir), { host: HOST, pid: process.pid, token: held.token });
  assert.equal(readdirSync(lockDir).length, 1, 'the file of the dead owner became the file of the new one');
  const late = refusal(() => acquireLock(lockDir, { waitMs: 300 }));
  assert.ok(late?.code === 'conflict' && late.details.pid === process.pid);
  held.release();
  assert.equal(existsSync(lockDir), false);
  // Free again: the next lock is made anew, with its owner inside from the first moment.
  const next = acquireLock(lockDir);
  assert.equal(lockOwner(lockDir).token, next.token);
  next.release();
  assert.deepEqual(readdirSync(path.dirname(lockDir)), [], 'nothing is left next to the lock');
});

test('lock: once a release has moved its lock away, it never touches the lock path again', t => {
  const lockDir = lockPlace(t);
  let next = null;
  // The old owner moves its lock away; before it has tidied up, a new manager takes the free path — and then
  // the tidying fails. The lock that stands at the path now is the new manager's and must stay.
  const old = acquireLock(lockDir, { hooks: { afterRelease: () => { next = acquireLock(lockDir); throw new Error('the leftover cannot be removed'); } } });
  old.release();
  assert.equal(lockOwner(lockDir)?.token, next.token, 'the lock of the new owner is in its place');
  assert.deepEqual(readdirSync(path.dirname(lockDir)).sort(), ['manager.lock', `manager.lock.${old.token}.gone`], 'only the leftover of the old one stays');
  old.release();
  assert.equal(lockOwner(lockDir)?.token, next.token, 'releasing again changes nothing');
  next.release();
  assert.equal(existsSync(lockDir), false);
});

test('lock: an empty lock folder is what a release left behind and is removed; a folder with an owner that cannot be told is never removed', t => {
  const lockDir = lockPlace(t);
  mkdirSync(lockDir);
  const held = acquireLock(lockDir, { waitMs: 150 });
  assert.equal(lockOwner(lockDir).token, held.token, 'a lock never appears without its owner, so an empty folder is nobody\'s');
  held.release();
  mkdirSync(lockDir);
  writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: 1, host: 'old-format' }));
  assert.throws(() => acquireLock(lockDir, { waitMs: 150 }), error => error.code === 'conflict' && /being opened/.test(error.message));
  writeFileSync(path.join(lockDir, ownerName(deadPid(), 'e'.repeat(16))), '');
  writeFileSync(path.join(lockDir, ownerName(deadPid(), 'f'.repeat(16))), '');
  assert.throws(() => acquireLock(lockDir, { waitMs: 150 }), error => error.code === 'conflict', 'two owner files: not for us to pick one');
  assert.equal(readdirSync(lockDir).length, 3);
  assert.equal(lockOwner(lockDir), null);
});
