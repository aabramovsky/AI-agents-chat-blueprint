import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createSpeechRecognizer, runSpeechProcess, VOICE_LIMITS } from '../../src/editor/speech/recognizer.mjs';

function wav(seconds = 0.1, amplitude = 1000) {
  const size = Math.round(seconds * 32000), bytes = Buffer.alloc(44 + size);
  bytes.write('RIFF'); bytes.writeUInt32LE(36 + size, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(16000, 24); bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(size, 40);
  for (let i = 44; i + 1 < bytes.length; i += 2) bytes.writeInt16LE(amplitude, i);
  return bytes;
}
function fixture(t, { run, limits } = {}) {
  const home = mkdtempSync(join(process.env.ACHAT_TEST_TMP || tmpdir(), 'speech-test-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  mkdirSync(join(home, 'config'));
  const config = { v: 1, engine: 'whisper.cpp', device: 'auto', language: 'ru', threads: 2 };
  for (const key of ['executable', 'ffmpeg', 'model', 'vadModel']) { config[key] = `${key} with spaces`; writeFileSync(join(home, config[key]), 'test'); }
  writeFileSync(join(home, 'config/speech.json'), JSON.stringify(config));
  const launch = async (file, args, options) => {
    if (args[0] === '@arguments.txt') {
      args = readFileSync(join(options.cwd, 'arguments.txt'), 'utf8').trimEnd().split('\n');
      for (const key of ['-m', '-vm']) assert.ok(existsSync(resolve(options.cwd, args[args.indexOf(key) + 1])));
      for (const key of ['-of', '-f']) args[args.indexOf(key) + 1] = join(options.cwd, args[args.indexOf(key) + 1]);
    }
    return run(file, args, options);
  };
  return { home, config, speech: createSpeechRecognizer({ home, run: launch, ...(limits ? { limits: { ...VOICE_LIMITS, ...limits } } : {}) }) };
}
const clean = home => assert.deepEqual(readdirSync(join(home, 'cache/speech')), [], 'temporary recording and transcript removed');

test('local recognizer decodes Opus, uses VAD and bounded glossary, returns text and cleans up', async t => {
  const calls = [];
  const f = fixture(t, { run: async (file, args, { signal, env }) => {
    calls.push({ file, args });
    assert.ok(Object.keys(env).every(key => !/^ACHAT_|API_KEY/i.test(key)));
    assert.ok(env.TEMP.startsWith(f.home));
    if (args.includes('-i')) {
      assert.equal(args[args.indexOf('-f') + 1], 'ogg');
      assert.equal(readFileSync(args[args.indexOf('-i') + 1]).toString(), 'ogg');
      writeFileSync(args.at(-1), wav());
    } else writeFileSync(args[args.indexOf('-of') + 1] + '.json', JSON.stringify({ result: { language: 'ru' }, transcription: [{ text: ' Привет ' }, { text: 'Codex.' }] }));
  } });
  assert.equal(f.speech.status().ready, true);
  const result = await f.speech.transcribe(Buffer.from('ogg'), { glossary: 'Имя агента; $(not-a-shell)' });
  assert.equal(result.text, 'Привет Codex.'); assert.equal(result.seconds, 0.1);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].args.includes('--vad'));
  assert.ok(!calls[1].args.includes('-mc'), 'do not truncate the prompt by setting max-context to zero');
  assert.ok(calls[1].args.includes('--carry-initial-prompt'));
  assert.match(calls[1].args.at(-1), /\$\(not-a-shell\)/, 'literal glossary is one argument');
  clean(f.home);
});

test('Telegram honors the shared explicit GPU selection even when the CLI silently uses CPU', async t => {
  let device = 'cpu';
  const f = fixture(t, { run: async (_file, args) => {
    if (args.includes('-i')) { writeFileSync(args.at(-1), wav()); return; }
    writeFileSync(args[args.indexOf('-of') + 1] + '.json', JSON.stringify({ transcription: [{ text: 'words' }] }));
    return { device };
  } });
  f.speech.configureModel({ device: 'gpu' });
  await assert.rejects(f.speech.transcribe(Buffer.from('ogg')), { i18n: { key: 'errors.speech.gpuUnavailable', params: {} } });
  clean(f.home);
  device = 'gpu';
  assert.equal((await f.speech.transcribe(Buffer.from('ogg'))).device, 'gpu');
  clean(f.home);
});

test('strict GPU stops a stalled CPU fallback and frees the Telegram slot for the next recording', async t => {
  let launches = 0;
  const f = fixture(t, { limits: { timeoutMs: 3000 }, run: async (_file, args, options) => {
    if (args.includes('-i')) {
      assert.equal(options.requireGpu, undefined, 'FFmpeg never needs a GPU');
      writeFileSync(args.at(-1), wav());
      return;
    }
    if (++launches === 1) return runSpeechProcess(process.execPath, ['-e',
      'process.stderr.write("whisper_backend_init_gpu: no GPU found\\n"); setInterval(()=>{},1000)'], options);
    writeFileSync(args[args.indexOf('-of') + 1] + '.json', JSON.stringify({ transcription: [{ text: 'second' }] }));
    return { device: 'gpu' };
  } });
  f.speech.configureModel({ device: 'gpu' });
  const [first, second] = await Promise.allSettled(['one', 'two'].map(id => f.speech.transcribe(Buffer.from(id))));
  assert.equal(first.reason?.code, 'speech-unavailable', 'fail at initialization instead of the deadline');
  assert.equal(first.reason.i18n.key, 'errors.speech.gpuUnavailable');
  assert.equal(second.value?.text, 'second');
  assert.equal(launches, 2);
  assert.equal(f.speech.status().pending, 0);
  clean(f.home);
});

test('strict GPU requires positive model diagnostics before VAD, while auto accepts CPU', async () => {
  const args = ['-e', 'process.stderr.write("whisper_full: VAD is enabled\\nwhisper_backend_init_gpu: using CUDA0 backend\\n")'];
  await assert.rejects(runSpeechProcess(process.execPath, args, { requireGpu: true }), { code: 'speech-unavailable' });
  assert.equal((await runSpeechProcess(process.execPath, args)).device, 'cpu');
});

test('failed GPU can retry on CPU once; abort/timeout do not retry and cleanup still runs', async t => {
  for (const code of ['speech-runtime', 'speech-timeout', 'cancelled']) {
    let attempts = 0;
    const f = fixture(t, { run: async (_file, args) => {
      if (args.includes('-i')) { writeFileSync(args.at(-1), wav()); return; }
      attempts++;
      if (attempts === 1) throw Object.assign(new Error('test'), { code });
      assert.equal(args.at(-1), '-ng');
      writeFileSync(args[args.indexOf('-of') + 1] + '.json', JSON.stringify({ transcription: [{ text: 'CPU text' }] }));
    } });
    const result = await f.speech.transcribe(Buffer.from('ogg')).catch(error => error);
    assert.equal(attempts, code === 'speech-runtime' ? 2 : 1);
    if (code === 'speech-runtime') assert.equal(result.text, 'CPU text'); else assert.equal(result.code, code);
    clean(f.home);
  }
});

test('silence, excessive real duration and empty ASR result never become text', async t => {
  for (const mode of ['silence', 'duration', 'empty', 'label']) {
    let modelRuns = 0;
    const f = fixture(t, { limits: { seconds: 1 }, run: async (_file, args) => {
      if (args.includes('-i')) { writeFileSync(args.at(-1), wav(mode === 'duration' ? 2 : 0.1, mode === 'silence' ? 0 : 1000)); return; }
      modelRuns++;
      writeFileSync(args[args.indexOf('-of') + 1] + '.json', JSON.stringify({ transcription: mode === 'label' ? [{ text: '[BLANK_AUDIO] (музыка)' }] : [] }));
    } });
    const result = await f.speech.transcribe(Buffer.from('ogg')).catch(error => error);
    assert.equal(result.code, mode === 'duration' ? 'speech-duration' : 'speech-empty');
    assert.equal(modelRuns, ['empty','label'].includes(mode) ? 1 : 0);
    clean(f.home);
  }
});

test('a bounded queue serializes recordings, rejects overflow and skips cancelled work', async t => {
  let release, entered = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { limits: { pending: 2 }, run: async (_file, args) => {
    if (args.includes('-i')) { entered++; await gate; writeFileSync(args.at(-1), wav()); }
    else writeFileSync(args[args.indexOf('-of') + 1] + '.json', JSON.stringify({ transcription: [{ text: 'ok' }] }));
  } });
  const first = f.speech.transcribe(Buffer.from('1'));
  const controller = new AbortController();
  const second = f.speech.transcribe(Buffer.from('2'), { signal: controller.signal }).catch(error => error);
  assert.equal((await f.speech.transcribe(Buffer.from('3')).catch(error => error)).code, 'speech-busy');
  controller.abort(); release();
  await first; assert.equal((await second).code, 'cancelled');
  assert.equal(entered, 1); assert.equal(f.speech.status().pending, 0); clean(f.home);
});

test('decode and GPU/CPU attempts share one deadline', async t => {
  const timeouts = [];
  const f = fixture(t, { limits: { timeoutMs: 2000 }, run: async (_file, args, options) => {
    timeouts.push(options.timeoutMs);
    await new Promise(resolve => setTimeout(resolve, 30));
    if (args.includes('-i')) writeFileSync(args.at(-1), wav());
    else if (!args.includes('-ng')) throw Object.assign(new Error('GPU unavailable'), { code: 'speech-runtime' });
    else writeFileSync(args[args.indexOf('-of') + 1] + '.json', JSON.stringify({ transcription: [{ text: 'ok' }] }));
  } });
  await f.speech.transcribe(Buffer.from('ogg'));
  assert.equal(timeouts.length, 3);
  assert.ok(timeouts[0] > timeouts[1] && timeouts[1] > timeouts[2]);
  assert.equal(f.speech.status().last.fallback, true);
});

test('missing/disabled speech is a status and does not start a process', async t => {
  const f = fixture(t, { run: () => assert.fail('not called') });
  f.speech.configure({ enabled: false });
  assert.equal(f.speech.status().enabled, false);
  assert.equal((await f.speech.transcribe(Buffer.from('1')).catch(error => error)).code, 'speech-disabled');
  assert.equal(existsSync(join(f.home, 'cache')), false);
  rmSync(join(f.home, 'model with spaces'));
  assert.equal(f.speech.status().ready, false);
});

test('real subprocess is killed on timeout or abort, and start errors contain no raw process output', async () => {
  const args = ['-e', 'setInterval(()=>{},1000)'];
  const timeout = await runSpeechProcess(process.execPath, args, { timeoutMs: 80 }).catch(error => error);
  assert.equal(timeout.code, 'speech-timeout');
  const controller = new AbortController();
  const pending = runSpeechProcess(process.execPath, args, { signal: controller.signal });
  setTimeout(() => controller.abort(), 80);
  assert.equal((await pending.catch(error => error)).code, 'cancelled');
  const failed = await runSpeechProcess('missing-voice-executable-test', [], { timeoutMs: 300 }).catch(error => error);
  assert.equal(failed.code, 'speech-runtime');
  assert.ok(!failed.message.includes('missing-voice-executable-test'));
  const gpu = await runSpeechProcess(process.execPath, ['-e', 'process.stderr.write("whisper_backend_init_gpu: using CUDA0 backend\\n" + "x".repeat(8000))']);
  assert.equal(gpu.device, 'gpu', 'large output chunk does not lose the GPU detection line');
  const unavailable = await runSpeechProcess(process.execPath, ['-e',
    'process.stderr.write("whisper_backend_init_gpu: using CUDA0 backend\\nwhisper_backend_init_gpu: failed to initialize CUDA0 backend\\n")']);
  assert.equal(unavailable.device, 'cpu', 'an attempted but failed GPU initialization is not acceleration');
  const mixed = await runSpeechProcess(process.execPath, ['-e',
    'process.stderr.write("whisper_backend_init_gpu: using CUDA0 backend\\nwhisper_full: VAD is enabled\\nwhisper_backend_init_gpu: no GPU found\\n")'], { requireGpu: true });
  assert.equal(mixed.device, 'gpu', 'CPU-only VAD does not change the main model device');
});

test('filesystem errors do not expose a local path', async t => {
  const f = fixture(t, { run: () => assert.fail('not called') });
  writeFileSync(join(f.home, 'cache'), 'not a directory');
  const result = await f.speech.transcribe(Buffer.from('ogg')).catch(error => error);
  assert.equal(result.code, 'speech-runtime'); assert.ok(!result.message.includes(f.home));
});
