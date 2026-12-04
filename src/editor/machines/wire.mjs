// Wire format of the machine bridge between paired installations (overview: docs/architecture.md, use:
// docs/editor.md). Pure functions, no I/O.
//
// Frame:   magic "ACBR0001" | headerLength u32BE | header UTF-8 | body | HMAC-SHA256 of everything before it
// Header:  exactly JSON.stringify({v:1, kind, pairId, from, to, packetId, bodyLength}) in this order.
//          Unknown, repeated or reordered fields and other spellings of the same values are refused.
// Record body:  manifestLength u32BE | manifest UTF-8 | message bytes | attachment bytes in manifest order
// Control body: one JSON object of at most 64 KiB.
//
//   const frame = encodeFrame({ kind, pairId, from, to, packetId }, body, key)
//   peekFrame(frame)        → header; checks the shape only, so the caller can choose the key
//   decodeFrame(frame, key) → { header, body }; the MAC is checked before the body is looked at
//   encodeRecord({ conversationId, origin, seq, id, bytes, attachments: [{ name, bytes }] }) → body
//   decodeRecord(body)      → { conversationId, origin, seq, id, recordHash, bytes, attachments: [{ name, length, sha256, bytes }] }
//   encodeControl(object) / decodeControl(body)
//   chainStart(conversationId, origin), chainNext(previous, id, recordHash)   hash chain of section 8
//   toText(frame) → 'ACB1 …' or null when too long; fromText(text) → frame bytes or null
//   documentName(packetId), packetIdOfDocument(name)
//
// The message itself is not parsed here: whether the manifest matches the attachments the message declares,
// and who wrote it, is checked by the record bridge before import. Errors are WireError with `code`:
// malformed, too-large, mac, invalid. No error carries key material.
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { isValidNewId, ATTACHMENT_NAME_RE } from '../../core/ids.mjs';
import { MAX_MESSAGE_BYTES } from '../../core/format.mjs';
import { MAX_ATTACHMENT_BYTES, MAX_PAYLOAD_BYTES } from '../../core/store.mjs';

export class WireError extends Error {
  constructor(code, message) { super(message); this.name = 'WireError'; this.code = code; }
}

export const MAGIC = Buffer.from('ACBR0001', 'ascii');
export const KINDS = Object.freeze(['hello', 'ready', 'register', 'record', 'ack', 'heads', 'request', 'operation', 'result']);
export const TEXT_PREFIX = 'ACB1 ';
export const DOCUMENT_CAPTION = 'ACB1';
const MAC_BYTES = 32, KEY_BYTES = 32, PREFIX_BYTES = MAGIC.length + 4;
const MANIFEST_MAX = 64 * 1024;
export const LIMITS = Object.freeze({
  header: 4096,
  control: 64 * 1024,
  manifest: MANIFEST_MAX,
  message: MAX_MESSAGE_BYTES,
  attachment: MAX_ATTACHMENT_BYTES,
  payload: MAX_PAYLOAD_BYTES,
  recordBody: 4 + MANIFEST_MAX + MAX_PAYLOAD_BYTES,
  text: 3500,
});
export const FRAME_MAX = PREFIX_BYTES + LIMITS.header + LIMITS.recordBody + MAC_BYTES;   // below Telegram's 20 MiB download cap

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const DOCUMENT_RE = /^acb1-([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.bin$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export const newPacketId = () => randomUUID();
export const sha256 = bytes => createHash('sha256').update(bytes).digest();
const bodyLimit = kind => kind === 'record' ? LIMITS.recordBody : LIMITS.control;

function bytesOf(value, what) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  throw new WireError('invalid', `${what}: ожидаются байты`);
}
function keyOf(key) {
  const bytes = bytesOf(key, 'ключ');
  if (bytes.length !== KEY_BYTES) throw new WireError('invalid', 'ключ пары должен быть 32 байта');
  return bytes;
}
function uuid(value, what) {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw new WireError('malformed', `${what}: не UUID`);
  return value;
}
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));

function u32(value) { const out = Buffer.alloc(4); out.writeUInt32BE(value); return out; }

// ---- frame ------------------------------------------------------------------------------------------

const headerText = h => JSON.stringify({ v: 1, kind: h.kind, pairId: h.pairId, from: h.from, to: h.to, packetId: h.packetId, bodyLength: h.bodyLength });

function checkHeader(h, code = 'malformed') {
  if (!KINDS.includes(h.kind)) throw new WireError(code, 'неизвестный вид кадра');
  uuid(h.pairId, 'pairId'); uuid(h.from, 'from'); uuid(h.to, 'to'); uuid(h.packetId, 'packetId');
  if (h.from === h.to) throw new WireError(code, 'отправитель и получатель кадра совпадают');
  if (!Number.isSafeInteger(h.bodyLength) || h.bodyLength < 0) throw new WireError(code, 'неверная длина тела');
  if (h.bodyLength > bodyLimit(h.kind)) throw new WireError('too-large', 'тело кадра больше предела');
}

export function encodeFrame({ kind, pairId, from, to, packetId }, body, key) {
  const secret = keyOf(key);
  const payload = bytesOf(body, 'тело кадра');
  const header = { kind, pairId, from, to, packetId, bodyLength: payload.length };
  checkHeader(header, 'invalid');
  const text = Buffer.from(headerText(header), 'utf8');
  if (text.length > LIMITS.header) throw new WireError('too-large', 'заголовок кадра больше предела');
  const signed = Buffer.concat([MAGIC, u32(text.length), text, payload]);
  return Buffer.concat([signed, createHmac('sha256', secret).update(signed).digest()]);
}

/** The header of a frame, without checking the MAC: only to choose the key and to filter at the door. */
export function peekFrame(frame) {
  const bytes = bytesOf(frame, 'кадр');
  if (bytes.length > FRAME_MAX) throw new WireError('too-large', 'кадр больше предела');
  if (bytes.length < PREFIX_BYTES + MAC_BYTES || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new WireError('malformed', 'это не кадр моста');
  const length = bytes.readUInt32BE(MAGIC.length);
  if (length < 2 || length > LIMITS.header) throw new WireError('malformed', 'неверная длина заголовка');
  if (PREFIX_BYTES + length + MAC_BYTES > bytes.length) throw new WireError('malformed', 'кадр обрезан');
  const raw = bytes.subarray(PREFIX_BYTES, PREFIX_BYTES + length);
  let header;
  try { header = JSON.parse(utf8.decode(raw)); } catch { throw new WireError('malformed', 'заголовок кадра не JSON'); }
  if (!isPlainObject(header) || header.v !== 1) throw new WireError('malformed', 'неподдерживаемая версия кадра');
  checkHeader(header);
  if (!Buffer.from(headerText(header), 'utf8').equals(raw)) throw new WireError('malformed', 'заголовок кадра записан не канонически');
  if (bytes.length !== PREFIX_BYTES + length + header.bodyLength + MAC_BYTES) throw new WireError('malformed', 'длина тела не совпадает с кадром');
  return Object.freeze({ v: 1, kind: header.kind, pairId: header.pairId, from: header.from, to: header.to, packetId: header.packetId, bodyLength: header.bodyLength });
}

export function decodeFrame(frame, key) {
  const secret = keyOf(key);
  const header = peekFrame(frame);
  const bytes = bytesOf(frame, 'кадр');
  const end = bytes.length - MAC_BYTES;
  const expected = createHmac('sha256', secret).update(bytes.subarray(0, end)).digest();
  if (!timingSafeEqual(expected, bytes.subarray(end))) throw new WireError('mac', 'подпись кадра не сходится');
  const start = end - header.bodyLength;
  return { header, body: bytes.subarray(start, end) };
}

// ---- control body -----------------------------------------------------------------------------------

export function encodeControl(value) {
  if (!isPlainObject(value)) throw new WireError('invalid', 'управляющее тело — объект JSON');
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  if (bytes.length > LIMITS.control) throw new WireError('too-large', 'управляющее тело больше 64 KiB');
  return bytes;
}

export function decodeControl(body) {
  const bytes = bytesOf(body, 'тело');
  if (bytes.length > LIMITS.control) throw new WireError('too-large', 'управляющее тело больше 64 KiB');
  let value;
  try { value = JSON.parse(utf8.decode(bytes)); } catch { throw new WireError('malformed', 'управляющее тело не JSON'); }
  if (!isPlainObject(value)) throw new WireError('malformed', 'управляющее тело — не объект');
  return value;
}

// ---- record body ------------------------------------------------------------------------------------

const manifestText = m => JSON.stringify({
  conversationId: m.conversationId, origin: m.origin, seq: m.seq, id: m.id, messageLength: m.messageLength, recordHash: m.recordHash,
  attachments: m.attachments.map(a => ({ name: a.name, length: a.length, sha256: a.sha256 })),
});

function checkManifest(m, code) {
  uuid(m.conversationId, 'conversationId'); uuid(m.origin, 'origin');
  if (!Number.isSafeInteger(m.seq) || m.seq < 1) throw new WireError(code, 'seq — целое больше нуля');
  if (typeof m.id !== 'string' || !isValidNewId(m.id)) throw new WireError(code, 'идентификатор записи не v3');
  if (!Number.isSafeInteger(m.messageLength) || m.messageLength < 1) throw new WireError(code, 'неверная длина сообщения');
  if (m.messageLength > LIMITS.message) throw new WireError('too-large', 'сообщение больше предела ядра');
  if (typeof m.recordHash !== 'string' || !HEX64_RE.test(m.recordHash)) throw new WireError(code, 'неверный recordHash');
  if (!Array.isArray(m.attachments)) throw new WireError(code, 'attachments — список');
  let total = m.messageLength, previous = null;
  for (const a of m.attachments) {
    if (!isPlainObject(a) || typeof a.name !== 'string' || !ATTACHMENT_NAME_RE.test(a.name)) throw new WireError(code, 'недопустимое имя вложения');
    // Strictly ascending: sorted, and no name twice.
    if (previous !== null && !(previous < a.name)) throw new WireError(code, 'вложения не отсортированы или повторяются');
    previous = a.name;
    if (!Number.isSafeInteger(a.length) || a.length < 0) throw new WireError(code, 'неверная длина вложения');
    if (a.length > LIMITS.attachment) throw new WireError('too-large', 'вложение больше предела ядра');
    if (typeof a.sha256 !== 'string' || !HEX64_RE.test(a.sha256)) throw new WireError(code, 'неверный sha256 вложения');
    total += a.length;
  }
  if (total > LIMITS.payload) throw new WireError('too-large', 'запись больше 16 MiB');
}

export function encodeRecord({ conversationId, origin, seq, id, bytes, attachments = [] }) {
  const message = bytesOf(bytes, 'сообщение');
  if (!Array.isArray(attachments)) throw new WireError('invalid', 'attachments — список');
  const files = attachments.map(a => ({ name: a?.name, bytes: bytesOf(a?.bytes, `вложение ${a?.name}`) }))
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const manifest = {
    conversationId, origin, seq, id, messageLength: message.length, recordHash: sha256(message).toString('hex'),
    attachments: files.map(f => ({ name: f.name, length: f.bytes.length, sha256: sha256(f.bytes).toString('hex') })),
  };
  checkManifest(manifest, 'invalid');
  const text = Buffer.from(manifestText(manifest), 'utf8');
  if (text.length > LIMITS.manifest) throw new WireError('too-large', 'manifest больше 64 KiB');
  return Buffer.concat([u32(text.length), text, message, ...files.map(f => f.bytes)]);
}

export function decodeRecord(body) {
  const bytes = bytesOf(body, 'тело записи');
  if (bytes.length > LIMITS.recordBody) throw new WireError('too-large', 'тело записи больше предела');
  if (bytes.length < 4) throw new WireError('malformed', 'тело записи обрезано');
  const length = bytes.readUInt32BE(0);
  if (length < 2 || length > LIMITS.manifest || 4 + length > bytes.length) throw new WireError('malformed', 'неверная длина manifest');
  const raw = bytes.subarray(4, 4 + length);
  let manifest;
  try { manifest = JSON.parse(utf8.decode(raw)); } catch { throw new WireError('malformed', 'manifest не JSON'); }
  if (!isPlainObject(manifest)) throw new WireError('malformed', 'manifest — не объект');
  checkManifest(manifest, 'malformed');
  if (!Buffer.from(manifestText(manifest), 'utf8').equals(raw)) throw new WireError('malformed', 'manifest записан не канонически');
  const declared = manifest.messageLength + manifest.attachments.reduce((sum, a) => sum + a.length, 0);
  if (bytes.length !== 4 + length + declared) throw new WireError('malformed', 'длина тела не совпадает с manifest');
  let at = 4 + length;
  const message = bytes.subarray(at, at += manifest.messageLength);
  if (sha256(message).toString('hex') !== manifest.recordHash) throw new WireError('malformed', 'байты сообщения не совпадают с recordHash');
  const attachments = manifest.attachments.map(a => {
    const part = bytes.subarray(at, at += a.length);
    if (sha256(part).toString('hex') !== a.sha256) throw new WireError('malformed', `байты вложения ${a.name} не совпадают с sha256`);
    return { name: a.name, length: a.length, sha256: a.sha256, bytes: part };
  });
  return { conversationId: manifest.conversationId, origin: manifest.origin, seq: manifest.seq, id: manifest.id, recordHash: manifest.recordHash, bytes: message, attachments };
}

// ---- hash chain (section 8) -------------------------------------------------------------------------

/** H0 = SHA-256 of the UTF-8 JSON array ["acb1", conversationId, origin]. */
export function chainStart(conversationId, origin) {
  uuid(conversationId, 'conversationId'); uuid(origin, 'origin');
  return sha256(Buffer.from(JSON.stringify(['acb1', conversationId, origin]), 'utf8'));
}

/** Hn = SHA-256(raw H(n−1) | u32BE length of id | id UTF-8 | raw recordHash). */
export function chainNext(previous, id, recordHash) {
  const prior = bytesOf(previous, 'предыдущий hash');
  if (prior.length !== 32) throw new WireError('invalid', 'hash цепочки — 32 байта');
  if (typeof id !== 'string' || !isValidNewId(id)) throw new WireError('invalid', 'идентификатор записи не v3');
  const hash = typeof recordHash === 'string' && HEX64_RE.test(recordHash) ? Buffer.from(recordHash, 'hex') : bytesOf(recordHash, 'recordHash');
  if (hash.length !== 32) throw new WireError('invalid', 'recordHash — 32 байта');
  const name = Buffer.from(id, 'utf8');
  return sha256(Buffer.concat([prior, u32(name.length), name, hash]));
}

// ---- Telegram carriers ------------------------------------------------------------------------------

/** The text form of a small frame, or null when it does not fit into one message. */
export function toText(frame) {
  const text = TEXT_PREFIX + bytesOf(frame, 'кадр').toString('base64url');
  return text.length <= LIMITS.text ? text : null;
}

/** Frame bytes of a text message, or null when the text is not a bridge frame. Only the canonical base64url is taken. */
export function fromText(text) {
  if (typeof text !== 'string' || text.length > LIMITS.text || !text.startsWith(TEXT_PREFIX)) return null;
  const encoded = text.slice(TEXT_PREFIX.length);
  if (!BASE64URL_RE.test(encoded)) return null;
  const bytes = Buffer.from(encoded, 'base64url');
  return bytes.toString('base64url') === encoded ? bytes : null;
}

export const documentName = packetId => `acb1-${uuid(packetId, 'packetId')}.bin`;
export const packetIdOfDocument = name => typeof name === 'string' ? DOCUMENT_RE.exec(name)?.[1] ?? null : null;
