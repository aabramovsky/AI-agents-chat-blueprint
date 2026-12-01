import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, unlinkSync, existsSync, renameSync } from 'node:fs';
import path from 'node:path';
import { openManager } from '../../src/editor/manager.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { Store } from '../../src/core/store.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) { for (let i = 0; i < 400; i++) { if (check()) return; await sleep(25); } throw Error('condition timed out'); }
async function setup(t) {
  const root = scratch('layout-manager'); t.after(() => cleanup(root));
  const folders = [path.join(root, 'source'), path.join(root, 'extra')]; folders.forEach(dir => mkdirSync(dir));
  const x = { root, folders, home: path.join(root, 'data') };
  x.reopen = async () => {
    await x.manager?.close({ stopAgents: true });
    x.manager = await openManager({ home: x.home, drivers: { fake: fakeDriver({ step: 1 }) }, pollMs: 20 });
    return x.manager;
  };
  await x.reopen(); t.after(() => x.manager.close({ stopAgents: true }));
  x.project = x.manager.saveProject({ name: 'Проект', paths: [folders[0]] });
  x.team = [{ id: 'a', provider: 'fake', model: 'small' }, { id: 'b', provider: 'fake', model: 'small' }];
  x.chat = await x.manager.createChat({ projectId: x.project.id, name: 'Обсуждение', agents: x.team });
  x.view = () => x.manager.snapshot().chats.find(c => c.id === x.chat.id);
  return x;
}

test('manager layout: roots can change only while stopped; re-added participant and moved chat require explicit recovery', async t => {
  const x = await setup(t), id = x.chat.id;
  await x.manager.startChat(id);
  const native = x.view().agents[0].session.id;
  assert.throws(() => x.manager.saveProject({ ...x.project, paths: x.folders }), /Остановите/);
  await x.manager.stopChat(id);
  x.manager.saveProject({ ...x.project, paths: x.folders });
  await x.manager.startChat(id); assert.equal(x.view().agents[0].session.id, native);
  await x.manager.stopChat(id);
  x.manager.updateChat(id, { agents: [x.team[1]] }); x.manager.updateChat(id, { agents: x.team });
  await x.manager.startChat(id);
  assert.equal(x.view().agents[0].state, 'needs-recovery'); assert.equal(x.view().agents[0].session.id, native);
  await x.manager.recover(id, 'a'); const recovered = x.view().agents[0].session.id;
  assert.notEqual(recovered, native); assert.equal(x.view().agents[0].session.previous.id, native);
  await x.manager.close({ stopAgents: true });
  const before = x.manager.storage.chatDir(id), after = path.join(path.dirname(before), 'Перенесён');
  assert.equal(path.dirname(before), path.dirname(after)); renameSync(before, after);
  await x.reopen(); await x.manager.startChat(id);
  assert.ok(x.view().agents.every(a => a.state === 'needs-recovery'));
  assert.equal(x.view().agents[0].session.id, recovered);
});

test('manager layout: recovering one participant after loss of bindings never silently resets the others', async t => {
  const x = await setup(t), id = x.chat.id;
  await x.manager.startChat(id); await x.manager.close({ stopAgents: true });
  unlinkSync(path.join(x.manager.storage.chatDir(id), 'sessions', 'bindings.json'));
  await x.reopen(); await x.manager.startChat(id);
  assert.ok(x.view().agents.every(a => a.state === 'needs-recovery'));
  await x.manager.recover(id, 'a'); const first = x.view().agents[0].session.id;
  await x.reopen(); await x.manager.startChat(id);
  assert.equal(x.view().agents[0].session.id, first);
  assert.equal(x.view().agents[1].state, 'needs-recovery');
  assert.equal(x.view().agents[1].session.recoveryRequired, true);
});

test('manager layout: a brief descriptor fault buffers output; persistent unreadable pauses, missing stops only that chat', async t => {
  const x = await setup(t), id = x.chat.id;
  const other = await x.manager.createChat({ projectId: x.project.id, name: 'Другой', agents: [x.team[0]] });
  await x.manager.startChat(id); await x.manager.startChat(other.id);
  const file = path.join(x.manager.storage.chatDir(id), 'chat.json'), bytes = readFileSync(file);
  const live = x.manager.agentRuntime(id, 'a'), original = live.session;
  writeFileSync(file, '{');
  x.manager.record(id, 'a', 'notice', { text: 'buffered' });
  assert.throws(() => x.manager.sendInput(id, 'a', { text: 'must not be delivered' }), /недоступно/);
  writeFileSync(file, bytes); await until(() => !x.view().storageFault);
  assert.equal(live.session, original);
  assert.equal(x.manager.history(id, 'a').events.filter(e => e.data.text === 'buffered').length, 1);
  assert.equal(x.manager.history(id, 'a').events.some(e => e.data.text === 'must not be delivered'), false);
  x.manager.sendInput(id, 'a', { text: '/hold' });
  writeFileSync(file, '{'); await until(() => x.view().storageFault?.phase === 'paused' && live.state === 'idle');
  assert.equal(live.session, original);
  writeFileSync(file, bytes); await sleep(150);
  assert.throws(() => x.manager.sendInput(id, 'a', { text: 'blocked until retry' }), /недоступно/);
  await x.manager.retryStorage(id); assert.equal(x.view().storageFault, null);
  const binding = x.view().agents[0].session.id;
  unlinkSync(file); await until(() => x.view().state === 'stopped');
  assert.equal(existsSync(file), false, 'no callback recreates a missing descriptor');
  assert.equal(live.session, null); assert.equal(x.view().agents[0].session.id, binding);
  const peer = x.manager.agentRuntime(other.id, 'a'); assert.equal(peer.state, 'idle'); assert.ok(peer.session);
  x.manager.sendInput(other.id, 'a', { text: 'still running' }); await until(() => peer.state === 'idle');
  writeFileSync(file, bytes); await x.manager.startChat(id);
  assert.equal(x.view().agents[0].session.id, binding);
});

test('manager layout: a foreign Git store stops the chat even when its GUI descriptor still matches', async t => {
  const x = await setup(t), id = x.chat.id;
  await x.manager.startChat(id);
  const runtime = x.manager.chatRuntime(id);
  clearInterval(runtime.timer); runtime.timer = null;
  await until(() => [...runtime.agents.values()].every(a => !a.checking));
  const foreign = path.join(x.root, 'foreign.git'), store = path.join(x.chat.store, 'store.git'), saved = path.join(x.root, 'saved.git');
  Store.create(foreign, { chatId: 'another-chat' });
  assert.ok([foreign, store, saved].every(p => path.relative(x.root, p) && !path.relative(x.root, p).startsWith('..')));
  renameSync(store, saved); renameSync(foreign, store);
  await assert.rejects(x.manager.delivery(id), e => e.kind === 'store-mismatch');
  assert.throws(() => x.manager.sendInput(id, 'a', { text: 'blocked' }), /недоступно/);
  await until(() => x.view().state === 'stopped');
  assert.equal(x.view().storageFault.phase, 'stopped');
  assert.equal(new Store(store).listMessages().length, 0);
  renameSync(store, foreign); renameSync(saved, store);
  await x.manager.startChat(id);
  assert.equal(x.view().agents[0].session.origin, 'resumed');
});

test('manager layout: a paused queue survives; a refused interruption stays visible and blocks retry until idle', async t => {
  const x = await setup(t), id = x.chat.id;
  await x.manager.startChat(id);
  const live = x.manager.agentRuntime(id, 'a'), session = live.session;
  const interrupt = session.interrupt.bind(session);
  session.interrupt = async () => { throw new Error('test interruption refused'); };
  x.manager.sendInput(id, 'a', { text: '/hold' });
  x.manager.sendInput(id, 'a', { text: 'queued before fault', whenBusy: 'queue' });
  const file = path.join(x.manager.storage.chatDir(id), 'chat.json'), bytes = readFileSync(file);
  writeFileSync(file, '{');
  await until(() => x.view().storageFault?.interruptErrors?.length);
  assert.equal(live.state, 'busy'); assert.equal(live.queue.length, 1);
  writeFileSync(file, bytes);
  await assert.rejects(x.manager.retryStorage(id), /недоступно/);
  assert.equal(live.queue.length, 1);
  session.interrupt = interrupt;
  await x.manager.retryStorage(id);
  await until(() => x.manager.history(id, 'a').events.some(e => e.type === 'text' && e.data.text?.includes('queued before fault')));
  assert.equal(x.manager.history(id, 'a').events.filter(e => e.type === 'input' && e.data.text === 'queued before fault').length, 1);
});
