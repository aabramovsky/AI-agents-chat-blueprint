import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { connect, resume, dispatch } from '../../src/adapters/cli.mjs';
import { local, load } from '../../src/adapters/common.mjs';
import { initChat, join, send, leave, openChat, who } from '../../src/core/chat.mjs';
import { notify } from '../../src/core/delivery.mjs';
import { pendingWake, receiveWake } from '../../src/adapters/codex-wake.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

function fixture(t) {
  const root = scratch('guest-adapter'); t.after(() => cleanup(root));
  const ctx = initChat(root); join(ctx, { me: 'lead', session: 'lead' });
  return { root, ctx };
}
test('Claude guest connect/resume never asks for or installs project hooks, preserves inform, and reconnects with its name', async t => {
  const { root, ctx } = fixture(t), deps = { env: { CLAUDE_CODE_SESSION_ID: 'external' } };
  const name = `Агент 1 O'Neil "$x"`;
  const result = await connect({ chat: root, as: 'guest', harness: 'claude', guest: true, inform: true, 'name-base64': Buffer.from(name).toString('base64'), project: root }, deps);
  assert.equal(who(ctx).find(p => p.id === 'guest').name, name);
  assert.equal(result.nextStep, undefined); assert.equal(result.instructions, null);
  assert.match(result.wait, /--inform/);
  const again = await resume({ chat: root, as: 'guest' }, deps);
  assert.equal(again.nextStep, undefined); assert.equal(again.hooks, undefined);
  assert.equal(existsSync(path.join(root, 'CLAUDE.md')), false);
  assert.equal(existsSync(path.join(root, '.claude/settings.local.json')), false);
  leave(ctx, { me: 'guest', session: 'external' });
  const restored = await connect({ chat: root, as: 'guest', harness: 'claude', guest: true }, deps);
  assert.equal(restored.participant, 'guest');
});

test('an editor store makes external connect a guest even when the flag is omitted', async t => {
  const { root, ctx } = fixture(t);
  ctx.state.updateConfig(c => ({ ...c, editorManaged: true }));
  const result = await connect({ chat: root, as: 'outside', harness: 'claude', project: root }, { env: { CLAUDE_CODE_SESSION_ID: 'outside' } });
  assert.equal(result.nextStep, undefined); assert.equal(result.instructions, null);
  assert.equal(load(path.join(local(root, 'outside'), 'binding.json')).guest, true);
  assert.equal(existsSync(path.join(root, 'CLAUDE.md')), false);
});
test('terminal Codex queues an info wake without Desktop IPC; only receive acknowledges messages', async t => {
  const { root, ctx } = fixture(t);
  await connect({ chat: root, as: 'guest', harness: 'codex', guest: true, inform: true, cli: '/mock/codex' },
    { env: { CODEX_THREAD_ID: 'external-thread' }, queueCheck: async () => {} });
  const binding = load(path.join(local(root, 'guest'), 'binding.json'));
  assert.equal(binding.pipe, null); assert.equal(binding.mode, 'after-turn');
  const note = send(ctx, { me: 'lead', to: ['guest'], thread: 'hello', type: 'note', body: 'Information only' });
  const notice = notify(ctx, { me: 'guest', session: 'external-thread', inform: binding.inform });
  assert.equal(notice.notify, true);
  let queued = '';
  await dispatch(root, 'guest', binding, notice, { queue: async (_, text) => { queued = text; return { state: 'queued' }; } });
  assert.match(queued, /adapter receive/); assert.equal(openChat(root).state.participant('guest').read[note.id], undefined);
  const wake = pendingWake(root, 'guest', binding);
  const received = receiveWake(root, 'guest', wake.token);
  assert.match(received.text, /Information only/); received.afterWrite();
  assert.ok(openChat(root).state.participant('guest').read[note.id]);
});
test('unsupported terminal CLI is refused before joining; manual fallback is explicit and never starts a watcher', async t => {
  const { root, ctx } = fixture(t), cli = path.join(root, 'old-cli.mjs');
  writeFileSync(cli, 'console.log("Generic CLI help, no queue support");');
  const opts = { chat: root, as: 'guest', harness: 'codex', guest: true, cli };
  const deps = { env: { CODEX_THREAD_ID: 'external-thread' } };
  await assert.rejects(connect(opts, deps), /does not support queue/);
  assert.equal(ctx.state.participant('guest'), null);
  const manual = await connect({ ...opts, mode: 'manual' }, deps);
  assert.match(manual.delivery, /no automatic/); assert.equal(manual.watcher, null);
  await assert.rejects(connect({ ...opts, mode: 'manual', start: true }, deps), /does not start/);
});
