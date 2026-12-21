import test from 'node:test';
import assert from 'node:assert/strict';
import { createSounds } from '../../src/editor/ui/sounds.js';

test('a new cue can start without waiting for an obsolete read, shared until the last subscriber leaves', async t => {
  const reads = [], starts = [];
  const context = {
    state: 'running',
    decodeAudioData: async () => ({ duration: 0.5 }),
    createBufferSource: () => ({
      connect(gain) { return gain; },
      start() { starts.push('default'); queueMicrotask(() => this.onended()); },
    }),
    createGain: () => ({
      connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {} },
    }),
  };
  globalThis.AudioContext = class { constructor() { return context; } };
  globalThis.window = new EventTarget();
  const original = globalThis.fetch;
  t.after(() => { delete globalThis.AudioContext; delete globalThis.window; globalThis.fetch = original; });
  globalThis.fetch = (url, { signal }) => {
    if (url.endsWith('.wav')) return Promise.resolve(new Response('default'));
    reads.push(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  const player = createSounds({ toast: () => starts.push('warning') });
  const one = player.notify({ kind: 'finished', path: 'slow.wav' });
  const two = player.notify({ kind: 'attention', path: 'slow.wav' });
  await player.notify({ kind: 'finished', path: '' });
  assert.deepEqual(starts, ['default']);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].aborted, false);
  player.reconcile({ attention: { enabled: false, path: 'slow.wav' } });
  await Promise.all([one, two]);
  assert.equal(reads[0].aborted, true);
  assert.deepEqual(starts, ['default']);
});

function mediaFixture(t, { holdFirstLoad = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = [], clips = [], fades = [], reads = [];
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
    delete globalThis.window;
    delete globalThis.AudioContext;
    delete globalThis.Audio;
  });
  globalThis.window = new EventTarget();
  globalThis.fetch = async (url, options) => {
    if (options.body) reads.push(JSON.parse(options.body).path);
    return new Response('fixture');
  };
  globalThis.Audio = class {
    currentTime = 0;
    duration = .7;
    set src(value) {
      if (holdFirstLoad) { holdFirstLoad = false; return; }
      queueMicrotask(() => this.onloadeddata());
    }
    play() { clips.push(this); return new Promise(resolve => { this.begin = resolve; }); }
    pause() { this.closed = true; }
    removeAttribute() {}
    load() {}
  };
  globalThis.AudioContext = class {
    state = 'running';
    currentTime = 0;
    createGain() {
      return { connect() {}, gain: {
        setValueAtTime() {}, cancelScheduledValues() {},
        linearRampToValueAtTime(_, end) { fades.push(end); },
      } };
    }
    createMediaElementSource() { return { connect(gain) { return gain; }, disconnect() {} }; }
    async decodeAudioData() { return { duration: .5 }; }
    createBufferSource() {
      return { connect(gain) { return gain; }, start() { started.push('fallback'); queueMicrotask(() => this.onended()); } };
    }
  };
  const player = createSounds({ toast: () => started.push('warning') });
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
  return { player, tick, started, clips, fades, reads };
}

test('cancelled media preparation releases the URL without waiting for loadeddata', async t => {
  const { player, tick, clips, started } = mediaFixture(t, { holdFirstLoad: true });
  const revoke = t.mock.method(URL, 'revokeObjectURL');
  const old = player.notify({ kind: 'finished', path: 'slow.wav' });
  await tick(0);
  const fresh = player.notify({ kind: 'finished', path: 'fresh.wav' });
  await tick(0);
  assert.equal(revoke.mock.callCount(), 1);
  assert.equal(clips.length, 1);
  clips[0].onended();
  await Promise.all([old, fresh]);
  await tick(5000);
  assert.equal(revoke.mock.callCount(), 2);
  assert.notEqual(revoke.mock.calls[0].arguments[0], revoke.mock.calls[1].arguments[0]);
  assert.deepEqual(started, []);
});

test('a third sound in the gap between two beats coalesces without starting a new read', async t => {
  const { player, tick, clips, reads } = mediaFixture(t);
  const first = { kind: 'finished', path: 'same.wav' };
  const second = { kind: 'attention', path: first.path };
  const pair = [player.notify(first), player.notify(second)];
  await tick(0);
  assert.equal(clips.length, 1);
  clips[0].begin();
  await tick(500);
  assert.ok(clips[0].closed);
  await tick(50);
  const third = player.notify(first);
  await tick(0);
  assert.deepEqual(reads, [first.path]);
  assert.equal(clips.length, 1);
  await tick(50);
  assert.equal(clips.length, 2);
  clips[1].onended();
  await Promise.all([...pair, third]);
  const next = player.notify(first);
  await tick(0);
  assert.equal(clips.length, 3);
  clips[2].onended();
  await next;
});

test('changing the pending sound during a gap releases the old path immediately', async t => {
  const { player, tick, clips, reads } = mediaFixture(t);
  const first = { kind: 'attention', path: 'same.wav' };
  const second = { kind: 'finished', path: first.path };
  const pair = [player.notify(first), player.notify(second)];
  await tick(0);
  clips[0].begin();
  await tick(500);
  assert.ok(clips[0].closed);
  const replaced = player.notify({ ...second, path: 'new.wav' });
  const next = player.notify(first);
  await tick(0);
  assert.deepEqual(reads, [first.path, 'new.wav', first.path]);
  assert.equal(clips.length, 3);
  await tick(100);
  assert.equal(clips.length, 3);
  clips[1].onended();
  clips[2].onended();
  await Promise.all([...pair, replaced, next]);
});

test('a stalled media start falls back once, a late start gets its own playback limit, cancellation stays silent', async t => {
  const { player, tick, started, clips, fades } = mediaFixture(t);
  const cue = { kind: 'attention', path: 'custom.wav' };
  const failed = player.notify(cue);
  await tick(0);
  assert.equal(clips.length, 1);
  await tick(5000);
  await failed;
  assert.deepEqual(started, ['warning', 'fallback']);
  assert.equal(clips[0].closed, true);
  clips[0].begin();
  await tick(0);
  assert.deepEqual(fades, [5, .5]);
  const delayed = player.notify(cue);
  await tick(0);
  await tick(4000);
  clips[1].currentTime = .25;
  clips[1].begin();
  await tick(0);
  assert.equal(fades.at(-1), 4.75);
  await tick(4749);
  assert.equal(clips[1].closed, undefined);
  await tick(1);
  await delayed;
  assert.equal(clips[1].closed, true);
  const cancelled = player.notify(cue);
  await tick(0);
  player.reconcile({ attention: { enabled: false } });
  await cancelled;
  clips[2].begin();
  await tick(10000);
  assert.equal(clips[2].closed, true);
  assert.deepEqual(started, ['warning', 'fallback']);
});

test('readiness retries only the latest report on this connection, without another gesture', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const context = { state: 'running' };
  globalThis.AudioContext = class { constructor() { return context; } };
  globalThis.window = new EventTarget();
  t.after(() => { delete globalThis.AudioContext; delete globalThis.window; });
  const requests = [];
  const player = createSounds({ api: async (_, method, body, { signal }) => {
    requests.push({ ...body, signal });
    if (body.channel === 'hung') return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    if (requests.length % 2) throw new Error('offline');
  } });
  const tick = async ms => { await Promise.resolve(); t.mock.timers.tick(ms); await Promise.resolve(); };
  player.listen('A');
  await tick(300);
  await tick(60000);
  assert.deepEqual(requests.map(r => r.ready), [true, true]);
  context.state = 'suspended';
  context.onstatechange();
  await tick(300);
  assert.deepEqual(requests.map(r => r.ready), [true, true, false, false]);
  context.state = 'running';
  context.onstatechange();
  await tick(10);
  player.listen('B');
  await tick(30000);
  assert.deepEqual(requests.map(r => r.channel), ['A', 'A', 'A', 'A', 'A', 'B']);
  assert.deepEqual(requests.map(r => r.seq), [1, 2, 3, 4, 5, 6]);
  player.listen('hung');
  await tick(5000);
  assert.equal(requests.at(-1).signal.aborted, true);
  await tick(300);
  assert.equal(requests.length, 8);
  player.listen(null);
  await tick(60000);
  assert.equal(requests.at(-1).signal.aborted, true);
  assert.equal(requests.length, 8);
});
