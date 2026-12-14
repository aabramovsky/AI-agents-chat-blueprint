// Optional, bounded evidence for one completion. Provider payloads and IDs stay in memory.
import { usage, claudeUsage } from './token-usage.mjs';
import { openCodeCost } from './turn-cost.mjs';

export const count = n => Number.isSafeInteger(n) && n >= 0;
export const modelName = s => typeof s === 'string' && s.length > 0 && s.length <= 256 &&
  !/[\x00-\x1f]/.test(s) && !['<synthetic>','unknown'].includes(s) ? s : null;

function cache(raw) {
  if (!raw) return {};
  const write = raw.cache_creation_input_tokens, read = raw.cache_read_input_tokens;
  const five = raw.cache_creation?.ephemeral_5m_input_tokens, hour = raw.cache_creation?.ephemeral_1h_input_tokens;
  const split = count(five) && count(hour) && five + hour === write;
  return { ...(count(write) && { write }), ...(split && { five, hour }),
    ...(!count(read) && { readMissing:true }), ...(!count(write) && { writeMissing:true }) };
}

export class Measurement {
  constructor(source, sent, execution = 'unknown') {
    this.source = source;
    this.sent = sent;
    this.execution = execution;
    this.calls = new Map();
    this.compactions = [];
  }
  compact() {
    // Some transports signal a single boundary twice without an operation id.
    const after = this.calls.size;
    if (this.compactions.at(-1)?.after === after) return;
    if (this.compactions.length >= 256) { this.truncated = true; return; }
    this.compactions.push({ after, observed:Date.now() });
  }
  add(id, model, u, details = {}) {
    if (!id) { this.partial = true; return; }
    const previous = this.calls.get(id);
    if (!previous && this.calls.size >= 256) { this.truncated = true; return; }
    this.calls.set(id, { ordinal:previous?.ordinal ?? this.calls.size + 1, observed:Date.now(),
      model:modelName(model) ?? previous?.model ?? null, usage:u, ...details });
  }
  claude(message, valid) {
    if (!valid || !message?.id) return;
    this.execution = 'started';
    const u = claudeUsage(message.usage);
    if (!u) return;
    const prior = this.calls.get(message.id);
    if (prior?.usage && prior.usage.output > u.output) u.output = prior.usage.output;
    const details = cache(message.usage);
    if (prior?.five != null && prior.write === details.write && details.five == null) {
      details.five = prior.five;
      details.hour = prior.hour;
    }
    this.add(message.id, message.model, u, details);
  }
  delta(id, output) {
    const call = this.calls.get(id);
    if (call?.usage && count(output) && output >= call.usage.output) {
      call.usage.output = output;
      call.observed = Date.now();
    }
  }
  codex(sample, model, window) {
    if (!sample) return;
    if (sample.gap) { this.partial = true; return; }
    this.add(this.calls.size + 1, sample.interval ? null : model, sample.usage, {
      ...(sample.interval && { interval:true }), ...(count(window) && { limit:window }) });
  }
  finish(options = {}) {
    try {
      const m = { version:1, source:this.source, execution:this.execution,
        ...(count(this.sent) && { sent:this.sent }), observed:Date.now(), calls:[...this.calls.values()],
        compactions:this.compactions, ...(this.partial && { partial:true }), ...(this.truncated && { truncated:true }) };
      if (this.source === 'claude') {
        Object.assign(m,cache(options.raw));
        const ids = Object.keys(options.byModel ?? {});
        if (ids.length === 1) m.model = modelName(ids[0]);
        for (const c of m.calls) {
          const limit = options.windows?.[c.model]?.contextWindow;
          if (count(limit)) c.limit = limit;
        }
      } else if (this.source === 'codex' && !this.rerouted && !m.calls.some(c => c.interval)) m.model = modelName(options.model);
      if (options.fragment) m.partial = true;
      while (Buffer.byteLength(JSON.stringify(m)) > 128 * 1024) {
        m.truncated = true;
        m.calls.length = Math.floor(m.calls.length / 2);
      }
      return m;
    } catch { return { version:1, source:this.source, execution:this.execution, partial:true, calls:[] }; }
  }
}

export function openCodeStep(measurement, id, step, tokens, limit) {
  const u = step.usage;
  measurement.add(id,step.model, u && usage(u.input,u.cached,u.output,u.reasoning), {
    ...(count(tokens?.cache?.write) && { write:tokens.cache.write }),
    ...(count(limit) && { limit }), ...(step.cost && openCodeCost(step.cost)) });
}
