import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { programError } from '../layout.mjs';
import { prepareDesktop } from '../native/desktop.mjs';
import { nativeEnvironment } from '../native-env.mjs';
import { createSpeechRecognizer } from './recognizer.mjs';

export const MAX_PCM = 15 * 16000 * 2;
const failure = key => Object.assign(programError(key), { code: 'invalid' });

// No listening socket, audio files or transcript logs. A response always belongs
// to the sole outstanding frame on this pipe. A timeout retires the entire pipe.
export async function startWorker(home, config, signal) {
  const program = await prepareDesktop(home);
  signal.throwIfAborted();
  const cache = join(home, 'cache', 'speech-cuda');
  mkdirSync(cache, { recursive: true });
  const child = spawn(program, ['--dictation'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    signal,
    env: nativeEnvironment({ CUDA_CACHE_PATH: cache, TEMP: cache, TMP: cache, TMPDIR: cache }),
  });
  const lines = createInterface({ input: child.stdout });
  let waiting, closed = false;
  const exited = new Promise(resolve => child.once('close', resolve));
  function close() {
    if (!closed) {
      closed = true;
      if (waiting) waiting.reject(failure('ui.dictation.failed'));
      child.stdin.destroy();
      child.kill();
    }
    return exited;
  }
  for (const source of [child, child.stdin, child.stdout]) source.on('error', close);
  child.once('exit', close);
  lines.on('line', line => {
    if (!waiting || line.length > 65536) return void close();
    try { waiting.resolve(JSON.parse(line)); }
    catch { close(); }
  });
  async function request(bytes) {
    if (closed || waiting) throw failure('ui.dictation.failed');
    const size = Buffer.allocUnsafe(4);
    size.writeUInt32LE(bytes.length);
    const timer = setTimeout(close, 120000);
    try {
      return await new Promise((resolve, reject) => {
        waiting = { resolve, reject };
        child.stdin.write(size);
        child.stdin.write(bytes);
      });
    } finally { clearTimeout(timer); waiting = null; }
  }
  const { executable, model, vadModel, device, language, threads, glossary } = config;
  let ready;
  try { ready = await request(Buffer.from(JSON.stringify({ executable, model, vadModel, device, language, threads, glossary }))); }
  catch (error) { await close(); throw error; }
  return {
    close,
    gpu: ready?.gpu === true,
    get closed() { return closed; },
    async recognize(bytes) {
      const { text } = await request(bytes);
      if (typeof text !== 'string') throw failure('ui.dictation.failed');
      return text.trim();
    },
  };
}

// One worker per running Editor, shared by windows. A window sends only one
// request at a time, coalescing partials while inference is busy.
export function createDictation(home, minutes, {
  load = () => createSpeechRecognizer({ home }).runtimeConfig(),
  onIdle = () => {},
  start = startWorker, now = Date.now, schedule = setTimeout, unschedule = clearTimeout,
} = {}) {
  let lifetime = new AbortController();
  let generation = 0;
  const waiting = [];
  let worker, timer, id, lastUse, closed = false, running = false, tail = Promise.resolve();
  function arm() {
    unschedule(timer);
    const limit = minutes();
    if (worker && !running && !waiting.length && limit) {
      timer = schedule(() => {
        const expired = id;
        void interrupt();
        onIdle(expired);
      }, Math.max(0, limit * 60000 - (now() - lastUse)));
      timer.unref?.();
    }
  }
  // Only the active request may occupy the pipe. Keep waiters removable so
  // a closed window releases its PCM and queue slot before the next inference.
  function dispatch() {
    if (running || !waiting.length) return;
    running = true;
    const { job, request, cancel, resolve, reject } = waiting.shift();
    request?.removeEventListener('abort', cancel);
    const { signal } = lifetime;
    tail = tail.then(() => {
      if (signal.aborted) throw failure('ui.dictation.unloaded');
      request?.throwIfAborted();
      return job(signal);
    }).finally(() => {
      lastUse = now();
      running = false;
      if (waiting.length) dispatch();
      else arm();
    }).then(resolve, reject);
  }
  function run(job, request) {
    if (closed) throw failure('ui.dictation.failed');
    request?.throwIfAborted();
    if (waiting.length + Number(running) >= 4) throw failure('ui.dictation.busy');
    unschedule(timer);
    return new Promise((resolve, reject) => {
      function cancel() {
        waiting.splice(waiting.indexOf(entry), 1);
        reject(request.reason);
      }
      const entry = { job, request, cancel, resolve, reject };
      waiting.push(entry);
      request?.addEventListener('abort', cancel, { once: true });
      dispatch();
    });
  }
  async function unload() {
    unschedule(timer);
    const retired = worker;
    generation++;
    worker = id = null;
    await retired?.close();
  }
  // Stop immediately, including during the first (potentially slow) CUDA
  // initialization. New starts cannot overlap teardown or revive queued work.
  function interrupt() {
    lifetime.abort();
    lifetime = new AbortController();
    for (const entry of waiting.splice(0)) {
      entry.request?.removeEventListener('abort', entry.cancel);
      entry.reject(failure('ui.dictation.unloaded'));
    }
    tail = Promise.all([tail, unload()]).then(() => {});
    return tail;
  }
  function check(token) {
    if (!worker || id !== token || worker.closed) throw failure('ui.dictation.unloaded');
  }
  return {
    get generation() { return generation; },
    warm(request) {
      return run(async signal => {
        if (!worker || worker.closed) {
          const config = load();
          // The enabled switch is for automatic Telegram voice messages.
          // Here capture starts exclusively on an explicit microphone gesture.
          try { worker = await start(home, config, signal); }
          catch { throw failure('ui.dictation.failed'); }
          if (signal.aborted) { await unload(); throw failure('ui.dictation.unloaded'); }
          if (config.device === 'gpu' && !worker.gpu) {
            await unload();
            throw failure('errors.speech.gpuUnavailable');
          }
          id = randomUUID();
        }
        return { id, generation };
      }, request);
    },
    recognize(token, pcm, request) {
      if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length > MAX_PCM || pcm.length % 2)
        throw failure('errors.speech.audioUnreadable');
      check(token);
      return run(async () => {
        check(token);
        try { return { text: await worker.recognize(pcm) }; }
        catch { await unload(); throw failure('ui.dictation.failed'); }
      }, request);
    },
    finish(token) {
      if (worker && id === token) { lastUse = now(); arm(); }
    },
    arm,
    unload: interrupt,
    close() { closed = true; return interrupt(); },
  };
}
