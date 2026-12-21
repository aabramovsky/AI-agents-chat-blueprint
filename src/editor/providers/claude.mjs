// Claude Code driver: one long-lived `claude -p` process per session, JSON lines in both directions.
// Checked live against Claude Code 2.1.332. The control requests used here (initialize, interrupt,
// can_use_tool) are the channel of the Agent SDK; they are not documented as a stable command-line
// interface, so the version is reported at discovery and unknown events are passed over, not fatal.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, open, readdir, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PERMISSIONS, DriverError, IdleBoundary, driverError, describedFailure, discoveryError, lines, excerpt, toolTitle, findOnPath, fileExists, run, providerEnv, command } from './contract.mjs';
import { questionsFor } from '../questions.mjs';
import { canonicalPermission, permissionOptions } from '../permissions.mjs';
import { claudeInput } from './inputs.mjs';
import { samePath } from '../session-binding.mjs';
import { claudeCost } from '../turn-cost.mjs';
import { Measurement } from '../measurement.mjs';
import { claudeUsage, windowSample } from '../token-usage.mjs';
import { programText } from '../layout.mjs';

// The mode a session reports for each level. `manual` on the command line is reported as `default`.
const MODES = { full: 'bypassPermissions', edits: 'acceptEdits', ask: 'default', manual: 'default', auto: 'auto', plan: 'plan' };
const MODE_ARGS = { full: ['--dangerously-skip-permissions'], edits: ['--permission-mode', 'acceptEdits'],
  ask: ['--permission-mode', 'manual'], manual: ['--permission-mode', 'manual'], auto: ['--permission-mode', 'auto'], plan: ['--permission-mode', 'plan'] };
const FROM_MODE = { bypassPermissions: 'full', acceptEdits: 'edits', default: 'manual', manual: 'manual', auto: 'auto', plan: 'plan' };
const STREAM = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
function supportsName(version) {
  // The session --name flag was introduced in Claude Code 2.1.76.
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const [major, minor, patch] = version.split('.').map(Number);
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 76)));
}
const START_TIMEOUT_MS = 60000;
const EFFORT_ENV = 'CLAUDE_CODE_EFFORT_LEVEL';
const EFFORT_SETTINGS = ['--settings', JSON.stringify({ env: { [EFFORT_ENV]: '' } })];
function effortEnvKey(key) { return (process.platform === 'win32' ? key.toUpperCase() : key) === EFFORT_ENV; }
function claudeEnv(env) {
  return Object.fromEntries(Object.entries(providerEnv(env)).filter(([key]) => !effortEnvKey(key)));
}

/** The executable itself, not a shell wrapper: a wrapper cannot be started without a shell on Windows. */
function locate(env) {
  const home = os.homedir();
  if (process.platform !== 'win32') {
    return findOnPath(['claude'], env) ?? [path.join(home, '.local', 'bin', 'claude')].find(fileExists) ?? null;
  }
  const direct = findOnPath(['claude.exe'], env);
  if (direct) return direct;
  const shim = findOnPath(['claude.cmd'], env);                  // npm installs a wrapper next to the package
  const candidates = [
    shim && path.join(path.dirname(shim), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    path.join(home, '.local', 'bin', 'claude.exe'),
  ];
  return candidates.find(fileExists) ?? null;
}

const flatten = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => (part?.type === 'text' ? part.text : part?.type ? `[${part.type}]` : '')).join('\n') : JSON.stringify(content ?? '');

/** Start a stream process and answer its `initialize` request: resolves to the response body. */
function initialize(child, write, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(describedFailure('Claude Code did not answer in time', 'errors.driver.claudeNoAnswer')), timeoutMs);
    child.once('initialized', body => { clearTimeout(timer); resolve(body); });
    child.once('refused', reason => { clearTimeout(timer); reject(reason instanceof Error ? reason : new Error(reason)); });
    // `close`, not `exit`: by then the error text of the process has been read in full.
    child.once('close', code => { clearTimeout(timer); reject(describedFailure(`Claude Code ended before it was ready (code ${code})`, 'errors.driver.claudeEndedEarly', { code: String(code) })); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    write({ type: 'control_request', request_id: 'initialize', request: { subtype: 'initialize', hooks: null } });
  });
}

class ClaudeSession {
  constructor(options, emit) {
    this.emit = emit; this.options = options;
    this.id = options.resume ?? randomUUID();
    this.busy = false; this.turn = 0; this.turnId = null; this.unreplayed = new Set(); this.observations = new Map(); this.interrupting = null; this.closing = false;
    this.blocks = new Map();               // message id -> number of content blocks seen
    this.tools = new Map();                // tool use id -> { name, title }
    this.requests = new Map();             // approval id -> the tool input to return on allow
    this.controls = new Map(); this.unavailable = {}; this.unavailableI18n = {}; this.effective = null;
    this.stderr = '';
    this.idle = new IdleBoundary(() => this.isIdle());
    this.configuredEffort = options.effort ?? null;
    this.processEnv = claudeEnv(options.env);
    // Preserve only the session-specific channel supplied by Manager. Discovery
    // and other provider launches do not receive this credential.
    const args = [...STREAM, ...EFFORT_SETTINGS, '--include-partial-messages', '--replay-user-messages', '--permission-prompt-tool', 'stdio',
      ...(MODE_ARGS[options.permissions] ?? MODE_ARGS.ask), '--model', options.model,
      ...(options.effort ? ['--effort', options.effort] : []),
      ...(options.instructions ? ['--append-system-prompt', options.instructions] : []),
      ...(options.addDirs ?? []).flatMap(dir => ['--add-dir', dir]),
      ...(!options.resume && options.sessionTitle && supportsName(options.providerVersion) ? ['--name', options.sessionTitle] : []),
      ...(options.resume ? ['--resume', options.resume] : ['--session-id', this.id])];
    this.child = spawn(...command(options.executable, args), { cwd: options.cwd, env: this.processEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdin.on('error', () => {});                         // a closed pipe shows as the exit below
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', data => { this.stderr = (this.stderr + data).slice(-2000); });
    lines(this.child.stdout, line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      try { this.onEvent(event); } catch (error) {
        this.emit('notice', { level: 'warning', code: 'driver', ...programText('notices.driver.claudeEventUnparsed', { detail: error.message }) });
      }
    });
    // Failed spawn emits error + close, but no exit. Waiting for exit would hang shutdown forever.
    this.exited = new Promise(resolve => this.child.once('close', code => resolve(code)));
    this.child.on('error', () => {});
    this.ready = initialize(this.child, value => this.write(value), START_TIMEOUT_MS).then(body => {
      const listed = (body.models ?? []).find(model => model.value === options.model);
      this.model = listed?.resolvedModel ?? options.model;
      this.configuredModel = { requested: options.model, resolved: this.model };
      this.reportPermissions(body.current_permission_mode, true);
      this.started = true;
      return { sessionId: this.id, model: this.model };
    }, error => {
      this.child.kill();
      const detail = this.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 500);
      throw new DriverError(options.resume ? 'resume-failed' : 'start-failed', detail || error.message, { i18n: detail ? null : error.i18n });
    });
    this.ready.catch(() => {});
    this.exited.then(code => {
      this.interrupting = null;
      this.stopInput();
      for (const pending of this.controls.values()) { clearTimeout(pending.timer); pending.reject(driverError('not-running', 'errors.driver.claudeEnded')); }
      this.controls.clear();
      if (this.started) this.emit('exit', { code, expected: this.closing });
    });
  }

  write(value) { if (this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(value)}\n`); }

  /** The `permissions` event. A reason the program wrote brings its descriptor in `unavailableI18n`; Claude's own reasons stay literal. */
  permissionsEvent() {
    return { effective: this.effective, pending: null, unavailable: { ...this.unavailable },
      ...(Object.keys(this.unavailableI18n).length ? { unavailableI18n: { ...this.unavailableI18n } } : {}) };
  }

  reportPermissions(mode, initial = false) {
    if (!mode) return;
    this.effective = FROM_MODE[mode] ?? mode;
    const wanted = canonicalPermission('claude', this.options.permissions);
    if (initial && wanted === 'full' && this.effective !== 'full') {
      const reason = programText('errors.driver.claudeNoFullAccess');
      this.unavailable.full = reason.text; this.unavailableI18n.full = reason.i18n;
    }
    this.emit('permissions', this.permissionsEvent());
    if (initial && mode !== MODES[this.options.permissions] && !this.modeReported) {
      this.modeReported = true;
      this.emit('notice', { level: 'warning', code: 'permission-mode',
        ...programText('notices.driver.claudeModeMismatch', { requested: MODES[this.options.permissions], actual: mode }) });
    }
  }

  async setPermissions(value) {
    const mode = canonicalPermission('claude', value);
    if (!MODES[mode]) throw driverError('invalid', 'errors.driver.claudeUnknownMode');
    await this.ready;
    const requestId = `permissions-${randomUUID()}`;
    try {
      const body = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this.controls.delete(requestId); reject(driverError('timeout', 'errors.driver.claudePermissionsTimeout')); }, 15000);
        this.controls.set(requestId, { resolve, reject, timer });
        this.write({ type: 'control_request', request_id: requestId, request: { subtype: 'set_permission_mode', mode: MODES[mode] } });
      });
      if (body.mode !== MODES[mode]) throw driverError('unsupported', 'errors.driver.claudeModeNotConfirmed');
      this.options.permissions = mode;
      delete this.unavailable[mode]; delete this.unavailableI18n[mode];
      this.reportPermissions(body.mode);
    } catch (error) {
      if (/disabled by settings|unavailable for this model/i.test(error.message)) {
        this.unavailable[mode] = error.message; delete this.unavailableI18n[mode];
        this.emit('permissions', this.permissionsEvent());
      }
      throw error;
    }
  }

  isIdle() {
    return this.started && !this.closing && !this.identityFailure && !this.busy && this.unreplayed.size === 0;
  }

  waitForIdle(signal) { return this.idle.wait(signal); }

  forcedEffort() {
    const forced = Object.entries(this.processEnv).find(([key]) => effortEnvKey(key))?.[1];
    return forced || null;
  }

  currentModelSettings() {
    return this.configuredModel && this.configuredEffort !== undefined
      ? { model: this.configuredModel.resolved, effort: this.configuredEffort } : null;
  }

  canSetModelSettings(pair) {
    const forced = this.forcedEffort();
    return !this.identityFailure && (!forced || pair.effort === null || pair.effort === forced);
  }

  modelControl(subtype, params, context) {
    if (this.identityFailure || this.closing) throw driverError('not-running', 'errors.session.stopped');
    context.beforeControl();
    const requestId = `${subtype}-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.controls.get(requestId);
        if (!pending) return;
        pending.late = context.lateControl;
        reject(Object.assign(driverError('unknown', 'errors.modelSettings.unknown'), { pending: true }));
      }, 15000);
      this.controls.set(requestId, { resolve, reject, timer, model: true });
      this.write({ type: 'control_request', request_id: requestId, request: { subtype, ...params } });
    });
  }

  async changeModel(target, context) {
    const response = await this.modelControl('set_model', { model: target.requested }, context);
    if (response.model !== target.requested && response.model !== target.resolved) {
      this.configuredModel = null;
      throw driverError('unknown', 'errors.modelSettings.unknown');
    }
    this.configuredModel = { requested: target.requested, resolved: response.model };
  }

  async setModelSettings(pair, context) {
    if (!this.canSetModelSettings(pair)) throw driverError('unsupported', 'errors.modelSettings.forcedEffort');
    const previous = this.configuredModel;
    const changingModel = previous?.requested !== pair.model;
    if (changingModel) await this.changeModel({ requested: pair.model, resolved: pair.resolvedModel ?? pair.model }, context);
    if (this.configuredEffort !== pair.effort || (changingModel && pair.effort === null)) {
      try {
        await this.modelControl('apply_flag_settings', { settings: { effortLevel: pair.effort } }, context);
      } catch (error) {
        if (error.code === 'unknown') this.configuredEffort = undefined;
        if (changingModel && error.code !== 'unknown') {
          this.configuredEffort = undefined;
          if (!previous) throw driverError('unknown', 'errors.modelSettings.unknown');
          try { await this.changeModel(previous, context); }
          catch (rollback) { throw Object.assign(driverError('unknown', 'errors.modelSettings.unknown'), { pending: rollback.pending }); }
          error.partial = true;
        }
        throw error;
      }
    }
    this.configuredEffort = pair.effort;
    return { model: this.configuredModel.resolved, effort: pair.effort, forcedEffort: this.forcedEffort() };
  }

  sendTracked(text, attachments, options) {
    if (!this.child.stdin.writable) throw driverError('not-running','errors.driver.claudeEnded');
    let settle;
    const receipt = new Promise(resolve=>{ settle = resolve; });
    this.send(text,attachments,{...options,observeExecution:true,settle});
    return receipt;
  }

  stopInput() {
    for (const item of this.observations.values()) if (item.settle) {
      item.attempt.report('unknown');
      item.settle({status:'unknown'});
      item.settle = null;
    }
  }

  send(text, attachments = [], { trace, handoff, separate, observeExecution, settle } = {}) {
    if (separate && !this.isIdle()) throw driverError('conflict', 'errors.tasks.changed');
    const observe = observeExecution && trace && this.isIdle();
    this.candidate = null;
    const content = claudeInput(text, attachments);
    const uuid = randomUUID();
    this.unreplayed.add(uuid);
    if (trace) this.observations.set(uuid, { trace, settle, attempt: trace.attempt(this.busy ? 'steer' : 'turn') });
    const sent = Date.now();
    const send = () => this.write({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: this.id, uuid });
    try { if (handoff) handoff(send); else send(); }
    catch (error) {
      this.unreplayed.delete(uuid);
      this.observations.delete(uuid);
      throw error;
    }
    if (!this.busy) this.begin(sent);
    if (observe) this.candidate = { uuid, key: trace.current(), turn: this.turnId };
  }

  begin(sent) {
    this.measurement = new Measurement('claude', sent);
    this.turnMessages = new Map();
    this.busy = true;
    this.lastCall = null;
    this.turnId = `t${++this.turn}`;
    this.emit('turn-started', { turnId: this.turnId });
  }

  async interrupt() {
    if (!this.busy || this.interrupting) return;
    this.candidate = null;
    const id = `interrupt-${randomUUID()}`;
    this.write({ type: 'control_request', request_id: id, request: { subtype: 'interrupt' } });
    this.interrupting = {id, turn: this.turnId, confirmed: false, questions: new Map()};
  }

  approve(approvalId, decision) {
    const input = this.requests.get(approvalId);
    if (input === undefined) return;
    this.requests.delete(approvalId);
    const response = decision === 'allow' ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: 'Действие отклонено владельцем в окне редактора.' }; // i18n-exempt: Claude reads this refusal
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: approvalId, response } });
  }

  async close() {
    this.closing = true;
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 5000);
    await this.exited;
    clearTimeout(timer);
  }

  onEvent(event) {
    if (this.identityFailure || (event.session_id && event.session_id !== this.id && !(event.type === 'system' && event.subtype === 'init'))) return;
    switch (event.type) {
      case 'control_response':
        // A refusal leaves the current question open. Success still needs a terminal result.
        if (this.interrupting && this.interrupting.turn === this.turnId &&
            event.response?.request_id === this.interrupting.id) {
          const pending = this.interrupting;
          if (pending.confirmed) return;
          if (event.response.subtype === 'error') {
            this.interrupting = null;
            for (const question of pending.questions.values()) this.emit('question', question);
          } else if (event.response.subtype === 'success') {
            pending.confirmed = true;
            pending.questions.clear();
          }
          return;
        }
        if (this.controls.has(event.response?.request_id)) {
          const pending = this.controls.get(event.response.request_id);
          this.controls.delete(event.response.request_id); clearTimeout(pending.timer);
          if (pending.late) {
            this.configuredModel = null;
            this.configuredEffort = undefined;
            pending.late();
            return;
          }
          if (event.response.subtype === 'success') pending.resolve(event.response.response ?? {});
          else if (pending.model && event.response.subtype !== 'error') pending.reject(driverError('unknown', 'errors.modelSettings.unknown'));
          else pending.reject(event.response.error != null ? new DriverError('unsupported', event.response.error) : driverError('unsupported', 'errors.driver.claudeModeRefused'));
          return;
        }
        if (event.response?.request_id === 'initialize') {
          if (event.response.subtype === 'success') this.child.emit('initialized', event.response.response ?? {});
        }
        return;
      case 'control_cancel_request':
        this.interrupting?.questions.delete(event.request_id);
        this.emit('question-closed', { nativeId: event.request_id });
        return;
      case 'control_request': return this.onRequest(event);
      case 'system': return this.onSystem(event);
      case 'stream_event': return this.onStream(event);
      case 'assistant': return this.onAssistant(event);
      case 'user': return this.onUser(event);
      case 'result': return this.onResult(event);
      case 'rate_limit_event':
        if (event.rate_limit_info?.status) this.emit('limits', event.rate_limit_info);
        return;
      default: return;
    }
  }

  onRequest(event) {
    const request = event.request ?? {};
    if (request.subtype !== 'can_use_tool') {
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: event.request_id, error: `unsupported request: ${request.subtype}` } });
      return;
    }
    if (request.tool_name === 'AskUserQuestion') {
      const { questions } = request.input ?? {};
      const fields = questionsFor('claude', questions);
      const turn = this.turnId;
      const send = response => this.write({ type: 'control_response', response: {
        subtype: 'success', request_id: event.request_id, response,
      } });
      if (this.interrupting?.confirmed) return send({ behavior: 'deny', message: 'Turn interrupted' });
      if (!turn || !fields) return send({ behavior: 'deny', message: 'Invalid question' });
      const question = { nativeId: event.request_id, fields, reply: answers => {
        if (turn !== this.turnId || !this.child.stdin.writable) throw driverError('conflict','errors.question.closed');
        if (this.interrupting) throw Object.assign(driverError('conflict','errors.question.closed'), {questionPending:true});
        if (!answers) return send({ behavior: 'deny', message: 'User skipped the question' });
        send({ behavior: 'allow', updatedInput: { ...request.input,
          answers: Object.fromEntries(questions.map((q,i) => [q.question, answers[i].join(', ')])) } });
      } };
      // Don't answer on the owner's behalf or publish a transient form to Telegram.
      if (this.interrupting) this.interrupting.questions.set(question.nativeId, question);
      else this.emit('question', question);
      return;
    }
    this.requests.set(event.request_id, request.input ?? {});
    this.emit('approval', { approvalId: event.request_id, status: 'requested',
      title: toolTitle(request.display_name ?? request.tool_name, request.input), detail: request.description || excerpt(request.input, 600) });
  }

  onSystem(event) {
    if (event.subtype === 'compact_boundary' && !event.parent_tool_use_id && this.busy) {
      this.measurement.compact();
      this.lastCall = null;
      this.emit('context-window', { turnId: this.turnId, contextWindow: null });
    }
    if (event.permissionMode) this.reportPermissions(event.permissionMode, !this.effective);
    if (event.subtype !== 'init') return;
    if (event.session_id && event.session_id !== this.id) {
      const failure = describedFailure('Claude returned a different session ID. No new session will be substituted.', 'errors.driver.claudeOtherSession');
      this.identityFailure = true;
      if (!this.started) this.child.emit('refused', failure);
      else this.emit('resume-failed', { message: failure.message, i18n: failure.i18n });
      this.child.kill();
      return;
    }
    if (event.session_id === this.id) this.identityConfirmed = true;
    this.observeModel(event.model);
  }

  observeModel(model) {
    if (!model || model === '<synthetic>' || model === this.observedModel) return;
    this.observedModel = model;
    this.emit('observed-model', { model });
    if (model !== this.model) {
      this.model = model;
      this.emit('notice', { level: 'info', code: 'model', ...programText('notices.driver.claudeModel', { model }) });
    }
  }

  // Only the last top-level message estimates the context. result.usage can
  // include multiple model calls and modelUsage can include other models.
  updateCall(message) {
    if (!this.busy) return;
    const usage = claudeUsage(message?.usage);
    if (usage || this.lastCall?.id !== message?.id) {
      this.lastCall = usage ? { id: message.id, model: message.model ?? this.model,
        input: usage.input, output: usage.output } : null;
    }
  }

  callWindow(models) {
    const call = this.lastCall;
    if (!call) return null;
    if (models) this.windowLimit = { model: call.model, limit: models[call.model]?.contextWindow };
    return windowSample(call.input + call.output, this.windowLimit?.model === call.model ? this.windowLimit.limit : null);
  }

  // Local begin() and replay are insufficient. Wait for the first real
  // model message of this exact session after replay, before result.
  observeExecution(event, message, stream = false) {
    const id = message?.id;
    if (typeof id !== 'string' || !id || event.session_id !== this.id) return;
    this.seenMessages ??= new Set();
    // A stream start proves the message ID before it necessarily has usage.
    // The session-wide replay fence must still exclude a previous turn's IDs.
    if (this.busy && this.identityConfirmed && !event.error && !message.error &&
        (!this.seenMessages.has(id) || this.turnMessages.has(id))) {
      const model = message.model ?? this.turnMessages.get(id);
      if (model !== '<synthetic>') {
        if (stream && !this.seenMessages.has(id) && !this.turnMessages.has(id) && !this.closing && !this.interrupting)
          this.emit('thinking', { turnId: this.turnId });
        if (this.turnMessages.has(id) || this.turnMessages.size < 256) this.turnMessages.set(id, model);
        else this.measurement.truncated = true;
        this.measurement.claude({ ...message, model }, Boolean(model));
      }
    }
    if (this.seenMessages.has(id)) return;
    const c = this.candidate;
    if (c?.attempt && this.identityConfirmed && !this.closing && !this.interrupting && this.busy &&
        c.turn === this.turnId && !event.error && !message.error && message.model !== '<synthetic>') {
      if (stream && !message.model) { c.partial = id; return; }
      if (message.model && (!c.partial || c.partial === id)) {
        c.attempt.executing(c.key);
        this.candidate = null;
      }
    }
    this.seenMessages.add(id);
  }

  onStream(event) {
    if (event.parent_tool_use_id) return;                           // inner events of a subagent
    const inner = event.event ?? {};
    if (inner.type === 'message_start') {
      this.observeExecution(event, inner.message, true);
      this.streaming = inner.message?.id ?? null;
      this.updateCall(inner.message);
      return;
    }
    if (inner.type === 'message_delta' && this.busy && this.lastCall &&
        Number.isSafeInteger(inner.usage?.output_tokens) && inner.usage.output_tokens >= 0) {
      this.lastCall.output = inner.usage.output_tokens;
      this.measurement.delta(this.lastCall.id, this.lastCall.output);
      this.emit('context-window', { turnId: this.turnId, contextWindow: this.callWindow() });
      return;
    }
    if (inner.type !== 'content_block_delta' || !this.streaming) return;
    const itemId = `${this.streaming}:${inner.index}`;
    if (inner.delta?.type === 'text_delta' && inner.delta.text) this.emit('text', { itemId, channel: 'answer', delta: inner.delta.text });
    else if (inner.delta?.type === 'thinking_delta' && inner.delta.thinking) this.emit('text', { itemId, channel: 'reasoning', delta: inner.delta.thinking });
  }

  onAssistant(event) {
    if (event.parent_tool_use_id) return;
    this.observeExecution(event, event.message);
    if (!event.error && event.message?.model !== '<synthetic>') this.updateCall(event.message);
    if (!event.error) this.observeModel(event.message?.model);
    const messageId = event.message?.id ?? 'message';
    for (const block of event.message?.content ?? []) {
      const index = this.blocks.get(messageId) ?? 0;
      this.blocks.set(messageId, index + 1);
      const itemId = `${messageId}:${index}`;
      if (block.type === 'text' && block.text) this.emit('text', { itemId, channel: 'answer', text: block.text, done: true });
      else if (block.type === 'thinking' && block.thinking) this.emit('text', { itemId, channel: 'reasoning', text: block.thinking, done: true });
      else if (block.type === 'tool_use') {
        const tool = { name: block.name, title: toolTitle(block.name, block.input) };
        this.tools.set(block.id, tool);
        this.emit('tool', { itemId: block.id, ...tool, status: 'started' });
      }
    }
    if (this.blocks.size > 200) this.blocks.delete(this.blocks.keys().next().value);
  }

  onUser(event) {
    if (event.isReplay) {
      if (!event.parent_tool_use_id && event.session_id === this.id && this.unreplayed.delete(event.uuid)) {
        const tracked = this.observations.get(event.uuid);
        this.observations.delete(event.uuid);
        if (tracked) {
          const key = this.busy ? tracked.trace.current() : null;
          tracked.attempt.report(key ? 'accepted' : 'admitted', key);
          tracked.settle?.({status:'accepted'});
          tracked.settle = null;
          if (key && this.candidate?.uuid === event.uuid && this.candidate.key === key && !event.parent_tool_use_id)
            this.candidate.attempt = tracked.attempt;
        }
      }
      this.idle.changed();
      return;
    }
    if (event.parent_tool_use_id) return;
    const content = event.message?.content;
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (part.type !== 'tool_result') continue;
      const tool = this.tools.get(part.tool_use_id) ?? { name: 'tool', title: 'tool' };
      this.tools.delete(part.tool_use_id);
      this.emit('tool', { itemId: part.tool_use_id, ...tool, status: part.is_error ? 'failed' : 'completed', output: excerpt(flatten(part.content)) });
    }
  }

  onResult(event) {
    this.candidate = null;
    // Before the session is ready there is no turn: an error result here is the refusal to start, as
    // when the session to resume does not exist (seen live: the error precedes the end of the process).
    if (!this.started && event.is_error) { this.child.emit('refused', String(event.result || (event.errors ?? []).join('; ') || event.subtype)); return; }
    if (!this.busy) return;
    const interrupted = this.interrupting;
    this.interrupting = null;
    const outcome = interrupted ? { outcome: 'interrupted' }
      : event.subtype === 'success' && !event.is_error ? { outcome: 'ok' }
        : { outcome: 'failed', error: String(event.result || (event.errors ?? []).join('; ') || event.subtype || 'error').slice(0, 1000) };
    const turnId = this.turnId;
    const carried = this.unreplayed.size > 0;                            // input the process has not taken yet: it starts the next turn
    this.busy = false; this.turnId = null; this.requests.clear();
    const usage = claudeUsage(event.usage);
    const contextWindow = this.callWindow(event.modelUsage);
    const measurement = this.measurement.finish({ raw:event.usage, byModel:event.model_usage_since_last_result, windows:event.modelUsage });
    const price = claudeCost(event, this.lastCall?.model ?? this.model);
    this.emit('turn-completed', { turnId, ...outcome, measurement, ...(usage ? { usage, ...price } : price.cost ? price : {}),
      ...(contextWindow ? { contextWindow } : {}) });
    if (carried && !this.busy && !this.closing) this.begin();
    this.idle.changed();
  }
}

// Claude "purge" affects the entire project, and "rm" targets background
// worktrees. Only remove the stopped stream session's exact local transcript.
async function deleteTranscript({ binding, env = process.env }) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(binding.id)) return false;
  const config = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const root = path.join(config, 'projects');
  if (!path.isAbsolute(config) || !(await lstat(config)).isDirectory() || !(await lstat(root)).isDirectory()) return false;
  // Project folder names are encoded differently by different CLI versions.
  // Look for this UUID only, reject aliases, duplicates and unrelated workspaces.
  let file, original;
  for (const dir of await readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.isSymbolicLink()) continue;
    const candidate = path.join(root, dir.name, binding.id + '.jsonl');
    let stat;
    try { stat = await lstat(candidate); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (file || !stat.isFile() || stat.nlink !== 1) return false;
    file = candidate;
    original = stat;
  }
  if (!file) return false;
  const handle = await open(file, 'r');
  let matched = false;
  try {
    for await (const line of handle.readLines()) {
      if (!line.trim()) continue;
      const record = JSON.parse(line);
      if (record.sessionId && record.sessionId !== binding.id) return false;
      if (record.sessionId === binding.id && samePath(record.cwd, binding.cwd)) matched = true;
    }
  } finally { await handle.close(); }
  const current = await lstat(file);
  if (!matched || !current.isFile() || current.ino !== original.ino || current.dev !== original.dev ||
      current.size !== original.size || current.mtimeMs !== original.mtimeMs) return false;
  await unlink(file);
  return true;
}

export function claudeDriver() {
  return {
    id: 'claude', label: 'Claude Code',
    deleteSession: deleteTranscript,

    async discover({ executable = null, explicit = false, env = process.env } = {}) {
      let file = fileExists(executable) ? executable : null;
      if (!file && explicit) return { ok: false, ...discoveryError(`the configured executable is missing: ${executable}`, 'errors.driver.executableMissing', { path: executable }), executable };
      file ??= locate(env);
      if (!file) return { ok: false, ...discoveryError('Claude Code is not installed or is not on PATH', 'errors.driver.claudeNotInstalled') };
      const childEnv = claudeEnv(env);
      const version = await run(...command(file, ['--version']), { env: childEnv });
      if (version.code !== 0) return { ok: false, executable: file, ...discoveryError(`claude --version failed: ${version.error ?? version.stderr.trim()}`, 'errors.driver.versionFailed',
        { command: 'claude --version', detail: version.error ?? version.stderr.trim() }, { detail: version.errorI18n }) };
      // The model list comes from the stream channel itself; no model is called for it.
      const child = spawn(...command(file, [...STREAM, ...EFFORT_SETTINGS, '--no-session-persistence']), { cwd: os.tmpdir(), env: childEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      child.stdin.on('error', () => {});
      lines(child.stdout, line => {
        try {
          const event = JSON.parse(line);
          if (event.type === 'control_response' && event.response?.request_id === 'initialize' && event.response.subtype === 'success') child.emit('initialized', event.response.response ?? {});
        } catch { /* not a JSON line */ }
      });
      let body;
      try { body = await initialize(child, value => child.stdin.write(`${JSON.stringify(value)}\n`), 30000); } catch (error) {
        child.kill();
        return { ok: false, executable: file, version: version.stdout.trim(), ...discoveryError(`the stream channel did not start: ${error.message}`, 'errors.driver.claudeChannelFailed', { detail: error.message }, { detail: error.i18n }) };
      }
      child.stdin.end();
      setTimeout(() => child.kill(), 3000).unref();
      const models = (body.models ?? []).map(model => ({
        id: model.value,
        resolvedModel: model.resolvedModel ?? model.value,
        label: model.resolvedModel && model.resolvedModel !== model.value ? `${model.displayName ?? model.value} (${model.resolvedModel})` : model.displayName ?? model.value,
        efforts: model.supportsEffort ? model.supportedEffortLevels ?? [] : [], defaultEffort: null, isDefault: model.value === 'default',
      }));
      return { ok: true, error: null, executable: file, version: version.stdout.trim().split(/\s+/)[0], permissions: PERMISSIONS, permissionOptions: permissionOptions('claude'), models };
    },

    open(options, emit) { return new ClaudeSession(options, emit); },
  };
}
