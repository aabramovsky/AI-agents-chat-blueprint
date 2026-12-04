// RecordSync on a fake clock and a fake chat: what goes over the carrier, and when. A Telegram receipt is never
// taken for delivery; only the neighbour's ACK moves the position. No Git, no Telegram, no models.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stand, peerRecord, initialHash, encodeRecord, CONV, PEER, PAIR } from './machines-records-stand.mjs';

const MIN = 60000;

test('a document whose ACK is lost is probed with heads only and never uploaded again on a timer', async t => {
  const s = stand(t);
  s.chat.add({ big: true });
  await s.sync.start(); await s.settle();
  assert.deepEqual(s.types(), ['heads', 'register', 'record']);
  assert.equal(s.records()[0].via, 'document');
  assert.ok(s.persisted()[0].sending.packetId, 'the intent was saved before the upload');

  // Before the first interval nothing more goes; after each one a single heads probe, at growing intervals.
  await s.tick(); s.advance(14000); await s.tick();
  assert.deepEqual(s.types(), ['heads', 'register', 'record']);
  for (const wait of [15000, MIN, 5.5 * MIN, 16.5 * MIN, 66 * MIN]) {
    const before = s.sent.length;
    s.advance(wait + 1); await s.tick(); await s.tick();
    assert.deepEqual(s.types().slice(before), ['heads'], `after ${wait} ms`);
  }
  assert.equal(s.records().length, 1, 'the document was not uploaded again');
  const heads = s.sent.filter(item => item.type === 'heads').at(-1).data;
  assert.deepEqual(heads.heads.map(h => [h.origin, h.seq]), [[s.chat.own[0].origin, 1]]);
  assert.equal(typeof heads.probeId, 'string');

  // The neighbour answers the probe: the position moves, the intent is gone, and the link is idle.
  await s.sync.receive(PAIR, 'ack', s.ack(1, { probeId: heads.probeId }));
  await s.settle();
  assert.equal(s.row.ack.seq, 1);
  assert.equal(s.row.sending, null);
  const quiet = s.sent.length;
  s.advance(2 * 60 * MIN); await s.tick();
  assert.equal(s.sent.length, quiet);
});

test('a small record is repeated exactly twice with the same packet, then only probed', async t => {
  const s = stand(t);
  s.chat.add();
  await s.sync.start(); await s.settle();
  assert.deepEqual(s.types(), ['heads', 'register', 'record']);
  const first = s.records()[0];
  assert.equal(first.via, 'text');
  for (const wait of [15000, MIN, 5.5 * MIN, 16.5 * MIN]) { s.advance(wait + 1); await s.tick(); }
  const records = s.records();
  assert.equal(records.length, 3, JSON.stringify(s.types()));
  assert.ok(records.every(item => item.packetId === first.packetId && item.seq === 1), 'one packet, repeated');
  assert.deepEqual(s.types().slice(3), ['record', 'record', 'heads', 'heads']);
  assert.equal(s.types().filter(type => type === 'register').length, 1, 'registration is not repeated with the record');
});

test('an idle link sends nothing and does not read its head again until the chat signal changes', async t => {
  const s = stand(t);
  s.chat.add();
  await s.sync.start(); await s.settle();
  await s.sync.receive(PAIR, 'ack', s.ack(1)); await s.settle();
  const frames = s.sent.length, heads = s.chat.count('bridgeHead');
  for (let i = 0; i < 6; i++) { s.advance(60 * MIN); await s.tick(); }
  assert.equal(s.sent.length, frames, 'no frames while idle');
  assert.equal(s.chat.count('bridgeHead'), heads, 'no head computation while idle');
  assert.equal(s.chat.count('bridgeExport'), 1);

  // A new local record changes the signal: one head read, one record.
  s.chat.add(); await s.tick();
  assert.equal(s.chat.count('bridgeHead'), heads + 1);
  assert.deepEqual(s.records().map(item => item.seq), [1, 2]);
});

test('a request resends from the requested position at most once in 15 seconds; an ACK moves the position', async t => {
  const s = stand(t);
  s.chat.add(); s.chat.add();
  await s.sync.start(); await s.settle();
  await s.sync.receive(PAIR, 'ack', s.ack(1)); await s.settle();
  assert.deepEqual(s.records().map(item => item.seq), [1, 2]);
  const second = s.records()[1];

  // The neighbour asks again from 1: the same packet goes again, with its registration first.
  await s.sync.receive(PAIR, 'request', s.ack(1)); await s.settle();
  assert.deepEqual(s.types().slice(-2), ['register', 'record']);
  assert.equal(s.records().at(-1).packetId, second.packetId);
  const after = s.sent.length;
  await s.sync.receive(PAIR, 'request', s.ack(1)); await s.settle();
  s.advance(10000);
  await s.sync.receive(PAIR, 'request', s.ack(1)); await s.settle();
  assert.equal(s.sent.length, after, 'repeated requests within 15 s are answered once');
  s.advance(5001);
  await s.sync.receive(PAIR, 'request', s.ack(1)); await s.settle();
  assert.deepEqual(s.types().slice(after), ['register', 'record']);

  await s.sync.receive(PAIR, 'ack', s.ack(2)); await s.settle();
  assert.equal(s.row.ack.seq, 2);
  assert.equal(s.row.sending, null);
  assert.deepEqual(s.chat.acked, [1, 1, 1, 1, 1, 2]);
  // A delayed ACK below the position changes nothing.
  await s.sync.receive(PAIR, 'ack', s.ack(1)); await s.settle();
  assert.equal(s.row.ack.seq, 2);
  assert.equal(s.row.state, 'active');
});

test('a gap in incoming records is answered with a request and imports nothing', async t => {
  const s = stand(t);
  await s.sync.start(); await s.settle();
  const one = peerRecord(1, initialHash(CONV, PEER)), two = peerRecord(2, one.chainHash);
  await s.sync.receive(PAIR, 'record', encodeRecord(two)); await s.settle();
  assert.deepEqual(s.chat.imported, []);
  const request = s.sent.at(-1);
  assert.equal(request.type, 'request');
  assert.equal(request.data.throughSeq, 0);
  assert.equal(request.data.origin, PEER);
  await s.sync.receive(PAIR, 'record', encodeRecord(one));
  await s.sync.receive(PAIR, 'record', encodeRecord(two)); await s.settle();
  assert.deepEqual(s.chat.imported, [one.id, two.id]);
  assert.deepEqual(s.sent.slice(-2).map(item => [item.type, item.data.throughSeq]), [['ack', 1], ['ack', 2]]);
});

test('a wrong chain hash from the neighbour stops the link with an error instead of moving the position', async t => {
  const heads = stand(t);
  await heads.sync.start(); await heads.settle();
  await heads.sync.receive(PAIR, 'heads', { heads: [{ conversationId: CONV, origin: PEER, seq: 0, chainHash: 'f'.repeat(64) }] });
  assert.equal(heads.row.state, 'error');
  assert.match(heads.row.error, /Цепочка соседа/);

  const malformed = stand(t);
  await malformed.sync.start(); await malformed.settle();
  await malformed.sync.receive(PAIR, 'heads', { heads: [{ conversationId: CONV, origin: PEER, seq: 1, chainHash: 'not-a-hash' }] });
  assert.equal(malformed.row.state, 'error');

  const ack = stand(t);
  ack.chat.add();
  await ack.sync.start(); await ack.settle();
  await assert.rejects(ack.sync.receive(PAIR, 'ack', { ...ack.ack(1), chainHash: '0'.repeat(64) }), /подтверждение/);
  assert.equal(ack.row.state, 'error');
  assert.equal(ack.row.ack, undefined, 'the position did not move');

  // An ACK that names another origin is a protocol error of an authenticated neighbour: it stops the link too.
  const origin = stand(t);
  origin.chat.add();
  await origin.sync.start(); await origin.settle();
  await assert.rejects(origin.sync.receive(PAIR, 'ack', { ...origin.ack(1), origin: PEER }), /другой установке/);
  assert.equal(origin.row.ack, undefined);
  assert.equal(origin.row.state, 'error');
});

test('metadata of the source never reaches a model: only a new record in order is imported and announced', async t => {
  const s = stand(t);
  s.chat.add();
  await s.sync.start(); await s.settle();
  const one = peerRecord(1, initialHash(CONV, PEER)), three = peerRecord(3, one.chainHash);
  await s.sync.receive(PAIR, 'register', { conversationId: CONV, registrations: [{ installationId: PEER, participantId: 'mac-b', revision: 1 }] });
  await s.sync.receive(PAIR, 'heads', { probeId: 'p', heads: [{ conversationId: CONV, origin: PEER, seq: 2, chainHash: 'a'.repeat(64) }] });
  await s.sync.receive(PAIR, 'ack', s.ack(1));
  await s.sync.receive(PAIR, 'request', s.ack(1));
  await s.sync.receive(PAIR, 'record', encodeRecord(three));
  await s.settle();
  assert.deepEqual(s.chat.imported, []);
  assert.deepEqual(s.changed.filter(id => id === 'c1'), [], 'no chat wake-up for registration, heads, ACK, request or a gap');
  assert.equal(s.chat.registered.length, 1);

  await s.sync.receive(PAIR, 'record', encodeRecord(one));
  await s.sync.receive(PAIR, 'record', encodeRecord(one)); await s.settle();   // a duplicate after it
  assert.deepEqual(s.chat.imported, [one.id]);
  assert.deepEqual(s.changed.filter(id => id === 'c1'), ['c1'], 'one wake-up, for the one new record');
});
