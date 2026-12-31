import { lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { JournalParts } from './journal-parts.mjs';
import { AttachmentStore } from './attachments.mjs';
import { editorError, renderStored } from './layout.mjs';
import { digest } from './turn-history.mjs';
import { portable } from './task-commands.mjs';
import { validCost } from './turn-cost.mjs';
import { t } from '../i18n/node.mjs';
import { exportTurn } from './turn-export.mjs';

const PAGE = 200, LIFE = 15 * 60_000;
const invalid = () => { throw editorError('invalid', 'errors.turn.invalid'); };
const conflict = () => { throw editorError('conflict', 'errors.turn.changed'); };
const missing = () => { throw editorError('not-found', 'errors.turn.missing'); };
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const ids = (chat, agent, index, row) => ({
  projectId: chat.projectId, chatId: chat.id, agentId: agent.id, generation: index.generation,
  endSeq: row.end, digest: row.hash,
});

function find(rows, field, n) {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid][field] < n) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function usagePage(journal, chat, agent, before, all, language, tasks, unassigned = false) {
  const index = journal.dialogue.state;
  const page = journal.tokens.page(before);
  page.memberGeneration = agent.generation ?? null;
  page.taskRevision = tasks?.revision ?? null;
  if (all || unassigned) {
    const list = all ? index.rows : journal.tokens.rows;
    let pos = Math.min(before ?? list.length, list.length);
    page.rows = [];
    while (pos && page.rows.length < 100) {
      const item = list[--pos];
      const number = all ? pos + 1 : item.number;
      const row = index.rows[number - 1];
      if (unassigned && row && tasks.links[digest(ids(chat, agent, index, row))]) continue;
      const measured = all ? journal.tokens.rows[find(journal.tokens.rows, 'number', number)] : item;
      page.rows.push(measured?.number === number ? measured :
        { number, at: row.at, ...(row.usage && { excludedFromTotal: true }), ...(row.model && { model: row.model }), ...(row.cost && { cost: row.cost }) });
    }
    page.before = pos || null;
  }
  if (journal.number && page.rows.length) {
    try { inspect(journal); }
    catch {
      page.problem = t(language, 'errors.turn.changed');
      return page; // Raw counts are still visible, but do not issue trusted links.
    }
  }
  // A missing assignment can be deliberate. Only flag explicit starts that
  // have no confirmed target or whose target disappeared, not manual exclusions.
  const marked = new Set();
  for (const input of journal.dialogue.byRequest.values()) {
    if (!['new','use'].includes(input.request.mode)) continue;
    for (const h of input.history) if (h.key && h.delivery === 'turn') marked.add(h.key);
  }
  page.rows = page.rows.map(row => {
    const item = index.rows[row.number - 1];
    if (!item || journal.initializationFault && !journal.readableTail) return { ...row };
    const turnRef = ids(chat, agent, index, item), link = tasks?.links[digest(turnRef)];
    const task = link && { id: link.main.taskId, title: tasks.tasks[link.main.taskId].title, mixed: link.mixed, extra: link.others.length };
    const unresolved = !task && tasks && marked.has(item.key) && !tasks.facts[digest(turnRef)];
    return { ...row, turnRef, ...(task && { task }), ...(unresolved && { taskUnconfirmed: true }) };
  });
  return page;
}

function guard(manager, ref) {
  const chat = manager.chat(ref.chatId);
  const agent = manager.agent(chat, ref.agentId);
  if (chat.projectId !== ref.projectId) conflict();
  manager.storage.inspectHistory(chat.id, agent.id);
  return { chat, agent };
}

// A separate reader: a failed inspection must never trigger storage recovery,
// clear a writer's diagnostic or publish a replacement index.
export function inspect(journal) {
  if ((journal.initializationFault && !journal.readableTail) || journal.pendingWrite) conflict();
  const parts = new JournalParts(journal.file, { parent: journal.parts.parent, onRead: journal.parts.onRead });
  const inventory = parts.inventory();
  if (parts.problems.size || digest(parts.inspect()) !== digest(journal.chain)) conflict();
  const active = parts.activeStat(journal.number);
  if (!active || ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(k => active[k] !== journal.active?.[k])) conflict();
  // Index by part number, independent of directory/chain signatures during a rotation.
  const files = [inventory[0][1], ...inventory.slice(3).map(pair => pair[1])];
  if (journal.chain) parts.verifyClosed(journal.chain.closed, files, journal.parts.proofs);
  return { parts, files };
}

function verify(snapshot, current) {
  const { manager, ref, number, asOf, observed, active, files } = snapshot;
  const journal = current ?? snapshot.journal;
  const { agent } = guard(manager, ref);
  if (snapshot.expires < Date.now() || agent.generation !== snapshot.member ||
      (!current && journal !== manager.storage.journal(ref.chatId, ref.agentId))) conflict();
  const index = journal.dialogue.state;
  if (index.generation !== ref.generation || index.rows[number - 1]?.hash !== ref.digest ||
      index.last < asOf || (index.last === asOf && index.hash !== observed)) conflict();
  const checked = inspect(journal);
  if (journal.number < active || files.some((f, n) =>
      (n < active || asOf === index.last) && digest(f) !== digest(checked.files[n]))) conflict();
  // A concurrent append can change only the previously active part. Check its old
  // prefix against the observed hash even after that file becomes a closed part.
  if (index.last > asOf) {
    scan(checked.parts, journal, active, snapshot.witness);
  }
  return checked.parts;
}

function scan(parts, journal, n, witness) {
  const closed = journal.chain?.closed[n];
  const part = closed ? parts.scan(n, closed.first - 1, { closed, witness })
    : parts.scan(n, journal.previous, { first: journal.chain?.first, witness });
  if (!closed && journal.initializationFault && journal.readableTail && part.verified === part.events.length)
    parts.problems.delete(n);
  if (parts.problems.size || (!closed && part.sha256 !== journal.activeHash.copy().digest('hex'))) conflict();
  return part;
}

// Keep the current part and at most one source part for older inputs.
// A replay can move backward across a part boundary even during export.
function* read(parts, journal, numbers) {
  let { part, prior } = parts.turnCache ?? {};
  for (const seq of numbers) {
    const n = journal.number ? find(journal.chain.closed, 'last', seq) : 0;
    if (part?.n !== n) {
      if (prior?.n === n) [part, prior] = [prior, part];
      else {
        const { events } = scan(parts, journal, n);
        prior = part;
        part = { n, events, first: events[0]?.seq };
      }
    }
    parts.turnCache = { part, prior };
    const event = part.events[seq - part.first];
    if (event?.seq !== seq || !event.data || typeof event.data !== 'object') conflict();
    yield event;
  }
}

function* requested(row, links) {
  for (const seq of links.keys()) if (seq < row.start) yield seq;
  for (let seq = row.start; seq <= row.end; seq++) yield seq;
}

const text = value => typeof value === 'string' ? value : '';
const settings = value => value && ({ model: text(value.model), effort: text(value.effort) });
const safeUsage = u => u && ({ input: u.input, output: u.output, cached: u.cached, reasoning: u.reasoning });
function describe(view, event) {
  const { language, links } = view;
  const { seq, at, type } = event, d = event.data ?? {};
  const base = { seq, at, type };
  const local = (descriptor, value) => renderStored(language, descriptor, text(value));
  if (type === 'input') {
    const info = links.get(seq);
    if (!info) return null;
    const hidden = d.source === 'system' && d.systemKind !== 'initial-prompt';
    const content = hidden ? t(language, d.systemKind === 'recovery' ? 'ui.turn.recovery' : 'ui.turn.hidden') : text(d.text);
    const attachments = !hidden && Array.isArray(d.attachments) ? d.attachments.map(a => ({
      id: a.id, name: a.name, mode: a.mode, size: a.size, mime: a.mime,
    })) : [];
    return { ...base, source: d.source, inputId: d.correlation || d.source === 'system' ? undefined : d.inputId,
      channel: text(d.origin?.channel ?? d.origin?.source), text: content,
      queuedAt: d.queuedAt, delivery: info.delivery ?? d.delivery, link: info.link, attempts: info.history.map(({ at, delivery, status }) => ({ at, delivery, status })), attachments };
  }
  if (type === 'text' && d.done !== false) return { ...base, channel: d.channel, text: text(d.text) };
  // Export only explicit fields, before localization. In particular a
  // Codex approval can include the local cwd in both detail and detailI18n.
  if (view.portable) {
    if (type === 'approval') return { ...base, status: d.status, decision: d.decision, name: t(language, 'ui.turn.approval') };
    if (type === 'notice') return { ...base, text: t(language, d.code === 'input-failed' ? 'ui.turn.failedInput' : 'ui.turn.notice') };
    if (type === 'tool') return { ...base, name: text(d.name), status: d.status,
      ...(view.full && { text: d.outputI18n ? t(language, 'ui.turn.tool') : text(d.output) }) };
  }
  if (type === 'tool') return { ...base, item: d.itemId ? digest([view.snapshotId, d.itemId]) : '', name: text(d.title || d.name),
    status: d.status, text: local(d.outputI18n, d.output) };
  if (type === 'approval') return { ...base, decision: d.decision, name: local(d.titleI18n, d.title), text: local(d.detailI18n, d.detail) };
  if (type === 'notice') return { ...base, text: d.code === 'input-failed'
    ? t(language, 'ui.turn.failedInput') : local(d.i18n, d.text) };
  return null;
}

function summarize(view, end, begin, measured) {
  const done = end.data ?? {}, start = begin?.data ?? {};
  const duration = Date.parse(end.at) - Date.parse(begin?.at);
  return { number: view.number, started: begin?.at, finished: end.at,
    duration: Number.isFinite(duration) && duration >= 0 ? duration : null,
    outcome: done.outcome, provider: text(start.provider), model: text(done.model),
    requested: settings(start.requested), configured: settings(start.configured),
    modelSteps: Array.isArray(done.modelSteps) ? done.modelSteps.map(s => ({ model: text(s.model), usage: safeUsage(s.usage) })) : [],
    usage: safeUsage(measured), cost: validCost(done.cost) ? { unit: done.cost.unit, amount: done.cost.amount, source: done.cost.source } : null,
    incomplete: !begin || Boolean(start.incomplete || done.incomplete) || view.gap || view.damaged, tools: view.tools, errors: view.errors };
}

function open(manager, ref, all, owner, firstPage) {
  const { chat, agent } = guard(manager, ref);
  const journal = manager.storage.journal(chat.id, agent.id);
  const index = journal.dialogue.state, i = find(index.rows, 'end', ref.endSeq);
  const row = index.rows[i];
  if (!row || row.end !== ref.endSeq) missing();
  if (row.hash !== ref.digest || index.generation !== ref.generation) conflict();
  const { files, parts } = inspect(journal);
  const measured = journal.tokens.rows;
  const position = find(measured, 'number', i + 1);
  const hasCounts = measured[position]?.number === i + 1;
  if (!all && !hasCounts) invalid();
  const relative = delta => {
    const other = all ? index.rows[i + delta] : index.rows[measured[position + delta]?.number - 1];
    return other && ids(chat, agent, index, other);
  };
  const view = { manager, journal, ref, owner, language: manager.language, member: agent.generation,
    number: i + 1, name: agent.name, links: journal.dialogue.select(row), normal: [], unknown: [],
    files, active: journal.number, asOf: index.last, observed: index.hash,
    snapshotId: randomUUID(), expires: Date.now() + LIFE, all, previous: relative(-1), next: relative(1),
    tools: 0, errors: 0, gap: false, damaged: Boolean(journal.problem), cursors: new Map() };
  view.witness = { size: Number(journal.active.size), sha256: journal.activeHash.copy().digest('hex') };
  return collect(view, parts, row, row.usage, firstPage);
}

function collect(...args) {
  const steps = collectSteps(...args);
  let step;
  do { step = steps.next(); } while (!step.done);
  return step.value;
}

function* collectSteps(view, parts, row, measured, firstPage) {
  const { journal } = view;
  const tools = new Set(), texts = new Map();
  let begin, end, count = 0;
  for (const event of read(parts, journal, requested(row, view.links))) {
    if (++count % PAGE === 0) yield;
    const { seq, data: d, type } = event;
    if (seq === row.end) {
      if (type !== 'turn-completed') conflict();
      end = event;
      continue;
    }
    if (seq === row.start && type === 'turn-started') begin = event;
    if (row.key && d?.turnKey && d.turnKey !== row.key && type !== 'input') continue;
    if (type === 'notice' && d?.code === 'storage-gap') view.gap = true;
    if (type === 'notice' && d?.code === 'execution-gap' && d.fragment) continue; // Header already warns.
    const visible = describe(view, event);
    if (!visible) continue;
    if (type === 'tool') {
      const key = d.itemId || seq;
      if (!tools.has(key)) { view.tools++; tools.add(key); }
      if (visible.status === 'failed') view.errors++;
    }
    if (type === 'text' && d.itemId) {
      const key = JSON.stringify([d.itemId, d.channel]);
      if (texts.has(key)) view.normal[texts.get(key)] = null;
      texts.set(key, view.normal.length);
    }
    const section = visible.link === 'unknown' ? view.unknown : view.normal;
    if (section.length < PAGE) firstPage?.set(seq, visible);
    section.push(seq);
  }
  const order = seq => view.links.get(seq)?.order ?? seq;
  view.normal = view.normal.filter(Boolean).sort((a, b) => order(a) - order(b));
  view.header = summarize(view, end, begin, measured);
  return view;
}

function* projected(view, parts, numbers) {
  for (const event of read(parts, view.journal, numbers)) {
    const item = describe(view, event);
    if (!item) conflict();
    yield item;
  }
}

function preview(view, parts, seq, id) {
  if (!view.normal.includes(seq)) missing();
  const [input] = projected(view, parts, [seq]);
  const original = input.attachments?.find(a => a.id === id);
  if (!original || original.mode !== 'image' || !view.member) missing();
  const files = attachmentStore(view);
  const record = files.get(id);
  if (['mode', 'name', 'size', 'mime'].some(k => record[k] !== original[k])) conflict();
  return files.preview(id);
}

function attachmentStore(view) {
  const { chatId, agentId } = view.ref;
  const { storage } = view.manager;
  return new AttachmentStore(storage.chatDir(chatId), agentId, {
    paths: storage.attachmentDirs(chatId), editorHome: storage.home, chatId, generation: view.member,
    guard: () => storage.inspectHistory(chatId, agentId),
  });
}

function present(view, attachment) {
  try {
    if (!view.member) return false;
    const file = attachmentStore(view).get(attachment.id);
    if (file.mode !== attachment.mode || file.name !== attachment.name || file.size !== attachment.size) return false;
    if (file.mode === 'reference') return true; // Never stat an external reference.
    const stat = lstatSync(file.path);
    return stat.isFile() && stat.size === file.size;
  } catch { return false; }
}

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const positive = value => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));

function page(view, parts, section, offset, initial) {
  const numbers = view[section].slice(offset, offset + PAGE);
  let cursor = null;
  if (offset + PAGE < view[section].length) {
    const next = offset + PAGE;
    cursor = view[section + 'Pages'].get(next);
    if (!cursor) {
      cursor = randomUUID();
      view[section + 'Pages'].set(next, cursor);
      view.cursors.set(cursor, { section, offset: next });
    }
  }
  // Reuse projection during the opening request only. Never pin the text
  // (or tool output) in an expiring snapshot.
  const items = initial && numbers.every(n => initial.has(n))
    ? numbers.map(n => initial.get(n)) : Array.from(projected(view, parts, numbers));
  if (section === 'normal') for (const item of items) {
    for (const file of item.attachments ?? []) if (!present(view, file)) file.unavailable = true;
  }
  return section === 'normal' ? { events: items, cursor } : { unknown: items, unknownCursor: cursor };
}

// Selections share one journal boundary, independent of the single-view LRU.
export function captureSelection(manager, owner, scope, member, refs, reader) {
  const { chat, agent } = guard(manager, scope);
  const journal = reader ?? manager.storage.journal(chat.id, agent.id);
  const index = journal.dialogue.state;
  if (index.generation !== scope.generation || (agent.generation ?? null) !== member) conflict();
  const { files } = inspect(journal);
  const entries = [...refs].sort(([a], [b]) => a - b).map(([end, fingerprint]) => {
    const i = find(index.rows, 'end', end), row = index.rows[i];
    if (!row || row.end !== end || row.hash !== fingerprint) conflict();
    return { ref: ids(chat, agent, index, row), row, number: i + 1 };
  });
  const links = journal.dialogue.selectMany(entries.map(e => e.row));
  for (const entry of entries) entry.links = links.get(entry.row);
  const project = manager.project(chat.projectId);
  let taskRevision = null;
  if (!reader) try {
    manager.progress.ensure(chat);
    const { data } = manager.tasks.read(project, chat);
    taskRevision = data.revision;
    for (const entry of entries) {
      const key = digest(entry.ref);
      entry.tasks = portable(data, key);
      if (entry.tasks.length && data.sources[key] !== (agent.generation ?? null))
        entry.rebind = { key, taskId: entry.tasks[0].taskId };
    }
  } catch { /* an unreadable assignment store cannot prevent dialogue export */ }
  return { manager, journal, owner, taskRevision, language: manager.language, member: agent.generation, name: agent.name,
    projectName: project.name, chatName: chat.name, entries, ref: entries[0].ref, number: entries[0].number,
    files, active: journal.number, asOf: index.last, observed: index.hash,
    snapshotId: randomUUID(), expires: Date.now() + LIFE, damaged: Boolean(journal.problem),
    witness: { size: Number(journal.active.size), sha256: journal.activeHash.copy().digest('hex') } };
}

function selectionView(snapshot, { ref, number, links }) {
  return { ...snapshot, ref, number, links, tools: 0, errors: 0, gap: false,
    normal: [], unknown: [], cursors: new Map(), normalPages: new Map(), unknownPages: new Map() };
}

export function selectedTurn(snapshot, entry, parts) {
  return collect(selectionView(snapshot, entry), parts, entry.row, entry.row.usage);
}

export function portableTurn(snapshot, entry, parts, full) {
  const view = selectionView(snapshot, entry);
  view.portable = true;
  view.full = full;
  return collectSteps(view, parts, entry.row, entry.row.usage);
}

export { read as readEvents, verify, projected, page, preview, attachmentStore, invalid, conflict, missing, hash, uuid, positive, LIFE };

export class TurnViews {
  constructor(manager) {
    this.manager = manager;
    this.snapshots = new Map();
  }

  request(owner, chatId, agentId, end, params, action) {
    const { projectId, generation, digest: fingerprint, snapshotId, cursor, scope, inputSeq, attachmentId } = Object.fromEntries(params);
    const allowed = ['projectId', 'generation', 'digest', 'snapshotId', 'scope', 'taskId', 'taskRevision', 'teamTurn',
      ...(action === 'preview' ? ['inputSeq', 'attachmentId'] : action ? [] : ['cursor'])];
    for (const key of params.keys()) if (!allowed.includes(key) || params.getAll(key).length !== 1) invalid();
    if (!positive(end) || !projectId || projectId.length > 200 || !hash(generation) || !hash(fingerprint) ||
        ![undefined, 'all', 'measured'].includes(scope) ||
        (cursor !== undefined && !uuid(cursor)) || (snapshotId !== undefined && !uuid(snapshotId)) ||
        ((cursor || action) && !snapshotId) ||
        (action === 'preview' && (!positive(inputSeq) || !uuid(attachmentId)))) invalid();
    const ref = { chatId, agentId, endSeq: Number(end), projectId, generation, digest: fingerprint };
    const all = scope === 'all';
    for (const [id, v] of this.snapshots) if (v.expires < Date.now()) this.snapshots.delete(id);
    try {
      const initial = snapshotId ? null : new Map();
      let view = this.snapshots.get(snapshotId);
      if (snapshotId) {
        if (!view || view.owner !== owner || view.all !== all || digest(ref) !== digest(view.ref)) conflict();
      } else {
        if (params.has('taskId') || params.has('taskRevision') || params.has('teamTurn')) {
          const taskId = params.get('taskId'), key = digest(ref);
          const { chat, agent } = guard(this.manager, ref);
          const { data } = this.manager.tasks.read(this.manager.project(projectId), chat);
          const link = data.links[key];
          const allowedLink = params.has('teamTurn')
            ? !params.has('taskId') && params.get('teamTurn') === key && data.team?.turns[key]
            : uuid(taskId) && link && [link.main, ...link.others].some(a => a.taskId === taskId);
          if (!all || !allowedLink || String(data.revision) !== params.get('taskRevision') ||
              data.sources[key] !== (agent.generation ?? null)) conflict();
        }
        view = open(this.manager, ref, all, owner, initial);
        view.normalPages = new Map();
        view.unknownPages = new Map();
        if (this.snapshots.size >= 32) this.snapshots.delete(this.snapshots.keys().next().value);
        this.snapshots.set(view.snapshotId, view);
      }
      const parts = verify(view);
      if (action === 'preview') return preview(view, parts, Number(inputSeq), attachmentId);
      if (action === 'export' && (view.damaged || view.journal.problem)) conflict();
      if (action === 'export') return exportTurn(view, projected(view, parts, view.normal), () => verify(view));
      if (cursor) {
        const offset = view.cursors.get(cursor);
        if (!offset) conflict();
        return page(view, parts, offset.section, offset.offset);
      }
      return { turnRef: ref, snapshotId: view.snapshotId, asOf: view.asOf, header: view.header,
        previous: view.previous, next: view.next, agentName: view.name, unknownCount: view.unknown.length,
        ...page(view, parts, 'normal', 0, initial), ...page(view, parts, 'unknown', 0, initial) };
    } catch (error) {
      if (error.i18n) throw error;
      conflict();
    }
  }
}
