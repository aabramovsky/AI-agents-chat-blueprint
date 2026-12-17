import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Journal, Storage } from '../../src/editor/storage.mjs';
import { StorageHealth } from '../../src/editor/storage-health.mjs';
import { journalPaths } from '../../src/editor/journal-parts.mjs';
import { classifyHome, homePaths, PATH_BUDGET, writeJsonFile } from '../../src/editor/layout.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';
import { inspectExitedFixture } from '../core/offline-fixture.mjs';

const worker = fileURLToPath(new URL('./journal-fault-worker.mjs', import.meta.url));
const at = '2026-12-13T14:00:00.000Z';
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const data = text => ({ text });
const members = ['a', 'b'].map((id, i) => ({ id, name: id, provider: 'fake', generation: 'g-' + id, coordinator: i === 0 }));

async function fixture(t, options = {}) {
  const root = scratch('ajp'), home = path.join(root, 'Editor'), sessions = [];
  t.after(() => { for (const storage of sessions) storage.close(); cleanup(root); });
  const open = journalOptions => {
    const storage = new Storage(home, { language: 'en', journalOptions: { partBytes: 240, ...options, ...journalOptions } }).open();
    sessions.push(storage);
    return storage;
  };
  const storage = open();
  const project = storage.createProject({ name: 'Проект', paths: [root] });
  const createChat = name => storage.createChat({ projectId: project.id, name, agents: members }, { createStore(dir) {
    mkdirSync(path.join(dir, 'store.git'));
    writeFileSync(path.join(dir, 'store.git', 'HEAD'), 'ref: refs/heads/main\n');
  } });
  const chat = await createChat('Чат');
  return { root, home, open, storage, chat, project, createChat };
}

test('first part stays unchanged, tail and old pages read only intersecting parts, totals survive a restart', async t => {
  const f = await fixture(t);
  const rotated = f.storage.journalFile(f.chat.id, 'a');
  const single = path.join(f.root, 'single.ndjson');
  const one = new Journal(single, { partBytes: 20 * 1024 ** 2 });
  const source = [
    ['session', { origin: 'new', model: 'A', native: 'native-a' }],
    ['turn-started', { turnId: 'reused', text: 'История🧪'.repeat(10) }],
    ['text', data('λ'.repeat(145))],
    ['turn-completed', { turnId: 'reused', model: 'A', cost: { amount: 0.2, source: 'opencode-reported', unit: 'USD' } }],
    ['session', { origin: 'new', model: 'B', native: 'native-b' }],
    ['turn-completed', { turnId: 'reused', model: 'B', usage: { input: 21, cached: 19, output: 7, reasoning: 3 },
      contextWindow: { used: 19, limit: 150, model: 'B' } }],
    ['session', { origin: 'recovered', model: 'B', native: 'native-c' }],
    ['text', data('the end')],
  ];
  const legacy = Buffer.from(JSON.stringify({ ...one.append(...source[0], at) }));
  writeFileSync(rotated, legacy);
  assert.equal(f.storage.hasJournal(f.chat.id, 'b'), false);
  f.storage.journal(f.chat.id, 'b').read();
  assert.equal(f.storage.hasJournal(f.chat.id, 'b'), false);
  assert.equal(classifyHome(f.home).layout, 1);
  const many = f.storage.journal(f.chat.id, 'a');
  for (const [type, value] of source.slice(1)) {
    assert.deepEqual(many.append(type, value, at), one.append(type, value, at));
  }
  const parts = journalPaths(rotated);
  assert.deepEqual(readFileSync(rotated), legacy);
  assert.equal(classifyHome(f.home).layout, 2);
  assert.equal(classifyHome(f.home).guard, 'ok');
  assert.ok(readdirSync(parts.parts).length >= 4);
  const big = path.join(parts.parts, '00000002.ndjson');
  assert.equal(readFileSync(big, 'utf8').trim().split('\n').length, 1);
  assert.ok(readFileSync(big).length > 240);
  assert.deepEqual([...many.iterate()], [...one.iterate()]);
  assert.deepEqual(many.tokens.snapshot(), one.tokens.snapshot());
  f.storage.close();

  const reads = [];
  const again = f.open({ onRead: (file, bytes) => reads.push([file, bytes]) }).journal(f.chat.id, 'a');
  assert.deepEqual(reads.map(([file]) => file), [again.activeFile]);
  assert.deepEqual(again.read({ tail: 2 }), one.read({ tail: 2 }));
  assert.deepEqual(reads.map(([file]) => file), [again.activeFile]);
  reads.length = 0;
  assert.deepEqual(again.read({ after: 0, through: 2, limit: 100 }), one.read({ after: 0, through: 2, limit: 100 }));
  assert.deepEqual(reads.map(([file]) => path.basename(file)), ['a.ndjson', '00000001.ndjson']);
  reads.length = 0;
  assert.deepEqual(again.read({only:[1,3]}).events.map(e=>e.seq),[1,3]);
  assert.deepEqual(reads.map(([file]) => path.basename(file)), ['a.ndjson', '00000002.ndjson']);
  reads.length = 0;
  assert.deepEqual(again.read({after:0,through:8,only:[1,8]}).events.map(e=>e.seq),[1,8]);
  assert.deepEqual(reads.map(([file]) => path.basename(file)), ['a.ndjson']);
  assert.deepEqual(again.tokens.snapshot(), one.tokens.snapshot());
  assert.equal(again.tokens.contextWindow, null);
  assert.deepEqual(again.tokens.page().costs, [{ amount: 0.2, measured: 1, unit: 'USD' }]);
  assert.equal(again.append('text', data('next'), at).seq, 9);
});

test('bad index is rebuilt from verified parts, while missing, replaced and torn parts block writes', async t => {
  const f = await fixture(t);
  const file = f.storage.journalFile(f.chat.id, 'a'), names = journalPaths(file);
  const journal = f.storage.journal(f.chat.id, 'a');
  for (let i = 0; i < 4; i++) journal.append('text', data(String(i).repeat(180)), at);
  f.storage.close();
  const original = readFileSync(names.index);
  for (const breakIndex of [() => rmSync(names.index), () => writeFileSync(names.index, '{}')]) {
    breakIndex();
    const rebuilt = new Journal(file);
    assert.equal(rebuilt.last, 4);
    assert.deepEqual(rebuilt.read({ after: 1, limit: 2 }).events.map(e => e.seq), [2, 3]);
    assert.deepEqual(readFileSync(names.index), original);
  }
  rmSync(names.index);
  mkdirSync(names.index); // Derived file cannot be recreated, but history remains readable.
  assert.equal(new Journal(file).read({ tail: 1 }).events[0].seq, 4);
  rmSync(names.index, { recursive: true });
  new Journal(file); // Republish a valid derived index before changing a closed part.

  const older = path.join(names.parts, '00000001.ndjson');
  const content = readFileSync(older, 'utf8');
  writeFileSync(older, content.replace('1'.repeat(180), 'x'.repeat(180)));
  const changed = new Journal(file);
  assert.deepEqual(changed.read({ tail: 1 }).events.map(e => e.seq), [4]);
  assert.equal(changed.read().problem.details.part, '00000001.ndjson');
  assert.throws(() => [...changed.iterate()], { code: 'storage-unavailable' });
  assert.throws(() => changed.append('text', data('do not write')), { code: 'storage-unavailable' });
  writeFileSync(older, content);
  const active = new Journal(file).activeFile;
  renameSync(active, active + '.away');
  const missing = new Journal(file);
  assert.ok(missing.problem);
  assert.throws(() => missing.append('text', data('missing')), { code: 'storage-unavailable' });
  renameSync(active + '.away', active);
  appendFileSync(active, '{"seq":5');
  const torn = new Journal(file);
  assert.equal(torn.last, 4);
  assert.equal(torn.read({ tail: 1 }).events[0].seq, 4);
  assert.throws(() => torn.append('text', data('torn')), { code: 'storage-unavailable' });
});

test('opening an oversized legacy journal is read-only and only the next write rotates it', async t => {
  const f = await fixture(t, { partBytes: 10 * 1024 ** 2 });
  const file = f.storage.journalFile(f.chat.id, 'a');
  const legacy = Buffer.from(JSON.stringify({ seq: 1, at, type: 'text', data: data('я'.repeat(6 * 1024 ** 2)) }));
  writeFileSync(file, legacy);
  const initial = f.storage.journal(f.chat.id, 'a');
  assert.equal(initial.read({ tail: 1 }).events[0].data.text.length, 6 * 1024 ** 2);
  assert.equal(classifyHome(f.home).layout, 1);
  assert.equal(existsSync(journalPaths(file).chain), false);
  assert.equal(initial.append('text', data('new part'), at).seq, 2);
  assert.equal(classifyHome(f.home).layout, 2);
  assert.deepEqual(readFileSync(file), legacy);
  assert.equal(new Journal(file).read({ tail: 1 }).events[0].data.text, 'new part');
});

test('a lost active file, a case alias and a directory in place of a part never become new journals', async t => {
  const f = await fixture(t);
  const first = f.storage.journal(f.chat.id, 'a');
  first.append('text', data('a'.repeat(180)), at);
  const file = first.file, names = journalPaths(file);
  renameSync(file, file + '.away');
  assert.throws(() => first.append('text', data('must not go into a new first part')), { code: 'storage-unavailable' });
  assert.equal(existsSync(file), false);
  renameSync(file + '.away', file);
  mkdirSync(names.parts);
  assert.ok(new Journal(file).problem);
  rmSync(names.parts, { recursive: true });

  const restored = new Journal(file, { partBytes: 240 });
  restored.append('text', data('b'.repeat(180)), at);
  const next = restored.activeFile;
  renameSync(next, next + '.away');
  mkdirSync(next);
  const occupied = new Journal(file);
  assert.ok(occupied.problem);
  assert.throws(() => occupied.append('text', data('refuse')), { code: 'storage-unavailable' });
  rmSync(next, { recursive: true });
  renameSync(next + '.away', next);
  renameSync(next, next + '.case');
  renameSync(next + '.case', next.replace(/\.ndjson$/, '.NDJSON'));
  assert.ok(new Journal(file).problem);
});

for (const [stage, marker, guard, saved] of [
  ['before-storage.json', 1, 1, 1],
  ['after-storage.json', 2, 1, 1],
  ['before-catalog.json', 2, 1, 1],
  ['after-catalog.json', 2, 2, 1],
  ['before-rotation', 2, 2, 1],
  ['after-rotation', 2, 2, 1],
  ['after-first-record', 2, 2, 2],
]) {
  test('process interruption at ' + stage + ' can resume without lost sequence', async t => {
    const f = await fixture(t);
    const first = f.storage.journal(f.chat.id, 'a');
    first.append('text', data('first'.repeat(40)), at);
    const original = readFileSync(first.file), rootId = f.storage.rootId;
    f.storage.close();
    const flag = path.join(f.root, 'reached');
    const child = spawnSync(process.execPath, [worker, f.home, f.chat.id, stage, flag], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
    assert.equal(readFileSync(flag, 'utf8'), stage, child.error?.message ?? child.stderr);
    assert.notEqual(child.status, 0);
    const h = homePaths(f.home);
    assert.deepEqual([json(h.storageFile).schema, json(h.guardFile).targetLayout], [marker, guard]);
    assert.equal(existsSync(journalPaths(first.file).index), false);
    inspectExitedFixture(h.lockDir, child.pid, () => f.open(), { code: 'conflict' });
    const storage = f.open();
    assert.equal(storage.rootId, rootId);
    const recovered = storage.journal(f.chat.id, 'a');
    assert.equal(recovered.last, saved);
    assert.equal(recovered.append('text', data('after restart'), at).seq, saved + 1);
    assert.deepEqual([...recovered.iterate()].map(e => e.seq), Array.from({ length: saved + 1 }, (_, i) => i + 1));
    assert.deepEqual(readFileSync(first.file).subarray(0, original.length), original);
  });
}

test('an uncertain marker write is checked against disk and a later missing guard is restored at layout two', async t => {
  const f = await fixture(t, { writeLayout(file, value) {
    writeJsonFile(file, value);
    throw Error('simulated lost write result');
  } });
  const originalRootId = f.storage.rootId;
  const journal = f.storage.journal(f.chat.id, 'a');
  journal.append('text', data('a'.repeat(190)), at);
  journal.append('text', data('b'.repeat(190)), at);
  assert.deepEqual([classifyHome(f.home).layout, classifyHome(f.home).guard], [2, 'ok']);
  const h = homePaths(f.home);
  f.storage.close();
  rmSync(h.guardFile);
  const protectedStorage = f.open();
  assert.equal(protectedStorage.rootId, originalRootId);
  assert.equal(json(h.guardFile).targetLayout, 2);
  writeJsonFile(h.storageFile, { ...json(h.storageFile), schema: 1 });
  assert.equal(classifyHome(f.home).state, 'damaged');
  assert.throws(() => protectedStorage.journal(f.chat.id, 'a').append('text', data('refuse')), { code: 'storage-unavailable' });
});

test('retry after losing the first rotated commit reconciles the same file and event once', t => {
  const root = scratch('ajp-flush');
  t.after(() => cleanup(root));
  let first = true;
  const journal = new Journal(path.join(root, 'a.ndjson'), { partBytes: 170, fault(stage) {
    if (stage === 'after-first-record' && first) { first = false; throw Error('first-part result lost'); }
  } });
  journal.append('text', data('a'.repeat(140)), at);
  const pending = data('b'.repeat(140));
  assert.throws(() => journal.append('input', pending, at), /first-part result lost/);
  const bytes = readFileSync(journal.activeFile);
  assert.equal(journal.last, 1);
  assert.equal(journal.append('input', pending, at).seq, 2);
  assert.deepEqual(readFileSync(journal.activeFile), bytes);
  assert.equal(journal.append('text', data('next part'), at).seq, 3);
  assert.deepEqual([...new Journal(journal.file).iterate()].map(event => event.seq), [1, 2, 3]);
});

test('part and atomic metadata paths fit the Windows budget including at a long legacy location', {
  skip: process.platform !== 'win32',
}, t => {
  const root = scratch('ajp-long');
  t.after(() => cleanup(root));
  const id = 'x'.repeat(32);
  function at(length) {
    const dir = path.join(root, 'a'.repeat(length - root.length - 1));
    mkdirSync(dir);
    return path.join(dir, id + '.ndjson');
  }
  const valid = new Journal(at(PATH_BUDGET - 75), { partBytes: 125 });
  valid.append('text', data('a'.repeat(120)));
  assert.equal(valid.append('text', data('a'.repeat(120))).seq, 2);
  assert.equal(new Journal(valid.file).last, 2);
  let protectedRoot = false;
  const tooLong = new Journal(at(PATH_BUDGET - 55), { partBytes: 125, protect: () => { protectedRoot = true; } });
  tooLong.append('text', data('b'.repeat(120)));
  const before = readFileSync(tooLong.file);
  assert.throws(() => tooLong.append('text', data('would overflow')), { code: 'storage-unavailable' });
  assert.equal(protectedRoot, false);
  assert.deepEqual(readFileSync(tooLong.file), before);
  assert.equal(existsSync(journalPaths(tooLong.file).parts), false);
});

for (const rotated of [false, true]) for (const fault of ['close', 'stat']) {
  test('a failed ' + fault + ' after flush publishes once on retry (' + (rotated ? 'first record of new part' : 'ordinary record') + ')', async t => {
    const root = scratch('ajp-late');
    t.after(() => cleanup(root));
    const journal = new Journal(path.join(root, 'a.ndjson'), { partBytes: rotated ? 220 : 1024 });
    journal.append('text', data('seed '.repeat(32)), at);
    const file = journal.parts.pathOf(rotated ? 1 : 0);
    const emitted = [];
    const health = new StorageHealth({ check: () => ({ ok: true }), delays: [60000], changed() {}, resumed() {}, suspend() {},
      confirm: () => { journal.recheck(); return { ok: true }; },
      append: (_, type, value, time) => { const event = journal.append(type, value, time); emitted.push(event); return event; },
    });
    t.after(() => health.close());
    const originals = { appendFileSync: fs.appendFileSync, closeSync: fs.closeSync, lstatSync: fs.lstatSync };
    let written, closed = false, injected = false;
    const fail = () => { injected = true; throw Object.assign(Error('late journal fault'), { code: 'EIO' }); };
    fs.appendFileSync = (fd, bytes, ...args) => {
      originals.appendFileSync(fd, bytes, ...args);
      if (String(bytes).includes('turn-completed')) written = fd;
    };
    fs.closeSync = fd => {
      originals.closeSync(fd);
      if (written !== undefined && fd === written) {
        closed = true;
        if (fault === 'close' && !injected) fail();
      }
    };
    fs.lstatSync = (filePath, ...args) => {
      if (fault === 'stat' && closed && !injected && filePath === file) fail();
      return originals.lstatSync(filePath, ...args);
    };
    syncBuiltinESMExports();
    try {
      assert.equal(health.record('a', 'turn-completed', { turnId: 'one', outcome: 'ok',
        usage: { input: 5, cached: 2, output: 3, reasoning: null } }), null);
      assert.ok(injected);
    } finally { Object.assign(fs, originals); syncBuiltinESMExports(); }
    assert.equal(health.buffer.length, 1);
    assert.ok(journal.pendingWrite);
    assert.equal(journal.last, 1);
    assert.equal(journal.tokens.turns, 0);
    assert.deepEqual(emitted, []);
    const writtenBytes = readFileSync(file);
    if (!rotated && fault === 'close') {
      writeFileSync(file, String(writtenBytes).replace('seed', 'fake'));
      await assert.rejects(health.retry(), { code: 'storage-unavailable' });
      assert.ok(journal.pendingWrite);
      assert.equal(health.buffer.length, 1);
      assert.equal(journal.last, 1);
      assert.deepEqual(emitted, []);
      writeFileSync(file, writtenBytes);
    }
    await health.retry();
    await health.retry();
    assert.deepEqual(readFileSync(file), writtenBytes);
    assert.equal(journal.pendingWrite, null);
    assert.deepEqual(emitted.map(event => event.seq), [2]);
    assert.equal(health.view(), null);
    for (const copy of [journal, new Journal(journal.file)]) {
      assert.deepEqual([...copy.iterate()].filter(event => event.type === 'turn-completed').map(event => event.seq), [2]);
      assert.deepEqual(copy.tokens.summary(), { turns: 1, measured: 1, input: 5, cached: 2, output: 3 });
    }
  });
}

test('a good page after an initial EBUSY keeps incomplete totals fenced until a full recheck', t => {
  const root = scratch('ajp-index-recheck');
  t.after(() => cleanup(root));
  const file = path.join(root, 'a.ndjson'), original = new Journal(file, { partBytes: 140 });
  const turn = n => ({ turnId: String(n), usage: { input: n, cached: 0, output: n, reasoning: null }, outcome: 'ok' });
  for (let i = 1; i <= 4; i++) original.append('turn-completed', turn(i), at);
  const closed = original.parts.pathOf(1);
  rmSync(journalPaths(file).index);
  const { openSync } = fs;
  let injected = false;
  fs.openSync = (filePath, flags, ...args) => {
    if (!injected && filePath === closed && flags === 'r') {
      injected = true;
      throw Object.assign(Error('initial closed-part read'), { code: 'EBUSY' });
    }
    return openSync(filePath, flags, ...args);
  };
  syncBuiltinESMExports();
  let reopened;
  try { reopened = new Journal(file, { partBytes: 140 }); }
  finally { fs.openSync = openSync; syncBuiltinESMExports(); }
  assert.ok(injected);
  assert.ok(reopened.problem);
  assert.equal(reopened.tokens.turns, 3);
  const read = reopened.read({ after: 1, limit: 1, through: 2 });
  assert.deepEqual(read.events.map(event => event.seq), [2]);
  assert.ok(read.problem);
  assert.equal(existsSync(journalPaths(file).index), false);
  assert.throws(() => reopened.append('turn-completed', turn(5), at), { code: 'storage-unavailable' });
  reopened.recheck();
  assert.equal(reopened.problem, null);
  assert.deepEqual(reopened.tokens.summary(), original.tokens.summary());
  assert.deepEqual([...reopened.iterate()], [...original.iterate()]);
  const earlier = reopened.number;
  assert.equal(reopened.append('turn-completed', turn(5), at).seq, 5);
  assert.equal(reopened.number, earlier + 1);
  assert.ok(existsSync(journalPaths(file).index));
  const reads = [];
  const after = new Journal(file, { onRead: path => reads.push(path) });
  assert.deepEqual(reads, [after.activeFile]);
  assert.deepEqual(after.tokens.summary(), { turns: 5, measured: 5, input: 15, cached: 0, output: 15 });
  assert.deepEqual([...after.iterate()].map(event => event.seq), [1, 2, 3, 4, 5]);
});

for (const changed of [null, 'chain', 'active']) {
  test('rechecking a published started marker confirms only the same chain and pending bytes (' + (changed ?? 'untouched') + ')', async t => {
    const root = scratch('ajp-first-confirm');
    t.after(() => cleanup(root));
    const journal = new Journal(path.join(root, 'a.ndjson'), { partBytes: 220 });
    journal.append('text', data('seed '.repeat(45)), at);
    const emitted = [];
    const health = new StorageHealth({ check: () => ({ ok: true }), delays: [60000], changed() {}, resumed() {}, suspend() {},
      confirm: () => { journal.recheck(); return { ok: true }; },
      append: (_, type, value, time) => { const event = journal.append(type, value, time); emitted.push(event.seq); return event; },
    });
    t.after(() => health.close());
    const mark = journal.parts.paths.chain, write = journal.parts.writeChain.bind(journal.parts);
    let injected = false;
    journal.parts.writeChain = expected => {
      if (!expected.first?.started || injected) return write(expected);
      const { readFileSync } = fs;
      fs.readFileSync = (file, ...args) => {
        if (file === mark && !injected) { injected = true; throw Object.assign(Error('confirmation read'), { code: 'EBUSY' }); }
        return readFileSync(file, ...args);
      };
      syncBuiltinESMExports();
      try { return write(expected); }
      finally { fs.readFileSync = readFileSync; syncBuiltinESMExports(); }
    };
    assert.equal(health.record('a', 'turn-completed', { turnId: 'once', outcome: 'ok',
      usage: { input: 5, cached: 2, output: 3, reasoning: null } }), null);
    assert.ok(injected);
    assert.equal(json(mark).value.first.started, true);
    assert.equal(journal.chain.first.started, false);
    assert.equal(journal.pendingWrite.event.seq, 2);
    assert.equal(journal.last, 1);
    const expected = readFileSync(mark), active = readFileSync(journal.activeFile);

    if (changed) {
      if (changed === 'chain') {
        const value = json(mark).value;
        value.first.sha256 = 'f'.repeat(64);
        const sha256 = createHash('sha256').update(JSON.stringify(value)).digest('hex');
        writeFileSync(mark, JSON.stringify({ value, sha256 }));
      } else writeFileSync(journal.activeFile, String(active).replace('"turnId":"once"', '"turnId":"fake"'));
      await assert.rejects(health.retry(), { code: 'storage-unavailable' });
      assert.equal(journal.pendingWrite.event.seq, 2);
      assert.equal(journal.chain.first.started, false);
      assert.equal(health.view().buffered, 1);
      assert.deepEqual(emitted, []);
      if (changed === 'chain') writeFileSync(mark, expected);
      else writeFileSync(journal.activeFile, active);
    }

    await health.retry();
    await health.retry();
    assert.equal(health.view(), null);
    assert.deepEqual(emitted, [2]);
    assert.equal(journal.pendingWrite, null);
    assert.deepEqual(readFileSync(mark), expected);
    assert.deepEqual(readFileSync(journal.activeFile), active);
    assert.ok(existsSync(journal.parts.paths.index));
    for (const j of [journal, new Journal(journal.file)]) {
      assert.deepEqual([...j.iterate()].map(e => e.seq), [1, 2]);
      assert.deepEqual(j.tokens.summary(), { turns: 1, measured: 1, input: 5, cached: 2, output: 3 });
    }
  });
}

function splitPrefix(root) {
  const file = path.join(root, 'a.ndjson');
  const original = new Journal(file, { partBytes: 360 });
  for (let i = 1; i <= 3; i++) original.append('text', data('prefix ' + i), at);
  original.append('text', data('later part '.repeat(60)), at);
  assert.equal(original.number, 1);
  assert.equal(original.previous, 3);
  return { file, paths: journalPaths(file) };
}

for (const damage of ['JSON', 'checksum', 'missing']) {
  test('damaged part metadata exposes only a paginated read-only prefix (' + damage + ')', t => {
    const root = scratch('ajp-prefix');
    t.after(() => cleanup(root));
    const { file, paths } = splitPrefix(root);
    const prefix = readFileSync(file).subarray(0, -1); // A complete final JSON record without LF.
    writeFileSync(file, prefix);
    rmSync(paths.index);
    if (damage === 'JSON') writeFileSync(paths.chain, '{"broken":');
    else if (damage === 'checksum') writeFileSync(paths.chain, JSON.stringify({ ...json(paths.chain), sha256: 'f'.repeat(64) }));
    else rmSync(paths.chain);
    const before = existsSync(paths.chain) ? readFileSync(paths.chain) : null;
    const reads = [];
    const journal = new Journal(file, { onRead: seen => reads.push(seen) });
    function page(options, seq) {
      const result = journal.read(options);
      assert.deepEqual(result.events.map(event => event.seq), seq);
      assert.equal(result.last, 3);
      assert.ok(result.problem);
    }
    page({ limit: 2 }, [1, 2]);
    page({ after: 1, through: 2 }, [2]);
    page({ tail: 2, through: 3 }, [2, 3]);
    page({ tail: 0 }, []);
    page({ after: 3 }, []);
    page({ through: 0 }, []);
    assert.ok(reads.length >= 3 && reads.every(seen => seen === file));
    assert.equal(journal.chain, undefined);
    assert.equal(journal.active, undefined);
    assert.equal(journal.activeHash, null);
    assert.equal(journal.last, 0);
    assert.equal(journal.tokens.turns, 0);
    assert.throws(() => journal.append('text', data('do not append')), { code: 'storage-unavailable' });
    assert.throws(() => [...journal.iterate()], { code: 'storage-unavailable' });
    assert.throws(() => journal.recheck(), { code: 'storage-unavailable' });
    page({ tail: 1 }, [3]);
    assert.deepEqual(readFileSync(file), prefix);
    assert.deepEqual(existsSync(paths.chain) ? readFileSync(paths.chain) : null, before);
    assert.equal(existsSync(paths.index), false);
  });
}

test('the read-only prefix stops before malformed, missing or torn records', t => {
  const root = scratch('ajp-bad-prefix');
  t.after(() => cleanup(root));
  const { file, paths } = splitPrefix(root);
  const [first, second, third] = readFileSync(file, 'utf8').trimEnd().split('\n');
  writeFileSync(paths.chain, '{"broken":');
  for (const [body, seq] of [
    [[first, '{bad}', second, third].join('\n'), [1]],
    [[first, third, second].join('\n'), [1]],
    [[first, second, third.slice(0, -3)].join('\n'), [1, 2]],
  ]) {
    writeFileSync(file, body);
    const journal = new Journal(file);
    const diagnosis = journal.problem;
    const page = journal.read({ tail: 100 });
    assert.deepEqual(page.events.map(event => event.seq), seq);
    assert.equal(page.last, seq.length);
    assert.ok(page.problem);
    assert.equal(journal.problem, diagnosis);
    assert.deepEqual(journal.read({ after: seq.length }).events, []);
    assert.equal(readFileSync(file, 'utf8'), body);
  }
});

test('a read-only prefix never follows a linked first part', t => {
  const root = scratch('ajp-linked-prefix');
  t.after(() => cleanup(root));
  const { file, paths } = splitPrefix(root);
  writeFileSync(paths.chain, '{bad');
  const target = path.join(root, 'target.ndjson');
  renameSync(file, target);
  linkSync(target, file);
  assert.deepEqual(new Journal(file).read().events, []);
  rmSync(file);
  try { symlinkSync(target, file, 'file'); }
  catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.diagnostic('Symbolic links require additional Windows privileges; the hard-link case passed.');
    return;
  }
  const page = new Journal(file).read();
  assert.deepEqual(page.events, []);
  assert.equal(page.last, 0);
  assert.ok(page.problem);
});
