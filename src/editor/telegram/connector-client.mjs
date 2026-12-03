// One stdio helper per Manager. A lost response is never replayed automatically.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { nativeEnvironment } from '../native-env.mjs';

const failure = (code, message) => Object.assign(new Error(message), { code });

export function createConnectorClient({ root, launch = spawn, timeoutMs = 120000 } = {}) {
  root = resolve(root);
  let child = null, serial = 0, stopping = null;
  const pending = new Map();
  function component() {
    const info = JSON.parse(readFileSync(join(root, 'app', 'component.json'), 'utf8'));
    if (info.protocol !== 1) throw new Error('unsupported protocol');
    const files = {};
    for (const key of ['python', 'helper', 'connect']) {
      const file = resolve(root, info[key]), local = relative(root, file);
      if (!local || local.startsWith('..') || isAbsolute(local) || !existsSync(file)) throw new Error('invalid component path');
      files[key] = file;
    }
    return files;
  }
  function rejectPending(error) {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); }
    pending.clear();
  }
  function start() {
    if (stopping) throw failure('not-running', 'Коннектор Telegram завершает предыдущий процесс. Повторите после остановки.');
    if (child) return child;
    let files;
    try { files = component(); }
    catch { throw Object.assign(failure('not-installed', 'Сначала установите или восстановите компонент Telegram по INSTALL.md.'), { definite: true }); }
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
        rejectPending(failure(response.code || 'connector', response.holder === 'login' ? 'Сейчас открыт локальный вход Telegram. Завершите его перед обращением.' : 'Эта Telegram-сессия уже используется другим процессом коннектора.'));
        return;
      }
      const request = pending.get(response.id);
      if (!request) return;
      pending.delete(response.id); clearTimeout(request.timer);
      if (response.error) request.reject(Object.assign(failure(response.error.code || 'connector', response.error.message || 'Ошибка коннектора Telegram.'), {
        ...(response.error.retryAfter != null ? { retryAfter: response.error.retryAfter } : {}),
        ...(response.error.unknownOutcome ? { unknownOutcome: true } : {}),
        ...(Array.isArray(response.error.candidates) ? { candidates: response.error.candidates } : {}),
      }));
      else request.resolve(response.result);
    });
    process.stderr.resume(); // Never echo arbitrary Python/library/credential diagnostics.
    process.stdin.on('error', () => {});
    process.on('error', () => rejectPending(failure('not-running', 'Не удалось запустить коннектор Telegram.')));
    process.on('close', () => {
      reader.close();
      if (child === process) child = null;
      rejectPending(failure('connector-lost', 'Коннектор Telegram завершился. Результат начатой записи неизвестен; проверьте его перед повтором. Фоновые задания не возобновляются.'));
    });
    return process;
  }
  async function call(method, args = {}) {
    const frame = JSON.stringify({ id: serial + 1, method, args }) + '\n';
    if (Buffer.byteLength(frame) > 1024 * 1024) throw failure('invalid', 'Запрос Telegram слишком велик. Передайте данные файлом.');
    const process = start(), id = ++serial;
    return new Promise((resolveRequest, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(failure('timeout', 'Telegram не ответил вовремя. Операция могла выполниться; проверьте результат перед повтором. Другие запросы и задания продолжаются.'), { unknownOutcome: true }));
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
    rejectPending(failure('connector-stopped', 'Коннектор остановлен. Уже отправленная операция могла выполниться; автоматического повтора нет.'));
    stopping = new Promise(resolveStop => {
      const timer = setTimeout(() => process.kill(), 5000);
      process.once('close', () => { clearTimeout(timer); resolveStop(); });
      process.stdin.end();
    }).finally(() => { stopping = null; });
    return stopping;
  }
  return { call, stop, connectFile: () => {
    try { return component().connect; }
    catch { throw failure('not-installed', 'Сначала установите или восстановите компонент Telegram по INSTALL.md.'); }
  }, status: () => {
    let installed = false;
    try { component(); installed = true; } catch { /* absent or incomplete optional component */ }
    return { installed, running: Boolean(child), root };
  } };
}
