import { editorError } from './layout.mjs';

function plus(a, b) {
  if (!Number.isSafeInteger(a + b)) throw editorError('invalid', 'errors.selection.range');
  return a + b;
}

// Preserve the decimal representation reported by the driver, even when
// small costs were serialized in exponential notation.
function decimalSum(values) {
  let units = 0n, scale = 0;
  for (const value of values) {
    const [mantissa, exp = '0'] = String(value).split('e');
    const [whole, frac = ''] = mantissa.split('.');
    const digits = frac.length - Number(exp);
    const next = Math.max(scale, digits);
    units = units * 10n ** BigInt(next - scale) + BigInt(whole + frac) * 10n ** BigInt(next - digits);
    scale = next;
  }
  const text = String(units).padStart(scale + 1, '0');
  const result = scale ? text.slice(0, -scale) + '.' + text.slice(-scale) : text;
  if (!Number.isFinite(Number(result))) throw editorError('invalid', 'errors.selection.range');
  return result;
}

export function metricsFor(row) {
  const start = Date.parse(row.started), end = Date.parse(row.at);
  const duration = Number.isSafeInteger(end - start) && end >= start ? end - start : null;
  const u = row.usage;
  return { started: row.started, finished: row.at, duration,
    outcome: ['ok', 'failed', 'interrupted'].includes(row.outcome) ? row.outcome : 'unknown',
    incomplete: Boolean(row.incomplete), model: row.model || null, cost: row.cost ?? null,
    usage: u && { ...u, total: u.input + u.output, freshInput: u.input - u.cached,
      freshTotal: u.input - u.cached + u.output, share: u.input ? u.cached / u.input : null } };
}

export function totals(items) {
  const s = { selected: items.length, measured: 0, timed: 0, priced: 0, knownReasoning: 0,
    incomplete: 0, outcomes: { ok: 0, failed: 0, interrupted: 0, unknown: 0 },
    input: null, cached: null, output: null, reasoning: null, total: null,
    freshInput: null, freshTotal: null, share: null, duration: null, elapsed: null, costs: [] };
  const costs = new Map();
  let earliest = Infinity, latest = -Infinity;
  for (const { usage, started, finished, duration, outcome, incomplete, cost } of items) {
    s.outcomes[outcome]++;
    if (incomplete) s.incomplete++;
    if (duration !== null) {
      s.timed++;
      s.duration = plus(s.duration ?? 0, duration);
      earliest = Math.min(earliest, Date.parse(started));
      latest = Math.max(latest, Date.parse(finished));
    }
    if (usage) {
      s.measured++;
      for (const key of ['input', 'cached', 'output', 'total', 'freshInput', 'freshTotal'])
        s[key] = plus(s[key] ?? 0, usage[key]);
      if (usage.reasoning != null) {
        s.knownReasoning++;
        s.reasoning = plus(s.reasoning ?? 0, usage.reasoning);
      }
    }
    if (cost) {
      s.priced++;
      const { unit, source, amount } = cost;
      const key = JSON.stringify([unit, source]);
      if (!costs.has(key)) costs.set(key, { unit, source, values: [] });
      costs.get(key).values.push(amount);
    }
  }
  if (s.timed) s.elapsed = plus(latest, -earliest);
  if (s.input) s.share = s.cached / s.input;
  for (const { unit, source, values } of costs.values())
    s.costs.push({ unit, source, measured: values.length, amount: decimalSum(values) });
  return s;
}
