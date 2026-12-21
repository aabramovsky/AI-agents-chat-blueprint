import { closeTargets, memberKey } from './task-progress.mjs';
import { randomUUID } from 'node:crypto';
import { digest } from './turn-history.mjs';
import { addressed, resolveMessages } from './team-links.mjs';
import { metricsFor, totals } from './selection-totals.mjs';
import { ids, verify, inspect, LIFE } from './turn-view.mjs';
import { acceptances, command, conflict, fields, invalid, latest, lineage, summary, uuid } from './task-commands.mjs';

// A revision is published as a new immutable data object. Reuse the tree
// and directory aggregates for subsequent pages without retaining old reports.
const directories = new WeakMap();
function directory(data) {
  const cached = directories.get(data);
  if (cached?.revision === data.revision) return cached;
  const members = new Map();
  for (const [key, l] of Object.entries(data.links)) {
    for (const id of lineage(data.tasks, l.main.taskId)) {
      if (!members.has(id)) members.set(id, []);
      members.get(id).push(key);
    }
  }
  const value = {revision:data.revision,tree:members};
  directories.set(data,value);
  return value;
}

function breakdown(data, keys) {
  const groups = new Map();
  for (const key of keys) {
    const f = data.facts[key], link = data.links[key].main;
    for (const [axis, label] of Object.entries({
      stage: link.stage, role: link.role, agent: f.ref.agentId,
      model: [f.provider, f.models], effort: [f.configured, f.configured ? null : f.requested],
    })) {
      const id = JSON.stringify([axis, label]);
      if (!groups.has(id)) groups.set(id, { axis, label, keys: [] });
      groups.get(id).keys.push(key);
    }
  }
  return Array.from(groups.values(), g => ({ axis: g.axis, label: g.label, summary: summary(data, g.keys) }));
}

function page(rows, offset, map = x => x) {
  if (offset > rows.length) conflict();
  return { rows: rows.slice(offset, offset + 100).map(map), count: rows.length,
    next: offset + 100 < rows.length ? offset + 100 : null };
}

function historyFor(data, id) {
  return data.history.flatMap(r => r.changes.filter(c => c.area === 'tasks' && c.key === id).map(c => ({
    at: r.at, kind: r.kind, author: r.author, note: r.note, decision: c.after?.decision,
    closed: c.after?.closed, title: c.after?.title, parent: c.after?.parent,
  }))).reverse();
}

// Check a source only once per participant on this page. The click still
// opens a newly verified snapshot and checks the saved source generation.
function availability(manager, chat, data) {
  const checked = new Map();
  return key => {
    const { ref, number } = data.facts[key];
    const agent = chat.agents.find(a => a.id === ref.agentId);
    if (!agent || (agent.generation ?? null) !== data.sources[key]) return false;
    if (!checked.has(agent.id)) {
      checked.set(agent.id, null);
      try {
        manager.storage.inspectHistory(chat.id, agent.id);
        const journal = manager.storage.journal(chat.id, agent.id);
        if (!journal.problem) {
          inspect(journal);
          checked.set(agent.id, journal.dialogue.state);
        }
      } catch { /* retain the summary if the original is unavailable */ }
    }
    const index = checked.get(agent.id), row = index?.rows[number - 1];
    return index?.generation === ref.generation && row?.end === ref.endSeq && row.hash === ref.digest;
  };
}

// Count keys, not message references. Facts retained after removal remain
// visible even when the original journal can no longer be opened.
function unassigned(manager, chat, data) {
  const items = new Map();
  let incomplete = false;
  for (const [key, fact] of Object.entries(data.facts)) if (!data.links[key]) items.set(key, fact.metrics);
  for (const agent of chat.agents) {
    try {
      const journal = manager.storage.journal(chat.id, agent.id);
      if (journal.problem) incomplete = true;
      const index = journal.dialogue.state;
      for (const row of index.rows) {
        const key = digest(ids(chat, agent, index, row));
        if (!data.links[key]) items.set(key, metricsFor(row));
      }
    } catch { incomplete = true; }
  }
  try { return { ...totals([...items.values()]), partial: incomplete }; }
  catch { return { selected: items.size, overflow: true }; }
}

function teamPage(manager, chat, data, taskId, section, offset) {
  const available = availability(manager, chat, data);
  const resolved = resolveMessages(data);
  const rows = [], visits = new Map();
  for (const [key, attempts] of Object.entries(data.team?.turns ?? {})) {
    const f = data.facts[key], link = data.links[key];
    const related = new Set();
    let pendingSource = false;
    const item = { key, agent: f.ref.agentId, number: f.number, ref: f.ref, metrics: f.metrics, main: link?.main.taskId };
    for (const d of attempts) for (const m of d.offered) {
      const msg = data.team.messages[m.id];
      if (!msg) pendingSource = true;
      if (!addressed(msg, m, d.recipient)) continue;
      if (!visits.has(m.id)) visits.set(m.id, []);
      const kind = d.inline ? 'full' : d.listed.includes(m.id) ? 'listed' : 'offered';
      visits.get(m.id).push({ ...item, recipient: d.recipient, kind, delivery: d.delivery, reminder: d.reminder });
      if (d.inline && resolved.get(m.id)?.taskId) related.add(resolved.get(m.id).taskId);
    }
    if (section === 'unresolved' && !link && (!taskId || related.has(taskId)))
      rows.push({ ...item, pendingSource, related: [...related] });
  }
  if (section === 'team') {
    for (const [id, msg] of Object.entries(data.team?.messages ?? {})) {
      const info = resolved.get(id);
      if (taskId && info?.taskId !== taskId) continue;
      const { from, to, type, thread, at, sources, bad } = msg;
      rows.push({ id, from, to, type, thread, at, sources, bad, ...info, visits: visits.get(id) ?? [] });
    }
    rows.sort((a,b) => String(b.at).localeCompare(String(a.at)) || a.id.localeCompare(b.id));
  } else rows.sort((a,b) => b.metrics.finished.localeCompare(a.metrics.finished));
  return page(rows, offset, row => row.visits ? {
    ...row, visits: row.visits.map(item => ({ ...item, available: available(item.key) })),
  } : { ...row, available: available(row.key) });
}

function changesPage(plan, offset) {
  const { before, draft, affected, record } = plan;
  const moves = new Map();
  for (const k of affected) {
    const from = before.links[k]?.main.taskId ?? null;
    const to = draft.links[k]?.main.taskId ?? null;
    const id = JSON.stringify([from, to]);
    if (!moves.has(id)) moves.set(id, { from, to, count: 0 });
    moves.get(id).count++;
  }
  return { previewId: plan.id, revision: before.revision, kind: record.kind, focus: record.focus,
    changes: record.changes.filter(c => c.area === 'tasks'), moves: [...moves.values()],
    summary: summary(draft, affected), ...page(affected, offset, key => {
      const f = draft.facts[key];
      return { key, agent: f.ref.agentId, number: f.number, before: before.links[key] ?? null, after: draft.links[key] ?? null };
    }) };
}

// TaskStore guards the exact bytes. Only a receipt without an edit may
// replace the document while leaving other previews at the same revision.
function sameRevision(a, b) {
  return a.rootId === b.rootId && a.projectId === b.projectId && a.chatId === b.chatId && a.revision === b.revision;
}

// Both manual commands and reviewed proposals share the receipt and undo rules.
export function confirmation(data, plan, body) {
  const { record } = plan;
  const changed = record.changes.length > 0;
  const entry = { ...record, id:body.operationId, receipt:digest(body), revision:data.revision + (changed ? 1 : 0) };
  const noops = data.noops ?? [];
  const draft = changed
    ? { ...plan.draft, revision:entry.revision, history:[...data.history,entry], noops }
    : { ...data, noops:[...noops,entry] };
  if (data.issues) draft.issues = data.issues;
  return { changed,entry,draft };
}

export class Tasks {
  constructor(manager, turns, selections) {
    this.manager = manager;
    this.turns = turns;
    this.selections = selections;
    this.plans = new Map();
  }

  source(owner, chat, input) {
    if (!['assign', 'rebind'].includes(input.kind)) return null;
    const { snapshotId, selectionId } = input;
    if (uuid(snapshotId) === uuid(selectionId) || (snapshotId !== undefined && selectionId !== undefined)) invalid();
    const view = snapshotId ? this.turns.snapshots.get(snapshotId) : this.selections.sets.get(selectionId);
    if (!view || view.owner !== owner || view.ref.chatId !== chat.id || view.damaged ||
        view.journal.problem || view.expires <= Date.now()) conflict();
    verify(view);
    if (selectionId) return view;
    const row = view.journal.dialogue.state.rows[view.number - 1];
    if (row.end !== view.ref.endSeq) conflict();
    return { ...view, entries: [{ ref: view.ref, number: view.number, row }] };
  }

  get(chat, data, options, owner) {
    fields(options, ['taskId', 'revision', 'offset', 'previewId', 'section', 'messageId', 'card']);
    const { taskId, revision, previewId, section = 'own' } = options;
    if (options.card !== undefined && (options.card !== '1' || !taskId || previewId !== undefined ||
        !['own', 'branch', 'secondary', 'history'].includes(section))) invalid();
    const offset = Number(options.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || (offset && revision === undefined)) invalid();
    if (revision !== undefined && String(data.revision) !== revision) conflict();
    if (options.messageId !== undefined) {
      const message = data.team?.messages[options.messageId];
      if (!message || !message.sha || !revision || offset || previewId || taskId) conflict();
      return {revision:data.revision,id:message.id,sha:message.sha};
    }
    if (previewId !== undefined) return changesPage(this.plan(owner, data, previewId), offset);
    const result = { revision: data.revision, undo: latest(data) };
    if (section === 'team' || section === 'unresolved') {
      if (taskId !== undefined && (!uuid(taskId) || !data.tasks[taskId])) conflict();
      return { ...result, ...teamPage(this.manager, chat, data, taskId, section, offset) };
    }
    const view = directory(data), tree = view.tree;
    if (taskId === undefined) {
      const tasks = view.tasks ??= Object.values(data.tasks);
      const accepted = view.accepted ??= acceptances(data);
      view.summary ??= summary(data, Object.keys(data.links));
      return { ...result, summary: view.summary,
        ...(offset === 0 && { unassigned: unassigned(this.manager, chat, data) }),
        ...page(tasks, offset, task => ({ ...task, acceptance:accepted.get(task.id), summary: summary(data, tree.get(task.id) ?? []) })) };
    }
    if (!uuid(taskId) || !data.tasks[taskId]) conflict();
    // A direct link opens a single page. Include just the names used on it.
    const task = data.tasks[taskId];
    if (options.card) {
      result.titles = {};
      if (task.parent) result.titles[task.parent] = data.tasks[task.parent].title;
    }
    if (section === 'history') return { ...result, task, ...page(historyFor(data, taskId), offset) };
    if (!['own','branch','secondary'].includes(section)) invalid();
    const available = availability(this.manager, chat, data);
    // Only retain one ordered page source per immutable revision. Availability
    // and the referenced titles are checked for the requested rows on every read.
    let list = view.last?.id === taskId && view.last.section === section ? view.last.list : null;
    if (!offset || !list) {
      const branch = tree.get(taskId) ?? [];
      const own = (!offset || section === 'own') && branch.filter(k => data.links[k].main.taskId === taskId);
      const secondary = (!offset || section === 'secondary') &&
        Object.keys(data.links).filter(k => data.links[k].others.some(o => o.taskId === taskId));
      if (!list) {
        list = (section === 'secondary' ? secondary : section === 'branch' ? branch.slice() : own.slice())
          .sort((a,b) => data.facts[b].metrics.finished.localeCompare(data.facts[a].metrics.finished));
        view.last = {id:taskId, section, list};
      }
      if (!offset) Object.assign(result, {
        pending: Object.values(data.flow?.starts ?? {}).filter(s => !s.end && s.taskId === taskId).length,
        summary: summary(data, branch), own: summary(data, own),
        ...(section !== 'secondary' && { groups: breakdown(data, section === 'own' ? own : branch) }),
        secondary: secondary.length,
      });
    }
    return { ...result, task,
      ...page(list, offset, key => {
        const link = data.links[key];
        if (result.titles) {
          if (link.main.taskId !== taskId) result.titles[link.main.taskId] = data.tasks[link.main.taskId].title;
          for (const other of link.others) result.titles[other.taskId] = data.tasks[other.taskId].title;
        }
        return { key, ...data.facts[key], ...link, available: available(key) };
      }) };
  }

  async message(chat, options) {
    const m = this.manager, rt = m.chatRuntime(chat.id);
    const key = chat.projectId+'/'+chat.id, teamRevision = chat.teamRevision;
    const version = m.tasks.version(chat);
    const check = () => {
      if (m.closed || m.closing || m.chat(chat.id) !== chat || m.chatRuntime(chat.id) !== rt ||
          rt.removing || rt.membershipTask || chat.teamRevision !== teamRevision || m.tasks.pending.has(key) ||
          m.tasks.version(chat) !== version || String(m.tasks.cached(chat)?.revision) !== options.revision) conflict();
      m.storage.inspectChat(m.project(chat.projectId),chat);
    };
    // The report already verified this ID and digest. Only a direct cold
    // request needs the background reader to prepare the source first.
    const data = m.tasks.cached(chat), ready = rt.readyReport;
    const message = data && ready && ready.teamRevision === teamRevision &&
      ready.revision === data.revision && ready.version === version
      ? this.get(chat,data,options) : await m.accounting.page(chat,options);
    check();
    const result = await m.readTeamBody(chat,message);
    check();
    return result;
  }

  plan(owner, data, id) {
    const plan = this.plans.get(id);
    if (!plan || plan.owner !== owner || !sameRevision(plan.before, data) || plan.until <= Date.now()) conflict();
    return plan;
  }

  request(owner, chatId, route, params, body) {
    const m = this.manager, chat = m.chat(chatId), project = m.project(chat.projectId);
    const now = Date.now();
    for (const [id, plan] of this.plans) if (plan.until <= now) this.plans.delete(id);
    m.progress.ensure(chat);
    const state = m.tasks.read(project, chat), { data } = state;
    if (!route && !body) {
      const options = Object.fromEntries(params);
      if (Object.keys(options).length !== params.size) invalid();
      return this.get(chat, data, options, owner);
    }
    if (params.size || !body || !Number.isSafeInteger(body.revision)) invalid();
    const check = () => {
      const runtime = m.chatRuntime(chatId);
      if (m.closed || m.closing || m.removing.has(project.id) || runtime.removing || runtime.membershipTask ||
          data.revision !== body.revision) conflict();
    };
    if (route === 'preview') {
      check();
      const source = this.source(owner, chat, body);
      const changes = command(data, body, source);
      const id = randomUUID();
      const plan = { ...changes, owner, before: data, body, id, until: now + LIFE };
      if (this.plans.size >= 16) this.plans.delete(this.plans.keys().next().value);
      this.plans.set(id, plan);
      return changesPage(plan, 0);
    }
    if (route !== 'commit') invalid();
    fields(body, ['operationId','previewId','revision']);
    const { operationId: id, previewId } = body;
    if (!uuid(id) || !uuid(previewId)) invalid();
    const receipt = digest(body);
    const result = r => ({ revision: r.revision, focus: r.focus, operationId: r.id });
    const known = data.history.find(r => r.id === id) ?? data.noops?.find(r => r.id === id);
    if (known) {
      if (known.receipt !== receipt) conflict();
      return result(known);
    }
    check();
    const plan = this.plan(owner, data, previewId);
    const { record } = plan;
    const { changed,entry,draft } = confirmation(data,plan,body);
    if (changed) closeTargets(draft, record.changes, slot => {
      const agent = chat.agents.find(a => memberKey(a) === slot);
      if (agent) return m.storage.journal(chatId, agent.id).dialogue.state.last;
    });
    m.tasks.publish(project, chat, state, draft, () => {
      check();
      this.plan(owner, data, previewId);
      this.source(owner, chat, plan.body);
    });
    this.plans.delete(previewId);
    if (changed) {
      for (const [k, p] of this.plans) if (sameRevision(p.before, data)) this.plans.delete(k);
      m.events.emit('state', { scope: 'tasks', chatId, revision: entry.revision });
    }
    return result(entry);
  }
}
