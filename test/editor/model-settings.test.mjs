import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openManager } from '../../src/editor/manager.mjs';
import { DriverError } from '../../src/editor/providers/contract.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { claudeDriver } from '../../src/editor/providers/claude.mjs';
import { codexDriver } from '../../src/editor/providers/codex.mjs';
import { createTelegramService } from '../../src/editor/telegram/service.mjs';
import { startServer } from '../../src/editor/server.mjs';
import { openChat, send } from '../../src/core/chat.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

async function until(check, label) {
  const end = Date.now() + 10000;
  while (!check()) {
    if (Date.now() >= end) throw Error('Timed out: ' + label);
    await wait(10);
  }
}

async function fixture(t, { prompt = '', start = true } = {}) {
  const root = scratch('ms');
  let opens = 0;
  const home = path.join(root, 'Editor'), cwd = path.join(root, 'Project');
  mkdirSync(cwd);
  const fake = fakeDriver({ step: 1 });
  const manager = await openManager({ home, language: 'en', pollMs: 10000,
    drivers: { fake: { ...fake, open(...args) { opens++; return fake.open(...args); } } } });
  t.after(async () => { await manager.close({ stopAgents: true }); cleanup(root); });
  const p = manager.saveProject({ name: 'Project', paths: [cwd] });
  const chat = await manager.createChat({ projectId: p.id, name: 'Settings', agents: [
    { id: 'a', name: 'Agent', provider: 'fake', model: 'small', effort: null, prompt },
    { id: 'b', name: 'Other', provider: 'fake', model: 'small', effort: null },
  ] });
  const live = manager.agentRuntime(chat.id, 'a');
  if (start) {
    await manager.startChat(chat.id);
    await until(() => live.state === 'idle', 'initial idle');
    await manager.chatRuntime(chat.id).agents.get('a').deliveryTask;
  }
  const view = () => manager.viewChat(manager.chat(chat.id));
  const agent = () => view().agents[0];
  const inputs = () => manager.history(chat.id, 'a').events.filter(item => item.type === 'input').map(item => item.data);
  const change = (extra = {}) => manager.setModelSettings(chat.id, 'a', { model: 'large', effort: 'high', teamRevision: view().teamRevision, ...extra });
  return { manager, home, chat, live, view, agent, inputs, change, opens: () => opens };
}

test('save on a stopped member validates revision, provider and effort and starts the initial prompt exactly once', async t => {
  const f = await fixture(t, { start: false, prompt: 'initial task' });
  const { agent, manager, chat } = f;
  const generation = agent().generation;
  await assert.rejects(f.change({ provider: 'codex' }), { code: 'invalid' });
  await assert.rejects(f.change({ effort: 'unexpected' }), { code: 'invalid' });
  await assert.rejects(f.change({ teamRevision: 99 }), { code: 'conflict' });
  const saved = await f.change();
  assert.equal(saved.pending, false);
  assert.equal(saved.saved, true);
  assert.equal(saved.chat.teamRevision, 1);
  assert.equal(agent().generation, generation);
  assert.equal(f.opens(), 0);
  await manager.startChat(chat.id);
  await until(() => f.inputs().some(input => input.text === 'initial task'), 'initial input');
  const id = agent().session.id;
  await manager.stopChat(chat.id);
  await manager.startChat(chat.id);
  assert.equal(agent().session.id, id);
  assert.deepEqual(f.inputs().filter(input => input.source === 'system').map(item => item.text), ['initial task']);
});

test('pend settings behind a busy turn, preserve both live sessions and drain owner FIFO once', async t => {
  const f = await fixture(t), { manager, chat, live } = f;
  const [a, b] = f.view().agents.map(agent => agent.session);
  const session = live.session;
  manager.sendInput(chat.id, 'a', { text: '/hold' });
  const change = await f.change();
  assert.equal(change.pending, true);
  assert.equal(change.chat.agents[0].modelSettings.status, 'waiting');
  assert.equal(manager.sendInput(chat.id, 'a', { text: 'first' }).queued, true);
  assert.equal(manager.sendInput(chat.id, 'a', { text: 'second', whenBusy: 'interrupt' }).queued, true);
  assert.deepEqual(f.inputs().map(input => input.text), ['/hold']);
  await assert.rejects(manager.setPermissions(chat.id, 'a', { permissions: 'ask' }), { code: 'conflict' });
  await manager.interrupt(chat.id, 'a');
  await until(() => f.inputs().length === 3, 'drain after settings');
  assert.deepEqual(f.inputs().map(input => input.text), ['/hold', 'first', 'second']);
  assert.equal(f.agent().modelSettings.status, 'accepted');
  assert.equal(session.options.effort, 'high');
  assert.equal(session.options.model, 'large');
  assert.equal(f.opens(), 2);
  assert.equal(live.session, session);
  assert.deepEqual(f.view().agents.map(agent => agent.session), [a, b]);
  const again = await f.change();
  assert.equal(again.pending, false);
  assert.equal(again.chat.teamRevision, change.chat.teamRevision);
});

test('model change waits for an in-flight batch and its mark when owner input follows dispatch', t =>
  checkDeliveryOrder(t, false));

test('owner input queued during pickup runs on the new settings before the deferred batch', t =>
  checkDeliveryOrder(t, true));

async function checkDeliveryOrder(t, queuedDuringPickup) {
  const f = await fixture(t), { manager, chat, live } = f;
  const link = manager.chatRuntime(chat.id).link;
  const heldPending = Promise.withResolvers(), heldDelivered = Promise.withResolvers();
  const order = [];
  const originalSend = live.session.send.bind(live.session);
  live.session.send = (text, files) => { order.push(text.includes('held chat batch') ? 'batch' : text.split('\n')[0]); originalSend(text, files); };
  const originalSet = live.session.setModelSettings.bind(live.session);
  live.session.setModelSettings = (...args) => { order.push('controls'); return originalSet(...args); };
  const context = openChat(chat.store);
  const posted = send(context, { me: 'b', to: ['a'], thread: 'model-test', type: 'note', body: 'held chat batch' });
  const pending = link.pending.bind(link), delivered = link.delivered.bind(link);
  link.pending = async (id, ...args) => {
    const batch = await pending(id, ...args);
    if (id === 'a' && batch) { order.push('pending'); await heldPending.promise; }
    return batch;
  };
  link.delivered = async (id, batch) => {
    if (id === 'a') { order.push('delivered'); await heldDelivered.promise; }
    return delivered(id, batch);
  };
  const a = manager.chat(chat.id).agents[0];
  manager.checkChat(manager.chat(chat.id), a, true);
  const queueOwner = () => assert.equal(manager.sendInput(chat.id, 'a', { text: 'owner' }).queued, true);
  const beforeMark = queuedDuringPickup ? ['pending', 'controls', 'owner', 'batch', 'delivered']
    : ['pending', 'batch', 'delivered'];
  let marking;
  try {
    await until(() => order.includes('pending'), 'pending request');
    await f.change();
    if (queuedDuringPickup) queueOwner();
    assert.deepEqual(order, ['pending']);
    assert.equal(openChat(chat.store).state.participant('a').read[posted.id], undefined);
    heldPending.resolve();
    await until(() => order.includes('delivered') && live.state === 'idle', 'written batch before mark');
    marking = live.deliveryTask;
    if (!queuedDuringPickup) queueOwner();
    assert.deepEqual(order, beforeMark);
  } finally {
    // Manager shutdown waits for the delivery, even when an assertion fails.
    link.pending = pending;
    link.delivered = delivered;
    heldPending.resolve();
    heldDelivered.resolve();
  }
  await marking;
  await until(() => order.includes('owner'), 'release queued input');
  assert.deepEqual(order, queuedDuringPickup ? beforeMark : [...beforeMark, 'controls', 'owner']);
  const marks = await manager.delivery(chat.id);
  assert.deepEqual(marks.messages.find(item => item.id === posted.id).recipients.map(item => [item.status, item.reason]), [['received', 'inline']]);
}

test('next-start replaces a pure wait and continues the existing turn on its previous settings', async t => {
  const f = await fixture(t), { manager, chat, live } = f;
  const old = live.session;
  manager.sendInput(chat.id, 'a', { text: '/hold' });
  await f.change();
  assert.equal(manager.sendInput(chat.id, 'a', { text: 'held' }).queued, true);
  const future = await f.change({ mode: 'next-start' });
  assert.equal(future.pending, false);
  assert.equal(f.agent().modelSettings.blocking, false);
  assert.equal(f.agent().modelSettings.status, 'next-start');
  assert.equal(old.options.model, 'small');
  manager.sendInput(chat.id, 'a', { text: 'release' });
  await until(() => f.inputs().some(input => input.text === 'held'), 'prior settings queue');
  assert.equal(old.options.model, 'small');
  await manager.stopChat(chat.id);
  await manager.startChat(chat.id);
  assert.equal(live.session.options.model, 'large');
});

test('determinate refusal holds input until an explicit retry; partial apply forbids next-start', async t => {
  const f = await fixture(t), { manager, chat, live } = f;
  const original = live.session.setModelSettings.bind(live.session);
  live.session.setModelSettings = async (pair, { beforeControl }) => {
    beforeControl();
    throw Object.assign(new DriverError('unsupported', 'pair control refused'), { partial: true });
  };
  await f.change();
  await until(() => f.agent().modelSettings.status === 'failed', 'definite partial');
  assert.equal(manager.sendInput(chat.id, 'a', { text: 'held after failure' }).queued, true);
  await assert.rejects(f.change({ mode: 'next-start' }), { code: 'conflict' });
  await assert.rejects(f.change(), { code: 'conflict' });
  live.session.setModelSettings = original;
  const retry = await f.change({ retry: true });
  assert.equal(retry.pending, true);
  await until(() => f.inputs().length === 1, 'explicit retry dispatch');
  assert.equal(f.inputs()[0].text, 'held after failure');
});

test('definite unsupported control with a known previous pair allows next-start', async t => {
  const f = await fixture(t);
  f.live.session.setModelSettings = async (_pair, { beforeControl }) => {
    beforeControl();
    throw new DriverError('unsupported', 'unsupported control');
  };
  await f.change();
  await until(() => f.agent().modelSettings.status === 'failed', 'unsupported control');
  f.manager.sendInput(f.chat.id, 'a', { text: 'resume prior settings' });
  await f.change({ mode: 'next-start' });
  await until(() => f.inputs().length === 1, 'queue releases');
  assert.equal(f.live.session.options.model, 'small');
});

test('unknown control refuses retry until its correlation settles and never releases input on a late ACK alone', async t => {
  const f = await fixture(t);
  const session = f.live.session, apply = session.setModelSettings.bind(session);
  let late;
  session.setModelSettings = async (_pair, { beforeControl, lateControl }) => {
    beforeControl();
    late = lateControl;
    throw Object.assign(new DriverError('unknown', 'timeout'), { pending: true });
  };
  await f.change();
  await until(() => f.agent().modelSettings.status === 'unknown', 'unknown timeout');
  f.manager.sendInput(f.chat.id, 'a', { text: 'only after recovery' });
  await assert.rejects(f.change({ retry: true }), { code: 'conflict' });
  late();
  assert.equal(f.agent().modelSettings.unresolved, false);
  assert.equal(f.agent().modelSettings.blocking, true);
  assert.deepEqual(f.inputs(), []);
  await assert.rejects(f.change({ mode: 'next-start' }), { code: 'conflict' });
  session.setModelSettings = apply;
  await f.change({ retry: true });
  await until(() => f.inputs().length === 1, 'known new attempt');
});

test('HTTP returns pending before the live turn ends and checks the authenticated boundary', async t => {
  const f = await fixture(t), { manager, chat, home, live } = f;
  const app = await startServer({ manager, home, publish: false });
  t.after(() => app.close({ closeManager: false }));
  const route = '/api/chats/' + chat.id + '/agents/a/model-settings';
  const key = new URLSearchParams(new URL(app.url).hash.slice(1)).get('key');
  const call = (endpoint, payload, cookie) => fetch(app.origin + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(3000),
  });
  const data = { model: 'large', effort: 'high', teamRevision: 0 };
  assert.equal((await call(route, data)).status, 401);
  const auth = await call('/api/auth', { key });
  assert.equal(auth.status, 200);
  const cookie = auth.headers.get('set-cookie').split(';')[0];
  manager.sendInput(chat.id, 'a', { text: '/hold' });
  const response = await call(route, data, cookie);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual([result.saved, result.pending, live.state, live.session.options.model], [true, true, 'busy', 'small']);
  assert.equal((await call(route, data, cookie)).status, 409);
});

test('temporary storage recovery retains the barrier until ACK and Stop cuts off a late response', async t => {
  const f = await fixture(t), { manager, chat, live } = f;
  const resolveControl = Promise.withResolvers();
  t.after(() => resolveControl.resolve());
  const session = live.session;
  const started = Promise.withResolvers();
  session.setModelSettings = async (pair, { beforeControl }) => {
    beforeControl();
    started.resolve();
    await resolveControl.promise;
    return pair;
  };
  await f.change();
  await started.promise;
  manager.sendInput(chat.id, 'a', { text: 'held in storage fault test' });
  const health = manager.health(chat.id);
  health.fail({ kind: 'unreadable', detail: 'test storage fault' });
  await manager.retryStorage(chat.id);
  assert.equal(health.fault, null);
  assert.equal(f.agent().modelSettings.blocking, true);
  assert.deepEqual(f.inputs(), []);
  await manager.stopChat(chat.id);
  await manager.startChat(chat.id);
  resolveControl.resolve();
  await wait(25);
  assert.notEqual(live.session, session);
  assert.equal(f.agent().modelSettings.status, null);
  assert.deepEqual(f.inputs(), []);
});

test('save failure before publication rolls back and failure after publication blocks live controls', async t => {
  const f = await fixture(t), { manager, chat, live } = f;
  const save = manager.storage.saveChat.bind(manager.storage);
  let controls = 0;
  live.session.setModelSettings = () => { controls++; };
  manager.storage.saveChat = () => { throw Error('before rename'); };
  await assert.rejects(f.change(), /before rename/);
  assert.equal(f.agent().model, 'small');
  assert.equal(f.view().teamRevision, 0);
  manager.storage.saveChat = id => { save(id); throw Error('after rename'); };
  await assert.rejects(f.change(), { code: 'storage-unavailable' });
  assert.equal(f.agent().model, 'large');
  await manager.retryStorage(chat.id);
  assert.equal(f.agent().modelSettings.blocking, true);
  assert.equal(controls, 0);
});

async function standIn(t, driver, options = {}) {
  const dir = scratch('ms-cli'), log = path.join(dir, 'wire.ndjson'), control = path.join(dir, 'controls.ndjson');
  const executable = fileURLToPath(new URL('./stand-in-' + driver.id + '.mjs', import.meta.url));
  const env = { ...process.env, STANDIN_LOG: log, STANDIN_CONTROL_LOG: control, ...options };
  const events = [];
  const session = driver.open({ executable, cwd: dir, addDirs: [],
    model: driver.id === 'codex' ? 'standin-large' : 'haiku', effort: 'low', permissions: 'full', env }, (type, data) => events.push({ type, data }));
  t.after(async () => { await session.close(); cleanup(dir); });
  const info = await session.ready;
  const data = file => readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { session, info, events, env, executable, wire: () => data(log), controls: () => data(control) };
}
const ctx = { beforeControl() {}, lateControl() {} };

test('Codex waits for late steer rejection and retry with attachment, and reads settings after a no-event ACK', async t => {
  const x = await standIn(t, codexDriver(), { STANDIN_NO_SETTINGS_EVENT: '1', STANDIN_STEER_DELAY: '120' });
  x.session.send('no-steer');
  x.session.send('late input', [{ mode: 'path', path: path.resolve('late input.txt') }]);
  await x.session.waitForIdle(new AbortController().signal);
  assert.equal(x.events.filter(event => event.type === 'turn-completed').length, 2);
  const actual = await x.session.setModelSettings({ model: 'standin-large', effort: 'high' }, ctx);
  assert.deepEqual(actual, { model: 'standin-large', effort: 'high' });
  const wire = x.wire();
  const steer = wire.findIndex(event => event.method === 'turn/steer');
  const lastTurn = wire.findLastIndex(event => event.method === 'turn/start');
  const update = wire.findIndex(event => event.method === 'thread/settings/update');
  assert.ok(steer >= 0 && lastTurn > steer && update > lastTurn);
  assert.match(JSON.stringify(wire[lastTurn].params.input), /late input\.txt/);
  assert.ok(wire.findLastIndex(event => event.method === 'thread/read') > update);
  assert.equal(x.info.sessionId, x.session.threadId);
});

test('Codex confirms an event before ACK and refuses post-ACK read with wrong ID or absent effort', async t => {
  const pair = { model: 'standin-large', effort: 'high' };
  for (const env of [{ STANDIN_SETTINGS_ACK_FIRST: '1' }, {}, { STANDIN_NO_SETTINGS_EVENT: '1', STANDIN_READ_WRONG_ID: '1' },
    { STANDIN_NO_SETTINGS_EVENT: '1', STANDIN_READ_MISSING_EFFORT: '1' }]) {
    const x = await standIn(t, codexDriver(), env);
    if (env.STANDIN_NO_SETTINGS_EVENT) await assert.rejects(x.session.setModelSettings(pair, ctx), { code: 'unknown' });
    else assert.deepEqual(await x.session.setModelSettings(pair, ctx), pair);
  }
});

test('Claude counts only matching replay UUID and preserves identity over separate model and effort controls', async t => {
  const x = await standIn(t, claudeDriver(), { CLAUDE_CODE_EFFORT_LEVEL: 'xhigh', STANDIN_NEIGHBOR: 'retained' });
  const seen = [];
  const trace = i => ({ attempt: () => ({ report: (status, key) => seen.push([i, status, key]) }),
    current: () => x.events.filter(event => event.type === 'turn-started').length });
  x.session.send('slow late duplicate-replay', [], { trace: trace(1) });
  x.session.send('queued after first', [], { trace: trace(2) });
  await x.session.waitForIdle(new AbortController().signal);
  assert.equal(x.events.filter(event => event.type === 'turn-completed').length, 2);
  assert.deepEqual(seen, [[1, 'accepted', 1], [2, 'accepted', 2]]);
  assert.deepEqual(await x.session.setModelSettings({ model: 'sonnet', resolvedModel: 'claude-standin-2', effort: null }, ctx),
    { model: 'claude-standin-2', effort: null, forcedEffort: null });
  assert.equal(x.session.id, x.info.sessionId);
  assert.deepEqual(x.controls(), [{ subtype: 'set_model', model: 'sonnet' }, { subtype: 'apply_flag_settings', settings: { effortLevel: null } }]);
  const found = await claudeDriver().discover({ executable: x.executable, explicit: true, env: x.env });
  assert.equal(found.ok, true);
  assert.equal(x.env.CLAUDE_CODE_EFFORT_LEVEL, 'xhigh');
  const wire = x.wire();
  assert.equal(wire.length, 2);
  for (const entry of wire) {
    assert.deepEqual(JSON.parse(entry.args[entry.args.indexOf('--settings') + 1]), { env: { CLAUDE_CODE_EFFORT_LEVEL: '' } });
    assert.equal(entry.effortEnv, undefined);
    assert.equal(entry.neighbor, 'retained');
  }
});

test('Claude bad replay leaves idle unproved, and abort only cancels waiting', async t => {
  const x = await standIn(t, claudeDriver());
  const seen = [];
  x.session.send('bad-replay', [], { trace: { attempt: () => ({ report: status => seen.push(status) }), current: () => 't' } });
  await until(() => x.events.some(event => event.type === 'turn-completed'), 'Claude result');
  assert.equal(x.session.isIdle(), false);
  assert.deepEqual(seen, []);
  const cancel = new AbortController();
  const waiting = x.session.waitForIdle(cancel.signal);
  cancel.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(x.session.isIdle(), false);
});

test('Claude separately handles effort reject, rollback confirmation and rollback failure', async t => {
  const pair = { model: 'sonnet', resolvedModel: 'claude-standin-2', effort: 'high' };
  for (const rejectName of ['', 'haiku']) {
    const x = await standIn(t, claudeDriver(), { STANDIN_REJECT_EFFORT: 'high', STANDIN_REJECT_MODEL: rejectName });
    await assert.rejects(x.session.setModelSettings(pair, ctx), e => rejectName ? e.code === 'unknown' : e.partial === true);
    assert.deepEqual(x.controls().map(control => control.subtype), ['set_model', 'apply_flag_settings', 'set_model']);
    assert.equal(x.session.currentModelSettings(), null);
    assert.equal(x.session.id, x.info.sessionId);
  }
  const x = await standIn(t, claudeDriver(), { STANDIN_REJECT_MODEL: 'sonnet' });
  await assert.rejects(x.session.setModelSettings(pair, ctx), { code: 'unsupported' });
  assert.deepEqual(x.controls().map(control => control.subtype), ['set_model']);
});

test('Telegram same-provider /model returns pending while busy; /stop interrupts and /stop ID stops', async t => {
  const { manager, home } = await fixture(t, { start: false });
  writeFileSync(path.join(home, 'config', 'telegram-control.json'), JSON.stringify({ v: 1, provider: 'fake', model: 'small', effort: null }));
  let api;
  const bridge = { status: () => ({ enabled: true, control: { telegramBound: true } }), bindControl() {}, close: async () => {} };
  const service = createTelegramService({ home, manager, bridgeFactory: input => { api = input; return bridge; } });
  t.after(() => service.close());
  const { chatId, agentId } = await service.prepareControl();
  const origin = { place: 'control', source: 'telegram' };
  await api.onControl('/hold', origin);
  const live = manager.agentRuntime(chatId, agentId);
  await until(() => live.state === 'busy', 'busy controller');
  const session = live.session;
  const response = await api.onCommand({ name: 'model', args: 'fake large high' }, origin);
  assert.match(response.text, /after the work already accepted/);
  assert.equal(live.session, session);
  assert.equal((await api.onControl('wait in queue', origin)).queued, true);
  await api.onCommand({ name: 'stop' }, origin);
  await until(() => session.options.model === 'large', 'accepted model after interrupt');
  assert.equal(live.session, session);
  await api.onCommand({ name: 'stop', args: chatId }, origin);
  assert.equal(manager.viewChat(manager.chat(chatId)).state, 'stopped');
});


test('Telegram explicitly changing provider retains the existing recovery workflow', async t => {
  const { manager, home } = await fixture(t, { start: false });
  // Both harness identities use deterministic providers for this routing test.
  const other = fakeDriver({ step: 1 });
  manager.drivers.other = { ...other, id: 'other' };
  writeFileSync(path.join(home, 'config', 'telegram-control.json'), JSON.stringify({ v: 1, provider: 'fake', model: 'small', effort: null }));
  let api;
  const bridge = { status: () => ({ enabled: true, control: { telegramBound: true } }), bindControl() {}, close: async () => {} };
  const service = createTelegramService({ home, manager, bridgeFactory: input => { api = input; return bridge; } });
  t.after(() => service.close());
  const { chatId, agentId } = await service.prepareControl();
  const origin = { place: 'control', source: 'telegram' };
  await api.onControl('before switching provider', origin);
  const previous = manager.chat(chatId).agents[0].session.id;
  const before = manager.chat(chatId).agents[0];
  const { text } = await api.onCommand({ name: 'model', args: 'other large high' }, origin);
  assert.match(text, /new session/i);
  const after = manager.chat(chatId).agents[0];
  assert.notEqual(after.session.id, previous);
  assert.deepEqual([after.id, after.provider, after.session.origin], [agentId, 'other', 'recovered']);
  assert.equal(after.name, before.name);
});
