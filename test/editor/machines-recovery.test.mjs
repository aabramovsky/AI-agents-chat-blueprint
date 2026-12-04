// RecordSync across a restart, a pause and a failed upload: the stored intent is the outbox. After a restart the
// same packet goes again, registration is not repeated, and the backlog leaves in order one record at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stand, PAIR } from './machines-records-stand.mjs';

const MIN = 60000;

test('a restart resumes from the stored intent: the same packet, no second registration, then the backlog in order', async t => {
  const first = stand(t);
  first.chat.add(); first.chat.add(); first.chat.add();
  await first.sync.start(); await first.settle();
  assert.deepEqual(first.types(), ['heads', 'register', 'record']);
  const packet = first.records()[0].packetId;
  await first.sync.close();                                // the program stops before any ACK

  // The next start reads the rows from their file, as the service does, over the same chat store.
  const second = stand(t, { rows: first.persisted(), chat: first.chat, dir: first.home });
  await second.sync.start(); await second.settle();
  assert.deepEqual(second.types(), ['heads'], 'before the interval of the stored intent only a probe goes');
  second.advance(15001); await second.tick();
  assert.deepEqual(second.records().map(item => [item.seq, item.packetId]), [[1, packet]], 'the same packet, not a new one');
  assert.equal(second.types().filter(type => type === 'register').length, 0, 'registration was stored with the intent');

  for (const seq of [1, 2, 3]) { await second.sync.receive(PAIR, 'ack', second.ack(seq)); await second.settle(); }
  assert.deepEqual(second.records().map(item => item.seq), [1, 2, 3]);
  assert.equal(second.row.ack.seq, 3);
  assert.equal(second.persisted()[0].ack.seq, 3, 'the position is saved');
  const quiet = second.sent.length;
  second.advance(60 * MIN); await second.tick();
  assert.equal(second.sent.length, quiet);
});

test('a paused link keeps its backlog and resumes it in order', async t => {
  const s = stand(t);
  s.chat.add();
  await s.sync.start(); await s.settle();
  await s.sync.receive(PAIR, 'ack', s.ack(1)); await s.settle();
  s.row.state = 'paused';
  s.chat.add(); s.chat.add();
  const held = s.sent.length;
  for (let i = 0; i < 3; i++) { s.advance(20 * MIN); await s.tick(); }
  assert.equal(s.sent.length, held, 'nothing leaves while paused');
  // Frames of the neighbour for a paused link are not imported either.
  await s.sync.receive(PAIR, 'ack', s.ack(1));
  assert.equal(s.sent.length, held);

  s.row.state = 'active';
  await s.tick();
  assert.deepEqual(s.records().map(item => item.seq), [1, 2]);
  await s.sync.receive(PAIR, 'ack', s.ack(2)); await s.settle();
  assert.deepEqual(s.records().map(item => item.seq), [1, 2, 3]);
  await s.sync.receive(PAIR, 'ack', s.ack(3)); await s.settle();
  assert.equal(s.row.ack.seq, 3);
});

test('an upload with an unknown outcome is repeated with the same packet after the back-off; nothing is lost or doubled', async t => {
  const s = stand(t);
  s.chat.add();
  s.failSends(1, 'record');                                // the upload itself fails after its intent was saved
  await s.sync.start(); await s.settle();
  assert.deepEqual(s.types(), ['heads', 'register']);
  const intent = s.persisted()[0].sending;
  assert.equal(intent.seq, 1);
  assert.match(intent.packetId, /^[0-9a-f-]{36}$/);
  assert.match(s.row.error ?? '', /Telegram недоступен/, 'the failure is visible on the link');
  assert.equal(s.row.state, 'active', 'a network failure is not a conflict');

  // Neither the pair back-off nor the record interval is skipped by the timer.
  await s.tick();
  s.advance(5001); await s.tick();
  assert.deepEqual(s.records(), []);
  s.advance(15001); await s.tick();
  assert.deepEqual(s.records().map(item => [item.seq, item.packetId]), [[1, intent.packetId]], 'the stored packet goes, once');
  assert.equal(s.types().filter(type => type === 'register').length, 1);
  await s.sync.receive(PAIR, 'ack', s.ack(1)); await s.settle();
  assert.equal(s.row.sending, null);
  assert.equal(s.row.ack.seq, 1);
  assert.equal(s.row.error, null, 'the ACK clears the visible failure');
});
