import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { scratch, cleanup, message } from './helpers.mjs';
import { initChat, openChat, join, send, reply, snapshot, unreadOf, who, statusOf } from '../../src/core/chat.mjs';
import { inbox, read, notify } from '../../src/core/delivery.mjs';
import { activateBinding, registerIdentities, bridgeHead, exportBridgeRecords, importBridgeRecord } from '../../src/core/bridge.mjs';
import { readBinding } from '../../src/core/identity.mjs';

function pair(a, b) {
  const conversationId = randomUUID(), aid = randomUUID(), bid = randomUUID();
  activateBinding(a, { conversationId, installationId: aid, address: 'win', peers: [{ installationId: bid, address: 'mac' }] });
  activateBinding(b, { conversationId, installationId: bid, address: 'mac', peers: [{ installationId: aid, address: 'win' }] });
  const exchange = () => {
    registerIdentities(a, { installationId: bid, registrations: bridgeHead(b).registrations });
    registerIdentities(b, { installationId: aid, registrations: bridgeHead(a).registrations });
    for (const record of exportBridgeRecords(a)) importBridgeRecord(b, record, aid);
    for (const record of exportBridgeRecords(b)) importBridgeRecord(a, record, bid);
  };
  exchange(); return { aid, bid, exchange };
}
test('same string in local and shared domains never routes to the local namesake', () => {
  const dir = scratch('bridge-identities');
  try {
    const a = initChat(path.join(dir, 'a')), b = initChat(path.join(dir, 'b'));
    join(a, { me: 'author', session: 'a' });
    join(a, { me: 'mac-coordinator', session: 'local' });
    join(b, { me: 'coordinator', session: 'remote' });
    const before = structuredClone(a.state.participant('mac-coordinator'));
    const old = send(a, { me: 'author', to: ['mac-coordinator'], thread: 'old', body: 'local debt', needsReply: true });
    const oldBytes = a.store.readMessageBytes(old.id);
    const { exchange, aid } = pair(a, b);
    assert.deepEqual(a.state.participant('mac-coordinator'), before);
    assert.deepEqual(a.store.readMessageBytes(old.id), oldBytes);
    assert.equal(statusOf(a, 'mac-coordinator').owed_by_me, 1);
    const roster = who(a);
    assert.equal(roster.find(row => row.id === 'mac-coordinator').localAgentId, null);
    assert.equal(roster.find(row => row.id === 'mac-coordinator').local_session, null);
    assert.equal(roster.find(row => row.id === 'win-mac-coordinator').local_session.sid, 'local');
    const sent = send(a, { me: 'author', to: ['mac-coordinator'], thread: 'shared', body: 'remote request', needsReply: true });
    exchange();
    const local = unreadOf(a, snapshot(a), 'mac-coordinator', a.state.participant('mac-coordinator'));
    assert.ok(local.some(m => m.id === old.id)); assert.ok(!local.some(m => m.id === sent.id));
    const remote = inbox(b, { me: 'coordinator', peek: true });
    assert.ok(remote.messages.some(m => m.id === sent.id)); assert.ok(!remote.messages.some(m => m.id === old.id));
    const answer = reply(b, { me: 'coordinator', ref: sent.id, body: 'remote answer' });
    exchange();
    assert.equal(snapshot(a).index.byId.get(answer.id).fields.to[0], 'win-author');
    const rendered = read(a, { me: 'mac-coordinator', id: old.id });
    assert.match(rendered.text, /to: win-mac-coordinator/);
    assert.throws(() => send(a, { me: 'author', to: ['author'], thread: 'bad', body: 'bare' }), /unknown participant/);
    const record = exportBridgeRecords(a).find(r => r.id === sent.id);
    assert.equal(importBridgeRecord(b, record, aid).duplicate, true);
    assert.throws(() => importBridgeRecord(b, { ...record, bytes: Buffer.from('different') }, aid));
    assert.equal(notify(b, { me: 'coordinator', excludeCards: true, inform: false }).notify, true);
  } finally { cleanup(dir); }
});

test('activation resumes after publication and preserves boundary; old drafts cannot become shared records', () => {
  const dir = scratch('bridge-cutover');
  try {
    const ctx = initChat(dir); join(ctx, { me: 'coordinator', session: 's' });
    const oldHead = ctx.store.head();
    const publish = ctx.store.publish.bind(ctx.store); let calls = 0;
    ctx.store.publish = value => { const result = publish(value); if (++calls === 1) throw new Error('power lost'); return result; };
    assert.throws(() => activateBinding(ctx, { conversationId: randomUUID(), installationId: randomUUID(), address: 'win' }), /power lost/);
    const reopened = openChat(dir), binding = readBinding(dir);
    assert.equal(binding.state, 'active'); assert.equal(binding.boundaryCommit, oldHead);
    assert.equal(reopened.state.participant('coordinator').session.sid, 's');
    const forgedDraft = message({ from: 'win-coordinator', to: ['win-coordinator'] });
    assert.throws(() => reopened.store.publish(forgedDraft), /подготовлено до соединения/);
    assert.throws(() => reopened.store.integrate(oldHead), /disabled/);
    const historyCount = reopened.store.listMessages().length;
    openChat(dir); assert.equal(reopened.store.listMessages().length, historyCount);
    assert.equal(notify(reopened, { me: 'coordinator', inform: true, excludeCards: true }).notify, false);
  } finally { cleanup(dir); }
});
