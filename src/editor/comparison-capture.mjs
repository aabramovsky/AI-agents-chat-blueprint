import { setImmediate as pause } from 'node:timers/promises';
import { context, reader, checkSync } from './history-capture.mjs';
import { captureSelection, readEvents, verify, page, preview, selectedTurn } from './turn-view.mjs';
import { digest } from './turn-history.mjs';
import { conflict, invalid, acceptances, lineage } from './task-commands.mjs';
import { metricsFor } from './selection-totals.mjs';
import { evidence } from './comparison-cost.mjs';

function source(m, chat) {
  const project = m.project(chat.projectId), team = context(m,chat);
  const state = m.tasks.read(project,chat);
  return { data:state.data, stamp:state.stamp, team };
}

function groupTasks(data) {
  const accepted = acceptances(data), groups = new Map();
  for (const task of Object.values(data.tasks)) {
    const root = [...lineage(data.tasks,task.id)].at(-1);
    const a = task.assessment, basis = accepted.get(task.id);
    const assessment = a && { ...a, stale:(basis?.id ?? null) !== a.basis,
      events:a.events.map(e=>{
        if (!e.key) return e;
        const current=data.links[e.key]?.main?.taskId;
        return { ...e, moved:!current || !lineage(data.tasks,current).has(task.id) };
      }) };
    const item = { id:task.id, title:task.title, parent:task.parent, category:task.category, complexity:task.complexity,
      decision:task.decision, closed:task.closed, acceptance:basis, assessment };
    groups.set(task.id,{ ...item, root, children:[] });
  }
  for (const task of groups.values()) if (task.parent) groups.get(task.root).children.push(task);
  return groups;
}

function attempts(entry) {
  const repeats = [];
  for (const [seq,link] of entry.links) {
    if (link.link !== 'confirmed') continue;
    const ids = new Set(link.history.filter(h=>h.status==='sent' && h.attempt).map(h=>h.attempt));
    if (ids.size > 1) repeats.push({ seq, repeats:ids.size-1 });
  }
  return repeats;
}

// Preserve the exact input witness from the snapshot. Late receipts may append to
// the journal, but cannot change which events this report reveals.
async function collectAgent(m, job, chat, agent, data, found, account) {
  const signal = job.controller.signal;
  const j = await reader(m,chat,agent,signal,{allowAbsent:true});
  const index = j.dialogue.state, rows = index.rows;
  const member = agent.generation ?? null;
  const boundary = { agentId:agent.id, member, generation:index.generation, asOf:index.last, hash:index.hash };
  if (!rows.length) return { boundary,chat,agent,j };
  const scope = { projectId:chat.projectId,chatId:chat.id,agentId:agent.id,generation:index.generation };
  if (job.count + rows.length > 25000) invalid();
  const snapshot = captureSelection(m,job.owner,scope,member,new Map(rows.map(row=>[row.end,row.hash])),j);
  const parts = verify(snapshot,j), entries = snapshot.entries;
  const wanted = new Set();
  for (const entry of entries) {
    entry.links = structuredClone(entry.links);
    const {row,ref} = entry;
    if (row.session) wanted.add(row.session);
    wanted.add(row.start);
    wanted.add(row.end);
    entry.key = digest(ref);
    entry.fact = { metrics:metricsFor(row) };
  }
  checkSync(m,chat,agent,j,data,entries.filter(e=>!data.facts[e.key] || data.sources[e.key] === member));
  const events = readEvents(parts,j,[...wanted].sort((a,b)=>a-b));
  let seen = false, uncertain = false, session, count = 0;
  let next = events.next();
  for (const entry of entries) {
    const { row, key, number, ref } = entry;
    let begin, end;
    while (!next.done && next.value.seq <= row.end) {
      const ev = next.value;
      if (ev.type === 'session') { session = ev; seen = false; uncertain = false; }
      if (ev.seq === row.start && ev.type === 'turn-started') begin = ev.data;
      if (ev.seq === row.end && ev.type === 'turn-completed') end = ev.data;
      next = events.next();
    }
    if (!end) conflict();
    const metrics = entry.fact.metrics, provider = row.provider ?? null;
    const info = evidence(provider,end,metrics);
    const origin = session?.seq === row.session && session?.data.runId && session.data.runId === begin?.runId
      ? session.data.origin : null;
    let mode = 'unknown';
    if (info.execution === 'rejected') mode = 'rejected';
    else if (info.execution === 'started') {
      if (seen) mode = 'continued';
      else if (!uncertain && !metrics.incomplete) mode = ({new:'new',resumed:'resumed',recovered:'recovered'})[origin] ?? 'unknown';
      seen = true;
    } else uncertain = true;
    if (!data.facts[key] || data.sources[key] === member) {
      if (data.facts[key] && data.facts[key].number !== number) conflict();
      const item = { key,ref,number,member,name:agent.name,provider,metrics,info,mode,
        configured:row.configured,requested:row.requested,labels:row.models,attempts:attempts(entry),
        start:row.start,session:row.session,available:true };
      account(item);
      found.set(key,item);
      job.views.set(key,{snapshot,entry,chat,agent});
    }
    if (++count % 100 === 0) await pause(undefined,{signal});
  }
  return { boundary,snapshot,chat,agent,j };
}

export async function captureComparison(m,job,ids) {
  const {signal} = job.controller;
  const checks = [], chats = [], tasks = [], turns = [];
  const initial = ids.map(id=>{
    const chat=m.chat(id);
    return { chat,...source(m,chat) };
  });
  job.total = initial.reduce((n,c)=>n+c.chat.agents.length,0);
  let bytes = 0;
  function account(item) {
    bytes += Buffer.byteLength(JSON.stringify(item));
    if (bytes > 32*1024*1024 || ++job.count > 25000) invalid();
  }
  for (const {chat,data,stamp} of initial) {
    const found = new Map(), journals = [], groups = groupTasks(data), active = new Map();
    const analysis = new Set([...data.history,...(data.noops??[])].flatMap(op=>op.analysis?.refs.map(digest)??[]));
    for (const a of chat.agents) {
      signal.throwIfAborted();
      const check = await collectAgent(m,job,chat,a,data,found,account);
      checks.push(check);
      journals.push(check.boundary);
      active.set(a.id,check);
      job.done++;
      await pause(undefined,{signal});
    }
    const meta = { projectId:chat.projectId, chatId:chat.id, title:chat.name, project:m.project(chat.projectId).name,
      revision:data.revision, stamp,journals };
    chats.push(meta);
    for (const g of groups.values()) if (!g.parent) {
      const root={ ...g, projectId:chat.projectId,chatId:chat.id };
      account(root);
      tasks.push(root);
    }
    for (const [key,f] of Object.entries(data.facts)) if (!found.has(key)) {
      const current=active.get(f.ref.agentId);
      if (current && current.boundary.member===data.sources[key]) {
        if (current.j.active || current.j.chain) conflict();
        current.boundary.unavailable=true;
      }
      const item={ key,ref:f.ref,number:f.number,name:f.name,member:f.member,provider:f.provider,
        configured:f.configured,requested:f.requested,labels:f.models,metrics:f.metrics,mode:'unknown',attempts:[],
        available:false,info:evidence(f.provider,null,f.metrics) };
      account(item);
      found.set(key,item);
    }
    for (const [key,item] of found) {
      const link=data.links[key];
      turns.push({ ...item, link, analysis:analysis.has(key), root:link ? groups.get(link.main.taskId).root : null });
    }
    for (const key of analysis) if (!found.has(key)) (meta.unavailableAnalysis ??= []).push(key);
  }
  for (const {chat,agent,snapshot,boundary} of checks) {
    const current=await reader(m,chat,agent,signal,{allowAbsent:!snapshot});
    if (snapshot) verify(snapshot,current);
    else if (current.dialogue.state.hash !== boundary.hash ||
      boundary.unavailable && (current.active || current.chain)) conflict();
  }
  for (const c of initial) {
    const fresh = source(m,c.chat);
    if (fresh.team !== c.team || fresh.stamp !== c.stamp) conflict();
  }
  job.sources=initial.map(({chat,team})=>({chat,team}));
  return { at:new Date().toISOString(), chats,tasks,turns };
}

export async function reportTurn(m,job,key,params,image) {
  const item = job.views.get(key);
  if (!item) conflict();
  const {snapshot,entry,chat,agent} = item;
  const j=await reader(m,chat,agent,job.controller.signal);
  const parts=verify(snapshot,j);
  if (!item.view) item.view=selectedTurn(snapshot,entry,parts);
  const view=item.view;
  if (image) return preview(view,parts,Number(params.get('inputSeq')),params.get('attachmentId'));
  const cursor=params.get('cursor');
  if (cursor) {
    const pos=view.cursors.get(cursor);
    if (!pos) invalid();
    return page(view,parts,pos.section,pos.offset);
  }
  return { turnRef:view.ref, header:view.header, name:view.name, ...page(view,parts,'normal',0), ...page(view,parts,'unknown',0) };
}
