// Local state of one installation (specification, section 7). Lives in <chat-root>/.local and is
// never transported. Every change is atomic (write to a temporary file, then rename) and serialized
// by a short lock that is never held across network operations or waiting.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, readdirSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const LOCK_WAIT_MS = 15000;
const LOCK_ABANDONED_MS = 10 * 60 * 1000;
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export class StateError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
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

  writeJson(file, value) {
    mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(temporary, file);
  }

  /** The ordinary state lock is for short file work; imports use a separate queue. */
  withLock(fn, name = 'lock.d') {
    if (!['lock.d', 'bridge-import.d'].includes(name)) throw new StateError('invalid lock name', 'invalid');
    const lock = path.join(this.stateDir, name);
    const owner = path.join(lock, 'owner.json');
    mkdirSync(this.stateDir, { recursive: true });
    const started = Date.now();
    for (;;) {
      try {
        mkdirSync(lock);
        writeFileSync(owner, JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() }));
        break;
      } catch (error) {
        if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
      }
      // Remove a lock only when its owner is provably gone; never a live one.
      let info = null;
      try { info = JSON.parse(readFileSync(owner, 'utf8')); } catch { /* being created or removed right now */ }
      let abandoned = false;
      if (info) abandoned = (info.host === os.hostname() && !processAlive(info.pid)) || Date.now() - info.at > LOCK_ABANDONED_MS;
      else { try { abandoned = Date.now() - statSync(lock).mtimeMs > LOCK_ABANDONED_MS; } catch { /* gone */ } }
      if (abandoned) { rmSync(lock, { recursive: true, force: true }); continue; }
      if (Date.now() - started > LOCK_WAIT_MS) throw new StateError('local state is busy', 'busy');
      sleep(15 + Math.floor(Math.random() * 30));
    }
    try { return fn(); } finally { rmSync(lock, { recursive: true, force: true }); }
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
  participant(id) { return this.readJson(this.participantPath(id), null); }
  updateParticipant(id, fn) {
    return this.withLock(() => {
      const current = this.participant(id);
      const next = fn(current);
      if (next) this.writeJson(this.participantPath(id), next);
      return next;
    });
  }
  participants() {
    try { return readdirSync(path.join(this.stateDir, 'participants')).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)); } catch { return []; }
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
  saveOutgoing(id, bytes, attachments, bridgeRevision = null) {
    const dir = this.outgoingDir(id);
    mkdirSync(path.join(dir, 'attachments'), { recursive: true });
    for (const a of attachments) writeFileSync(path.join(dir, 'attachments', a.name), a.bytes);
    this.writeJson(path.join(dir, 'identity.json'), { bridgeRevision });
    const temporary = path.join(dir, 'message.tmp');
    writeFileSync(temporary, bytes);
    renameSync(temporary, path.join(dir, 'message.md'));   // the draft exists once this rename is done
  }
  outgoing(id) {
    const dir = this.outgoingDir(id);
    if (!existsSync(path.join(dir, 'message.md'))) return null;
    let names = [];
    try { names = readdirSync(path.join(dir, 'attachments')); } catch { /* none */ }
    return { id, bytes: readFileSync(path.join(dir, 'message.md')), bridgeRevision: this.readJson(path.join(dir, 'identity.json'))?.bridgeRevision ?? null,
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
  cachePath() { return path.join(this.localDir, 'cache', 'headers.json'); }
  loadCache() {
    try { return new Map(Object.entries(JSON.parse(readFileSync(this.cachePath(), 'utf8')))); } catch { return new Map(); }
  }
  saveCache(map) {
    try { this.writeJson(this.cachePath(), Object.fromEntries(map)); } catch { /* a cache may fail silently */ }
  }
}
