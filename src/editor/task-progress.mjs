// Project the durable evidence of a turn into the local task document.
// Never write to the driver or retry an input from this code.
import { recalculate } from './team-links.mjs';
import { randomUUID } from 'node:crypto';
import { digest } from './turn-history.mjs';
import { ids, inspect } from './turn-view.mjs';
import { metricsFor } from './selection-totals.mjs';
import { conflict, uuid } from './task-commands.mjs';

export const memberKey = agent => digest([agent.id, agent.generation ?? null]);
export const currentTask = (data, agent) => data.flow?.members[memberKey(agent)] ?? { taskId: null, version: 0, start: 0 };

// A close (including undo of a creation) fences old pending selections even
// when the task is reopened before acknowledgement.
export function closeTargets(data, changes, lastSeq) {
  const closed = changes.filter(c => c.area === 'tasks' && (!c.after || c.after.closed && !c.before?.closed));
  if (!closed.length) return;
  const flow = data.flow = structuredClone(data.flow ?? { members: {}, starts: {}, closed: {} });
  for (const { key } of closed) {
    flow.closed[key] = data.revision;
    for (const [slot, choice] of Object.entries(flow.members)) if (choice.taskId === key) {
      // A late receipt can arrive on either side of this manual change.
      // Keep the last journal event covered by this particular selection.
      if (choice.selection) {
        const through = lastSeq(slot);
        if (through !== undefined) flow.starts[choice.selection].through = through;
        delete choice.selection;
      }
      choice.taskId = null;
      choice.version = data.revision;
    }
  }
}

function proof(input) {
  const accepted = input.history.filter(h => h.status === 'accepted' && h.key);
  if (!accepted.length || accepted.some(h => h.key !== accepted[0].key)) return null;
  const h = accepted[0];
  if (h.delivery !== 'turn' || !h.attempt) return null;
  if (input.request.claude && (input.executing?.key !== h.key || input.executing.attempt !== h.attempt)) return null;
  return h;
}

export function inputOutcome(input) {
  const h = input.history.at(-1);
  if (proof(input) || h?.status === 'accepted' && h.delivery === 'steer') return 'accepted';
  if (['rejected','cancelled'].includes(h?.status) && h.delivery !== 'steer') return 'refused';
  return 'unknown';
}

const pending = Symbol('unresolved task selection');

// Replay only a missing snapshot. Use proven selections in this journal and
// member generation, ordered by actual starts, not by input or receipt order.
function selectionAt(data, index, slot, input, retry) {
  let latest;
  for (const prior of index.inputs) {
    const r = prior.request;
    if (!r || r.mode === 'continue' || r.member !== input.request.member || prior.seq >= retry.seq) continue;
    const receipt = proof(prior);
    const start = receipt && data.flow?.starts[digest([slot, index.generation, receipt.key])];
    if (!start || start.id !== r.id) {
      // A queued marker may still lack its acceptance or its start. Never
      // fall back to the original task just because that proof is late.
      if ((r.id === input.request.after || prior.seq > input.seq) && inputOutcome(prior) !== 'refused') return pending;
      continue;
    }
    if (start.start >= retry.seq || start.selected === false) continue;
    if (!latest || start.start > latest.start) latest = start;
  }
  if (!latest) return input.request.taskId === null ? null : pending;
  if (!latest.selected) return pending;
  if (latest.through !== undefined && latest.through < retry.seq) return null;
  return latest.taskId;
}

function apply(data, chat, agent, index, input, turn, number) {
  const request = input.request, { mode, id, member, seen } = request;
  if (member !== (agent.generation ?? null) || !uuid(id)) return false;
  const start = number ? turn.start : turn.seq;
  if (!start || !turn.key || (number ? !turn.started : !turn.at)) return false;
  const slot = memberKey(agent);
  const previous = currentTask(data, agent);
  const identity = digest([slot, index.generation, turn.key]);
  const observed = data.flow?.starts[identity];
  if (observed?.end || observed && (!number || observed.id !== id)) return false;
  const changes = [], at = turn.started ?? turn.at;
  const explicit = mode !== 'continue';
  // A refused steer may be retried after an intervening queued selection.
  // Its original input seq stays unchanged. Inherit at the accepted start.
  const intervening = !explicit && request.after && previous.start > input.seq && previous.start < start;
  const receipt = proof(input);
  const retry = input.attemptTasks?.find(a => a.attempt === receipt?.attempt && a.key === turn.key);
  let taskId = request.taskId;
  if (observed) taskId = observed.taskId;
  else if (retry) taskId = retry.unknown ? selectionAt(data, index, slot, input, retry) : retry.taskId;
  else if (intervening) taskId = previous.taskId;
  if (taskId === pending) return pending;
  if (!observed && !explicit && !taskId) return false;
  const flow = data.flow ??= { members: {}, starts: {}, closed: {} };
  const revision = data.revision + 1;
  if (!observed) {
    if (mode === 'new') {
      if (!uuid(taskId) || data.tasks[taskId] || flow.closed[taskId]) conflict();
      const task = { id: taskId, title: request.title, parent: null, created: at, updated: at,
        author: 'owner', category: '', complexity: '', closed: false, decision: 'unrated' };
      data.tasks[taskId] = task;
      changes.push({ area: 'tasks', key: taskId, before: null, after: task });
    }
    const eligible = !taskId || (data.tasks[taskId]?.closed === false && !(flow.closed[taskId] > seen));
    const selected = explicit && eligible && start > previous.start && previous.version <= seen;
    if (selected) flow.members[slot] = { taskId, version: revision, start, selection: identity };
    flow.starts[identity] = { id, taskId, agent: agent.id, start, at, ...(explicit && { selected }) };
  }
  if (number) {
    const ref = ids(chat, agent, index, turn);
    const key = digest(ref);
    flow.starts[identity].end = key;
    // A fact left behind by a manual exclusion is also an explicit decision.
    if (taskId && data.tasks[taskId] && (!data.facts[key] || data.team?.turns[key] &&
        !data.history.some(h => h.kind !== 'automatic' && h.changes.some(c => c.area === 'links' && c.key === key))) && !data.links[key]) {
      const link = { main: { taskId, at, author: 'owner', method: explicit ? mode === 'new' ? 'marker' : 'choice' : 'inherited',
        confirmed: explicit, role: '', stage: '' }, mixed: false, others: [] };
      data.links[key] = link;
      changes.push({ area: 'links', key, before: null, after: link });
      data.sources[key] = member;
      data.facts[key] = { ref, number, name: request.name, member, provider: turn.provider ?? null,
        models: turn.models ?? [], configured: turn.configured ?? null, requested: turn.requested ?? null,
        metrics: metricsFor(turn) };
      if (data.team?.turns[key]) recalculate(data, changes);
    }
  }
  data.revision = revision;
  data.history.push({ id: randomUUID(), receipt: digest([identity, id, number ? turn.end : null]),
    kind: 'automatic', focus: taskId, at, revision, author: 'owner', changes });
  return true;
}

export class TaskProgress {
  constructor(manager) {
    this.manager = manager;
    this.checked = new WeakMap();
    this.settled = new WeakSet();
    this.failures = new Set();
  }

  observe(chatId, agentId, event) {
    if (!['input-status','turn-started','turn-completed'].includes(event.type)) return;
    if (event.type === 'input-status' && !['accepted','executing'].includes(event.data.status)) return;
    try {
      const chat = this.manager.chat(chatId);
      const agent = this.manager.agent(chat, agentId);
      this.sync(chat, agent);
    } catch {
      // A task write must never make StorageHealth repeat a committed event.
      if (!this.failures.has(chatId)) {
        this.failures.add(chatId);
        this.manager.events.emit('state', { scope: 'tasks', chatId });
      }
    }
  }

  ensure(chat) {
    for (const agent of chat.agents) this.sync(chat, agent);
    this.failures.delete(chat.id);
  }

  sync(chat, agent, options = {}) {
    const result = this.ownerSync(chat, agent, options);
    if (!options.preview) this.manager.teamLinks.sync(chat, agent);
    return result;
  }

  ownerSync(chat, agent, { preview = false, reader } = {}) {
    const m = this.manager;
    const journal = reader ?? m.storage.journal(chat.id, agent.id);
    const index = journal.dialogue.state;
    if (!journal.dialogue.byRequest.size || this.checked.get(journal) === index.hash) return;
    const starts = new Map();
    for (const input of journal.dialogue.byRequest.values()) {
      if (this.settled.has(input)) continue;
      const h = proof(input);
      if (h && (input.request.mode !== 'continue' || input.request.taskId || input.request.after || input.attemptTasks?.length)) starts.set(h.key, input);
    }
    if (!starts.size) return;
    const project = m.project(chat.projectId);
    const state = m.tasks.read(project, chat);
    const before = state.data;
    const work = [], unresolved = new Set();
    const visit = (turn, number) => {
      const input = starts.get(turn.key);
      if (!input) return;
      const old = before.flow?.starts[digest([memberKey(agent), index.generation, turn.key])];
      if (!old || number && !old.end) work.push([input, turn, number]);
      else if (old.end && !reader) this.settled.add(input);
    };
    index.rows.forEach((row, i) => visit(row, i + 1));
    if (index.open) visit(index.open, 0);
    if (work.length) {
      if (journal.problem) conflict();
      m.storage.inspectHistory(chat.id, agent.id);
      inspect(journal);
      const draft = structuredClone(before);
      let changed = false;
      for (const row of work) {
        const result = apply(draft, chat, agent, index, ...row);
        if (result === pending) unresolved.add(row[0]);
        else if (result) changed = true;
      }
      // A retry needs the choice established by prior journal events even
      // if publishing those events is temporarily impossible. Leave them
      // pending for the next normal sync.
      if (reader) return work.map(([,turn]) => turn.end);
      if (preview) return draft;
      if (changed) {
        const runtime = m.chatRuntime(chat.id);
        const removing = runtime.taskSnapshot;
        const guard = () => {
          if (runtime.removing && (!removing || removing.stamp !== state.stamp || removing.retired)) conflict();
        };
        guard();
        m.tasks.publish(project, chat, state, draft, guard);
        if (removing) removing.stamp = m.tasks.read(project, chat).stamp;
        m.events.emit('state', { scope: 'tasks', chatId: chat.id, revision: draft.revision });
      }
    }
    if (reader) return [];
    for (const [input,, number] of work) if (number && !unresolved.has(input)) this.settled.add(input);
    if (!unresolved.size) this.checked.set(journal, index.hash);
  }
}
