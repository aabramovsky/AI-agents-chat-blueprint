// Account-level observations never enter the conversation or a session journal.
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { readJsonFile, writeJsonFile } from './layout.mjs';

const providers = ['codex', 'claude', 'opencode'];
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
const id = s => typeof s === 'string' && /^[a-zA-Z0-9._:/-]{1,120}$/.test(s) ? s : null;
const amount = n => Number.isFinite(n) && n >= 0;
const pct = n => amount(n) && n <= 100 ? n : null;
const time = n => Number.isSafeInteger(n) && n > 0 && n < 8640000000000000 ? n : null;
const seconds = n => amount(n) ? time(n * 1000) : null;
const status = s => ['allowed', 'allowed_warning', 'rejected'].includes(s) ? s : null;

function codexRows(data, updated = new Set()) {
  const rows = [];
  // /read includes both the compatibility view and the map. /updated sends one view.
  const map = data?.rateLimitsByLimitId;
  const keyed = map && Object.keys(map).length > 0;
  const entries = keyed ? Object.entries(map) : [['codex', data?.rateLimits]];
  for (const [key, entry] of entries) {
    const name = id(entry?.limitId ?? key);
    if (!name) continue;
    // An explicit empty bucket withdraws its two windows. A malformed event
    // or a missing anonymous view must not withdraw any known bucket.
    if (entry?.primary === null && entry.secondary === null && (keyed || id(entry.limitId)))
      updated.add(name);
    for (const window of ['primary', 'secondary']) {
      const item = entry?.[window];
      if (pct(item?.usedPercent) === null) continue;
      updated.add(name);
      rows.push({ key: name + ':' + window, name, window, general: name === 'codex',
        minutes: Number.isSafeInteger(item.windowDurationMins) && item.windowDurationMins > 0 ? item.windowDurationMins : null,
        used: item.usedPercent, reset: seconds(item.resetsAt) });
    }
  }
  return rows;
}

function claudeRows(info) {
  const state = status(info?.status);
  if (!state) return [];
  const name = id(info.rateLimitType ?? info.rate_limit_type) ?? 'unknown';
  // The SDK type of utilization alone does not specify its unit.
  return [{ key: name, name, general: ['five_hour', 'seven_day'].includes(name),
    status: state, reset: seconds(info.resetsAt ?? info.resets_at), used: null }];
}

function openCodeRows(data) {
  if (!data?.workspace?.id || typeof data.workspace.id !== 'string') return [];
  const rows = [];
  for (const name of ['rolling', 'weekly', 'monthly']) {
    const item = data.go?.[name];
    if (pct(item?.percent) === null || typeof item.limited !== 'boolean') continue;
    rows.push({ key: name, name, general: true, used: item.percent, reset: time(item.resetsAt),
      status: item.limited ? 'rejected' : 'allowed' });
  }
  for (const b of Array.isArray(data.budgets) ? data.budgets : []) {
    if (typeof b?.id !== 'string' || !b.id || !amount(b.limit) || !amount(b.spent) ||
        !['each','combined'].includes(b.scope) || !['all','models'].includes(b.coverage) || !['set','model'].includes(b.per)) continue;
    const models = (Array.isArray(b.models) ? b.models : []).filter(m => id(m?.providerID) && id(m.modelID))
      .map(m => ({ name: m.providerID + '/' + m.modelID, ...(amount(m.spent) ? { spent: m.spent } : {}) }));
    rows.push({ key: 'budget:' + hash(b.id), name: 'Console', general: false, reset: time(b.resetsAt),
      limit: b.limit, spent: b.spent, scope: b.scope, per: b.per, coverage: b.coverage, shared: b.shared === true, models,
      vendors: (Array.isArray(b.vendors) ? b.vendors : []).filter(id),
      ...(amount(b.inputPriceAtLeast) ? { minPrice: b.inputPriceAtLeast } : {}) });
  }
  return rows;
}

export function limitRows(provider, data) {
  return ({ codex: codexRows, claude: claudeRows, opencode: openCodeRows })[provider](data);
}

// Restore only fields produced by the current schema. A damaged local cache must
// not pass arbitrary data to the window or prevent a new measurement.
function historyRow(provider, row) {
  if (!time(row?.at) || !id(row.epoch) || !id(row.name) || !id(row.key) ||
      (row.reset !== null && !time(row.reset))) return null;
  const base = { at: row.at, epoch: row.epoch, key: row.key, name: row.name, reset: row.reset, general: row.general === true };
  if (provider === 'claude') return status(row.status) ? { ...base, used: null, status: row.status } : null;
  if (provider === 'codex') return ['primary', 'secondary'].includes(row.window) && pct(row.used) !== null
    ? { ...base, used: row.used, window: row.window, minutes: time(row.minutes) } : null;
  if (!/^[0-9a-f]{24}$/.test(row.workspace)) return null;
  base.workspace = row.workspace;
  if (['monthly','weekly','rolling'].includes(row.name))
    return status(row.status) && pct(row.used) !== null ? { ...base, used: row.used, status: row.status } : null;
  if (row.name !== 'Console' || !amount(row.spent) || !amount(row.limit) || !Array.isArray(row.models) ||
      !Array.isArray(row.vendors) || !['each','combined'].includes(row.scope) ||
      !['set','model'].includes(row.per) || !['all','models'].includes(row.coverage)) return null;
  return { ...base, spent: row.spent, limit: row.limit, scope: row.scope, per: row.per, coverage: row.coverage,
    shared: row.shared === true, vendors: row.vendors.filter(id), ...(amount(row.minPrice) ? { minPrice: row.minPrice } : {}),
    models: row.models.filter(m => id(m?.name)).map(m => ({ name: m.name, ...(amount(m.spent) ? { spent: m.spent } : {}) })) };
}

const initial = () => ({ epoch: randomUUID(), current: [], history: [], error: false, pending: null, seq: 0 });
export const freshness = 15 * 60 * 1000;

export class Limits {
  codexOrder = 0;

  constructor(dir, changed, now = Date.now) {
    this.file = path.join(dir, 'limits.json');
    this.changed = changed;
    this.now = now;
    this.sources = Object.fromEntries(providers.map(p => [p, initial()]));
    const stored = readJsonFile(this.file);
    if (stored.status === 'missing') return;
    if (stored.value?.version !== 1) { this.storageError = true; return; }
    // A new Manager cannot prove the current login from a plan name or an old reading.
    for (const p of providers) {
      const rows = stored.value[p];
      if (!Array.isArray(rows)) { this.storageError = true; continue; }
      this.sources[p].history = rows.slice(0, 1000).map(r => historyRow(p, r)).filter(Boolean);
      if (this.sources[p].history.length !== rows.length) this.storageError = true;
    }
  }

  snapshot(history = true) {
    const now = this.now();
    return { storageError: !!this.storageError, providers: providers.map(provider => {
      const s = this.sources[provider];
      return { provider, error: s.error, updating: !!s.pending, current: s.current.map(row => ({
        ...row, validUntil: s.error || row.epoch !== s.epoch ? 0 : Math.min(row.at + freshness, row.reset ?? Infinity),
      })), ...(history ? { history: s.history } : {}), asOf: now };
    }) };
  }

  invalidate(p) {
    const s = this.sources[p];
    if (!s) return;
    this.sources[p] = { ...initial(), history: s.history };
    if (p === 'codex') this.sources[p].origin = ++this.codexOrder;
    this.changed();
  }

  // Codex supplies no stable account key with a reading. Order processes by
  // launch, never by event arrival. A new live process takes over on its first
  // measurement, so an idle participant cannot mask the latest valid sample.
  register(p) {
    return p === 'codex' ? ++this.codexOrder : this.sources[p]?.epoch;
  }

  currentSource(p, origin) {
    const s = this.sources[p];
    return !!s && (p === 'codex' ? origin >= (s.origin ?? 0) : origin === s.epoch);
  }

  observeLive(p, data, origin) {
    if (!this.currentSource(p, origin)) return;
    this.observe(p, data, this.sources[p].epoch, { origin });
  }

  observe(p, data, epoch, { replace = false, origin } = {}) {
    let s = this.sources[p];
    if (this.closed || !s || s.epoch !== epoch) return;
    const workspace = p === 'opencode' && typeof data?.workspace?.id === 'string' ? hash(data.workspace.id) : null;
    if (s.workspace && s.workspace !== workspace) {
      this.invalidate(p);
      s = this.sources[p];
    }
    s.workspace = workspace;
    const updated = new Set();
    const rows = p === 'codex' ? codexRows(data, updated) : limitRows(p, data);
    if (!replace && !rows.length && !updated.size) return;
    if (p === 'codex' && origin !== undefined && s.origin !== origin) {
      s.origin = origin;
      s.epoch = randomUUID();
    }
    s.seq++;
    s.error = false;
    const at = this.now();
    const old = s.current;
    // An updated Codex limit describes both slots for that ID, even when
    // the secondary slot disappeared. Claude sends one window per event.
    const keep = replace ? [] : old.filter(v => v.epoch === s.epoch &&
      (p === 'codex' ? !updated.has(v.name) : !rows.some(r => r.name === v.name)));
    s.current = [...keep, ...rows.map(row => {
      const sample = { ...row, at, epoch: s.epoch, ...(workspace ? { workspace } : {}) };
      const previous = old.find(r => r.key === row.key);
      if (!previous || JSON.stringify({ ...previous, at }) !== JSON.stringify(sample)) {
        s.history.unshift(sample);
        if (s.history.length > 1000) s.history.length = 1000;
        this.schedule();
      }
      return sample;
    })];
    this.changed();
  }

  refresh(p, read) {
    const s = this.sources[p];
    if (this.closed || !s || s.pending) return s?.pending;
    if (p === 'codex') {
      // Fence previous app-servers before the first await. They may still
      // emit an old account's limits during this read or after its failure.
      s.origin = this.register(p);
      s.epoch = randomUUID();
      s.lastRead = this.now();
    }
    const seq = s.seq;
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 15000); timer.unref(); });
    s.pending = Promise.race([Promise.resolve().then(read), timeout]).then(data => {
      if (s.seq === seq) this.observe(p, data, s.epoch, { replace: true });
    }).catch(() => {
      if (s.seq === seq) s.error = true;
    }).finally(() => {
      clearTimeout(timer);
      s.pending = null;
      if (!this.closed && this.sources[p] === s) this.changed();
    });
    this.changed();
    return s.pending;
  }

  schedule() {
    this.write ??= setImmediate(() => this.flush());
  }

  flush() {
    if (!this.write) return;
    clearImmediate(this.write);
    this.write = null;
    const old = this.storageError;
    try {
      writeJsonFile(this.file, { version: 1, ...Object.fromEntries(providers.map(p => [p, this.sources[p].history])) });
      this.storageError = false;
    } catch { this.storageError = true; }
    if (!!old !== this.storageError) this.changed();
  }

  close() { this.closed = true; this.flush(); }
}
