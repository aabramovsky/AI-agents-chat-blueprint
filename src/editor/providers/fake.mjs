// Provider without a model: a deterministic agent for tests and for building the window.
// It repeats its input in small increments and understands a few commands:
//   /tool    runs a pretend tool            /ask     asks for approval before a pretend tool
//   /slow    answers slowly (to interrupt)  /fail    ends the turn with an error
//   /think   shows reasoning first          /recall  tells how many inputs this session has seen
//   /hold    keeps the turn running until more input arrives
//   /crash   ends the provider process
// Sessions are kept in a file, so a session can be resumed by a later process as with a real provider.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { PERMISSIONS, DriverError, IdleBoundary } from './contract.mjs';
import { attachmentText } from './inputs.mjs';

const CANCEL = Symbol('cancelled');
const MODELS = [
  { id: 'large', label: 'Fake Large', efforts: ['low', 'high'], defaultEffort: 'low', isDefault: true },
  { id: 'small', label: 'Fake Small', efforts: [], defaultEffort: null, isDefault: false },
];

function registry(dataDir) {
  const file = path.join(dataDir, 'sessions.json');
  const load = () => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } };
  return {
    get: id => load()[id] ?? null,
    set: (id, value) => { const all = load(); all[id] = value; mkdirSync(dataDir, { recursive: true }); writeFileSync(file, JSON.stringify(all, null, 2)); },
    drop: id => { const all = load(); delete all[id]; mkdirSync(dataDir, { recursive: true }); writeFileSync(file, JSON.stringify(all, null, 2)); },
  };
}

class FakeSession {
  constructor(options, emit, step) {
    this.emit = emit; this.step = step; this.options = options;
    this.sessions = registry(options.dataDir);
    this.turn = null; this.turns = 0; this.items = 0; this.closed = false; this.waiting = new Map();
    this.idle = new IdleBoundary(() => this.isIdle());
    this.ready = new Promise((resolve, reject) => setTimeout(() => {
      const model = MODELS.find(m => m.id === options.model);
      if (!model) return reject(new DriverError('start-failed', `unknown model: ${options.model}`));
      if (options.resume) {
        const known = this.sessions.get(options.resume);
        if (!known) return reject(new DriverError('resume-failed', `the provider has no session ${options.resume}`));
        this.id = options.resume;
      } else {
        this.id = randomUUID();
        this.sessions.set(this.id, { inputs: 0 });
      }
      resolve({ sessionId: this.id, model: `fake-${model.id}-1` });
      this.emit('permissions', { effective: options.permissions, pending: null, unavailable: {} });
    }, step));
    this.ready.catch(() => {});
  }

  send(text, attachments = [], { trace, handoff } = {}) {
    text = attachmentText(text, attachments);
    if (this.closed) return;
    const observation = trace?.attempt(this.turn ? 'steer' : 'turn');
    handoff?.(()=>{});
    if (this.turn) { this.turn.extra.push(text); this.release(); }
    else this.run(text);
    observation?.report('accepted', trace.current());
  }

  async sendTracked(text, attachments, options) {
    if (this.closed) return { status: 'cancelled' };
    try { this.send(text, attachments, options); }
    catch (error) { return {status:'rejected',error:error.message}; }
    return { status: 'accepted', threadId: this.id, turnId: this.turn?.id };
  }

  isIdle() { return Boolean(this.id && !this.closed && !this.turn); }

  waitForIdle(signal) { return this.idle.wait(signal); }

  currentModelSettings() { return { model: this.options.model, effort: this.options.effort ?? null }; }

  async setModelSettings(pair, { beforeControl }) {
    beforeControl();
    Object.assign(this.options, pair);
    return { ...pair, observedModel: `fake-${pair.model}-1` };
  }

  async setPermissions(mode) {
    this.options.permissions = mode;
    this.emit('permissions', { effective: mode, pending: null, unavailable: {} });
  }

  /** End the wait of `/hold`: with an error when the turn is cancelled, normally when input arrived. */
  release(error = null) {
    const held = this.held;
    this.held = null;
    if (held) error ? held.reject(error) : held.resolve();
  }

  async run(text) {
    const turn = this.turn = { id: `t${++this.turns}`, cancelled: false, extra: [] };
    this.emit('turn-started', { turnId: turn.id });
    let outcome = { outcome: 'ok' };
    try {
      await this.respond(text, false);
      while (turn.extra.length) await this.respond(turn.extra.shift(), true);
    } catch (error) {
      if (this.closed) return;
      outcome = error === CANCEL ? { outcome: 'interrupted' } : { outcome: 'failed', error: error.message };
    }
    this.turn = null;
    if (!this.closed) this.emit('turn-completed', { turnId: turn.id, ...outcome });
    this.idle.changed();
  }

  pause(ms) {
    return new Promise((resolve, reject) => setTimeout(() => (this.closed || this.turn?.cancelled ? reject(CANCEL) : resolve()), ms));
  }

  async say(text, channel = 'answer') {
    const itemId = `i${++this.items}`;
    for (let i = 0; i < text.length; i += 8) {
      await this.pause(this.step);
      this.emit('text', { itemId, channel, delta: text.slice(i, i + 8) });
    }
    this.emit('text', { itemId, channel, text, done: true });
  }

  async tool(title, output) {
    const itemId = `i${++this.items}`;
    this.emit('tool', { itemId, name: 'Shell', title, status: 'started' });
    await this.pause(this.step * 2);
    this.emit('tool', { itemId, name: 'Shell', title, status: 'completed', output });
  }

  async respond(text, steered) {
    const state = this.sessions.get(this.id) ?? { inputs: 0 };
    state.inputs += 1;
    this.sessions.set(this.id, state);
    if (steered) return this.say(`Учтено по ходу: ${text}`);
    const command = /^\/([a-z]+)/.exec(text.trim())?.[1];
    switch (command) {
      case 'tool':
        await this.tool('Shell: echo fake', 'fake output');
        return this.say('Инструмент выполнен.');
      case 'ask': {
        const approvalId = `a${++this.items}`;
        this.emit('approval', { approvalId, status: 'requested', title: 'Shell: remove-item demo.txt', detail: 'Удаление файла demo.txt в рабочей папке' });
        const decision = await new Promise((resolve, reject) => this.waiting.set(approvalId, { resolve, reject }));
        if (decision !== 'allow') return this.say('Действие отклонено.');
        await this.tool('Shell: remove-item demo.txt', 'removed');
        return this.say('Действие разрешено и выполнено.');
      }
      case 'slow':
        return this.say('медленный ответ '.repeat(12).trim());
      case 'hold':
        await new Promise((resolve, reject) => { this.held = { resolve, reject }; });
        return this.say('Дождался ввода.');
      case 'think':
        await this.say('Обдумываю запрос.', 'reasoning');
        return this.say('Готово.');
      case 'fail':
        throw new Error('simulated provider failure');
      case 'crash':
        this.closed = true;
        this.emit('exit', { code: 1, expected: false });
        throw CANCEL;
      case 'recall':
        return this.say(`В этой сессии получено вводов: ${state.inputs}.`);
      default:
        return this.say(`Эхо: ${text}`);
    }
  }

  approve(approvalId, decision) {
    const waiter = this.waiting.get(approvalId);
    if (!waiter) return;
    this.waiting.delete(approvalId);
    waiter.resolve(decision);
  }

  cancelWaits() {
    for (const [id, waiter] of this.waiting) { this.waiting.delete(id); waiter.reject(CANCEL); }
    this.release(CANCEL);
  }

  async interrupt() {
    if (!this.turn) return;
    this.turn.cancelled = true;
    this.cancelWaits();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.cancelWaits();
    this.emit('exit', { code: 0, expected: true });
  }
}

/**
 * `step` is the pause between increments in milliseconds. `forget(sessionId)` makes the provider lose a
 * session, to exercise the path where a resume is refused.
 */
export function fakeDriver({ step = 15 } = {}) {
  const dataDirs = new Set();
  return {
    id: 'fake', label: 'Тестовый агент (без модели)',
    async discover() {
      return { ok: true, error: null, executable: 'fake', version: '1', permissions: PERMISSIONS, models: MODELS };
    },
    open(options, emit) { dataDirs.add(options.dataDir); return new FakeSession(options, emit, step); },
    async deleteSession({ dataDir, binding }) {
      const sessions = registry(dataDir);
      sessions.drop(binding.id);
      return !sessions.get(binding.id);
    },
    forget(sessionId) { for (const dir of dataDirs) registry(dir).drop(sessionId); },
  };
}
