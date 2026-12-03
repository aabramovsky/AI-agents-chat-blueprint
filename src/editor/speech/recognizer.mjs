// Local speech recognition. Telegram owns authorization and routing; this module only returns text.
// One short-lived process per recording avoids a second resident service and releases GPU memory.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { writeJsonFile } from '../layout.mjs';
import { nativeEnvironment } from '../native-env.mjs';

export const VOICE_LIMITS = Object.freeze({ bytes: 20 * 1024 * 1024, seconds: 600, timeoutMs: 300000, pending: 4 });
const DEFAULTS = { v: 1, enabled: true, engine: 'whisper.cpp', language: 'ru', device: 'auto', threads: 8,
  glossary: 'Codex, Claude Code, Astra, Fable, Opus, Sonnet, Haiku, Agents Chat, Telegram, effort, xhigh, extra high, git status, git pull, git push.' };
const error = (code, message) => Object.assign(new Error(message), { code });
const cancelled = () => error('cancelled', 'Распознавание отменено.');
const checkAbort = signal => { if (signal?.aborted) throw cancelled(); };

/** Start an executable directly. Raw output is never exposed as an error (it may include local data). */
export function runSpeechProcess(file, args, { signal, timeoutMs = VOICE_LIMITS.timeoutMs, cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    let child, timer, failure = null, outputBytes = 0, tail = '', gpu = false;
    const abort = () => { failure = cancelled(); child?.kill(); };
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    try { child = spawn(file, args, { cwd, env, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { return reject(error('speech-runtime', 'Не удалось запустить локальное распознавание. Проверьте установку голосового ввода.')); }
    const drain = chunk => {
      outputBytes += chunk.length;
      tail += chunk.toString('utf8');
      if (/whisper_backend_init_gpu: using (?:CUDA|Vulkan|Metal|SYCL)/.test(tail)) gpu = true;
      tail = tail.slice(-4096);
      if (outputBytes > 1024 * 1024) { failure = error('speech-output', 'Процесс распознавания выдал слишком много служебных данных.'); child.kill(); }
    };
    child.stdout.on('data', drain); child.stderr.on('data', drain);
    child.once('error', () => { cleanup(); reject(error('speech-runtime', 'Не удалось запустить локальное распознавание. Проверьте установку голосового ввода.')); });
    child.once('close', code => { cleanup(); failure ? reject(failure) : code === 0 ? resolve({ device: gpu ? 'gpu' : 'cpu' }) : reject(error('speech-runtime', 'Локальное распознавание завершилось с ошибкой. Проверьте модель и выбранное устройство.')); });
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => { failure = error('speech-timeout', 'Распознавание не завершилось вовремя. Попробуйте более короткое сообщение.'); child.kill(); }, timeoutMs);
    if (signal?.aborted) abort();
  });
}

export function createSpeechRecognizer({ home, run = runSpeechProcess, limits = VOICE_LIMITS } = {}) {
  const file = path.join(home, 'config', 'speech.json'), cache = path.join(home, 'cache', 'speech');
  let queue = Promise.resolve(), pending = 0, last = null;
  function config() {
    let saved = {};
    if (existsSync(file)) { try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { throw error('speech-config', 'Не читается config/speech.json. Переустановите голосовой ввод.'); } }
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw error('speech-config', 'Некорректные настройки голосового ввода.');
    const value = { ...DEFAULTS, ...saved };
    if (value.engine !== 'whisper.cpp' || !['auto', 'cpu', 'gpu'].includes(value.device) ||
        !/^(auto|[a-z]{2,3})$/.test(value.language) || !Number.isInteger(value.threads) || value.threads < 1 || value.threads > 64 ||
        typeof value.enabled !== 'boolean' || typeof value.glossary !== 'string' || value.glossary.length > 2000)
      throw error('speech-config', 'Некорректные настройки голосового ввода.');
    for (const key of ['executable', 'model', 'ffmpeg', 'vadModel']) {
      if (typeof value[key] !== 'string' || !value[key].trim()) throw error('speech-unavailable', 'Голосовой ввод ещё не установлен. Запустите установку распознавания из руководства программы.');
      value[key] = path.resolve(home, value[key]);
      if (!existsSync(value[key]) || !statSync(value[key]).isFile()) throw error('speech-unavailable', 'Не найдены файлы голосового ввода. Повторите его установку.');
    }
    return value;
  }
  function status() {
    try { const value = config(); return { ready: true, enabled: value.enabled, engine: value.engine, model: 'large-v3-turbo', language: value.language, device: value.device, pending, last }; }
    catch (cause) { return { ready: false, enabled: false, detail: cause.message, pending }; }
  }
  function configure(patch) {
    const current = config();
    for (const key of Object.keys(patch)) if (!['enabled', 'language', 'device', 'glossary'].includes(key)) throw error('speech-config', 'Неизвестная настройка голосового ввода.');
    const next = { ...current, ...patch };
    if (typeof next.enabled !== 'boolean' || !['auto','cpu','gpu'].includes(next.device) || !/^(auto|[a-z]{2,3})$/.test(next.language) || typeof next.glossary !== 'string' || next.glossary.length > 2000)
      throw error('speech-config', 'Некорректные настройки голосового ввода.');
    writeJsonFile(file, next);
    return status();
  }
  async function recognize(bytes, { signal, glossary = '' } = {}) {
    checkAbort(signal);
    const value = config();
    if (!value.enabled) throw error('speech-disabled', 'Голосовой ввод выключен в настройках Telegram.');
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > limits.bytes) throw error('speech-size', 'Голосовое сообщение пустое или больше 20 MiB.');
    mkdirSync(cache, { recursive: true });
    const dir = mkdtempSync(path.join(cache, 'voice-'));
    const cudaCache = path.join(home, 'cache', 'speech-cuda');
    // Native decoders need platform/runtime paths, not the app's or provider's credentials.
    const env = nativeEnvironment({ TEMP: dir, TMP: dir, TMPDIR: dir, CUDA_CACHE_PATH: cudaCache });
    const started = Date.now(), deadline = started + limits.timeoutMs;
    const remaining = () => {
      const ms = deadline - Date.now();
      if (ms <= 0) throw error('speech-timeout', 'Распознавание не завершилось вовремя. Попробуйте более короткое сообщение.');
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
      if (!data?.length) throw error('speech-audio', 'Не удалось прочитать звук в голосовом сообщении.');
      const seconds = data.length / 32000;
      if (seconds > limits.seconds) throw error('speech-duration', 'Голосовое длиннее 10 минут. Разделите его на несколько сообщений.');
      let peak = 0;
      for (let i = 0; i + 1 < data.length; i += 2) peak = Math.max(peak, Math.abs(data.readInt16LE(i)));
      if (peak < 32) throw error('speech-empty', 'Речь не обнаружена. Запишите сообщение ещё раз.');
      // whisper-cli's Windows argv and file streams use the system code page. Its UTF-8
      // response file preserves the prompt; relative ASCII paths below a Unicode cwd
      // preserve file access. Junctions point only to the two installed model directories.
      const modelPath = (key, alias) => {
        if (process.platform !== 'win32') return value[key];
        const name = path.basename(value[key]);
        if (!/^[\x20-\x7e]+$/.test(name)) throw error('speech-config', 'Имена файлов моделей должны быть английскими; переустановите голосовой ввод.');
        symlinkSync(path.dirname(value[key]), path.join(dir, alias), 'junction');
        return `${alias}/${name}`;
      };
      const args = ['-m', modelPath('model', 'model'), '-f', 'audio.wav', '-l', value.language, '-t', String(value.threads), '-oj', '-of', 'transcript',
        '--vad', '-vm', modelPath('vadModel', 'vad'), '-sns', '--carry-initial-prompt', '--prompt', `${value.glossary} ${String(glossary).slice(0, 500)}`.replace(/\s+/g, ' ').trim()];
      if (value.device === 'cpu') args.push('-ng');
      const invoke = async argv => {
        if (argv.some(arg => /[\r\n\0]/.test(arg))) throw error('speech-config', 'Некорректный путь модели распознавания.');
        writeFileSync(path.join(dir, 'arguments.txt'), argv.join('\n') + '\n', 'utf8');
        return run(value.executable, ['@arguments.txt'], { signal, timeoutMs: remaining(), cwd: dir,
          env });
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
      let result;
      try { result = JSON.parse(readFileSync(`${out}.json`, 'utf8')); } catch { throw error('speech-result', 'Распознавание не вернуло текст. Попробуйте записать сообщение ещё раз.'); }
      const text = (result.transcription ?? []).map(segment => typeof segment.text === 'string' ? segment.text : '').join(' ').replace(/\s+/g, ' ').trim();
      if (!text || !/[\p{L}\p{N}]/u.test(text.replace(/\[[^\]]*\]|\([^)]*\)/g, '')))
        throw error('speech-empty', 'Речь не распознана. Запишите сообщение ещё раз.');
      if (text.length > 20000) throw error('speech-result', 'Расшифровка слишком длинная. Разделите запись на несколько сообщений.');
      last = { at: new Date().toISOString(), device: execution?.device ?? 'unknown', fallback, elapsedMs: Date.now() - started, seconds };
      return { text, seconds, engine: value.engine, language: result.result?.language || value.language, ...last };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  return { status, configure,
    transcribe(bytes, options = {}) {
      if (pending >= limits.pending) return Promise.reject(error('speech-busy', 'Распознавание занято предыдущими записями. Повторите отправку чуть позже.'));
      pending += 1;
      const task = queue.then(() => recognize(bytes, options)).catch(cause => {
        if (cause?.code === 'cancelled' || /^speech-/.test(cause?.code ?? '')) throw cause;
        throw error('speech-runtime', 'Не удалось обработать голосовое локально. Проверьте установку, свободное место и доступ к папке данных.');
      });
      queue = task.catch(() => {});
      return task.finally(() => { pending -= 1; });
    },
  };
}
