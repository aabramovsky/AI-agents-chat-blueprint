// Immutable request vs. exact Git bytes. No prompt or attachment content goes into a receipt.
import { sha256 } from './store.mjs';
import { buildMessage, canonicalBody } from './format.mjs';

export const signature = bytes => ({ size: Buffer.byteLength(bytes), sha: sha256(bytes) });
export const sameSignature = (bytes, expected) => bytes && bytes.length === expected?.size && sha256(bytes) === expected.sha;
export const bodyBytes = value => Buffer.from(canonicalBody(value));
export const headerBytes = fields => Buffer.from(buildMessage(fields, '').slice(0, -1));
export function intentOf({ id, fields: f, mode, all, machine, bridgeRevision, files, body }) {
  return sha256(JSON.stringify([1, machine, bridgeRevision, id, f.from, all ? 'all' : [...f.to].sort(),
    f.thread, f.type, f.needsReply, f.status, f.urgent, f.inReplyTo, [...f.closes].sort(),
    f.supersedes, f.participant, mode, f.taskFrom, f.taskStage, body.sha,
    files.map(a => [a.name, a.size, a.sha]).sort((a,b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)]));
}
export const fileProofs = attachments => attachments.map(a => ({ name: a.name, ...signature(a.bytes) }));
export function receipt(id, hash, bytes, attachments, taskId) {
  const files = fileProofs(attachments).map(a => JSON.stringify(a)).sort();
  return { ...(taskId ? { v:2, taskId } : { v:1 }), id, hash, message: sha256(bytes), files: sha256(JSON.stringify(files)) };
}
const checksum = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
export function validReceipt(value, id) {
  const size = value?.v === 1 ? 5 : value?.v === 2 && typeof value.taskId === 'string' &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value.taskId) ? 6 : 0;
  return !!size && value.id === id && Object.keys(value).length === size &&
    checksum(value.hash) && checksum(value.message) && checksum(value.files);
}
export function sameReceipt(a, b) {
  return validReceipt(a, b?.id) && validReceipt(b, a.id) && a.hash === b.hash &&
    a.message === b.message && a.files === b.files && a.taskId === b.taskId;
}
