import test from 'node:test';
import assert from 'node:assert/strict';
import { join as pathJoin } from 'node:path';
import { initChat, openChat, join, send, statusOf } from '../../src/core/chat.mjs';
import { inbox, notify, read } from '../../src/core/delivery.mjs';
import { local, save } from '../../src/adapters/common.mjs';
import { dispatch, main } from '../../src/adapters/cli.mjs';
import { pendingWake, receiveWake } from '../../src/adapters/codex-wake.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

function fixture(limits = {}) {
  const root = scratch('codex-wake');
  initChat(root);
  let ctx = openChat(root);
  ctx.state.updateConfig(c => ({ ...c, limits }));
  ctx = openChat(root);
  join(ctx, { me: 'alice', session: 'sa' });
  join(ctx, { me: 'bob', session: 'sb' });
  const binding = { harness: 'codex', generation: 'g1', session: 'sb', mode: 'after-turn', enabled: true, pipe: 'test-only' };
  save(pathJoin(local(root, 'bob'), 'binding.json'), binding);
  const ask = (body, urgent = false) => send(ctx, { me: 'alice', to: ['bob'], thread: 'review', type: 'question', needsReply: true, urgent, body });
  const notice = () => notify(ctx, { me: 'bob', session: 'sb', inlineChars: 3000 });
  return { root, ctx, binding, ask, notice };
}

test('after-turn coalesces notices, reads current unread only, and acknowledges successful output', async () => {
  const { root, ctx, binding, ask, notice } = fixture();
  try {
    const queued = [];
    const deps = { queue: async (_, text) => { queued.push(text); return { state: 'queued' }; } };
    ask('already handled');
    const first = notice();
    assert.equal(first.inline, true);
    await dispatch(root, 'bob', binding, first, deps);
    const wake = pendingWake(root, 'bob', binding);
    assert.equal(statusOf(ctx, 'bob').unread, 1, 'queue acceptance is not a read');
    read(ctx, { me: 'bob', token: first.token }).commit();
    ask('new result');
    await dispatch(root, 'bob', binding, notice(), deps);
    assert.equal(queued.length, 1, 'manual reads and new arrivals cannot stack host queue items');
    assert.doesNotMatch(queued[0], /already handled|new result/);
    assert.match(queued[0], /adapter receive --as bob --wake w[0-9a-f]+/);
    const received = await main(['receive', '--chat', root, '--as', 'bob', '--wake', wake.token]);
    assert.equal(received.printed, 1);
    assert.match(received.text, /new result/);
    assert.doesNotMatch(received.text, /already handled/);
    assert.equal(statusOf(ctx, 'bob').unread, 1, 'failed stdout must leave messages unread');
    assert.equal(pendingWake(root, 'bob', binding).token, wake.token);
    received.afterWrite();
    assert.equal(statusOf(ctx, 'bob').unread, 0);
    assert.equal(pendingWake(root, 'bob', binding), null);
    assert.equal(receiveWake(root, 'bob', wake.token).printed, 0);
    ask('next turn');
    await dispatch(root, 'bob', binding, notice(), deps);
    const next = pendingWake(root, 'bob', binding);
    assert.notEqual(next.token, wake.token);
    assert.equal(queued.length, 2);
    assert.equal(receiveWake(root, 'bob', wake.token).printed, 0);
    assert.equal(pendingWake(root, 'bob', binding).token, next.token, 'old queue items cannot consume a new wake');
  } finally { cleanup(root); }
});

test('stale wake is a short no-op; bounded receive drains backlog without duplicate bodies', async () => {
  const { root, ctx, binding, ask, notice } = fixture({ batchMessages: 2, readOutputBytes: 650 });
  try {
    let queued = 0;
    const deps = { queue: async () => { queued++; return { state: 'queued' }; } };
    ask('manual read');
    const first = notice();
    await dispatch(root, 'bob', binding, first, deps);
    read(ctx, { me: 'bob', token: first.token }).commit();
    const stale = receiveWake(root, 'bob', pendingWake(root, 'bob', binding).token);
    assert.equal(stale.printed, 0);
    assert.doesNotMatch(stale.text, /manual read/);
    stale.afterWrite();
    assert.equal(pendingWake(root, 'bob', binding), null);
    for (let i = 0; i < 5; i++) ask(`item-${i} ${'я'.repeat(180)}`);
    await dispatch(root, 'bob', binding, notice(), deps);
    const token = pendingWake(root, 'bob', binding).token;
    const texts = [];
    for (let guard = 0; guard < 6; guard++) {
      const result = receiveWake(root, 'bob', guard === 0 ? token : null);
      texts.push(result.text);
      assert.doesNotMatch(result.text, /Повтори: .* read /, 'partial reads must continue through receive to release the wake');
      result.afterWrite();
      if (!result.more) break;
      assert.equal(pendingWake(root, 'bob', binding), null, 'each successful token receive frees the signal even with a tail');
    }
    assert.equal(statusOf(ctx, 'bob').unread, 0);
    for (let i = 0; i < 5; i++) assert.equal(texts.filter(t => t.includes(`item-${i}`)).length, 1);
    assert.equal(queued, 2);
    assert.equal(pendingWake(root, 'bob', binding), null);
  } finally { cleanup(root); }
});

test('urgent delivery bypasses pending wake; rebind rejects old tokens; immediate mode keeps inline', async () => {
  const { root, ctx, binding, ask, notice } = fixture();
  try {
    let queued = 0, immediate = 0;
    const deps = { queue: async () => { queued++; return {}; }, immediate: async () => { immediate++; return {}; } };
    ask('ordinary');
    await dispatch(root, 'bob', binding, notice(), deps);
    const old = pendingWake(root, 'bob', binding);
    ask('urgent', true);
    const urgent = notify(ctx, { me: 'bob', session: 'sb', boundary: 'tool', inlineChars: 3000 });
    await dispatch(root, 'bob', binding, urgent, deps);
    assert.equal(immediate, 1);
    assert.equal(queued, 1);
    assert.equal(statusOf(ctx, 'bob').unread, 1, 'only urgent inline body is marked');
    const next = { ...binding, generation: 'g2' };
    save(pathJoin(local(root, 'bob'), 'binding.json'), next);
    await dispatch(root, 'bob', next, { token: 'rebind', text: 'notice' }, deps);
    assert.equal(receiveWake(root, 'bob', old.token).printed, 0);
    assert.notEqual(pendingWake(root, 'bob', next).token, old.token);
    const batch = inbox(ctx, { me: 'bob', session: 'sb' });
    read(ctx, { me: 'bob', token: batch.token }).commit();
    ask('inline remains');
    await dispatch(root, 'bob', { ...next, mode: 'immediate' }, notice(), deps);
    assert.equal(immediate, 2);
    assert.equal(statusOf(ctx, 'bob').unread, 0);
  } finally { cleanup(root); }
});
