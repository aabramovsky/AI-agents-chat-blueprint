// All locations are derived here from the open Editor. Keys sent to the
// browser identify observations, never filenames supplied by a client.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { lstatSync, openSync, fstatSync, readFileSync, closeSync, readdirSync } from 'node:fs';
import { setImmediate as pause } from 'node:timers/promises';
import { classifyHome, REMOVED, editorError } from './layout.mjs';
import { descriptorProblem } from './storage.mjs';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const fingerprint = value => hash(JSON.stringify(value));
export const validId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(id);
export const date = s => typeof s === 'string' && Number.isFinite(Date.parse(s));
export const check = ok => { if (!ok) throw editorError('conflict','errors.turn.changed'); };
const stat = file => lstatSync(file,{ bigint:true, throwIfNoEntry:false });
const stamp = s => !s ? null : [s.dev,s.ino,...(s.isDirectory() ? [] : [s.size,s.mtimeNs,s.ctimeNs,s.nlink])].join('/');
export const seal = data => ({ data, checksum:fingerprint(data) });
export function unseal(value) {
  check(value?.data?.version === 1 && value.checksum === fingerprint(value.data));
  return value.data;
}

// Record absence as well as identity. Do not follow a link even in a parent.
export class Observation {
  constructor(storage) {
    this.storage = storage;
    this.root = storage.home;
    this.seen = new Map();
    this.directory(this.root);
    for (const name of ['storage.json','catalog.json']) this.file(path.join(this.root,name),true);
    this.guard();
  }
  observe(file, s) {
    const id = stamp(s);
    if (this.seen.has(file)) check(this.seen.get(file) === id);
    this.seen.set(file,id);
    return s;
  }
  directory(dir, optional = false) {
    const rel = path.relative(this.root,dir);
    check(!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..');
    let location = this.root;
    for (const name of ['',...(rel ? rel.split(path.sep) : [])]) {
      location = path.join(location,name);
      const s = this.observe(location,stat(location));
      if (!s && optional) return false;
      check(s?.isDirectory() && !s.isSymbolicLink());
    }
    return true;
  }
  file(file, optional = false) {
    if (!this.directory(path.dirname(file),optional)) return;
    const s = this.observe(file,stat(file));
    if (!s && optional) return;
    check(s?.isFile() && s.nlink === 1n);
    return s;
  }
  // Only a verified attachment receipt can cross the Editor directory boundary.
  telegramFile(file) {
    const parent = path.join(path.dirname(this.root),'Attachments');
    const dir = path.join(parent,'Telegram');
    check(path.dirname(file) === dir);
    for (const folder of [parent,dir]) check(this.observe(folder,stat(folder))?.isDirectory());
    const s = this.observe(file,stat(file));
    check(s?.isFile() && s.nlink === 1n);
  }
  bytes(file, optional = false, max = 32*1024**2) {
    const s = this.file(file,optional);
    if (!s) return null;
    check(s.size <= BigInt(max));
    const fd = openSync(file,'r');
    try {
      this.observe(file,fstatSync(fd,{bigint:true}));
      const b = readFileSync(fd);
      check(BigInt(b.length) === s.size);
      this.observe(file,fstatSync(fd,{bigint:true}));
      this.file(file);
      return b;
    } finally { closeSync(fd); }
  }
  json(file, optional = false) {
    const b = this.bytes(file,optional);
    if (!b) return null;
    const value = JSON.parse(b);
    check(value && typeof value === 'object' && !Array.isArray(value));
    return value;
  }
  guard() {
    for (const [file,id] of this.seen) check(stamp(stat(file)) === id);
    const h = classifyHome(this.root);
    check(h.state === 'ready' && h.rootId === this.storage.rootId && h.layout === this.storage.layout && h.guard === 'ok');
  }
}

function description(obs,dir,kind) {
  const name = path.basename(dir), hidden = REMOVED.exec(name);
  const bytes = obs.bytes(path.join(dir,kind+'.json'));
  const value = JSON.parse(bytes);
  check(!descriptorProblem({status:'ok',value},kind) && typeof value.id === 'string' && date(value.createdAt));
  let note = null;
  if (hidden) {
    check(hidden[1] === value.id);
    note = obs.json(path.join(dir,'removed.json'),true);
    if (note) check(note.schema === 1 && typeof note.folder === 'string' && date(note.removedAt) &&
      (!('id' in note) || note.id === value.id));
  }
  return { ...value,dir,removed:!!hidden,removedAt:note?.removedAt ?? null,note,stamp:hash(bytes) };
}

// Writer paths require unique IDs. A reader can isolate an ambiguous
// legacy address without giving either generation access to its journal.
export function members(chat, ambiguous) {
  const former = chat.formerAgents === undefined ? [] : chat.formerAgents;
  check(Array.isArray(former));
  const all = new Map();
  for (const [list,past] of [[chat.agents,false],[former,true]]) for (const a of list) {
    check(validId(a?.id) && typeof a.name === 'string' && typeof a.provider === 'string' &&
      typeof a.model === 'string' && (!past || date(a.removedAt)) &&
      (a.generation == null || typeof a.generation === 'string'));
    if (all.has(a.id) || ambiguous?.has(a.id)) {
      check(ambiguous);
      all.delete(a.id);
      ambiguous.add(a.id);
      continue;
    }
    all.set(a.id,{id:a.id,name:a.name,provider:a.provider,model:a.model,former:past,
      coordinator:typeof a.coordinator === 'boolean' ? a.coordinator : null,
      generation:a.generation ?? null,removedAt:past ? a.removedAt : null,
      ...(past && Object.hasOwn(a,'retained') && {retained:a.retained})});
  }
  return all;
}
export function resolve(obs,entry) {
  const project = description(obs,entry.project.dir,'project');
  check(!project.kind && project.stamp === entry.project.stamp && fingerprint(project.note) === fingerprint(entry.project.note));
  const chat = description(obs,entry.chat.dir,'chat');
  check(!chat.control && chat.stamp === entry.chat.stamp && fingerprint(chat.note) === fingerprint(entry.chat.note) &&
    (!chat.projectId || chat.projectId === project.id) && path.dirname(chat.dir) === path.join(project.dir,'chats'));
  chat.projectId = project.id;
  chat.store = path.join(chat.dir,chat.conversation.path);
  return { project,chat };
}

function dirs(obs,parent) {
  if (!obs.directory(parent,true)) return [];
  return readdirSync(parent,{withFileTypes:true}).filter(e => (e.isDirectory() || e.isSymbolicLink()) &&
    (!e.name.startsWith('.') || REMOVED.test(e.name))).map(e => path.join(parent,e.name));
}
const label = d => ({ id:d.id,name:d.name,removed:d.removed,removedAt:d.removedAt });
export async function catalogue(storage,signal) {
  const obs = new Observation(storage), projects = [], counts = new Map(), entries = [];
  const add = id => counts.set(id,(counts.get(id) ?? 0)+1);
  let issues = 0, count = 0;
  const step = async () => { if (++count%32 === 0) await pause(undefined,{signal}); };
  const safe = fn => { try { return fn(); } catch { issues++; return []; } };
  const read = (dir,kind) => {
    const item = description(obs,dir,kind);
    add(item.id);
    return item;
  };
  for (const dir of dirs(obs,storage.paths.projectsDir)) {
    await step();
    let project;
    try { project = read(dir,'project'); } catch { issues++; continue; }
    const chats = [];
    projects.push({project,chats});
    for (const sub of safe(() => dirs(obs,path.join(dir,'chats')))) {
      await step();
      try {
        const c = read(sub,'chat');
        check(!c.projectId || c.projectId === project.id);
        const ambiguous = new Set();
        const team = [...members(c,ambiguous).values()];
        if (ambiguous.size) issues++;
        if (!project.kind && !c.control && (c.removed || ambiguous.size || team.some(a => a.former)))
          chats.push({chat:c,team,ambiguous:[...ambiguous]});
      } catch { issues++; }
    }
  }
  for (const {project,chats} of projects) {
    if (project.kind) continue;
    if (counts.get(project.id) !== 1) { issues++; continue; }
    if (!chats.length && project.removed) entries.push({row:{project:label(project),empty:true}});
    for (const {chat,team,ambiguous} of chats) {
      if (counts.get(chat.id) !== 1) { issues++; continue; }
      const roster = team.filter(a => chat.removed || a.former).map(({id,name,removedAt,former}) => ({id,name,removedAt,former}));
      entries.push({project,chat,row:{project:label(project),chat:label(chat),members:roster,ambiguous}});
    }
  }
  const old = path.join(obs.root,'deleted-chats-history');
  for (const pd of safe(() => dirs(obs,old))) {
    const p = /(?:^| - )(p-[a-f0-9]{16})$/.exec(path.basename(pd));
    if (!p) continue;
    for (const cd of safe(() => dirs(obs,pd))) {
      await step();
      const c = /(?:^| - )(chat-[a-f0-9]{16})$/.exec(path.basename(cd));
      if (!c) continue;
      const pairs = new Map();
      for (const name of safe(() => { obs.directory(cd); return readdirSync(cd); })) {
        const part = /^(.+-[a-f0-9]{8})(\.txt|\.usage\.json)$/.exec(name);
        if (!part) continue;
        const pair = pairs.get(part[1]) ?? {};
        const file = path.join(cd,name);
        try { obs.file(file); } catch { issues++; continue; }
        pair[part[2] === '.txt' ? 'txt' : 'usage'] = file;
        pairs.set(part[1],pair);
      }
      for (const [name,legacy] of pairs) entries.push({legacy,stamp:fingerprint(Object.values(legacy).map(f => obs.seen.get(f))),
        row:{project:{id:p[1],name:path.basename(pd)},chat:{id:c[1],name:path.basename(cd)},legacy:name}});
    }
  }
  signal?.throwIfAborted();
  return {entries,issues};
}
