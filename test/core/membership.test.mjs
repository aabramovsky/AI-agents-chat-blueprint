import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { initChat, join, leave, send, snapshot, who } from '../../src/core/chat.mjs';
import { notify, wait } from '../../src/core/delivery.mjs';
import { owedTo } from '../../src/core/views.mjs';
import { scratch, cleanup } from './helpers.mjs';

function fixture(t) {
  const root = scratch('membership'); t.after(() => cleanup(root));
  return initChat(root);
}
const kind = value => error => error.kind === value;

test('sessions can leave and return: no automatic goodbye, removal, or lost outstanding request', t => {
  const ctx = fixture(t);
  join(ctx, { me: 'lead', session: 'editor' });
  join(ctx, { me: 'peer', session: 'outside', name: 'Ревьюер', roleText: 'Review' });
  send(ctx, { me: 'lead', to: ['peer'], thread: 'task', type: 'question', needsReply: true, body: 'Please review' });
  const head = ctx.store.head();
  leave(ctx, { me: 'peer', session: 'outside' });
  assert.equal(ctx.store.head(), head, 'leaving a session does not impersonate a goodbye');
  assert.ok(who(ctx).some(p => p.id === 'peer'));
  assert.deepEqual(owedTo('lead', snapshot(ctx).index)[0].waitingFor, ['peer']);
  send(ctx, { me: 'lead', to: ['peer'], thread: 'task', type: 'note', body: 'For later' });
  const returned = join(ctx, { me: 'peer', session: 'another-window' });
  assert.equal(returned.name, 'Ревьюер'); assert.equal(returned.role, 'Review');
  assert.equal(returned.unread, 2);
  assert.throws(() => join(ctx, { me: 'peer', session: 'competing-window' }), kind('occupied'));
});

test('membership: cards can wait for the next input without displacing an inline message', async t => {
  const ctx = fixture(t);
  join(ctx, { me: 'lead', session: 'editor' });
  join(ctx, { me: 'guest', session: 's', roleText: 'Long role '.repeat(600) });
  send(ctx, { me: 'guest', to: ['lead'], thread: 'general', type: 'note', body: 'Hello there' });
  const result = notify(ctx, { me: 'lead', session: 'editor', boundary: 'idle', inform: true, excludeCards: true, inlineChars: 3000 });
  assert.equal(result.inline, true); assert.equal(result.count, 1);
  assert.match(result.text, /Hello there/); assert.doesNotMatch(result.text, /Long role/);
  send(ctx, { me: 'lead', to: ['guest'], thread: 'general', type: 'note', body: 'For information' });
  const waking = await wait(ctx, { me: 'guest', session: 's', inform: true, timeoutMs: 1000, pollMs: 20 });
  assert.equal(waking.wake, true);
});

test('membership: competing first joins cannot both acquire the same local id', async t => {
  const ctx = fixture(t);
  const source = `import {openChat,join} from ${JSON.stringify(new URL('../../src/core/chat.mjs', import.meta.url).href)};
    try { join(openChat(process.argv[1]), {me:'guest',session:process.argv[2]}); console.log('joined'); }
    catch(e) { console.log(e.kind); process.exitCode=4; }`;
  const run = sid => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, ctx.root, sid], { windowsHide: true });
    let output = ''; child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { output += data; });
    child.on('error', reject); child.on('close', code => resolve({ code, output }));
  });
  const results = await Promise.all([run('one'), run('two')]);
  assert.equal(results.filter(r => r.code === 0).length, 1, JSON.stringify(results));
  assert.match(results.find(r => r.code !== 0).output, /occupied/);
});
