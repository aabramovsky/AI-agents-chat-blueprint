import test from 'node:test';
import assert from 'node:assert/strict';
import { StorageHealth } from '../../src/editor/storage-health.mjs';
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
