import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openManager } from '../../src/editor/manager.mjs';
import { codexDriver } from '../../src/editor/providers/codex.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { DriverError } from '../../src/editor/providers/contract.mjs';
import { createTelegramService } from '../../src/editor/telegram/service.mjs';
import { openChat, send } from '../../src/core/chat.mjs';
import { core } from '../../src/editor/chat-bridge.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

async function until(check, label) {
  const end = Date.now() + 10000;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw Error('Timed out: ' + label);
    await wait(10);
  }
}

async function fixture(t, provider = 'codex') {
  const root = scratch('ms-r'), home = path.join(root, 'Editor'), cwd = path.join(root, 'Work');
  mkdirSync(cwd);
  const log = path.join(root, 'wire.ndjson');
  const gates = Object.fromEntries(['start', 'ack', 'steer', 'result'].map(name => [name, path.join(root, name)]));
  const codex = codexDriver(), fake = fakeDriver({ step: 1 });
  const executable = fileURLToPath(new URL('./stand-in-codex.mjs', import.meta.url));
  const manager = await openManager({ home, language: 'en', pollMs: 60000, drivers: { fake, codex: {
    ...codex, discover: options => codex.discover({ ...options, executable, explicit: true }),
  } }, env: { ...process.env, STANDIN_LOG: log, STANDIN_MODEL_TEST: '1',
    STANDIN_START_GATE: gates.start, STANDIN_ACK_GATE: gates.ack,
    STANDIN_RESULT_GATE: gates.result, STANDIN_STEER_GATE: gates.steer } });
  t.after(async () => { await manager.close({ stopAgents: true }); cleanup(root); });
  if (provider === 'fake') return { home, manager };
  const project = manager.saveProject({ name: 'Project', paths: [cwd] });
  const chat = await manager.createChat({ projectId: project.id, name: 'Model review', agents: [
    { id: 'a', provider, model: 'standin-large', effort: 'low' },
  ] });
  const live = manager.agentRuntime(chat.id, 'a');
  await manager.startChat(chat.id);
  await live.deliveryTask;
  const view = () => manager.viewChat(manager.chat(chat.id));
  const session = live.session, original = session.rpc.call.bind(session.rpc);
  session.rpc.call = (method, params, timeout, onLate) => original(method, params,
    method === 'turn/start' && params.input?.[0]?.text.includes('gated-start') ? 50 : timeout, onLate);
  const wire = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const controls = () => wire().filter(row => row.method === 'thread/settings/update' && row.params.model);
  const deliveries = () => wire().filter(row => ['turn/start', 'turn/steer'].includes(row.method));
  const change = (mode = 'when-idle') => manager.setModelSettings(chat.id, 'a', {
    model: 'standin-fast', effort: 'high', teamRevision: view().teamRevision, mode,
  });
  return { chat, manager, live, session, wire, controls, deliveries, change, view,
    settings: () => view().agents[0].modelSettings,
    setGate: name => writeFileSync(gates[name], 'open'),
    input: (text, attachments) => manager.sendInput(chat.id, 'a', { text, attachments }),
    history: () => manager.history(chat.id, 'a').events };
}

for (const order of ['ack-first', 'complete-before-ack']) {
  test('timed-out start holds settings and input through a late ' + order, async t => {
    const f = await fixture(t);
    f.input('original gated-start ' + order);
    await until(() => f.settings().status === 'unknown', 'uncertain start');
    assert.equal(f.settings().canNextStart, false);
    assert.match(f.settings().error, /not confirmed the turn start/);
    assert.equal(f.history().some(event => event.type === 'turn-completed'), false);
    const saved = await f.change();
    assert.equal(saved.pending, true);
    await assert.rejects(f.change('next-start'), { code: 'conflict' });
    assert.equal(f.input('queued owner').queued, true);
    assert.deepEqual(f.controls(), []);
    assert.equal(f.deliveries().length, 1);

    f.setGate('start');
    await until(() => order === 'ack-first' ? f.session.startFlight?.acknowledged
      : f.history().some(event => event.type === 'turn-completed'), 'first part of late reply');
    assert.equal(f.session.isIdle(), false);
    assert.equal(f.settings().status, order === 'ack-first' ? 'waiting' : 'unknown');
    assert.equal(f.settings().canNextStart, order === 'ack-first');
    assert.equal(f.live.queue.length, 1);
    assert.deepEqual(f.controls(), []);
    f.setGate('ack');
    await until(() => f.settings().status === 'accepted' && f.deliveries().length === 2, 'confirmed second dispatch');
    const input = f.deliveries();
    assert.match(input[0].params.input[0].text, /original gated-start/);
    assert.equal(input[0].params.effort, 'low');
    assert.match(input[1].params.input[0].text, /queued owner/);
    assert.equal(input[1].params.effort, 'high');
    assert.equal(f.controls().length, 1);
    assert.equal(f.view().agents[0].session.id, f.session.threadId);
  });
}

test('late explicit start refusal resolves uncertainty without resending the refused input', async t => {
  const f = await fixture(t);
  f.input('original gated-start reject-start');
  await until(() => f.settings().status === 'unknown', 'uncertain start');
  assert.equal(f.input('after refusal').queued, true);
  f.setGate('start');
  await until(() => f.deliveries().length === 2 && f.live.state === 'idle', 'resume after explicit refusal');
  assert.deepEqual(f.deliveries().map(row => row.params.input[0].text.split('\n')[0]),
    ['original gated-start reject-start', 'after refusal']);
  assert.equal(f.settings().blocking, false);
  assert.equal(f.history().filter(item => item.type === 'turn-completed' && item.data.outcome === 'failed').length, 1);
});

test('Stop discards an unresolved start and its pending switch before reopening the same native thread', async t => {
  const f = await fixture(t);
  f.input('original gated-start');
  await until(() => f.settings().status === 'unknown', 'uncertain start');
  await f.change();
  assert.equal(f.input('discard on explicit stop').queued, true);
  await f.manager.stopChat(f.chat.id);
  assert.equal(f.live.queue.length, 0);
  f.setGate('start');
  f.setGate('ack');
  await f.manager.startChat(f.chat.id);
  assert.notEqual(f.live.session, f.session);
  assert.equal(f.live.session.threadId, f.session.threadId);
  assert.equal(f.settings().blocking, false);
  f.input('after new Start');
  await until(() => f.deliveries().length === 2, 'new process input');
  assert.match(f.deliveries().at(-1).params.input[0].text, /after new Start/);
  assert.deepEqual(f.controls(), []);
});

test('modelNotFound prevents next-start bypass until a late steer with attachment can be sent on the confirmed pair', async t => {
  const f = await fixture(t);
  const file = await f.manager.attachments(f.chat.id, 'a').add({ name: 'retained.txt', bytes: Buffer.from('file') });
  f.input('hold-result no-steer model-missing');
  await until(() => f.live.turn, 'first turn ID');
  f.input('pre-existing steer', [file.id]);
  await until(() => f.deliveries().some(row => row.method === 'turn/steer'), 'steer on wire');
  await f.change();
  assert.equal(f.input('first waiting owner').queued, true);
  assert.equal(f.input('second waiting owner').queued, true);
  f.setGate('result');
  await until(() => f.session.inputBlock()?.kind === 'model', 'modelNotFound');
  assert.equal(f.settings().status, 'waiting');
  assert.match(f.settings().error, /model not found/);
  assert.equal(f.settings().canNextStart, false);
  await assert.rejects(f.change('next-start'), { code: 'conflict' });
  assert.equal(f.live.queue.length, 2);
  assert.equal(f.session.deferredInput.length, 0);
  assert.equal(f.deliveries().length, 2);
  f.setGate('steer');
  await until(() => f.settings().status === 'accepted' && f.deliveries().length >= 5 && f.live.state === 'idle', 'retry and owner FIFO');
  const wire = f.wire();
  const update = wire.findIndex(row => row.method === 'thread/settings/update');
  const after = wire.slice(update + 1).filter(row => ['turn/start', 'turn/steer'].includes(row.method));
  assert.deepEqual(after.map(row => row.params.input[0].text.split('\n')[0]),
    ['pre-existing steer', 'first waiting owner', 'second waiting owner']);
  assert.match(after[0].params.input[0].text, /retained\.txt/);
  assert.equal(f.history().filter(item => item.type === 'input' && item.data.text === 'pre-existing steer').length, 1);
});

for (const stop of [false, true]) {
  test('offered batch is held after modelNotFound and ' + (stop ? 'Stop does not mark it' : 'repair sends owner FIFO before it'), async t => {
    const f = await fixture(t), { manager, chat, live } = f;
    core.join(chat.store, { id: 'peer', chatId: chat.id, role: 'Peer', harness: 'editor:fake' });
    f.input('hold-result model-missing');
    await until(() => live.turn, 'first turn ID');
    const note = send(openChat(chat.store), { me: 'peer', to: ['a'], thread: 'review', type: 'note', urgent: true, body: 'offer from peer' });
    const mark = () => openChat(chat.store).state.participant('a').read[note.id];
    const link = manager.chatRuntime(chat.id).link;
    const pending = link.pending.bind(link), delivered = link.delivered.bind(link);
    const release = Promise.withResolvers(), prepared = Promise.withResolvers();
    t.after(() => release.resolve());
    let offers = 0, receipts = 0;
    link.pending = async (...args) => {
      const batch = await pending(...args);
      if (batch) {
        offers++;
        prepared.resolve(batch);
        await release.promise;
      }
      return batch;
    };
    link.delivered = async (...args) => { receipts++; return delivered(...args); };
    const task = manager.checkChat(manager.chat(chat.id), manager.chat(chat.id).agents[0], true);
    assert.ok((await prepared.promise).inline);
    f.setGate('result');
    await until(() => f.session.inputBlock()?.kind === 'model', 'model gate');
    assert.equal(f.input('queued first').queued, true);
    assert.equal(f.input('queued second').queued, true);
    if (!stop) await f.change();
    assert.deepEqual(f.controls(), []);
    release.resolve();
    await task;
    assert.equal(mark(), undefined);
    assert.equal(receipts, 0);
    assert.equal(offers, 1);
    if (stop) {
      assert.equal(f.live.heldDelivery.inputId.startsWith('in-'), true);
      await manager.stopChat(chat.id);
      assert.equal(f.live.heldDelivery, null);
      assert.equal(mark(), undefined);
      assert.equal(f.deliveries().length, 1);
    } else {
      await until(() => receipts === 1 && mark(), 'delivery after repair');
      assert.equal(offers, 1);
      assert.equal(live.heldDelivery, null);
      assert.deepEqual(f.deliveries().slice(1).map(row => row.params.input[0].text.split('\n')[0].match(/queued (first|second)/)?.[0] ?? 'batch'),
        ['queued first', 'queued second', 'batch']);
      assert.equal(f.deliveries().filter(row => JSON.stringify(row.params).includes('offer from peer')).length, 1);
      assert.equal(mark().by, 'inline');
    }
  });
}

test('Telegram /model distinguishes saved, accepted, launch, observed and failure on both languages', async t => {
  const { manager, home } = await fixture(t, 'fake');
  writeFileSync(path.join(home, 'config', 'telegram-control.json'), JSON.stringify({ v: 1, provider: 'fake', model: 'small' }));
  let api;
  const bridge = { status: () => ({ enabled: true, control: { telegramBound: true } }), bindControl() {}, close: async () => {} };
  const service = createTelegramService({ home, manager, bridgeFactory: input => { api = input; return bridge; } });
  t.after(() => service.close());
  const { chatId, agentId } = await service.prepareControl();
  const origin = { place: 'control', source: 'telegram' };
  const command = args => api.onCommand({ name: 'model', args }, origin);
  const status = async () => (await command('')).text;
  await api.onControl('/hold', origin);
  const live = manager.agentRuntime(chatId, agentId);
  await until(() => live.session?.held, 'controller holding');
  const apply = live.session.setModelSettings.bind(live.session);
  live.session.setModelSettings = async (_pair, { beforeControl }) => {
    beforeControl();
    throw new DriverError('unsupported', 'settings refused for test');
  };
  assert.match((await command('fake large high')).text, /after the work already accepted/);
  let read = await status();
  assert.match(read, /^Saved selection: fake large · high/m);
  assert.match(read, /^Launch settings: fake fake-small-1/m);
  assert.match(read, /^After accepted work$/m);
  assert.doesNotMatch(read, /\bNow:|turn will be stopped/);
  await api.onCommand({ name: 'stop' }, origin);
  await until(() => live.modelChange?.status === 'failed', 'failed settings');
  read = await status();
  assert.match(read, /^Settings rejected$/m);
  assert.match(read, /^Reason: settings refused for test$/m);
  assert.match(read, /^Current settings are unconfirmed\.$/m);
  manager.configureLanguage({ language: 'ru' });
  read = await status();
  assert.match(read, /^Сохранённый выбор: fake large · high/m);
  assert.match(read, /^Настройки отклонены$/m);
  assert.match(read, /В том же харнессе настройки применяются после принятой работы/);
  assert.doesNotMatch(read, /Ход будет остановлен|Сейчас:/);

  live.session.setModelSettings = async (_pair, { beforeControl }) => {
    beforeControl();
    throw new DriverError('unknown', 'settings unknown for test');
  };
  await command('fake large high');
  await until(() => live.modelChange?.status === 'unknown', 'unknown settings');
  assert.match(await status(), /Применение не подтверждено\nПричина: settings unknown for test/);
  live.session.setModelSettings = apply;
  await command('fake large high');
  await until(() => live.modelStatus?.status === 'accepted', 'accepted pair');
  assert.match(await status(), /Настройки, принятые харнессом: fake large · high/);

  const current = manager.viewChat(manager.chat(chatId));
  await manager.setModelSettings(chatId, agentId, { model: 'small', effort: null, mode: 'next-start', teamRevision: current.teamRevision });
  read = await status();
  assert.match(read, /^Сохранённый выбор: fake small · Без переопределения уровня/m);
  assert.match(read, /^Настройки, принятые харнессом: fake large · high/m);
  assert.match(read, /^Последняя сообщённая модель: fake-large-1/m);
  assert.match(read, /^Сохранено для следующего запуска$/m);
});
