// Codex driver: one `codex app-server` process per session, JSON-RPC over standard input and output.
// Written from the protocol schema of Codex 0.171.0-alpha.13 and a live record of that version
// (thread/start, a turn with a command and its approval, thread/resume in a new process). The vendor
// marks the app server experimental: the version is reported at discovery, and requests this client
// does not know are refused explicitly instead of being left without an answer.
import { spawn } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PERMISSIONS, DriverError, lines, excerpt, findOnPath, fileExists, run, providerEnv, command } from './contract.mjs';
import { canonicalPermission, permissionOptions } from '../permissions.mjs';
import { codexInput } from './inputs.mjs';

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
        const { resolve, reject, timer } = this.pending.get(message.id);
        this.pending.delete(message.id); clearTimeout(timer);
        if (message.error) reject(Object.assign(new Error(message.error.message ?? 'request failed'), { rpc: message.error }));
        else resolve(message.result);
      }
    });
    child.once('close', code => {
      for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(new Error(`Codex app server ended (code ${code})`)); }
      this.pending.clear();
    });
  }
  write(message) { if (this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`); }
  call(method, params, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      const id = this.next++;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Codex did not answer ${method} in time`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }
  notify(method, params) { this.write({ method, params }); }
  respond(id, result) { this.write({ id, result }); }
  refuse(id, text) { this.write({ id, error: { code: -32601, message: text } }); }
}

function startServer(executable, { cwd, env }) {
  const [file, args] = command(executable, ['app-server', '--listen', 'stdio://']);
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
    this.turnId = null; this.starting = false; this.waiting = []; this.late = []; this.approvals = new Map(); this.closing = false; this.started = false;
    this.stderr = '';
    this.configuredPermission = null; this.turnPermission = null; this.permissionChange = null; this.permissionWaiter = null;
    this.child = startServer(options.executable, options);
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', data => { this.stderr = (this.stderr + data).slice(-2000); });
    this.rpc = new Rpc(this.child, { onNotification: message => this.guard(() => this.onNotification(message)), onRequest: message => this.guard(() => this.onRequest(message)) });
    this.exited = new Promise(resolve => this.child.once('close', code => resolve(code)));
    this.ready = this.start();
    this.ready.catch(() => {});
    this.exited.then(code => { if (this.started) this.emit('exit', { code, expected: this.closing }); });
  }

  guard(fn) {
    try { fn(); } catch (error) { this.emit('notice', { level: 'warning', code: 'driver', text: `Событие Codex не разобрано: ${error.message}` }); }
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
      throw new DriverError(options.resume ? 'resume-failed' : 'start-failed', this.stderr.trim().slice(-500) || error.message);
    }
    try {
      result = options.resume
        ? await this.rpc.call('thread/resume', { threadId: options.resume, excludeTurns: true, ...settings }, START_TIMEOUT_MS)
        : await this.rpc.call('thread/start', { ...settings, ephemeral: false }, START_TIMEOUT_MS);
    } catch (error) {
      this.child.kill();
      throw new DriverError(options.resume ? 'resume-failed' : 'start-failed', error.message);
    }
    if (!result.thread?.id || (options.resume && result.thread.id !== options.resume)) {
      this.child.kill();
      throw new DriverError(options.resume ? 'resume-failed' : 'start-failed', 'Codex returned a different or missing session ID. No new session will be substituted.');
    }
    this.threadId = result.thread.id;
    this.configuredPermission = permissionMode(result);
    this.reportPermissions();
    this.started = true;
    return { sessionId: this.threadId, model: result.model ?? options.model };
  }

  send(text, attachments = []) {
    if (this.permissionChange && !this.turnId && !this.starting) {
      const change = this.permissionChange;
      change.catch(() => {}).then(() => { if (!this.closing) this.send(text, attachments); });
      return;
    }
    if (this.turnId) return this.steer(text, attachments);
    if (this.starting) { this.waiting.push({ text, attachments }); return; }       // the turn exists but its id is not known yet
    this.starting = true;
    this.turnPermission = this.configuredPermission;
    this.startPromise = this.rpc.call('turn/start', { threadId: this.threadId, input: codexInput(text, attachments), ...(this.options.effort ? { effort: this.options.effort } : {}) })
      .then(result => this.begin(result?.turn?.id), error => {
        this.starting = false;
        const turnId = `failed-${Date.now()}`;
        this.emit('turn-started', { turnId });
        this.emit('turn-completed', { turnId, outcome: 'failed', error: error.message });
        for (const held of this.waiting.splice(0)) this.send(held.text, held.attachments);
      });
  }

  reportPermissions() {
    const effective = this.turnId || this.starting ? this.turnPermission : this.configuredPermission;
    this.emit('permissions', { effective, pending: effective !== this.configuredPermission ? this.configuredPermission : null, unavailable: {} });
  }

  setPermissions(value) {
    const mode = canonicalPermission('codex', value);
    if (!POLICY[mode]) return Promise.reject(new DriverError('invalid', 'Неизвестный режим Codex'));
    if (this.permissionChange) return Promise.reject(new DriverError('conflict', 'Смена разрешений уже выполняется'));
    const change = (async () => {
      await this.ready;
      if (this.starting) await this.startPromise;
      const policy = POLICY[mode];
      const sandboxPolicy = mode === 'full' ? { type: 'dangerFullAccess' }
        : { type: 'workspaceWrite', writableRoots: [this.options.cwd, ...(this.options.addDirs ?? [])], networkAccess: false };
      let timer;
      const confirmed = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new DriverError('timeout', 'Codex не сообщил фактический режим разрешений')), 15000);
        this.permissionWaiter = resolve;
      });
      try {
        const [, actual] = await Promise.all([
          this.rpc.call('thread/settings/update', { threadId: this.threadId,
            approvalPolicy: policy.approvalPolicy, approvalsReviewer: policy.approvalsReviewer, sandboxPolicy }, 15000), confirmed,
        ]);
        if (actual !== mode) throw new DriverError('unsupported', 'Codex применил другой режим разрешений');
        this.options.permissions = mode;
      } finally { clearTimeout(timer); this.permissionWaiter = null; }
    })();
    this.permissionChange = change;
    // Register cleanup before callers resume or deferred inputs are delivered.
    change.then(() => { this.permissionChange = null; }, () => { this.permissionChange = null; });
    return change;
  }

  /** The turn is known by its id from the answer to turn/start or from the notification, whichever comes first. */
  begin(turnId) {
    if (!turnId || this.turnId === turnId || this.finished === turnId) return;
    this.starting = false;
    this.turnId = turnId;
    this.turnPermission ??= this.configuredPermission;
    this.emit('turn-started', { turnId });
    for (const held of this.waiting.splice(0)) this.steer(held.text, held.attachments);
  }

  steer(text, attachments = []) {
    const expectedTurnId = this.turnId;
    this.rpc.call('turn/steer', { threadId: this.threadId, expectedTurnId, input: codexInput(text, attachments) }).catch(() => {
      // The text did not enter the turn. It is not lost: it goes into the turn that runs now, or starts
      // the next one. While the refusing turn itself still runs, the text waits for its end.
      if (this.closing) return;
      if (this.turnId !== expectedTurnId) return this.send(text, attachments);
      this.late.push({ text, attachments });
      this.emit('notice', { level: 'info', code: 'input-deferred', text: 'Codex не принял ввод в текущий ход; он будет отправлен сразу после этого хода.' });
    });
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
    this.closing = true;
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill(), 3000);
    await this.exited;
    clearTimeout(timer);
  }

  onRequest({ id, method, params = {} }) {
    if (params.threadId && this.threadId && params.threadId !== this.threadId) return this.rpc.refuse(id, 'unknown thread');
    const approvalId = `r${id}`;
    const ask = (kind, title, detail, extra = {}) => {
      this.approvals.set(approvalId, { id, kind, ...extra });
      this.emit('approval', { approvalId, status: 'requested', title, detail: detail ?? '' });
    };
    switch (method) {
      case 'item/commandExecution/requestApproval':
        return ask('command', `Shell: ${shown(params).replace(/\s+/g, ' ').slice(0, 200)}`, params.reason ?? (params.cwd ? `Папка: ${params.cwd}` : ''));
      case 'item/fileChange/requestApproval':
        return ask('file', 'Изменение файлов', params.reason ?? (params.grantRoot ? `Папка: ${params.grantRoot}` : ''));
      case 'item/permissions/requestApproval':
        return ask('permissions', 'Дополнительные разрешения', params.reason ?? excerpt(params.permissions, 600), { permissions: params.permissions ?? {} });
      case 'execCommandApproval':
        return ask('legacy', `Shell: ${[].concat(params.command ?? []).join(' ').slice(0, 200)}`, params.reason ?? '');
      case 'applyPatchApproval':
        return ask('legacy', 'Изменение файлов', params.reason ?? '');
      default:
        this.rpc.refuse(id, `not supported by this client: ${method}`);
        this.emit('notice', { level: 'warning', code: 'unsupported-request', text: `Codex запросил действие, которое редактор не умеет: ${method}. Запрос отклонён.` });
    }
  }

  onNotification({ method, params = {} }) {
    if (params.threadId && this.threadId && params.threadId !== this.threadId) return;
    switch (method) {
      case 'turn/started': return this.begin(params.turn?.id);
      case 'thread/settings/updated':
        this.configuredPermission = permissionMode(params.threadSettings ?? {});
        this.reportPermissions();
        this.permissionWaiter?.(this.configuredPermission);
        return;
      case 'turn/completed': {
        const turn = params.turn ?? {};
        const turnId = turn.id ?? this.turnId;
        if (this.finished === turnId) return;
        if (this.turnId !== turnId) this.begin(turnId);              // completion arrived before the start was seen
        this.finished = turnId; this.turnId = null; this.starting = false; this.approvals.clear();
        this.turnPermission = null;
        this.reportPermissions();
        const outcome = turn.status === 'completed' ? { outcome: 'ok' } : turn.status === 'interrupted' ? { outcome: 'interrupted' }
          : { outcome: 'failed', error: String(turn.error?.message ?? turn.status ?? 'error').slice(0, 1000) };
        this.emit('turn-completed', { turnId, ...outcome });
        for (const held of this.late.splice(0)) this.send(held.text, held.attachments);
        return;
      }
      case 'item/agentMessage/delta':
        if (params.delta) this.emit('text', { itemId: params.itemId, channel: 'answer', delta: params.delta });
        return;
      case 'item/reasoning/summaryTextDelta':
        if (params.delta) this.emit('text', { itemId: params.itemId, channel: 'reasoning', delta: params.delta });
        return;
      case 'item/started': {
        const tool = toolOf(params.item ?? {});
        if (tool) this.emit('tool', { itemId: params.item.id, name: tool.name, title: tool.title, status: 'started' });
        return;
      }
      case 'item/completed': {
        const item = params.item ?? {};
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
        this.emit('notice', { level: params.willRetry ? 'warning' : 'error', code: 'provider-error', text: String(params.error?.message ?? 'Codex сообщил об ошибке').slice(0, 1000) });
        return;
      case 'model/rerouted':
        this.emit('notice', { level: 'info', code: 'model', text: `Запрос обслуживает модель ${params.toModel ?? params.model ?? 'другая'}.` });
        return;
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
        if (!fileExists(executable)) return { ok: false, error: `the configured executable is missing: ${executable}`, executable };
        file = executable;
      } else file = locate(env, executable);
      if (!file) return { ok: false, error: 'Codex is not installed: no desktop application binary and no codex on PATH' };
      const childEnv = providerEnv(env);
      const [versionFile, versionArgs] = command(file, ['--version']);
      const version = await run(versionFile, versionArgs, { env: childEnv });
      if (version.code !== 0) return { ok: false, executable: file, error: `codex --version failed: ${version.error ?? version.stderr.trim()}` };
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
        return { ok: false, ...found, error: `the app server did not list models: ${error.message}` };
      } finally { child.stdin.end(); setTimeout(() => child.kill(), 2000).unref(); }
    },

    open(options, emit) { return new CodexSession(options, emit); },
  };
}
