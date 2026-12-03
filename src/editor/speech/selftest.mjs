// Local installation check: synthetic tone, no microphone, user audio or network.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSpeechProcess } from './recognizer.mjs';
import { nativeEnvironment } from '../native-env.mjs';

export async function selftest(home) {
  home = path.resolve(home);
  const config = JSON.parse(readFileSync(path.join(home, 'config', 'speech.json'), 'utf8'));
  const cache = path.join(home, 'cache', 'speech'); mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(path.join(cache, 'selftest-'));
  const env = nativeEnvironment({ TEMP: dir, TMP: dir, TMPDIR: dir, CUDA_CACHE_PATH: path.join(home, 'cache', 'speech-cuda') });
  try {
    const wav = Buffer.alloc(44 + 16000 * 2 * 2);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
    for (let i = 0; i < 32000; i++) wav.writeInt16LE(Math.round(1000 * Math.sin(i * 2 * Math.PI * 440 / 16000)), 44 + i * 2);
    writeFileSync(path.join(dir, 'tone.wav'), wav);
    await runSpeechProcess(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', 'tone.wav', '-c:a', 'libopus', 'tone.ogg'], { cwd: dir, env, timeoutMs: 30000 });
    await runSpeechProcess(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', 'tone.ogg', '-ar', '16000', '-ac', '1', 'decoded.wav'], { cwd: dir, env, timeoutMs: 30000 });
    const model = (key, name) => {
      if (process.platform !== 'win32') return config[key];
      symlinkSync(path.dirname(config[key]), path.join(dir, name), 'junction');
      return name + '/' + path.basename(config[key]);
    };
    const args = ['-m', model('model', 'model'), '-f', 'decoded.wav', '-l', config.language || 'ru', '-t', String(config.threads || 8),
      '--vad', '-vm', model('vadModel', 'vad'), '-oj', '-of', 'output'];
    if (config.device === 'cpu') args.push('-ng');
    const invoke = async extra => {
      writeFileSync(path.join(dir, 'arguments.txt'), [...args, ...extra].join('\n') + '\n');
      return runSpeechProcess(config.executable, ['@arguments.txt'], { cwd: dir, env, timeoutMs: 300000 });
    };
    let result;
    try { result = await invoke([]); }
    catch (error) { if (config.device !== 'auto') throw error; result = { ...await invoke(['-ng']), fallback: true }; }
    return { ok: true, ...result };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const home = process.argv[process.argv.indexOf('--home') + 1];
  try {
    if (!process.argv.includes('--home') || !home) throw new Error('--home is required');
    console.log(JSON.stringify(await selftest(home)));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
