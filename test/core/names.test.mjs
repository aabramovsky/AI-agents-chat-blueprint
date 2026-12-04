import test from 'node:test';
import assert from 'node:assert/strict';
import { initChat, join, leave, who } from '../../src/core/chat.mjs';
import { scratch, cleanup } from './helpers.mjs';

test('participant names are Unicode display labels, independent of delivery IDs and role text', t => {
  const root = scratch('names'); t.after(() => cleanup(root));
  const ctx = initChat(root), name = 'Агент 1 «ревью» "A" $x';
  join(ctx, { me: 'peer-1', session: 'outside', name, roleText: 'Review the architecture' });
  assert.equal(who(ctx)[0].name, name);
  assert.equal(who(ctx)[0].id, 'peer-1');
  const renamed = join(ctx, { me: 'peer-1', session: 'outside', name: 'Саша' });
  assert.equal(renamed.role, 'Review the architecture');
  leave(ctx, { me: 'peer-1', session: 'outside' });
  const resumed = join(ctx, { me: 'peer-1', session: 'outside' });
  assert.equal(resumed.name, 'Саша');
  assert.equal(resumed.role, 'Review the architecture');
  assert.equal(who(ctx)[0].name, 'Саша');
  assert.throws(() => join(ctx, { me: 'bad', name: 'Name\nfrom: other' }), /one line/);
  assert.equal(ctx.state.participant('bad'), null);
});
