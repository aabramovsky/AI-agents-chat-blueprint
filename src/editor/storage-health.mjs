// A failure belongs to one chat. Provider output can wait; input must never be replayed.
import { editorError, programText } from './layout.mjs';
import { describeError } from '../i18n/node.mjs';

function failedProbe(error) {
  const { text, i18n } = describeError(error);
  return { ok: false, kind: 'unreadable', definite: false, detail: text,
    ...(i18n ? { detailI18n: i18n } : {}) };
}

export class StorageHealth {
  constructor({ check, confirm = null, append, changed, suspend, resumed, delays = [100, 500] }) {
    Object.assign(this, { check, confirm, append, changed, suspend, resumed, delays });
    this.fault = null; this.buffer = []; this.bytes = 0; this.gaps = new Map(); this.timer = null;
    this.settling = null;
  }
  view() { return this.fault ? { ...this.fault, buffered: this.buffer.length, dropped: [...this.gaps.values()].reduce((a, b) => a + b, 0) } : null; }
  error() { return editorError('storage-unavailable', 'errors.storage.unavailable', {}, this.view()); }
  probe(recordFor) {
    try { return this.check(recordFor); }
    catch (error) { return failedProbe(error); }
  }
  require(recordFor) {
    if (this.fault) throw this.error();
    const result = this.probe(recordFor);
    if (!result.ok) { this.fail(result); throw this.error(); }
  }
  fail(reason) {
    if (this.fault) return;
    this.fault = { phase: 'checking', kind: reason.kind ?? 'unreadable', definite: Boolean(reason.definite), detail: reason.detail ?? reason.message, since: new Date().toISOString() };
    const descriptor = reason.detailI18n ?? reason.i18n;
    if (descriptor) this.fault.detailI18n = descriptor;
    this.changed(); this.schedule(0);
  }
  schedule(index) {
    this.timer = setTimeout(() => { this.timer = null; void this.retry(false, index); }, this.delays[index]);
    this.timer.unref?.();
  }
  enqueue(agentId, type, data, at) {
    const event = { agentId, type, data, at }, size = Buffer.byteLength(JSON.stringify(event));
    if (this.buffer.length >= 1000 || this.bytes + size > 1024 * 1024) {
      this.gaps.set(agentId, (this.gaps.get(agentId) ?? 0) + 1); return;
    }
    this.buffer.push({ ...event, size }); this.bytes += size;
  }
  record(agentId, type, data, { required = false } = {}) {
    const at = new Date().toISOString();
    try { this.require(agentId); return this.append(agentId, type, data, at); }
    catch (error) {
      if (!this.fault) {
        const result = this.probe();
        this.fail(result.ok ? failedProbe(error) : result);
      }
      if (required) throw this.error();
      this.enqueue(agentId, type, data, at); return null;
    }
  }
  flush() {
    // The head is removed only after its append succeeded. Output only: never resend input.
    while (this.buffer.length) {
      const event = this.buffer[0]; this.append(event.agentId, event.type, event.data, event.at);
      this.buffer.shift(); this.bytes -= event.size;
    }
    for (const [agentId, count] of this.gaps) {
      this.append(agentId, 'notice', { level: 'warning', code: 'storage-gap', ...programText('notices.storage.gap', { count }) });
      this.gaps.delete(agentId);
    }
  }
  async retry(manual = true, index = 0) {
    if (this.retrying) {
      await this.retrying;
      if (manual) return this.retry(true, index);
      return;
    }
    const task = this.runRetry(manual, index);
    this.retrying = task;
    try { return await task; }
    finally { if (this.retrying === task) this.retrying = null; }
  }
  async runRetry(manual, index) {
    if (!this.fault) { this.require(); return; }
    if (this.settling) await this.settling;
    if (manual) { clearTimeout(this.timer); this.timer = null; }
    else if (this.fault.phase !== 'checking') return;
    let result;
    try { result = this.confirm ? await this.confirm() : this.probe(); }
    catch (error) { result = failedProbe(error); }
    if (result.ok) {
      try { this.flush(); }
      catch (error) { result = failedProbe(error); }
    }
    if (result.ok) {
      this.fault = null; this.changed(); this.resumed(); return;
    }
    // A retry can fail for a different, opaque cause. Do not retain the previous cause's translation.
    delete this.fault.detailI18n;
    Object.assign(this.fault, result); delete this.fault.ok;
    if (!manual && index + 1 < this.delays.length) { this.schedule(index + 1); return; }
    this.fault.phase = result.definite ? 'stopped' : 'paused'; this.changed();
    this.settling = Promise.resolve(this.suspend(Boolean(result.definite))).finally(() => { this.settling = null; this.changed(); });
    await this.settling;
    if (manual) throw this.error();
  }
  close() { clearTimeout(this.timer); this.timer = null; }
}
