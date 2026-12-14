import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { openManager } from '../../src/editor/manager.mjs';
import { homePaths } from '../../src/editor/layout.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { StorageHealth } from '../../src/editor/storage-health.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function harness(t) {
  const result = { current: { ok: true }, output: [], stops: [], resumes: 0 };
  result.health = new StorageHealth({
    check: () => result.current, append: (agentId, type, data, at) => {
      if (!result.current.ok) throw Error('offline');
      result.output.push({ agentId, type, data, at });
    },
    suspend: async definite => result.stops.push(definite), resumed: () => result.resumes++, changed: () => {}, delays: [10, 20],
  });
  t.after(() => result.health.close()); return result;
}
test('storage outage: quick recovery flushes output once and never replays rejected input', async t => {
  const x = harness(t); x.current = { ok: false, kind: 'unreadable', definite: false };
  assert.throws(() => x.health.record('a', 'input', { text: 'no' }, { required: true }), /недоступно/);
  x.health.record('a', 'text', { text: 'retained' });
  const originalTime = x.health.buffer[0].at;
  x.current = { ok: true }; await wait(60);
  assert.equal(x.health.view(), null); assert.equal(x.stops.length, 0);
  assert.deepEqual(x.output.map(e => e.type), ['text']); assert.equal(x.resumes, 1);
  assert.equal(x.output[0].at, originalTime);
});
test('storage outage: unreadable stays paused until explicit retry; missing store closes only its sessions', async t => {
  const x = harness(t), other = harness(t);
  x.current = { ok: false, kind: 'unreadable', definite: false };
  assert.throws(() => x.health.require()); await wait(70);
  assert.equal(x.health.view().phase, 'paused'); assert.deepEqual(x.stops, [false]);
  x.current = { ok: true }; await wait(40);
  assert.throws(() => x.health.require()); await x.health.retry(); assert.equal(x.health.view(), null);
  x.current = { ok: false, kind: 'missing', definite: true }; assert.throws(() => x.health.require());
  await wait(70); assert.equal(x.health.view().phase, 'stopped'); assert.deepEqual(x.stops, [false, true]);
  assert.equal(other.health.view(), null); assert.deepEqual(other.stops, []);
});
test('storage outage: output buffer is bounded by count and bytes and records a visible gap', async t => {
  const x = harness(t); x.current = { ok: false, kind: 'unreadable' };
  for (let i = 0; i < 1100; i++) x.health.record('a', 'text', { text: String(i) });
  x.health.record('b', 'text', { text: 'x'.repeat(1024 * 1024) });
  assert.equal(x.health.buffer.length, 1000); assert.ok(x.health.bytes <= 1024 * 1024);
  x.current = { ok: true }; await x.health.retry();
  assert.equal(x.output.filter(e => e.type === 'text').length, 1000);
  assert.deepEqual(x.output.filter(e => e.type === 'notice').map(e => e.agentId), ['a', 'b']);
  assert.equal(x.health.buffer.length, 0);
});

async function editor(t) {
  const root = scratch('journal-health'), home = path.join(root, 'Editor');
  const editors = [];
  const open = async () => {
    const manager = await openManager({ home, drivers: { fake: fakeDriver() } });
    editors.push(manager);
    return manager;
  };
  const manager = await open();
  t.after(async () => { for (const current of editors.reverse()) await current.close({ stopAgents: true }); cleanup(root); });
  const project = manager.saveProject({ name: 'Fixture', paths: [root] });
  const { id } = await manager.createChat({ projectId: project.id, name: 'Chat',
    agents: [{ id: 'a', name: 'A', provider: 'fake', model: 'small' }] });
  manager.health(id).delays = [60_000];
  return { home, manager, id, open, journal: manager.storage.journal(id, 'a') };
}

test('retryStorage verifies a temporarily busy closed part and flushes in the original reader', async t => {
  const { manager, id, journal } = await editor(t);
  journal.partBytes = 220;
  for (let row = 1; row <= 3; row++) manager.record(id, 'a', 'text', { text: String(row).repeat(145) });
  const closed = journal.parts.pathOf(1);
  const { openSync } = fs;
  let remaining = 1;
  fs.openSync = (file, flags, ...args) => {
    if (file === closed && flags === 'r' && remaining-- > 0) throw Object.assign(Error('temporary journal read'), { code: 'EBUSY' });
    return openSync(file, flags, ...args);
  };
  syncBuiltinESMExports();
  const range = { after: 1, through: 2, limit: 1 };
  try {
    const first = manager.history(id, 'a', range);
    assert.deepEqual(first.events, []);
    assert.ok(first.problem);
  } finally { fs.openSync = openSync; syncBuiltinESMExports(); }
  assert.equal(remaining, 0);

  const emitted = [];
  manager.events.on('event', event => emitted.push(event));
  assert.equal(manager.record(id, 'a', 'turn-completed', { turnId: 'preserved', outcome: 'ok',
    usage: { input: 9, cached: 2, output: 5, reasoning: null } }), null);
  assert.equal(manager.health(id).view().buffered, 1);
  assert.throws(() => manager.record(id, 'a', 'input', { text: 'do not replay' }, { required: true }), { code: 'storage-unavailable' });
  await manager.retryStorage(id);
  assert.equal(manager.storage.journal(id, 'a'), journal);
  assert.equal(manager.health(id).view(), null);
  assert.equal(journal.problem, null);
  assert.deepEqual(manager.history(id, 'a', range).events.map(e => e.seq), [2]);
  assert.deepEqual(emitted.map(e => [e.type, e.seq]), [['turn-completed', 4]]);
  assert.deepEqual([...journal.iterate()].map(e => e.seq), [1, 2, 3, 4]);
  assert.equal(journal.tokens.summary().input, 9);

  const original = fs.readFileSync(closed);
  fs.writeFileSync(closed, String(original).replace('2'.repeat(145), 'x'.repeat(145)));
  assert.ok(manager.history(id, 'a', range).problem);
  assert.equal(manager.record(id, 'a', 'text', { text: 'retained while damaged' }), null);
  await assert.rejects(manager.retryStorage(id), { code: 'storage-unavailable' });
  assert.equal(journal.last, 4);
  assert.equal(manager.health(id).view().buffered, 1);
  fs.writeFileSync(closed, original);
  await manager.retryStorage(id);
  assert.equal(manager.health(id).view(), null);
  assert.deepEqual(emitted.map(e => e.seq), [4, 5]);
  assert.equal([...journal.iterate()].at(-1).data.text, 'retained while damaged');
});

test('retryStorage repairs a missing layout-one guard exclusively without restarting', async t => {
  const { home, manager, id, journal } = await editor(t);
  manager.record(id, 'a', 'text', { text: 'existing' });
  const paths = homePaths(home), marker = fs.readFileSync(paths.storageFile);
  const expected = JSON.parse(fs.readFileSync(paths.guardFile, 'utf8'));
  const foreign = JSON.stringify({ ...expected, rootId: 'f'.repeat(32) });
  fs.unlinkSync(paths.guardFile);

  const { linkSync } = fs;
  let injected = false;
  fs.linkSync = (from, to) => {
    if (!injected && to === paths.guardFile) { injected = true; fs.writeFileSync(to, foreign); }
    return linkSync(from, to);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(manager.retryStorage(id), { code: 'storage-unavailable' }); }
  finally { fs.linkSync = linkSync; syncBuiltinESMExports(); }
  assert.ok(injected);
  assert.equal(fs.readFileSync(paths.guardFile, 'utf8'), foreign);
  assert.deepEqual(fs.readFileSync(paths.storageFile), marker);

  fs.unlinkSync(paths.guardFile);
  await manager.retryStorage(id);
  assert.equal(manager.health(id).view(), null);
  assert.equal(manager.storage.journal(id, 'a'), journal);
  assert.deepEqual(JSON.parse(fs.readFileSync(paths.guardFile, 'utf8')), expected);
  assert.equal(expected.targetLayout, 1);
  assert.deepEqual(fs.readFileSync(paths.storageFile), marker);
  assert.equal(manager.record(id, 'a', 'text', { text: 'next' }).seq, 2);
});

for (const point of ['chain', 'directory', 'active-stat', 'observed-active-stat']) {
  test('retryStorage finishes a cold journal after EBUSY (' + point + ') in the same Manager', async t => {
    const { manager, id, journal, open } = await editor(t);
    journal.partBytes = 170;
    for (let n = 1; n <= 4; n++) manager.record(id, 'a', 'turn-completed', {
      turnId: String(n), outcome: 'ok', usage: { input: n, cached: 0, output: n, reasoning: null },
    });
    assert.ok(journal.number > 0);
    await manager.close();
    const reopened = await open();
    reopened.health(id).delays = [60_000];
    const original = { readFileSync: fs.readFileSync, readdirSync: fs.readdirSync, lstatSync: fs.lstatSync };
    let injected = false, stats = 0;
    const fail = () => { injected = true; throw Object.assign(Error('cold journal I/O'), { code: 'EBUSY' }); };
    fs.readFileSync = (file, ...args) => {
      if (point === 'chain' && file === journal.parts.paths.chain && !injected) fail();
      return original.readFileSync(file, ...args);
    };
    fs.readdirSync = (file, ...args) => {
      if (point === 'directory' && file === journal.parts.paths.parts && !injected) fail();
      return original.readdirSync(file, ...args);
    };
    fs.lstatSync = (file, ...args) => {
      if (file === journal.activeFile && ++stats === (point === 'active-stat' ? 1 : 2) && point.endsWith('active-stat')) fail();
      return original.lstatSync(file, ...args);
    };
    syncBuiltinESMExports();
    try {
      const first = reopened.history(id, 'a');
      assert.ok(first.problem);
      if (point === 'chain') assert.deepEqual([first.last, first.events.length], [0, 0]);
    } finally { Object.assign(fs, original); syncBuiltinESMExports(); }
    assert.ok(injected);
    const reader = reopened.storage.journal(id, 'a');
    const emitted = [];
    reopened.events.on('event', event => emitted.push(event.seq));
    assert.equal(reopened.record(id, 'a', 'turn-completed', {
      turnId: '5', outcome: 'ok', usage: { input: 5, cached: 0, output: 5, reasoning: null },
    }), null);
    assert.equal(reopened.health(id).view().buffered, 1);

    if (point === 'observed-active-stat') {
      const file = journal.activeFile, saved = file + '.saved';
      const bytes = fs.readFileSync(file);
      fs.renameSync(file, saved);
      fs.writeFileSync(file, String(bytes).replace('"turnId":"4"', '"turnId":"X"'));
      await assert.rejects(reopened.retryStorage(id), { code: 'storage-unavailable' });
      assert.deepEqual(emitted, []);
      assert.equal(reopened.health(id).view().buffered, 1);
      fs.unlinkSync(file);
      fs.renameSync(saved, file);
    }
    await reopened.retryStorage(id);
    assert.equal(reopened.storage.journal(id, 'a'), reader);
    assert.deepEqual(emitted, [5]);
    assert.equal(reopened.health(id).view(), null);
    assert.deepEqual(reopened.history(id, 'a').events.map(event => event.seq), [1, 2, 3, 4, 5]);
    assert.deepEqual(reader.tokens.summary(), { turns: 5, measured: 5, input: 15, cached: 0, output: 15 });
  });
}

test('Manager shows an intact first part after a broken chain and still refuses retirement and retry', async t => {
  const { manager, id, journal, open } = await editor(t);
  // Include the new journal identifier while retaining the same two-record first part.
  journal.partBytes = 380;
  manager.record(id, 'a', 'input', { text: 'first message', source: 'owner' });
  manager.record(id, 'a', 'turn-completed', { turnId: 'first', outcome: 'ok',
    usage: { input: 5, cached: 1, output: 3, reasoning: null } });
  manager.record(id, 'a', 'text', { text: 'later part '.repeat(40) });
  assert.equal(journal.number, 1);
  assert.equal(journal.previous, 2);
  const file = journal.file, { chain, index } = journal.parts.paths, later = journal.activeFile;
  const [firstPart, laterPart] = [fs.readFileSync(file), fs.readFileSync(later)];
  await manager.close();
  fs.writeFileSync(chain, '{"truncated":');
  fs.unlinkSync(index);
  const reopened = await open();
  reopened.health(id).delays = [60_000];
  let cleanups = 0;
  reopened.drivers.fake.deleteSession = async () => { cleanups++; return true; };
  const firstPage = reopened.history(id, 'a', { tail: 200, limit: 1000 });
  assert.deepEqual(firstPage.events.map(event => event.seq), [1, 2]);
  assert.equal(firstPage.last, 2);
  assert.ok(firstPage.problem);
  assert.equal(reopened.tokenHistory(id, 'a').turns, 0);
  const chat = reopened.chat(id);
  const ticket = reopened.removeConfirmed('chats', id, {
    name: chat.name, chats: [{ id, name: chat.name, teamRevision: chat.teamRevision ?? 0 }],
  });
  const removal = reopened.removalJobs.get(ticket.id);
  await removal.done;
  assert.equal(removal.result.stage, 'failed');
  assert.equal(cleanups, 0);
  assert.equal(reopened.chat(id), chat);

  await assert.rejects(reopened.retryStorage(id), { code: 'storage-unavailable' });
  assert.deepEqual(reopened.history(id, 'a'), firstPage);
  const reader = reopened.storage.journal(id, 'a');
  assert.equal(reader.last, 0);
  assert.equal(reader.chain, undefined);
  assert.equal(reader.active, undefined);
  assert.equal(reopened.record(id, 'a', 'text', { text: 'buffered only' }), null);
  assert.deepEqual(fs.readFileSync(file), firstPart);
  assert.deepEqual(fs.readFileSync(later), laterPart);
  assert.equal(fs.readFileSync(chain, 'utf8'), '{"truncated":');
  assert.equal(fs.existsSync(index), false);
});
