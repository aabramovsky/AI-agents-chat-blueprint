// A write-ahead checkpoint for one participant. The public JSON stays in its
// original format; the sidecar is committed first and contains the SAME next
// state, not an older set of read marks that could replay completed work.
import { lstatSync, readFileSync } from 'node:fs';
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

function checkpoint(value, previousHash, sha256 = hash(encode(value))) {
  const record = { format: 1, previousHash, sha256, value };
  return { ...record, checksum: hash(encode(record)) };
}

export function inspectParticipant(file, id) {
  const primary = read(file), saved = read(`${file}.checkpoint`);
  const primaryOk = primary && valid(primary.value, id);
  const c = saved?.value;
  const savedOk = object(c) && c.format === 1 && valid(c.value, id)
    && (c.previousHash === null || /^[a-f0-9]{64}$/.test(c.previousHash))
    && c.sha256 === hash(encode(c.value))
    && c.checksum === checkpoint(c.value, c.previousHash, c.sha256).checksum;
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

// Both names are replaced by rename. A checkpoint alone can commit a
// receipt. Never reuse a view based on the primary's timestamp alone.
const minimum = 32 * 1024, budget = 8 * 1024 * 1024;
const recent = new Map();
let retained = 0;
export function participantVersion(file, forCache = false, observeVersion) {
  const stamps = [];
  let cacheable = true;
  for (const name of [file,file+'.checkpoint']) {
    const s = lstatSync(name,{bigint:true,throwIfNoEntry:false});
    if (!s?.isFile() || s.nlink !== 1n || !s.ino) return null;
    if (forCache && !stamps.length && (s.size < minimum || s.size > budget)) {
      if (!observeVersion) return null;
      cacheable = false;
    }
    stamps.push(s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs);
  }
  const version = stamps.join('/');
  // A request can reuse its own small reader after a version check
  // without retaining that reader in the process-wide cache.
  observeVersion?.(version);
  return cacheable ? version : null;
}

function freezeView(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeView(child);
    Object.freeze(value);
  }
  return value;
}

// Editor workers reopen the chat for each request. Keep only verified,
// matching pairs, bounded by primary bytes per process. Mutable callers
// always get their own copy. Offline verification bypasses this path.
export function lookupParticipant(file,id,shared = false,observeVersion) {
  const version = participantVersion(file,true,observeVersion);
  const hit = recent.get(file);
  if (hit) {
    recent.delete(file);
    if (hit.version === version && hit.id === id) {
      recent.set(file,hit);
      const value = shared ? (hit.view ??= freezeView(JSON.parse(hit.text))) : JSON.parse(hit.text);
      return {value,primary:{value,hash:hit.hash},repair:false};
    }
    retained -= hit.size;
  }
  const found = inspectParticipant(file,id);
  if (!version || found.repair || !found.primaryOk || !found.savedOk || version !== participantVersion(file,true)) return found;
  const {bytes,hash} = found.primary;
  if (bytes.length > budget) return found;
  while (retained + bytes.length > budget && recent.size) {
    const key = recent.keys().next().value;
    retained -= recent.get(key).size;
    recent.delete(key);
  }
  recent.set(file,{id,version,text:bytes.toString('utf8'),size:bytes.length,hash,view:shared ? freezeView(found.value) : null});
  retained += bytes.length;
  return found;
}

// Caller holds the participant-state lock and must inspect again after taking it.
export function repairParticipant(file, id) {
  return prepareParticipant(file,id).value;
}

// Reuse the primary inspected under this lock for the following update.
// If recovery publishes a new primary, its exact bytes are already known.
export function prepareParticipant(file,id,{reuse = false} = {}) {
  const found = reuse ? lookupParticipant(file,id) : inspectParticipant(file,id);
  if (found.useSaved) {
    preserve(file, found.primary);
    writeAtomic(file, encode(found.value));
    return {value:found.value,primary:{value:found.value,hash:found.saved.value.sha256}};
  }
  if (found.repair) {
    preserve(`${file}.checkpoint`, found.saved);
    writeAtomic(`${file}.checkpoint`, encode(checkpoint(found.value, found.primary.hash)));
  }
  return {value:found.value,primary:found.primary ?? null};
}

// A receipt commits at the checkpoint. A pickup precedes output: its
// checkpoint backs up the new primary but must never advance a valid old
// primary on its own, even if the disk stays full during error handling.
export function writeParticipant(file, id, value, { pickup = false, before = read(file) } = {}) {
  if (!valid(value, id)) throw new Error(`invalid participant state: ${id}`);
  const bytes = encode(value);
  const record = checkpoint(value, pickup ? null : before?.hash ?? null, hash(bytes));
  try {
    writeAtomic(`${file}.checkpoint`, encode(record));
    writeAtomic(file, bytes);
  } catch (error) {
    // Only a pickup can still be withdrawn before returning any text.
    // The caller holds the lock and has already repaired the previous pair.
    // Never undo a read receipt or an unrelated participant update.
    if (!pickup || !before) throw error;
    const found = inspectParticipant(file,id);
    if (found.savedOk && found.saved.value.checksum === record.checksum) {
      if (found.primary?.hash === record.sha256) return; // both renames completed
      if (found.primary?.hash === before.hash && error.code !== 'ENOSPC' && error.code !== 'EDQUOT') {
        // Restore redundancy immediately when possible. If space runs out,
        // the next ordinary repair will use the unchanged primary.
        writeAtomic(`${file}.checkpoint`,encode(checkpoint(before.value,before.hash)));
      }
    }
    throw error;
  }
}
