import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { openManager } from '../../src/editor/manager.mjs';
import { startServer } from '../../src/editor/server.mjs';
import { createDictation, MAX_PCM } from '../../src/editor/speech/dictation.mjs';
import { voiceDraft, phraseAudio } from '../../src/editor/ui/dictation.js';
import { scratch, cleanup } from '../core/helpers.mjs';

function draft(value, at = value.length) {
  return { value, selectionStart: at, selectionEnd: at,
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
    setRangeText(text, start, end) {
      this.value = this.value.slice(0, start) + text + this.value.slice(end);
    }, dispatchEvent() { this.inputs = (this.inputs ?? 0) + 1; } };
}

test('dictation revises only its own words and keeps typed text, a selection and a manual correction', () => {
  const area = draft('Plan. Today', 5), voice = voiceDraft(area);
  voice.apply(1, 'Check', false);
  assert.equal(area.value, 'Plan. Check Today');
  area.value = 'My ' + area.value;
  voice.changed();
  area.setSelectionRange(0, 2);
  voice.apply(1, 'Check spelling.', true);
  assert.equal(area.value, 'My Plan. Check spelling. Today');
  assert.equal(area.selectionEnd, 2);
  area.setSelectionRange(area.value.length, area.value.length);
  voice.apply(2, 'for', false);
  area.value += ' manually';
  voice.changed();
  voice.apply(2, 'four', false);
  assert.match(area.value, /Today four manually$/);
  area.value = area.value.replace('four', 'five');
  voice.changed();
  voice.apply(2, 'fifty', true);
  assert.match(area.value, /Today five manually$/);
  area.setSelectionRange(area.value.length, area.value.length);
  voice.apply(3, 'continue', true);
  assert.match(area.value, /five manually continue$/);
  assert.equal(area.inputs, 5);
});

test('deleting a repeated preview cannot redirect a late result into typed words', () => {
  for (const mode of ['selection', 'backspace', 'unknown', 'earlier']) {
    const area = draft('План готов'), changes = [], voice = voiceDraft(area, (...args) => changes.push(args));
    voice.apply(1, 'готов', false, 12800);
    assert.equal(area.value, 'План готов готов');
    const event = { inputType: 'deleteWordBackward' };
    area.setSelectionRange(mode === 'earlier' ? 4 : mode === 'backspace' ? 16 : 10, mode === 'earlier' ? 10 : 16);
    if (mode !== 'unknown') voice.beforeInput(event);
    area.value = 'План готов';
    voice.changed(event);
    voice.apply(1, 'изменён', true);
    assert.equal(area.value, mode === 'earlier' ? 'План изменён' : 'План готов', mode);
    assert.deepEqual(changes, mode === 'earlier' ? [] : [[1, 12800]]);
  }
});

test('empty final retracts only the untouched preview, even after earlier text shifts it', () => {
  const area = draft('План'), voice = voiceDraft(area);
  voice.apply(1, 'шум', false);
  area.value = 'Мой ' + area.value;
  voice.changed();
  voice.apply(1, '', true);
  assert.equal(area.value, 'Мой План');
  voice.apply(2, 'шум', false);
  area.value = 'Мой План на завтра';
  voice.changed();
  voice.apply(2, '', true);
  assert.equal(area.value, 'Мой План на завтра');
});

test('dictation buffers silence locally, bounds continuous speech and resumes after editing a preview', () => {
  const events = [];
  const audio = phraseAudio((id, samples, final) => events.push({ id, size: samples.length, final }));
  function blocks(n, level = 0) {
    for (let i = 0; i < n; i++) audio.add(new Int16Array(640).fill(level));
  }
  blocks(100);
  blocks(2, 10000);
  blocks(20);
  blocks(1, 10000);
  blocks(20);
  assert.equal(events.length, 0);
  blocks(18, 2000);
  assert.deepEqual(events, [{ id: 1, size: 12800, final: false }]);
  audio.edited(1, 12800);
  blocks(17, 3000);
  assert.equal(events[1].id, 2);
  blocks(16);
  assert.equal(events[2].final, true);
  blocks(400, 3000);
  audio.finish();
  assert.deepEqual(events.filter(e => e.final).map(e => e.id), [2, 3, 4]);
  assert.ok(events.every(e => e.size * 2 <= MAX_PCM));
});

test('Send drops the worklet partial block and provisional phrase without flushing either', () => {
  let processor;
  const blocks = [];
  const worklet = readFileSync(new URL('../../src/editor/ui/microphone.js', import.meta.url), 'utf8');
  runInNewContext(worklet, {
    AudioWorkletProcessor: class { port = { postMessage: block => blocks.push(block) }; },
    registerProcessor(name, Mic) { processor = new Mic(); },
  });
  const feed = (size, value) => processor.process([[new Float32Array(size).fill(value)]]);
  feed(128, 0.5);
  processor.port.onmessage({ data: 'cut' });
  feed(640, -0.5);
  feed(128, -0.5);
  processor.port.onmessage({ data: 'flush' });
  assert.equal(blocks.shift(), 'cut');
  assert.equal(blocks.pop(), null);
  assert.deepEqual(blocks.map(b => b.length), [640, 128]);
  assert.ok(blocks.every(b => b.every(x => x < 0)));
  const events = [];
  const audio = phraseAudio((id, samples, final) => events.push({ id, samples, final }));
  for (let i = 0; i < 24; i++) audio.add(new Int16Array(640).fill(9000));
  audio.discard();
  for (let i = 0; i < 20; i++) audio.add(blocks[0]);
  assert.deepEqual(events.map(e => [e.id, e.final]), [[1, false], [2, false]]);
  assert.ok(events[1].samples.every(x => x < 0));
});

function setupWorker(start) {
  const timers = new Map(), trace = [], expired = [];
  let elapsed = 0, delay = 120;
  const voice = createDictation('test', () => delay, {
    load: () => ({ enabled: false }),
    onIdle: id => expired.push(id),
    start: start || (async () => {
      trace.push('start');
      return { async recognize(data) { trace.push(data.length); return 'words'; }, close() { trace.push('close'); } };
    }),
    schedule(fn, ms) { timers.set(fn, ms); return fn; }, unschedule(fn) { timers.delete(fn); },
    now: () => elapsed,
  });
  return { voice, timers, trace, expired, advance(ms) { elapsed += ms; }, change(mins) { delay = mins; voice.arm(); } };
}

test('dictation requires confirmed acceleration only for an explicit GPU selection', async () => {
  let device = 'gpu', gpu = false, releases = 0;
  const voice = createDictation('test', () => 0, {
    load: () => ({ device }),
    start: async () => ({ gpu, recognize: async () => 'words', close() { releases++; } }),
  });
  try {
    await assert.rejects(voice.warm(), { i18n: { key: 'errors.speech.gpuUnavailable', params: {} } });
    assert.equal(releases, 1);
    device = 'auto';
    const cpu = await voice.warm();
    assert.equal((await voice.recognize(cpu.id, Buffer.alloc(32))).text, 'words');
    await voice.unload();
    device = 'gpu';
    gpu = true;
    const accelerated = await voice.warm();
    assert.notEqual(accelerated.id, cpu.id);
  } finally { await voice.close(); }
  assert.equal(releases, 3);
});

test('dictation shares one idle model, counts from last use, never reloads stale work and releases on shutdown', async () => {
  const { voice, trace, timers, expired, advance, change } = setupWorker();
  const pcm = Buffer.alloc(32000);
  assert.deepEqual(trace, []);
  const [a, b] = await Promise.all([voice.warm(), voice.warm()]);
  assert.equal(a.id, b.id);
  assert.deepEqual(trace, ['start']);
  assert.deepEqual([...timers.values()], [7200000]);
  advance(2000);
  change(60);
  assert.deepEqual([...timers.values()], [3598000]);
  voice.finish(b.id);
  assert.deepEqual([...timers.values()], [3600000]);
  change(0);
  assert.equal(timers.size, 0);
  await voice.recognize(a.id, pcm);
  assert.equal(timers.size, 0);
  change(15);
  assert.deepEqual([...timers.values()], [900000]);
  const [fire] = timers.keys();
  fire();
  assert.deepEqual(expired, [a.id]);
  assert.deepEqual(trace, ['start', 32000, 'close']);
  const c = await voice.warm();
  assert.notEqual(c.id, a.id);
  assert.throws(() => voice.recognize(a.id, pcm));
  await voice.unload();
  assert.equal(timers.size, 0);
  await voice.warm();
  await voice.close();
  assert.deepEqual(expired, [a.id]);
  assert.deepEqual(trace.slice(3), ['start', 'close', 'start', 'close']);
  assert.throws(() => voice.warm());
});

test('dictation rejects stale frames after failure and can stop a model loading during shutdown', async () => {
  let attempt = 0;
  const { voice } = setupWorker(async (_home, _config, signal) => {
    if (++attempt === 1) return { recognize: () => Promise.reject(Error('private detail')), close() {} };
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('aborted')), { once: true }));
  });
  const { id } = await voice.warm();
  await assert.rejects(voice.recognize(id, Buffer.alloc(1000)), e => !e.message.includes('private detail'));
  assert.throws(() => voice.recognize(id, Buffer.alloc(1000)));
  const again = voice.warm();
  await new Promise(resolve => setImmediate(resolve));
  const stopped = voice.close();
  await assert.rejects(again);
  await stopped;
});

test('manual unload interrupts cold start and prevents a queued window from restarting that model', async () => {
  let starts = 0;
  const { voice } = setupWorker(async (_home, _config, signal) => {
    if (++starts === 1) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error()), { once: true }));
    return { close() {} };
  });
  const a = voice.warm(), b = voice.warm();
  await new Promise(resolve => setImmediate(resolve));
  await Promise.all([assert.rejects(a), assert.rejects(b), voice.unload()]);
  assert.equal(starts, 1);
  assert.ok((await voice.warm()).id);
  assert.equal(starts, 2);
  await voice.close();
});

test('closing a queued start releases its slot but preserves the active shared warm-up', async () => {
  let starts = 0;
  const gate = Promise.withResolvers();
  const { voice } = setupWorker(async () => {
    starts++;
    await gate.promise;
    return { close() {} };
  });
  const first = new AbortController(), queued = new AbortController();
  const a = voice.warm(first.signal), b = voice.warm(queued.signal), c = voice.warm(), d = voice.warm();
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => voice.warm());
  first.abort();
  queued.abort();
  await assert.rejects(b, { name: 'AbortError' });
  const e = voice.warm();
  gate.resolve();
  const results = await Promise.all([a, c, d, e]);
  assert.equal(new Set(results.map(r => r.id)).size, 1);
  assert.equal(starts, 1);
  await voice.close();
});

test('cancelling a queued window releases its slot without interrupting another window', async () => {
  const calls = [], gate = Promise.withResolvers();
  const { voice, timers } = setupWorker(async () => ({
    async recognize(data) {
      calls.push(data[0]);
      if (data[0] === 1) await gate.promise;
      return String(data[0]);
    },
    close() {},
  }));
  const { id } = await voice.warm();
  const frame = (n, signal) => voice.recognize(id, Buffer.alloc(32, n), signal);
  const active = new AbortController(), queued = new AbortController();
  const first = frame(1, active.signal);
  await new Promise(resolve => setImmediate(resolve));
  const second = frame(2, queued.signal), third = frame(3), fourth = frame(4);
  assert.throws(() => frame(5));
  queued.abort();
  await assert.rejects(second, { name: 'AbortError' });
  const fifth = frame(5);
  active.abort();
  assert.deepEqual(calls, [1]);
  assert.equal(timers.size, 0);
  gate.resolve();
  const results = await Promise.all([first, third, fourth, fifth]);
  assert.deepEqual(calls, [1, 3, 4, 5]);
  assert.deepEqual(results.map(r => r.text), ['1', '3', '4', '5']);
  assert.equal(timers.size, 1);
  await voice.close();
});

test('dictation HTTP authenticates the window, limits raw audio and stores separate model and timeout settings', async () => {
  const home = scratch('achat-dictation');
  const manager = await openManager({ home, drivers: {} });
  const { voice, trace } = setupWorker();
  const app = await startServer({ home, manager, dictation: voice, publish: false });
  try {
    const key = new URLSearchParams(new URL(app.url).hash.slice(1)).get('key');
    const auth = await fetch(app.origin + '/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key }) });
    const cookie = auth.headers.get('set-cookie').split(';')[0];
    const { attachmentKey } = await auth.json();
    const request = (path, data, token, window = attachmentKey, signal) => fetch(app.origin + path, {
      signal,
      method: path.includes('settings') ? 'PATCH' : 'POST',
      headers: { cookie, 'x-attachment-key': window, ...(token ? { 'content-type': 'application/octet-stream', 'x-dictation-id': token } : { 'content-type': 'application/json' }) },
      body: token ? data : JSON.stringify(data),
    });
    const post = (action, window) => request('/api/dictation', { action }, null, window);
    assert.equal((await post('start', 'wrong')).status, 403);
    assert.equal(manager.dictationMinutes, 120);
    assert.deepEqual(trace, []);
    for (const file of ['/dictation.js', '/microphone.js']) assert.equal((await fetch(app.origin + file)).status, 200);
    const { id } = await (await post('start')).json();
    const pcm = '/api/dictation/pcm';
    assert.equal((await request(pcm, Buffer.alloc(32), id, 'wrong')).status, 403);
    for (const n of [0, 301, MAX_PCM + 2]) assert.equal((await request(pcm, Buffer.alloc(n), id)).status, 413);
    assert.equal((await request(pcm, Buffer.alloc(32), 'stale')).status, 400);
    assert.deepEqual(await (await request(pcm, Buffer.alloc(32000), id)).json(), { text: 'words' });
    for (const operation of ['recognize', 'warm']) {
      const original = voice[operation], received = Promise.withResolvers(), cancelled = Promise.withResolvers();
      voice[operation] = (...args) => {
        args.at(-1).addEventListener('abort', () => cancelled.resolve(), { once: true });
        received.resolve();
        return cancelled.promise;
      };
      const window = new AbortController();
      const pending = operation === 'warm'
        ? request('/api/dictation', { action: 'start' }, null, attachmentKey, window.signal)
        : request(pcm, Buffer.alloc(32), id, attachmentKey, window.signal);
      await received.promise;
      window.abort();
      await assert.rejects(pending, { name: 'AbortError' });
      await cancelled.promise;
      voice[operation] = original;
    }
    const change = minutes => request('/api/settings/dictation', { minutes });
    assert.equal((await change('15')).status, 400);
    for (const minutes of [15, 60, 120, 0]) {
      assert.deepEqual(await (await change(minutes)).json(), { minutes });
      assert.equal(JSON.parse(readFileSync(join(home, 'config/settings.json'))).dictationMinutes, minutes);
    }
    assert.equal((await post('unload')).status, 200);
    assert.deepEqual(trace, ['start', 32000, 'close']);
    assert.equal((await request(pcm, Buffer.alloc(32), id)).status, 400);
    const path = '/api/settings/speech', speechFile = join(home, 'config/speech.json');
    const get = (key = attachmentKey) => fetch(app.origin + path, { headers: { cookie, 'x-attachment-key': key } });
    assert.equal((await get('wrong')).status, 403);
    assert.equal((await get()).status, 400, 'a missing component never starts a model');
    const files = { executable: 'engine', ffmpeg: 'codec', model: 'model', vadModel: 'vad' };
    for (const file of Object.values(files)) writeFileSync(join(home, file), '');
    writeFileSync(speechFile, JSON.stringify({ ...files, enabled: false, language: 'ru' }));
    const initial = await (await get()).json();
    assert.deepEqual(Object.keys(initial).sort(), ['device', 'glossary', 'language', 'languages', 'threads']);
    assert.equal(initial.language, 'ru');
    assert.ok(['auto', 'ru', 'de', 'en', 'yue'].every(code => initial.languages.includes(code)));
    assert.equal(new Set(initial.languages).size, 101);
    const warm = await (await post('start')).json();
    assert.equal((await request(path, { language: 'auto' }, null, 'wrong')).status, 403);
    for (const patch of [{ language: 'zz' }, { device: 'x' }, { threads: 0 }, { threads: 3.5 },
      { glossary: 'x'.repeat(2001) }, { enabled: true }, { executable: 'other' }])
      assert.equal((await request(path, patch)).status, 400);
    assert.deepEqual(await (await request(path, { language: 'ru' })).json(), { changed: false });
    assert.equal(voice.generation, warm.generation);
    const changes = { language: 'auto', device: 'cpu', threads: 4, glossary: 'Черновик, Slack' };
    assert.deepEqual(await (await request(path, changes)).json(), { changed: true });
    assert.equal(voice.generation, warm.generation + 1);
    assert.equal((await request(pcm, Buffer.alloc(32), warm.id)).status, 400);
    assert.equal((await request(path, { language: 'en' })).status, 200);
    const updated = await (await get()).json();
    assert.deepEqual(updated, { ...changes, language: 'en', languages: initial.languages });
    assert.equal(JSON.parse(readFileSync(speechFile)).enabled, false, 'Telegram switch retained');
  } finally {
    await app.close();
    cleanup(home);
  }
});
