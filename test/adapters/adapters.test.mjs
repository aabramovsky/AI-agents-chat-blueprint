import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { local, save, load } from '../../src/adapters/common.mjs';
import { hook, installHooks, uninstallHooks, chatPermissions } from '../../src/adapters/hooks.mjs';
import { deliver } from '../../src/adapters/cli.mjs';
import { enqueue, QueueError } from '../../src/adapters/codex-queue.mjs';

const scratch = process.env.ACHAT_TEST_TMP ?? tmpdir();
function fixture() {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'achat-adapter-'));
  const dir = local(root, 'alice');
  save(join(dir, 'binding.json'), { harness: 'claude', session: 's1', enabled: true, mode: 'after-turn' });
  return { root, dir };
}

test('Stop scope, chain cap across tool calls, new completed chain reset, failure allows stop', () => {
  const { root, dir } = fixture(); let calls = 0;
  const invoke = () => ({ notify: true, text: 'read batch', token: `t${++calls}` });
  assert.equal(hook(root, 'alice', { session_id: 'other', hook_event_name: 'Stop' }, { invoke }), null);
  const event = name => ({ session_id: 's1', hook_event_name: name });
  hook(root, 'alice', event('UserPromptSubmit'), { invoke });
  for (let i = 0; i < 3; i++) {
    assert.equal(hook(root, 'alice', event('Stop'), { invoke }).decision, 'block');
    hook(root, 'alice', event('PostToolUse'), { invoke: () => ({ notify: false }) });
  }
  assert.equal(hook(root, 'alice', event('Stop'), { invoke }), null);
  hook(root, 'alice', event('UserPromptSubmit'), { invoke });
  assert.equal(hook(root, 'alice', event('Stop'), { invoke }).decision, 'block');
  assert.equal(hook(root, 'alice', event('Stop'), { invoke: () => { throw new Error('runtime failed'); } }), null);
  assert.equal(load(join(dir, 'hook.json')).continuations, 1);
});

test('hook installer is idempotent and uninstall preserves unrelated settings and hooks', () => {
  const { root } = fixture(); const project = join(root, 'project');
  const settings = join(project, '.claude', 'settings.local.json');
  const own = { command: 'original', type: 'command' };
  save(settings, { permissions: { allow: ['Read'] }, hooks: { Stop: [{ hooks: [own] }] } });
  installHooks(root, 'alice', project); installHooks(root, 'alice', project);
  assert.equal(load(settings).hooks.Stop.length, 2);
  assert.deepEqual(load(settings).permissions.allow, ['Read', ...chatPermissions(root)]);
  assert.equal(uninstallHooks(root, 'alice').removed, 5);
  assert.deepEqual(load(settings).hooks.Stop, [{ hooks: [own] }]);
  assert.deepEqual(load(settings).permissions, { allow: ['Read'] });
});

test('chat permissions preserve existing rules and remain while another participant uses them', () => {
  const { root } = fixture(); const project = join(root, 'project');
  const settings = join(project, '.claude', 'settings.local.json');
  const existing = { allow: [chatPermissions(root)[0]], ask: ['PowerShell(Remove-Item *)'], deny: ['Read(./secret)'] };
  save(settings, { permissions: existing });
  save(join(local(root, 'bob'), 'binding.json'), { harness: 'claude', session: 's2' });
  installHooks(root, 'alice', project); installHooks(root, 'bob', project);
  uninstallHooks(root, 'alice');
  assert.deepEqual(load(settings).permissions.allow, chatPermissions(root));
  uninstallHooks(root, 'bob');
  assert.deepEqual(load(settings).permissions, existing);
  assert.equal(chatPermissions(root, 'linux').some(rule => rule === 'Bash(*)'), false);
});

test('durable unknown is never retried, accepted enqueue deduplicated, urgent routes immediate', async () => {
  const { root } = fixture(); const binding = { harness: 'codex', generation: 'g1', session: 's1', mode: 'after-turn', pipe: 'test-only' };
  let attempts = 0;
  const queue = async () => { attempts++; throw new QueueError('response lost', 'unknown'); };
  const notice = { token: 't1', text: 'read t1', urgent: 0 };
  assert.equal((await deliver(root, 'alice', binding, notice, { queue })).state, 'unknown');
  await deliver(root, 'alice', binding, notice, { queue }); assert.equal(attempts, 1);
  let immediates = 0;
  const immediate = async () => { immediates++; return { success: true }; };
  const urgent = { token: 't2', text: 'urgent', urgent: 1 };
  assert.equal((await deliver(root, 'alice', binding, urgent, { queue, immediate })).state, 'accepted');
  await deliver(root, 'alice', binding, urgent, { queue, immediate }); assert.equal(immediates, 1);
  const files = readdirSync(join(local(root, 'alice'), 'outbox'));
  assert.equal(files.length, 2);
});

test('inline bodies are acknowledged only after accepted delivery or hook output', async () => {
  const { root } = fixture();
  const binding = { harness: 'codex', generation: 'inline', session: 's1', mode: 'after-turn' };
  let marks = 0;
  const acknowledgeInline = () => { marks++; };
  const pending = { token: 'pending', text: 'whole body', inline: true };
  await deliver(root, 'alice', binding, pending, { acknowledgeInline, queue: async () => { throw new QueueError('offline', 'not_sent'); } });
  await deliver(root, 'alice', binding, { ...pending, token: 'unknown' }, { acknowledgeInline, queue: async () => { throw new QueueError('timeout', 'unknown'); } });
  assert.equal(marks, 0);
  const accepted = { ...pending, token: 'accepted' };
  await deliver(root, 'alice', binding, accepted, { acknowledgeInline, queue: async () => ({ state: 'queued' }) });
  await deliver(root, 'alice', binding, accepted, { acknowledgeInline, queue: async () => { throw new Error('must not resend'); } });
  assert.equal(marks, 1);
  const output = hook(root, 'alice', { session_id: 's1', hook_event_name: 'Stop' }, {
    invoke: () => ({ ...accepted, notify: true }), acknowledgeInline,
  });
  assert.equal(marks, 1, 'preparing hook JSON is not delivery');
  assert.deepEqual(JSON.parse(JSON.stringify(output)), { decision: 'block', reason: 'whole body' });
  output.afterWrite();
  assert.equal(marks, 2);
});

test('interrupted sending is unknown on restart, before any new send', async () => {
  const { root } = fixture(); const binding = { harness: 'codex', generation: 'g', session: 's', mode: 'after-turn' };
  const notice = { token: 't', text: 'read', urgent: 0 };
  await deliver(root, 'alice', binding, notice, { queue: async () => { throw new QueueError('missing executable', 'not_sent'); } });
  const dir = join(local(root, 'alice'), 'outbox'), file = join(dir, readdirSync(dir)[0]);
  const rec = load(file); rec.state = 'sending'; save(file, rec);
  let sent = false;
  const got = await deliver(root, 'alice', binding, notice, { queue: async () => { sent = true; } });
  assert.equal(got.state, 'unknown'); assert.equal(sent, false);
});

test('queue adapter sends explicit argv, recognizes receipt and treats timeout as unknown', async () => {
  let args;
  function fakeSpawn(exe, argv) {
    args = argv; const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
    queueMicrotask(() => { child.stdout.emit('data', 'Queued message 11111111-1111-4111-8111-111111111111\n'); child.emit('close', 0); });
    return child;
  }
  const receipt = await enqueue({ cli: 'C:/path with spaces/codex.exe', threadId: 'thread' }, 'text with "quotes" and $()', { spawnProcess: fakeSpawn });
  assert.equal(receipt.state, 'queued'); assert.equal(args[4], 'text with "quotes" and $()');
  await assert.rejects(enqueue({ cli: 'codex', threadId: 'thread' }, 'x', { timeout: 5, spawnProcess: () => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {}; return child;
  } }), error => error.outcome === 'unknown');
});
