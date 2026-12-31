import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { isReadableId } from '../core/ids.mjs';
import { chatPaths } from './layout.mjs';
import { TurnHistory, digest } from './turn-history.mjs';
import { TokenHistory } from './token-usage.mjs';
import { ids } from './turn-view.mjs';
import { portable } from './task-commands.mjs';
import { TaskStore } from './task-store.mjs';
import { AttachmentStore, safeName } from './attachments.mjs';
import { previewableImage } from './image-info.mjs';
import { copyChunks } from './selection-files.mjs';
import { Observation, catalogue, resolve, members, hash, fingerprint, check, validId, unseal } from './retained-files.mjs';
import { inspectJournal, segment } from './retained-journal.mjs';
import { conversation } from './retained-git.mjs';

const text = s => typeof s === 'string' ? s : undefined;
const keyOf = a => fingerprint([a.id,a.name,a.provider,a.model,a.generation,a.coordinator,a.removedAt]);
const pageSize = 60;
function cleanup(obs,chat,removed) {
  if (!removed) return [];
  try {
    const record = unseal(obs.json(path.join(chat.dir,'cleanup.json')));
    check(record.retained === chat.note.retained.checksum && Array.isArray(record.results));
    return record.results.filter(r => validId(r.agent) && [r.attempted,r.confirmed,r.unconfirmed]
      .every(n=>Number.isSafeInteger(n) && n>=0) && r.confirmed <= r.attempted);
  } catch { return []; }
}

function projectTasks(obs,project,chat,removed) {
  const file = chatPaths(chat.dir).tasksFile;
  obs.file(file,true);
  const result = new TaskStore(obs.storage).read(project,chat);
  check(!removed || removed.taskStamp === result.stamp);
  return result.data;
}

function fileEntry(view,info,source) {
  const key = randomUUID();
  view.files.set(key,{...source,info});
  return {key,...info};
}

async function attachment(view,a,ref,signal) {
  const {chat,obs} = view, at = chatPaths(chat.dir);
  const fallback = {name:safeName(text(ref?.name) || 'file'),status:'unavailable'};
  try {
    check(typeof ref.id === 'string' && /^[a-f0-9-]{36}$/.test(ref.id));
    const generation = Object.hasOwn(ref,'memberGeneration') ? ref.memberGeneration : a.generation;
    check(typeof generation === 'string' && generation);
    const store = new AttachmentStore(chat.dir,a.id,{paths:{files:at.attachmentFilesDir,records:at.attachmentRecordsDir},
      editorHome:obs.storage.home,chatId:chat.id,generation,guard:()=>obs.directory(chat.dir)});
    obs.file(path.join(at.attachmentRecordsDir,'.key'));
    obs.file(path.join(at.attachmentRecordsDir,ref.id+'.json'));
    const record = store.get(ref.id);
    check(['mode','name','size','mime'].every(k=>record[k]===ref[k]));
    const info = {name:safeName(record.name),size:record.size,mode:record.mode};
    if (record.mode === 'reference') return fileEntry(view,{...info,status:'external'},{});
    if (record.source === 'telegram') obs.telegramFile(record.path);
    else obs.file(record.path);
    const observed = {};
    for await (const _ of copyChunks(store,ref,signal,observed)) { /* verified before preview */ }
    const image = record.mode === 'image';
    if (image) check(previewableImage(store.readCopy(record))?.mime === record.mime);
    return fileEntry(view,{...info,sha256:observed.sha256,status:'available',image},{store,ref,observed});
  } catch { signal.throwIfAborted(); return fileEntry(view,fallback,{}); }
}

function linkedTasks(view,a,idx,row) {
  const d = view.tasks;
  if (!d) return [];
  const key = digest(ids(view.chat,a,idx,row));
  if (d.sources[key] !== a.generation) return [];
  return portable(d,key).map(({taskId,role,stage,primary})=>({
    taskId,title:d.tasks[taskId]?.title,role,stage,primary
  }));
}

// Before structured batch receipts the only copy may be the inline
// notification. Recognise the Core envelope, never the read-command form.
// A quoted envelope or an unknown footer must not expose a launcher.
function inlineMessage(value,recipient) {
  if (typeof value !== 'string') return null;
  const raw = value.replaceAll('\r\n','\n');
  const start = raw.indexOf('\n\n');
  // i18n-exempt-start
  const heading = /^\[agents-chat\] Участнику ([a-z0-9-]+) пришли сообщения агентского чата: ([1-9]\d*)(?: \(ещё в очереди — \d+\))?\. Они приведены ниже целиком\. [^\n]+$/.exec(raw.slice(0,start));
  if (!heading || heading[1] !== recipient) return null;
  const note = '[agents-chat] Ни одно из этих сообщений не помечено «нужен ответ»: отвечать на них не обязательно.';
  const reply = '[agents-chat] Ответить на запрос (адресат, тема и связь с запросом подставятся сами):';
  const hint = '  Длинный ответ: --body-file <путь к файлу>. Новое сообщение не в ответ: команда send.';
  // i18n-exempt-end
  // Only the complete suffix is a footer. Ordinary [agents-chat] paragraphs
  // and section labels belong to the author, including in multi-message batches.
  const lines = raw.slice(start+2).trimEnd().split('\n');
  const last = lines.pop();
  if (last === hint) {
    const command = lines.pop();
    if (!command?.includes(' reply ') || lines.pop() !== reply) return null;
  } else if (last !== note) return null;
  if (lines.pop() !== '') return null;

  const count = Number(heading[2]), blocks = [];
  for (let i=0;i<lines.length;i++) {
    if (i && lines[i-1] !== '') continue;
    if (lines[i] === reply && lines[i+1]?.includes(' reply ')) return null;
    const ordinal = /^=== ([1-9]\d*)\/([1-9]\d*)  (.+)$/.exec(lines[i]);
    if (!ordinal || !isReadableId(ordinal[3])) continue;
    const from = /^from: ([a-z0-9-]+) · to: .+ · thread: .+ · type: .+ · needs-reply: (true|false)(?: · urgent)?$/.exec(lines[i+1]);
    if (!from) continue;
    let blank = i+2;
    while (blank < lines.length && /^(?:in-reply-to: |closes: |attachments: |\()/.test(lines[blank])) blank++;
    if (lines[blank] !== '') continue;
    // An extra, repeated or out-of-order complete header is ambiguous.
    if ((!blocks.length && i !== 0) || Number(ordinal[1]) !== blocks.length+1 || Number(ordinal[2]) !== count)
      return null;
    blocks.push({start:i,body:blank+1,from:from[1]});
    i = blank;
  }
  if (blocks.length !== count) return null;
  return blocks.map((block,i)=>{
    const end = i+1 < count ? blocks[i+1].start-1 : lines.length;
    const body = lines.slice(block.body,end).join('\n');
    return count === 1 ? body : block.from+'\n'+body;
  }).join('\n\n');
}

// Keep only metadata, not private prompts, tool payloads or entire journals.
// Re-read a verified part when its page (or the explicit copy) is requested.
async function indexMember(view,a,proof,signal) {
  const {obs,chat} = view;
  const history = new TurnHistory(), usage = new TokenHistory(), annotations = new Map();
  const tasks = [], targets = new Map();
  let incompleteInput = false;
  const bounds = await inspectJournal(obs,chat,a,proof,signal,async records=>{
    for (const e of records) {
      history.add(e);
      if (e.type === 'input' && e.data?.source === 'chat' && !e.data.batch &&
          inlineMessage(e.data.text,a.id) === null) incompleteInput = true;
      const done = usage.add(e);
      if (done) {
        const row = history.state.rows.at(-1), links = linkedTasks(view,a,history.state,row);
        annotations.set(e.seq,{turn:done.number,usage:row.usage,cost:row.cost,links});
        for (const link of links) tasks.push({...link,turn:done.number});
      }
      if (e.type === 'input' && e.data?.source === 'owner' && Array.isArray(e.data.attachments)) {
        const files = [];
        for (const f of e.data.attachments) files.push(await attachment(view,a,f,signal));
        annotations.set(e.seq,{files});
      }
    }
  });
  for (const i of history.team) {
    const b = i.batch;
    const accepted = i.history.filter(h => h.status === 'accepted' && h.key && h.attempt);
    const h = accepted[0];
    if (!h || accepted.some(v=>v.key !== h.key) || !b.inline || b.member !== a.generation ||
      (b.claude && (i.executing?.key !== h.key || i.executing?.attempt !== h.attempt))) continue;
    for (const ref of b.offered) targets.set(ref.id,{sha256:ref.sha256,recipient:b.recipient});
  }
  return {bounds,annotations,targets,tasks,incompleteInput,summary:usage.summary()};
}

function project(e,annotation,recipient) {
  const d = e.data ?? {};
  const row = {seq:e.seq,at:text(e.at),type:e.type,...annotation};
  if (e.type === 'input') {
    row.source = d.source;
    if (d.source === 'owner' || (d.source === 'system' && d.systemKind === 'initial-prompt')) row.text = text(d.text);
    else if (d.source === 'chat' && !d.batch) {
      const message = inlineMessage(d.text,recipient);
      if (message === null) row.hidden = true;
      else row.text = message;
    } else row.hidden = true;
  } else if (e.type === 'text' && d.done !== false) {
    row.text = text(d.text ?? d.delta); row.channel = text(d.channel);
  } else if (e.type === 'turn-completed') {
    row.outcome = text(d.outcome); row.model = text(d.model);
  } else if (['tool','approval','input-status'].includes(e.type)) row.status = text(d.status);
  return row;
}

export function events(view,member,s) {
  return segment(view.obs,view.chat,member.agent,s).map(e=>project(e,member.annotations.get(e.seq),member.agent.id));
}

function addLegacy(view,entry) {
  const {obs} = view;
  const {project,chat} = entry.row;
  const pages = [];
  let invalid = false;
  for (const [kind,file] of Object.entries(entry.legacy)) {
    const bytes = obs.bytes(file,false,128*1024**2);
    const value = bytes.toString('utf8');
    if (kind === 'usage') {
      try {
        const d = JSON.parse(value);
        check(d.projectId === project.id && d.chatId === chat.id && validId(d.agentId) &&
          (entry.row.legacy.endsWith(' - '+d.agentId+'-'+entry.row.legacy.slice(-8)) ||
          entry.row.legacy === d.agentId+'-'+entry.row.legacy.slice(-8)));
      } catch { invalid = true; }
    }
    for (let i=0;i<value.length;) {
      let end = Math.min(i+65536,value.length);
      if (end<value.length && /[\ud800-\udbff]/.test(value[end-1])) end--;
      pages.push({type:kind,text:value.slice(i,end)});
      i=end;
    }
  }
  check(fingerprint(Object.values(entry.legacy).map(f=>obs.seen.get(f))) === entry.stamp);
  view.tabs.push({rows:pages,key:randomUUID(),kind:'legacy',invalid});
}

function describe(view) {
  const {entry,issues,tabs,copyable,taskRevision} = view;
  return {...entry.row,issues,taskRevision,copyable,
    tabs:tabs.map(({key,kind,info,invalid})=>({key,kind,info,invalid}))};
}

export async function openView(manager,entry,memberId,signal) {
  if (entry.chat) {
    const fresh = await catalogue(manager.storage,signal);
    const source = fresh.entries.find(i=>i.chat?.id === entry.chat.id);
    check(source && source.chat.dir === entry.chat.dir && source.project.id === entry.project.id);
  }
  const obs = new Observation(manager.storage);
  const view = {obs,entry,tabs:[],issues:[],files:new Map(),copyable:false,at:new Date().toISOString()};
  const {tabs,issues} = view;
  if (entry.legacy) {
    check(!memberId);
    addLegacy(view,entry);
  } else {
    const {project,chat} = resolve(obs,entry);
    check(!manager.runtime.get(chat.id)?.unsettled);
    Object.assign(view,{chat,project});
    const ambiguous = new Set();
    const team = members(chat,ambiguous);
    if (!memberId && ambiguous.size) issues.push('ambiguous');
    const proof = chat.note?.retained;
    const retired = chat.note && Object.hasOwn(chat.note,'retained') ? unseal(proof) : null;
    const journals = new Map();
    if (retired) {
      check(retired.projectId === project.id && retired.chatId === chat.id && retired.descriptor === chat.stamp);
      for (const {id,journal} of retired.journals) {
        check(validId(id) && !journals.has(id));
        journals.set(id,journal);
        if (!ambiguous.has(id) && !team.has(id)) team.set(id,{id,name:id,former:false,generation:null});
      }
    } else if (chat.removed) {
      issues.push('legacy');
      const dir = chatPaths(chat.dir).journalDir;
      if (obs.directory(dir,true)) for (const name of readdirSync(dir)) {
        const id = /^([a-z0-9-]+)\.(?:ndjson|parts|chain)$/.exec(name)?.[1];
        if (validId(id) && !ambiguous.has(id) && !team.has(id)) team.set(id,{id,name:id,former:false,generation:null});
      }
    }
    const records = cleanup(obs,chat,retired);
    try {
      view.tasks = projectTasks(obs,project,chat,retired);
      view.taskRevision = view.tasks.revision;
    } catch { issues.push('tasks'); }
    const selected = memberId && team.get(memberId);
    check(memberId ? selected && (selected.former || chat.removed) : chat.removed);
    let point = retired?.point;
    const targets = memberId ? new Map() : null;
    for (const a of selected ? [selected] : team.values()) {
      const {id,name,provider,model,coordinator,former,removedAt} = a;
      const record = records.find(r=>r.agent===id);
      const info = {id,name,provider,model,coordinator,former,removedAt,
        cleanup:!chat.removed ? 'kept' : !record ? 'unknown' : record.unconfirmed ? 'unconfirmed' : record.confirmed ? 'confirmed' : 'unknown'};
      const prior = new Set(view.files.keys());
      const tab = {key:randomUUID(),kind:'member',agent:a,info};
      try {
        let proof = journals.get(id);
        if (retired) check(proof);
        if (Object.hasOwn(a,'retained')) {
          const saved = unseal(a.retained);
          check(saved.member === keyOf(a) && saved.journal && (!retired || proof.checksum === saved.journal.checksum));
          if (selected) point = saved.point;
          proof = saved.journal;
        }
        const data = await indexMember(view,a,proof,signal);
        Object.assign(tab,data);
        if (data.incompleteInput && !issues.includes('incompleteInput')) issues.push('incompleteInput');
        const {last,expected,status,legacy} = data.bounds;
        Object.assign(info,{last,expected,status,legacy:legacy || (former && !a.retained),
          summary:status === 'ok' || status === 'partial' ? data.summary : null,tasks:data.tasks});
        if (targets) for (const [k,v] of data.targets) targets.set(k,v);
      } catch {
        signal.throwIfAborted();
        for (const key of view.files.keys()) if (!prior.has(key)) view.files.delete(key);
        info.status='unavailable';
      }
      tabs.push(tab);
    }
    delete view.tasks;
    if (!targets || targets.size) {
      try {
        if (retired || selected?.retained) check(point);
        const result = await conversation(obs,chat,point,targets,signal);
        if (targets) check(result.messages.length === targets.size);
        view.point = result.point;
        for (const msg of result.messages) msg.files = msg.files.map(f=>fileEntry(view,
          {name:safeName(f.name),size:f.size,mode:'copy',status:'available',sha256:f.sha,image:f.image},{git:f}));
        tabs.push({key:randomUUID(),kind:'conversation',rows:result.messages});
      } catch { signal.throwIfAborted(); issues.push('conversation'); }
    }
    view.copyable = !issues.some(i=>i!=='legacy') &&
      tabs.every(t=>!t.info || ['ok','empty'].includes(t.info.status));
  }
  obs.guard();
  view.details = describe(view);
  return view;
}

export function page(view,tab,start) {
  view.obs.guard();
  const rows = [];
  if (tab.rows) {
    const size = tab.kind === 'legacy' ? 1 : pageSize;
    rows.push(...tab.rows.slice(start,start+size));
    return {rows,next:start+rows.length < tab.rows.length ? start+rows.length : null};
  }
  if (!tab.bounds) return {rows,next:null};
  const {segments,last} = tab.bounds;
  for (const s of segments) {
    if (s.last <= start) continue;
    for (const row of events(view,tab,s)) {
      if (row.seq > start) rows.push(row);
      if (rows.length >= pageSize) break;
    }
    if (rows.length >= pageSize) break;
  }
  view.obs.guard();
  return {rows,next:start+rows.length < last ? start+rows.length : null};
}

export async function preview(view,key,signal) {
  view.obs.guard();
  const item = view.files.get(key);
  check(item?.info.image);
  const bytes = item.git
    ? Buffer.from((await conversation(view.obs,view.chat,view.point,null,signal,item.git)).bytes)
    : item.store.readCopy(item.store.get(item.ref.id));
  check(hash(bytes) === item.info.sha256);
  view.obs.guard();
  const mime = previewableImage(bytes)?.mime;
  check(mime);
  return {bytes,mime};
}

export async function* chunks(view,item,signal) {
  if (item.git) {
    const {bytes} = await conversation(view.obs,view.chat,view.point,null,signal,item.git);
    yield Buffer.from(bytes);
  } else {
    const current = {};
    yield* copyChunks(item.store,item.ref,signal,current);
    check(current.sha256 === item.observed.sha256 && current.stamp === item.observed.stamp);
  }
}
