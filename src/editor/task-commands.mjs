import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { editorError } from './layout.mjs';
import { digest } from './turn-history.mjs';
import { isReadableId } from '../core/ids.mjs';
import { TASK_STAGES } from '../core/format.mjs';
import { addressed, recalculate, resolveMessages } from './team-links.mjs';
import { metricsFor, totals } from './selection-totals.mjs';

export const invalid = () => { throw editorError('invalid', 'errors.tasks.invalid'); };
export const conflict = () => { throw editorError('conflict', 'errors.tasks.changed'); };
export const uuid = v => typeof v === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const hash = v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const record = v => v && typeof v === 'object' && !Array.isArray(v);
export function fields(o, names) {
  if (!record(o) || Object.keys(o).some(k => !names.includes(k))) invalid();
}
export function label(v, size = 80, required = false) {
  if (typeof v !== 'string' || v.length > size || /[\x00-\x1f]/.test(v) || (required && !v.trim())) invalid();
  return v.trim();
}
const decisions = ['unrated','accepted','changes','cancelled'];
const ops = {
  labelMessage: ['messageId','taskId','title','stage'], resolveTurn: ['keys','taskId','title'],
  assign: ['snapshotId','selectionId','taskId','title','role','stage'],
  move: ['from','keys','taskId','title'], exclude: ['from','keys'],
  annotate: ['from','keys','role','stage'], mixed: ['from','keys','mixed','secondary','role','stage'],
  unlink: ['from','keys','taskId'], group: ['children','title'],
  edit: ['taskId','title','parent','category','complexity','decision','closed'],
  assess: ['taskId','assessment'],
  requirements: ['taskId','note'], rebind: ['from','keys','snapshotId','selectionId'], undo: ['operationId']
};
const reversible = new Set(['assess','historyProposal','resolveTurn','labelMessage','assign','move','exclude','annotate','mixed','unlink','group','edit']);
export function latest(data) {
  const last = data.history.at(-1);
  return last && reversible.has(last.kind) ? { id: last.id, kind: last.kind, at: last.at } : null;
}
export function lineage(tasks, id) {
  const result = new Set();
  while (id !== null) {
    if (!uuid(id) || !tasks[id] || result.has(id)) invalid();
    result.add(id);
    id = tasks[id].parent;
  }
  return result;
}

// Only an effective change into accepted establishes a new observation period.
export function acceptances(data) {
  const result = new Map();
  const undone = new Set(data.history.map(e => e.undo).filter(Boolean));
  for (const op of data.history) {
    if (undone.has(op.id) || op.kind === 'undo') continue;
    for (const c of op.changes) if (c.area === 'tasks') {
      if (c.after?.decision !== 'accepted') result.delete(c.key);
      else if (c.before?.decision !== 'accepted') result.set(c.key,{ id:op.id, at:op.at });
    }
  }
  return result;
}

function checkAssessment(data, task, a, previous) {
  fields(a,['familiarity','reviewed','escalationsKnown','basis','acceptedAt','observedUntil','events']);
  const validTime = s => typeof s === 'string' && Number.isFinite(Date.parse(s)) &&
    new Date(s).toISOString() === s && (!previous || Date.parse(s) <= Date.now());
  if (!['new','familiar','mixed','unknown'].includes(a.familiarity) ||
      typeof a.reviewed !== 'boolean' || typeof a.escalationsKnown !== 'boolean' ||
      !Array.isArray(a.events) || a.events.length > 200 ||
      a.basis !== null && !uuid(a.basis)) invalid();
  const basis = a.basis && data.history.find(e => e.id === a.basis);
  if (a.basis && !basis?.changes.some(c => c.key === task.id && c.area === 'tasks' &&
      c.after?.decision === 'accepted' && c.before?.decision !== 'accepted')) invalid();
  for (const date of [a.acceptedAt,a.observedUntil]) if (date !== null && (!basis || !validTime(date))) invalid();
  const start = a.acceptedAt ?? basis?.at;
  if (a.observedUntil && a.observedUntil < start) invalid();
  const seen = new Map();
  const ordered = [...a.events].sort((x,y) => String(x?.at).localeCompare(String(y?.at)));
  for (const e of ordered) {
    fields(e,['id','type','at','key','version','outcome','related','severity']);
    if (!uuid(e.id) || seen.has(e.id) || !validTime(e.at) ||
        !['review','fix','recheck','escalation','defect'].includes(e.type)) invalid();
    if (e.key !== null) {
      if (!hash(e.key) || !data.facts[e.key]) invalid();
      if (previous && !previous.events.some(old => old.id === e.id && old.key === e.key)) {
        const main = data.links[e.key]?.main;
        if (!main || !lineage(data.tasks,main.taskId).has(task.id)) conflict();
      }
    }
    if (['review','recheck'].includes(e.type)) {
      label(e.version,80,true);
      if (!['accepted','changes'].includes(e.outcome)) invalid();
    } else if (e.version != null || e.outcome != null) invalid();
    const parent = seen.get(e.related);
    if (e.type === 'fix' || e.type === 'recheck') {
      if (!parent || (e.type === 'fix' ? parent.outcome !== 'changes' : parent.type !== 'fix') ||
          [...seen.values()].some(row => row.related === e.related)) invalid();
    } else if (e.related != null) invalid();
    if (e.type === 'defect') {
      if (!start || e.at <= start || !['minor','major','critical'].includes(e.severity)) invalid();
    } else if (e.severity != null) invalid();
    seen.set(e.id,e);
  }
}

export function validate(data) {
  const { tasks, links, facts, sources, history, revision, noops = [] } = data;
  if (![tasks, links, facts, sources].every(record) || !Array.isArray(history) ||
      history.length !== revision || !Number.isSafeInteger(revision) || !Array.isArray(noops)) invalid();
  const seen = new Set();
  const known = new Set(Object.keys(tasks));
  for (const op of history) for (const c of op.changes ?? []) if (c.area === 'tasks') known.add(c.key);
  function checkProposal(entry) {
    const groups = new Set(), taken = new Set();
    if (!hash(entry.batch) || !hash(entry.decisions) || !Array.isArray(entry.groups) || !entry.groups.length ||
        entry.groups.length > 200 || !Array.isArray(entry.touched) || entry.touched.some(id => !uuid(id) || !known.has(id))) invalid();
    for (const g of entry.groups) {
      if (!hash(g.groupKey) || groups.has(g.groupKey) || !uuid(g.taskId) || !known.has(g.taskId) ||
          !entry.touched.includes(g.taskId) || g.parent !== null && (!uuid(g.parent) || !known.has(g.parent)) ||
          !Array.isArray(g.keys) || !g.keys.length && !entry.groups.some(child => child.parent === g.taskId)) invalid();
      groups.add(g.groupKey);
      for (const key of g.keys) {
        if (!hash(key) || !facts[key] || taken.has(key)) invalid();
        taken.add(key);
      }
    }
    if (!taken.size || taken.size > 200 || entry.focus !== entry.groups[0].taskId) invalid();
    if (entry.analysis !== null) {
      const { refs,summary } = entry.analysis;
      if (!Array.isArray(refs) || !refs.length || refs.length > 200 || !record(summary) || summary.selected !== refs.length) invalid();
      for (const ref of refs) {
        const key = digest(ref);
        if (ref.chatId !== data.chatId || ref.projectId !== data.projectId || !hash(ref.generation) ||
            !hash(ref.digest) || !Number.isSafeInteger(ref.endSeq) || typeof ref.agentId !== 'string' || taken.has(key)) invalid();
        taken.add(key);
      }
    }
  }
  function checkReceipt(entry) {
    if (!record(entry) || !uuid(entry.id) || !hash(entry.receipt) || seen.has(entry.id) ||
        !(entry.kind === 'automatic' || entry.kind === 'historyProposal' || Object.hasOwn(ops, entry.kind)) || !Number.isSafeInteger(entry.revision) ||
        entry.revision < 1 || entry.revision > revision || !(entry.focus === null || uuid(entry.focus))) invalid();
    if (entry.kind === 'historyProposal') checkProposal(entry);
    seen.add(entry.id);
  }
  history.forEach((entry, i) => {
    checkReceipt(entry);
    if (entry.revision !== i + 1 || !Array.isArray(entry.changes)) invalid();
  });
  noops.forEach(checkReceipt);
  if (data.flow !== undefined) {
    const { members, closed, starts } = data.flow;
    const version = n => Number.isSafeInteger(n) && n > 0 && n <= revision;
    if (![members, closed, starts].every(record)) invalid();
    for (const [key, item] of Object.entries(members)) {
      if (!hash(key) || !version(item.version) || !Number.isSafeInteger(item.start) ||
          item.selection !== undefined && (!hash(item.selection) || !starts[item.selection]?.selected ||
            starts[item.selection].start !== item.start || starts[item.selection].taskId !== item.taskId) ||
          item.taskId !== null && (!uuid(item.taskId) || !tasks[item.taskId] || tasks[item.taskId].closed)) invalid();
    }
    for (const [key, n] of Object.entries(closed)) if (!uuid(key) || !version(n)) invalid();
    for (const [key, item] of Object.entries(starts))
      if (!hash(key) || !uuid(item.id) || item.taskId !== null && !uuid(item.taskId) ||
          item.selected !== undefined && typeof item.selected !== 'boolean' ||
          item.through !== undefined && (!item.selected || !Number.isSafeInteger(item.through) || item.through < item.start) ||
          !Number.isSafeInteger(item.start) || item.end !== undefined && !hash(item.end)) invalid();
  }
  const messageId = id => typeof id === 'string' && isReadableId(id);
  if (data.issues !== undefined) {
    if (!record(data.issues)) invalid();
    for (const [id, issue] of Object.entries(data.issues))
      if (!messageId(id) || !hash(issue.hash) || !uuid(issue.claim?.taskId) || issue.claim.taskId !== issue.fields?.taskId ||
          !hash(issue.claim.header?.sha) || !hash(issue.claim.body?.sha) || !Array.isArray(issue.claim.files) ||
          !['new','auto'].includes(issue.mode)) invalid();
  }
  if (data.team !== undefined) {
    if (!record(data.team.messages) || !record(data.team.turns)) invalid();
    for (const [id, msg] of Object.entries(data.team.messages))
      if (msg.id !== id || !messageId(id) || !hash(msg.sha) || !Array.isArray(msg.to) || !Array.isArray(msg.sources) ||
          !TASK_STAGES.includes(msg.stage) || msg.direct && (!uuid(msg.direct) || !tasks[msg.direct])) invalid();
    for (const [key, batch] of Object.entries(data.team.turns)) {
      if (!facts[key] || !Array.isArray(batch) || !batch.length) invalid();
      for (const d of batch)
        if (!uuid(d.attempt) || !['turn','steer'].includes(d.delivery) || typeof d.inline !== 'boolean' ||
            !Array.isArray(d.offered) || d.offered.some(m => !messageId(m.id) || !hash(m.sha256)) ||
            !Array.isArray(d.listed) || d.listed.some(id => !d.offered.some(m => m.id === id))) invalid();
    }
  }
  for (const [id, choice] of Object.entries(data.teamChoices ?? {}))
    if (!data.team?.messages[id] || !uuid(choice.taskId) || !tasks[choice.taskId] || !TASK_STAGES.includes(choice.stage)) invalid();
  for (const [id, task] of Object.entries(tasks)) {
    if (task.id !== id || !decisions.includes(task.decision) || typeof task.closed !== 'boolean') invalid();
    label(task.title, 160, true);
    if (task.assessment !== undefined) checkAssessment(data,task,task.assessment);
    lineage(tasks, id);
  }
  for (const [key, f] of Object.entries(facts)) {
    if (!hash(key) || digest(f.ref) !== key || f.ref.chatId !== data.chatId || f.ref.projectId !== data.projectId ||
        !hash(f.ref.generation) || !hash(f.ref.digest) || !Number.isSafeInteger(f.ref.endSeq) ||
        (sources[key] !== null && typeof sources[key] !== 'string')) invalid();
  }
  for (const [key, l] of Object.entries(links)) {
    if (!hash(key) || !facts[key] || typeof l.mixed !== 'boolean' || !Array.isArray(l.others) || (!l.mixed && l.others.length)) invalid();
    const distinct = new Set();
    for (const a of [l.main, ...l.others]) {
      if (!uuid(a.taskId) || !tasks[a.taskId] || distinct.has(a.taskId) ||
          !['manual','marker','choice','inherited','message'].includes(a.method) || a.confirmed !== !['inherited','message'].includes(a.method)) invalid();
      label(a.role); label(a.stage);
      distinct.add(a.taskId);
    }
  }
}

export function summary(data, keys) {
  const items = [...new Set(keys)].map(k => data.facts[k].metrics);
  try { return totals(items); }
  catch { return { selected: items.length, overflow: true }; }
}

export function portable(data, key) {
  const link = data.links[key];
  const inputs = data.team?.turns[key];
  const messages = inputs?.flatMap(d => d.inline ? d.offered.map(m => m.id) : []);
  return link ? [link.main, ...link.others].map(({ taskId, role, stage, method, confirmed }, i) =>
    ({ taskId, role, stage, method, confirmed, primary: i === 0, mixed: link.mixed, ...(messages?.length && { messages: [...new Set(messages)] }) })) : [];
}

export function command(data, input, source) {
  const { kind } = input;
  if (typeof kind !== 'string' || !Object.hasOwn(ops, kind)) invalid();
  fields(input, ['kind', 'revision', ...ops[kind]]);
  const at = new Date().toISOString(), author = 'owner';
  const draft = { ...data, tasks: { ...data.tasks }, facts: { ...data.facts },
    links: { ...data.links }, sources: { ...data.sources } };
  const { tasks, facts, sources, links } = draft;
  if (data.teamChoices || kind === 'labelMessage') draft.teamChoices = { ...data.teamChoices };
  const changes = [], affected = new Set();
  function change(area, key, after) {
    const before = draft[area][key] ?? null;
    if (equal(before, after)) return;
    changes.push({ area, key, before, after });
    if (area === 'links') affected.add(key);
    if (after === null && area !== 'sources') delete draft[area][key];
    else draft[area][key] = after;
  }
  function task(id, writable = false) {
    if (!uuid(id) || !tasks[id]) conflict();
    if (writable && tasks[id].closed) throw editorError('conflict', 'errors.tasks.closed');
    return tasks[id];
  }
  const assignment = taskId => ({ taskId, at, author, method: 'manual', confirmed: true,
    role: label(input.role ?? ''), stage: label(input.stage ?? '') });
  function target(parent = null) {
    if (input.taskId !== undefined) {
      if (input.title !== undefined) invalid();
      return task(input.taskId, true).id;
    }
    const id = randomUUID();
    change('tasks', id, { id, title: label(input.title, 160, true), parent, created: at, updated: at,
      author, category: '', complexity: '', closed: false, decision: 'unrated' });
    return id;
  }
  function keys(values, check) {
    if (!Array.isArray(values) || !values.length || values.some(k => !check(k)) || new Set(values).size !== values.length) invalid();
    return values;
  }
  const move = (key, id, a) => {
    affected.add(key);
    const old = links[key];
    if (old?.main.taskId === id) return;
    change('links', key, { main: a, mixed: old?.mixed ?? false,
      others: old?.others.filter(o => o.taskId !== id) ?? [] });
  };
  let focus = input.from ?? input.taskId ?? null, note = null;
  if (kind === 'undo') {
    const last = data.history.at(-1);
    if (!uuid(input.operationId) || latest(data)?.id !== input.operationId || last.revision !== data.revision) conflict();
    for (const c of last.changes.toReversed()) {
      if (!['links','tasks','teamChoices'].includes(c.area) || !(c.area === 'tasks' ? uuid(c.key) :
          c.area === 'teamChoices' ? isReadableId(c.key) : hash(c.key)) ||
          !equal(data[c.area][c.key] ?? null, c.after)) conflict();
      change(c.area, c.key, c.before);
    }
  } else if (kind === 'labelMessage') {
    if (typeof input.messageId !== 'string' || !Object.hasOwn(data.team?.messages ?? {}, input.messageId) ||
        !TASK_STAGES.includes(input.stage)) invalid();
    focus = target();
    change('teamChoices', input.messageId, { taskId: focus, stage: input.stage });
    const derived = [];
    recalculate(draft, derived);
    for (const c of derived) { changes.push(c); affected.add(c.key); }
  } else if (kind === 'resolveTurn') {
    const list = keys(input.keys, k => hash(k) && data.team?.turns[k] && !links[k]);
    focus = target();
    const resolved = resolveMessages(data);
    for (const key of list) {
      const related = new Set();
      for (const d of data.team.turns[key]) if (d.inline) for (const m of d.offered) {
        const id = resolved.get(m.id)?.taskId;
        if (id && id !== focus && addressed(data.team.messages[m.id], m, d.recipient)) related.add(id);
      }
      change('links', key, { main: assignment(focus), mixed: !!related.size, others: [...related].map(assignment) });
    }
  } else if (kind === 'edit') {
    const old = task(input.taskId);
    const { closed, decision, parent } = input;
    if (typeof closed !== 'boolean' || !decisions.includes(decision)) invalid();
    if (parent !== null) task(parent, parent !== old.parent);
    const next = { ...old, title: label(input.title, 160, true), category: label(input.category),
      complexity: label(input.complexity), closed, decision, parent };
    if (!equal(old, next)) change('tasks', old.id, { ...next, updated: at });
    lineage(tasks, old.id);
  } else if (kind === 'assess') {
    const old = task(input.taskId);
    fields(input.assessment,['familiarity','reviewed','escalationsKnown','acceptedAt','observedUntil','events']);
    const assessment = { ...input.assessment, basis:acceptances(data).get(old.id)?.id ?? null };
    checkAssessment(data,old,assessment,old.assessment ?? {events:[]});
    if (!equal(old.assessment,assessment)) change('tasks',old.id,{...old,assessment,updated:at});
  } else if (kind === 'requirements') {
    const old = task(input.taskId);
    note = label(input.note ?? '', 500);
    change('tasks', old.id, { ...old, updated: at, requirements: (old.requirements ?? 0) + 1 });
  } else if (kind === 'group') {
    const ids = keys(input.children, uuid);
    if (ids.length < 2) invalid();
    for (const id of ids) {
      const parents = lineage(tasks, id);
      if (ids.some(other => id !== other && parents.has(other))) invalid();
    }
    focus = target();
    for (const id of ids) change('tasks', id, { ...tasks[id], parent: focus, updated: at });
  } else if (kind === 'assign') {
    focus = target();
    const to = assignment(focus);
    for (const { ref, row, number } of source.entries) {
      const key = digest(ref);
      if (!facts[key]) {
        facts[key] = { ref, number, name: source.name, member: source.member ?? null,
          provider: row.provider ?? null, models: row.models ?? [], configured: row.configured ?? null,
          requested: row.requested ?? null, metrics: metricsFor(row) };
        sources[key] = source.member ?? null;
      }
      move(key, focus, to);
    }
  } else {
    const from = task(input.from).id, list = keys(input.keys, hash);
    if (kind === 'move') focus = target(from);
    if (kind === 'rebind' && (list.length !== 1 || source.entries.length !== 1 || digest(source.entries[0].ref) !== list[0])) conflict();
    for (const key of list) {
      const l = links[key];
      if (l?.main.taskId !== from) conflict();
      if (kind === 'move') move(key, focus, { ...l.main, taskId: focus, at });
      if (kind === 'annotate') change('links', key, { ...l, main: assignment(from) });
      if (kind === 'exclude') change('links', key, null);
      if (kind === 'mixed') {
        if (typeof input.mixed !== 'boolean') invalid();
        const others = input.mixed ? l.others.slice() : [];
        if (input.secondary !== undefined) {
          if (!input.mixed || input.secondary === from) invalid();
          task(input.secondary, true);
          if (!others.some(o => o.taskId === input.secondary)) others.push(assignment(input.secondary));
        }
        change('links', key, { ...l, mixed: input.mixed, others });
      }
      if (kind === 'unlink') {
        task(input.taskId);
        if (!l.others.some(o => o.taskId === input.taskId)) conflict();
        change('links', key, { ...l, others: l.others.filter(o => o.taskId !== input.taskId) });
      }
      if (kind === 'rebind') {
        affected.add(key);
        change('sources', key, source.member ?? null);
      }
    }
  }
  return { draft, affected: [...affected], record: { kind, at, author, focus, changes, note,
    ...(kind === 'undo' && { undo: input.operationId }) } };
}
