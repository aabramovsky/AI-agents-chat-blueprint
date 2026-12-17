import { setImmediate as yieldTurn } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, constants, fstatSync, fsyncSync, openSync, readSync } from 'node:fs';
import { InvalidJournalMetadata, JournalParts } from './journal-parts.mjs';
import { TokenHistory } from './token-usage.mjs';
import { TurnHistory } from './turn-history.mjs';

export const JOURNAL_PART_BYTES = 10 * 1024 ** 2;
const MAX_PAGE = 1000;
const identity = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const unchanged = (a, b) => !a && !b || identity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const sameChain = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const reading = Symbol('read-only');

/** One writer, a continuous sequence, and a read cache limited to the active part. */
export class Journal {
  constructor(file, { cache = 2000, before = null, partBytes = JOURNAL_PART_BYTES, ...options } = {}) {
    if (!Number.isSafeInteger(partBytes) || partBytes < 1) throw Error('Invalid journal part size');
    this.file = file;
    this.cache = cache;
    this.before = before;
    this.partBytes = partBytes;
    this.parts = new JournalParts(file, options);
    this.pendingWrite = null;
    if (!options[reading]) this.load();
  }

  get problem() { return this.parts.problems.values().next().value ?? this.initializationFault ?? null; }
  get number() { return this.chain?.active ?? 0; }
  get previous() { return this.chain?.closed.at(-1)?.last ?? 0; }
  get activeFile() { return this.parts.pathOf(this.number); }

  // Private snapshot, never registered as a writer. Cold scans yield between parts.
  static async reader(file, options, signal) {
    const j = new Journal(file, { ...options, [reading]: true });
    for (const _ of j.#load(false)) await yieldTurn(undefined, { signal });
    // Expose only the read surface. In particular there is no retry or append.
    const { parts, active, activeHash, problem, dialogue, number, previous, chain, initializationFault } = j;
    return { file, parts, active, activeHash, problem, dialogue, number, previous, chain, initializationFault };
  }

  load() {
    for (const _ of this.#load(true)) { /* synchronous writer */ }
  }

  *#load(persist) {
    this.parts.problems.clear();
    this.chain = undefined;
    this.unreadChain = undefined;
    this.active = undefined;
    this.activeHash = null;
    this.tokens = new TokenHistory();
    this.dialogue = new TurnHistory();
    this.last = 0;
    this.events = [];
    this.initializationFault = null;
    this.readableTail = false;
    try { this.#inspect(); }
    catch (cause) {
      this.initializationFault = this.parts.problem(this.number, 'invalid rotation metadata', cause);
      return;
    }
    let tokens, rebuildIndex = false;
    if (this.chain) {
      const saved = !this.problem && this.parts.readIndex(this.chain);
      tokens = saved && TokenHistory.restore(saved.tokens);
      const dialogue = tokens && TurnHistory.restore(saved.dialogue, this.previous, tokens);
      if (dialogue) this.dialogue = dialogue;
      else {
        rebuildIndex = true;
        tokens = new TokenHistory();
        for (const closed of this.chain.closed) {
          if (!persist) yield;
          for (const event of this.parts.scan(closed.number, closed.first - 1, { closed }).events) {
            tokens.add(event);
            this.dialogue.add(event);
          }
        }
      }
    }
    this.tokens = tokens || this.tokens;
    const part = this.parts.scan(this.number, this.previous, { first: this.chain?.first });
    this.last = this.previous;
    if (part.hasher && !unchanged(this.active, part.s)) this.parts.problem(this.number, 'active journal part changed during opening');
    else if (part.hasher) {
      if (persist && rebuildIndex && !this.problem) this.parts.saveIndex(this.chain, this.tokens.snapshot(), this.dialogue.state);
      for (const event of part.events) {
        this.tokens.add(event);
        this.dialogue.add(event);
      }
      this.last = part.events.at(-1)?.seq ?? this.previous;
      this.events = part.events.slice(-this.cache);
      this.activeHash = part.hasher;
      // A corrupt tail permits inspection only up to the last verified event.
      this.readableTail = this.parts.problems.size === 1 && this.parts.problems.has(this.number) &&
        part.verified === part.events.length && part.verified > 0;
      this.needsNewline = part.newline;
    }
    this.initializationFault = this.problem;
  }

  #rotate(size) {
    if (!this.active?.size || this.active.size + BigInt(size) <= this.partBytes) return;
    const disk = this.parts.scan(this.number, this.previous, { first: this.chain?.first });
    if (this.problem) throw this.problem;
    if (!unchanged(this.active, disk.s) || disk.sha256 !== this.activeHash.copy().digest('hex')
        || disk.events[0]?.seq !== this.previous + 1 || disk.events.at(-1)?.seq !== this.last)
      throw this.parts.problem(this.number, 'journal changed before rotation');
    const closed = [...(this.chain?.closed ?? []), {
      number: this.number, first: this.previous + 1, last: this.last, size: disk.size, sha256: disk.sha256,
    }];
    this.#publishChain(this.parts.prepareRotation(this.number, closed));
    this.parts.fault?.('after-rotation');
  }

  #publishChain(chain) {
    this.expectedChain = chain;
    this.#takeChain(this.parts.writeChain(chain));
  }

  #takeChain(chain) {
    const rotates = chain.active !== this.number;
    this.chain = chain;
    this.expectedChain = null;
    if (!rotates) return;
    this.active = null;
    this.activeHash = createHash('sha256');
    this.events = [];
    this.needsNewline = false;
  }

  // A flush can fail after an append reached the OS. Only the exact pending
  // bytes and file may be finished, without starting another rotation.
  #persist(event) {
    const pending = this.pendingWrite;
    let flags = constants.O_RDWR | constants.O_APPEND;
    if (!pending) {
      const active = this.parts.activeStat(this.number);
      const prepared = this.chain && !this.chain.first && !this.active && active?.size === 0n;
      if (prepared) this.active = active;
      else if (!unchanged(this.active, active)) throw this.parts.problem(this.number, 'active journal part was replaced or changed');
      const line = JSON.stringify(event) + '\n';
      this.#rotate(Buffer.byteLength(line) + Number(this.needsNewline));
      if (this.chain && !this.active) {
        this.parts.preparePart(this.chain);
        this.active = this.parts.activeStat(this.number);
      }
      if (!this.active) flags |= constants.O_CREAT | constants.O_EXCL;
      const bytes = Buffer.from((this.needsNewline ? '\n' : '') + line);
      if (this.chain && !this.chain.first?.started) this.#publishChain(this.parts.prepareFirst(this.chain, event, bytes));
      return this.#write(event, flags, bytes);
    }
    if (pending.number !== this.number || !identity(this.parts.activeStat(this.number), pending.stat))
      throw this.parts.problem(this.number, 'journal changed during write recovery');
    return this.#write(event, flags);
  }

  #write(event, flags, bytes = null) {
    const fd = openSync(this.activeFile, flags, 0o600);
    let completed, failure;
    try {
      if (bytes) {
        const stat = fstatSync(fd, { bigint: true });
        if (this.active && !unchanged(this.active, stat)) throw this.parts.problem(this.number, 'active journal part changed during open');
        this.pendingWrite = { stat, offset: stat.size, number: this.number, bytes, event };
      }
      completed = this.#flush(fd, event, !bytes);
    } catch (cause) { failure = cause; }
    try { closeSync(fd); }
    catch (cause) {
      if (!failure) throw cause;
      throw new AggregateError([failure, cause], failure.message, { cause: failure });
    }
    if (failure) throw failure;
    // NTFS can publish write timestamps on close. Confirm the path still
    // names the flushed file before advancing any in-memory state.
    const current = this.parts.activeStat(this.number);
    const pending = this.pendingWrite;
    const size = pending.offset + BigInt(completed ? pending.bytes.length : 0);
    if (!identity(pending.stat, current) || current.size !== size)
      throw this.parts.problem(this.number, 'active journal part changed after flush');
    if (completed && this.chain?.first?.seq === event.seq) {
      if (!this.chain.first.started) this.#publishChain(this.parts.finishFirst(this.chain));
      this.parts.saveIndex(this.chain, this.tokens.snapshot(), this.dialogue.state);
    }
    this.active = current;
    this.pendingWrite = null;
    if (!completed) return null;
    this.activeHash.update(pending.bytes);
    this.needsNewline = false;
    this.last = event.seq;
    this.tokens.add(event);
    this.dialogue.add(event);
    this.events.push(event);
    if (this.events.length > this.cache * 2) this.events = this.events.slice(-this.cache);
    return event;
  }

  #flush(fd, event, retry = false) {
    const pending = this.pendingWrite, { bytes } = pending;
    const stat = fstatSync(fd, { bigint: true });
    const written = Number(stat.size - pending.offset);
    if (!identity(stat, pending.stat) || written < 0 || written > bytes.length)
      throw this.parts.problem(this.number, 'journal changed during write recovery');
    if (retry) {
      const tail = Buffer.alloc(written);
      if (readSync(fd, tail, 0, written, Number(pending.offset)) !== written || !tail.equals(bytes.subarray(0, written)))
        throw Object.assign(Error('Unexpected journal tail'), { i18n: this.parts.problem(this.number, 'unexpected journal tail').i18n });
      this.#activeSnapshot({ pending });
      if (!written && event.type === 'input') return false;
    }
    if (written < bytes.length) appendFileSync(fd, bytes.subarray(written));
    fsyncSync(fd);
    return true;
  }

  // Recover only the bytes of an earlier request. No provider is called.
  recoverInput() {
    if (this.pendingWrite?.event.type !== 'input') return;
    this.before?.();
    this.#verifyStructure();
    this.#persist(this.pendingWrite.event);
  }

  append(type, data, at = new Date().toISOString()) {
    this.before?.();
    this.#verifyStructure();
    if (this.pendingWrite) {
      const { event } = this.pendingWrite;
      if (this.#persist(event) && event.type === type && event.at === at && event.data === data) return event;
    }
    if (this.chain?.first && !this.chain.first.started && this.active?.size) this.#publishChain(this.parts.finishFirst(this.chain));
    return this.#persist({ seq: this.last + 1, at, type, data,
      ...(this.last === 0 && this.parts.parent ? { journalId: randomUUID() } : {}) });
  }

  #readPart(number) {
    const closed = this.chain?.closed[number];
    if (closed) return this.parts.scan(number, closed.first - 1, { closed, refresh: true }).events;
    try { return this.#activeSnapshot({ pending: this.pendingWrite }).events; }
    catch { return this.events; }
  }

  #activeSnapshot({ pending = null, refresh = false } = {}) {
    const part = this.parts.scan(this.number, this.previous, { first: this.chain?.first, pending, refresh });
    const problem = this.parts.problems.get(this.number);
    if (problem) throw problem;
    const original = pending?.stat ?? this.active;
    const sameIdentity = original ? identity(original, part.s) : !part.s || (this.chain && !this.chain.first && part.size === 0);
    const first = this.chain?.first;
    const witnessedWholePart = first?.started && this.active?.size === BigInt(first.size) && part.sha256 === first.sha256;
    const sameBytes = this.activeHash ? this.activeHash.copy().digest('hex') === part.hasher.copy().digest('hex')
      : unchanged(this.active, part.s) || witnessedWholePart;
    if (!sameIdentity || !sameBytes) throw this.parts.problem(this.number, 'active journal part was replaced or changed');
    if (!pending) this.active = part.s;
    return part;
  }

  // Check against the already known active bytes before capturing an inventory.
  // A whole-file checksum also catches edits that keep the first record and size.
  verifyActive() {
    if (this.pendingWrite) throw this.parts.problem(this.number, 'pending journal write');
    if (this.initializationFault) this.recheck();
    this.#activeSnapshot({ refresh: true });
  }

  /** Events by sequence, with an inclusive upper bound and a bounded page. */
  read({ after = 0, limit = 500, tail = null, through, only } = {}) {
    // A damaged description leaves the active part unknown. The original
    // file can still supply an independent read-only prefix for this page.
    const prefix = this.chain === undefined && this.initializationFault?.cause instanceof InvalidJournalMetadata
      ? this.parts.scan(0, 0, { prefix: true }).events : null;
    const last = prefix ? prefix.at(-1)?.seq ?? 0 : this.last;
    const end = Math.min(last, Math.max(0, Math.floor(through === undefined ? last : through)));
    const cap = Math.min(MAX_PAGE, Math.max(0, Math.floor(limit)));
    const from = tail === null ? after : Math.max(0, end - Math.min(cap, Math.max(0, Math.floor(tail))));
    const events = [];
    for (let number = 0; number <= this.number && events.length < cap && from < end; number++) {
      const closed = this.chain?.closed[number];
      const start = Math.max(from+1, closed?.first ?? this.previous+1);
      const stop = Math.min(end, closed?.last ?? end);
      if (start > stop) continue;
      // A receipt and its prompt may be far apart. Read each relevant
      // part once and leave all intervening parts unopened.
      const wanted = only?.filter(seq=>seq >= start && seq <= stop);
      if (wanted && !wanted.length) continue;
      const canUseCache = !closed && (wanted ? Math.min(...wanted) : start) >= (this.events[0]?.seq ?? this.last + 1);
      const source = prefix ?? (canUseCache ? this.events : this.#readPart(number));
      for (const event of source) {
        if (event.seq > from && event.seq <= end && (!only || only.includes(event.seq))) events.push(event);
        if (events.length === cap || event.seq >= end) break;
      }
    }
    const problem = prefix ? this.initializationFault : this.problem;
    return { events, last, ...(problem ? { problem } : {}) };
  }

  /** Full strict walk, used when files will be exported or a session removed. */
  *iterate() {
    if (this.pendingWrite) throw this.parts.problem(this.number, 'pending journal write');
    yield* this.#walk(null);
  }

  recheck() {
    for (const _ of this.#walk(this.pendingWrite)) { /* Verify every part without collecting. */ }
  }

  *#walk(pending) {
    this.#verifyStructure(true);
    const tokens = this.initializationFault ? new TokenHistory() : null;
    const dialogue = tokens && new TurnHistory();
    for (const closed of this.chain?.closed ?? []) {
      const part = this.parts.scan(closed.number, closed.first - 1, { closed });
      const problem = this.parts.problems.get(closed.number);
      if (problem) throw problem;
      for (const event of part.events) {
        tokens?.add(event); dialogue?.add(event);
        yield event;
      }
    }
    const active = this.#activeSnapshot({ pending });
    const last = active.events.at(-1)?.seq ?? this.previous;
    if (this.activeHash && last !== this.last) throw this.parts.problem(this.number, 'journal length changed during verification');
    if (tokens && this.chain) this.parts.saveIndex(this.chain, tokens.snapshot(), dialogue.state);
    for (const event of active.events) {
      tokens?.add(event); dialogue?.add(event);
      yield event;
    }
    if (tokens) {
      this.tokens = tokens;
      this.dialogue = dialogue;
      this.last = last;
      this.events = active.events.slice(-this.cache);
      this.activeHash = active.hasher;
      this.needsNewline = active.newline;
      this.initializationFault = null;
    }
  }

  #inspect() {
    return this.parts.inspect({
      onChainStat: stat => {
        if (this.chain !== undefined) return;
        if (this.unreadChain !== undefined && !unchanged(this.unreadChain, stat)) throw Error('Journal chain changed during opening');
        this.unreadChain = stat;
      },
      onChain: chain => {
        if (this.chain === undefined) this.chain = chain;
        this.unreadChain = undefined;
      },
      onActive: stat => { if (this.active === undefined) this.active = stat; },
    });
  }

  #verifyStructure(recheck = false) {
    if (recheck) this.parts.problems.clear();
    else if (this.problem) throw this.problem;
    let chain;
    try { chain = this.#inspect(); }
    catch (cause) { throw this.parts.problem(this.number, 'invalid rotation structure', cause); }
    const problem = this.parts.problems.values().next().value;
    if (problem) throw problem;
    if (!sameChain(chain, this.chain) && this.expectedChain && sameChain(chain, this.expectedChain)) {
      if (chain.active !== this.number) {
        const closed = chain.closed.at(-1);
        this.parts.scan(closed.number, closed.first - 1, { closed });
        const mismatch = this.parts.problems.get(closed.number);
        if (mismatch) throw mismatch;
      } else if (chain.first?.started) {
        // The acknowledged prefix and the in-flight bytes retain their old
        // identity even when the marker's own publication was ambiguous.
        this.#activeSnapshot({ pending: this.pendingWrite });
      }
      this.#takeChain(chain);
    }
    if (!sameChain(chain, this.chain))
      throw this.parts.problem(this.number, 'journal chain changed during verification');
    this.expectedChain = null;
  }
}
