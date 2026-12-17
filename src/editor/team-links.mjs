// Recompute from the entire confirmed start, not the order of the Git/driver
// callbacks. Keep measurements in facts, keyed exactly as for owner selections.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { digest } from './turn-history.mjs';
import { ids } from './turn-view.mjs';
import { metricsFor } from './selection-totals.mjs';

export const emptyTeam = () => ({ messages: {}, turns: {} });

export function importMessages(data, rows, changes) {
  const team = data.team ??= emptyTeam();
  for (const row of rows) {
    const { claim, createdHere, ...message } = row;
    const old = team.messages[row.id];
    if (old && old.sha !== row.sha) throw Error('Message changed');
    if (claim) {
      const issue = data.issues?.[row.id] ?? (createdHere && { mode:'new', at:row.at, claim });
      if (issue && !row.bad && !row.sources.length && equal(issue.claim, claim)) {
        const id = claim.taskId;
        if (issue.mode === 'new' && !data.tasks[id] && !data.flow?.closed[id]) {
          const task = { id, title: row.thread.slice(0,160) || row.from, parent: null, created: issue.at,
            updated: issue.at, author: row.from, category: '', complexity: '', decision: 'unrated', closed: false };
          data.tasks[id] = task;
          changes.push({ area: 'tasks', key: id, before: null, after: task });
        }
        if (data.tasks[id]) message.direct = id;
      } else if (!row.sources.length) message.bad = true;
    }
    if (!equal(old, message)) {
      team.messages[row.id] = message;
      changes.push({ area: 'message', key: row.id, before: old?.sha ?? null, after: row.sha });
    }
  }
}

// The source must already be visible to this author. Resolve in memory, never
// fetching a link supplied by a message. Cycles and conflicting parents stop.
export function resolveMessages(data) {
  const messages = data.team?.messages ?? {}, resolved = new Map();
  function visit(id, depth = 0) {
    if (resolved.has(id)) return resolved.get(id);
    const row = messages[id];
    if (!row || depth > 256) return null;
    resolved.set(id, null);
    const manual = data.teamChoices?.[id];
    let taskId = manual?.taskId ?? row.direct ?? null;
    if (!manual && !row.bad && row.sources.length) {
      const parents = row.sources.map(source => {
        const parent = messages[source];
        if (!parent || !(parent.from === row.from || parent.to.includes(row.from))) return null;
        return visit(source, depth + 1)?.taskId;
      });
      if (parents[0] && parents.every(t => t === parents[0])) taskId = parents[0];
    }
    const result = { taskId: data.tasks[taskId] ? taskId : null, stage: manual?.stage ?? row.stage };
    resolved.set(id, result);
    return result;
  }
  for (const id of Object.keys(messages)) visit(id);
  return resolved;
}

function confirmed(input, agent, history) {
  // Only the checked journal can attribute a past run to its original
  // member. A live context always requires the current generation.
  if (input.batch.member !== (agent.generation ?? null) &&
      (!input.modern || !input.id || history?.byId.get(input.id) !== input ||
       !Object.hasOwn(input.batch,'member'))) return null;
  const proofs = input.history.filter(h => h.status === 'accepted' && h.key && h.attempt);
  const h = proofs[0];
  if (!h || proofs.some(p => p.key !== h.key || p.delivery !== h.delivery)) return null;
  if (input.batch.claude && (input.executing?.attempt !== h.attempt || input.executing.key !== h.key)) return null;
  return h;
}

function evidence(input, h) {
  const { recipient, token, inline, offered, listed, reminder } = input.batch;
  return { attempt: h.attempt, delivery: h.delivery, input: input.seq, recipient, token, inline, offered, listed, reminder };
}

export function addressed(message, ref, recipient) {
  return message?.sha === ref.sha256 && (message.to.includes(recipient) || message.localRecipients?.includes(recipient));
}

function classify(data, resolved, deliveries) {
  const starts = new Set(), all = new Map();
  let unknown = false;
  for (const d of deliveries) {
    // None of the current shell drivers can attest that a printed read
    // reached the next model invocation. A notice is never a full prompt.
    if (!d.inline) {
      if (d.delivery === 'turn') unknown = true;
      continue;
    }
    for (const { id, sha256 } of d.offered) {
      const message = data.team.messages[id];
      const result = addressed(message, { sha256 }, d.recipient) ? resolved.get(id) : null;
      if (!result?.taskId) {
        if (d.delivery === 'turn') unknown = true;
        continue;
      }
      if (!all.has(result.taskId)) all.set(result.taskId, result.stage);
      if (d.delivery === 'turn') starts.add(result.taskId);
    }
  }
  return { all, main: !unknown && starts.size === 1 ? [...starts][0] : null };
}

export function activeContext(data, journal, agent, key) {
  const index = journal.dialogue.state;
  if (!key || index.open?.key !== key || index.open.gap || journal.problem) return null;
  const owner = data.flow?.starts[digest([digest([agent.id, agent.generation ?? null]), index.generation, key])];
  const deliveries = [];
  for (const input of journal.dialogue.team) {
    const h = confirmed(input, agent);
    if (h?.key === key) deliveries.push(evidence(input, h));
  }
  const { all, main } = classify(data, resolveMessages(data), deliveries);
  if (owner?.taskId) all.set(owner.taskId, '');
  const taskId = owner ? owner.taskId : main;
  if (!taskId || all.size !== 1 || !data.tasks[taskId] || data.tasks[taskId].closed) return null;
  return taskId;
}

export function trackInputs(data, chat, agent, journal, changes) {
  const index = journal.dialogue.state;
  const byKey = new Map();
  for (const input of journal.dialogue.team) {
    const h = confirmed(input, agent, journal.dialogue);
    if (!h) continue;
    const member = input.batch.member;
    if (!byKey.has(h.key)) byKey.set(h.key, {member,deliveries:[]});
    const group = byKey.get(h.key);
    if (group.member !== member) group.mixed = true;
    group.deliveries.push(evidence(input, h));
  }
  if (!byKey.size) return;
  const team = data.team ??= emptyTeam();
  index.rows.forEach((row, i) => {
    const group = byKey.get(row.key);
    if (!group || group.mixed || !row.started) return;
    const {member,deliveries} = group;
    const ref = ids(chat, agent, index, row), key = digest(ref);
    if (data.facts[key] && data.facts[key].member !== member) return;
    if (!data.facts[key]) {
      data.sources[key] = member;
      data.facts[key] = { ref, number: i + 1, name: agent.name, member, provider: row.provider ?? null,
        models: row.models ?? [], configured: row.configured ?? null, requested: row.requested ?? null,
        metrics: metricsFor(row) };
    }
    const prior = team.turns[key];
    if (equal(prior, deliveries)) return;
    team.turns[key] = deliveries;
    changes.push({ area: 'delivery', key, before: prior?.length ?? 0, after: deliveries.length });
  });
}

export function recalculate(data, changes) {
  if (!data.team) return;
  const resolved = resolveMessages(data);
  const protectedKeys = new Set();
  const undone = new Set(data.history.filter(e => e.undo).map(e => e.undo));
  for (const entry of data.history) {
    if (entry.kind === 'automatic' || entry.kind === 'labelMessage' || entry.kind === 'undo' || undone.has(entry.id)) continue;
    for (const c of entry.changes) if (c.area === 'links') protectedKeys.add(c.key);
  }
  for (const [key, deliveries] of Object.entries(data.team.turns)) {
    const before = data.links[key] ?? null;
    if (protectedKeys.has(key) || before?.main.method === 'manual') continue;
    const { main, all } = classify(data, resolved, deliveries);
    const f = data.facts[key];
    const assignment = taskId => ({ taskId, at: f.metrics.finished, author: f.ref.agentId,
      method: 'message', confirmed: false, role: '', stage: all.get(taskId) });
    const primary = before && before.main.method !== 'message' ? before.main : main && assignment(main);
    const others = [...all.keys()].filter(id => id !== primary?.taskId).map(assignment);
    const after = primary ? { main: primary, mixed: others.length > 0, others } : null;
    if (equal(before, after)) continue;
    if (after) data.links[key] = after;
    else delete data.links[key];
    changes.push({ area: 'links', key, before, after });
  }
}

export function finishTeamUpdate(data, changes, author) {
  if (!changes.length) return false;
  recalculate(data, changes);
  data.history.push({ id: randomUUID(), revision: ++data.revision, kind: 'automatic',
    receipt: digest(changes), at: new Date().toISOString(), focus: null, author, changes });
  return true;
}
