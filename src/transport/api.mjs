// Transport interface (specification, section 9.1) and the generic exchange for transports that carry
// single records rather than a whole Git history.
//
// A record transport provides:
//   name, capabilities
//   async publish(records, tctx) -> [{ id, result: 'accepted' | 'rejected' | 'unknown', retryable, detail }]
//   async receive(tctx, { limit }) -> { records: [{ id, bytes, attachments: [{ name, bytes }] }], done, gap, detail, position }
// `tctx.position` is the transport's own opaque position; the core stores it and passes it back, and it
// advances only after the returned records are in the store or were explicitly refused.
import { createGitTransport } from './git.mjs';
import { parseMessage } from '../core/format.mjs';
import { isReadableId, attachmentDir } from '../core/ids.mjs';
import { StoreError, sha256, MAX_PAYLOAD_BYTES } from '../core/store.mjs';

const registry = new Map([['git', config => createGitTransport(config)]]);
export function registerTransport(name, factory) { registry.set(name, factory); }

export function createTransport(ctx) {
  const config = ctx.config.transport;
  if (!config?.name) return null;
  const factory = registry.get(config.name);
  if (!factory) throw new Error(`unknown transport: ${config.name}`);
  return factory(config);
}

/** Put one received record into the store. Returns 'accepted' | 'duplicate' | { rejected: reason }. */
export function importRecord(ctx, record, transportName, { bridgeRevision = null } = {}) {
  if (!isReadableId(record.id)) return { rejected: 'invalid id' };
  const parsed = parseMessage(record.bytes);
  const declared = parsed.fields.attachments;
  const given = record.attachments ?? [];
  for (const a of declared) {
    const found = given.find(g => g.name === a.name);
    if (!found) return { rejected: `attachment is missing: ${a.name}`, retryable: true };
    if (sha256(found.bytes) !== a.sha256) return { rejected: `attachment is damaged: ${a.name}`, retryable: true };
  }
  try {
    const result = ctx.store.publish({ id: record.id, bytes: record.bytes, attachments: given.filter(g => declared.some(a => a.name === g.name)),
      author: parsed.fields.from || 'unknown', committer: `transport-${transportName}`, subject: `${parsed.fields.from || 'unknown'}: ${record.id}`, bridgeRevision });
    return result.duplicate ? 'duplicate' : 'accepted';
  } catch (error) {
    if (error instanceof StoreError && ['conflict', 'too-large', 'invalid'].includes(error.kind)) return { rejected: error.message, retryable: false };
    throw error;
  }
}

function recordOf(ctx, id) {
  const bytes = ctx.store.readMessageBytes(id);
  const parsed = parseMessage(bytes);
  const attachments = parsed.fields.attachments.map(a => ({ name: a.name, bytes: ctx.store.readAttachment(id, a.name) }))
    .filter(a => a.bytes);
  return { id, bytes, attachments, attachmentDir: attachmentDir(id) };
}

async function syncRecords(ctx, transport, { limit = 20 } = {}) {
  let received = 0;
  let published = 0;
  let gap = false;
  let detail = null;
  // Receive: page by page; the position is saved only after the page is in the store.
  for (let page = 0; page < 1000; page++) {
    const tstate = ctx.state.transport();
    const result = await transport.receive({ position: tstate.position ?? null }, { limit });
    const rejected = [];
    for (const record of result.records) {
      const outcome = importRecord(ctx, record, transport.name);
      if (outcome === 'accepted') received++;
      else if (typeof outcome === 'object') rejected.push({ id: record.id, reason: outcome.rejected, at: new Date().toISOString() });
    }
    if (rejected.some(r => /attachment is (missing|damaged)/.test(r.reason))) {
      // An incomplete record is not skipped: the position stays, the next exchange asks again.
      detail = rejected[0].reason;
      ctx.state.updateTransport(t => ({ ...t, lastIncomplete: rejected }));
      break;
    }
    ctx.state.updateTransport(t => ({ ...t, position: result.position ?? t.position ?? null,
      known: [...new Set([...(t.known ?? []), ...result.records.map(r => r.id)])],
      rejected: [...(t.rejected ?? []), ...rejected].slice(-200) }));
    gap = gap || Boolean(result.gap);
    if (result.done) break;
  }
  // Publish: everything in the store that this transport has neither delivered nor brought.
  const tstate = ctx.state.transport();
  const known = new Set(tstate.known ?? []);
  const pending = ctx.store.listMessages().map(e => e.id).filter(id => !known.has(id));
  if (pending.length) {
    const records = pending.map(id => recordOf(ctx, id)).filter(r => r.bytes.length + r.attachments.reduce((n, a) => n + a.bytes.length, 0)
      <= Math.min(transport.capabilities?.maxPayloadBytes ?? MAX_PAYLOAD_BYTES, MAX_PAYLOAD_BYTES));
    const results = await transport.publish(records, { position: tstate.position ?? null });
    const accepted = results.filter(r => r.result === 'accepted').map(r => r.id);
    published = accepted.length;
    const failed = results.filter(r => r.result !== 'accepted');
    if (failed.length) detail = `${failed.length} message(s) not confirmed by the transport: ${failed[0].detail ?? failed[0].result}`;
    ctx.state.updateTransport(t => ({ ...t, known: [...new Set([...(t.known ?? []), ...accepted])] }));
  }
  const state = detail ? 'error' : 'ok';
  const now = new Date().toISOString();
  ctx.state.updateTransport(t => ({ ...t, name: transport.name, state, gap,
    ...(state === 'ok' ? { lastOk: now, lastError: null } : { lastError: { at: now, detail } }) }));
  return { state, received, published, gap, detail };
}

/** One exchange through the configured transport. Returns { state, received, published, detail }. */
export async function syncOnce(ctx, transport = createTransport(ctx)) {
  if (!transport) return { state: 'none', received: 0, published: 0, detail: null };
  if (transport.sync) return transport.sync(ctx);
  return syncRecords(ctx, transport);
}
