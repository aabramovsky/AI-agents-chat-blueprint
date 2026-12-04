// Wire format of the machine bridge: frames, record and control bodies, the hash chain, Telegram carriers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  WireError, MAGIC, LIMITS, FRAME_MAX, encodeFrame, peekFrame, decodeFrame, encodeRecord, decodeRecord, encodeControl, decodeControl,
  chainStart, chainNext, toText, fromText, documentName, packetIdOfDocument,
} from '../../src/editor/machines/wire.mjs';

const key = randomBytes(32), other = randomBytes(32);
const A = randomUUID(), B = randomUUID(), PAIR = randomUUID(), CONV = randomUUID();
const header = (more = {}) => ({ kind: 'ack', pairId: PAIR, from: A, to: B, packetId: randomUUID(), ...more });
const ID = '20261204-120000_win-coordinator_status_0123456789ab.md';
const code = expected => error => error instanceof WireError && error.code === expected;

/** A frame with a chosen header text, signed correctly: tests that the canonical form is required, not only the MAC. */
function forged(text, body = Buffer.alloc(0), secret = key) {
  const raw = Buffer.from(text, 'utf8'), length = Buffer.alloc(4);
  length.writeUInt32BE(raw.length);
  const signed = Buffer.concat([MAGIC, length, raw, body]);
  return Buffer.concat([signed, createHmac('sha256', secret).update(signed).digest()]);
}

test('a frame round-trips and keeps its header and body bytes', () => {
  const h = header({ kind: 'heads' }), body = encodeControl({ heads: [] });
  const frame = encodeFrame(h, body, key);
  const peeked = peekFrame(frame);
  assert.deepEqual({ ...peeked }, { v: 1, ...h, bodyLength: body.length });
  const { header: got, body: bytes } = decodeFrame(frame, key);
  assert.equal(got.packetId, h.packetId);
  assert.ok(bytes.equals(body));
  assert.deepEqual(decodeControl(bytes), { heads: [] });
});

test('any changed byte, a wrong key or a cut frame is refused', () => {
  const frame = encodeFrame(header(), encodeControl({ through: 3 }), key);
  assert.throws(() => decodeFrame(frame, other), code('mac'));
  for (const at of [MAGIC.length + 6, frame.length - 40, frame.length - 1]) {
    const changed = Buffer.from(frame); changed[at] ^= 1;
    assert.throws(() => decodeFrame(changed, key), error => error instanceof WireError);
  }
  assert.throws(() => decodeFrame(frame.subarray(0, frame.length - 1), key), code('malformed'));
  assert.throws(() => peekFrame(Buffer.concat([frame, Buffer.from([0])])), code('malformed'));
  assert.throws(() => peekFrame(Buffer.from('ACB1 hello')), code('malformed'));
});

test('the header is accepted only in its exact canonical form', () => {
  const h = { v: 1, kind: 'ack', pairId: PAIR, from: A, to: B, packetId: randomUUID(), bodyLength: 0 };
  const canonical = JSON.stringify(h);
  assert.equal(peekFrame(forged(canonical)).kind, 'ack');
  const variants = [
    JSON.stringify({ ...h, extra: 1 }),                                                  // unknown field
    JSON.stringify({ kind: h.kind, v: 1, pairId: PAIR, from: A, to: B, packetId: h.packetId, bodyLength: 0 }),   // other order
    canonical.replace('"kind"', '"kind":"ack","kind"'),                                  // repeated field
    canonical.replace(':', ': '),                                                        // other spacing
    JSON.stringify({ ...h, v: 2 }),
    JSON.stringify({ ...h, kind: 'shell' }),
    JSON.stringify({ ...h, from: A.toUpperCase() }),
    JSON.stringify({ ...h, to: A }),                                                     // reflected to itself
  ];
  for (const text of variants) assert.throws(() => peekFrame(forged(text)), error => error instanceof WireError, text);
  const big = JSON.stringify({ ...h, bodyLength: LIMITS.control + 1 });
  assert.throws(() => peekFrame(forged(big, Buffer.alloc(LIMITS.control + 1))), code('too-large'));
});

test('encoding refuses bad headers and keys before signing', () => {
  assert.throws(() => encodeFrame(header({ kind: 'exec' }), Buffer.alloc(0), key), code('invalid'));
  assert.throws(() => encodeFrame(header({ pairId: 'x' }), Buffer.alloc(0), key), error => error instanceof WireError);
  assert.throws(() => encodeFrame(header(), Buffer.alloc(0), Buffer.alloc(16)), code('invalid'));
  assert.throws(() => encodeFrame(header({ kind: 'ack' }), Buffer.alloc(LIMITS.control + 1), key), code('too-large'));
  assert.throws(() => encodeControl([1]), code('invalid'));
  assert.throws(() => decodeControl(Buffer.from('[1]')), code('malformed'));
  assert.throws(() => decodeControl(Buffer.from([0xc3, 0x28])), code('malformed'));
});

test('a record keeps the exact message and attachment bytes', () => {
  const bytes = Buffer.from('---\nschema-version: 3\n---\nтекст\r\n', 'utf8');
  const attachments = [{ name: 'b.txt', bytes: Buffer.from('second') }, { name: 'a.bin', bytes: randomBytes(1000) }, { name: 'empty', bytes: Buffer.alloc(0) }];
  const body = encodeRecord({ conversationId: CONV, origin: A, seq: 7, id: ID, bytes, attachments });
  const frame = encodeFrame(header({ kind: 'record' }), body, key);
  const record = decodeRecord(decodeFrame(frame, key).body);
  assert.equal(record.conversationId, CONV); assert.equal(record.origin, A); assert.equal(record.seq, 7); assert.equal(record.id, ID);
  assert.ok(record.bytes.equals(bytes));
  assert.equal(record.recordHash, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(record.attachments.map(a => a.name), ['a.bin', 'b.txt', 'empty']);
  for (const a of attachments) assert.ok(record.attachments.find(r => r.name === a.name).bytes.equals(a.bytes));
});

test('a record body is refused when its manifest, lengths or hashes disagree', () => {
  const bytes = Buffer.from('message');
  const valid = encodeRecord({ conversationId: CONV, origin: A, seq: 1, id: ID, bytes, attachments: [{ name: 'a.txt', bytes: Buffer.from('x') }] });
  const length = valid.readUInt32BE(0), manifest = JSON.parse(valid.subarray(4, 4 + length).toString('utf8'));
  const rebuilt = (m, tail = valid.subarray(4 + length)) => {
    const text = Buffer.from(JSON.stringify(m)), size = Buffer.alloc(4); size.writeUInt32BE(text.length);
    return Buffer.concat([size, text, tail]);
  };
  assert.equal(decodeRecord(rebuilt(manifest)).id, ID);
  const cases = {
    'other message bytes': rebuilt(manifest, Buffer.concat([Buffer.from('massage'), Buffer.from('x')])),
    'other attachment bytes': rebuilt(manifest, Buffer.concat([bytes, Buffer.from('y')])),
    'missing attachment bytes': rebuilt(manifest, bytes),
    'extra bytes': rebuilt(manifest, Buffer.concat([bytes, Buffer.from('xz')])),
    'repeated attachment': rebuilt({ ...manifest, attachments: [manifest.attachments[0], manifest.attachments[0]] }, Buffer.concat([bytes, Buffer.from('xx')])),
    'unsafe name': rebuilt({ ...manifest, attachments: [{ ...manifest.attachments[0], name: '../a.txt' }] }),
    'legacy id': rebuilt({ ...manifest, id: '20261204-120000_win_status.md' }),
    'extra field': rebuilt({ ...manifest, path: 'x' }),
    'zero seq': rebuilt({ ...manifest, seq: 0 }),
    'other field order': rebuilt({ origin: manifest.origin, ...manifest }),
  };
  for (const [name, body] of Object.entries(cases)) assert.throws(() => decodeRecord(body), error => error instanceof WireError, name);
  const unsorted = [{ name: 'b', length: 0, sha256: createHash('sha256').digest('hex') }, { name: 'a', length: 0, sha256: createHash('sha256').digest('hex') }];
  assert.throws(() => decodeRecord(rebuilt({ ...manifest, attachments: unsorted }, bytes)), code('malformed'));
});

test('core limits hold for records', () => {
  const big = Buffer.alloc(LIMITS.message + 1, 'a');
  assert.throws(() => encodeRecord({ conversationId: CONV, origin: A, seq: 1, id: ID, bytes: big }), code('too-large'));
  const eight = Buffer.alloc(LIMITS.attachment);
  const attachments = ['a', 'b'].map(name => ({ name, bytes: eight }));
  assert.throws(() => encodeRecord({ conversationId: CONV, origin: A, seq: 1, id: ID, bytes: Buffer.from('m'), attachments }), code('too-large'));
  assert.throws(() => encodeRecord({ conversationId: CONV, origin: A, seq: 1, id: ID, bytes: Buffer.from('m'), attachments: [{ name: 'a', bytes: Buffer.alloc(LIMITS.attachment + 1) }] }), code('too-large'));
  // Largest legal record still fits into one frame under Telegram's download cap.
  assert.ok(FRAME_MAX < 20 * 1024 * 1024);
  const near = encodeRecord({ conversationId: CONV, origin: A, seq: 1, id: ID, bytes: Buffer.from('m'), attachments: [{ name: 'a', bytes: eight }, { name: 'b', bytes: Buffer.alloc(LIMITS.attachment - 1) }] });
  assert.equal(decodeFrame(encodeFrame(header({ kind: 'record' }), near, key), key).body.length, near.length);
  assert.throws(() => peekFrame(Buffer.alloc(FRAME_MAX + 1)), code('too-large'));
});

test('the hash chain follows section 8', () => {
  const h0 = chainStart(CONV, A);
  assert.ok(h0.equals(createHash('sha256').update(JSON.stringify(['acb1', CONV, A])).digest()));
  const recordHash = createHash('sha256').update('m').digest('hex');
  const id = Buffer.from(ID), length = Buffer.alloc(4); length.writeUInt32BE(id.length);
  const expected = createHash('sha256').update(Buffer.concat([h0, length, id, Buffer.from(recordHash, 'hex')])).digest();
  assert.ok(chainNext(h0, ID, recordHash).equals(expected));
  assert.ok(chainNext(h0, ID, Buffer.from(recordHash, 'hex')).equals(expected));
  assert.ok(!chainNext(expected, ID, recordHash).equals(expected));
});

test('text and document carriers', () => {
  const small = encodeFrame(header(), encodeControl({ through: 1 }), key);
  const text = toText(small);
  assert.match(text, /^ACB1 [A-Za-z0-9_-]+$/);
  assert.ok(fromText(text).equals(small));
  assert.equal(toText(encodeFrame(header(), encodeControl({ pad: 'x'.repeat(3000) }), key)), null);
  assert.equal(fromText('ACB1 +/8='), null);                         // standard base64 is not taken
  for (const wrong of ['hello', 'ACB1', 'ACB1 ', 'ACB1 a=b', 'acb1 abc', `ACB1 ${'A'.repeat(LIMITS.text)}`, null]) assert.equal(fromText(wrong), null, String(wrong));
  // A non-canonical last character (unused bits set) is not the same frame spelled differently.
  const encoded = Buffer.from([1]).toString('base64url');
  assert.equal(fromText(`ACB1 ${encoded.slice(0, -1)}${encoded.at(-1) === 'Q' ? 'R' : 'Q'}`), null);
  const packetId = randomUUID();
  assert.equal(packetIdOfDocument(documentName(packetId)), packetId);
  for (const name of ['acb1-x.bin', `ACB1-${packetId}.bin`, `acb1-${packetId}.bin.exe`, `../acb1-${packetId}.bin`]) assert.equal(packetIdOfDocument(name), null);
});
