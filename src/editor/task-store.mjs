import { resolveMessages } from './team-links.mjs';
// Private Editor metadata. Only the Manager holding the home lock publishes;
// a command and its receipt have exactly one atomic publication point.
import { closeSync, fsyncSync, lstatSync, mkdtempSync, openSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeAtomic } from '../core/atomic-file.mjs';
import { chatPaths, editorError, renameBusy } from './layout.mjs';
import { validate } from './task-commands.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const damaged = () => { throw editorError('conflict', 'errors.tasks.storage'); };
const stat = file => lstatSync(file, { throwIfNoEntry: false });
function bytesAt(at) {
  if (!stat(at.sessionsDir)?.isDirectory()) damaged();
  const dir = stat(at.tasksDir);
  if (!dir) return null;
  if (!dir.isDirectory() || !stat(at.tasksFile)?.isFile()) damaged();
  return readFileSync(at.tasksFile);
}

function empty(rootId, projectId, chatId) {
  return { schema: 1, rootId, projectId, chatId, revision: 0,
    tasks: {}, facts: {}, sources: {}, links: {}, history: [] };
}

export class TaskStore {
  constructor(storage) {
    this.storage = storage;
    this.known = new Map();
    this.pending = new Map();
    this.derived = new Map();
    this.resolutions = new WeakMap();
  }

  resolved(data) {
    if (!this.resolutions.has(data)) this.resolutions.set(data,resolveMessages(data));
    return this.resolutions.get(data);
  }

  cached(chat) {
    const key = chat.projectId+'/'+chat.id;
    return this.derived.get(key)?.data ?? this.known.get(key)?.data;
  }

  offer(chat, result) {
    const key = chat.projectId+'/'+chat.id, current = this.known.get(key);
    if (this.pending.has(key) || current && current.stamp !== result.stamp ||
        (this.cached(chat)?.revision ?? -1) >= result.data.revision) return false;
    this.derived.set(key,{key,stamp:result.stamp,data:result.data});
    return true;
  }

  projected(state) {
    const next = this.derived.get(state.key);
    if (!next) return state;
    if (!this.pending.has(state.key) && next.stamp === state.stamp && next.data.revision > state.data.revision) return next;
    this.derived.delete(state.key);
    return state;
  }

  // Existing files are the durable baseline for manual decisions. A derived
  // in-memory report has no authority to accept or prevent a roster change.
  primary(project,chat) {
    const version = this.version(chat);
    const {key} = this.read(project,chat);
    const saved = this.known.get(key);
    if (!saved || this.pending.has(key) || version !== this.version(chat)) damaged();
    return {...saved,version};
  }

  version(chat) {
    const at = chatPaths(chat.dir);
    const dir = stat(at.tasksDir);
    if (!dir) return null;
    if (!dir.isDirectory()) damaged();
    const file = lstatSync(at.tasksFile,{bigint:true,throwIfNoEntry:false});
    if (!file?.isFile() || file.nlink !== 1n) damaged();
    return [file.dev,file.ino,file.size,file.ctimeNs,file.mtimeNs].join('/');
  }

  read(project, chat) {
    try {
      this.storage.inspectChat(project, chat);
      const bytes = bytesAt(chatPaths(chat.dir));
      const stamp = bytes && hash(bytes);
      const key = project.id + '/' + chat.id, known = this.known.get(key);
      const pending = this.pending.get(key);
      if (known && stamp !== known.stamp && stamp !== pending) damaged();
      if (known && known.stamp === stamp) {
        this.pending.delete(key);
        return this.projected(known);
      }
      let data;
      if (bytes) {
        const envelope = JSON.parse(bytes);
        data = envelope.data;
        if (data?.schema !== 1 || data.rootId !== this.storage.rootId || data.projectId !== project.id ||
            data.chatId !== chat.id || (!data.revision && !data.issues) || envelope.sha256 !== hash(JSON.stringify(data))) damaged();
        validate(data);
      } else data = empty(this.storage.rootId, project.id, chat.id);
      const result = { key, stamp, data };
      this.known.set(key, result);
      this.pending.delete(key);
      return this.projected(result);
    } catch { damaged(); }
  }

  // Prepare the bytes before taking the short Git and State guards. The
  // operation is still one rename, including the initial tasks directory.
  async publishGuarded(project,chat,before,data,publish) {
    validate(data);
    const bytes = JSON.stringify({ sha256:hash(JSON.stringify(data)),data }) + '\n';
    const expected = hash(bytes), at = chatPaths(chat.dir);
    if (this.read(project,chat) !== before) damaged();
    const dir = mkdtempSync(path.join(at.sessionsDir,'.tasks-'));
    const file = path.join(dir,'data.json');
    const identity = name => {
      const s = lstatSync(name,{bigint:true});
      return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join('/');
    };
    let moved = false, stamp;
    try {
      writeAtomic(file,bytes,{rename:renameBusy});
      stamp = identity(file);
      if (hash(readFileSync(file)) !== expected) damaged();
      await publish(check => {
        check();
        if (this.read(project,chat) !== before || !stat(dir)?.isDirectory() ||
            !stat(file)?.isFile() || identity(file) !== stamp) damaged();
        this.pending.set(before.key,expected);
        try {
          if (before.stamp === null) renameBusy(dir,at.tasksDir);
          else renameBusy(file,at.tasksFile);
          moved = true;
        } catch (error) {
          if (this.read(project,chat).stamp !== expected) throw error;
          moved = true;
        }
      });
      if (process.platform !== 'win32') {
        const fd = openSync(before.stamp === null ? at.sessionsDir : at.tasksDir,'r');
        try { fsyncSync(fd); } finally { closeSync(fd); }
      }
      if (this.read(project,chat).stamp !== expected) damaged();
    } finally {
      if (!moved || before.stamp !== null) try {
        if (stat(dir)?.isDirectory()) {
          if (!moved && stat(file)?.isFile() && identity(file) === stamp) unlinkSync(file);
          rmdirSync(dir);
        }
      } catch { /* leave an unverified temporary file alone */ }
    }
  }

  publish(project, chat, before, data, check) {
    validate(data);
    const body = JSON.stringify(data);
    const bytes = JSON.stringify({ sha256: hash(body), data }) + '\n';
    const expected = hash(bytes);
    const at = chatPaths(chat.dir);
    const guard = () => {
      check();
      if (this.read(project, chat) !== before) damaged();
      this.pending.set(before.key, expected);
    };
    let staged;
    try {
      if (this.read(project, chat) !== before) damaged();
      if (before.stamp === null) {
        staged = mkdtempSync(path.join(at.sessionsDir, '.tasks-'));
        writeAtomic(path.join(staged, 'data.json'), bytes, { rename: renameBusy });
        guard();
        renameBusy(staged, at.tasksDir);
        staged = null;
        if (process.platform !== 'win32') {
          const fd = openSync(at.sessionsDir, 'r');
          try { fsyncSync(fd); } finally { closeSync(fd); }
        }
      } else {
        writeAtomic(at.tasksFile, bytes, { rename(from, to) { guard(); renameBusy(from, to); } });
      }
    } catch (error) {
      if (staged) {
        try {
          if (stat(staged)?.isDirectory()) {
            unlinkSync(path.join(staged, 'data.json'));
            rmdirSync(staged);
          }
        } catch { /* only our unpublished directory */ }
      }
      if (error.i18n) throw error;
      // A failure after rename can still mean the exact desired bytes are on disk.
    }
    if (this.read(project, chat).stamp !== expected) damaged();
  }
}
