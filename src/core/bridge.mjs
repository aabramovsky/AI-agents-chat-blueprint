// Records cross the bridge unchanged. Telegram positions are never storage receipts.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readBinding, registerIdentities, activateBinding } from './identity.mjs';
import { snapshot } from './chat.mjs';
import { parseMessage, MAX_MESSAGE_BYTES } from './format.mjs';
import { parseId, isValidNewId } from './ids.mjs';
import { sha256, MAX_PAYLOAD_BYTES } from './store.mjs';
import { importRecord } from '../transport/api.mjs';

export { activateBinding, registerIdentities };
const fail = (message, kind = 'bridge-conflict') => { throw Object.assign(new Error(message), { kind }); };
export const initialHash = (conversationId, origin) => sha256(JSON.stringify(['acb1', conversationId, origin]));
export function nextHash(previous, id, recordHash) {
  const bytes = Buffer.from(id), length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
  return createHash('sha256').update(Buffer.from(previous, 'hex')).update(length).update(bytes).update(Buffer.from(recordHash, 'hex')).digest('hex');
}
const indexes = new Map();
function binding(ctx) {
  const b = readBinding(ctx.state);
  if (!b || b.state !== 'active') fail('Чат ещё не соединён', 'not-linked');
  return b;
}
function ownIndex(ctx, b) {
  const head = ctx.store.head(), previous = indexes.get(ctx.root);
  if (previous?.head === head && previous.revision === b.revision) return previous;
  if (!ctx.store.isAncestor(b.boundaryCommit, head)) fail('История чата откатилась');
  const sameBinding = previous?.revision === b.revision;
  const old = sameBinding ? previous.old : new Set(ctx.store.listMessages(b.boundaryCommit).map(m => m.id));
  const parsed = sameBinding ? previous.parsed : new Map();
  let chainHash = initialHash(b.conversationId, b.installationId);
  const rows = [];
  for (const m of ctx.store.load(head, parsed)) {
    if (old.has(m.id) || b.registry[m.fields.from]?.installationId !== b.installationId) continue;
    chainHash = nextHash(chainHash, m.id, m.sha256);
    rows.push({ seq: rows.length + 1, id: m.id, recordHash: m.sha256, chainHash });
  }
  const result = { head, revision: b.revision, rows, chainHash, old, parsed };
  if (indexes.size > 100) indexes.clear();
  indexes.set(ctx.root, result); return result;
}
export function bridgeHead(ctx) {
  const b = binding(ctx), index = ownIndex(ctx, b);
  return { conversationId: b.conversationId, origin: b.installationId, seq: index.rows.length, chainHash: index.chainHash,
    registrations: Object.values(b.registry).filter(row => row.installationId === b.installationId) };
}
export function exportBridgeRecords(ctx, { after = 0, limit = 20 } = {}) {
  const b = binding(ctx), index = ownIndex(ctx, b);
  if (!Number.isSafeInteger(after) || after < 0 || after > index.rows.length) fail('Неверная позиция экспорта');
  return index.rows.slice(after, after + Math.min(20, Math.max(1, limit))).map(row => {
    const bytes = ctx.store.readMessageBytes(row.id, index.head), p = parseMessage(bytes);
    return { ...row, conversationId: b.conversationId, origin: b.installationId, bytes,
      attachments: p.fields.attachments.map(a => ({ name: a.name, bytes: ctx.store.readAttachment(row.id, a.name, index.head) })) };
  });
}
function positionFile(ctx) { return path.join(ctx.state.stateDir, 'bridge', 'received.json'); }
function checkPosition(ctx, position) {
  if (position.seq && (!position.id || sha256(ctx.store.readMessageBytes(position.id) ?? '') !== position.recordHash))
    fail('Хранилище откатилось за подтверждённую позицию приёма');
  return position;
}
export function receivedPosition(ctx, origin) {
  const b = binding(ctx);
  return checkPosition(ctx, ctx.state.readJson(positionFile(ctx), {})[origin] ?? { seq: 0, chainHash: initialHash(b.conversationId, origin) });
}
export function importBridgeRecord(ctx, record, installationId) {
  const b = binding(ctx), peer = b.peers.find(p => p.installationId === installationId);
  if (!peer || record.origin !== installationId || record.conversationId !== b.conversationId) fail('Чужой источник или разговор');
  if (!Number.isSafeInteger(record.seq) || record.seq < 1 || !isValidNewId(record.id)) fail('Неверная запись');
  const bytes = Buffer.from(record.bytes), p = parseMessage(bytes), f = p.fields;
  if (!p.valid || p.version !== 3 || parseId(record.id)?.from !== f.from || !f.from.startsWith(`${peer.address}-`)
      || f.toAll || (f.participant && f.participant !== f.from)) fail('Неверный автор/формат записи');
  if (!b.registry[f.from] || f.to.some(id => !b.registry[id])) fail('Сначала зарегистрируйте участников', 'registration-required');
  if (b.registry[f.from].installationId !== installationId) fail('Автор принадлежит другой установке');
  if (sha256(bytes) !== record.recordHash) fail('Хэш записи не совпадает');
  const given = record.attachments ?? [];
  if (bytes.length > MAX_MESSAGE_BYTES || bytes.length + given.reduce((n, a) => n + a.bytes.length, 0) > MAX_PAYLOAD_BYTES) fail('Слишком большой пакет');
  if (given.length !== f.attachments.length || new Set(given.map(a => a.name)).size !== given.length
      || given.some(a => !f.attachments.some(d => d.name === a.name && d.sha256 === sha256(a.bytes)))) fail('Набор вложений не совпадает');
  const previous = f.supersedes && snapshot(ctx).index.byId.get(f.supersedes);
  if (previous && previous.fields.from !== f.from) fail('Нельзя заменять запись другого автора');
  return ctx.state.withLock(() => {
    const positions = ctx.state.readJson(positionFile(ctx), {});
    const current = positions[installationId] ?? { seq: 0, chainHash: initialHash(b.conversationId, installationId) };
    checkPosition(ctx, current);
    if (record.seq <= current.seq) {
      const existing = ctx.store.readMessageBytes(record.id);
      if (!existing || sha256(existing) !== record.recordHash) fail('Конфликт повторной записи');
      return { ...current, duplicate: true };
    }
    if (record.seq !== current.seq + 1) return { ...current, missing: current.seq + 1 };
    const chainHash = nextHash(current.chainHash, record.id, record.recordHash);
    // The wire carries exact records, with a cumulative checkpoint in ACK/heads.
    // A caller that also supplies an export checkpoint gets an immediate check.
    if (record.chainHash !== undefined && record.chainHash !== chainHash) fail('Цепочка отправителя не совпадает');
    const outcome = importRecord(ctx, { ...record, bytes, attachments: given }, 'bridge', { bridgeRevision: b.revision });
    if (outcome?.rejected) fail(outcome.rejected);
    const saved = { seq: record.seq, id: record.id, recordHash: record.recordHash, chainHash };
    positions[installationId] = saved;
    ctx.state.writeJson(positionFile(ctx), positions);
    return { ...saved, duplicate: outcome === 'duplicate' };
  }, 'bridge-import.d');
}
export function validateBridgeAck(ctx, { throughSeq, chainHash }) {
  const b = binding(ctx), index = ownIndex(ctx, b);
  const hash = throughSeq === 0 ? initialHash(b.conversationId, b.installationId) : index.rows[throughSeq - 1]?.chainHash;
  if (!Number.isSafeInteger(throughSeq) || throughSeq < 0 || !hash || hash !== chainHash) fail('Неверное подтверждение истории');
  return true;
}
