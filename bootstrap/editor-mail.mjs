// Offline, once per managed conversation. Source and destination must not
// share writable files, even if an old process retained an open descriptor.
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fstatSync, futimesSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  linkSync, readFileSync, readSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { basename, join } from 'node:path';
import { writeAtomic } from '../src/core/atomic-file.mjs';
import { acquireOwnedLock } from '../src/core/owned-lock.mjs';
import { checkIsolated, conversationFiles, isKeyedLocal, ISOLATED_STORE, KEYED_STORE } from '../src/core/conversation-files.mjs';
import { refuseWatchers } from '../src/core/prepare-legacy-state.mjs';
import { convertedFile, convertedReceipts, originalReceipts } from './receipt-conversion.mjs';

const stat = file => lstatSync(file, {throwIfNoEntry:false});
const locks = new Set(['state/lock.d','state/bridge-import.d']);

// Include names, kinds, empty directories and lengths. Stream large packs.
// Only the legacy side has installer locks and a disposable lookup cache.
function fingerprint(git, local, {copyTo, active = false, retry = false, missingIndexes, offers, keyed = false} = {}) {
  const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(128 * 1024);
  let prefix;
  function visit(file, name, recipient) {
    const entry = lstatSync(file);
    if (entry.isDirectory()) {
      hash.update(JSON.stringify([name,'dir']));
      if (copyTo && name) stageDirectory(join(copyTo,name),retry);
      const children = readdirSync(file).sort();
      const id = /^state\/batches\/([a-z0-9][a-z0-9-]{0,31})$/.exec(name)?.[1];
      if (id && missingIndexes && !children.includes('.offered')) missingIndexes.push(id);
      for (const child of children) {
        const key = name ? name+'/'+child : child;
        if (!name && child === 'git') {
          if (git === join(local,'git')) continue; // traversed separately, first
          throw new Error('Reserved conversation path: '+join(file,child));
        }
        if (!active && key === 'cache') continue;
        if (copyTo && locks.has(key)) continue;
        if (keyed && convertedFile(key,active)) continue;
        if (keyed && /^state\/receipts\.sqlite(?:-|$)/.test(key))
          throw new Error('Unexpected database file in conversation: '+join(file,child));
        // On resume only a derived index may be extra. It is verified
        // separately, against the original batch records, before opening.
        if (child === '.offered' && offers?.has(id)) continue;
        visit(join(file,child),key,id);
      }
      return;
    }
    if (!entry.isFile() || name === 'git/objects/info/alternates' || name === 'git/commondir') {
      throw new Error('Conversation needs a self-contained local copy: '+file);
    }
    // Equal bytes do not prove that a resumed copy is independent of the original.
    if (active && entry.nlink !== 1) throw new Error('Expected an independent conversation copy at '+file);
    hash.update(JSON.stringify([name,entry.size]));
    if (offers?.has(recipient) && name.endsWith('.json')) {
      // Reuse the bytes of this verification pass. Only unsettled tokens
      // survive it, even for a mailbox with years of closed batches.
      const data = readFileSync(file);
      hash.update(data);
      let batch;
      try { batch = JSON.parse(data); }
      catch (cause) { throw new Error('Unreadable conversation batch: '+file,{cause}); }
      if (batch?.state === 'offered') {
        if (batch.participant !== recipient || !/^[a-z0-9]+$/.test(batch.token) || basename(name) !== batch.token+'.json') {
          throw new Error('Mismatched conversation batch: '+file);
        }
        offers.get(recipient).push({token:batch.token,createdAt:batch.createdAt});
      }
      return;
    }
    // wait distinguishes a current turn from a stale busy marker by age.
    const busy = /^adapters\/[^/]+\/busy$/.test(name);
    if (busy) hash.update(JSON.stringify(['mtime',Math.round(entry.mtimeMs)]));
    const output = copyTo && join(copyTo,name);
    const prior = retry && output && stat(output);
    if (prior && (!prior.isFile() || prior.nlink !== 1 || prior.size > entry.size)) {
      throw new Error('Unexpected staged conversation file: '+output);
    }
    const fd = openSync(file,'r');
    let dest;
    try {
      // A short copy stays in the registered stage. Compare the entire
      // prefix before extending it, without truncating or unlinking it.
      // Keep read-only Git objects writable until their copy is complete.
      if (output && !prior) dest = openSync(output,'wx',(entry.mode & 0o777) | 0o200);
      // The final write can succeed just before futimes or chmod fails.
      // Verify the existing bytes in that case too, then retry the metadata.
      if (prior && (prior.size < entry.size
          || (busy && Math.round(prior.mtimeMs) !== Math.round(entry.mtimeMs))
          || (!(entry.mode & 0o200) && (prior.mode & 0o200)))) {
        dest = openSync(output,'r+');
        const opened = fstatSync(dest);
        if (opened.dev !== prior.dev || opened.ino !== prior.ino || opened.size !== prior.size || opened.nlink !== 1) {
          throw new Error('Unexpected staged conversation file: '+output);
        }
        prefix ??= Buffer.allocUnsafe(buffer.length);
      }
      let count, total = 0;
      while ((count = readSync(fd,buffer)) > 0) {
        hash.update(buffer.subarray(0,count));
        if (dest !== undefined) {
          let offset = 0;
          if (prior && total < prior.size) {
            offset = Math.min(count,prior.size-total);
            if (readSync(dest,prefix,0,offset) !== offset || !prefix.subarray(0,offset).equals(buffer.subarray(0,offset))) {
              throw new Error('Unexpected staged conversation file: '+output);
            }
          }
          while (offset < count) {
            const written = writeSync(dest,buffer,offset,count-offset);
            if (!written) throw new Error('Could not finish copying '+file);
            offset += written;
          }
        }
        total += count;
      }
      if (total !== entry.size) throw new Error('Conversation changed during copy: '+file);
      if (busy && dest !== undefined) futimesSync(dest,entry.atime,new Date(Math.round(entry.mtimeMs)));
      if (dest !== undefined && !(entry.mode & 0o200)) chmodSync(output,entry.mode & 0o777);
    } finally {
      try { if (dest !== undefined) closeSync(dest); }
      finally { closeSync(fd); }
    }
  }
  visit(git,'git');
  visit(local,'');
  if (keyed) hash.update(active ? convertedReceipts(local) : originalReceipts(local,copyTo));
  return hash.digest('hex');
}

function checkCopy(dir, record, published) {
  checkIsolated(dir);
  if (published) verifyUnlocked(dir,true);
  const offers = new Map();
  for (const id of record.missingIndexes ?? []) {
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) throw new Error('Invalid mailbox in transition: '+dir);
    offers.set(id,[]);
  }
  if (fingerprint(join(dir,'git'),dir,{active:true,offers,keyed:record.layout===3}) !== record.digest) {
    throw new Error('Conversation copy differs from the saved version: '+dir);
  }
  const additions = new Map();
  for (const [id,open] of offers) {
    const file = join(dir,'state/batches',id,'.offered');
    const tokens = open.sort((a,b)=>a.createdAt < b.createdAt ? -1 : Number(a.createdAt > b.createdAt)).map(b=>b.token);
    const bytes = JSON.stringify(tokens)+'\n';
    const entry = stat(file);
    if (entry && (!entry.isFile() || readFileSync(file,'utf8') !== bytes)) {
      throw new Error('Unexpected conversation batch index: '+file);
    }
    if (!entry || entry.nlink > 1) additions.set(file,{bytes,detach:Boolean(entry)});
  }
  return additions;
}

// A release error can leave an installer lock in the old generation or
// in the published one. Use ordinary owner checks before comparing bytes.
// A private, unpublished copy must never contain lock directories.
function verifyUnlocked(dir, resume) {
  if (!stat(dir)?.isDirectory() || !stat(join(dir,'state'))?.isDirectory()) {
    throw new Error('Missing conversation state at '+dir);
  }
  refuseWatchers(null,dir);
  for (const lock of locks) {
    const file = join(dir,lock);
    if (!stat(file)) continue;
    const occupied = () => new Error('Conversation lock is occupied: '+file);
    if (!resume) throw occupied();
    const held = acquireOwnedLock(file,{waitMs:0,busy:occupied});
    const result = held.release();
    if (!result.released) throw result.error;
    if (stat(file)) throw occupied();
  }
}

// The Editor and both state locks are still held. No opening/repair API
// may run on the copy until the raw files have been compared.
function stageDirectory(dir, retry) {
  const entry = retry && stat(dir);
  if (!entry) mkdirSync(dir,{mode:0o700});
  else if (!entry.isDirectory()) throw new Error('Unexpected staging path: '+dir);
}

function stagePath(root,id,record) {
  if (!id || record?.id !== id || !/^\.v1-[a-zA-Z0-9]{6}$/.test(record.folder)) {
    throw new Error('Invalid Editor mail record for '+root);
  }
  const backup = join(root,record.folder);
  if (!stat(backup)?.isDirectory()) throw new Error('Missing conversation backup at '+backup);
  return backup;
}

// Test publication in the actual destination before closing any launcher.
// Different chats may have different mount points or directory permissions.
export function checkMailLinks(roots, layout = 2) {
  for (const {root} of roots) {
    checkDestination(root,layout);
    const probe = join(root,'.link-'+randomBytes(8).toString('hex'));
    try {
      const fd = openSync(probe,'wx',0o600);
      try {
        closeSync(fd);
        linkSync(probe,probe+'.tmp');
        unlinkSync(probe+'.tmp');
      } finally { unlinkSync(probe); }
    } catch (cause) {
      throw Object.assign(new Error(`Cannot test hard links in ${root}. Check write access and hard link support. ${cause.message}`,{cause}),
        {code:cause.code});
    }
  }
}

export function mailLayoutOf(root) {
  const {localDir,isolated} = conversationFiles(root);
  return isKeyedLocal(localDir) ? 3 : isolated ? 2 : 1;
}

function checkDestination(root,layout) {
  const from = mailLayoutOf(root);
  if (from===layout) return false;
  if (from>layout || stat(join(root,layout===3 ? '.mail-v3' : '.mail')))
    throw new Error('Conversation destination is occupied: '+root);
  return true;
}

export function reserveEditorMail(roots, layout = 2) {
  const pending = roots.map(({root})=>checkDestination(root,layout));
  return roots.map(({root,id},i)=>pending[i] ? {id,folder:basename(mkdtempSync(join(root,'.v1-')))} : null);
}

export function prepareEditorMail(roots, stages, layout = 2) {
  if (stages === undefined) stages = reserveEditorMail(roots,layout);
  if (!Array.isArray(stages) || stages.length !== roots.length) throw new Error('Invalid Editor mail staging plan');
  return roots.map(({root,id},i) => {
    const {gitDir,localDir,isolated} = conversationFiles(root);
    const keyed = layout===3;
    if (stages[i] === null && mailLayoutOf(root)===layout) return null;
    const backup = stagePath(root,id,stages[i]);
    if (isolated && (!keyed || isKeyedLocal(localDir)) || stat(join(root,keyed ? '.mail-v3' : '.mail'))
        || stat(join(backup,'g')) || stat(join(backup,'l'))) {
      throw new Error('Unexpected conversation destination at '+root);
    }
    const next = join(backup,'n');
    const retry = Boolean(stat(next));
    stageDirectory(next,retry);
    const missingIndexes = [];
    const digest = fingerprint(gitDir,localDir,{copyTo:next,retry,missingIndexes,keyed});
    checkIsolated(next);
    return {id,folder:basename(backup),digest,missingIndexes,...(keyed && {layout,from:isolated ? 2 : 1})};
  });
}

// Publish only a fully written file. A hard link, unlike rename, cannot
// overwrite a path that another process just created. Both names are local.
function publishNew(file, bytes, {beforePublish,temporaryDirectory} = {}) {
  writeAtomic(file,bytes,{mode:0o600,temporaryDirectory,rename(temporary) {
    beforePublish?.();
    linkSync(temporary,file);
    unlinkSync(temporary);
  }});
}

function retire(file, saved, afterMove, marker = ISOLATED_STORE) {
  const original = stat(saved);
  if (!original) {
    // Write and flush the marker before vacating the name. A failed write
    // (including ENOSPC) therefore leaves the original in its old location.
    publishNew(file,marker,{beforePublish() {
      if (!stat(file)?.isDirectory()) throw new Error('Expected original conversation at '+file);
      renameSync(file,saved);
    }});
    return afterMove?.(file);
  }
  if (!original.isDirectory()) throw new Error('Missing original conversation at '+saved);
  const entry = stat(file);
  if (!entry) publishNew(file,marker);
  else if (!entry.isFile() || readFileSync(file,'utf8') !== marker) {
    throw new Error('A previous conversation path is occupied: '+file);
  }
}

// The selection is still closed by the installer journal and the Editor
// lock. Only paths below the freshly verified descriptor roots are used.
export function finishEditorMail(roots, records, hooks, resume, layout = 2) {
  if (!Array.isArray(records) || records.length !== roots.length) throw new Error('Invalid Editor mail transition');
  for (const [i,{root,id}] of roots.entries()) {
    const record = records[i];
    if (record === null) {
      if (mailLayoutOf(root)!==layout) throw new Error('Expected isolated conversation at '+root);
      continue;
    }
    const keyed = layout===3, nested = keyed && record.from===2;
    if ((record.layout ?? 2)!==layout || (keyed && ![1,2].includes(record.from)))
      throw new Error('Invalid conversation layout in transition: '+root);
    const backup = stagePath(root,id,record), next = join(backup,'n'), live = join(root,keyed ? '.mail-v3' : '.mail');
    if (!/^[0-9a-f]{64}$/.test(record.digest)) throw new Error('Invalid Editor mail record for '+root);
    const local = join(backup,'l'), git = nested ? join(local,'git') : join(backup,'g');
    const pending = stat(next);
    if (pending ? stat(live) : !resume) throw new Error('Changed conversation destination at '+root);
    const destination = pending ? next : live;
    const additions = checkCopy(destination,record,!pending);
    const prior = join(root,nested ? '.mail' : '.local'), store = join(root,'store.git');
    const marker = keyed ? KEYED_STORE : ISOLATED_STORE;
    if (!stat(local)) verifyUnlocked(prior,resume);
    // Legacy init always needs .local, even when adopting a remote. Close
    // that path while the original store.git still identifies this chat.
    retire(prior,local,hooks.afterMailMove,marker);
    if (!nested) retire(store,git,hooks.afterMailMove,marker);
    if (fingerprint(git,local,{keyed}) !== record.digest) {
      throw new Error('Conversation changed during transition. Inspect the preserved files at '+backup);
    }
    // Keep scratch names outside the verified tree. If link succeeded but
    // cleanup failed, detach the verified derived index before activation.
    // Never search for, or delete, other files matching a temporary name.
    for (const [file,{bytes,detach}] of additions) {
      if (detach) writeAtomic(file,bytes,{mode:0o600,temporaryDirectory:backup});
      else publishNew(file,bytes,{temporaryDirectory:backup});
    }
    if (pending) renameSync(next,live);
    if (nested) {
      const old = stat(store)?.isFile() && readFileSync(store,'utf8');
      if (old===ISOLATED_STORE) writeAtomic(store,KEYED_STORE,{mode:0o600});
      else if (old!==KEYED_STORE) throw new Error('Unexpected conversation marker: '+store);
    }
    if (mailLayoutOf(root)!==layout) throw new Error('Wrong conversation layout: '+root);
    hooks.afterMailSwitch?.(root);
  }
}
