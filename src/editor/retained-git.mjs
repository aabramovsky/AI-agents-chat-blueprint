import { conversationFiles } from '../core/conversation-files.mjs';
import path from 'node:path';
import { readdirSync, lstatSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Worker, workerData, parentPort, isMainThread } from 'node:worker_threads';
import { Store, BRANCH, MAX_ATTACHMENT_BYTES } from '../core/store.mjs';
import { readBinding, normalizeSnapshot, participantIdentity } from '../core/identity.mjs';
import { isReadableId, parseId, ATTACHMENT_NAME_RE } from '../core/ids.mjs';
import { parseMessage } from '../core/format.mjs';
import { buildIndex, recipientsOf } from '../core/views.mjs';
import { previewableImage } from './image-info.mjs';
import { bindingStamp } from './history-git.mjs';
import { Observation, check, hash } from './retained-files.mjs';

const oid = s => typeof s === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);

// Reject redirects before even asking Git to resolve a commit. Check only
// Git's object/ref namespace, never descend into a user's working folder.
export function localRepository(obs,root) {
  const {gitDir:dir, localDir} = conversationFiles(root);
  obs.file(path.join(localDir,'bridge.json'),true);
  obs.directory(dir);
  const at = file => path.join(dir,file);
  for (const name of ['commondir','config.worktree','info/grafts','objects/info/alternates',
    'objects/info/http-alternates','shallow']) check(!obs.file(at(name),true));
  const config = obs.bytes(at('config'),false,128*1024).toString('utf8');
  for (const line of config.split(/\r?\n/)) {
    const v = line.trim();
    if (!v || /^[;#]/.test(v)) continue;
    check(!v.endsWith('\\') && (/^\[(core|extensions)\]$/i.test(v) ||
      /^(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|symlinks|precomposeunicode|objectformat|longpaths)\s*=\s*(true|false|[01]|sha1|sha256)$/i.test(v)));
  }
  check(obs.bytes(at('HEAD')).toString().trim() === 'ref: '+BRANCH);
  obs.file(at('packed-refs'),true);
  const tree = (folder,depth,objects) => {
    check(depth < 10);
    obs.directory(folder);
    for (const e of readdirSync(folder,{withFileTypes:true})) {
      const f = path.join(folder,e.name);
      check(!e.isSymbolicLink() && !e.name.endsWith('.promisor'));
      if (e.isDirectory()) tree(f,depth+1,objects);
      else {
        const s = lstatSync(f,{bigint:true});
        if (objects) obs.observe(f,s);
        check(s.isFile() && s.nlink === 1n);
      }
    }
  };
  for (const item of ['objects','refs']) tree(at(item),0,item==='objects');
  return dir;
}

export function readOnly(obs,root) {
  const env = { GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_NO_REPLACE_OBJECTS:'1', GIT_NO_LAZY_FETCH:'1', GIT_ALLOW_PROTOCOL:'', GIT_TERMINAL_PROMPT:'0',
    GIT_OPTIONAL_LOCKS:'0', LC_ALL:'C' };
  for (const k of ['PATH','SystemRoot','WINDIR','TEMP','TMP','TMPDIR']) if (process.env[k]) env[k]=process.env[k];
  const readGit = (dir,args,options={}) => {
    check(['rev-parse','cat-file','ls-tree','merge-base'].includes(args[0]) && dir === localRepository(obs,root));
    const result = spawnSync('git',['--no-replace-objects','-c','core.hooksPath=','-c','protocol.allow=never',
      '--git-dir='+dir,...args],{env,windowsHide:true,timeout:20000,input:options.input,maxBuffer:128*1024**2});
    check(result.status === 0 && !result.error);
    return {status:0,stdout:options.raw ? result.stdout : result.stdout.toString('utf8')};
  };
  return new Store(conversationFiles(root).gitDir,{readGit});
}

function readTree(obs,{root,id,point,targets,file}) {
  const store = readOnly(obs,root);
  const binding = bindingStamp(root);
  const head = point ? point.head : store.head();
  check(oid(head) && (!point || binding.stamp === point.stamp) && store.chatInfoAt(head)?.chat_id === id);
  const context = {head,stamp:binding.stamp,revision:binding.revision};
  const read = (id,name,sha) => {
    check(isReadableId(id) && ATTACHMENT_NAME_RE.test(name));
    const bytes = store.readAttachment(id,name,head);
    check(bytes && bytes.length <= MAX_ATTACHMENT_BYTES && hash(bytes) === sha);
    return bytes;
  };
  if (file) return {bytes:read(file.id,file.name,file.sha)};
  const tree = store.listMessages(head);
  const originals = [];
  for (let i=0;i<tree.length;i+=64) {
    const slice = tree.slice(i,i+64), bodies = store.readBlobs(slice.map(m=>m.blob));
    for (const {id,blob} of slice) {
      const bytes = bodies.get(blob);
      check(bytes && isReadableId(id));
      const p = parseMessage(bytes);
      if (p.valid) originals.push({id,fields:p.fields,valid:true,sha:hash(bytes),body:p.body});
    }
  }
  const b = readBinding(store);
  if (b) check(oid(b.boundaryCommit));
  const mapped = normalizeSnapshot({root,store,boundaryCache:new Map()},head,originals,b);
  const index = buildIndex(mapped), messages = [];
  for (const [i,m] of mapped.entries()) {
    const f = m.fields;
    if (f.type === 'participant') continue;
    const to = recipientsOf(m,index);
    if (targets) {
      const a = targets.get(m.id);
      if (!a || a.sha256 !== m.sha || parseId(m.id)?.from !== originals[i].fields.from ||
          !(to.includes(a.recipient) || (b && f !== originals[i].fields &&
            to.some(who=>participantIdentity(b,who).localAgentId === a.recipient)))) continue;
    }
    const files = [];
    for (const a of f.attachments ?? []) {
      const bytes = read(m.id,a.name,a.sha256);
      files.push({id:m.id,name:a.name,sha:a.sha256,size:bytes.length,image:!!previewableImage(bytes)});
    }
    messages.push({id:m.id,at:f.createdAt,from:f.from,to,thread:f.thread,type:f.type,text:m.body,files});
  }
  return {point:context,messages};
}

// A private, short-lived worker isolates the potentially long Git walk and
// its caches. No chat link, adapter or session is opened.
if (!isMainThread && workerData?.retainedGit) {
  try {
    const obs = new Observation(workerData.storage);
    const result = readTree(obs,workerData);
    obs.guard();
    parentPort.postMessage({result,seen:obs.seen});
  } catch { parentPort.postMessage(null); }
}

export async function conversation(obs,chat,point,targets,signal,file) {
  signal.throwIfAborted();
  const {home,rootId,layout} = obs.storage;
  const worker = new Worker(new URL(import.meta.url),{workerData:{
    retainedGit:true,storage:{home,rootId,layout},root:chat.store,id:chat.id,point,targets,file
  }});
  const cancel = () => { void worker.terminate(); };
  signal.addEventListener('abort',cancel,{once:true});
  try {
    const msg = await new Promise((resolve,reject) => {
      worker.once('message',resolve);
      worker.once('error',reject);
      worker.once('exit',()=>resolve(null));
    });
    check(msg);
    for (const [f,s] of msg.seen) {
      if (obs.seen.has(f)) check(obs.seen.get(f) === s);
      obs.seen.set(f,s);
    }
    obs.guard();
    return msg.result;
  } finally { signal.removeEventListener('abort',cancel); await worker.terminate(); }
}
