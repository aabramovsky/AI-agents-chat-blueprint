// Local speech recognition. Telegram owns authorization and routing; this module only returns text.
// One short-lived process per recording avoids a second resident service and releases GPU memory.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { errorField, programError, writeJsonFile } from '../layout.mjs';
import { nativeEnvironment } from '../native-env.mjs';

export const VOICE_LIMITS = Object.freeze({ bytes: 20 * 1024 * 1024, seconds: 600, timeoutMs: 300000, pending: 4 });
const DEFAULTS = { v: 1, enabled: true, engine: 'whisper.cpp', language: 'ru', device: 'auto', threads: 8,
  glossary: 'Codex, Claude Code, Astra, Fable, Opus, Sonnet, Haiku, Agents Chat, Telegram, effort, xhigh, extra high, git status, git pull, git push.' };
/** A failure of recognition for a person: its code, the canonical Russian message and its catalog descriptor. */
const error = (code, key, params) => Object.assign(programError(key, params), { code });
const cancelled = () => error('cancelled', 'errors.speech.cancelled');
const checkAbort = signal => { if (signal?.aborted) throw cancelled(); };

// Language codes from whisper_lang_str in the bundled whisper.cpp runtime.
const languages = ('auto en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur ' +
  'hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk br eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ' +
  'ka be tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su yue').split(' ');
const modelFields = {
  language: value => languages.includes(value),
  device: value => ['auto', 'cpu', 'gpu'].includes(value),
  threads: value => Number.isInteger(value) && value >= 1 && value <= 64,
  glossary: value => typeof value === 'string' && value.length <= 2000,
};

/** Start an executable directly. Raw output is never exposed as an error (it may include local data). */
export function runSpeechProcess(file, args, { signal, timeoutMs = VOICE_LIMITS.timeoutMs, cwd, env, input, requireGpu = false } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    let child, timer, failure = null, outputBytes = 0, tail = '', gpu = false, gpuFailed = false;
    const stop = cause => { failure ??= cause; child.kill(); };
    const abort = () => stop(cancelled());
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    try { child = spawn(file, args, { cwd, env, windowsHide: true, shell: false, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'] }); }
    catch { return reject(error('speech-runtime', 'errors.speech.startFailed')); }
    const drain = (chunk, diagnostics = false) => {
      outputBytes += chunk.length;
      if (outputBytes > 1024 * 1024) return stop(error('speech-output', 'errors.speech.tooMuchOutput'));
      if (!failure && diagnostics && tail !== null) {
        // The CLI initializes VAD separately. Its CPU backend says "no GPU
        // found" even when the main Whisper model is already using CUDA.
        tail += chunk.toString('utf8');
        const vad = tail.search(/whisper_(?:full: VAD|vad_init_from_file_with_params:)/);
        const init = vad < 0 ? tail : tail.slice(0, vad);
        if (/whisper_backend_init_gpu: using (?:CUDA|Vulkan|Metal|SYCL)/.test(init)) gpu = true;
        if (/whisper_backend_init_gpu: (?:failed to initialize |no GPU found)/.test(init)) gpuFailed = true;
        // An explicit GPU request cannot use the CPU transcript. Stop now,
        // but wait for close before removing files and releasing the slot.
        if (requireGpu && (gpuFailed || (vad >= 0 && !gpu)))
          return stop(error('speech-unavailable', 'errors.speech.gpuUnavailable'));
        tail = vad < 0 ? tail.slice(-256) : null;
      }
    };
    child.stdout.on('data', drain); child.stderr.on('data', chunk => drain(chunk, true));
    if (child.stdin) {
      child.stdin.on('error', () => { failure ??= error('speech-runtime', 'errors.speech.failed'); });
      child.stdin.end(input, 'utf8');
    }
    child.once('error', () => { failure ??= error('speech-runtime', 'errors.speech.startFailed'); });
    child.once('close', code => { cleanup(); failure ? reject(failure) : code === 0 ? resolve({ device: gpu && !gpuFailed ? 'gpu' : 'cpu' }) : reject(error('speech-runtime', 'errors.speech.failed')); });
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => stop(error('speech-timeout', 'errors.speech.timeout')), timeoutMs);
    if (signal?.aborted) abort();
  });
}

export function createSpeechRecognizer({ home, run = runSpeechProcess, limits = VOICE_LIMITS } = {}) {
  const file = path.join(home, 'config', 'speech.json'), cache = path.join(home, 'cache', 'speech');
  let queue = Promise.resolve(), pending = 0, last = null;
  function readSettings() {
    let saved = {};
    if (existsSync(file)) { try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { throw error('speech-config', 'errors.speech.configUnreadable'); } }
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw error('speech-config', 'errors.speech.badConfig');
    return saved;
  }
  function config(saved = readSettings()) {
    const value = { ...DEFAULTS, ...saved };
    if (value.engine !== 'whisper.cpp' || !['auto', 'cpu', 'gpu'].includes(value.device) ||
        !/^(auto|[a-z]{2,3})$/.test(value.language) || !Number.isInteger(value.threads) || value.threads < 1 || value.threads > 64 ||
        typeof value.enabled !== 'boolean' || typeof value.glossary !== 'string' || value.glossary.length > 2000)
      throw error('speech-config', 'errors.speech.badConfig');
    for (const key of ['executable', 'model', 'ffmpeg', 'vadModel']) {
      if (typeof value[key] !== 'string' || !value[key].trim()) throw error('speech-unavailable', 'errors.speech.notInstalled');
      value[key] = path.resolve(home, value[key]);
      if (!existsSync(value[key]) || !statSync(value[key]).isFile()) throw error('speech-unavailable', 'errors.speech.filesMissing');
    }
    return value;
  }
  function status() {
    try { const value = config(); return { ready: true, enabled: value.enabled, engine: value.engine, model: 'large-v3-turbo', language: value.language, device: value.device, pending, last }; }
    catch (cause) { return { ready: false, enabled: false, ...errorField('detail', cause), pending }; }
  }
  function modelSettings() {
    const { language, device, threads, glossary } = config();
    return { language, device, threads, glossary, languages };
  }
  function configureModel(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) ||
        Object.entries(patch).some(([key, value]) => !Object.hasOwn(modelFields, key) || !modelFields[key](value)))
      throw error('invalid', 'errors.speech.badConfig');
    // Merge only touched fields with the latest file, including Telegram's switch.
    const saved = readSettings(), current = config(saved);
    if (Object.keys(patch).every(key => patch[key] === current[key])) return false;
    writeJsonFile(file, { ...saved, ...patch });
    return true;
  }
  function configure(patch) {
    const current = config();
    for (const key of Object.keys(patch)) if (!['enabled', 'language', 'device', 'glossary'].includes(key)) throw error('speech-config', 'errors.speech.unknownSetting');
    const next = { ...current, ...patch };
    if (typeof next.enabled !== 'boolean' || !['auto','cpu','gpu'].includes(next.device) || !/^(auto|[a-z]{2,3})$/.test(next.language) || typeof next.glossary !== 'string' || next.glossary.length > 2000)
      throw error('speech-config', 'errors.speech.badConfig');
    writeJsonFile(file, next);
    return status();
  }
  async function recognize(bytes, { signal, glossary = '' } = {}) {
    checkAbort(signal);
    const value = config();
    if (!value.enabled) throw error('speech-disabled', 'errors.speech.disabled');
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > limits.bytes) throw error('speech-size', 'errors.speech.size');
    mkdirSync(cache, { recursive: true });
    const dir = mkdtempSync(path.join(cache, 'voice-'));
    const cudaCache = path.join(home, 'cache', 'speech-cuda');
    // Native decoders need platform/runtime paths, not the app's or provider's credentials.
    const env = nativeEnvironment({ TEMP: dir, TMP: dir, TMPDIR: dir, CUDA_CACHE_PATH: cudaCache });
    const started = Date.now(), deadline = started + limits.timeoutMs;
    const remaining = () => {
      const ms = deadline - Date.now();
      if (ms <= 0) throw error('speech-timeout', 'errors.speech.timeout');
      return ms;
    };
    try {
      mkdirSync(cudaCache, { recursive: true });
      const input = path.join(dir, 'input.ogg'), wav = path.join(dir, 'audio.wav'), out = path.join(dir, 'transcript');
      writeFileSync(input, bytes);
      await run(value.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-protocol_whitelist', 'file,pipe',
        '-f', 'ogg', '-i', input, '-t', String(limits.seconds + 1), '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-fflags', '+bitexact', '-flags:a', '+bitexact', '-map_metadata', '-1', wav], { signal, env, timeoutMs: Math.min(30000, remaining()) });
      checkAbort(signal);
      const pcm = readFileSync(wav);
      // FFmpeg's PCM WAV has a bounded header. Reject a long recording, never silently truncate it.
      let data = null;
      if (pcm.toString('ascii', 0, 4) === 'RIFF' && pcm.toString('ascii', 8, 12) === 'WAVE') {
        for (let pos = 12; pos + 8 <= pcm.length;) {
          const size = pcm.readUInt32LE(pos + 4);
          if (pcm.toString('ascii', pos, pos + 4) === 'data') { data = pcm.subarray(pos + 8, Math.min(pcm.length, pos + 8 + size)); break; }
          pos += 8 + size + (size % 2);
        }
      }
      if (!data?.length) throw error('speech-audio', 'errors.speech.audioUnreadable');
      const seconds = data.length / 32000;
      if (seconds > limits.seconds) throw error('speech-duration', 'errors.speech.tooLong');
      let peak = 0;
      for (let i = 0; i + 1 < data.length; i += 2) peak = Math.max(peak, Math.abs(data.readInt16LE(i)));
      if (peak < 32) throw error('speech-empty', 'errors.speech.noSpeech');
      // whisper-cli's Windows argv and file streams use the system code page. Its UTF-8
      // response file preserves the prompt; relative ASCII paths below a Unicode cwd
      // preserve file access. Junctions point only to the two installed model directories.
      const modelPath = (key, alias) => {
        if (process.platform !== 'win32') return value[key];
        const name = path.basename(value[key]);
        if (!/^[\x20-\x7e]+$/.test(name)) throw error('speech-config', 'errors.speech.modelNames');
        symlinkSync(path.dirname(value[key]), path.join(dir, alias), 'junction');
        return `${alias}/${name}`;
      };
      const args = ['-m', modelPath('model', 'model'), '-f', 'audio.wav', '-l', value.language, '-t', String(value.threads), '-oj', '-of', 'transcript',
        '--vad', '-vm', modelPath('vadModel', 'vad'), '-sns', '--carry-initial-prompt', '--prompt', `${value.glossary} ${String(glossary).slice(0, 500)}`.replace(/\s+/g, ' ').trim()];
      if (value.device === 'cpu') args.push('-ng');
      const invoke = async argv => {
        if (argv.some(arg => /[\r\n\0]/.test(arg))) throw error('speech-config', 'errors.speech.badModelPath');
        writeFileSync(path.join(dir, 'arguments.txt'), argv.join('\n') + '\n', 'utf8');
        return run(value.executable, ['@arguments.txt'], { signal, timeoutMs: remaining(), cwd: dir,
          env, requireGpu: value.device === 'gpu' });
      };
      let execution, fallback = false;
      try { execution = await invoke(args); }
      catch (cause) {
        if (value.device !== 'auto' || cause.code !== 'speech-runtime') throw cause;
        checkAbort(signal);
        fallback = true;
        execution = await invoke([...args, '-ng']);
      }
      checkAbort(signal);
      if (value.device === 'gpu' && execution?.device !== 'gpu')
        throw error('speech-unavailable', 'errors.speech.gpuUnavailable');
      let result;
      try { result = JSON.parse(readFileSync(`${out}.json`, 'utf8')); } catch { throw error('speech-result', 'errors.speech.noText'); }
      const text = (result.transcription ?? []).map(segment => typeof segment.text === 'string' ? segment.text : '').join(' ').replace(/\s+/g, ' ').trim();
      if (!text || !/[\p{L}\p{N}]/u.test(text.replace(/\[[^\]]*\]|\([^)]*\)/g, '')))
        throw error('speech-empty', 'errors.speech.notRecognized');
      if (text.length > 20000) throw error('speech-result', 'errors.speech.transcriptTooLong');
      last = { at: new Date().toISOString(), device: execution?.device ?? 'unknown', fallback, elapsedMs: Date.now() - started, seconds };
      return { text, seconds, engine: value.engine, language: result.result?.language || value.language, ...last };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  return { status, configure, modelSettings, configureModel, runtimeConfig: config,
    transcribe(bytes, options = {}) {
      if (pending >= limits.pending) return Promise.reject(error('speech-busy', 'errors.speech.busy'));
      pending += 1;
      const task = queue.then(() => recognize(bytes, options)).catch(cause => {
        if (cause?.code === 'cancelled' || /^speech-/.test(cause?.code ?? '')) throw cause;
        throw error('speech-runtime', 'errors.speech.processingFailed');
      });
      queue = task.catch(() => {});
      return task.finally(() => { pending -= 1; });
    },
  };
}
