// Derived alongside TokenHistory. No message text or tool output in this index.
import { usage } from './token-usage.mjs';
import { validCost } from './turn-cost.mjs';
import { createHash } from 'node:crypto';

const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = value => typeof value === 'string' && value.length > 0 ? value : null;
const fields = (key, value) => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value;

export const digest = value => createHash('sha256').update(JSON.stringify(value, fields)).digest('hex');
const counters = u => u && usage(u.input, u.cached, u.output, u.reasoning);
const inputKey = data => JSON.stringify([data.runId, data.inputId]);

export class TurnHistory {
  constructor() {
    this.state = { version: 5, generation: null, hash: null, last: 0, session: 0, floor: 0,
      open: null, rows: [], inputs: [] };
    this.byId = new Map();
    this.byRequest = new Map();
    this.team = [];
    this.byBatch = new Map();
    this.teamVersion = 0;
    this.teamKeys = new Set();
  }

  static restore(saved, last, tokens) {
    const seq = n => Number.isSafeInteger(n) && n > 0 && n <= last;
    if (saved?.version !== 5 || saved.last !== last || !validHash(saved.generation) || !validHash(saved.hash) ||
        !Array.isArray(saved.rows) || saved.rows.length !== tokens.turns || !Array.isArray(saved.inputs) ||
        ![saved.session, saved.floor].every(n => n === 0 || seq(n))) return null;
    let previous = 0;
    for (const r of saved.rows) {
      if (!r || !seq(r.end) || r.end <= previous || !validHash(r.hash) || !seq(r.start) ||
          r.start <= previous || r.start > r.end || r.floor < previous || r.floor >= r.start ||
          !Number.isSafeInteger(r.floor) || !(r.session === 0 || seq(r.session)) || r.session > r.floor) return null;
      if (r.usage !== null && !counters(r.usage) || r.cost && !validCost(r.cost)) return null;
      previous = r.end;
    }
    if (saved.floor < previous || (saved.open && (!seq(saved.open.seq) || saved.open.seq <= saved.floor))) return null;
    if (tokens.rows.some(({ number, at, ...row }) => saved.rows[number - 1]?.at !== at ||
        digest(saved.rows[number - 1]?.usage) !== digest(counters(row)))) return null;
    const index = new TurnHistory();
    previous = 0;
    for (const input of saved.inputs) {
      if (!input || !seq(input.seq) || input.seq <= previous || !Array.isArray(input.history) ||
          input.history.some(e => !e || !seq(e.seq) || e.seq <= input.seq)) return null;
      if (input.batch) {
        index.team.push(input);
        index.byBatch.set(input.batch.token,input);
        for (const h of input.history) if (h.key && h.status === 'accepted') index.teamKeys.add(h.key);
      }
      if (input.request) {
        if (!input.id || !validHash(input.request.hash) || !id(input.request.id) || index.byRequest.has(input.request.id)) return null;
        index.byRequest.set(input.request.id, input);
      }
      if (input.id) {
        try {
          const pair = JSON.parse(input.id);
          if (!Array.isArray(pair) || pair.length !== 2 || !id(pair[1])) return null;
        } catch { return null; }
        index.byId.set(input.id, input);
      }
      previous = input.seq;
    }
    index.state = saved;
    return index;
  }

  add(event) {
    const { type, seq, at } = event, d = event.data ?? {}, s = this.state;
    s.hash = s.hash ? digest([s.hash, event]) : digest(event);
    s.generation ??= s.hash;
    s.last = seq;
    if (type === 'session') {
      s.open = null;
      s.floor = s.session = seq;
    } else if (type === 'notice' && d.code === 'execution-gap') {
      // The fragment marker bounds visible output only. It is neither a
      // turn-started event nor evidence linking any prompt to this interval.
      if (d.fragment && id(d.turnKey) && id(d.turnId)) {
        if (s.open) s.floor = seq - 1;
        s.open = { seq, native: d.turnId, key: d.turnKey, gap: true };
      } else {
        s.open = null;
        s.floor = seq;
      }
    } else if (type === 'notice' && d.code === 'storage-gap') {
      if (s.open) s.open.gap = true;
      else s.floor = seq;
    } else if (type === 'turn-started') {
      if (s.open) s.floor = seq - 1;
      s.open = { seq, at, provider: id(d.provider), configured: id(d.configured?.effort),
        requested: id(d.requested?.effort), native: id(d.turnId), key: id(d.turnKey), ...(d.incomplete && { gap: true }) };
    } else if (type === 'input') {
      const key = id(d.inputId) && inputKey(d);
      const input = { seq, id: key, session: s.session, delivery: d.delivery,
        modern: d.tracking === 1, history: [] };
      if (d.correlation) input.correlation = d.correlation;
      if (d.source === 'chat' && d.batch?.version === 1 && key) {
        input.batch = d.batch;
        this.team.push(input);
        this.byBatch.set(input.batch.token,input);
      }
      if (d.source === 'owner' && !d.origin && d.taskRequest?.version === 1 && key) {
        input.request = d.taskRequest;
        this.byRequest.set(d.taskRequest.id, input);
      }
      if (key) this.byId.set(key, input);
      s.inputs.push(input);
    } else if (type === 'input-status' || (type === 'notice' && ['input-failed', 'chat-delivery'].includes(d.code))) {
      const input = this.byId.get(inputKey(d));
      if (input && (input.modern || input.session === s.session)) {
        if (type === 'input-status' && d.correlation) input.correlation = d.correlation;
        if (input.request?.mode === 'continue' && d.status === 'sent' && d.delivery === 'turn' &&
            (d.taskAtStartUnknown === true || Object.hasOwn(d, 'taskAtStart')) && id(d.attemptId) && id(d.turnKey))
          (input.attemptTasks ??= []).push({ seq, attempt: d.attemptId, key: d.turnKey,
            ...(d.taskAtStartUnknown === true ? { unknown: true } : { taskId: d.taskAtStart }) });
        if (input.batch && (d.status === 'accepted' || d.status === 'executing')) {
          if (id(d.turnKey)) this.teamKeys.add(d.turnKey);
          this.teamVersion++;
        }
        if (d.status === 'executing') input.executing = { seq, key: id(d.turnKey), attempt: id(d.attemptId) };
        else input.history.push({ seq, status: type === 'notice' ? 'rejected' : d.status, key: id(d.turnKey),
          ...(type === 'notice' && d.code === 'chat-delivery' && d.release && {release:true}),
          attempt: id(d.attemptId), delivery: d.delivery, at });
      }
    } else if (type === 'turn-completed') {
      if (this.teamKeys.has(d.turnKey)) this.teamVersion++;
      const open = s.open;
      const matches = open && (!open.native || !d.turnId || open.native === d.turnId) &&
        (!open.key || open.key === d.turnKey);
      s.rows.push({ end: seq, hash: s.hash, start: matches ? open.seq : seq,
        session: s.session, floor: s.floor, key: id(d.turnKey), at,
        started: matches && open.at || null, outcome: id(d.outcome), usage: counters(d.usage) || null,
        ...(validCost(d.cost) ? { cost: { unit: d.cost.unit, amount: d.cost.amount, source: d.cost.source } } : {}),
        ...(matches && { provider: open.provider ?? null, configured: open.configured ?? null, requested: open.requested ?? null }),
        models: [...new Set([id(d.model), ...(Array.isArray(d.modelSteps) ? d.modelSteps.map(step => id(step?.model)) : [])].filter(Boolean))],
        ...(open?.gap || d.incomplete ? { incomplete: true } : {}),
        ...(d.model ? { model: d.model } : {}), ...(!matches ? { incomplete: true } : {}) });
      s.floor = seq;
      s.open = null;
    }
  }

  // One plan per open viewer, independent of later acknowledgements.
  select(row) {
    return this.selectMany([row]).get(row);
  }

  // Inputs can be replayed in a much later turn. Index both the local interval
  // and keys named by observations, without rescanning the log for every row.
  selectMany(rows) {
    const sets = new Map(rows.map(row => [row, new Map()]));
    const byKey = new Map(), candidates = new Map();
    for (const row of rows) if (row.key) {
      if (!byKey.has(row.key)) byKey.set(row.key, []);
      byKey.get(row.key).push(row);
    }
    let n = 0;
    for (const i of this.state.inputs) {
      while (n < rows.length && rows[n].end < i.seq) n++;
      const row = rows[n];
      const local = row && row.session === i.session && i.seq > row.floor;
      if (local) {
        sets.get(row).set(i.seq, i);
        if (!i.modern && i.seq < row.start && i.delivery === 'turn' && !i.history.length)
          candidates.set(row, candidates.has(row) ? null : i);
      }
      for (const h of i.history) {
        for (const related of byKey.get(h.key) ?? []) sets.get(related).set(i.seq, i);
      }
    }
    for (const [row, links] of sets) for (const [seq, i] of links) {
      const accepted = i.history.filter(h => h.status === 'accepted' && h.key);
      const keys = new Set(accepted.map(h => h.key));
      const receipt = keys.size === 1 && accepted.find(h => h.key === row.key);
      let link = 'unknown';
      if (i.modern) {
        if (receipt) link = 'confirmed';
        else if (keys.size === 1) { links.delete(seq); continue; }
      } else if (!i.history.length && !row.incomplete &&
        (candidates.get(row) === i || i.delivery === 'steer' && seq > row.start)) link = 'approximate';
      const history = i.history.filter(h => h.status !== 'admitted' ||
        !accepted.some(known => known.attempt === h.attempt));
      const sent = receipt?.attempt && history.find(h => h.status === 'sent' && h.attempt === receipt.attempt);
      const order = i.correlation && receipt ? receipt.seq : sent?.seq ?? seq;
      links.set(seq, { link, history, order, delivery: receipt?.delivery });
    }
    return sets;
  }
}
