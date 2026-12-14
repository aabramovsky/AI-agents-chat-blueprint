import { randomUUID } from 'node:crypto';
import { digest } from './turn-history.mjs';
import { conflict, invalid, label, lineage, fields, summary, uuid } from './task-commands.mjs';

// Only active, confirmed edits count. A saved no-op cannot resurrect an undone task.
function prior(data,batch) {
  const undone = new Set(data.history.map(e => e.undo).filter(Boolean));
  const previous = new Map(), excluded = new Set();
  const records = [...data.history, ...data.noops ?? []].sort((a,b) => a.revision-b.revision);
  for (const entry of records) {
    if (undone.has(entry.id) || entry.kind === 'undo') continue;
    for (const c of entry.changes ?? []) if (c.area === 'links') {
      if (entry.kind === 'exclude') excluded.add(c.key);
      else if (c.after) excluded.delete(c.key);
    }
    if (entry.kind !== 'historyProposal' || entry.batch !== batch) continue;
    // A no-op has no revision of its own. Keep its receipt for replay,
    // but undo also invalidates assignments it merely observed at that revision.
    const base = data.history[entry.revision-1];
    const reverted = undone.has(base.id) ? base : null;
    for (const g of entry.groups) {
      if (!data.tasks[g.taskId]) continue;
      const old = previous.get(g.groupKey);
      let keys = g.keys;
      if (reverted) {
        if (reverted.batch === batch && reverted.groups?.some(r => r.groupKey === g.groupKey) &&
            old?.taskId !== g.taskId) continue;
        const lost = new Set(reverted.changes.filter(c => c.area === 'links' &&
          c.after?.main.taskId === g.taskId && c.before?.main.taskId !== g.taskId).map(c => c.key));
        keys = keys.filter(k => !lost.has(k));
        if (g.keys.length && !keys.length) continue;
      }
      previous.set(g.groupKey,{ taskId:g.taskId, parent:g.parent,
        keys:new Set([...(old?.keys ?? []),...keys]) });
    }
  }
  return { previous,excluded };
}

export function compare(data,file,answer,capture) {
  const { previous,excluded } = prior(data,file.batch);
  const groups = [], byKey = new Map(capture.entries.map(e => [e.key,e.id]));
  function add(g,parent) {
    const old = previous.get(g.groupKey);
    const prior = old && { taskId:old.taskId, parent:old.parent, turns:[...old.keys]
      .filter(k => data.links[k]?.main.taskId === old.taskId).map(k => byKey.get(k)).filter(Boolean),
      changed:data.tasks[old.taskId].parent !== old.parent || data.tasks[old.taskId].closed };
    const { children,...fields } = g;
    groups.push({ ...fields,parent,prior });
    for (const c of children) add(c,g.groupKey);
  }
  for (const g of answer.groups) add(g,null);
  const disputed = new Set(groups.flatMap(g => g.uncertain));
  const rows = capture.entries.map(e => ({
    id:e.id, agent:e.fact.name, number:e.fact.number, metrics:e.fact.metrics, links:e.links,
    excluded:excluded.has(e.key), mixed:!!data.links[e.key]?.mixed || e.related.length > 1,
    uncertain:disputed.has(e.id), approximate:e.text.owner.some(i => i.link === 'approximate'),
    incomplete:e.text.incomplete, unknown:e.text.unknown, marker:e.marker
  }));
  const tasks = Object.values(data.tasks).map(({id,title,closed,parent}) => ({id,title,closed,parent}));
  return { groups, rows, unassigned:answer.unassigned, tasks, revision:data.revision,
    summary:summary({ facts:Object.fromEntries(capture.entries.map(e => [e.key,e.fact])) },capture.entries.map(e => e.key)) };
}

function branch(data,id) {
  const keys = Object.keys(data.links).filter(k => lineage(data.tasks,data.links[k].main.taskId).has(id));
  return summary(data,keys);
}
export function proposal(data,file,answer,capture,decisions) {
  const { groups,rows } = compare(data,file,answer,capture);
  if (!Array.isArray(decisions) || !decisions.length || decisions.length > groups.length) invalid();
  const targets = new Map(), taken = new Set(), actions = new Map();
  for (const item of decisions) {
    fields(item,['groupKey','taskId','title','turns','confirm','detach','transfer']);
    if (actions.has(item.groupKey) || !groups.some(g => g.groupKey === item.groupKey) ||
        !Array.isArray(item.turns) || !Array.isArray(item.confirm) ||
        new Set(item.confirm).size !== item.confirm.length || item.confirm.some(id => !item.turns.includes(id)) ||
        [item.detach,item.transfer].some(v => v !== undefined && typeof v !== 'boolean')) invalid();
    actions.set(item.groupKey,item);
  }
  const draft = { ...data,tasks:{...data.tasks},links:{...data.links},sources:{...data.sources},facts:{...data.facts} };
  const at = new Date().toISOString(), author = 'owner';
  const changes = [], receipts = [], moves = [], touched = new Set();
  const write = (area,key,after) => {
    changes.push({ area,key,before:data[area][key] ?? null,after });
    draft[area][key] = after;
  };
  const assignment = taskId => ({ taskId, at, author, method:'manual', confirmed:true, role:'', stage:'' });
  for (const g of groups) {
    const item = actions.get(g.groupKey);
    if (!item) continue;
    const parent = g.parent && !item.detach ? targets.get(g.parent) : null;
    if (parent === undefined || item.detach && (!g.parent || actions.has(g.parent)) ||
        !item.turns.length && !groups.some(c => c.parent === g.groupKey && actions.has(c.groupKey))) invalid();
    const taskId = item.taskId ?? randomUUID();
    if (!uuid(taskId)) invalid();
    if (g.prior && (taskId !== g.prior.taskId || g.prior.changed)) {
      if (!item.transfer || g.prior.turns.some(id => !item.turns.includes(id) || !item.confirm.includes(id))) conflict();
    }
    if (item.taskId != null) {
      const t = data.tasks[taskId];
      if (!t || t.closed || t.parent !== parent || item.title !== undefined) conflict();
    } else write('tasks',taskId,{ id:taskId,title:label(item.title,160,true),parent,created:at,updated:at,
      author,category:'',complexity:'',decision:'unrated',closed:false });
    targets.set(g.groupKey,taskId);
    for (const id of lineage(draft.tasks,taskId)) touched.add(id);
    const keys = [];
    for (const id of item.turns) {
      const e = capture.entries.find(e => e.id === id), row = rows.find(r => r.id === id);
      if (!e || taken.has(id) || answer.unassigned.includes(id)) invalid();
      taken.add(id);
      const { key,fact } = e, before = data.links[key], from = before?.main.taskId;
      keys.push(key);
      if ((row.uncertain || row.excluded || from && from !== taskId ||
          g.prior?.turns.includes(id) && from !== taskId) && !item.confirm.includes(id)) conflict();
      if (from === taskId) continue;
      if (from) {
        if (data.tasks[from].closed) conflict();
        for (const k of lineage(data.tasks,from)) touched.add(k);
      }
      draft.facts[key] ??= fact;
      draft.sources[key] = fact.member;
      const others = (before?.others ?? e.related.map(assignment)).filter(a => a.taskId !== taskId);
      write('links',key,{ main:{ ...assignment(taskId), role:before?.main.role ?? '',stage:before?.main.stage ?? '' },
        others, mixed:!!before?.mixed || !!others.length });
      moves.push({ id,agent:fact.name,number:fact.number,from:from ? data.tasks[from].title : null,to:draft.tasks[taskId].title });
    }
    receipts.push({ groupKey:g.groupKey, taskId,parent,keys });
  }
  const record = { kind:'historyProposal', at, author, changes, focus:receipts[0].taskId, batch:file.batch,
    decisions:digest(decisions), groups:receipts, touched:[...touched], analysis:capture.analysisReport };
  const totals = [...touched].map(id => ({ id,title:draft.tasks[id].title,parent:draft.tasks[id].parent,
    before:branch(data,id),after:branch(draft,id) }));
  return { record,draft, result:{ moves, totals, created:changes.filter(c => c.area === 'tasks').length,
    skipped:rows.length-moves.length, analysis:record.analysis, revision:data.revision,
    summary:summary(draft,changes.filter(c => c.area === 'links').map(c => c.key)) } };
}
