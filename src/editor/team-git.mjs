// This module runs only in the chat worker. Never use the UI preview or
// the persisted header cache to authorize a task or attest a publication.
import { realpathSync } from 'node:fs';
import { buildIndex, recipientsOf } from '../core/views.mjs';
import { snapshot } from '../core/chat.mjs';
import { normalizeSnapshot, readBinding, wireId, participantIdentity } from '../core/identity.mjs';
import { parseId, isReadableId, isValidNewId } from '../core/ids.mjs';
import { parseMessage, validateNew, isAssignment } from '../core/format.mjs';
import { sha256 } from '../core/store.mjs';
import { signature } from '../core/message-intent.mjs';

const exact = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(k => names.includes(k));
const proof = (value, file = false) => exact(value, file ? ['sha','size','name'] : ['sha','size']) &&
  Number.isSafeInteger(value.size) && value.size >= 0 && typeof value.sha === 'string' && /^[a-f0-9]{64}$/.test(value.sha);

function validRequest(q, f) {
  return typeof q.all === 'boolean' && proof(q.body) && Array.isArray(q.files) && q.files.every(a => proof(a, true)) &&
    exact(f, ['createdAt','from','to','thread','type','needsReply','urgent','status','inReplyTo','closes',
      'supersedes','participant','attachments','taskStage']) &&
    typeof f.createdAt === 'string' && Number.isFinite(Date.parse(f.createdAt)) &&
    typeof f.thread === 'string' && typeof f.urgent === 'boolean' && typeof f.needsReply === 'boolean' &&
    Array.isArray(f.to) && Array.isArray(f.closes) && f.closes.every(v => typeof v === 'string' && isReadableId(v)) &&
    f.inReplyTo === null && f.supersedes === null && f.participant === null &&
    Array.isArray(f.attachments) && f.attachments.every(a => exact(a, ['name','sha256']) && typeof a.name === 'string');
}

export function checkSender(ctx, { root, me, message: q }) {
  const snap = snapshot(ctx), binding = snap.binding, f = q.fields;
  const wire = wireId(binding, me);
  if (!validRequest(q, f) || root !== realpathSync(ctx.root) || ctx.config.machine !== q.machine ||
      (binding?.revision ?? null) !== q.bridgeRevision || participantIdentity(binding, wire).localAgentId !== me ||
      !isValidNewId(q.id) || parseId(q.id).from !== wire || f.from !== wire || f.type === 'participant' ||
      f.taskId || f.taskFrom || f.inReplyTo || f.supersedes || f.displayName ||
      !(q.mode === 'new' || q.mode === 'auto' && isAssignment(f)) ||
      !snap.index.rosterIds.includes(wire) || validateNew(f, '', { roster: snap.index.rosterIds }).length ||
      snap.index.byId.has(q.id) || f.attachments.length !== q.files.length ||
      f.attachments.some((a,i) => a.name !== q.files[i].name || a.sha256 !== q.files[i].sha)) return false;
  return ctx.state.participant(me)?.session?.sid === 'editor';
}

const known = new Map();
function headers(store, entries) {
  // Pin hits for the whole page. A miss near the start can evict a later hit.
  const cached = entries.map(e => known.get(e.blob));
  const blobs = store.readBlobs(entries.filter((_, i) => !cached[i]).map(e => e.blob));
  return entries.map(({ id, blob }, i) => {
    let raw = cached[i];
    if (!raw) {
      const bytes = blobs.get(blob), parsed = parseMessage(bytes);
      const end = bytes.indexOf('\n---\n') + 5;
      raw = { fields: parsed.fields, valid: parsed.valid, bad: parsed.diagnostics.some(d => d.code === 'bad-task'),
        sha: sha256(bytes), header: signature(bytes.subarray(0, end)), body: signature(bytes.subarray(end)) };
      if (known.size >= 4096) known.delete(known.keys().next().value);
      known.set(blob, raw);
    }
    return { id, ...raw };
  });
}

// Only old broadcasts need a roster. Resolve against the pinned tree, including
// Core's fallback for chats without cards. Never trust the on-disk header cache.
let lastRoster;
function rosterAt(ctx, head, binding, tree) {
  const key = JSON.stringify([ctx.root,head,binding]);
  if (lastRoster?.key !== key) {
    const messages = [];
    for (let i=0; i<tree.length; i+=64) messages.push(...headers(ctx.store, tree.slice(i,i+64)));
    const { rosterIds } = buildIndex(normalizeSnapshot(ctx, head, messages, binding));
    lastRoster = { key, rosterIds };
  }
  return lastRoster;
}

export function messagePage(ctx, { head, after = 0, since, revision, broadcasts = [] }, lookup) {
  const { store } = ctx, binding = readBinding(ctx.root);
  const bridge = binding?.revision ?? null;
  head ??= store.head();
  if (!head || after && bridge !== revision) throw Error('chat changed');
  if (since === head && revision === bridge) return { head, revision: bridge, rows: [], next: null };
  const previous = since && bridge === revision && store.isAncestor(since, head)
    ? new Map(store.listMessages(since).map(x => [x.id, x.blob])) : new Map();
  // A legacy broadcast's effective audience can grow without changing its
  // blob. Revisit these IDs on a new head, including roster-only changes.
  const wide = new Set(broadcasts);
  const tree = store.listMessages(head);
  const entries = tree.filter(x => lookup ? lookup.has(x.id) : previous.get(x.id) !== x.blob || wide.has(x.id));
  const slice = entries.slice(after, after + 64);
  const originals = headers(store, slice).filter(m => m.valid && m.fields.type !== 'participant');
  const rows = [];
  const mapped = normalizeSnapshot(ctx, head, originals, binding);
  const index = mapped.some(m => m.fields.toAll) ? rosterAt(ctx, head, binding, tree) : null;
  for (const [i, raw] of originals.entries()) {
    const { id, fields: f } = mapped[i];
    const recognized = who => !binding || participantIdentity(binding, who).installationId;
    const bad = raw.bad || !recognized(f.from) || parseId(id)?.from !== raw.fields.from;
    const sources = [...new Set([f.inReplyTo, f.supersedes, f.taskFrom].filter(Boolean))];
    const row = { id, from: f.from, to: recipientsOf(mapped[i], index), ...(f.toAll && { broadcast: true }),
      type: f.type, thread: f.thread, at: f.createdAt, sources,
      sha: raw.sha, bad, stage: f.taskStage ?? (['review','review-request'].includes(f.type) ? 'review' : 'work') };
    // Previous deliveries used local names. Accept those only for blobs
    // on the verified pre-connection boundary, never for a namesake peer.
    if (raw.fields !== f) row.localRecipients = row.to.map(who => participantIdentity(binding, who).localAgentId).filter(Boolean);
    if (lookup) {
      if (f.taskId) row.task = f.taskId;
    } else if (f.taskId && !bad) {
      const files = [];
      for (const a of f.attachments) {
        const bytes = store.readAttachment(id, a.name, head);
        if (!bytes || sha256(bytes) !== a.sha256) { row.bad = true; break; }
        files.push({ name: a.name, ...signature(bytes) });
      }
      row.claim = { taskId: f.taskId, header: raw.header, body: raw.body, files };
    }
    rows.push(row);
  }
  return { head, revision: bridge, rows, next: after + slice.length < entries.length ? after + slice.length : null };
}
