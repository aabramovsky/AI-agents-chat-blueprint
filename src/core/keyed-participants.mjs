// Layout 3 only. The chat lock still orders registration, offers and handoff.
// A receipt and the small participant record commit together. The disposable
// message index must never be the source of truth for a read receipt.
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, renameSync, rmSync } from 'node:fs';
import { StateError } from './state-error.mjs';

const Database = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;

// Only databases built by this installer can be resumed before publication.
// Share the table definitions so a copy with identical rows but no upsert
// keys, or with extra triggers, cannot replace the original.
const tables = {
  participants:'CREATE TABLE participants(id TEXT PRIMARY KEY,body TEXT NOT NULL) WITHOUT ROWID',
  receipts:'CREATE TABLE receipts(recipient TEXT,id TEXT,body TEXT NOT NULL,PRIMARY KEY(recipient,id)) WITHOUT ROWID',
};

export function checkReceiptSchema(db,file) {
  const entries = db.prepare('SELECT type,name,sql FROM sqlite_schema LIMIT 3').all();
  if (entries.length !== 2 || entries.some(({type,name,sql}) =>
    type !== 'table' || !Object.hasOwn(tables,name) || sql !== tables[name]))
    throw Error('Unexpected receipt database schema: '+file);
}

export function requireReceiptRuntime() {
  if (!Database) throw Error('Editor mail layout 3 requires a Node runtime with node:sqlite');
}

// Only for an unpublished conversation or a private installer stage.
// A partially populated database must never be opened as a new chat.
export function createReceiptDatabase(file, participants = [], {temporaryFile} = {}) {
  requireReceiptRuntime();
  const target = temporaryFile ?? file;
  const fd = openSync(target,'wx',0o600);
  try {
    closeSync(fd);
    populate(target,participants);
    if (temporaryFile) renameSync(target,file);
  } catch (error) {
    // Only this attempt's exclusively created file. A rename can also
    // have succeeded before reporting an error. Leave the destination alone.
    try { rmSync(target,{force:true}); }
    catch (cleanup) {
      error.cleanupError = cleanup;
      error.message += ' (cleanup failed: '+cleanup.message+')';
    }
    throw error;
  }
}

function populate(file,participants) {
  const db = new Database(file,{allowExtension:false});
  try {
    if (db.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal')
      throw Error('SQLite WAL is unavailable at '+file);
    db.exec('PRAGMA synchronous=FULL; BEGIN;'+tables.participants+';'+tables.receipts+';');
    const save = db.prepare('INSERT INTO participants VALUES(?,?)');
    const insert = db.prepare('INSERT INTO receipts VALUES(?,?,?)');
    for (const {read,...member} of participants) {
      save.run(member.participant,JSON.stringify(member));
      for (const [id,mark] of Object.entries(read ?? {}))
        insert.run(member.participant,id,JSON.stringify(validateReceipt(mark,member.participant,id)));
    }
    db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { db.close(); }
}

function failure(file,error) {
  if (error instanceof StateError) return error;
  const busy = [5,6].includes(error.errcode & 255);
  // A malformed row is local. A database error affects the whole read.
  const kind = busy ? 'busy' : error.errcode!=null ? 'store-unreadable' : 'corrupt';
  const result = new StateError(file+': '+error.message,kind);
  result.errcode = error.errcode;
  return result;
}

export function validateReceipt(mark,recipient,id) {
  if (!mark || typeof mark !== 'object' || Array.isArray(mark) ||
      !/^[0-9a-f]{64}$/.test(mark.sha256) || typeof mark.at !== 'string' ||
      !Number.isFinite(Date.parse(mark.at)) || typeof mark.session !== 'string' ||
      (mark.token!=null && typeof mark.token!=='string') || (mark.by!=null && typeof mark.by!=='string'))
    throw Error('Invalid read receipt for '+recipient+' / '+id);
  return mark;
}

class ReceiptKeys {
  #owner;
  #recipient;
  #recent = new Map();
  constructor(owner,recipient) {
    this.#owner = owner;
    this.#recipient = recipient;
  }
  get(id) {
    // An inbox or a page can test the same key again after filtering.
    // Keep a small per-view window, never share it with the next read.
    if (this.#recent.has(id)) return this.#recent.get(id);
    let mark;
    try { mark = this.#owner.mark(this.#recipient,id); }
    catch (error) { throw failure(this.#owner.file,error); }
    if (this.#recent.size >= 128) this.#recent.clear();
    this.#recent.set(id,mark);
    return mark;
  }
}

export function readMark(marks,id) {
  return marks instanceof ReceiptKeys ? marks.get(id) : marks?.[id];
}

// Legacy JSON updates replace the whole dictionary. For keyed storage
// the write contains only new keys. Replays preserve the first receipt.
export function receiptChanges(marks) {
  return marks instanceof ReceiptKeys ? {} : {...marks};
}

export class KeyedParticipants {
  #handle;
  constructor(file) { requireReceiptRuntime(); this.file = file; }

  // Share statements during one synchronous operation, including a page
  // or a delivery batch. No transaction or handle is held across a wait.
  #open() {
    if (this.#handle) return this.#handle;
    const db = new Database(pathToFileURL(this.file).href+'?mode=rw',{allowExtension:false});
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=100; PRAGMA synchronous=FULL');
      const member = db.prepare('SELECT body FROM participants WHERE id=?');
      const one = db.prepare('SELECT body FROM receipts WHERE recipient=? AND id=?');
      this.#handle = {db,member,one};
      queueMicrotask(()=>{
        this.#handle = null;
        db.close();
      });
      return this.#handle;
    } catch (error) { db.close(); throw error; }
  }

  ids() {
    try { return this.#open().db.prepare('SELECT id FROM participants ORDER BY id').all().map(r=>r.id); }
    catch (error) { throw failure(this.file,error); }
  }
  mark(id,message) {
    const row = this.#open().one.get(id,message);
    return row && validateReceipt(JSON.parse(row.body),id,message);
  }
  get(id) {
    try {
      const row = this.#open().member.get(id);
      if (!row) return null;
      const p = JSON.parse(row.body);
      if (p?.participant !== id || p.v !== 1 || p.read !== undefined)
        throw Error('Invalid participant '+id);
      return {...p,read:new ReceiptKeys(this,id)};
    } catch (error) { throw failure(this.file,error); }
  }

  // Only the synchronous participant and key reads for one displayed page.
  // File work, baseline checks and rendering happen outside this transaction.
  readPage(collect) {
    let db;
    try {
      db = this.#open().db;
      db.exec('BEGIN');
    } catch (error) { throw failure(this.file,error); }
    try { return collect(); }
    finally { if (db.isTransaction) db.exec('ROLLBACK'); }
  }

  // Called only under lock.d. The caller has already read the latest
  // registration under that same lock. No Git or file operations here.
  save(id,value) {
    const {read,...member} = value;
    if (member.participant !== id || member.v !== 1) throw Error('Invalid participant '+id);
    const changes = read instanceof ReceiptKeys ? [] : Object.entries(read ?? {});
    let db;
    try {
      db = this.#open().db;
      member.markVersion ??= randomUUID();
      db.exec('BEGIN IMMEDIATE');
      if (changes.length) {
        const insert = db.prepare('INSERT INTO receipts(recipient,id,body) VALUES(?,?,?) ON CONFLICT(recipient,id) DO NOTHING');
        for (const [message,receipt] of changes) {
          const body = JSON.stringify(validateReceipt(receipt,id,message));
          // A duplicate succeeds only if there is already a real receipt.
          if (!insert.run(id,message,body).changes && !this.mark(id,message))
            throw Error('Missing read receipt for '+id+' / '+message);
        }
      }
      db.prepare('INSERT INTO participants(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
        .run(id,JSON.stringify(member));
      db.exec('COMMIT');
    } catch (error) {
      if (db?.isTransaction) db.exec('ROLLBACK');
      throw failure(this.file,error);
    }
    return {...member,read:new ReceiptKeys(this,id)};
  }
}
