// Claude Code driver: one long-lived `claude -p` process per session, JSON lines in both directions.
// Checked live against Claude Code 2.1.332. The control requests used here (initialize, interrupt,
// can_use_tool) are the channel of the Agent SDK; they are not documented as a stable command-line
// interface, so the version is reported at discovery and unknown events are passed over, not fatal.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { PERMISSIONS, DriverError, lines, excerpt, toolTitle, findOnPath, fileExists, run, providerEnv, command } from './contract.mjs';
import { canonicalPermission, permissionOptions } from '../permissions.mjs';
import { claudeInput } from './inputs.mjs';

// The mode a session reports for each level. `manual` on the command line is reported as `default`.
const MODES = { full: 'bypassPermissions', edits: 'acceptEdits', ask: 'default', manual: 'default', auto: 'auto', plan: 'plan' };
const MODE_ARGS = { full: ['--dangerously-skip-permissions'], edits: ['--permission-mode', 'acceptEdits'],
  ask: ['--permission-mode', 'manual'], manual: ['--permission-mode', 'manual'], auto: ['--permission-mode', 'auto'], plan: ['--permission-mode', 'plan'] };
const FROM_MODE = { bypassPermissions: 'full', acceptEdits: 'edits', default: 'manual', manual: 'manual', auto: 'auto', plan: 'plan' };
const STREAM = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
const START_TIMEOUT_MS = 60000;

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
    const timer = setTimeout(() => reject(new Error('Claude Code did not answer in time')), timeoutMs);
    child.once('initialized', body => { clearTimeout(timer); resolve(body); });
    child.once('refused', text => { clearTimeout(timer); reject(new Error(text)); });
    // `close`, not `exit`: by then the error text of the process has been read in full.
    child.once('close', code => { clearTimeout(timer); reject(new Error(`Claude Code ended before it was ready (code ${code})`)); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    write({ type: 'control_request', request_id: 'initialize', request: { subtype: 'initialize', hooks: null } });
  });
}

class ClaudeSession {
  constructor(options, emit) {
    this.emit = emit; this.options = options;
    this.id = options.resume ?? randomUUID();
    this.busy = false; this.turn = 0; this.turnId = null; this.unreplayed = 0; this.interrupting = false; this.closing = false;
    this.blocks = new Map();               // message id -> number of content blocks seen
    this.tools = new Map();                // tool use id -> { name, title }
    this.requests = new Map();             // approval id -> the tool input to return on allow
    this.controls = new Map(); this.unavailable = {}; this.effective = null;
    this.stderr = '';
    const args = [...STREAM, '--include-partial-messages', '--replay-user-messages', '--permission-prompt-tool', 'stdio',
      ...(MODE_ARGS[options.permissions] ?? MODE_ARGS.ask), '--model', options.model,
      ...(options.effort ? ['--effort', options.effort] : []),
      ...(options.instructions ? ['--append-system-prompt', options.instructions] : []),
      ...(options.addDirs ?? []).flatMap(dir => ['--add-dir', dir]),
      ...(options.resume ? ['--resume', options.resume] : ['--session-id', this.id])];
    this.child = spawn(...command(options.executable, args), { cwd: options.cwd, env: options.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdin.on('error', () => {});                         // a closed pipe shows as the exit below
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', data => { this.stderr = (this.stderr + data).slice(-2000); });
    lines(this.child.stdout, line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      try { this.onEvent(event); } catch (error) {
        this.emit('notice', { level: 'warning', code: 'driver', text: `Событие Claude Code не разобрано: ${error.message}` });
      }
    });
    // Failed spawn emits error + close, but no exit. Waiting for exit would hang shutdown forever.
    this.exited = new Promise(resolve => this.child.once('close', code => resolve(code)));
    this.child.on('error', () => {});
    this.ready = initialize(this.child, value => this.write(value), START_TIMEOUT_MS).then(body => {
      const listed = (body.models ?? []).find(model => model.value === options.model);
      this.model = listed?.resolvedModel ?? options.model;
      this.reportPermissions(body.current_permission_mode, true);
      this.started = true;
      return { sessionId: this.id, model: this.model };
    }, error => {
      this.child.kill();
      const detail = this.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 500);
      throw new DriverError(options.resume ? 'resume-failed' : 'start-failed', detail || error.message);
    });
    this.ready.catch(() => {});
    this.exited.then(code => {
      for (const pending of this.controls.values()) { clearTimeout(pending.timer); pending.reject(new DriverError('not-running', 'Claude Code завершился')); }
      this.controls.clear();
      if (this.started) this.emit('exit', { code, expected: this.closing });
    });
  }

  write(value) { if (this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(value)}\n`); }

  reportPermissions(mode, initial = false) {
    if (!mode) return;
    this.effective = FROM_MODE[mode] ?? mode;
    const wanted = canonicalPermission('claude', this.options.permissions);
    if (initial && wanted === 'full' && this.effective !== 'full') this.unavailable.full = 'Claude не предоставил полный доступ в этой сессии.';
    this.emit('permissions', { effective: this.effective, pending: null, unavailable: { ...this.unavailable } });
    if (initial && mode !== MODES[this.options.permissions] && !this.modeReported) {
      this.modeReported = true;
      this.emit('notice', { level: 'warning', code: 'permission-mode',
        text: `Запрошен режим разрешений ${MODES[this.options.permissions]}, Claude Code работает в режиме ${mode}.` });
    }
  }

  async setPermissions(value) {
    const mode = canonicalPermission('claude', value);
    if (!MODES[mode]) throw new DriverError('invalid', 'Неизвестный режим Claude');
    await this.ready;
    const requestId = `permissions-${randomUUID()}`;
    try {
      const body = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this.controls.delete(requestId); reject(new DriverError('timeout', 'Claude не подтвердил смену разрешений')); }, 15000);
        this.controls.set(requestId, { resolve, reject, timer });
        this.write({ type: 'control_request', request_id: requestId, request: { subtype: 'set_permission_mode', mode: MODES[mode] } });
      });
      if (body.mode !== MODES[mode]) throw new DriverError('unsupported', 'Claude не подтвердил выбранный режим');
      this.options.permissions = mode;
      delete this.unavailable[mode];
      this.reportPermissions(body.mode);
    } catch (error) {
      if (/disabled by settings|unavailable for this model/i.test(error.message)) {
        this.unavailable[mode] = error.message;
        this.emit('permissions', { effective: this.effective, pending: null, unavailable: { ...this.unavailable } });
      }
      throw error;
    }
  }

  send(text, attachments = []) {
    const content = claudeInput(text, attachments);
    this.unreplayed += 1;
    this.write({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: this.id });
    if (!this.busy) this.begin();
  }

  begin() {
    this.busy = true;
    this.turnId = `t${++this.turn}`;
    this.emit('turn-started', { turnId: this.turnId });
  }

  async interrupt() {
    if (!this.busy) return;
    this.interrupting = true;
    this.write({ type: 'control_request', request_id: `interrupt-${randomUUID()}`, request: { subtype: 'interrupt' } });
  }

  approve(approvalId, decision) {
    const input = this.requests.get(approvalId);
    if (input === undefined) return;
    this.requests.delete(approvalId);
    const response = decision === 'allow' ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: 'Действие отклонено владельцем в окне редактора.' };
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
    if (this.identityFailure) return;
    switch (event.type) {
      case 'control_response':
        if (this.controls.has(event.response?.request_id)) {
          const pending = this.controls.get(event.response.request_id);
          this.controls.delete(event.response.request_id); clearTimeout(pending.timer);
          if (event.response.subtype === 'success') pending.resolve(event.response.response ?? {});
          else pending.reject(new DriverError('unsupported', event.response.error ?? 'Claude отклонил смену режима'));
          return;
        }
        if (event.response?.request_id === 'initialize') {
          if (event.response.subtype === 'success') this.child.emit('initialized', event.response.response ?? {});
        }
        return;
      case 'control_request': return this.onRequest(event);
      case 'system': return this.onSystem(event);
      case 'stream_event': return this.onStream(event);
      case 'assistant': return this.onAssistant(event);
      case 'user': return this.onUser(event);
      case 'result': return this.onResult(event);
      default: return;                                             // rate limits, suggestions and the like
    }
  }

  onRequest(event) {
    const request = event.request ?? {};
    if (request.subtype !== 'can_use_tool') {
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: event.request_id, error: `unsupported request: ${request.subtype}` } });
      return;
    }
    this.requests.set(event.request_id, request.input ?? {});
    this.emit('approval', { approvalId: event.request_id, status: 'requested',
      title: toolTitle(request.display_name ?? request.tool_name, request.input), detail: request.description || excerpt(request.input, 600) });
  }

  onSystem(event) {
    if (event.permissionMode) this.reportPermissions(event.permissionMode, !this.effective);
    if (event.subtype !== 'init') return;
    if (event.session_id && event.session_id !== this.id) {
      const message = 'Claude returned a different session ID. No new session will be substituted.';
      this.identityFailure = true;
      if (!this.started) this.child.emit('refused', message);
      else this.emit('resume-failed', { message });
      this.child.kill();
      return;
    }
    if (event.session_id === this.id) this.identityConfirmed = true;
    if (event.model && event.model !== this.model) {
      this.model = event.model;
      this.emit('notice', { level: 'info', code: 'model', text: `Сессию обслуживает модель ${event.model}.` });
    }
  }

  onStream(event) {
    if (event.parent_tool_use_id) return;                           // inner events of a subagent
    const inner = event.event ?? {};
    if (inner.type === 'message_start') { this.streaming = inner.message?.id ?? null; return; }
    if (inner.type !== 'content_block_delta' || !this.streaming) return;
    const itemId = `${this.streaming}:${inner.index}`;
    if (inner.delta?.type === 'text_delta' && inner.delta.text) this.emit('text', { itemId, channel: 'answer', delta: inner.delta.text });
    else if (inner.delta?.type === 'thinking_delta' && inner.delta.thinking) this.emit('text', { itemId, channel: 'reasoning', delta: inner.delta.thinking });
  }

  onAssistant(event) {
    if (event.parent_tool_use_id) return;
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
    if (event.isReplay) { this.unreplayed = Math.max(0, this.unreplayed - 1); return; }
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
    // Before the session is ready there is no turn: an error result here is the refusal to start, as
    // when the session to resume does not exist (seen live: the error precedes the end of the process).
    if (!this.started && event.is_error) { this.child.emit('refused', String(event.result || (event.errors ?? []).join('; ') || event.subtype)); return; }
    if (!this.busy) return;
    const interrupted = this.interrupting;
    this.interrupting = false;
    const outcome = interrupted ? { outcome: 'interrupted' }
      : event.subtype === 'success' && !event.is_error ? { outcome: 'ok' }
        : { outcome: 'failed', error: String(event.result || (event.errors ?? []).join('; ') || event.subtype || 'error').slice(0, 1000) };
    const turnId = this.turnId;
    const carried = this.unreplayed > 0;                            // input the process has not taken yet: it starts the next turn
    this.busy = false; this.turnId = null; this.requests.clear();
    this.emit('turn-completed', { turnId, ...outcome });
    if (carried && !this.busy && !this.closing) this.begin();
  }
}

export function claudeDriver() {
  return {
    id: 'claude', label: 'Claude Code',

    async discover({ executable = null, explicit = false, env = process.env } = {}) {
      let file = fileExists(executable) ? executable : null;
      if (!file && explicit) return { ok: false, error: `the configured executable is missing: ${executable}`, executable };
      file ??= locate(env);
      if (!file) return { ok: false, error: 'Claude Code is not installed or is not on PATH' };
      const childEnv = providerEnv(env);
      const version = await run(...command(file, ['--version']), { env: childEnv });
      if (version.code !== 0) return { ok: false, executable: file, error: `claude --version failed: ${version.error ?? version.stderr.trim()}` };
      // The model list comes from the stream channel itself; no model is called for it.
      const child = spawn(...command(file, [...STREAM, '--no-session-persistence']), { cwd: os.tmpdir(), env: childEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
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
        return { ok: false, executable: file, version: version.stdout.trim(), error: `the stream channel did not start: ${error.message}` };
      }
      child.stdin.end();
      setTimeout(() => child.kill(), 3000).unref();
      const models = (body.models ?? []).map(model => ({
        id: model.value,
        label: model.resolvedModel && model.resolvedModel !== model.value ? `${model.displayName ?? model.value} (${model.resolvedModel})` : model.displayName ?? model.value,
        efforts: model.supportsEffort ? model.supportedEffortLevels ?? [] : [], defaultEffort: null, isDefault: model.value === 'default',
      }));
      return { ok: true, error: null, executable: file, version: version.stdout.trim().split(/\s+/)[0], permissions: PERMISSIONS, permissionOptions: permissionOptions('claude'), models };
    },

    open(options, emit) { return new ClaudeSession(options, emit); },
  };
}
