import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, rmdirSync, unlinkSync, readdirSync, readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { safeName, COPY_LIMIT } from './attachments.mjs';
import { PATH_BUDGET } from './layout.mjs';
import { conflict } from './turn-view.mjs';

const chunkSize = 256 * 1024;
const identity = stat => [stat.dev, stat.ino].join('/');
const fileStamp = stat => [identity(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
const stat = file => lstatSync(file, { bigint: true });

function directory(dir) {
  const s = stat(dir);
  if (!s.isDirectory() || s.isSymbolicLink()) conflict();
  return identity(s);
}

function regular(file) {
  const s = stat(file);
  if (!s.isFile() || s.nlink !== 1n) conflict();
  return fileStamp(s);
}

export function signedCopy(store, file) {
  const source = store.get(file.id);
  if (['mode', 'name', 'size', 'mime'].some(k => source[k] !== file[k]) ||
      !['copy', 'image'].includes(source.mode) || !Number.isSafeInteger(source.size) ||
      source.size < 0 || source.size > COPY_LIMIT) conflict();
  return source;
}

// Same signed identity and checksum contract as AttachmentStore.readCopy,
// but never synchronously hash a list of large attachments in the HTTP loop.
export async function* copyChunks(store, file, signal, observed) {
  signal.throwIfAborted();
  const source = signedCopy(store, file);
  const before = regular(source.path);
  const fd = await open(source.path, 'r');
  const digest = createHash('sha256');
  try {
    const st = await fd.stat({ bigint: true });
    if (!st.isFile() || fileStamp(st) !== before || st.size !== BigInt(source.size)) conflict();
    let offset = 0;
    const buffer = Buffer.allocUnsafe(chunkSize);
    while (offset < source.size) {
      signal.throwIfAborted();
      const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, source.size - offset), offset);
      if (!bytesRead) conflict();
      const block = buffer.subarray(0, bytesRead);
      digest.update(block);
      offset += bytesRead;
      yield block;
    }
    if (fileStamp(await fd.stat({ bigint: true })) !== before || digest.digest('hex') !== source.sha256) conflict();
  } finally { await fd.close(); }
  signal.throwIfAborted();
  const current = signedCopy(store, file);
  if (current.path !== source.path || source.sha256 !== current.sha256 || regular(source.path) !== before) conflict();
  observed.sha256 = source.sha256;
  observed.stamp = before;
}

export function sameCopy(store, file, observed) {
  const current = signedCopy(store, file);
  if (current.sha256 !== observed.sha256 || regular(current.path) !== observed.stamp) conflict();
}

const clip = (name, size) => name.slice(0, size).replace(/[. \ud800-\udbff]+$/g, '');
const safePart = name => safeName(name).replace(/[^\p{L}\p{M}\p{N}_.-]+/gu, '-');
const budget = process.platform === 'win32' ? PATH_BUDGET : 4096;

export class ExportFolder {
  constructor(set) {
    const id = randomUUID();
    this.root = path.join(set.manager.storage.home, 'exports');
    this.temp = path.join(this.root, '.tmp-' + id);
    const room = Math.max(0, budget - this.root.length - id.length - 50);
    const name = [set.projectName, set.chatName, set.name].map(s => clip(safePart(s), Math.min(22, Math.floor(room / 3)))).join('-');
    this.dest = path.join(this.root, 'set-' + (room > 5 ? name + '-' : '') + id);
    this.space = budget - Math.max(this.temp.length, this.dest.length) - 1;
    if (this.space < 18) conflict();
    try { mkdirSync(this.root); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    this.parent = directory(this.root);
    this.dirs = new Map();
    this.files = new Map();
    this.mkdir('');
  }

  checkDir(relative) {
    if (directory(this.root) !== this.parent) conflict();
    if (relative) this.checkDir('');
    if (directory(path.join(this.temp, relative)) !== this.dirs.get(relative)) conflict();
  }

  mkdir(relative) {
    if (relative) this.checkDir('');
    if (relative.length > this.space) conflict();
    const dir = path.join(this.temp, relative);
    mkdirSync(dir, { mode: 0o700 });
    this.dirs.set(relative, directory(dir));
  }

  attachment(index, name) {
    const prefix = 'files/' + index + '-';
    const size = Math.min(72, this.space - prefix.length);
    if (size < 1) conflict();
    return prefix + (clip(safePart(name), size) || 'f');
  }

  async write(relative, blocks, signal) {
    signal.throwIfAborted();
    if (relative.length > this.space) conflict();
    const dir = relative.includes('/') ? relative.split('/')[0] : '';
    this.checkDir(dir);
    const file = path.join(this.temp, relative);
    const fd = await open(file, 'wx+', 0o600);
    const sent = createHash('sha256'), actual = createHash('sha256');
    let size = 0;
    try {
      const created = await fd.stat({ bigint: true });
      this.files.set(relative, { id: identity(created), dir });
      this.checkDir(dir);
      if (identity(stat(file)) !== identity(created)) conflict();
      for await (const data of blocks) {
        const bytes = typeof data === 'string' ? Buffer.from(data) : data;
        for (let i = 0; i < bytes.length; i += chunkSize) {
          signal.throwIfAborted();
          const block = bytes.subarray(i, i + chunkSize);
          await fd.writeFile(block);
          sent.update(block);
          size += block.length;
        }
      }
      await fd.sync();
      // Pin the version whose bytes we are about to verify. A later path
      // lookup can only confirm this stamp, never supply a new baseline.
      const before = await fd.stat({ bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(size) ||
          identity(before) !== identity(created)) conflict();
      const stamp = fileStamp(before);
      const buffer = Buffer.allocUnsafe(chunkSize);
      let offset = 0;
      while (offset < size) {
        signal.throwIfAborted();
        const { bytesRead } = await fd.read(buffer, 0, buffer.length, offset);
        if (!bytesRead) conflict();
        actual.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
      if (offset !== size || actual.digest('hex') !== sent.digest('hex') ||
          fileStamp(await fd.stat({ bigint: true })) !== stamp) conflict();
      this.files.get(relative).stamp = stamp;
    } finally { await fd.close(); }
    this.checkDir(dir);
    if (regular(file) !== this.files.get(relative).stamp) conflict();
  }

  publish(check) {
    check();
    const expected = new Map([...this.dirs.keys()].map(dir => [dir, 0]));
    expected.set('', this.dirs.size - 1);
    for (const [name, record] of this.files) {
      this.checkDir(record.dir);
      if (regular(path.join(this.temp, name)) !== record.stamp) conflict();
      expected.set(record.dir, expected.get(record.dir) + 1);
    }
    for (const [dir, count] of expected) {
      this.checkDir(dir);
      if (readdirSync(path.join(this.temp, dir)).length !== count) conflict();
    }
    this.checkDir('');
    if (lstatSync(this.dest, { throwIfNoEntry: false })) conflict();
    check();
    this.renameAttempted = true;
    renameSync(this.temp, this.dest);
    this.published = true;
    return path.join(this.dest, 'README.md');
  }

  // A lost rename acknowledgement can leave either name in use. Distinguish
  // an unchanged staging directory from a potentially published result.
  stillStaged() {
    const s = lstatSync(this.temp, { bigint:true, throwIfNoEntry:false });
    return s?.isDirectory() && identity(s) === this.dirs.get('');
  }

  confirmPublished() {
    if (directory(this.root) !== this.parent || directory(this.dest) !== this.dirs.get('')) conflict();
    const counts = new Map([...this.dirs.keys()].map(d=>[d,0]));
    counts.set('',this.dirs.size-1);
    for (const [dir,id] of this.dirs) if (directory(path.join(this.dest,dir)) !== id) conflict();
    for (const [name,record] of this.files) {
      if (regular(path.join(this.dest,name)) !== record.stamp) conflict();
      counts.set(record.dir,counts.get(record.dir)+1);
    }
    for (const [dir,n] of counts) if (readdirSync(path.join(this.dest,dir)).length !== n) conflict();
    return this.dest;
  }

  confirmSingle(name, bytes) {
    const file = path.join(this.dest, name);
    const check = () => {
      if (directory(this.root) !== this.parent || directory(this.dest) !== this.dirs.get('') ||
          readdirSync(this.dest).length !== 1 || regular(file) !== this.files.get(name)?.stamp) conflict();
    };
    check();
    if (!readFileSync(file).equals(bytes)) conflict();
    check();
    return file;
  }

  discard() {
    if (this.published) return;
    // Do not recursively delete a tree whose contents may have changed.
    for (const [name, record] of this.files) {
      this.checkDir(record.dir);
      const file = path.join(this.temp, name);
      const current = stat(file);
      if (!current.isFile() || identity(current) !== record.id) conflict();
      unlinkSync(file);
    }
    for (const dir of [...this.dirs.keys()].reverse()) {
      this.checkDir(dir);
      rmdirSync(path.join(this.temp, dir));
    }
  }
}
