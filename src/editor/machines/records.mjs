// Stored chat records are the durable outbox. Telegram receipts never mean model reads.
import { watch } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { encodeRecord, decodeRecord, toText } from './wire.mjs';
import { programError } from '../layout.mjs';

const INTERVALS = [15000, 60000, 300000, 900000, 3600000];
/** A refusal of the record exchange: canonical Russian message, its catalog descriptor and the kind that stops the link. */
const fail = (key, params) => { throw Object.assign(programError(key, params), { kind: 'bridge-conflict' }); };
export function createRecordSync({ links, registry, open, save, send, seal, changed = () => {}, now = Date.now }) {
  const workers = new Map(), watchers = new Map(), signals = new Map(), heads = new Map(), retries = new Map();
  const dirty = new Set(), requested = new Set();
  const probes = new Map(), lastRequest = new Map();
  let online = false, closed = false;
  function defer(pairId) {
    const previous = retries.get(pairId), step = Math.min(previous?.step ?? 0, 5);
    retries.set(pairId, { step: step + 1, at: now() + [5000, 15000, 60000, 300000, 900000, 3600000][step] });
  }
  const ready = row => row.state === 'active' && registry.getPeer(row.pairId)?.state === 'ready';
  const rowFor = (pairId, conversationId) => links().find(row => row.pairId === pairId && row.conversationId === conversationId);
  const interval = step => INTERVALS[Math.min(step, INTERVALS.length - 1)] * (step > 1 ? .9 + Math.random() * .2 : 1);
  function problem(row, error) {
    // An own refusal keeps its catalog descriptor next to the canonical text; a foreign one stays literal.
    const text = String(error.message);
    row.error = text.slice(0, 240);
    if (error.i18n && text.length <= 240) row.errorI18n = error.i18n; else delete row.errorI18n;
    if (['bridge-conflict', 'store-mismatch', 'store-missing'].includes(error.kind)) row.state = 'error';
    save(); changed();
  }
  async function local(row) {
    const link = await open(row.chatId);
    if (!watchers.has(row.chatId)) {
      try {
        const watcher = watch(path.dirname(link.signalFile), () => { dirty.add(row.chatId); schedule(row.pairId); });
        watcher.unref(); watchers.set(row.chatId, watcher);
      } catch { /* a cheap signal check below covers unsupported filesystem watches */ }
    }
    return link;
  }
  async function head(row, link) {
    const signal = link.signal(), previous = heads.get(row.chatId);
    if (dirty.delete(row.chatId) || !previous || signal !== signals.get(row.chatId)) {
      const value = await link.call('bridgeHead');
      if (row.ack) await link.call('bridgeAck', { throughSeq: row.ack.seq, chainHash: row.ack.chainHash });
      heads.set(row.chatId, value); signals.set(row.chatId, signal);
    }
    return heads.get(row.chatId);
  }
  async function sendRecord(row, link, own, again = false) {
    const seq = (row.ack?.seq ?? 0) + 1;
    if (seq > own.seq) { row.sending = null; save(); return; }
    // Registration precedes any record and can be repeated without model work.
    const registration = JSON.stringify(own.registrations);
    if (again || row.registered !== registration) {
      await send(row.pairId, 'register', { conversationId: row.conversationId, registrations: own.registrations });
      row.registered = registration; save();
    }
    const [record] = await link.call('bridgeExport', { after: seq - 1, limit: 1 });
    if (!record || record.seq !== seq) fail('errors.machines.recordMissing');
    const frame = await seal(row.pairId, 'record', encodeRecord(record), row.sending?.seq === seq ? row.sending.packetId : undefined);
    const old = row.sending?.seq === seq ? row.sending : null;
    row.sending = { seq, packetId: frame.packetId, small: Boolean(toText(frame.frame)), attempts: (old?.attempts ?? 0) + 1,
      probes: old?.probes ?? 0, attemptedAt: now(), due: now() + interval(old?.probes ?? 0) };
    save(); // intent before upload, including an indeterminate HTTP outcome
    await send(row.pairId, null, frame.frame);
  }
  async function pump(pairId) {
    if (!online || closed) return;
    const probe = [];
    for (const row of links().filter(row => row.pairId === pairId && ready(row))) {
      try {
        const link = await local(row), own = await head(row, link);
        if (row.reconciling) { if (!row.reconcileDue || row.reconcileDue <= now()) probe.push(own); continue; }
        const force = requested.delete(row.chatId);
        if (force) { row.registered = null; await sendRecord(row, link, own, true); continue; }
        if ((row.ack?.seq ?? 0) >= own.seq) { if (row.sending) { row.sending = null; save(); } continue; }
        if (!row.sending || row.sending.seq !== (row.ack?.seq ?? 0) + 1) { await sendRecord(row, link, own); continue; }
        if (row.sending.due > now()) continue;
        const smallRetry = row.sending.small && row.sending.attempts < 3;
        row.sending.probes++; row.sending.attemptedAt = now(); row.sending.due = now() + interval(row.sending.probes);
        save();
        if (smallRetry) await sendRecord(row, link, own);
        else probe.push(own);
      } catch (error) {
        problem(row, error);
        if (row.state !== 'error') throw error;
      }
    }
    if (probe.length) await sendHeads(pairId, probe);
  }
  function schedule(pairId) {
    if (!online || closed || (retries.get(pairId)?.at ?? 0) > now()) return;
    if (workers.has(pairId)) { workers.get(pairId).again = true; return; }
    const work = { again: false, task: null };
    workers.set(pairId, work);
    work.task = (async () => {
      try { do { work.again = false; await pump(pairId); } while (work.again && online && !closed); }
      catch { defer(pairId); }
      finally { workers.delete(pairId); }
    })();
  }
  async function sendHeads(pairId, values) {
    const probeId = randomUUID();
    probes.set(pairId, { probeId, baselines: new Map(links().filter(r => r.pairId === pairId).map(r => [r.conversationId, r.ack?.seq ?? 0])) });
    for (const row of links().filter(r => r.pairId === pairId && r.reconciling)) {
      row.reconciledAt = now(); row.reconcileDue = now() + interval(row.reconcileAttempts ?? 0); row.reconcileAttempts = (row.reconcileAttempts ?? 0) + 1;
    }
    save();
    await send(pairId, 'heads', { probeId, heads: values.map(({ registrations, ...h }) => h) });
  }
  async function announce(pairId) {
    const rows = links().filter(row => row.pairId === pairId && ready(row)), values = [];
    for (const row of rows) {
      try { const link = await local(row); dirty.add(row.chatId); const { registrations, ...h } = await head(row, link); values.push(h); }
      catch (error) { problem(row, error); }
    }
    if (values.length) await sendHeads(pairId, values);
    schedule(pairId);
  }
  function arrived(pairId) {
    retries.delete(pairId);
    let updated = false;
    for (const row of links().filter(r => r.pairId === pairId && ready(r))) {
      if (row.sending && now() - (row.sending.attemptedAt ?? 0) >= 15000) {
        // A returning peer gets a prompt probe; documents still wait for request.
        row.sending.due = 0; row.sending.attemptedAt = now(); updated = true;
      }
      if (row.reconciling && now() - (row.reconciledAt ?? 0) >= 15000) {
        row.reconcileDue = 0; row.reconciledAt = now(); updated = true;
      }
    }
    if (updated) save();
    schedule(pairId);
  }
  async function receive(pairId, kind, data) {
    const peer = registry.getPeer(pairId);
    if (!peer?.scopes.includes('conversations')) fail('errors.machines.pairChatsOff');
    try {
    if (kind === 'heads') {
      if (!Array.isArray(data.heads) || data.heads.length > 100) fail('errors.machines.headsInvalid');
      for (const h of data.heads) {
        const row = rowFor(pairId, h.conversationId);
        if (!row || !ready(row)) continue;
        try {
          if (h.origin !== peer.peer.installationId || !Number.isSafeInteger(h.seq) || h.seq < 0 || !/^[a-f0-9]{64}$/.test(h.chainHash)) fail('errors.machines.headInvalid');
          const link = await local(row), pos = await link.call('bridgeReceived', { origin: h.origin });
          // An older heads snapshot can arrive after a newer record. Reply with
          // our stored position; only its source can compare it to current history.
          if (h.seq === pos.seq && h.chainHash !== pos.chainHash) fail('errors.machines.chainMismatch');
          await send(pairId, h.seq <= pos.seq ? 'ack' : 'request', { conversationId: row.conversationId, origin: h.origin,
            throughSeq: pos.seq, chainHash: pos.chainHash, ...(typeof data.probeId === 'string' ? { probeId: data.probeId } : {}) });
        } catch (error) { problem(row, error); }
      }
      return;
    }
    const record = kind === 'record' ? decodeRecord(data) : null;
    const row = rowFor(pairId, (record ?? data).conversationId);
    if (!row || !ready(row)) return;
    const link = await local(row);
    try {
      if (kind === 'register') {
        if (!Array.isArray(data.registrations) || data.registrations.length > 256) fail('errors.machines.registrationsInvalid');
        await link.call('bridgeRegister', { installationId: peer.peer.installationId, registrations: data.registrations });
      } else if (kind === 'record') {
        const pos = await link.call('bridgeImport', { record, installationId: peer.peer.installationId });
        await send(pairId, pos.missing ? 'request' : 'ack', { conversationId: row.conversationId, origin: peer.peer.installationId,
          throughSeq: pos.seq, chainHash: pos.chainHash });
        if (!pos.duplicate && !pos.missing) changed(row.chatId); // Only ordinary addressed delivery can invoke a model.
      } else if (kind === 'ack' || kind === 'request') {
        if (data.origin !== registry.identity().installationId) fail('errors.machines.ackOtherInstallation');
        await link.call('bridgeAck', data);
        const probe = probes.get(pairId), fresh = data.probeId && data.probeId === probe?.probeId;
        if (fresh && data.throughSeq < (probe.baselines.get(row.conversationId) ?? 0)) fail('errors.machines.recordsLost');
        if (fresh && row.reconciling) { row.reconciling = false; save(); changed(row.chatId); }
        if (data.throughSeq < (row.ack?.seq ?? 0)) {
          if (!fresh && kind === 'request') await announce(pairId);
          return; // delayed ACK/request is not evidence of rollback
        }
        if (data.throughSeq > (row.ack?.seq ?? 0) || !row.ack) {
          row.ack = { seq: data.throughSeq, chainHash: data.chainHash }; row.sending = null; row.error = null; delete row.errorI18n; save();
        }
        if (kind === 'request') {
          const previous = lastRequest.get(row.chatId);
          if (!previous || previous.seq !== data.throughSeq || now() - previous.at >= 15000) {
            lastRequest.set(row.chatId, { seq: data.throughSeq, at: now() }); requested.add(row.chatId);
          }
        }
        schedule(pairId);
      }
    } catch (error) {
      if (error.kind === 'registration-required') {
        const pos = await link.call('bridgeReceived', { origin: peer.peer.installationId });
        await send(pairId, 'request', { conversationId: row.conversationId, origin: peer.peer.installationId, throughSeq: pos.seq, chainHash: pos.chainHash });
      } else { problem(row, error); throw error; }
    }
    } finally { arrived(pairId); }
  }
  const timer = setInterval(() => {
    if (!online || closed) return;
    // Filesystem signal reads, never Git polling. Heads are computed only on a changed signal.
    for (const pairId of new Set(links().filter(ready).map(row => row.pairId))) schedule(pairId);
  }, 2000);
  timer.unref();
  return { receive, announce, schedule, arrived,
    async start() { online = true; retries.clear(); for (const id of new Set(links().filter(ready).map(r => r.pairId))) await announce(id); },
    stop() { online = false; },
    async close() { closed = true; online = false; clearInterval(timer); for (const w of watchers.values()) w.close(); await Promise.allSettled([...workers.values()].map(w => w.task)); },
  };
}
