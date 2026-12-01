// Editor data on disk: one catalog of projects and chats, and one event journal per agent.
// The data directory is outside the package and outside project folders. It holds no credentials:
// authorization stays with the provider command-line tools.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, appendFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const SCHEMA = 1;
const LOCK_WAIT_MS = 3000;
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Error of a manager call. `code`: not-found, invalid, conflict, not-running. */
export class EditorError extends Error {
  constructor(code, message, details = undefined) { super(message); this.code = code; this.details = details; }
}

export const newId = prefix => `${prefix}-${randomBytes(4).toString('hex')}`;

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, file);                      // the new content exists once this rename is done
}

function readJson(file, fallback) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
  try { return JSON.parse(text); } catch (error) {
    throw new EditorError('invalid', `unreadable editor file ${file}: ${error.message}`);
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/**
 * Append-only journal of one agent. Every stored event gets the next `seq`; a reader names the last
 * `seq` it has and receives what came after. A line torn by a crash is skipped on reading.
 */
export class Journal {
  /** `cache`: how many of the latest events stay in memory; older ones are read from the file when asked for. */
  constructor(file, { cache = 2000 } = {}) {
    this.file = file;
    this.cache = cache;
    const { events, torn } = this.load();
    this.last = events.length ? events[events.length - 1].seq : 0;
    this.events = events.slice(-cache);
    // A torn last line has no newline: the next record must not be glued to it.
    this.needsNewline = torn;
  }

  load() {
    let text = '';
    try { text = readFileSync(this.file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const events = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      try { events.push(JSON.parse(line)); } catch { /* torn line */ }
    }
    return { events, torn: text.length > 0 && !text.endsWith('\n') };
  }

  append(type, data) {
    const event = { seq: this.last + 1, at: new Date().toISOString(), type, data };
    mkdirSync(path.dirname(this.file), { recursive: true });
    appendFileSync(this.file, `${this.needsNewline ? '\n' : ''}${JSON.stringify(event)}\n`);
    this.needsNewline = false;
    this.last = event.seq;
    this.events.push(event);
    if (this.events.length > this.cache * 2) this.events = this.events.slice(-this.cache);
    return event;
  }

  /** Events after `after`, at most `limit`; with `tail`, the last `tail` events instead. */
  read({ after = 0, limit = 500, tail = null } = {}) {
    const first = this.events.length ? this.events[0].seq : this.last + 1;
    if (tail !== null) {
      const count = Math.max(0, Math.floor(tail));
      const source = count <= this.events.length || first === 1 ? this.events : this.load().events;
      return { events: count ? source.slice(-count) : [], last: this.last };
    }
    const source = after + 1 >= first ? this.events : this.load().events;
    return { events: source.filter(e => e.seq > after).slice(0, limit), last: this.last };
  }
}

export class Storage {
  constructor(home) {
    if (!home) throw new EditorError('invalid', 'the editor data directory is required');
    this.home = path.resolve(home);
    this.catalogFile = path.join(this.home, 'catalog.json');
    this.lockDir = path.join(this.home, 'run', 'manager.lock');
    this.journals = new Map();
    this.token = null;
  }

  /**
   * Take the data directory for this manager. Creating the lock directory is the atomic step: of any
   * number of managers that start at the same moment exactly one gets it, also inside one process.
   * A lock whose owner process is gone is taken over; a live owner is named in the refusal.
   */
  lock() {
    mkdirSync(path.join(this.home, 'run'), { recursive: true });
    const ownerFile = path.join(this.lockDir, 'owner.json');
    const token = randomBytes(8).toString('hex');
    const started = Date.now();
    for (;;) {
      try {
        mkdirSync(this.lockDir);
        writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, host: os.hostname(), token, startedAt: new Date().toISOString() }));
        this.token = token;
        return;
      } catch (error) {
        if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
      }
      let owner = null;
      try { owner = JSON.parse(readFileSync(ownerFile, 'utf8')); } catch { /* being written or removed right now */ }
      if (owner && (owner.host !== os.hostname() || processAlive(owner.pid))) {
        throw new EditorError('conflict', `the editor data directory is in use by process ${owner.pid}${owner.host === os.hostname() ? '' : ` on ${owner.host}`}`, { pid: owner.pid, host: owner.host });
      }
      if (owner) {
        // The owner is gone. The stale lock is moved aside under a name of our own, so only one contender
        // removes it; if the lock was replaced by a live one in the meantime, it is put back untouched.
        const aside = `${this.lockDir}.${token}`;
        try {
          renameSync(this.lockDir, aside);
          let moved = null;
          try { moved = JSON.parse(readFileSync(path.join(aside, 'owner.json'), 'utf8')); } catch { /* unreadable: stale */ }
          if (moved && moved.token !== owner.token) renameSync(aside, this.lockDir);
          else rmSync(aside, { recursive: true, force: true });
        } catch { /* another contender moved it first */ }
        continue;
      }
      if (Date.now() - started > LOCK_WAIT_MS) throw new EditorError('conflict', 'the editor data directory is being opened by another process');
      sleep(20);
    }
  }

  /** Release the lock only if it is still ours: a lock taken over by someone else is left alone. */
  unlock() {
    if (!this.token) return;
    let owner = null;
    try { owner = JSON.parse(readFileSync(path.join(this.lockDir, 'owner.json'), 'utf8')); } catch { /* gone */ }
    if (owner?.token === this.token) rmSync(this.lockDir, { recursive: true, force: true });
    this.token = null;
  }

  open() {
    this.lock();
    try {
      const catalog = readJson(this.catalogFile, null) ?? { schema: SCHEMA, settings: {}, projects: [], chats: [] };
      if (catalog.schema !== SCHEMA) throw new EditorError('invalid', `unsupported editor data schema: ${catalog.schema}`);
      this.catalog = { settings: {}, projects: [], chats: [], ...catalog };
    } catch (error) { this.unlock(); throw error; }
    return this;
  }

  save() { writeJson(this.catalogFile, this.catalog); }

  close() { this.unlock(); }

  chatDir(chatId) { return path.join(this.home, 'chats', chatId); }
  /** Root of the agents-chat data of this chat: `store.git` and `.local` live here. */
  chatStore(chatId) { return path.join(this.chatDir(chatId), 'store'); }
  journalFile(chatId, agentId) { return path.join(this.chatDir(chatId), 'journal', `${agentId}.ndjson`); }
  providerDir(providerId) { return path.join(this.home, 'providers', providerId); }

  journal(chatId, agentId) {
    const key = `${chatId}/${agentId}`;
    if (!this.journals.has(key)) this.journals.set(key, new Journal(this.journalFile(chatId, agentId)));
    return this.journals.get(key);
  }

  hasJournal(chatId, agentId) { return this.journals.has(`${chatId}/${agentId}`) || existsSync(this.journalFile(chatId, agentId)); }

  /** Forget the editor's record of a chat. The message store stays on disk: messages are never deleted. */
  dropChatRecords(chatId) {
    for (const key of [...this.journals.keys()]) if (key.startsWith(`${chatId}/`)) this.journals.delete(key);
    rmSync(path.join(this.chatDir(chatId), 'journal'), { recursive: true, force: true });
  }
}
