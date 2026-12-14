// A write-ahead checkpoint for one participant. The public JSON stays in its
// original format; the sidecar is committed first and contains the SAME next
// state, not an older set of read marks that could replay completed work.
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { writeAtomic } from './atomic-file.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => `${JSON.stringify(value, null, 2)}\n`;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const valid = (value, id) => object(value) && value.v === 1 && value.participant === id
  && (value.baseline === undefined || /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value.baseline))
  && (value.read === undefined || object(value.read))
  && (value.chains === undefined || object(value.chains))
  && (value.session == null || object(value.session));

function read(file) {
  try {
    const bytes = readFileSync(file);
    let value;
    try { value = JSON.parse(bytes.toString('utf8')); } catch { /* corruption is recoverable from the other copy */ }
    return { bytes, value, hash: hash(bytes) };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    // Permission/IO failures are not proof of corrupt content; do not replace it.
    throw error;
  }
}

function checkpoint(value, previousHash) {
  const record = { format: 1, previousHash, sha256: hash(encode(value)), value };
  return { ...record, checksum: hash(encode(record)) };
}

export function inspectParticipant(file, id) {
  const primary = read(file), saved = read(`${file}.checkpoint`);
  const primaryOk = primary && valid(primary.value, id);
  const c = saved?.value;
  const savedOk = object(c) && c.format === 1 && valid(c.value, id)
    && (c.previousHash === null || /^[a-f0-9]{64}$/.test(c.previousHash))
    && c.sha256 === hash(encode(c.value))
    && c.checksum === checkpoint(c.value, c.previousHash).checksum;
  if (!primary && !saved) return { value: null, repair: false };
  if (!primaryOk && !savedOk) throw new Error(`no valid participant state or checkpoint: ${file}`);
  // Recognise a crash after checkpoint publication but before primary rename.
  // A valid primary with a different hash can come from an older CLI or a manual
  // edit; keep it rather than silently rolling that update back to the sidecar.
  const useSaved = savedOk && (!primaryOk || (primary.hash === c.previousHash && primary.hash !== c.sha256));
  const value = useSaved ? c.value : primary.value;
  const repair = useSaved || (!!saved && (!savedOk || primary.hash !== c.sha256));
  return { value, repair, primary, saved, primaryOk, savedOk, useSaved };
}

function preserve(file, copy) {
  if (!copy) return;
  writeAtomic(`${file}.recovery-${Date.now()}-${randomBytes(6).toString('hex')}`, copy.bytes);
}

// Caller holds the participant-state lock and must inspect again after taking it.
export function repairParticipant(file, id) {
  const found = inspectParticipant(file, id);
  if (!found.repair) return found.value;
  if (found.useSaved) {
    preserve(file, found.primary);
    writeAtomic(file, encode(found.value));
  } else {
    preserve(`${file}.checkpoint`, found.saved);
    writeAtomic(`${file}.checkpoint`, encode(checkpoint(found.value, found.primary.hash)));
  }
  return found.value;
}

// Both files are flushed. If the second write fails, the checkpoint remains the
// committed state and the next reader finishes publishing it under the same lock.
export function writeParticipant(file, id, value) {
  if (!valid(value, id)) throw new Error(`invalid participant state: ${id}`);
  const before = read(file);
  writeAtomic(`${file}.checkpoint`, encode(checkpoint(value, before?.hash ?? null)));
  writeAtomic(file, encode(value));
}
