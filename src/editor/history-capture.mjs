import { conversationFiles } from '../core/conversation-files.mjs';
import path from 'node:path';
import { lstatSync } from 'node:fs';
import { setImmediate as pause } from 'node:timers/promises';
import { Journal } from './journal.mjs';
import { inspect, verify, captureSelection, ids, portableTurn, projected } from './turn-view.mjs';
import { digest } from './turn-history.mjs';
import { memberKey } from './task-progress.mjs';
import { metricsFor } from './selection-totals.mjs';
import { summary, conflict, invalid, fields } from './task-commands.mjs';
import { chatPaths, editorError, readJsonFile } from './layout.mjs';
import { ChatWorker } from './chat-bridge.mjs';
import { addressed, resolveMessages, trackInputs } from './team-links.mjs';
import { bindingStamp } from './history-git.mjs';
import { withVerifiedRef } from '../core/git.mjs';
import { BRANCH } from '../core/store.mjs';
import { acquireOwnedLock } from '../core/owned-lock.mjs';
import { excerpt, large, original } from './history-format.mjs';

const live = (m,chat,a) => m.storage.journals.get(chat.id + '/' + a.id);
const stable = (m,agent,ref) => digest([m.storage.rootId,agent.generation ?? null,ref]);
const display = (data,k) => {
  const l = data.links[k];
  return l ? [l.main,...l.others].map(a => ({ ...a, title:data.tasks[a.taskId].title })) : [];
};
export function context(m,chat) {
  const project = m.project(chat.projectId), runtime = m.chatRuntime(chat.id);
  if (m.closed || m.closing || chat.control || m.chat(chat.id) !== chat || runtime.removing ||
      runtime.membershipTask || m.removing.has(project.id) || m.progress.failures.has(chat.id)) conflict();
  m.storage.inspectChat(project,chat);
  const desc = readJsonFile(chatPaths(chat.dir).file).value;
  const roster = list => list.map(a => [a.id, a.generation ?? null]);
  if (desc?.conversation?.path !== chat.conversation.path || desc.conversation.kind !== 'managed' ||
      chatPaths(chat.dir,chat.conversation.path).conversationDir !== chat.store ||
      digest(roster(desc.agents)) !== digest(roster(chat.agents))) conflict();
  return digest([m.storage.rootId,chat.id,chat.dir,chat.store,chat.teamRevision,roster(chat.agents)]);
}
export async function reader(m,chat,a,signal,{allowAbsent=false}={}) {
  m.storage.inspectHistory(chat.id,a.id);
  const at = chatPaths(chat.dir), file = m.storage.journalFile(chat.id,a.id);
  const writer = live(m,chat,a);
  // A missing base can mean either complete absence or loss of part zero.
  // Only a fresh reader can confirm that no parts, chain or index remain.
  // Ignore the cached rotation count, but never bypass a writer fault.
  const checkAbsence = allowAbsent && writer &&
    !writer.problem && !writer.pendingWrite && writer.file === file &&
    (!writer.active || !lstatSync(file,{throwIfNoEntry:false}));
  const j = writer && !checkAbsence ? writer :
    await Journal.reader(file, { parent:at.sessionsDir,onRead:m.storage.journalOptions?.onRead }, signal);
  if (checkAbsence && (j.active || j.chain)) conflict();
  if (j.problem || j.pendingWrite || j.file !== file) conflict();
  if (j.active) inspect(j);
  else if (j.dialogue.state.rows.length || j.chain) conflict();
  return j;
}
function marker(data,agent,index,row) {
  const observed = data.flow?.starts?.[digest([memberKey(agent),index.generation,row.key])];
  if (!observed) return null;
  const mode = index.inputs.find(i => i.request?.id === observed.id)?.request.mode;
  return ['use','new','none'].includes(mode) ? mode : null;
}

export async function available(m,chat,data,params) {
  const args = Object.fromEntries(params);
  fields(args,['agentId','before']);
  const a = m.agent(chat,args.agentId), team = context(m,chat);
  const j = await reader(m,chat,a);
  const index = j.dialogue.state, total = index.rows.length;
  const before = Number(args.before ?? total + 1);
  if (!Number.isSafeInteger(before) || before < 1 || before > total + 1) invalid();
  const rows = [];
  for (let n = before - 1; n >= 1 && rows.length < 100; n--) {
    const row = index.rows[n-1], ref = ids(chat,a,index,row);
    rows.push({ number:n, key:stable(m,a,ref), at:row.at, agent:a.name, measured:!!row.usage,
      title:display(data,digest(ref))[0]?.title, marker:marker(data,a,index,row), incomplete:!!row.incomplete });
  }
  if (team !== context(m,chat) || data.revision !== m.tasks.read(m.project(chat.projectId),chat).data.revision) conflict();
  return { revision:data.revision, team, total, rows, next:rows.at(-1)?.number > 1 ? rows.at(-1).number : null };
}

function witness(index,row,links) {
  const selected = index.inputs.filter(i => links.has(i.seq)).map(i =>
    [i.seq,i.request?.hash,i.executing,i.batch,links.get(i.seq)]);
  return digest(selected);
}
export function checkSync(m,chat,agent,j,data,entries) {
  const pending = m.progress.ownerSync(chat,agent,{ reader:j }) ?? [];
  const changes = [];
  const recorded = j.dialogue.team.length ? { ...data, sources:{},facts:{},team:{turns:{},messages:{}} } : null;
  if (recorded) trackInputs(recorded,chat,agent,j,changes);
  for (const e of entries) {
    if (pending.includes(e.row.end) || digest(recorded?.team.turns[e.key] ?? []) !== digest(data.team?.turns[e.key] ?? []) ||
        data.facts[e.key] && (data.sources[e.key] !== (agent.generation ?? null) ||
        digest(data.facts[e.key].metrics) !== digest(e.fact.metrics))) conflict();
  }
}

async function dialogue(snapshot,parts,entry,options,signal) {
  const steps = portableTurn(snapshot,entry,parts,false);
  let step;
  do {
    step = steps.next();
    if (!step.done) await pause(undefined,{signal});
  } while (!step.done);
  const { header, normal, unknown } = step.value;
  const owner = [];
  const requests = new Map(snapshot.journal.dialogue.state.inputs.filter(i => i.request && entry.links.has(i.seq)).map(i => [i.seq,i.request]));
  let answer, n = 0;
  for (const item of projected(step.value,parts,normal)) {
    if (++n % 100 === 0) await pause(undefined,{signal});
    if (item.type === 'input' && item.source === 'owner') {
      const request = requests.get(item.seq);
      const mode = ['new','use','none'].includes(request?.mode) ? request.mode : null;
      owner.push({ link:item.link, ...(mode && { request:mode, accepted:entry.marker === mode && item.link === 'confirmed' }),
        ...(options.owner && excerpt(item.text)) });
    }
    if (item.type === 'text' && item.channel === 'answer') answer = item.text;
  }
  return { outcome:entry.fact.metrics.outcome, incomplete:header.incomplete,
    tools:header.tools, owner, unknown:unknown.length,
    lastAnswer:header.outcome === 'ok' && answer !== undefined ?
      (options.answers ? excerpt(answer) : { omitted:true }) : null };
}

function alias(prefix) {
  const seen = new Map();
  return id => {
    if (!seen.has(id)) seen.set(id,prefix + (seen.size+1));
    return seen.get(id);
  };
}
async function teamSources(m,chat,entries) {
  const wanted = new Set(), bodies = new Set();
  for (const e of entries) for (const d of e.batch) for (const ref of d.offered) {
    wanted.add(ref.id);
    if (d.inline) bodies.add(ref.id);
  }
  if (!wanted.size) return null;
  if (wanted.size > 2048) large();
  const worker = m.worker ??= new ChatWorker(m.installation);
  const result = await worker.call('historySources',chat.store,{ chatId:chat.id, wanted:[...wanted], bodies:[...bodies] });
  return { ...result, proof:digest([result.stamp,[...result.rows].sort(([a],[b]) => a.localeCompare(b))]) };
}
// Restrict evidence to this turn's transitive sources. A separate, later
// analysis turn must not invalidate the original exported batch.
function origin(git, deliveries) {
  if (!deliveries.length) return null;
  const wanted = new Set(deliveries.flatMap(d => d.offered.map(m => m.id)));
  for (const id of wanted) for (const parent of git.rows.get(id)?.sources ?? []) wanted.add(parent);
  return digest([git.stamp,[...wanted].sort().map(id => {
    const row = git.rows.get(id);
    return [id,row ? { ...row,body:undefined } : null];
  })]);
}
function visits(entries,data,git,options) {
  if (!git) return [];
  const messages = {}, shown = new Map(), name = alias('m');
  for (const [id,row] of git.rows) if (row) {
    const old = data.team?.messages[id];
    if (old && old.sha !== row.sha) conflict();
    messages[id] = { ...row, direct:!row.bad && old?.direct === row.task ? row.task : undefined };
  }
  const resolved = resolveMessages({ ...data,team:{messages} });
  for (const e of entries) {
    const list = new Map();
    for (const d of e.batch) for (const ref of d.offered) {
      const row = messages[ref.id], id = name(ref.id);
      const valid = row && !row.bad && addressed(row,ref,d.recipient);
      if (row && row.sha !== ref.sha256) conflict();
      const status = !valid ? 'unknown' : d.inline ? 'delivered' : d.reminder ? 'reminder' : d.listed.includes(ref.id) ? 'listed' : 'hidden';
      if (!list.has(id) || status === 'delivered' && list.get(id).status !== 'delivered') list.set(id,{id,status,delivery:d.delivery});
      if (status !== 'delivered') continue;
      shown.set(ref.id,row);
      const task = resolved.get(ref.id)?.taskId;
      if (task && !e.related.includes(task)) e.related.push(task);
    }
    e.visits = [...list.values()];
  }
  return [...shown.values()].map(row => {
    const parents = row.sources.map(id => {
      const p = shown.get(id);
      return p && (p.from === row.from || p.to.includes(row.from)) ? name(id) : null;
    });
    return { id:name(row.id), type:row.type, stage:row.stage, parents:parents.filter(Boolean),
      outside:parents.includes(null), ...(options.team && excerpt(row.body)) };
  });
}

export async function capture(m,chat,data,job,picks,options,file = null,analysis = [],detail = null) {
  const { signal } = job.controller;
  const team = context(m,chat), checks = [], entries = [], extra = [];
  if (job.team && job.team !== team) conflict();
  job.team = team;
  const main = new Set(picks.map(p => p.key)), all = [...picks,...analysis];
  if (analysis.some(p => main.has(p.key))) invalid();
  job.total = all.length;
  job.done = 0;
  for (const agent of chat.agents) {
    signal.throwIfAborted();
    const j = await reader(m,chat,agent,signal);
    const index = j.dialogue.state, refs = new Map();
    for (const { key, number } of all) {
      const row = index.rows[number-1];
      if (row && stable(m,agent,ids(chat,agent,index,row)) === key) refs.set(row.end,row.hash);
    }
    if (refs.size === 0) continue;
    const scope = { projectId:chat.projectId, chatId:chat.id, agentId:agent.id, generation:index.generation };
    const snapshot = captureSelection(m,job.owner,scope,agent.generation ?? null,refs,j);
    const parts = verify(snapshot,j);
    for (const entry of snapshot.entries) {
      const { ref, row, number, links } = entry;
      const key = digest(ref), member = agent.generation ?? null, publicKey = stable(m,agent,ref);
      entry.key = key;
      entry.fact = { ref, number, name:agent.name, member, provider:row.provider ?? null, models:row.models ?? [],
        configured:row.configured ?? null, requested:row.requested ?? null, metrics:metricsFor(row) };
      entry.observed = witness(index,row,links);
      entry.marker = marker(data,agent,index,row);
      const item = { fact:entry.fact, publicKey, key, links:display(data,key), related:[],
        marker:entry.marker, batch:data.team?.turns[key] ?? [], observed:entry.observed };
      if (main.has(publicKey)) {
        item.text = await dialogue(snapshot,parts,entry,options,signal);
        if (detail?.key === publicKey) {
          const steps = portableTurn(snapshot,entry,parts,false);
          let step;
          do { step = steps.next(); if (!step.done) await pause(undefined,{signal}); } while (!step.done);
          const view = step.value;
          const shown = view.normal.slice(detail.offset,detail.offset+100);
          item.detail = { events:[...projected(view,parts,shown)].map(i => ({
            at:i.at, type:i.type, channel:i.channel, name:i.name, source:i.source, link:i.link,
            text:i.type === 'text' || i.type === 'input' && i.source === 'owner' ? i.text : undefined
          })), next:detail.offset+shown.length < view.normal.length ? detail.offset+shown.length : null };
        }
        entries.push(item);
      } else extra.push(item);
      job.done++;
      await pause(undefined,{signal});
    }
    checkSync(m,chat,agent,j,data,snapshot.entries);
    // Retain the signature and selected facts. A second writer must
    // prove the original prefix even if an unrelated turn has finished.
    checks.push(() => {
      const current = live(m,chat,agent) ?? j;
      if (current.problem) conflict();
      verify(snapshot,current);
      if (current !== j || current.dialogue.state.last !== snapshot.asOf) {
        const idx = current.dialogue.state, rows = snapshot.entries.map(e => idx.rows[e.number-1]);
        const fresh = current.dialogue.selectMany(rows);
        snapshot.entries.forEach((e,i) => {
          if (rows[i].hash !== e.ref.digest || witness(idx,rows[i],fresh.get(rows[i])) !== e.observed) conflict();
        });
        checkSync(m,chat,agent,current,data,snapshot.entries);
      }
    });
  }
  if (entries.length !== picks.length || extra.length !== analysis.length) conflict();
  entries.sort((a,b) => Date.parse(a.fact.metrics.finished) - Date.parse(b.fact.metrics.finished) || a.key.localeCompare(b.key));
  const dependencies = [...entries,...extra];
  const git = await teamSources(m,chat,dependencies);
  const messages = visits(entries,data,git,options), agent = alias('a'), task = alias('p');
  const turns = entries.map((e,i) => {
    const { ref, number, metrics, models } = e.fact;
    e.id = 't' + (i+1);
    return { id:e.id, key:e.publicKey, agent:agent(ref.agentId), number, finished:metrics.finished, models,
      evidence:digest([e.observed,e.marker,e.batch,origin(git,e.batch)]),
      marker:e.marker, tasks:e.links.map(l => task(l.taskId)), messages:e.visits ?? [], ...e.text };
  });
  const payload = { version:1, options, turns, messages };
  const built = { ...payload, batch:digest(payload) };
  if (file && original(file) !== original(built)) conflict();
  const bytes = Buffer.from(JSON.stringify(built,null,2) + '\n');
  if (bytes.length > 384*1024) large();
  const facts = Object.fromEntries(dependencies.map(e => [e.key,e.fact]));
  const analysisProof = digest(extra.map(e => [e.key,e.observed,origin(git,e.batch)]));
  const analysisReport = extra.length ? { refs:extra.map(e => e.fact.ref), summary:summary({facts},extra.map(e => e.key)) } : null;
  const check = () => {
    signal.throwIfAborted();
    if (team !== context(m,chat) || job.expires <= Date.now() ||
        m.tasks.read(m.project(chat.projectId),chat).data.revision !== data.revision) conflict();
    for (const validate of checks) validate();
  };
  check();
  // Recheck all parents, including negative lookups, just before publication.
  async function publish(action) {
    if (!git) { check(); return action(check); }
    for (let attempt=0; attempt<2; attempt++) {
      const fresh = await teamSources(m,chat,dependencies);
      if (fresh.proof !== git.proof) conflict();
      check();
      let value;
      const {gitDir, localDir} = conversationFiles(chat.store);
      const ok = await withVerifiedRef(gitDir,BRANCH,fresh.head,() => {
        const dir = path.join(localDir,'state');
        if (!lstatSync(dir).isDirectory() || bindingStamp(chat.store).stamp !== fresh.stamp) conflict();
        const lock = acquireOwnedLock(path.join(dir,'lock.d'),{ waitMs:0,busy:() => editorError('conflict','errors.tasks.changed') });
        try {
          const guard = () => {
            check();
            if (bindingStamp(chat.store).stamp !== fresh.stamp) conflict();
          };
          guard();
          value = action(guard);
        } finally { if (!lock.release().released) conflict(); }
      });
      if (ok) return value;
    }
    conflict();
  }
  return { built, bytes, entries, analysisReport, analysisProof, publish, check };
}
