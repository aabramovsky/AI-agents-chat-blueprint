// Codex driver: one `codex app-server` process per session, JSON-RPC over standard input and output.
// Written from the protocol schema of Codex 0.171.0-alpha.13 and a live record of that version
// (thread/start, a turn with a command and its approval, thread/resume in a new process). The vendor
// marks the app server experimental: the version is reported at discovery, and requests this client
// does not know are refused explicitly instead of being left without an answer.
import { spawn } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PERMISSIONS, DriverError, IdleBoundary, driverError, describedFailure, discoveryError, lines, excerpt, findOnPath, fileExists, run, providerEnv, command } from './contract.mjs';
import { canonicalPermission, permissionOptions } from '../permissions.mjs';
import { questionsFor } from '../questions.mjs';
import { codexInput } from './inputs.mjs';
import { samePath } from '../session-binding.mjs';
import { codexCost } from '../turn-cost.mjs';
import { Measurement } from '../measurement.mjs';
import { CodexTurnUsage, codexWindow } from '../token-usage.mjs';
import { describedText, programField, programText } from '../layout.mjs';

// Only a text the driver itself makes carries a descriptor; nothing from the app server is taken for one.
const OWN = Symbol('program text');
const own = (key, params) => Object.assign(programText(key, params), { [OWN]: true });

const POLICY = {
  full: { approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: 'danger-full-access' },
  edits: { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write' },
  manual: { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write' },
  auto: { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' },
  ask: { approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: 'workspace-write' },
};

function permissionMode(settings) {
  const sandbox = settings.sandboxPolicy ?? settings.sandbox;
  const type = sandbox?.type ?? sandbox;
  const reviewer = settings.approvalsReviewer;
  if (['dangerFullAccess', 'danger-full-access'].includes(type) && settings.approvalPolicy === 'never') return 'full';
  if (['workspaceWrite', 'workspace-write'].includes(type)) {
    if (settings.approvalPolicy === 'on-request') {
      if (['auto_review', 'guardian_subagent'].includes(reviewer)) return 'auto';
      if (reviewer === 'user') return 'manual';
    }
    if (settings.approvalPolicy === 'untrusted' && reviewer === 'user') return 'ask';
  }
  return 'custom';
}
const CLIENT = { name: 'agents_chat_editor', title: 'Agents Chat Editor', version: '1' };
const START_TIMEOUT_MS = 60000;

/** Newest command-line binary shipped with the desktop application, if it is installed. */
function desktopBinary(env) {
  const base = process.platform === 'win32' && env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin') : null;
  if (!base) return null;
  let best = null;
  try {
    for (const name of readdirSync(base)) {
      const file = path.join(base, name, 'codex.exe');
      if (!fileExists(file)) continue;
      const at = statSync(file).mtimeMs;
      if (!best || at > best.at) best = { file, at };
    }
  } catch { /* no desktop application */ }
  return best?.file ?? null;
}

/**
 * Order: the binary of the running desktop application, the newest one installed with it, the one found
 * earlier, then PATH. The desktop binary comes first because an older `codex` on PATH may not know the
 * account's current models.
 */
function locate(env, saved) {
  const fromDesktop = env.CODEX_APP_RUNTIME_CLI_PATH;
  if (fileExists(fromDesktop)) return fromDesktop;
  const bundled = desktopBinary(env);
  if (bundled) return bundled;
  if (fileExists(saved)) return saved;
  if (process.platform !== 'win32') return findOnPath(['codex'], env);
  const direct = findOnPath(['codex.exe'], env);
  if (direct) return direct;
  const shim = findOnPath(['codex.cmd'], env);                   // npm wrapper: the entry is a script for Node
  const script = shim && path.join(path.dirname(shim), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  return fileExists(script) ? script : null;
}

/** JSON-RPC peer on a child process: calls, notifications, and requests coming from the server. */
class Rpc {
  constructor(child, { onNotification, onRequest }) {
    this.child = child; this.next = 1; this.pending = new Map();
    child.stdin.on('error', () => {});
    lines(child.stdout, line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.method && message.id !== undefined) onRequest(message);
      else if (message.method) onNotification(message);
      else if (message.id !== undefined && this.pending.has(message.id)) {
        const { resolve, reject, timer, late } = this.pending.get(message.id);
        this.pending.delete(message.id); clearTimeout(timer);
        const error = message.error && Object.assign(new Error(message.error.message ?? 'request failed'), { rpc: message.error });
        if (late) { late(message.result, error); return; }
        if (error) reject(error);
        else resolve(message.result);
      }
    });
    child.once('close', code => {
      for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(describedFailure(`Codex app server ended (code ${code})`, 'errors.driver.codexServerEnded', { code: String(code) })); }
      this.pending.clear();
    });
  }
  write(message) { if (this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`); }
  call(method, params, timeoutMs = 120000, onLate = null) {
    const id = this.next++;
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (onLate) this.pending.get(id).late = onLate;
        else this.pending.delete(id);
        reject(Object.assign(describedFailure(`Codex did not answer ${method} in time`, 'errors.driver.codexNoAnswer', { method }), { timedOut: true }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
    return Object.assign(response, { requestId: id });
  }
  cancel(id) {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.reject(driverError('not-running', 'errors.session.stopped'));
  }
  notify(method, params) { this.write({ method, params }); }
  respond(id, result) { this.write({ id, result }); }
  refuse(id, text) { this.write({ id, error: { code: -32601, message: text } }); }
}

function isModelError(info, message = '') {
  return info === 'modelNotFound' || (info && Object.hasOwn(Object(info), 'modelNotFound'))
    || /\bmodel (?:is not available|not found)\b|\b(?:unsupported|incompatible) reasoning effort\b|\breasoning effort\b[^.]*\b(?:not supported|incompatible)\b/i.test(message);
}

function startServer(executable, { cwd, env }, interactive = false) {
  // Per process only. Older builds ignore unknown config keys.
  const flags = interactive ? ['-c', 'features.default_mode_request_user_input=true'] : [];
  const [file, args] = command(executable, ['app-server', '--listen', 'stdio://', ...flags]);
  const child = spawn(file, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.on('error', () => {});
  return child;
}

const shown = item => item.commandActions?.map(action => action.command).filter(Boolean).join(' ; ') || item.command || '';

/** Tool view of a thread item, or null for items that are not tools. */
function toolOf(item) {
  switch (item.type) {
    case 'commandExecution': return { name: 'Shell', title: `Shell: ${shown(item).replace(/\s+/g, ' ').slice(0, 200)}`, output: item.aggregatedOutput,
      failed: item.status === 'failed' || item.status === 'declined' || (Number.isInteger(item.exitCode) && item.exitCode !== 0) };
    case 'fileChange': return { name: 'Patch', title: `Patch: ${(item.changes ?? []).map(change => change.path).filter(Boolean).join(', ').slice(0, 200) || 'files'}`,
      output: null, failed: item.status === 'failed' || item.status === 'declined' };
    case 'mcpToolCall': return { name: `${item.server}.${item.tool}`, title: `${item.server}.${item.tool}`, output: item.error?.message ?? item.result, failed: item.status === 'failed' };
    case 'dynamicToolCall': return { name: item.tool, title: String(item.tool), output: item.contentItems, failed: item.success === false };
    case 'webSearch': return { name: 'WebSearch', title: `WebSearch: ${String(item.query ?? '').slice(0, 200)}`, output: null, failed: false };
    default: return null;
  }
}

class CodexSession {
  constructor(options, emit) {
    this.emit = emit; this.options = options;
    this.turnId = null; this.startFlight = null; this.waiting = []; this.approvals = new Map(); this.closing = false; this.started = false;
    this.stderr = '';
    this.steers = new Set(); this.stoppingInput = false;
    this.inputStopped = Promise.withResolvers();
    this.modelFailure = null; this.deferredInput = [];
    this.idle = new IdleBoundary(() => this.isIdle());
    this.configuredPermission = null; this.turnPermission = null; this.permissionChange = null; this.permissionWaiter = null;
    this.child = startServer(options.executable, options, true);
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', data => { this.stderr = (this.stderr + data).slice(-2000); });
    this.rpc = new Rpc(this.child, { onNotification: message => this.guard(() => this.onNotification(message)), onRequest: message => this.guard(() => this.onRequest(message)) });
    this.exited = new Promise(resolve => this.child.once('close', code => resolve(code)));
    this.ready = this.start();
    this.ready.catch(() => {});
    this.exited.then(code => { this.stopInput(); if (this.started) this.emit('exit', { code, expected: this.closing }); });
  }

  guard(fn) {
    try { fn(); } catch (error) { this.emit('notice', { level: 'warning', code: 'driver', ...programText('notices.driver.codexEventUnparsed', { detail: error.message }) }); }
  }

  async start() {
    const { options } = this;
    const policy = POLICY[options.permissions] ?? POLICY.ask;
    const roots = options.addDirs?.length ? { runtimeWorkspaceRoots: [options.cwd, ...options.addDirs] } : {};
    const settings = { model: options.model, cwd: options.cwd, ...policy, developerInstructions: options.instructions ?? null, ...roots };
    let result;
    try {
      await this.rpc.call('initialize', { clientInfo: CLIENT, capabilities: { experimentalApi: true } }, START_TIMEOUT_MS);
      this.rpc.notify('initialized', {});
    } catch (error) {
      this.child.kill();
      throw new DriverError(options.resume ? 'resume-failed' : 'start-failed', this.stderr.trim().slice(-500) || error.message, { i18n: this.stderr.trim() ? null : error.i18n });
    }
    try {
      result = options.resume
        ? await this.rpc.call('thread/resume', { threadId: options.resume, excludeTurns: true, ...settings }, START_TIMEOUT_MS)
        : await this.rpc.call('thread/start', { ...settings, ephemeral: false,
            ...(options.browserTool && { dynamicTools: [options.browserTool.spec] }) }, START_TIMEOUT_MS);
    } catch (error) {
      this.child.kill();
      throw new DriverError(options.resume ? 'resume-failed' : 'start-failed', error.message, { i18n: error.i18n });
    }
    if (!result.thread?.id || (options.resume && result.thread.id !== options.resume)) {
      this.child.kill();
      const { text, i18n } = describedText('Codex returned a different or missing session ID. No new session will be substituted.', 'errors.driver.codexOtherSession');
      throw new DriverError(options.resume ? 'resume-failed' : 'start-failed', text, { i18n });
    }
    this.threadId = result.thread.id;
    if (!options.resume && options.sessionTitle) {
      // Queue before the first input. Older servers may ignore or reject naming.
      this.rpc.call('thread/name/set', { threadId: this.threadId, name: options.sessionTitle }, 2000).catch(() => {});
    }
    this.currentModel = result.model ?? options.model;
    this.configuredPermission = permissionMode(result);
    this.reportPermissions();
    this.started = true;
    return { sessionId: this.threadId, model: result.model ?? options.model };
  }

  isIdle() {
    return this.started && !this.stoppingInput && !this.turnId && !this.startFlight
      && !this.steers.size && !this.waiting.length && !this.permissionChange;
  }

  waitForIdle(signal) { return this.idle.wait(signal); }

  async readModelSettings() {
    const { thread } = await this.rpc.call('thread/read', { threadId: this.threadId, includeTurns: false }, 15000) ?? {};
    if (thread?.id !== this.threadId || !thread.model || !Object.hasOwn(thread, 'reasoningEffort')) return null;
    if (thread.reasoningEffort !== null && typeof thread.reasoningEffort !== 'string') return null;
    return { model: thread.model, effort: thread.reasoningEffort };
  }

  inputBlock() {
    return this.startFlight?.uncertain ?? this.uncertainSteer() ?? this.modelFailure;
  }

  uncertainSteer() {
    for (const steer of this.steers) if (steer.uncertain) return steer.uncertain;
    return null;
  }

  canSendInline() {
    return !this.stoppingInput && !this.permissionChange && !this.inputBlock() && (!this.startFlight || Boolean(this.turnId));
  }

  currentModelSettings() { return this.modelFailure ? null : this.modelSettings ?? null; }

  async setModelSettings(pair, { beforeControl, lateControl }) {
    if (!this.modelSettings) {
      this.modelSettings = await this.readModelSettings().catch(() => null);
    }
    beforeControl();
    if (!this.isIdle()) throw driverError('conflict', 'errors.modelSettings.pending');
    let observed;
    this.modelWaiter = settings => { observed = settings; };
    try {
      try {
        await this.rpc.call('thread/settings/update', { threadId: this.threadId, model: pair.model, effort: pair.effort }, 15000, () => { this.modelSettings = null; lateControl?.(); });
      } catch (error) {
        if (error.rpc?.code === -32601 || (error.rpc && /unknown method|method not found/i.test(error.message))) throw driverError('unsupported', 'errors.modelSettings.unsupported');
        if (error.rpc) throw error;
        this.modelSettings = null;
        throw Object.assign(driverError('unknown', 'errors.modelSettings.unknown'), { pending: error.timedOut });
      }
      // The matching event can precede the ACK. For a no-op, read only after that ACK.
      const matches = actual => actual?.model === pair.model && actual.effort === pair.effort;
      const confirmed = matches(observed) ? observed : await this.readModelSettings().catch(() => null);
      this.modelSettings = confirmed;
      if (!matches(confirmed)) throw driverError('unknown', 'errors.modelSettings.unknown');
      this.options.model = pair.model;
      this.currentModel = pair.model;
      this.options.effort = pair.effort;
      return confirmed;
    } finally { this.modelWaiter = null; }
  }

  resumeModelInput() {
    this.modelFailure = null;
    for (const held of this.deferredInput.splice(0)) this.continueInput(held);
  }

  // Only input already taken by this driver can enter its internal continuations.
  continueInput(input) {
    if (this.stoppingInput || input.returnToQueue?.()) return;
    if (this.modelFailure) this.deferredInput.push(input);
    else if (this.inputBlock()) this.waiting.push(input);
    else this.submitInput(input);
  }

  send(text, attachments = [], { trace, separate, expected, returnToQueue } = {}) {
    if (separate && !this.isIdle() || expected && expected !== this.turnId)
      throw driverError('conflict', 'errors.tasks.changed');
    this.submitInput({ text, attachments, trace, returnToQueue });
  }

  sendTracked(text, attachments, { inputId, trace, handoff }) {
    if (this.stoppingInput) return Promise.resolve({ status: 'cancelled' });
    if (!this.canSendInline()) return Promise.resolve({ status: 'rejected', retryable: true, error: 'Codex input is held' });
    return new Promise(resolve => {
      const entry = { text, attachments, inputId, trace, handoff, receipt: resolve };
      try { this.submitInput(entry); }
      catch (error) { this.settleReceipt(entry, { status: 'rejected', error: error.message, errorI18n: error.i18n }); }
    });
  }

  settleReceipt(entry, result) {
    const resolve = entry.receipt;
    entry.receipt = null;
    resolve?.(result);
  }

  submitInput(entry) {
    if (this.stoppingInput || this.inputBlock()) throw driverError('conflict', 'errors.modelSettings.pending');
    if (this.permissionChange && !this.turnId && !this.startFlight) {
      this.permissionChange.catch(() => {}).then(() => this.continueInput(entry));
      return;
    }
    if (this.turnId) return this.steer(entry);
    if (this.startFlight) { this.waiting.push(entry); return; }
    const input = codexInput(entry.text, entry.attachments);
    const flight = this.startFlight = { entry, observation: entry.trace?.attempt('turn'), turnId: null, acknowledged: false, completed: false, uncertain: null };
    this.turnPermission = this.configuredPermission;
    const reply = (result, error) => this.startReply(flight, result, error);
    flight.measurement = new Measurement('codex', Date.now());
    let response;
    try {
      const send = () => this.rpc.call('turn/start', {
        threadId: this.threadId, input, ...(this.options.effort ? { effort: this.options.effort } : {}),
      }, undefined, (result, error) => this.guard(() => reply(result, error)));
      response = entry.handoff ? entry.handoff(send) : send();
    } catch (error) {
      this.startFlight = null;
      this.turnPermission = null;
      if (!entry.receipt) throw error;
      flight.observation?.report('rejected');
      this.settleReceipt(entry,{status:'rejected',error:error.message,errorI18n:error.i18n});
      return;
    }
    flight.requestId = response.requestId;
    this.startPromise = response.then(result => reply(result), error => reply(null, error));
  }

  startReply(flight, result, error) {
    if (this.stoppingInput || flight !== this.startFlight) return;
    if (error?.rpc && !flight.turnId) {
      // A rejection of the original RPC proves that this input did not start a turn.
      this.startFlight = null;
      this.turnPermission = null;
      const turnId = `failed-${Date.now()}`;
      const failure = { error: error.message, ...(error.i18n ? { errorI18n: error.i18n } : {}) };
      const modelError = isModelError(error.rpc.data, error.message);
      if (modelError) this.modelFailure = { kind: 'model', ...failure };
      flight.observation?.report('rejected');
      this.settleReceipt(flight.entry, { status: 'rejected', ...failure });
      this.emit('turn-started', { turnId, ...(flight.observation && { turnKey: flight.observation.key }) });
      flight.measurement.execution = 'rejected';
      this.emit('turn-completed', { turnId, outcome: 'failed', measurement:flight.measurement.finish(), ...failure, ...(modelError ? { modelError: true } : {}) });
      this.continueAfterTurn();
      return;
    }
    const turnId = result?.turn?.id;
    if (error || typeof turnId !== 'string' || !turnId || (flight.turnId ? flight.turnId !== turnId : this.finished === turnId)) {
      // Keep the original request after a local timeout. A conflicting or unusable
      // answer also supplies no proof that this process can take more input.
      if (!flight.uncertain) {
        flight.observation?.report('unknown');
        flight.uncertain = { kind: 'input', ...programField('error', 'errors.modelSettings.startUnconfirmed') };
        this.emit('input-blocked', flight.uncertain);
      }
      return;
    }
    const wasUncertain = Boolean(flight.uncertain);
    flight.uncertain = null;
    flight.acknowledged = true;
    flight.observation?.report('accepted');
    this.settleReceipt(flight.entry, { status: 'accepted', threadId: this.threadId, turnId });
    if (flight.completed) this.startFlight = null;
    else this.begin(turnId);
    this.continueAfterTurn();
    if ((wasUncertain || flight.completed) && !this.inputBlock()) this.emit('input-unblocked', {});
  }

  continueAfterTurn() {
    this.continueSteers();
    if (!this.startFlight) for (const held of this.waiting.splice(0)) this.continueInput(held);
    this.idle.changed();
  }

  reportPermissions() {
    const effective = this.turnPermission ?? this.configuredPermission;
    this.emit('permissions', { effective, pending: effective !== this.configuredPermission ? this.configuredPermission : null, unavailable: {} });
  }

  setPermissions(value) {
    const mode = canonicalPermission('codex', value);
    if (!POLICY[mode]) return Promise.reject(driverError('invalid', 'errors.driver.codexUnknownMode'));
    if (this.permissionChange) return Promise.reject(driverError('conflict', 'errors.driver.permissionsChanging'));
    const change = (async () => {
      await this.ready;
      if (this.startFlight && !this.turnId) await Promise.race([this.startPromise, this.inputStopped.promise]);
      if (this.stoppingInput || this.inputBlock()) throw driverError('conflict', 'errors.modelSettings.pending');
      const policy = POLICY[mode];
      const sandboxPolicy = mode === 'full' ? { type: 'dangerFullAccess' }
        : { type: 'workspaceWrite', writableRoots: [this.options.cwd, ...(this.options.addDirs ?? [])], networkAccess: false };
      let timer;
      const confirmed = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(driverError('timeout', 'errors.driver.codexPermissionsTimeout')), 15000);
        this.permissionWaiter = resolve;
      });
      try {
        const [, actual] = await Promise.all([
          this.rpc.call('thread/settings/update', { threadId: this.threadId,
            approvalPolicy: policy.approvalPolicy, approvalsReviewer: policy.approvalsReviewer, sandboxPolicy }, 15000), confirmed,
        ]);
        if (actual !== mode) throw driverError('unsupported', 'errors.driver.codexOtherMode');
        this.options.permissions = mode;
      } finally { clearTimeout(timer); this.permissionWaiter = null; }
    })();
    this.permissionChange = change;
    // Register cleanup before callers resume or deferred inputs are delivered.
    change.then(() => { this.permissionChange = null; }, () => { this.permissionChange = null; });
    return change;
  }

  /** The turn is known by its id from the answer to turn/start or from the notification, whichever comes first. */
  begin(turnId, completing = false) {
    const flight = this.startFlight;
    if (!flight || typeof turnId !== 'string' || !turnId || this.finished === turnId || (flight.turnId && flight.turnId !== turnId)) return;
    if (!this.turnId) {
      flight.turnId = turnId;
      this.turnId = turnId;
      flight.usage = new CodexTurnUsage();
      flight.measurement.execution = 'started';
      flight.models ??= new Set([this.currentModel]);
      this.turnPermission ??= this.configuredPermission;
      this.emit('turn-started', { turnId, ...(flight.observation && { turnKey: flight.observation.key }) });
      if (!completing) this.emit('thinking', { turnId });
    }
    if (!this.stoppingInput && !this.inputBlock()) for (const held of this.waiting.splice(0)) this.steer(held);
  }

  steer(entry) {
    const expectedTurnId = this.turnId;
    const input = codexInput(entry.text, entry.attachments);
    const attempt = { entry, expectedTurnId, observation: entry.trace?.attempt('steer'), tracked: Boolean(entry.receipt), status: 'pending', uncertain: null };
    const reply = (result, error) => this.steerReply(attempt, result, error);
    let response;
    try {
      const send = () => this.rpc.call('turn/steer', { threadId: this.threadId, expectedTurnId, input },
        undefined, (result, error) => this.guard(() => reply(result, error)));
      response = entry.handoff ? entry.handoff(send) : send();
    } catch (error) {
      if (!entry.receipt) throw error;
      attempt.observation?.report('rejected');
      this.settleReceipt(entry,{status:'rejected',error:error.message,errorI18n:error.i18n});
      return;
    }
    attempt.requestId = response.requestId;
    this.steers.add(attempt);
    response.then(result => reply(result), error => reply(null, error));
  }

  steerReply(attempt, result, error) {
    if (this.stoppingInput || !this.steers.has(attempt)) return;
    const blocked = Boolean(this.uncertainSteer());
    const turnId = result?.turnId;
    if (error?.rpc) {
      attempt.status = 'rejected';
      attempt.observation?.report('rejected');
      attempt.uncertain = null;
      const failure = { error: error.message, errorI18n: error.i18n };
      if (isModelError(error.rpc.data, error.message)) this.modelFailure = { kind: 'model', ...failure };
      if (attempt.tracked) {
        this.settleReceipt(attempt.entry, { status: 'rejected', ...failure, retryable: /^no active turn to steer\b/i.test(error.message) });
      } else {
        this.emit('notice', { level: 'info', code: 'input-deferred', ...programText('notices.driver.codexInputDeferred') });
      }
    } else if (!error && turnId === attempt.expectedTurnId) {
      attempt.status = 'accepted';
      attempt.observation?.report('accepted');
      attempt.uncertain = null;
      this.settleReceipt(attempt.entry, { status: 'accepted', threadId: this.threadId, turnId });
    } else {
      attempt.status = 'unknown';
      attempt.observation?.report('unknown');
      attempt.uncertain = { kind: 'input', error: error?.message ?? 'turn/steer returned an unexpected turn ID', errorI18n: error?.i18n };
      if (!blocked) this.emit('input-blocked', attempt.uncertain);
    }
    this.continueAfterTurn();
    if (blocked && !this.uncertainSteer()) this.emit('input-unblocked', {});
  }

  continueSteers() {
    if (this.stoppingInput) return;
    const retry = [];
    for (const attempt of this.steers) {
      if (attempt.status === 'pending' || attempt.status === 'unknown') break;
      if (attempt.status === 'rejected' && !attempt.tracked) {
        if (this.inputBlock()?.kind === 'input' || (this.turnId === attempt.expectedTurnId && !this.modelFailure)) break;
        retry.push(attempt.entry);
      }
      this.steers.delete(attempt);
    }
    for (const entry of retry) this.continueInput(entry);
  }

  stopInput() {
    this.stoppingInput = true;
    this.inputStopped.resolve();
    if (this.startFlight) {
      this.startFlight.observation?.report('unknown');
      this.settleReceipt(this.startFlight.entry, { status: 'cancelled' });
      this.rpc.cancel(this.startFlight.requestId);
    }
    for (const entry of [...this.waiting, ...this.deferredInput]) entry.trace?.refused();
    for (const { entry, requestId, observation } of this.steers) {
      observation?.report('unknown');
      this.settleReceipt(entry, { status: 'cancelled' });
      this.rpc.cancel(requestId);
    }
    this.steers.clear();
    this.waiting = [];
    this.deferredInput = [];
  }

  async interrupt() {
    if (!this.turnId) return;
    await this.rpc.call('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }).catch(() => {});
  }

  approve(approvalId, decision) {
    const request = this.approvals.get(approvalId);
    if (!request) return;
    this.approvals.delete(approvalId);
    const allow = decision === 'allow';
    if (request.kind === 'permissions') this.rpc.respond(request.id, { permissions: allow ? request.permissions : {}, scope: 'turn' });
    else if (request.kind === 'legacy') this.rpc.respond(request.id, { decision: allow ? 'approved' : 'denied' });
    else this.rpc.respond(request.id, { decision: allow ? 'accept' : 'decline' });
  }

  async close() {
    this.stopInput();
    this.closing = true;
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 3000);
    await this.exited;
    clearTimeout(timer);
  }

  onRequest({ id, method, params = {} }) {
    if (params.threadId && this.threadId && params.threadId !== this.threadId) return this.rpc.refuse(id, 'unknown thread');
    const approvalId = `r${id}`;
    // A title or detail is a program text made by `own` (with its descriptor) or Codex's own value, shown as a string.
    const field = (name, value) => (value?.[OWN] ? { [name]: value.text, [`${name}I18n`]: value.i18n } : { [name]: String(value) });
    const ask = (kind, title, detail, extra = {}) => {
      this.approvals.set(approvalId, { id, kind, ...extra });
      this.emit('approval', { approvalId, status: 'requested', ...field('title', title), ...field('detail', detail ?? '') });
    };
    switch (method) {
      case 'item/tool/requestUserInput': {
        const fields = questionsFor('codex', params.questions);
        if (!fields) break;
        if (!this.turnId || params.threadId !== this.threadId || params.turnId !== this.turnId ||
            this.stoppingInput || this.closing) return this.rpc.refuse(id, 'invalid or stale questions');
        this.emit('question', { nativeId: id, fields, reply: answers => {
          if (this.turnId !== params.turnId || this.stoppingInput || !this.child.stdin.writable)
            throw driverError('conflict','errors.question.closed');
          this.rpc.respond(id, { answers: answers ? Object.fromEntries(params.questions.map((q,i) =>
            [q.id, { answers: answers[i] }])) : {} });
        } });
        return;
      }
      case 'item/tool/call': {
        const tool = this.options.browserTool;
        const active = () => this.turnId && params.threadId === this.threadId &&
          params.turnId === this.turnId && !this.stoppingInput && !this.closing;
        if (!tool || params.namespace != null || params.tool !== tool.spec.name || !active())
          return this.rpc.refuse(id, 'tool unavailable');
        const respond = result => {
          if (!active()) return this.rpc.refuse(id, 'turn closed');
          this.rpc.respond(id, { success: !result.error, contentItems: [{ type: 'inputText', text: JSON.stringify(result) }] });
        };
        tool.call(params.arguments).then(respond, () => respond({ error: 'browser unavailable; check before retrying' }));
        return;
      }
      case 'item/commandExecution/requestApproval':
        return ask('command', `Shell: ${shown(params).replace(/\s+/g, ' ').slice(0, 200)}`, params.reason ?? (params.cwd ? own('notices.driver.approvalFolder', { path: params.cwd }) : ''));
      case 'item/fileChange/requestApproval':
        return ask('file', own('notices.driver.approvalFileChanges'), params.reason ?? (params.grantRoot ? own('notices.driver.approvalFolder', { path: params.grantRoot }) : ''));
      case 'item/permissions/requestApproval':
        return ask('permissions', own('notices.driver.approvalPermissions'), params.reason ?? excerpt(params.permissions, 600), { permissions: params.permissions ?? {} });
      case 'execCommandApproval':
        return ask('legacy', `Shell: ${[].concat(params.command ?? []).join(' ').slice(0, 200)}`, params.reason ?? '');
      case 'applyPatchApproval':
        return ask('legacy', own('notices.driver.approvalFileChanges'), params.reason ?? '');
    }
    this.rpc.refuse(id, `not supported by this client: ${method}`);
    this.emit('notice', { level: 'warning', code: 'unsupported-request', ...programText('notices.driver.codexUnsupportedRequest', { method }) });
  }

  onNotification({ method, params = {} }) {
    if (this.closing || (params.threadId && this.threadId && params.threadId !== this.threadId)) return;
    switch (method) {
      case 'serverRequest/resolved':
        this.emit('question-closed', { nativeId: params.requestId });
        return;
      case 'account/updated': return this.emit('limits-reset', {});
      case 'account/rateLimits/updated': return this.emit('limits', params);
      case 'model/rerouted':
        if (this.startFlight && params.threadId === this.threadId && (!this.turnId || params.turnId === this.turnId)) {
          this.startFlight.models ??= new Set([this.currentModel]);
          this.startFlight.models.add(params.toModel ?? 'unknown');
          this.startFlight.measurement.rerouted = true;
        }
        return;
      case 'turn/started': if (params.threadId === this.threadId) this.begin(params.turn?.id); return;
      case 'thread/tokenUsage/updated': {
        if (!this.turnId || params.threadId !== this.threadId || params.turnId !== this.turnId) return;
        const flight = this.startFlight;
        const sample = flight?.usage?.observe(params.tokenUsage);
        flight?.measurement.codex(sample, params.model, params.tokenUsage?.modelContextWindow);
        if (params.model) this.startFlight?.models?.add(params.model);
        const contextWindow = codexWindow(params.tokenUsage);
        if (contextWindow) this.emit('context-window', { turnId: this.turnId, contextWindow });
        return;
      }
      case 'thread/compacted':
        if (this.turnId && params.threadId === this.threadId && params.turnId === this.turnId) {
          this.startFlight?.measurement.compact();
          this.emit('context-window', { turnId: this.turnId, contextWindow: null });
        }
        return;
      case 'thread/settings/updated':
        this.configuredPermission = permissionMode(params.threadSettings ?? {});
        this.reportPermissions();
        this.permissionWaiter?.(this.configuredPermission);
        if (params.threadId === this.threadId && params.threadSettings?.model && Object.hasOwn(params.threadSettings, 'effort'))
          this.modelWaiter?.({ model: params.threadSettings.model, effort: params.threadSettings.effort });
        return;
      case 'turn/completed': {
        const flight = this.startFlight, turn = params.turn ?? {}, turnId = turn.id;
        if (!flight || params.threadId !== this.threadId || typeof turnId !== 'string' || !turnId || this.finished === turnId
            || (flight.turnId && flight.turnId !== turnId)) return;
        if (!this.turnId) this.begin(turnId, true);                   // completion can precede start notification
        flight.completed = true;
        if (flight.acknowledged) this.startFlight = null;
        this.finished = turnId; this.turnId = null; this.approvals.clear();
        this.turnPermission = null;
        this.reportPermissions();
        const outcome = turn.status === 'completed' ? { outcome: 'ok' } : turn.status === 'interrupted' ? { outcome: 'interrupted' }
          : { outcome: 'failed', error: String(turn.error?.message ?? turn.status ?? 'error').slice(0, 1000) };
        const modelError = isModelError(turn.error?.codexErrorInfo, turn.error?.message);
        if (modelError) this.modelFailure = { kind: 'model', error: outcome.error };
        const usage = flight.usage?.result();
        if (turn.model) flight.models.add(turn.model);
        const model = [...flight.models].join(', ');
        this.emit('turn-completed', { turnId, ...outcome, measurement:flight.measurement.finish({ model:turn.model }), ...(usage ? { usage, model, ...codexCost(model, usage) } : {}), ...(modelError ? { modelError: true } : {}) });
        this.continueAfterTurn();
        return;
      }
      case 'item/agentMessage/delta':
        if (params.delta) this.emit('text', { itemId: params.itemId, channel: 'answer', delta: params.delta });
        return;
      case 'item/reasoning/summaryTextDelta':
        if (params.delta) this.emit('text', { itemId: params.itemId, channel: 'reasoning', delta: params.delta });
        return;
      case 'item/started': {
        if (this.turnId && params.threadId === this.threadId && params.turnId === this.turnId &&
            (params.item?.type === 'reasoning' || params.item?.type === 'userMessage'))
          this.emit('thinking', { turnId: this.turnId });
        const tool = toolOf(params.item ?? {});
        if (tool) this.emit('tool', { itemId: params.item.id, name: tool.name, title: tool.title, status: 'started' });
        return;
      }
      case 'item/completed': {
        const item = params.item ?? {};
        if (item.type === 'contextCompaction' && this.turnId && params.threadId === this.threadId && params.turnId === this.turnId) {
          this.startFlight?.measurement.compact();
          this.emit('context-window', { turnId: this.turnId, contextWindow: null });
        }
        if (item.type === 'agentMessage') { if (item.text) this.emit('text', { itemId: item.id, channel: 'answer', text: item.text, done: true }); return; }
        if (item.type === 'reasoning') {
          const text = [].concat(item.summary ?? []).map(part => (typeof part === 'string' ? part : part?.text ?? '')).filter(Boolean).join('\n');
          if (text) this.emit('text', { itemId: item.id, channel: 'reasoning', text, done: true });
          return;
        }
        const tool = toolOf(item);
        if (tool) this.emit('tool', { itemId: item.id, name: tool.name, title: tool.title, status: tool.failed ? 'failed' : 'completed',
          ...(tool.output === null || tool.output === undefined ? {} : { output: excerpt(tool.output) }) });
        return;
      }
      case 'error':
        this.emit('notice', { level: params.willRetry ? 'warning' : 'error', code: 'provider-error',
          ...(params.error?.message == null ? programText('notices.driver.codexError') : { text: String(params.error.message).slice(0, 1000) }) });
        return;
      case 'model/rerouted': {
        const model = params.toModel ?? params.model;
        if (model) this.emit('observed-model', { model });
        this.emit('notice', { level: 'info', code: 'model', ...(model == null ? programText('notices.driver.codexModelOther') : programText('notices.driver.codexModel', { model })) });
        return;
      }
      default: return;
    }
  }
}

export function codexDriver() {
  return {
    id: 'codex', label: 'Codex',

    async discover({ executable = null, explicit = false, env = process.env } = {}) {
      let file;
      if (explicit) {
        if (!fileExists(executable)) return { ok: false, ...discoveryError(`the configured executable is missing: ${executable}`, 'errors.driver.executableMissing', { path: executable }), executable };
        file = executable;
      } else file = locate(env, executable);
      if (!file) return { ok: false, ...discoveryError('Codex is not installed: no desktop application binary and no codex on PATH', 'errors.driver.codexNotInstalled') };
      const childEnv = providerEnv(env);
      const [versionFile, versionArgs] = command(file, ['--version']);
      const version = await run(versionFile, versionArgs, { env: childEnv });
      if (version.code !== 0) return { ok: false, executable: file, ...discoveryError(`codex --version failed: ${version.error ?? version.stderr.trim()}`, 'errors.driver.versionFailed',
        { command: 'codex --version', detail: version.error ?? version.stderr.trim() }, { detail: version.errorI18n }) };
      const found = { executable: file, version: version.stdout.trim().split(/\s+/).pop() };
      const child = startServer(file, { cwd: os.tmpdir(), env: childEnv });
      child.stderr.resume();
      const rpc = new Rpc(child, { onNotification: () => {}, onRequest: message => rpc.refuse(message.id, 'not supported during discovery') });
      try {
        await rpc.call('initialize', { clientInfo: CLIENT, capabilities: { experimentalApi: true } }, 30000);
        rpc.notify('initialized', {});
        const models = [];
        for (let cursor = null, page = 0; page < 20; page++) {
          const list = await rpc.call('model/list', cursor ? { cursor } : {}, 30000);
          for (const model of list.data ?? []) {
            if (model.hidden) continue;
            models.push({ id: model.model ?? model.id, label: model.displayName ?? model.id,
              efforts: (model.supportedReasoningEfforts ?? []).map(option => option.reasoningEffort ?? option).filter(Boolean),
              defaultEffort: model.defaultReasoningEffort ?? null, isDefault: Boolean(model.isDefault) });
          }
          cursor = list.nextCursor ?? null;
          if (!cursor) break;
        }
        return { ok: true, error: null, ...found, permissions: PERMISSIONS, permissionOptions: permissionOptions('codex'), models };
      } catch (error) {
        return { ok: false, ...found, ...discoveryError(`the app server did not list models: ${error.message}`, 'errors.driver.codexNoModels', { detail: error.message }, { detail: error.i18n }) };
      } finally { child.stdin.end(); setTimeout(() => child.kill(), 2000).unref(); }
    },

    async deleteSession({ binding, executable, explicit, env = process.env }) {
      const file = explicit ? executable : locate(env, executable);
      if (!file || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(binding.id)) return false;
      const child = startServer(file, { cwd: os.tmpdir(), env: providerEnv(env) });
      child.stderr.resume();
      const rpc = new Rpc(child, { onNotification: () => {}, onRequest: msg => rpc.refuse(msg.id, 'unsupported') });
      try {
        await rpc.call('initialize', { clientInfo: CLIENT, capabilities: { experimentalApi: true } }, 10000);
        rpc.notify('initialized', {});
        const threadId = binding.id;
        const { thread } = await rpc.call('thread/read', { threadId, includeTurns: false }, 10000);
        if (thread?.id !== threadId || !samePath(thread.cwd, binding.cwd) || thread.status?.type === 'active') return false;
        const ack = await rpc.call('thread/delete', { threadId }, 20000);
        return !!ack && typeof ack === 'object' && !Array.isArray(ack);
      } finally { child.stdin.end(); setTimeout(() => child.kill(), 2000).unref(); }
    },

    async readLimits({ executable, env }) {
      const child = startServer(executable, { cwd: os.tmpdir(), env: providerEnv(env) });
      child.stderr.resume();
      const rpc = new Rpc(child, { onNotification: () => {}, onRequest: msg => rpc.refuse(msg.id, 'unsupported') });
      try {
        await rpc.call('initialize', { clientInfo: CLIENT, capabilities: { experimentalApi: true } }, 5000);
        rpc.notify('initialized', {});
        return await rpc.call('account/rateLimits/read', {}, 8000);
      } finally { child.stdin.end(); setTimeout(() => child.kill(), 2000).unref(); }
    },

    open(options, emit) { return new CodexSession(options, emit); },
  };
}
