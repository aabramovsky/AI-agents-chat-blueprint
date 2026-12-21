// Contract between the session manager and a provider driver, and helpers shared by the drivers.
//
// A driver describes one provider:
//
//   id, label
//   discover({ executable, env })  -> Promise<{ ok, error, executable, version, models, permissions }>
//   readLimits?({ executable, env }) -> native account snapshot or null, never generates a turn
//       models: [{ id, label, efforts[], defaultEffort, isDefault }]
//   open(options, emit)            -> session
//       options: { executable, cwd, addDirs[], model, effort, permissions, instructions,
//                  resume (provider session id or null), env, dataDir, profileId?,
//                  providerVersion?, sessionTitle? (new sessions only) }
//
// A session:
//
//   ready                 Promise<{ sessionId, model }>; rejects with DriverError('resume-failed' | 'start-failed')
//   sendTracked(text, attachments, { inputId })  required for Codex, Claude and OpenCode chat batches;
//       one attempt, resolves accepted { threadId, turnId }, rejected { error, retryable? },
//       or unknown/cancelled. Claude confirms via a matching top-level replay UUID and session ID. The caller owns retries. An unknown Codex RPC remains pending.
//   lookupInput(inputId) OpenCode only. Check the same msg_ ID in inbox and history.
//       Resolve accepted { threadId: native session ID, turnId: inputId } or unknown.
//   stopInput?()          cancel input receipts and fence continuations before waiting for Stop
//   send and sendTracked take optional trace in the third argument. trace.attempt(delivery)
//   observes one real request. report(status, turnKey) supplies evidence only and cannot
//   change delivery or schedule retries. input-delivered is a verified native inbox delivery.
//   send(text)            starts a turn when the agent is idle; while a turn runs the text enters that turn
//   interrupt()           asks the provider to stop the current turn
//   approve(id, decision) answers an approval request: 'allow' or 'deny'
//   setPermissions(mode)  Promise; changes settings, reports confirmed state through `permissions`
//   inputBlock?(), canSendInline?()     provider input gate and immediate inline dispatch readiness
//   isIdle(), waitForIdle(signal)       confirmed quiescence after provider continuations
//   setModelSettings(pair, { beforeControl }) -> Promise<{ model, effort }>  same process
//   close()               Promise; confirms execution stopped, session stays resumable.
//                         Reject without exit if unconfirmed; fence input and allow retry.
//
// The driver reports through emit(type, data). The vocabulary follows the Agent Client Protocol
// (session, prompt, update, permission request, cancel, load), so an ACP driver can be added later:
//
//   turn-started   { turnId }
//   thinking       { turnId } transient signal of a provider starting work, never local send/queue
//   limits         raw local event filtered by Manager before storage or display
//   limits-reset   authentication changed; discard old live samples
//   context-window { turnId, contextWindow: { used, limit } | null }  latest call, transient until completion
//   measurement v1 is optional, scoped to one execution. Calls explain the total, never add to it.
//   An OpenCode exit may supply fragment {turnId,measurement} only for an unfinished execution.
//   turn-completed { turnId, measurement?, outcome: ok | interrupted | failed, error?, usage?: { input, cached, output, reasoning }, contextWindow? }
//   text           { itemId, channel: answer | reasoning, delta }  or  { itemId, channel, text, done: true }
//   tool           { itemId, name, title, status: started | completed | failed, output? }
//   approval       { approvalId, status: requested, title, detail }
//   notice         { level: info | warning | error, code, text }
//   permissions    { effective, pending: mode for the next turn or null, unavailable: { mode: reason } }
//   stop-unconfirmed {}                    automatic close failed, session retained for Stop
//   exit           { code, expected }      process ended or session stopped on shared server
//
// One input is not one turn: text sent while a turn runs is taken into that turn and gets no result of
// its own. Turns are therefore counted by the provider's events, never by the inputs sent.
import { existsSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { describedText, programText } from '../layout.mjs';

export const PERMISSIONS = ['full', 'edits', 'ask'];
export const OUTPUT_EXCERPT = 2000;

export function sessionTitle(project, chat, participant) {
  const parts = [project, chat, participant].map(name =>
    name.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]+/g, ' ').trim());
  return '[AC]' + parts.join('-');
}

export class DriverError extends Error {
  constructor(code, message, { i18n = null } = {}) { super(message); this.code = code; if (i18n) this.i18n = i18n; }
}
/** Cancelable waiting for an idle boundary, checked after synchronous callbacks and continuations. */
export class IdleBoundary {
  constructor(isIdle) { this.isIdle = isIdle; this.waiters = new Set(); }
  wait(signal) {
    signal.throwIfAborted();
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = error => {
        this.waiters.delete(finish);
        signal.removeEventListener('abort', abort);
        if (error) reject(error); else resolve();
      };
      const abort = () => finish(signal.reason);
      this.waiters.add(finish);
      signal.addEventListener('abort', abort, { once: true });
    });
  }
  changed() {
    if (!this.waiters.size) return;
    queueMicrotask(() => { if (this.isIdle()) for (const finish of this.waiters) finish(); });
  }
}

/** A DriverError of this program: the canonical Russian message and its catalog descriptor. A provider's own words stay params. */
export function driverError(code, key, params = {}) {
  const { text, i18n } = programText(key, params);
  return new DriverError(code, text, { i18n });
}
/** An Error of a driver whose older English message stays canonical for diagnostics; a person reads its descriptor. */
export function describedFailure(message, key, params = {}) {
  return Object.assign(new Error(message), { i18n: describedText(message, key, params).i18n });
}
/** A failed discovery `{ error, errorI18n }`: the older English text stays canonical; the window renders the descriptor. */
export function discoveryError(message, key, params = {}, labels = undefined) {
  return { error: message, errorI18n: programText(key, params, labels).i18n };
}

/** Feed complete lines of a stream to `onLine`; a partial last line waits for its end. */
export function lines(stream, onLine) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    buffer += chunk;
    for (let i; (i = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, i).replace(/\r$/, '');
      buffer = buffer.slice(i + 1);
      if (line) onLine(line);
    }
  });
  stream.on('end', () => { if (buffer.trim()) onLine(buffer.trim()); buffer = ''; });
}

export function excerpt(value, max = OUTPUT_EXCERPT) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text;
}

/** One line that tells a person what a tool call is about. */
export function toolTitle(name, input) {
  if (!input || typeof input !== 'object') return String(name);
  const main = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt;
  const text = Array.isArray(main) ? main.join(' ') : main;
  return text ? `${name}: ${String(text).replace(/\s+/g, ' ').slice(0, 200)}` : String(name);
}

const isFile = file => { try { return statSync(file).isFile(); } catch { return false; } };

/** First existing file among `names` in the directories of PATH. */
export function findOnPath(names, env = process.env) {
  const dirs = String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) for (const name of names) {
    const file = path.join(dir, name);
    if (isFile(file)) return file;
  }
  return null;
}

export const fileExists = file => Boolean(file) && existsSync(file) && isFile(file);

/** Run a short command and collect its output. Never rejects: `{ code, stdout, stderr, error }`. */
export function run(executable, args, { timeout = 15000, env = process.env, cwd = undefined } = {}) {
  return new Promise(resolve => {
    let child;
    try { child = spawn(executable, args, { env, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (error) {
      return resolve({ code: null, stdout: '', stderr: '', error: error.message });
    }
    let stdout = '', stderr = '', done = false;
    const finish = result => { if (done) return; done = true; clearTimeout(timer); resolve({ stdout, stderr, ...result }); };
    const timer = setTimeout(() => { child.kill(); finish({ code: null, error: 'timed out', errorI18n: describedText('timed out', 'errors.driver.timedOut').i18n }); }, timeout);
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });
    child.on('error', error => finish({ code: null, error: error.message }));
    child.on('close', code => finish({ code, error: null }));
  });
}

/**
 * How to start a provider entry: a script (the entry of an npm installation) is run by this program's
 * own Node, a binary is run directly. Returns [file, args] for spawn.
 */
export const command = (executable, args) => (/\.[cm]?js$/i.test(executable) ? [process.execPath, [executable, ...args]] : [executable, args]);

/** Environment for a provider process: the caller's, without Node options meant for this program. */
export function providerEnv(base = process.env, extra = {}) {
  const env = { ...base, ...extra };
  delete env.NODE_OPTIONS; delete env.NODE_PATH;
  // A nested launcher must never inherit its parent's private task channel.
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'ACHAT_TASK_CHANNEL' &&
    (key !== 'ACHAT_TASK_CHANNEL' || !extra.ACHAT_TASK_CHANNEL)) delete env[key];
  return env;
}
