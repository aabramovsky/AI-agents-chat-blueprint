// Offline only. The original JSON pairs stay in the saved generation.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectParticipant } from '../src/core/participant-checkpoint.mjs';
import { checkReceiptSchema, createReceiptDatabase } from '../src/core/keyed-participants.mjs';

const memberFile = /^([a-z0-9][a-z0-9-]{0,31})\.json(?:\.checkpoint)?$/;
export const convertedFile = (name,active) => active ? name === 'state/receipts.sqlite'
  : name.startsWith('state/participants/') && memberFile.test(name.slice('state/participants/'.length));

// Each table has its own ordered stream. Reading both in primary key
// order also accounts for stray receipts without a matching member.
const streams = () => ({members:createHash('sha256'),marks:createHash('sha256')});
const digest = ({members,marks}) => members.digest('hex')+marks.digest('hex');
const binary = (a,b) => Buffer.compare(Buffer.from(a),Buffer.from(b));
const add = (hash,...row) => hash.update(JSON.stringify(row));

function* sourceRows(local,hash) {
  const dir = join(local,'state','participants');
  const ids = new Set();
  for (const entry of readdirSync(dir,{withFileTypes:true})) {
    const match = memberFile.exec(entry.name);
    if (!match) continue;
    if (!entry.isFile()) throw Error('Invalid participant file: '+join(dir,entry.name));
    ids.add(match[1]);
  }
  for (const id of [...ids].sort()) {
    const file = join(dir,id+'.json');
    // Use the legacy reader's choice on every pass. A receipt may already
    // be committed in the checkpoint. Do not repair either saved file.
    const {value,useSaved,saved,primary} = inspectParticipant(file,id);
    if (!value) throw Error('Participant disappeared during upgrade: '+file);
    // Clients predating bookmarks have no markVersion. Reuse the digest of
    // the selected state so verification and retries get the same version.
    value.markVersion ??= useSaved ? saved.value.sha256 : primary.hash;
    const {read,...member} = value;
    add(hash.members,id,JSON.stringify(member));
    const keys = Object.keys(read ?? {});
    // ASCII sorts directly. Legacy Unicode names need SQLite's UTF-8 order.
    keys.sort(keys.some(key=>/[^\x00-\x7f]/.test(key)) ? binary : undefined);
    for (const key of keys) add(hash.marks,id,key,JSON.stringify(read[key]));
    yield value;
  }
}

export function originalReceipts(local,copyTo) {
  const hash = streams(), rows = sourceRows(local,hash);
  const file = copyTo && join(copyTo,'state','receipts.sqlite');
  if (file && !lstatSync(file,{throwIfNoEntry:false})) {
    // Each conversation has its own journaled staging directory. A sharing
    // lock can prevent both publication and immediate deletion on Windows.
    const temporaryFile = join(copyTo,'..','receipts-pending.sqlite');
    for (const suffix of ['-wal','-shm','-journal']) {
      if (lstatSync(temporaryFile+suffix,{throwIfNoEntry:false}))
        throw Error('Unexpected SQLite sidecar: '+temporaryFile+suffix);
    }
    if (lstatSync(temporaryFile,{throwIfNoEntry:false})) {
      // Never overwrite a leftover or adopt it based on its name alone.
      for (const _ of rows) { /* Hash the currently selected source rows. */ }
      const expected = digest(hash);
      if (databaseDigest(temporaryFile) !== expected)
        throw Error('Temporary database differs from the original: '+temporaryFile);
      renameSync(temporaryFile,file);
      return expected;
    }
    createReceiptDatabase(file,rows,{temporaryFile});
  } else {
    for (const _ of rows) { /* Recompute the original digest on resume. */ }
  }
  return digest(hash);
}

export function convertedReceipts(dir) {
  return databaseDigest(join(dir,'state','receipts.sqlite'));
}

function databaseDigest(file) {
  const entry = lstatSync(file);
  if (!entry.isFile() || entry.nlink!==1 || !entry.size) throw Error('Invalid staged database: '+file);
  // The inventory rejects sidecars. This unpublished, checkpointed copy
  // must not gain new WAL files as a side effect of verification.
  const {DatabaseSync} = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(pathToFileURL(file).href+'?immutable=1',{readOnly:true,allowExtension:false});
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    checkReceiptSchema(db,file);
    const hash = streams();
    for (const {id,body} of db.prepare('SELECT id,body FROM participants ORDER BY id').iterate())
      add(hash.members,id,body);
    for (const {recipient,id,body} of db.prepare('SELECT recipient,id,body FROM receipts ORDER BY recipient,id').iterate())
      add(hash.marks,recipient,id,body);
    return digest(hash);
  } finally { db.close(); }
}
