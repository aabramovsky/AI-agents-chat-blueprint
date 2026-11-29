import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join as pathJoin } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { initChat, openChat, join, send } from '../../src/core/chat.mjs';
import { inbox, read } from '../../src/core/delivery.mjs';
import { local, save, load } from '../../src/adapters/common.mjs';
import { deliver, resume } from '../../src/adapters/cli.mjs';
import { QueueError } from '../../src/adapters/codex-queue.mjs';
import { pendingWake } from '../../src/adapters/codex-wake.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const CLI = fileURLToPath(new URL('../../src/adapters/cli.mjs', import.meta.url));
function fixture(limits = {}) {
  const root = scratch('watcher');
  initChat(root);
  let ctx = openChat(root);
  ctx.state.updateConfig(c => ({ ...c, limits }));
  ctx = openChat(root);
  join(ctx, { me: 'alice', session: 'sa' });
  join(ctx, { me: 'bob', session: 'sb' });
  const binding = { harness: 'codex', generation: 'g', session: 'sb', threadId: 'sb', mode: 'after-turn', enabled: true, cli: process.execPath };
  const dir = local(root, 'bob');
  save(pathJoin(dir, 'binding.json'), binding);
  // Real watcher and enqueue subprocess, controlled host. Node interprets this
  // file as its "queue" entry point; no Desktop session or queue is touched.
  writeFileSync(pathJoin(root, 'queue'), `const fs=require('node:fs');
if (fs.existsSync('fail')) process.exit(1);
fs.appendFileSync('queued.jsonl', JSON.stringify(process.argv.slice(2))+'\\n');
console.log('Queued message 00000000-0000-4000-8000-000000000000');\n`);
  const run = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args, '--chat', root, '--as', 'bob'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    assert.equal(r.status, 0, r.stderr + r.stdout); return r.stdout;
  };
  const records = () => readdirSync(pathJoin(dir, 'outbox')).filter(n => n.endsWith('.json')).map(n => ({ file: pathJoin(dir, 'outbox', n), ...load(pathJoin(dir, 'outbox', n)) }));
  const queued = () => existsSync(pathJoin(root, 'queued.jsonl')) ? readFileSync(pathJoin(root, 'queued.jsonl'), 'utf8').trim().split('\n').length : 0;
  const ask = body => send(ctx, { me: 'alice', to: ['bob'], thread: 'review', type: 'question', needsReply: true, body });
  return { root, ctx, binding, run, records, queued, ask };
}

test('real watcher retries unconfirmed wake with backoff, coalesces arrivals and prints readable receive output', async () => {
  const { root, ctx, binding, run, records, queued, ask } = fixture();
  try {
    writeFileSync(pathJoin(root, 'fail'), '1');
    ask('manual first');
    run('watch', '--once');
    const first = records()[0];
    assert.equal(first.state, 'pending');
    assert.equal(first.outcome, 'unknown');
    assert.equal(first.attempts, 1);
    run('watch', '--once');
    assert.equal(records()[0].attempts, 1, 'polling does not bypass the retry delay');
    save(first.file, { ...first, nextAttempt: new Date(0).toISOString() });
    run('watch', '--once');
    const second = records()[0];
    assert.equal(second.attempts, 2);
    assert.ok(Date.parse(second.nextAttempt) - Date.parse(second.started) >= 59000);
    const { unlinkSync } = await import('node:fs'); unlinkSync(pathJoin(root, 'fail'));
    save(second.file, { ...second, nextAttempt: new Date(0).toISOString() });
    run('watch', '--once');
    assert.equal(queued(), 1);
    assert.equal(records()[0].state, 'accepted');
    const batch = inbox(ctx, { me: 'bob', session: 'sb' });
    read(ctx, { me: 'bob', token: batch.token }).commit();
    const body = 'New line\nC:\\work\\repo\n```js\nconst value = "quoted";\n```';
    ask(body); run('watch', '--once');
    assert.equal(queued(), 1, 'manual read plus new arrival retains the original signal');
    const wake = pendingWake(root, 'bob', binding);
    const back = await resume({ chat: root, harness: 'codex' }, {
      env: { CODEX_THREAD_ID: 'sb', CODEX_APP_RUNTIME_CLI_PATH: process.execPath },
      queueCheck: async () => {}, startWatcher: () => ({ test: true }),
    });
    assert.equal(back.pendingWake, wake.token);
    assert.equal(back.unread, 1);
    assert.ok(back.receive.endsWith(`--wake ${wake.token}`));
    const text = run('receive', '--wake', wake.token);
    assert.ok(text.includes(body), 'plain stdout preserves newlines, quotes, paths and code blocks');
    assert.doesNotMatch(text, /manual first/);
    assert.equal(pendingWake(root, 'bob', binding), null);
    assert.equal(JSON.parse(run('receive', '--wake', wake.token, '--json')).printed, 0);
  } finally { cleanup(root); }
});

test('real watcher offers the tail after one bounded receive and cancels consumed retry records', () => {
  const { root, binding, run, records, queued, ask } = fixture({ batchMessages: 2 });
  try {
    for (let i = 0; i < 3; i++) ask(`item-${i}`);
    run('watch', '--once');
    const first = pendingWake(root, 'bob', binding);
    const received = JSON.parse(run('receive', '--wake', first.token, '--json'));
    assert.equal(received.printed, 2); assert.equal(received.more, 1);
    assert.equal(pendingWake(root, 'bob', binding), null);
    run('watch', '--once');
    assert.equal(queued(), 2, 'tail is offered even if the agent stops after the first batch');
    const second = pendingWake(root, 'bob', binding);
    assert.equal(JSON.parse(run('receive', '--json')).printed, 1);
    assert.equal(pendingWake(root, 'bob', binding).token, second.token, 'tokenless continuation cannot consume a queued signal');
    ask('later'); run('watch', '--once');
    assert.equal(queued(), 2);
    assert.equal(JSON.parse(run('receive', '--wake', first.token, '--json')).printed, 0);
    assert.equal(pendingWake(root, 'bob', binding).token, second.token);
    assert.equal(JSON.parse(run('receive', '--wake', second.token, '--json')).printed, 1);
    const consumed = records().find(r => r.token === first.token);
    save(consumed.file, { ...consumed, state: 'pending', nextAttempt: new Date(0).toISOString() });
    run('watch', '--once');
    assert.equal(queued(), 2);
    assert.equal(records().find(r => r.token === first.token).state, 'cancelled');
    ask('without pending signal');
    assert.equal(JSON.parse(run('receive', '--json')).printed, 1, 'manual continuation works without a pending wake');
  } finally { cleanup(root); }
});

test('rejected and interrupted wakes remain retryable; accepted wakes are not retried by age', async () => {
  const { root, binding, records } = fixture();
  try {
    const notice = { token: 'test-wake', wake: true, text: 'check current unread' };
    const first = await deliver(root, 'bob', binding, notice, { queue: async () => { throw new QueueError('rejected', 'rejected'); } });
    assert.equal(first.state, 'pending');
    const saved = records()[0];
    save(saved.file, { ...saved, state: 'sending' });
    const interrupted = await deliver(root, 'bob', binding, notice);
    assert.equal(interrupted.state, 'pending');
    save(saved.file, { ...interrupted, nextAttempt: new Date(0).toISOString() });
    let calls = 0;
    const queue = async () => { calls++; return {}; };
    await deliver(root, 'bob', binding, notice, { queue });
    await deliver(root, 'bob', binding, notice, { queue });
    assert.equal(calls, 1);
  } finally { cleanup(root); }
});

test('continuous watcher notices a consumed wake without a new store message', async () => {
  const { root, binding, run, queued, ask } = fixture({ batchMessages: 2 });
  let child;
  const until = async predicate => {
    const end = Date.now() + 20000;
    while (!predicate()) {
      assert.ok(Date.now() < end, 'watcher did not react before its 30s periodic fallback');
      await new Promise(r => setTimeout(r, 100));
    }
  };
  try {
    for (let i = 0; i < 3; i++) ask(`continuous-${i}`);
    child = spawn(process.execPath, [CLI, 'watch', '--chat', root, '--as', 'bob', '--interval', '5000'], {
      cwd: root, windowsHide: true, stdio: 'ignore',
    });
    await until(() => queued() === 1);
    const wake = pendingWake(root, 'bob', binding);
    assert.equal(JSON.parse(run('receive', '--wake', wake.token, '--json')).printed, 2);
    await until(() => queued() === 2);
    const next = pendingWake(root, 'bob', binding);
    assert.notEqual(next.token, wake.token);
    assert.equal(JSON.parse(run('receive', '--wake', next.token, '--json')).printed, 1);
    save(pathJoin(local(root, 'bob'), 'binding.json'), { ...binding, enabled: false });
    await until(() => child.exitCode !== null);
    assert.equal(queued(), 2);
  } finally {
    if (child && child.exitCode === null) {
      const closed = new Promise(r => child.once('close', r)); child.kill(); await closed;
    }
    cleanup(root);
  }
});
