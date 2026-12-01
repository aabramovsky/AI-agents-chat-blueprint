// Contract between the session manager and a provider driver, and helpers shared by the drivers.
//
// A driver describes one provider:
//
//   id, label
//   discover({ executable, env })  -> Promise<{ ok, error, executable, version, models, permissions }>
//       models: [{ id, label, efforts[], defaultEffort, isDefault }]
//   open(options, emit)            -> session
//       options: { executable, cwd, addDirs[], model, effort, permissions, instructions,
//                  resume (provider session id or null), env, dataDir }
//
// A session:
//
//   ready                 Promise<{ sessionId, model }>; rejects with DriverError('resume-failed' | 'start-failed')
//   send(text)            starts a turn when the agent is idle; while a turn runs the text enters that turn
//   interrupt()           asks the provider to stop the current turn
//   approve(id, decision) answers an approval request: 'allow' or 'deny'
//   setPermissions(mode)  Promise; changes settings, reports confirmed state through `permissions`
//   close()               Promise; ends the process, the provider session stays resumable
//
// The driver reports through emit(type, data). The vocabulary follows the Agent Client Protocol
// (session, prompt, update, permission request, cancel, load), so an ACP driver can be added later:
//
//   turn-started   { turnId }
//   turn-completed { turnId, outcome: ok | interrupted | failed, error? }
//   text           { itemId, channel: answer | reasoning, delta }  or  { itemId, channel, text, done: true }
//   tool           { itemId, name, title, status: started | completed | failed, output? }
//   approval       { approvalId, status: requested, title, detail }
//   notice         { level: info | warning | error, code, text }
//   permissions    { effective, pending: mode for the next turn or null, unavailable: { mode: reason } }
//   exit           { code, expected }      the provider process ended
//
// One input is not one turn: text sent while a turn runs is taken into that turn and gets no result of
// its own. Turns are therefore counted by the provider's events, never by the inputs sent.
import { existsSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';

export const PERMISSIONS = ['full', 'edits', 'ask'];
export const OUTPUT_EXCERPT = 2000;

export class DriverError extends Error {
  constructor(code, message) { super(message); this.code = code; }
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
    const timer = setTimeout(() => { child.kill(); finish({ code: null, error: 'timed out' }); }, timeout);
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
  return env;
}
