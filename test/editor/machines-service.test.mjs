import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync, readFileSync, renameSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { openManager } from '../../src/editor/manager.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { createMachineService } from '../../src/editor/machines/service.mjs';
import { createTelegramBridge } from '../../src/editor/telegram/bridge.mjs';
import { createFakeTelegram, OWNER } from './machines-fake-telegram.mjs';
import { fromText, peekFrame } from '../../src/editor/machines/wire.mjs';
import { openChat, send, join, snapshot } from '../../src/core/chat.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

function secrets() {
  const values = new Map();
  return file => ({ load: async () => values.get(file) ?? null, save: async v => { values.set(file, v); }, clear: async () => { values.delete(file); } });
}
async function until(fn, label) {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) { if (await fn()) return; await new Promise(r => setTimeout(r, 100)); }
  throw new Error(`timeout: ${label}`);
}
const team = [{ id: 'coordinator', name: 'Координатор', provider: 'fake', model: 'small', effort: null, prompt: '', coordinator: true }];

test('two independent Managers pair, link old chats, exchange stored records and mirror a team once', { timeout: 900000 }, async t => {
  const root = scratch('machine-service'), bots = [{ id: 820001, username: 'first_machine_bot' }, { id: 820002, username: 'second_machine_bot' }];
  const tg = createFakeTelegram({ bots }), instances = [];
  let droppedReady = false;
  const lossyFetch = async (url, init) => {
    if (!droppedReady && String(url).endsWith('/sendMessage')) {
      const params = JSON.parse(init.body), bytes = fromText(params.text);
      if (bytes && peekFrame(bytes).kind === 'ready') {
        droppedReady = true;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 900000 } }), { status: 200 });
      }
    }
    return tg.fetch(url, init);
  };
  t.after(async () => { for (const m of instances) { await m.bridge.close(); await m.service.close(); await m.manager.close({ stopAgents: true }); } cleanup(root); });
  async function machine(index, address) {
    const home = path.join(root, address), code = path.join(root, `${address}-code`); mkdirSync(code);
    const manager = await openManager({ home, drivers: { fake: fakeDriver({ step: 1 }) }, pollMs: 50 });
    let bridge;
    const service = createMachineService({ home, manager, bot: () => bots[index], refresh: () => bridge.refreshPeer(),
      registryOptions: { secretStoreFactory: secrets() }, transportOptions: { limits: { spacingMs: 0 } } });
    const token = tg.token(bots[index].id);
    bridge = createTelegramBridge({ home, manager, peerHandler: service.peerHandler,
      options: { apiBase: tg.apiBase, fetch: lossyFetch, pollSeconds: 1,
        secretStore: { describe: () => ({ stored: true, canStore: true }), load: async () => token },
        outbox: { groupIntervalMs: 10, privateIntervalMs: 10 } } });
    const m = { home, manager, service, bridge }; instances.push(m);
    await service.execute('machine.configure', { address, displayName: address });
    await bridge.configure({ enabled: true, ownerId: OWNER, machineName: address }); await bridge.start();
    await until(() => bridge.status().state === 'online', 'bot online');
    m.project = await manager.saveProject({ name: 'Test project', paths: [code] });
    m.chat = await manager.createChat({ projectId: m.project.id, name: 'Bug', agents: team });
    const ctx = openChat(manager.chat(m.chat.id).store); join(ctx, { me: 'coordinator', session: 'external-old' });
    m.old = send(ctx, { me: 'coordinator', to: ['coordinator'], thread: 'old', body: `private ${address}` });
    return m;
  }
  const a = await machine(0, 'win'), b = await machine(1, 'lin');
  const invite = await a.service.execute('machine.invite');
  const accepted = await b.service.execute('machine.accept', { invitation: invite.text }), pairId = accepted.pairId;
  await until(() => a.service.status().peers[0]?.state === 'ready' && b.service.status().peers[0]?.state === 'ready', 'pair');
  assert.equal(droppedReady, true, 'a lost ready reply is recovered automatically');
  const hellos = tg.sent.filter(s => s.method === 'sendMessage').map(s => fromText(s.params.text)).filter(Boolean).map(peekFrame).filter(h => h.kind === 'hello');
  assert.ok(hellos.length >= 2); assert.equal(new Set(hellos.map(h => h.packetId)).size, 1);
  assert.equal(tg.pollers(bots[0].id), 1); assert.equal(tg.pollers(bots[1].id), 1);
  const bind = await a.service.execute('machine.remote', { pairId, operation: 'project.bind', args: { projectId: b.project.id, remoteProjectId: a.project.id } });
  await until(() => a.service.status().operations.find(o => o.operationId === bind.operationId)?.state === 'done', 'project binding');
  const catalog = await a.service.execute('machine.remote', { pairId, operation: 'catalog' });
  await until(() => a.service.status().operations.find(o => o.operationId === catalog.operationId)?.state === 'done', 'project binding in catalog');
  assert.deepEqual(a.service.status().operations.find(o => o.operationId === catalog.operationId).result.projectBindings,
    [{ projectId: b.project.id, remoteProjectId: a.project.id }]);
  const remoteModes = a.service.status().operations.find(o => o.operationId === catalog.operationId).result.providers.find(p => p.id === 'fake').permissionOptions;
  assert.deepEqual(remoteModes.map(option => Object.keys(option)), remoteModes.map(() => ['value', 'label', 'legacy', 'disabled', 'reason']),
    'a neighbour reads the permission modes in their former form, without catalog keys of this installation');
  assert.equal(remoteModes.find(option => option.value === 'full').label, 'Полный доступ');
  await a.service.execute('bridge.link', { pairId, chatId: a.chat.id, remoteChatId: b.chat.id });
  await until(() => [a, b].every(m => m.service.status().links[0]?.state === 'active'), 'activation');
  const ctxA = openChat(a.manager.chat(a.chat.id).store), ctxB = openChat(b.manager.chat(b.chat.id).store);
  await until(() => [a, b].every(m => {
    const state = m.service.status().links[0]; return state?.ack?.seq >= 2;
  }), 'cards exchanged');
  assert.equal(ctxA.store.readMessageBytes(b.old.id), null); assert.equal(ctxB.store.readMessageBytes(a.old.id), null);
  const message = send(ctxA, { me: 'coordinator', to: ['lin-coordinator'], thread: 'fix', body: 'Check the fix' });
  await until(() => b.service.status().links[0]?.ack?.seq >= 2 && a.service.status().links[0]?.ack?.seq >= 3, 'message stored and acknowledged');
  assert.deepEqual(ctxB.store.readMessageBytes(message.id), ctxA.store.readMessageBytes(message.id));
  assert.equal(snapshot(ctxB).index.byId.get(message.id).fields.to[0], 'lin-coordinator');
  assert.equal(a.manager.chat(a.chat.id).agents[0].session, null); assert.equal(b.manager.chat(b.chat.id).agents[0].session, null);

  const operationId = randomUUID(), args = { pairId, chatId: a.chat.id, remoteProjectId: b.project.id, operationId, name: 'Mirror' };
  await a.service.execute('bridge.mirror.apply', args);
  await until(() => a.service.status().operations.find(o => o.operationId === operationId)?.state !== 'pending', 'mirror');
  const result = a.service.status().operations.find(o => o.operationId === operationId);
  assert.equal(result.state, 'done', JSON.stringify(result)); assert.equal(result.result.applied, true, JSON.stringify(result));
  const mirror = b.manager.chat(result.result.chatId);
  assert.equal(mirror.agents[0].permissions, 'ask'); assert.equal(mirror.agents[0].session, null);
  assert.equal(mirror.creationOperation.operationId, operationId);
  assert.equal(JSON.parse(readFileSync(path.join(mirror.dir, 'chat.json'))).creationOperation.operationId, operationId);
  await a.service.execute('bridge.mirror.apply', args); assert.equal(b.manager.snapshot().chats.length, 2);
  await assert.rejects(a.service.execute('machine.remote', { pairId, operation: 'agent.input', args: {} }), /не разрешена/);
  assert.equal(tg.pollers(bots[0].id), 1); assert.equal(tg.pollers(bots[1].id), 1);
  const startId = randomUUID();
  await a.service.execute('machine.remote', { pairId, operation: 'team.start', args: { chatId: mirror.id }, operationId: startId });
  await until(() => a.service.status().operations.find(o => o.operationId === startId)?.state === 'done', 'explicit remote start');
  await b.manager.stopChat(mirror.id);
  // Replaying the same operation over the wire must not undo a later owner stop.
  const original = JSON.parse(readFileSync(path.join(a.home, 'state', 'machines', 'links.json'))).outgoing.find(o => o.operationId === startId);
  const { encodeControl } = await import('../../src/editor/machines/wire.mjs');
  const packet = await a.service.registry.seal(pairId, { kind: 'operation', body: encodeControl({ operationId: startId, operation: original.operation,
    args: { chatId: mirror.id }, requestHash: original.requestHash }) });
  await a.service.peerHandler.send(a.service.registry.getPeer(pairId).peer, packet.frame);
  await new Promise(r => setTimeout(r, 100)); await b.service.peerHandler.settled();
  assert.equal(b.manager.chatRuntime(mirror.id).state, 'stopped');

  await a.service.execute('bridge.pause', { chatId: a.chat.id });
  await until(() => b.service.status().links[0].state === 'paused', 'remote pause');
  const queued = send(ctxA, { me: 'coordinator', to: ['lin-coordinator'], thread: 'offline', body: 'Wait in the source store' });
  assert.equal(ctxB.store.readMessageBytes(queued.id), null);
  await a.service.execute('bridge.resume', { chatId: a.chat.id });
  await until(() => a.service.status().links[0]?.ack?.seq >= 4, 'paused record delivered');
  assert.deepEqual(ctxB.store.readMessageBytes(queued.id), ctxA.store.readMessageBytes(queued.id));

  // A background persistence failure must disable only the optional bridge.
  await b.bridge.close();
  const failedOp = await a.service.execute('machine.remote', { pairId, operation: 'catalog' });
  await until(() => tg.sent.some(s => s.method === 'sendMessage' && s.params.text?.includes('ACB1')), 'pending request');
  const stateDir = path.join(a.home, 'state', 'machines');
  renameSync(stateDir, `${stateDir}-held`);
  await until(() => Boolean(a.service.status().error), 'visible bridge storage failure');
  assert.equal(existsSync(stateDir), false, 'the missing state directory is not recreated');
  assert.ok(a.service.status().operations.some(o => o.operationId === failedOp.operationId));
  const stillLocal = send(ctxA, { me: 'coordinator', to: ['win-coordinator'], thread: 'local', body: 'Local chat still works' });
  assert.ok(ctxA.store.readMessageBytes(stillLocal.id));
  renameSync(`${stateDir}-held`, stateDir);
});
