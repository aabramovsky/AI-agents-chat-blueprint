// Voice policy is independent of the Telegram address and the engine adapter.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { nativeEnvironment } from '../native-env.mjs';
import { runSpeechProcess } from './recognizer.mjs';

export const voiceFor = ({ chatId, agentId }) => ({ engine: 'silero', speaker: 'aidar' });
const worker = fileURLToPath(new URL('./silero.py', import.meta.url));
const modelName = JSON.parse(readFileSync(new URL('./tts-lock.json', import.meta.url), 'utf8')).model.file;
const small = 'ноль один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать'.split(' ');
const tens = '  двадцать тридцать сорок пятьдесят шестьдесят семьдесят восемьдесят девяносто'.split(' ');
const hundreds = ' сто двести триста четыреста пятьсот шестьсот семьсот восемьсот девятьсот'.split(' ');
function number(raw) {
  if (raw.length > 3 || raw.startsWith('0')) return [...raw].map(d => small[d]).join(' ');
  const n = Number(raw), rest = n % 100;
  return [hundreds[Math.floor(n / 100)], tens[Math.floor(rest / 10)],
    rest < 20 ? (rest && small[rest]) : (rest % 10 && small[rest % 10])].filter(Boolean).join(' ');
}

const names = { codex: 'Кодекс', claude: 'Клод', opencode: 'Опенкод', telegram: 'Телеграм',
  git: 'гит', github: 'Гитхаб', api: 'эй пи ай', windows: 'Виндоус', json: 'джейсон', python: 'Пайтон' };
const letters = 'эй би си ди и эф джи эйч ай джей кей эл эм эн оу пи кью ар эс ти ю ви дабл-ю икс уай зэд'.split(' ');
const latin = 'а б к д е ф г х и дж к л м н о п к р с т у в в кс и з'.split(' ');

// Only the spoken copy is simplified. Keep link labels, omit URLs and fenced source code.
export function spokenText(source) {
  const lines = [];
  let fence = '';
  for (const line of source.split(/\r?\n/)) {
    const mark = line.trimStart().match(/^(\x60{3,}|~{3,})/)?.[0];
    if (fence) {
      if (mark?.startsWith(fence)) fence = '';
      continue;
    }
    if (mark) { fence = mark; continue; }
    const text = line.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/(?:https?:\/\/|www\.)\S+/gi, ' ')
      .replace(/^\s*(?:[-*+>]+|\d+[.)])\s+/, '')
      .replace(/[*_#~\x60|]+/g, ' ')
      .replace(/[a-z]+/gi, word => {
        const key = word.toLowerCase();
        if (Object.hasOwn(names, key)) return names[key];
        if (key.length <= 4) return [...key].map(c => letters[c.charCodeAt(0) - 97]).join(' ');
        return key.replace(/sh|ch|th|ph|oo|[a-z]/g, c => ({
          sh: 'ш', ch: 'ч', th: 'с', ph: 'ф', oo: 'у',
        })[c] ?? latin[c.charCodeAt(0) - 97]);
      })
      .replace(/\d+/g, number).replace(/%/g, ' процентов ')
      .replace(/\s+/g, ' ').replace(/ ([.,!?…:;])/g, '$1').trim();
    if (/[а-яё]/i.test(text)) lines.push(text);
  }
  return lines.join('\n');
}

export function createReplySpeech(home) {
  function runtime() {
    const config = JSON.parse(readFileSync(path.join(home, 'config', 'tts.json'), 'utf8'));
    if (config.v !== 1 || !path.isAbsolute(config.runtime)) throw Error('Invalid voice configuration');
    const resolve = name => {
      const file = path.join(config.runtime, name);
      if (!statSync(file).isFile()) throw Error('Missing voice runtime');
      return file;
    };
    return { python: resolve('python.exe'), ffmpeg: resolve('ffmpeg.exe'), model: resolve(modelName) };
  }
  return {
    ready() { try { runtime(); return true; } catch { return false; } },
    async render(source, { voice, signal }) {
      if (voice.engine !== 'silero' || source.length > 20000) throw Error('Unsupported synthesis request');
      const text = spokenText(source);
      if (!text) return null;
      if (text.length > 12000) throw Error('Speech too long');
      signal.throwIfAborted();
      const { python, ffmpeg } = runtime();
      const cache = path.join(home, 'cache', 'tts');
      await mkdir(cache, { recursive: true });
      const cwd = await mkdtemp(path.join(cache, 'reply-'));
      try {
        const env = nativeEnvironment({ TEMP: cwd, TMP: cwd, HOME: cwd, USERPROFILE: cwd, APPDATA: cwd,
          LOCALAPPDATA: cwd, TORCH_HOME: cwd, OMP_NUM_THREADS: '4', MKL_NUM_THREADS: '4', OPENBLAS_NUM_THREADS: '1' });
        const opts = { cwd, env, signal, timeoutMs: 180000 };
        await runSpeechProcess(python, ['-I', '-B', '-X', 'utf8', worker, voice.speaker, 'reply.wav'], { ...opts, input: text });
        await runSpeechProcess(ffmpeg, ['-nostdin', '-v', 'error', '-i', 'reply.wav', '-af', 'loudnorm=I=-17:TP=-2.0:LRA=10',
          '-ar', '48000', '-ac', '1', '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', 'reply.ogg'], opts);
        const file = path.join(cwd, 'reply.ogg');
        if ((await stat(file)).size > 10 * 1024 * 1024) throw Error('Voice too large');
        const bytes = await readFile(file);
        if (!bytes.subarray(0, 64).includes('OpusHead')) throw Error('Invalid Opus');
        return bytes;
      } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 3 }); }
    },
  };
}
