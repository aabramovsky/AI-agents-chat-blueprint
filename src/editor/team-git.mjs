// This module runs only in the chat worker. Never use the UI preview or
// the persisted header cache to authorize a task or attest a publication.
import path from 'node:path';
import { buildIndex, recipientsOf } from '../core/views.mjs';
import { normalizeSnapshot, readBinding, participantIdentity } from '../core/identity.mjs';
import { parseId, isValidNewId } from '../core/ids.mjs';
import { parseMessage } from '../core/format.mjs';
import { sha256 } from '../core/store.mjs';
import { signature, validReceipt } from '../core/message-intent.mjs';
let lastPage;
// Verify local origin using the immutable intent and the actual publication.
// During the short interval before receipt cleanup the same proof is in the draft.
function localCreation(ctx, raw, id, files) {
  if (!isValidNewId(id)) return false;
  const missing = Symbol();
  let proof = ctx.state.readJson(ctx.state.sentPath(id), missing);
  if (proof === missing) {
    // ENOENT between the two reads can be the winner cleaning its draft.
    // Do not read an attachment a second time. Transient I/O must leave
    // the page cursor unchanged so that its next scan can finish the link.
    const meta = ctx.state.readJson(path.join(ctx.state.outgoingDir(id),'identity.json'));
    proof = meta?.intent ?? ctx.state.readJson(ctx.state.sentPath(id));
  }
  return validReceipt(proof,id) && proof.v === 2 && proof.taskId === raw.fields.taskId &&
    proof.message === raw.sha && proof.files === sha256(JSON.stringify(files.map(a => JSON.stringify(a)).sort()));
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
  const { store } = ctx, binding = readBinding(store);
  const bridge = binding?.revision ?? null;
  head ??= store.head();
  if (!head || after && bridge !== revision) throw Error('chat changed');
  if (since === head && revision === bridge) return { head, revision: bridge, rows: [], next: null };
  // Pinned pages share one tree. For ordinary appends ask Git only for
  // changed entries. A merge or a legacy broadcast requires a full roster.
  const key = JSON.stringify([ctx.root,head,since,revision,bridge,broadcasts]);
  if (!lookup && lastPage?.key !== key) {
    const delta = since && revision === bridge && !broadcasts.length && store.additions(since,head,0);
    const tree = delta && !delta.some(m=>m.fields.toAll) ? delta : store.listMessages(head);
    const previous = !delta && since && bridge===revision && store.isAncestor(since,head)
      ? new Map(store.listMessages(since).map(x=>[x.id,x.blob])) : new Map();
    const wide = new Set(broadcasts);
    const entries = tree.filter(x=>previous.get(x.id)!==x.blob || wide.has(x.id));
    lastPage = {key,tree,entries};
  }
  const tree = lookup ? store.listMessages(head) : lastPage.tree;
  const entries = lookup ? tree.filter(x=>lookup.has(x.id)) : lastPage.entries;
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
      if (!row.bad && localCreation(ctx,raw,id,files)) row.createdHere = true;
    }
    rows.push(row);
  }
  return { head, revision: bridge, rows, next: after + slice.length < entries.length ? after + slice.length : null };
}
