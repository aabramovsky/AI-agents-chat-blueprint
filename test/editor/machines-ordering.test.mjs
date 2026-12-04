// Ordering and acknowledgement regressions of the machine service protocol.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { createRecordSync } from '../../src/editor/machines/records.mjs';

const SELF = randomUUID(), PEER = randomUUID(), hash = n => String(n).repeat(64).slice(0, 64);
function fixture(t) {
  const control = { broken: false, signal: 'same' }, sent = [];
  const rows = ['one', 'two'].map(chatId => ({ chatId, pairId: 'pair', conversationId: randomUUID(), state: 'active', ack: { seq: 6, chainHash: hash(6) } }));
  const registry = { getPeer: () => ({ state: 'ready', scopes: ['conversations'], peer: { installationId: PEER } }), identity: () => ({ installationId: SELF }) };
  const open = async chatId => ({ signalFile: path.join(process.env.ACHAT_TEST_TMP || os.tmpdir(), 'missing-watch-dir', chatId), signal: () => control.signal,
    async call(op) {
      const row = rows.find(r => r.chatId === chatId);
      if (op === 'bridgeReceived') return { seq: 6, chainHash: hash(6) };
      if (op === 'bridgeHead') return { conversationId: row.conversationId, origin: SELF, seq: row.ack.seq, chainHash: row.ack.chainHash, registrations: [] };
      if (op === 'bridgeAck' && chatId === 'one' && control.broken) throw Object.assign(new Error('history conflict'), { kind: 'bridge-conflict' });
      return true;
    } });
  const sync = createRecordSync({ links: () => rows, registry, open, save() {}, send: async (...args) => sent.push(args), seal: async () => { throw new Error('unexpected record'); } });
  t.after(() => sync.close());
  const ack = (seq, more = {}) => ({ conversationId: rows[0].conversationId, origin: SELF, throughSeq: seq, chainHash: hash(seq), ...more });
  return { rows, sync, sent, control, ack };
}
test('late ACK and heads do not pause a link; only a fresh correlated rollback does', async t => {
  const f = fixture(t);
  await f.sync.receive('pair', 'ack', f.ack(5));
  await f.sync.receive('pair', 'heads', { heads: [{ conversationId: f.rows[0].conversationId, origin: PEER, seq: 5, chainHash: hash(5) }] });
  assert.equal(f.rows[0].state, 'active'); assert.equal(f.sent.at(-1)[2].throughSeq, 6);
  await f.sync.announce('pair'); const probeId = f.sent.at(-1)[2].probeId;
  await f.sync.receive('pair', 'ack', f.ack(7));
  await f.sync.receive('pair', 'ack', f.ack(6, { probeId })); // computed before ACK 7: baseline was 6
  assert.equal(f.rows[0].state, 'active'); assert.equal(f.rows[0].ack.seq, 7);
  await assert.rejects(f.sync.receive('pair', 'ack', f.ack(5, { probeId })), /потерял/);
  assert.equal(f.rows[0].state, 'error'); assert.equal(f.rows[1].state, 'active');
});
test('one source history conflict leaves another chat of the pair active', async t => {
  const f = fixture(t); await f.sync.start(); f.control.broken = true; f.control.signal = 'changed';
  f.sync.schedule('pair'); await new Promise(r => setTimeout(r, 30));
  assert.equal(f.rows[0].state, 'error'); assert.equal(f.rows[1].state, 'active');
});
