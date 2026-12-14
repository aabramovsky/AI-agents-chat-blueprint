import { digest } from './turn-history.mjs';
import { fields, invalid, label } from './task-commands.mjs';
import { usage } from './token-usage.mjs';
import { modelName, count } from './measurement.mjs';
import { validCost } from './turn-cost.mjs';

const categories = ['input','read','write','write5m','write1h','output','reasoning'];
export const day = s => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10) === s;
const isoDay = t => count(t) && t < 253402300800000 ? new Date(t).toISOString().slice(0,10) : null;

// Keep prices and totals exact up to display, including small exponential provider values.
export function decimal(values) {
  let value = 0n, scale = 0;
  for (const [rate,n = 1,shift = 0] of values) {
    const [raw,exp = '0'] = String(rate).split('e');
    const [w,f = ''] = raw.split('.');
    const precision = f.length + shift - Number(exp), next = Math.max(scale,precision);
    value = value * 10n ** BigInt(next-scale) + BigInt(w+f) * BigInt(n) * 10n ** BigInt(next-precision);
    scale = next;
  }
  const digits = String(value).padStart(scale+1,'0');
  return scale ? (digits.slice(0,-scale)+'.'+digits.slice(-scale)).replace(/\.?0+$/,'') : digits;
}

export function tariff(table) {
  if (table == null) return null;
  fields(table,['schema','version','rates']);
  label(table.version,80,true);
  if (table.schema !== 1 || Buffer.byteLength(JSON.stringify(table)) > 262144 ||
      !Array.isArray(table.rates) || !table.rates.length || table.rates.length > 500) invalid();
  const ids = new Set(), index = new Map();
  for (const row of table.rates) {
    fields(row,['id','harness','model','unit','from','until',...categories]);
    for (const key of ['id','harness','model']) if (label(row[key],256,true) !== row[key]) invalid();
    if (ids.has(row.id) || !['USD','credits'].includes(row.unit) || !day(row.from) ||
        row.until !== null && (!day(row.until) || row.until <= row.from) ||
        'write' in row && ('write5m' in row || 'write1h' in row)) invalid();
    ids.add(row.id);
    for (const key of categories) if (key in row && (typeof row[key] !== 'string' ||
        !/^(0|[1-9]\d{0,14})(\.\d{1,12})?$/.test(row[key]))) invalid();
    const key = JSON.stringify([row.harness,row.model]), prior = index.get(key) ?? [];
    if (prior.some(p => (!p.until || p.until > row.from) && (!row.until || row.until > p.from))) invalid();
    prior.push(row);
    index.set(key,prior);
  }
  return { hash:digest(table), table, index };
}

function sample(u, detail = {}) {
  if (!u || !usage(u.input,u.cached,u.output,u.reasoning)) return null;
  const { write,five,hour } = detail;
  const split = count(write) && write <= u.input-u.cached;
  return { input:u.input, read:detail.readMissing ? null : u.cached, write:split ? write : null,
    ...(split && count(five) && count(hour) && five+hour===write && {five,hour}),
    output:u.output, reasoning:u.reasoning ?? null, missing:!!(detail.readMissing || detail.writeMissing) };
}

function same(total, calls) {
  return total && calls.length && calls.every(c => c.sample) && ['input','read','output','reasoning','write'].every(k =>
    total[k] === null || (calls.every(c=>c.sample[k] !== null) && calls.reduce((n,c)=>n+c.sample[k],0) === total[k]));
}

// A compatibility label can come from user settings. Never use it as an execution witness.
export function evidence(provider, end, metrics) {
  const m = end?.measurement?.version === 1 && end.measurement.source === provider ? end.measurement : null;
  const legacy = provider === 'opencode' && end && !Object.hasOwn(end,'measurement');
  const calls = [], raw = m?.calls ?? (legacy && end.modelSteps);
  if (Array.isArray(raw)) for (const c of raw.slice(0,256)) {
    const s = sample(c?.usage,c ?? {});
    calls.push({ ordinal:calls.length+1, model:c?.interval ? null : modelName(c?.model), sample:s,
      observed:count(c?.observed) ? c.observed : null, interval:!!c?.interval,
      context:c?.interval ? null : s?.input ?? null, limit:count(c?.limit) ? c.limit : null,
      cost:validCost(c?.cost) ? c.cost : null });
  }
  const total = sample(metrics.usage,m ?? {});
  // Old Claude summaries cannot distinguish an omitted cache read from zero.
  // Keep the recorded total, but count only unambiguous cache observations.
  if (!m && provider==='claude' && total?.read===0) total.read=null;
  const full = !!(!metrics.incomplete && !m?.partial && !m?.truncated && same(total,calls));
  const models = [...new Set(calls.map(c=>c.model).filter(Boolean))];
  let model = modelName(m?.model) ?? (legacy && !metrics.incomplete ? modelName(end.model) : null);
  const contradictory = !!model && models.some(id=>id!==model);
  if (contradictory || calls.some(c=>c.interval)) model = null;
  if (!model && !contradictory && full && models.length === 1 && calls.every(c=>c.model)) model = models[0];
  const execution = m?.execution ?? (legacy && !metrics.incomplete && (model || full) ? 'started' : 'unknown');
  return { execution, total, calls, full, model, models, legacy:!m,
    partial:!!(metrics.incomplete || m?.partial || m?.truncated || contradictory), truncated:!!m?.truncated,
    sent:count(m?.sent) ? m.sent : null, observed:count(m?.observed) ? m.observed : null,
    compactions:m?.compactions ?? [] };
}

function parts(s,rate,provider) {
  const values = [], unknown = [];
  const put = (n,...keys) => {
    if (!n) return;
    const price = rate[keys[0]];
    if (price === undefined || !keys.every(k=>rate[k]!==undefined && decimal([[rate[k]]])===decimal([[price]])))
      unknown.push({keys,n});
    else values.push({keys,n,price});
  };
  const writes = 'write' in rate ? ['write'] : ['write5m','write1h'];
  const read = s.read ?? 0;
  if (s.read !== null) put(read,'read');
  if (s.write !== null) {
    if ('five' in s && !('write' in rate)) {
      put(s.five,'write5m'); put(s.hour,'write1h');
    } else put(s.write,...writes);
  }
  const possibleWrite = s.write === null && !(provider === 'codex' && !writes.some(k => k in rate));
  put(s.input-read-(s.write??0),'input',...(s.read===null?['read']:[]),...(possibleWrite?writes:[]));
  if ('reasoning' in rate) {
    if (s.reasoning === null) put(s.output,'output','reasoning');
    else { put(s.output-s.reasoning,'output'); put(s.reasoning,'reasoning'); }
  } else put(s.output,'output');
  return { values,unknown };
}

export function estimate(info, provider, rates, date = null) {
  const lines = [], reasons = new Set();
  if (!rates) return {lines,reasons:['noRates']};
  const add = (s,model,observed,ordinal) => {
    const reject = reason => { reasons.add(reason); lines.push({ordinal,model,reason}); };
    if (!s) return reject('noUsage');
    if (!model) return reject('noModel');
    const options = rates.index.get(JSON.stringify([provider,model]));
    if (!options) return reject('noRate');
    const begin = date ?? isoDay(info.sent), end = date ?? isoDay(observed);
    if (!begin || !end || !date && observed < info.sent) return reject('noTime');
    const r = options.find(p=>p.from<=begin && (!p.until || p.until>end));
    if (!r) return reject(begin===end?'noRate':'noTime');
    const {values,unknown} = parts(s,r,provider);
    if (unknown.length || s.missing) reasons.add('noSplit');
    const amount = !values.length && unknown.length ? null : decimal(values.map(({n,price})=>[price,n,6]));
    lines.push({ordinal,model,begin,end,rate:r.id,unit:r.unit,amount,values,unknown});
  };
  if (info.partial || !info.total) reasons.add('partial');
  const richerTotal = info.model && info.total?.five != null &&
    info.calls.some(c=>c.sample?.write && c.sample.five==null);
  // Missing model on one step must not hide the measured price of its neighbours.
  // Prefer the complete aggregate when it has stronger evidence than the steps.
  const detailed = info.full && !richerTotal && (!info.model ||
    info.calls.every(c=>c.model && !c.sample.missing && (info.total.write==null || c.sample.write!=null)));
  // A compatible token total may cover only an observed suffix of OpenCode.
  // Its unproven model cannot replace the price evidence on individual steps.
  const stepsOnly = provider==='opencode' && !info.legacy && !info.model && info.partial &&
    info.calls.some(c=>c.model && c.sample);
  if (detailed || stepsOnly || !info.total && info.calls.length) {
    for (const c of info.calls) add(c.sample,c.model,c.observed,c.ordinal);
  } else add(info.total,info.model,info.observed,null);
  return {lines,reasons:[...reasons]};
}
