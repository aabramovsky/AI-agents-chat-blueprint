// One stdio helper per Manager. A lost response is never replayed automatically.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { nativeEnvironment } from '../native-env.mjs';
import { describedText, programText } from '../layout.mjs';

/** A failure of the connector link: `code` as before, canonical Russian message and its catalog descriptor. */
const failure = (code, key) => { const { text, i18n } = programText(key); return Object.assign(new Error(text), { code, i18n }); };
/** A damaged installation of the connector: the older English text stays for diagnostics. */
const damaged = (text, key) => Object.assign(new Error(text), { i18n: describedText(text, key).i18n });

export function createConnectorClient({ root, launch = spawn, timeoutMs = 120000 } = {}) {
  root = resolve(root);
  let child = null, serial = 0, stopping = null;
  const pending = new Map();
  function component() {
    const info = JSON.parse(readFileSync(join(root, 'app', 'component.json'), 'utf8'));
    if (info.protocol !== 1) throw damaged('unsupported protocol', 'errors.connector.protocol');
    const files = {};
    for (const key of ['python', 'helper', 'connect']) {
      const file = resolve(root, info[key]), local = relative(root, file);
      if (!local || local.startsWith('..') || isAbsolute(local) || !existsSync(file)) throw damaged('invalid component path', 'errors.connector.componentPath');
      files[key] = file;
    }
    return files;
  }
  function rejectPending(error) {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); }
    pending.clear();
  }
  function start() {
    if (stopping) throw failure('not-running', 'errors.connector.stopping');
    if (child) return child;
    let files;
    try { files = component(); }
    catch { throw Object.assign(failure('not-installed', 'errors.connector.notInstalled'), { definite: true }); }
    const cache = join(root, 'cache'); mkdirSync(cache, { recursive: true });
    const process = launch(files.python, ['-B', '-u', files.helper, '--root', root], {
      cwd: root, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
      env: nativeEnvironment({ PYTHONHOME: '', PYTHONPATH: '', PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8',
        TEMP: cache, TMP: cache, TMPDIR: cache, XDG_CACHE_HOME: cache }),
    });
    child = process;
    let bufferedBytes = 0;
    process.stdout.on('data', chunk => {
      const newline = chunk.lastIndexOf(10);
      bufferedBytes = newline < 0 ? bufferedBytes + chunk.length : chunk.length - newline - 1;
      if (bufferedBytes > 1024 * 1024) void stop();
    });
    const reader = createInterface({ input: process.stdout });
    reader.on('line', line => {
      if (Buffer.byteLength(line) > 1024 * 1024) { void stop(); return; }
      let response;
      try { response = JSON.parse(line); } catch { void stop(); return; }
      if (response.event === 'fatal') {
        rejectPending(failure(response.code || 'connector', response.holder === 'login' ? 'errors.connector.loginOpen' : 'errors.connector.sessionBusy'));
        return;
      }
      const request = pending.get(response.id);
      if (!request) return;
      pending.delete(response.id); clearTimeout(request.timer);
      // The connector's own message is foreign text and stays as it is; only the missing one is the program's.
      if (response.error) request.reject(Object.assign(response.error.message
        ? Object.assign(new Error(response.error.message), { code: response.error.code || 'connector' })
        : failure(response.error.code || 'connector', 'errors.connector.failed'), {
        ...(response.error.retryAfter != null ? { retryAfter: response.error.retryAfter } : {}),
        ...(response.error.unknownOutcome ? { unknownOutcome: true } : {}),
        ...(Array.isArray(response.error.candidates) ? { candidates: response.error.candidates } : {}),
      }));
      else request.resolve(response.result);
    });
    process.stderr.resume(); // Never echo arbitrary Python/library/credential diagnostics.
    process.stdin.on('error', () => {});
    process.on('error', () => rejectPending(failure('not-running', 'errors.connector.startFailed')));
    process.on('close', () => {
      reader.close();
      if (child === process) child = null;
      rejectPending(failure('connector-lost', 'errors.connector.lost'));
    });
    return process;
  }
  async function call(method, args = {}) {
    const frame = JSON.stringify({ id: serial + 1, method, args }) + '\n';
    if (Buffer.byteLength(frame) > 1024 * 1024) throw failure('invalid', 'errors.connector.tooLarge');
    const process = start(), id = ++serial;
    return new Promise((resolveRequest, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(failure('timeout', 'errors.connector.timeout'), { unknownOutcome: true }));
      }, timeoutMs);
      pending.set(id, { resolve: resolveRequest, reject, timer });
      process.stdin.write(frame, error => {
        if (error) void stop();
      });
    });
  }
  function stop() {
    if (stopping) return stopping;
    const process = child;
    if (!process) return Promise.resolve();
    rejectPending(failure('connector-stopped', 'errors.connector.stopped'));
    stopping = new Promise(resolveStop => {
      const timer = setTimeout(() => process.kill(), 5000);
      process.once('close', () => { clearTimeout(timer); resolveStop(); });
      process.stdin.end();
    }).finally(() => { stopping = null; });
    return stopping;
  }
  return { call, stop, connectFile: () => {
    try { return component().connect; }
    catch { throw failure('not-installed', 'errors.connector.notInstalled'); }
  }, status: () => {
    let installed = false;
    try { component(); installed = true; } catch { /* absent or incomplete optional component */ }
    return { installed, running: Boolean(child), root };
  } };
}
