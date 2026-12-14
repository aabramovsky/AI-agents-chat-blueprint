// Local state of one installation (specification, section 7). Lives in <chat-root>/.local and is
// never transported. Every change is atomic (write to a temporary file, then rename) and serialized
// by a short lock that is never held across network operations or waiting.
import { mkdtempSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeAtomic } from './atomic-file.mjs';
import { acquireOwnedLock } from './owned-lock.mjs';
import { inspectParticipant, repairParticipant, writeParticipant } from './participant-checkpoint.mjs';

const LOCK_WAIT_MS = 15000;

export class StateError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

export class State {
  constructor(localDir) {
    this.localDir = path.resolve(localDir);
    this.stateDir = path.join(this.localDir, 'state');
    this.signalFile = path.join(this.stateDir, 'store.signal');
  }

  ensure() {
    for (const dir of ['state/participants', 'state/batches', 'state/outgoing', 'cache', 'logs']) {
      mkdirSync(path.join(this.localDir, dir), { recursive: true });
    }
  }

  readJson(file, fallback = null) {
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch (error) {
      if (error.code === 'ENOENT') return fallback;
      throw new StateError(`unreadable state file ${file}: ${error.message}`, 'corrupt');
    }
  }

  writeJson(file, value, { durable = true } = {}) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { durable });
  }

  acquireLock(name = 'lock.d', { waitMs = LOCK_WAIT_MS } = {}) {
    if (!['lock.d', 'bridge-import.d'].includes(name)) throw new StateError('invalid lock name', 'invalid');
    mkdirSync(this.stateDir, { recursive: true });
    return acquireOwnedLock(path.join(this.stateDir, name), { waitMs,
      busy: () => new StateError('local state is busy or its lock owner requires offline inspection', 'busy') });
  }

  /** The ordinary state lock is for short file work; imports use a separate queue. */
  withLock(fn, name = 'lock.d') {
    const held = this.acquireLock(name);
    try { return fn(); } finally { held.release(); }
  }

  // Configuration of this machine.
  configPath() { return path.join(this.localDir, 'config.json'); }
  config() { return this.readJson(this.configPath(), {}) ?? {}; }
  updateConfig(fn) { return this.withLock(() => { const c = this.config(); const next = fn(c) ?? c; this.writeJson(this.configPath(), next); return next; }); }

  // Participant: baseline, read marks, session binding, notification counters.
  participantPath(id) {
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) throw new StateError('a local participant id is required', 'invalid');
    return path.join(this.stateDir, 'participants', `${id}.json`);
  }
  participant(id) {
    const file = this.participantPath(id);
    try {
      const found = inspectParticipant(file, id);
      return found.repair ? this.withLock(() => repairParticipant(file, id)) : found.value;
    } catch (error) {
      if (error instanceof StateError && error.kind === 'busy') throw error;
      throw new StateError(`unreadable state file ${file}: ${error.message}`, 'corrupt');
    }
  }
  updateParticipant(id, fn) {
    return this.withLock(() => {
      const file = this.participantPath(id);
      let current;
      try { current = repairParticipant(file, id); }
      catch (error) { throw new StateError(`unreadable state file ${file}: ${error.message}`, 'corrupt'); }
      const next = fn(current);
      if (next) writeParticipant(file, id, next);
      return next;
    });
  }
  participants() {
    try {
      return [...new Set(readdirSync(path.join(this.stateDir, 'participants'))
        .map(f => /^([a-z0-9][a-z0-9-]{0,31})\.json(?:\.checkpoint)?$/.exec(f)?.[1]).filter(Boolean))];
    } catch { return []; }
  }

  // Batches.
  batchPath(participant, token) { return path.join(this.stateDir, 'batches', participant, `${token}.json`); }
  batch(participant, token) { return /^[a-z0-9]+$/.test(token ?? '') ? this.readJson(this.batchPath(participant, token), null) : null; }
  saveBatch(batch) { this.withLock(() => this.writeJson(this.batchPath(batch.participant, batch.token), batch)); }
  batches(participant) {
    const dir = path.join(this.stateDir, 'batches', participant);
    let files = [];
    try { files = readdirSync(dir).filter(f => f.endsWith('.json')); } catch { return []; }
    return files.map(f => this.readJson(path.join(dir, f), null)).filter(Boolean)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  }

  // Transport bookkeeping.
  transportPath() { return path.join(this.stateDir, 'transport.json'); }
  transport() { return this.readJson(this.transportPath(), {}) ?? {}; }
  updateTransport(fn) { return this.withLock(() => { const t = this.transport(); const next = fn(t) ?? t; this.writeJson(this.transportPath(), next); return next; }); }

  // Outgoing drafts: the exact bytes of a message, kept until it is in the store.
  outgoingDir(id) { return path.join(this.stateDir, 'outgoing', id.replace(/\.md$/, '')); }
  withOutgoing(id, fn) {
    const held = acquireOwnedLock(path.join(this.stateDir, createHash('sha256').update(id).digest('hex').slice(0,24) + '.lock'), { waitMs: LOCK_WAIT_MS,
      busy: () => new StateError('outgoing message is busy', 'busy') });
    try { return fn(); } finally {
      const result = held.release();
      if (!result.released) throw result.error;
    }
  }
  sentPath(id) { return path.join(this.stateDir, 'sent', id + '.json'); }
  saveOutgoing(id, bytes, attachments, bridgeRevision = null, intent) {
    const dir = mkdtempSync(path.join(this.stateDir, '.draft-'));
    try {
      mkdirSync(path.join(dir, 'attachments'));
      for (const a of attachments) writeFileSync(path.join(dir, 'attachments', a.name), a.bytes, { flag: 'wx' });
      this.writeJson(path.join(dir, 'identity.json'), { bridgeRevision, intent });
      writeFileSync(path.join(dir, 'message.md'), bytes);
      if (existsSync(this.outgoingDir(id))) throw new StateError('draft already exists', 'busy');
      renameSync(dir, this.outgoingDir(id));
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }
  outgoing(id) {
    const dir = this.outgoingDir(id);
    if (!existsSync(path.join(dir, 'message.md'))) return null;
    let names = [];
    try { names = readdirSync(path.join(dir, 'attachments')); } catch { /* none */ }
    // Pre-bridge drafts had no file. Later legacy drafts had only bridgeRevision.
    // Preserve an explicit null intent for the same integrity check as any other value.
    const meta = this.readJson(path.join(dir, 'identity.json'), { bridgeRevision: null });
    if (!meta || (meta.bridgeRevision !== null && typeof meta.bridgeRevision !== 'string'))
      throw new StateError('invalid draft identity: ' + id, 'corrupt');
    return { id, bytes: readFileSync(path.join(dir, 'message.md')), bridgeRevision: meta.bridgeRevision, intent: meta.intent,
      attachments: names.map(name => ({ name, bytes: readFileSync(path.join(dir, 'attachments', name)) })) };
  }
  dropOutgoing(id) { rmSync(this.outgoingDir(id), { recursive: true, force: true }); }
  outgoingIds() {
    try {
      return readdirSync(path.join(this.stateDir, 'outgoing'))
        .filter(name => existsSync(path.join(this.stateDir, 'outgoing', name, 'message.md'))).map(name => `${name}.md`);
    } catch { return []; }
  }

  // Cache of parsed headers keyed by blob id. Derived data: deleting it changes nothing.
  cachePath() { return path.join(this.localDir, 'cache', 'headers-v2.json'); }
  loadCache() {
    try { return new Map(Object.entries(JSON.parse(readFileSync(this.cachePath(), 'utf8')))); } catch { return new Map(); }
  }
  saveCache(map) {
    try { this.writeJson(this.cachePath(), Object.fromEntries(map), { durable: false }); } catch { /* a cache may fail silently */ }
  }
}
