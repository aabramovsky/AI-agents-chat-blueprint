// Input includes cache reads. Output includes reasoning. Keep the normalized
// counters and versioned estimates only, never raw provider responses.
import { validCost } from './turn-cost.mjs';
const count = n => Number.isSafeInteger(n) && n >= 0;

// The window describes the latest model call, including cached input. Neither
// the thread total nor a multi-call turn total describes the current context.
export function windowSample(used, limit) {
  return count(used) && used > 0 ? { used, limit: count(limit) && limit > 0 ? limit : null } : null;
}

export function codexWindow(value) {
  const last = value?.last;
  if (!last) return null;
  const used = last.totalTokens ?? (count(last.inputTokens) && count(last.outputTokens)
    ? last.inputTokens + last.outputTokens : null);
  return windowSample(used, value.modelContextWindow);
}

export function usage(input, cached, output, reasoning = null) {
  if (![input, cached, output].every(count) || !count(input + output) || cached > input ||
      (reasoning !== null && (!count(reasoning) || reasoning > output))) return null;
  return { input, cached, output, reasoning };
}

export function claudeUsage(value) {
  if (!value) return null;
  const cached = value.cache_read_input_tokens ?? 0;
  const created = value.cache_creation_input_tokens ?? 0;
  if (![value.input_tokens, created, cached].every(count)) return null;
  return usage(value.input_tokens + created + cached, cached, value.output_tokens,
    value.output_tokens_details?.thinking_tokens);
}

const codexCounts = value => value && usage(value.inputTokens, value.cachedInputTokens,
  value.outputTokens, value.reasoningOutputTokens);

// Codex reports thread-wide cumulative usage, possibly several times per turn.
// Start from the first call's 'last' on a resumed thread. Subtract cumulative
// samples within the turn so repeated notifications contribute nothing.
export class CodexTurnUsage {
  observe(value) {
    const total = codexCounts(value?.total);
    if (!total || this.invalid) return { gap:true };
    const last = codexCounts(value.last);
    if (!this.base) {
      if (!last) return { gap:true };
      this.base = difference(total, last);
      if (!this.base) { this.invalid = true; return { gap:true }; }
    }
    const delta = difference(total, this.total ?? this.base);
    const repeated = this.total && delta && !delta.input && !delta.output;
    this.total = total;
    if (!delta) { this.invalid = true; return { gap:true }; }
    if (repeated) return;
    return { usage:delta, interval:!last || Object.keys(delta).some(key => delta[key] !== last[key]) };
  }

  result() {
    return !this.invalid && this.total ? difference(this.total, this.base) : null;
  }
}

function difference(a, b) {
  return usage(a.input - b.input, a.cached - b.cached, a.output - b.output,
    a.reasoning === null || b.reasoning === null ? null : a.reasoning - b.reasoning);
}

// One index per agent journal. Its order is the order of durable completions;
// provider turn IDs may be reused after a restart (Claude starts again at t1).
export class TokenHistory {
  rows = [];
  costs = new Map();
  turns = 0;
  input = 0;
  cached = 0;
  output = 0;

  snapshot() {
    return { ...this.summary(), rows: this.rows, costs: [...this.costs.values()], contextWindow: this.contextWindow ?? null };
  }

  static restore(saved) {
    if (!saved || ![saved.turns, saved.input, saved.cached, saved.output].every(count)
        || !count(saved.input + saved.output) || saved.cached > saved.input || !Array.isArray(saved.rows)
        || saved.rows.length !== saved.measured || saved.rows.length > saved.turns || !Array.isArray(saved.costs)) return null;
    let previous = 0;
    for (const row of saved.rows) {
      if (!row || !count(row.number) || row.number <= previous || row.number > saved.turns
          || !usage(row.input, row.cached, row.output, row.reasoning) || (row.cost && !validCost(row.cost))) return null;
      previous = row.number;
    }
    const costs = new Map();
    for (const cost of saved.costs) {
      if (!cost || typeof cost.unit !== 'string' || !Number.isFinite(cost.amount) || cost.amount < 0
          || !count(cost.measured) || cost.measured > saved.turns || costs.has(cost.unit)) return null;
      costs.set(cost.unit, cost);
    }
    const context = saved.contextWindow;
    if (context != null && (!windowSample(context.used, context.limit) || (context.model !== undefined && typeof context.model !== 'string')))
      return null;
    const result = new TokenHistory();
    const { turns, input, cached, output, rows } = saved;
    Object.assign(result, { turns, input, cached, output, rows, costs, contextWindow: context });
    return result;
  }

  add(event) {
    if (event?.type === "session" && ["new", "recovered"].includes(event.data?.origin)) this.contextWindow = null;
    if (event?.type !== "turn-completed") return;
    this.turns++;
    const context = event.data?.contextWindow;
    this.contextWindow = windowSample(context?.used, context?.limit);
    if (this.contextWindow && typeof context.model === 'string') this.contextWindow.model = context.model;
    // Providers can report a price independently of token counters. Return
    // every completion to the exporter, but paginate only measured token rows.
    const row = { number: this.turns, at: event.at };
    const { model, cost, usage: raw } = event.data ?? {};
    if (typeof model === 'string' && model) row.model = model;
    if (validCost(cost)) {
      row.cost = { amount: cost.amount, unit: cost.unit, source: cost.source };
      const sum = this.costs.get(cost.unit) ?? { unit: cost.unit, amount: 0, measured: 0 };
      sum.amount += cost.amount;
      sum.measured++;
      this.costs.set(cost.unit, sum);
    }
    const value = raw && usage(raw.input, raw.cached, raw.output, raw.reasoning);
    if (value && count(this.input + this.output + value.input + value.output)) {
      this.input += value.input;
      this.cached += value.cached;
      this.output += value.output;
      Object.assign(row, value);
      this.rows.push(row);
    }
    return row;
  }

  summary() {
    return { turns: this.turns, measured: this.rows.length, input: this.input, cached: this.cached, output: this.output };
  }

  page(before = this.rows.length) {
    const end = Math.min(before, this.rows.length);
    const start = Math.max(0, end - 100);
    return { ...this.summary(), ...(this.costs.size ? { costs: Array.from(this.costs.values(), c => ({ ...c })) } : {}), rows: this.rows.slice(start, end).reverse(), before: start || null };
  }
}
