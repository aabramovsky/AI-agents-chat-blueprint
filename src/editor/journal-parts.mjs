import { createHash } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { editorError, PATH_BUDGET, readJsonFile, writeJsonFile } from './layout.mjs';

const checksum = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = value => checksum(JSON.stringify(value));
const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const nameOf = number => String(number).padStart(8, '0') + '.ndjson';
const lastPart = 99_999_999;
const text = new TextDecoder('utf-8', { fatal: true });

export class InvalidJournalMetadata extends Error {}

export function journalPaths(file) {
  const stem = file.slice(0, -'.ndjson'.length);
  return { base: file, parts: stem + '.parts', chain: stem + '.chain', index: stem + '.idx' };
}

function stat(file) {
  try { return lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function signature(s) {
  return s ? [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String) : null;
}

const proof = (sha256, identity) => digest([sha256, identity]);

function envelope(value) { return { value, sha256: digest(value) }; }

function readEnvelope(file) {
  const { status, value } = readJsonFile(file);
  if (status === 'missing') return null;
  if (status === 'unreadable') throw Error('Cannot read journal metadata');
  if (status !== 'ok' || !isRecord(value?.value) || value.sha256 !== digest(value.value))
    throw new InvalidJournalMetadata('Invalid journal metadata');
  return value.value;
}

function chainValid(value) {
  if (value?.schema !== 1 || !Array.isArray(value.closed) || !positive(value.active)
      || value.active > lastPart || value.active !== value.closed.length) return false;
  let last = 0;
  for (const [number, part] of value.closed.entries()) {
    if (part?.number !== number || part.first !== last + 1 || !Number.isSafeInteger(part.last)
        || part.last < part.first || !positive(part.size) || !hash(part.sha256)) return false;
    last = part.last;
  }
  const first = value.first;
  return first === null || (first?.seq === last + 1 && positive(first.size) && hash(first.sha256)
    && typeof first.started === 'boolean');
}

function checked(file, directory = false) {
  const s = stat(file);
  if (s && (s.isSymbolicLink() || !(directory ? s.isDirectory() : s.isFile() && s.nlink === 1n)))
    throw Error('Unexpected journal file type');
  return s;
}

function sameFile(a, b) {
  return a && b && a.ino === b.ino && a.dev === b.dev;
}

function flushDir(dir) {
  if (process.platform === 'win32') return;
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export class JournalParts {
  constructor(file, { parent = null, protect = () => {}, onRead = null, fault = null } = {}) {
    this.paths = journalPaths(file);
    this.parent = parent;
    this.protect = protect;
    this.onRead = onRead;
    this.fault = fault;
    this.agent = path.basename(file, '.ndjson');
    this.problems = new Map();
    this.proofs = new Map();
  }

  problem(number, reason, cause) {
    const part = number === 0 ? path.basename(this.paths.base) : nameOf(number);
    const error = editorError('storage-unavailable', 'errors.journal.damaged', { agent: this.agent, part }, { agent: this.agent, part, reason });
    error.cause = cause;
    this.problems.set(number, error);
    return error;
  }

  pathOf(number) { return number ? path.join(this.paths.parts, nameOf(number)) : this.paths.base; }

  inspect({ onChainStat, onChain, onActive } = {}) {
    const dir = path.dirname(this.paths.base);
    if (this.parent) checked(this.parent, true);
    const exists = checked(dir, true);
    const names = exists ? readdirSync(dir) : [];
    for (const file of [this.paths.base, this.paths.parts, this.paths.chain, this.paths.index]) {
      const name = path.basename(file);
      if (names.some(item => item !== name && item.toLowerCase() === name.toLowerCase()))
        throw Error('Journal path differs by letter case');
    }
    const chainFile = checked(this.paths.chain);
    onChainStat?.(chainFile);
    const base = checked(this.paths.base);
    const chain = chainFile ? readEnvelope(this.paths.chain) : null;
    if (chainFile && !chainValid(chain)) throw new InvalidJournalMetadata('Missing or damaged proof of journal rotation');
    if (chain) onChain?.(chain);
    const partsDir = checked(this.paths.parts, true);
    if (!chain) {
      if (partsDir || stat(this.paths.index)) throw new InvalidJournalMetadata('Missing or damaged proof of journal rotation');
      onChain?.(null);
      onActive?.(base);
      return null;
    }
    const entries = partsDir ? readdirSync(this.paths.parts) : [];
    if (entries.some(name => !/^\d{8}\.ndjson$/.test(name) || Number(name.slice(0, 8)) < 1 || Number(name.slice(0, 8)) > chain.active))
      throw Error('Unexpected journal part name');
    for (const part of chain.closed) {
      const s = checked(this.pathOf(part.number));
      if (!s || s.size !== BigInt(part.size)) this.problem(part.number, 'missing or changed closed part');
    }
    const active = checked(this.pathOf(chain.active));
    onActive?.(active);
    if (chain.first && (!active || (chain.first.started && active.size < BigInt(chain.first.size))))
      this.problem(chain.active, 'missing or empty started part');
    if (!chain.first && active?.size) this.problem(chain.active, 'unproven first record');
    return chain;
  }

  /** Read only the requested part. Each file keeps its own final line. */
  scan(number, prior, { closed = null, first = null, pending = null, refresh = false, prefix = false, witness = null, throughBytes = null } = {}) {
    const file = this.pathOf(number), events = [];
    let verified;
    const report = (reason, cause) => {
      verified ??= events.length;
      if (!prefix) this.problem(number, reason, cause);
    };
    if (refresh) this.problems.delete(number);
    let s, bytes;
    try {
      if (this.parent) checked(this.parent, true);
      checked(path.dirname(this.paths.base), true);
      if (number) checked(this.paths.parts, true);
      s = checked(file);
      if (!s && (closed || first || pending)) throw Error('Expected journal part is missing');
      if (!s) return { events, size: 0, s, hasher: createHash('sha256'), newline: false };
      const fd = openSync(file, 'r');
      try {
        if (!sameFile(fstatSync(fd, { bigint: true }), s)) throw Error('Journal file replaced during open');
        bytes = readFileSync(fd);
        const after = fstatSync(fd, { bigint: true });
        if (after.size !== s.size || after.mtimeNs !== s.mtimeNs || after.ctimeNs !== s.ctimeNs)
          throw Error('Journal file changed during read');
      } finally { closeSync(fd); }
      this.onRead?.(file, bytes.length);
      if (throughBytes !== null) {
        if (!Number.isSafeInteger(throughBytes) || throughBytes < 0 || bytes.length < throughBytes) throw Error('Short journal prefix');
        bytes = bytes.subarray(0, throughBytes);
      }
      if (pending) {
        const offset = Number(pending.offset);
        const tail = bytes.subarray(offset);
        if (!sameFile(s, pending.stat) || bytes.length < offset || tail.length > pending.bytes.length
            || !tail.equals(pending.bytes.subarray(0, tail.length))) throw Error('Unexpected journal tail');
        bytes = bytes.subarray(0, offset);
      }
    } catch (cause) {
      report('cannot read part', cause);
      return { events, size: 0, s, hasher: null, newline: false };
    }
    const hasher = createHash('sha256').update(bytes);
    const sha256 = hasher.copy().digest('hex');
    if (witness && (bytes.length < witness.size || checksum(bytes.subarray(0, witness.size)) !== witness.sha256))
      report('snapshot prefix differs');
    if (closed && (closed.sha256 !== sha256 || closed.size !== bytes.length))
      report('closed part checksum differs');
    if (first && bytes.length && (bytes.length < first.size || checksum(bytes.subarray(0, first.size)) !== first.sha256))
      report('first record checksum differs');
    let last = prior;
    for (let offset = 0; offset < bytes.length;) {
      const end = bytes.indexOf(10, offset);
      const line = bytes.subarray(offset, end < 0 ? bytes.length : end);
      offset = end < 0 ? bytes.length : end + 1;
      if (!line.length) continue;
      try {
        const value = JSON.parse(text.decode(line));
        if (!positive(value?.seq) || value.seq <= last || typeof value.type !== 'string' || !value.type
            || !Object.hasOwn(value, 'data')) throw Error('Invalid journal event');
        if (value.seq !== last + 1) {
          report('journal sequence gap');
          if (prefix) break;
        }
        last = value.seq;
        events.push(value);
      } catch (cause) {
        report('invalid record', cause);
        if (prefix) break;
      }
    }
    if (closed && (events[0]?.seq !== closed.first || last !== closed.last))
      report('closed part sequence differs');
    // Rotation also scans the outgoing active part. Only bind the signature
    // observed during the verified read, never a fresh stat at index save time.
    if (verified === undefined && !pending && !prefix)
      this.proofs.set(number, proof(sha256, signature(s)));
    return { events, verified: verified ?? events.length, s, size: bytes.length, hasher, sha256, newline: bytes.length > 0 && bytes.at(-1) !== 10 };
  }

  // A derived index can describe unchanged bytes only while the full file
  // signature matches. Recheck a moved part or a pre-proof index once.
  verifyClosed(closed, files, proofs) {
    for (const part of closed) {
      const n = part.number, expected = proof(part.sha256, files[n]);
      if (proofs.get(n) === expected) continue;
      this.scan(n, part.first - 1, { closed: part });
      if (this.problems.size || this.proofs.get(n) !== expected)
        throw Error('Unverified closed journal part');
      proofs.set(n, expected);
    }
  }

  readIndex(chain) {
    try {
      if (!checked(this.paths.index)) return null;
      const index = readEnvelope(this.paths.index);
      if (index?.schema !== 2 || index.closed !== digest(chain.closed)) return null;
      if (Array.isArray(index.proofs) && index.proofs.length === chain.closed.length)
        index.proofs.forEach((value, n) => { if (hash(value)) this.proofs.set(n, value); });
      return index;
    } catch { return null; }
  }

  saveIndex(chain, tokens, dialogue) {
    try {
      checked(this.paths.index);
      const proofs = chain.closed.map(part => this.proofs.get(part.number) ?? null);
      writeJsonFile(this.paths.index, envelope({ schema: 2, closed: digest(chain.closed), proofs, tokens, dialogue }));
    } catch { /* A derived file is not required for reading or committing events. */ }
  }

  writeChain(value) {
    checked(this.paths.chain);
    try { writeJsonFile(this.paths.chain, envelope(value)); }
    catch (error) {
      if (digest(readEnvelope(this.paths.chain)) !== digest(value)) throw error;
    }
    if (digest(readEnvelope(this.paths.chain)) !== digest(value)) throw Error('Could not confirm journal rotation');
    return value;
  }

  prepareRotation(number, closed) {
    const chain = { schema: 1, active: number + 1, closed, first: null };
    if (!chainValid(chain)) throw this.problem(number, 'invalid rotation');
    const temporaryRoom = 1 + 10 + 1 + 16 + '.tmp'.length; // writeAtomic PID, nonce and suffix
    if (process.platform === 'win32' && Math.max(this.paths.chain.length + temporaryRoom,
      this.paths.index.length + temporaryRoom, this.pathOf(chain.active).length) > PATH_BUDGET)
      throw this.problem(number, 'journal part paths exceed the Windows path budget');
    this.protect();
    this.fault?.('before-rotation');
    return chain;
  }

  preparePart(chain) {
    if (checked(this.pathOf(chain.active))) return;
    if (chain.first) throw this.problem(chain.active, 'missing started part');
    if (!checked(this.paths.parts, true)) {
      mkdirSync(this.paths.parts, { mode: 0o700 });
      flushDir(path.dirname(this.paths.parts));
    }
    const fd = openSync(this.pathOf(chain.active), 'wx', 0o600);
    try { fsyncSync(fd); } finally { closeSync(fd); }
    flushDir(this.paths.parts);
  }

  activeStat(number) {
    if (this.parent) checked(this.parent, true);
    checked(path.dirname(this.paths.base), true);
    if (number) checked(this.paths.parts, true);
    return checked(this.pathOf(number));
  }

  prepareFirst(chain, event, bytes) {
    const s = checked(this.pathOf(chain.active));
    if (!s || s.size !== 0n) throw this.problem(chain.active, 'expected an empty prepared part');
    return { ...chain, first: { seq: event.seq, size: bytes.length, sha256: checksum(bytes), started: false } };
  }

  finishFirst(chain) {
    this.fault?.('after-first-record');
    return { ...chain, first: { ...chain.first, started: true } };
  }

  inventory() {
    const chain = this.inspect();
    const files = [this.paths.base, this.paths.chain, this.paths.parts];
    if (chain) for (let number = 1; number <= chain.active; number++) files.push(this.pathOf(number));
    return files.map(file => [path.basename(file), signature(checked(file, file === this.paths.parts))]);
  }
}

export function journalInventory(file, parent) {
  return new JournalParts(file, { parent }).inventory();
}
