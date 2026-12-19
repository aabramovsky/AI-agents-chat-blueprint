import test from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { openManager } from '../../src/editor/manager.mjs';
import { Tasks } from '../../src/editor/tasks.mjs';
import { codexDriver } from '../../src/editor/providers/codex.mjs';
import { core } from '../../src/editor/chat-bridge.mjs';
import { openChat, send } from '../../src/core/chat.mjs';
import { Store } from '../../src/core/store.mjs';
import { createTelegramService } from '../../src/editor/telegram/service.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

async function until(check, label) {
  const end = Date.now() + 12000;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() >= end) throw Error('Timed out: ' + label);
    await wait(10);
  }
}

async function fixture(t, { controller = false, startTimeout = 65, recordOutput = false, holdReplay = false } = {}) {
  const root = scratch('ca');
  const home = path.join(root, 'Editor'), cwd = path.join(root, 'Work'), log = path.join(root, 'wire.ndjson');
  const outputLog = path.join(root, 'output.ndjson');
  const gate = Object.fromEntries(['start', 'ack', 'result', 'permission', 'replay-turn', 'replay-steer'].map(name => [name, path.join(root, name)]));
  const replies = path.join(root, 'replies');
  mkdirSync(cwd); mkdirSync(replies);
  const driver = codexDriver(), executable = fileURLToPath(new URL('./stand-in-codex.mjs', import.meta.url));
  const manager = await openManager({ home, language: 'en', pollMs: 60000, drivers: { codex: {
    ...driver, discover: options => driver.discover({ ...options, executable, explicit: true }),
  } }, env: { ...process.env, STANDIN_LOG: log, STANDIN_MODEL_TEST: '1', STANDIN_START_GATE: gate.start,
    STANDIN_ACK_GATE: gate.ack, STANDIN_RESULT_GATE: gate.result, STANDIN_PERMISSION_GATE: gate.permission,
    STANDIN_STEER_REPLY_DIR: replies, ...(recordOutput ? { STANDIN_OUTPUT_LOG: outputLog } : {}),
    ...(holdReplay ? { STANDIN_REPLAY_TURN_GATE: gate['replay-turn'], STANDIN_REPLAY_STEER_GATE: gate['replay-steer'] } : {}) } });
  t.after(async () => { await manager.close({ stopAgents: true }); cleanup(root); });
  let chatId, agentId, service;
  const settingsFile = path.join(home, 'config', 'telegram-control.json');
  if (controller) {
    writeFileSync(settingsFile, JSON.stringify({ v: 1, provider: 'codex', model: 'standin-large', effort: 'low' }));
    const bridge = { status: () => ({ enabled: true, control: { telegramBound: true } }),
      bindControl() {}, configure: async () => {}, close: async () => {} };
    service = createTelegramService({ home, manager, bridgeFactory: () => bridge,
      connectorClient: { status: () => ({}), stop: async () => {} } });
    t.after(() => service.close());
    ({ chatId, agentId } = await service.prepareControl());
  } else {
    const project = manager.saveProject({ name: 'Project', paths: [cwd] });
    const chat = await manager.createChat({ projectId: project.id, name: 'Acceptance', agents: [
      { id: 'a', provider: 'codex', model: 'standin-large', effort: 'low' },
    ] });
    chatId = chat.id; agentId = 'a';
  }
  await manager.startChat(chatId);
  const live = manager.agentRuntime(chatId, agentId), session = live.session;
  await until(() => live.state === 'idle' && session.isIdle(), 'initial idle');
  await live.deliveryTask;
  const original = session.rpc.call.bind(session.rpc);
  session.rpc.call = (method, params, timeout, onLate) => {
    const text = params.input?.[0]?.text ?? '';
    const gated = (method === 'turn/start' && text.includes('gated-start') && !text.includes('keep-awaiting')) ||
      (method === 'turn/steer' && /ack-steer-[a-z]+/.test(text) && !text.includes('keep-awaiting'));
    return original(method, params, gated ? (method === 'turn/start' ? startTimeout : 65) : timeout, onLate);
  };
  const chat = manager.chat(chatId), link = manager.chatRuntime(chatId).link;
  const frames = file => readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const wire = () => frames(log);
  const output = () => frames(outputLog);
  const inputs = () => wire().filter(row => ['turn/start', 'turn/steer'].includes(row.method));
  const controls = () => wire().filter(row => row.method === 'thread/settings/update' && row.params.model);
  const view = () => manager.viewChat(chat);
  core.join(chat.store, { id: 'peer', chatId, role: 'Fixture peer', harness: 'editor:fake' });
  const post = (body, urgent = false) => send(openChat(chat.store), { me: 'peer', to: [agentId], thread: 'receipt', type: 'note', body, urgent });
  const readmark = note => openChat(chat.store).state.participant(agentId).read[note.id];
  return { root, manager, chat, chatId, agentId, service, settingsFile, live, session, link, wire, output, inputs, controls,
    settings: () => view().agents[0].modelSettings,
    change: () => manager.setModelSettings(chatId, agentId, { model: 'standin-fast', effort: 'high',
      teamRevision: view().teamRevision }),
    release: name => writeFileSync(gate[name] ?? path.join(replies, name), 'open'),
    check: () => manager.checkChat(chat, chat.agents[0], true), post, readmark,
    send: (text, attachments) => manager.sendInput(chatId, agentId, { text, attachments }),
    log: () => manager.history(chatId, agentId).events };
}

for (const path of ['late-start','accepted','rejected']) test('task marker orders a separate start after ' + path, async t => {
  const f = await fixture(t, { startTimeout: 20000 });
  const late = path === 'late-start';
  f.send(late ? 'complete-before-ack' : 'hold-result');
  await until(() => late ? f.session.startFlight?.completed : f.live.turn, 'first boundary');
  const { member, runId, boundary, revision, current, currentVersion } = f.manager.taskInputs.context(f.chatId, f.agentId);
  const spec = { text: '[NEW TASK]\nsecond', taskIntent: { version: 1, mode: 'new', title: 'B', source: 'marker',
    id: randomUUID(), member, runId, boundary, revision, current, currentVersion, defer: true, cancelKey: 'c'.repeat(64) } };
  assert.equal(f.manager.sendInput(f.chatId, f.agentId, spec).queued, true);
  const c = f.send('third ack-steer-new' + (path === 'rejected' ? ' reject-steer' : ''));
  assert.equal(c.queued, late);
  if (!late) {
    await until(() => f.inputs().length === 2, 'steer');
    f.release('result');
    await until(() => !f.live.turn, 'A completed');
    f.release('new');
  } else {
    assert.equal(f.inputs().length, 1);
    f.release('ack');
  }
  await until(() => !f.live.queue.length && f.session.isIdle(), 'separate turns');
  const wire = f.inputs();
  assert.deepEqual(wire.map(row => row.method), ['turn/start', ...(!late ? ['turn/steer'] : []),
    'turn/start', ...(path === 'accepted' ? [] : ['turn/start'])]);
  assert.match(JSON.stringify(wire[late ? 1 : 2].params), /second/);
  if (path !== 'accepted') assert.match(JSON.stringify(wire.at(-1).params), /third/);
  assert.equal(f.log().filter(e => e.type === 'input' && e.data.inputId === c.inputId).length, 1);
  await until(()=>Object.keys(f.manager.tasks.cached(f.chat)?.links ?? {}).length === (path === 'accepted' ? 1 : 2),
    'independent calculation after final completion');
  const data = f.manager.tasks.read(f.manager.project(f.chat.projectId), f.chat).data;
  assert.equal(Object.keys(data.links).length, path === 'accepted' ? 1 : 2);
});

for (const fault of ['none', 'write', 'write + read']) test(
  'task marker preserves the retried turn choice after close before ACK, storage fault ' + fault, async t => {
  const f = await fixture(t, { startTimeout: 20000 });
  const { manager: m, chatId, agentId } = f;
  const context = () => m.taskInputs.context(chatId, agentId);
  const failWrite = fault !== 'none', failRead = fault === 'write + read';
  const journal = m.storage.journal(chatId, agentId);
  if (failRead) journal.partBytes = 1400n;
  function mark(title, defer = false) {
    const { member, runId, boundary, revision, current, currentVersion } = context();
    return m.sendInput(chatId, agentId, { text: defer ? '[NEW TASK]\n' + title : title,
      taskIntent: { version: 1, mode: 'new', title, source: defer ? 'marker' : 'button',
        id: randomUUID(), member, runId, boundary, revision, current, currentVersion,
        ...(defer && { defer, cancelKey: 'c'.repeat(64) }) } });
  }
  mark('A');
  await until(() => f.session.isIdle(), 'seed task');
  const a = context().current;
  assert.ok(a);
  f.send('hold-result');
  await until(() => f.live.turn, 'running A');
  assert.equal(mark('B', true).queued, true);
  const c = f.send('third ack-steer-new reject-steer complete-before-ack measure-usage');
  await until(() => f.inputs().length === 3, 'steer to A');
  f.release('result');
  await until(() => !f.live.turn, 'A completed');
  const { publish, read } = m.tasks;
  const inherited = m.taskInputs.inheritedTask, known = m.taskInputs.known;
  let faults = 0, writes = 0;
  if (failRead) m.taskInputs.inheritedTask = function (...args) {
    const selection = f.live.selection;
    f.live.selection = null;
    m.taskInputs.known = () => { faults++; return undefined; };
    m.tasks.read = () => assert.fail('the input path must not consult a report on disk');
    try { return inherited.call(this, ...args); }
    finally { m.tasks.read = read; m.taskInputs.known = known; f.live.selection = selection; }
  };
  if (failWrite) m.tasks.publish = () => { writes++; throw new Error('write temporarily unavailable'); };
  try {
    f.release('new');
    await until(() => f.inputs().length === 5 && f.session.startFlight?.completed, 'C before ACK');
    assert.equal(writes, 0, 'no synchronous report publication during input');
  } finally {
    m.tasks.publish = publish;
    m.taskInputs.inheritedTask = inherited;
  }
  assert.equal(faults, Number(failRead));
  const b = context().current;
  assert.ok(b && b !== a);
  const tasks = new Tasks(m);
  const request = (route, body, params = {}) => tasks.request('owner', chatId, route, new URLSearchParams(params), body);
  const detail = () => request('', null, { taskId: b });
  const { revision, task, rows } = detail();
  assert.deepEqual(rows.map(row => row.number), [3]);
  const { previewId } = request('preview', { kind: 'edit', taskId: b, revision, closed: true,
    title: task.title, decision: task.decision, category: task.category, complexity: task.complexity, parent: task.parent });
  request('commit', { revision, previewId, operationId: randomUUID() });
  f.release('ack');
  await until(() => f.session.isIdle(), 'delayed ACK');
  assert.deepEqual(f.inputs().map(i => i.method), ['turn/start','turn/start','turn/steer','turn/start','turn/start']);
  assert.equal(f.log().filter(e => e.type === 'input' && e.data.inputId === c.inputId).length, 1);
  assert.equal(context().current, null);
  const assigned = detail();
  assert.equal(assigned.task.closed, true);
  assert.deepEqual(assigned.rows.map(row => row.number).sort(), [3, 4]);
  assert.equal(assigned.summary.total, 220);
  if (!failRead) return;
  const recovered = journal.dialogue.state.inputs.find(i => i.request?.after);
  const [snapshot] = recovered.attemptTasks;
  assert.equal(snapshot.unknown, true);
  assert.equal(snapshot.attempt, recovered.history.at(-1).attempt);
  const index = journal.parts.paths.index;
  await m.close({ stopAgents: true });
  assert.ok(path.resolve(index).startsWith(path.resolve(f.root) + path.sep));
  renameSync(index, index + '.original');
  const reopened = await openManager({ home: path.join(f.root, 'Editor'), language: 'en', drivers: { codex: m.drivers.codex } });
  try {
    const fresh = reopened.storage.journal(chatId, agentId).dialogue.byRequest.get(recovered.request.id);
    assert.deepEqual(fresh.attemptTasks, [snapshot]);
    const state = new Tasks(reopened).request('owner', chatId, '', new URLSearchParams({ taskId: b }), null);
    assert.equal(reopened.taskInputs.context(chatId, agentId).current, null);
    assert.equal(state.task.closed, true);
    assert.deepEqual(state.rows.map(row => row.number).sort(), [3, 4]);
    assert.equal(state.summary.total, 220);
    assert.equal(f.inputs().length, 5);
  } finally { await reopened.close(); }
});

test('idle batch waits for its late start ACK, can receipt before turn end, and never repeats on modelNotFound', async t => {
  const f = await fixture(t);
  const note = f.post('gated-start hold-result model-missing');
  const task = f.check();
  await until(() => f.session.inputBlock()?.kind === 'input', 'late ACK fence');
  assert.equal(f.readmark(note), undefined);
  assert.equal(f.inputs().length, 1);
  assert.equal(f.log().filter(item => item.type === 'input').length, 1);
  f.release('start');
  await task;
  assert.equal(f.readmark(note)?.by, 'inline');
  await f.change();
  assert.deepEqual(f.controls(), []);
  f.release('ack'); f.release('result');
  await until(() => f.settings().status === 'accepted', 'change after the failed turn');
  assert.equal(f.inputs().length, 1, 'accepted text stays accepted even when its turn fails');
  const journal = f.manager.storage.journal(f.chatId, f.agentId);
  const entry = journal.dialogue.state.inputs[0];
  assert.deepEqual(entry.history.map(e => e.status), ['sent', 'unknown', 'accepted']);
  assert.equal(journal.dialogue.select(journal.dialogue.state.rows[0]).get(entry.seq).link, 'confirmed');
});

test('the final handoff checks the receiving run after tracing and holds the participant lock only for enqueue',async t=>{
  const f = await fixture(t);
  const note = f.post('old run');
  const handoff = f.link.handoff.bind(f.link);
  f.link.handoff = (id,batch,send) => {
    core.join(f.chat.store,{id,chatId:f.chatId,role:'renewed',harness:'editor:fake'});
    return handoff(id,batch,send);
  };
  await f.check();
  assert.equal(f.inputs().length,0);
  assert.equal(f.readmark(note),undefined);
  const ctx = openChat(f.chat.store);
  const session = ctx.state.participant(f.agentId).session;
  const ready = {...f.live.heldDelivery.note,head:ctx.store.head(),recipientRun:session.run,bindingRevision:null};
  handoff(f.agentId,ready,()=>{
    assert.throws(()=>ctx.state.acquireLock('lock.d',{waitMs:0}),{kind:'busy'});
  });
  ctx.state.acquireLock('lock.d',{waitMs:0}).release();
});

test('retry from another window cannot repeat an already replaced refusal',async t=>{
  const f = await fixture(t);
  const note = f.post('gated-start reject-start');
  const task = f.check();
  await until(()=>f.session.inputBlock(),'start timeout');
  f.release('start');
  await task;
  const status = async () => (await f.manager.delivery(f.chatId)).messages.find(m=>m.id===note.id).recipients[0].retry;
  await until(()=>!f.live.deliveryTask,'first refusal verification');
  const k1 = await status();
  assert.ok(k1.key);
  f.manager.retryDelivery(f.chatId,k1);
  assert.throws(()=>f.manager.retryDelivery(f.chatId,k1));
  // A concurrent check can start another verification when delivery settles.
  await f.check();
  await until(()=>!f.live.deliveryTask,'second refusal verification');
  assert.ok(f.live.heldDelivery?.retryBlocked);
  assert.equal(f.inputs().length,2);
  const k2 = await status();
  assert.ok(k2?.key);
  assert.notEqual(k2.key,k1.key);
  assert.throws(()=>f.manager.retryDelivery(f.chatId,k1));
  assert.deepEqual(await status(),k2);
  const {read} = await import('../../src/core/delivery.mjs');
  read(openChat(f.chat.store),{me:f.agentId,ref:note.id}).commit();
  assert.throws(()=>f.manager.retryDelivery(f.chatId,k2));
  await f.live.deliveryTask;
  assert.equal(f.live.heldDelivery,null);
  assert.equal(f.inputs().length,2);
});

test('definite start refusal preserves one token/input ID and requires a new decision', async t => {
  const f = await fixture(t);
  let offered = 0;
  const pending = f.link.pending.bind(f.link);
  f.link.pending = async (...args) => { const result = await pending(...args); if (result) offered++; return result; };
  const note = f.post('gated-start reject-start');
  const task = f.check();
  await until(() => f.session.inputBlock(), 'start timeout');
  f.release('start');
  await task;
  assert.equal(f.settings().status, 'failed');
  const original = f.live.heldDelivery;
  assert.ok(original.retryBlocked);
  assert.equal(f.readmark(note), undefined);
  await f.check(); await f.check();
  assert.equal(f.inputs().length, 1, 'no automatic start-refusal loop');
  await f.change();
  await until(() => f.live.heldDelivery?.retryBlocked && f.inputs().length === 2, 'new attempt rejected');
  assert.equal(f.live.heldDelivery.note.token, original.note.token);
  assert.equal(f.live.heldDelivery.inputId, original.inputId);
  assert.equal(offered, 1);
  assert.deepEqual(f.log().filter(item => item.type === 'input').map(item => item.data.inputId), [original.inputId]);
  assert.equal(f.readmark(note), undefined);
});

for (const malformed of ['missing-start-id', 'bad-start-id']) {
  test('tracked start leaves ' + malformed + ' unresolved even with completed turn notifications', async t => {
    const f = await fixture(t);
    const note = f.post('gated-start complete-before-ack ' + malformed);
    const task = f.check();
    await until(() => f.session.inputBlock()?.kind === 'input', 'start timeout');
    f.release('start'); f.release('ack');
    await until(() => f.log().some(item => item.type === 'turn-completed'), 'completed turn');
    await f.change();
    assert.equal(f.readmark(note), undefined);
    assert.equal(f.session.isIdle(), false);
    assert.deepEqual(f.controls(), []);
    await f.manager.stopChat(f.chatId);
    await task;
    assert.equal(f.readmark(note), undefined);
    assert.equal(f.live.heldDelivery, null);
    await f.manager.startChat(f.chatId);
    assert.notEqual(f.live.session, f.session);
    assert.equal(f.live.session.threadId, f.session.threadId);
  });
}

for (const endingFirst of [false, true]) {
  for (const refusal of [false, true]) {
    const order = endingFirst ? 'turn ends first' : 'steer replies first';
    test('tracked busy ' + (refusal ? 'refusal' : 'success') + ', ' + order, async t => {
      const f = await fixture(t);
      f.send('hold-result model-missing');
      await until(() => f.live.turn, 'owner turn');
      const note = f.post('ack-steer-batch' + (refusal ? ' reject-steer' : ''), true);
      let offered = 0, marked = 0, written = false;
      const pending = f.link.pending.bind(f.link), delivered = f.link.delivered.bind(f.link);
      f.link.pending = async (...args) => { const result = await pending(...args); if (result) offered++; return result; };
      f.link.delivered = async (...args) => {
        marked++;
        await delivered(...args);
        written = true;
      };
      const task = f.check();
      await until(() => f.session.inputBlock()?.kind === 'input', 'steer timeout');
      await f.change();
      f.send('queued owner first');
      const inputId = f.live.delivery.batch.inputId;
      const token = f.live.delivery.batch.note.token;
      assert.equal(f.readmark(note), undefined);
      if (endingFirst) {
        f.release('result');
        await until(() => !f.live.turn, 'turn finished before reply');
        assert.equal(f.readmark(note), undefined);
        assert.deepEqual(f.controls(), []);
      }
      f.release('batch');
      await task;
      if (!endingFirst) {
        assert.deepEqual(f.controls(), []);
        if (refusal) {
          assert.equal(f.live.heldDelivery.inputId, inputId);
          assert.equal(f.live.heldDelivery.note.token, token);
          assert.equal(f.readmark(note), undefined);
        } else assert.equal(f.readmark(note)?.by, 'inline');
        f.release('result');
      }
      await until(() => f.settings().status === 'accepted' && written && !f.live.deliveryTask, 'successful repair');
      assert.equal(f.readmark(note)?.by, 'inline');
      await until(() => f.inputs().length === (refusal ? 4 : 3), 'sequence after repair');
      assert.equal(offered, 1);
      assert.equal(marked, 1);
      assert.equal(f.log().filter(item => item.type === 'input' && item.data.inputId === inputId).length, 1);
      assert.match(f.inputs()[2].params.input[0].text, /queued owner first/);
      if (refusal) assert.match(f.inputs()[3].params.input[0].text, /ack-steer-batch/);
    });
  }
}

test('a late steer refusal can retry the same batch after the ordinary turn ends', async t => {
  const f = await fixture(t);
  f.send('hold-result');
  await until(() => f.live.turn, 'owner turn');
  const note = f.post('ack-steer-retry reject-steer', true);
  const task = f.check();
  await until(() => f.session.inputBlock()?.kind === 'input', 'steer awaiting ACK');
  const inputId = f.live.delivery.batch.inputId;
  f.release('retry');
  await task;
  assert.equal(f.live.heldDelivery.inputId, inputId);
  assert.equal(f.readmark(note), undefined);
  assert.equal(f.inputs().length, 2);
  f.release('result');
  await until(() => !f.live.heldDelivery && !f.live.acceptedDelivery && !f.live.deliveryTask, 'ordinary retry completed');
  assert.equal(f.readmark(note)?.by, 'inline');
  assert.equal(f.inputs().length, 3);
  assert.deepEqual(f.controls(), []);
  assert.equal(f.log().filter(item => item.type === 'input' && item.data.inputId === inputId).length, 1);
});

test('malformed tracked steer ACK leaves its batch unmarked until Stop', async t => {
  const f = await fixture(t);
  f.send('hold-result');
  await until(() => f.live.turn, 'initial turn');
  const note = f.post('ack-steer-bad bad-steer-id', true);
  const task = f.check();
  await until(() => f.session.steers.size === 1, 'one original request');
  f.release('bad');
  await until(() => /unexpected turn ID/.test(f.session.inputBlock()?.error ?? ''), 'bad reply remains unknown');
  f.release('result');
  assert.equal(f.readmark(note), undefined);
  await f.manager.stopChat(f.chatId);
  await task;
  assert.equal(f.readmark(note), undefined);
  assert.equal(f.inputs().length, 2);
});

const inputText = request => request.params.input[0].text;
const ownerInput = request => inputText(request).match(/\back-steer-(first|second)\b/)?.[1];
const completion = (f, turnId) => f.output().find(row => row.method === 'turn/completed' && row.params.turn.id === turnId);
const response = (f, requestId) => f.output().find(row => row.id === requestId && !row.method);

for (const scenario of [
  { name: 'first accepted', acceptFirst: true },
  { name: 'both refused, replayed steer precedes turn completion', replayWhileActive: true },
  { name: 'both refused, turn completes before replayed steer', replayWhileActive: false },
]) {
  test(`two uncertain owner steers answer in reverse order, ${scenario.name}`, async t => {
    const { acceptFirst = false, replayWhileActive } = scenario;
    const f = await fixture(t, { recordOutput: true, holdReplay: !acceptFirst });
    const file = await f.manager.attachments(f.chatId, f.agentId).add({ name: 'ordered.txt', bytes: Buffer.from('file') });
    f.send('hold-result model-missing');
    await until(() => f.live.turn, 'initial turn');
    f.send('ack-steer-first' + (acceptFirst ? '' : ' reject-steer hold-replayed-turn'), [file.id]);
    f.send('ack-steer-second reject-steer', [file.id]);
    await until(() => [...f.session.steers].filter(attempt => attempt.status === 'unknown').length === 2, 'two independent unknown requests');
    const [first, second] = f.session.steers;
    assert.notEqual(first.requestId, second.requestId);
    await f.change();
    f.release('result'); f.release('second');
    await until(() => second.status === 'rejected', 'late second refusal');
    assert.equal(first.status, 'unknown');
    assert.equal(f.inputs().length, 3, 'second must not overtake the first unknown input');
    assert.deepEqual(f.controls(), []);
    f.release('first');
    let replayedTurn;
    if (!acceptFirst) {
      const retry = await until(() => f.inputs().find(row => row.id !== second.requestId && row.method === 'turn/steer'
        && ownerInput(row) === 'second'), 'second retries as steer while the replayed turn is held');
      replayedTurn = retry.params.expectedTurnId;
      assert.equal(completion(f, replayedTurn), undefined);
      if (!replayWhileActive) {
        f.release('replay-turn');
        await until(() => completion(f, replayedTurn), 'replayed turn completes before steer handling');
      }
      f.release('replay-steer');
      const reply = await until(() => response(f, retry.id), 'reply to the retried steer');
      if (replayWhileActive) {
        assert.equal(reply.result?.turnId, replayedTurn);
        assert.equal(completion(f, replayedTurn), undefined);
        f.release('replay-turn');
      } else assert.match(reply.error?.message ?? '', /^no active turn to steer/);
    }
    await until(() => {
      if (f.settings().status !== 'accepted' || !f.session.isIdle() || f.live.state !== 'idle'
          || f.live.turn || f.live.queue.length || f.session.deferredInput.length || f.session.inputBlock()) return false;
      return f.inputs().some(request => {
        if (ownerInput(request) !== 'second') return false;
        const { result } = response(f, request.id) ?? {};
        const turnId = result?.turnId ?? result?.turn?.id;
        return turnId && completion(f, turnId);
      });
    }, 'all continuations completed');

    const inputs = f.inputs(), output = f.output();
    const attempts = new Map(inputs.map(request => {
      const replies = output.filter(row => !row.method && row.id === request.id);
      assert.equal(replies.length, 1, `one reply to ${request.method} ${request.id}`);
      const [reply] = replies;
      const owner = ownerInput(request);
      if (owner) assert.ok(inputText(request).includes(JSON.stringify(file.path)), `attachment on ${owner} RPC ${request.id}`);
      const turnId = reply.result?.turnId ?? reply.result?.turn?.id;
      if (reply.error) assert.match(reply.error.message, /^no active turn to steer/);
      else {
        assert.ok(turnId, `turn ID on accepted RPC ${request.id}`);
        if (request.method === 'turn/steer') assert.equal(turnId, request.params.expectedTurnId);
      }
      return [request.id, { owner, method: request.method, turnId, accepted: !reply.error }];
    }));
    assert.equal(attempts.size, inputs.length, 'each submission has a distinct request ID');
    const [initial, originalFirst, originalSecond, ...continued] = inputs.map(row => attempts.get(row.id));
    assert.equal(initial.method, 'turn/start');
    assert.equal(completion(f, initial.turnId)?.params.turn.error?.codexErrorInfo, 'modelNotFound');
    assert.equal(originalFirst.accepted, acceptFirst);
    assert.equal(originalSecond.accepted, false);
    assert.deepEqual(inputs.slice(1, 3).map(row => row.id), [first.requestId, second.requestId]);
    const secondReplyIndex = output.findIndex(row => !row.method && row.id === second.requestId);
    const firstReplyIndex = output.findIndex(row => !row.method && row.id === first.requestId);
    assert.ok(secondReplyIndex < firstReplyIndex);
    const accepted = output.filter(row => !row.method).map(reply => attempts.get(reply.id)).filter(item => item?.owner && item.accepted);
    assert.deepEqual(accepted.map(item => item.owner), ['first', 'second']);
    assert.deepEqual(continued.map(item => [item.owner, item.method, item.accepted]), acceptFirst
      ? [['second', 'turn/start', true]]
      : [['first', 'turn/start', true], ['second', 'turn/steer', replayWhileActive],
        ...(replayWhileActive ? [] : [['second', 'turn/start', true]])]);
    const [, acceptedSecond] = accepted;
    if (!acceptFirst) assert.equal(accepted[0].turnId, replayedTurn);
    if (acceptFirst) assert.equal(accepted[0].turnId, initial.turnId);
    if (replayWhileActive) assert.equal(acceptedSecond.turnId, replayedTurn);
    else assert.notEqual(acceptedSecond.turnId, accepted[0].turnId);
    // Compare the derived links with the actual RPC acknowledgments, including
    // a rejected steer replayed as a start and a late ACK after completion.
    const index = f.manager.storage.journal(f.chatId, f.agentId).dialogue;
    const steerEvents = f.log().filter(e => e.type === 'input' && e.data.text.startsWith('ack-steer-'));
    assert.equal(steerEvents.length, 2);
    for (const [i, input] of steerEvents.entries()) {
      const linked = index.state.rows.filter(row => index.select(row).get(input.seq)?.link === 'confirmed');
      assert.equal(linked.length, 1);
      assert.equal(f.log().find(e => e.seq === linked[0].end).data.turnId, accepted[i].turnId);
      const statuses = f.log().filter(e => e.type === 'input-status' && e.data.inputId === input.data.inputId);
      assert.equal(statuses.filter(e => e.data.status === 'accepted').length, 1);
    }
    for (const { turnId } of continued.filter(item => item.accepted)) {
      assert.equal(completion(f, turnId)?.params.turn.status, 'completed');
    }
  });
}

test('Stop fences refused steer before its pending permission ACK and process close', async t => {
  const f = await fixture(t);
  f.send('hold-result');
  await until(() => f.live.turn, 'initial turn');
  f.send('ack-steer-refused reject-steer keep-awaiting');
  await until(() => f.session.steers.size === 1, 'steer before Stop');
  const [steer] = f.session.steers;
  const replies = createInterface({ input: f.session.child.stdout });
  t.after(() => replies.close());
  let refused = false;
  replies.on('line', line => {
    const response = JSON.parse(line);
    if (response.id === steer.requestId && response.error) refused = true;
  });
  const permission = f.manager.setPermissions(f.chatId, f.agentId, { permissions: 'ask' });
  await until(() => f.wire().some(row => row.method === 'thread/settings/update' && row.params.approvalPolicy === 'untrusted'), 'held permission request');
  const stop = f.manager.stopChat(f.chatId);
  assert.equal(f.session.stoppingInput, true);
  assert.equal(f.session.closing, false);
  f.release('result');
  await until(() => !f.live.turn, 'finished before permission ACK');
  f.release('refused');
  await until(() => refused, 'steer refusal arrived during Stop before permission ACK');
  assert.equal(f.inputs().filter(row => row.method === 'turn/start').length, 1);
  f.release('permission');
  await permission; await stop;
  assert.deepEqual(f.inputs().map(row => row.method), ['turn/start', 'turn/steer']);
});

test('Stop before a tracked ACK cancels the original receipt and leaves the offered note unread', async t => {
  const f = await fixture(t);
  const note = f.post('gated-start keep-awaiting');
  const task = f.check();
  await until(() => f.inputs().length === 1, 'start request pending');
  assert.equal(f.session.inputBlock(), null);
  assert.equal(f.readmark(note), undefined);
  await f.manager.stopChat(f.chatId);
  await task;
  f.release('start'); f.release('ack');
  assert.equal(f.readmark(note), undefined);
  assert.equal(f.live.heldDelivery, null);
  assert.equal(f.live.acceptedDelivery, null);
  assert.equal(f.inputs().length, 1);
  assert.deepEqual(f.log().filter(e => e.type === 'input-status').map(e => e.data.status), ['sent', 'unknown']);
});

test('Stop permits the receipt write already started after an accepted ACK', async t => {
  const f = await fixture(t);
  const note = f.post('accepted before Stop');
  const delivered = f.link.delivered.bind(f.link);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  f.link.delivered = async (...args) => { entered.resolve(); await release.promise; return delivered(...args); };
  const task = f.check();
  await entered.promise;
  const stop = f.manager.stopChat(f.chatId);
  assert.equal(f.readmark(note), undefined);
  assert.equal(f.session.stoppingInput, true);
  release.resolve();
  await task; await stop;
  assert.equal(f.readmark(note)?.by, 'inline');
  assert.equal(f.inputs().length, 1);
});

test('storage recovery does not accept an unresolved start and retries only an accepted receipt', async t => {
  const f = await fixture(t);
  const health = f.manager.health(f.chatId);
  health.delays = [10000];
  const note = f.post('gated-start');
  const delivered = f.link.delivered.bind(f.link);
  const tokens = [];
  f.link.delivered = async (agent, batch) => {
    tokens.push(batch.token);
    if (tokens.length === 1) throw Error('test receipt write failed before marking');
    return delivered(agent, batch);
  };
  const task = f.check();
  await until(() => f.session.inputBlock()?.kind === 'input', 'unknown tracked input');
  health.fail({ kind: 'unreadable', detail: 'test pre-accept fault' });
  await f.manager.retryStorage(f.chatId);
  assert.deepEqual(tokens, []);
  assert.equal(f.readmark(note), undefined);
  assert.equal(f.inputs().length, 1);
  f.release('start'); f.release('ack');
  await task;
  assert.equal(health.fault?.kind, 'unreadable');
  assert.ok(f.live.acceptedDelivery);
  assert.equal(f.readmark(note), undefined);
  await f.manager.retryStorage(f.chatId);
  await until(() => !f.live.acceptedDelivery && !f.live.deliveryTask, 'receipt confirmed after retry');
  assert.equal(f.readmark(note)?.by, 'inline');
  assert.equal(f.inputs().length, 1);
  assert.equal(tokens.length, 2);
  assert.equal(tokens[0], tokens[1]);
  assert.equal(f.live.acceptedDelivery, null);
});

test('acceptance during a storage outage retains the mark without another send', async t => {
  const f = await fixture(t);
  const health = f.manager.health(f.chatId);
  health.delays = [10000];
  const note = f.post('gated-start');
  let receipts = 0;
  const delivered = f.link.delivered.bind(f.link);
  f.link.delivered = async (...args) => { receipts++; return delivered(...args); };
  const task = f.check();
  await until(() => f.session.inputBlock(), 'start awaiting');
  health.fail({ kind: 'unreadable', detail: 'test fault while awaiting ACK' });
  f.release('start'); f.release('ack');
  await task;
  assert.ok(f.live.acceptedDelivery);
  assert.equal(receipts, 0);
  assert.equal(f.readmark(note), undefined);
  await f.manager.retryStorage(f.chatId);
  await until(() => !f.live.acceptedDelivery && !f.live.deliveryTask, 'accepted receipt recovered');
  assert.equal(f.readmark(note)?.by, 'inline');
  assert.equal(receipts, 1);
  assert.equal(f.inputs().length, 1);
});

test('an accepted batch is marked with its original token after the provider exits', async t => {
  const f = await fixture(t);
  const marker = 'accepted before exit';
  const note = f.post(marker + ' hold-result');
  const health = f.manager.health(f.chatId);
  health.delays = [10000];
  const delivered = f.link.delivered.bind(f.link);
  const tokens = [];
  f.link.delivered = async (agent, batch) => {
    tokens.push(batch.token);
    if (tokens.length === 1) throw Error('test storage fault before the mark');
    return delivered(agent, batch);
  };

  await f.check();
  assert.equal(f.live.acceptedDelivery.note.token, tokens[0]);
  assert.equal(f.readmark(note), undefined);
  f.session.child.kill();
  await until(() => f.live.state === 'failed' && !f.live.session, 'provider exited');
  assert.equal(f.live.acceptedDelivery.note.token, tokens[0]);

  await f.manager.retryStorage(f.chatId);
  assert.equal(f.live.session, null);
  assert.equal(health.fault, null);
  assert.equal(f.live.acceptedDelivery, null);
  assert.equal(f.readmark(note)?.token, tokens[0]);
  assert.deepEqual(tokens, [tokens[0], tokens[0]]);

  const next = f.post('new addressed note');
  f.manager.startMember(f.chatId, f.agentId);
  await f.live.startTask;
  assert.equal(f.live.session.threadId, f.session.threadId);
  await f.live.deliveryTask;
  assert.equal(f.readmark(next)?.by, 'inline');
  assert.equal(f.inputs().filter(row => row.params.input[0].text.includes(marker)).length, 1);
  assert.equal(f.inputs().filter(row => row.params.input[0].text.includes('new addressed note')).length, 1);
});

test('provider exit and resume during an in-flight mark retain the debt after an ambiguous write', async t => {
  const f = await fixture(t);
  const marker = 'accepted before ambiguous mark';
  const note = f.post(marker + ' hold-result');
  const health = f.manager.health(f.chatId);
  health.delays = [10000];
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const delivered = f.link.delivered.bind(f.link), pending = f.link.pending.bind(f.link);
  const events = [];
  f.link.pending = (...args) => { events.push('pending'); return pending(...args); };
  f.link.delivered = async (agent, batch) => {
    events.push(batch.token);
    if (events.length === 2) {
      entered.resolve();
      await release.promise;
      await delivered(agent, batch);
      throw Error('test response lost after committing the mark');
    }
    return delivered(agent, batch);
  };

  const task = f.check();
  await entered.promise;
  const token = f.live.acceptedDelivery.note.token;
  assert.deepEqual(events, ['pending', token]);
  f.session.child.kill();
  await until(() => f.live.state === 'failed' && !f.live.session, 'provider exited during the mark');
  assert.equal(f.live.deliveryTask, task);
  assert.equal(f.live.acceptedDelivery.note.token, token);
  const next = f.post('next note after in-flight mark');
  f.manager.startMember(f.chatId, f.agentId);
  await f.live.startTask;
  assert.equal(f.live.session.threadId, f.session.threadId);
  assert.deepEqual(events, ['pending', token], 'resume cannot offer another batch while the mark is in progress');
  release.resolve();
  await task;
  assert.equal(f.readmark(note)?.token, token);
  assert.equal(f.live.acceptedDelivery.note.token, token);

  await f.manager.retryStorage(f.chatId);
  await f.live.deliveryTask;
  assert.equal(f.readmark(note)?.token, token);
  assert.equal(f.readmark(next)?.by, 'inline');
  assert.deepEqual(events.slice(0, 4), ['pending', token, token, 'pending']);
  assert.equal(events.filter(event => event === token).length, 2);
  assert.equal(f.inputs().filter(row => row.params.input[0].text.includes(marker)).length, 1);
});

for (const fault of ['missing', 'replaced']) {
  test('receipt recovery retains the original debt while storage is ' + fault, async t => {
    const f = await fixture(t);
    const note = f.post('note belongs to the original store');
    const health = f.manager.health(f.chatId);
    health.delays = [10000];
    const delivered = f.link.delivered.bind(f.link);
    const tokens = [];
    f.link.delivered = async (agent, batch) => {
      tokens.push(batch.token);
      if (tokens.length === 1) throw Error('test error before delivery');
      return delivered(agent, batch);
    };
    await f.check();
    f.session.child.kill();
    await until(() => f.live.state === 'failed' && !f.live.session, 'provider exited');
    const store = path.join(f.chat.store, 'store.git');
    const saved = path.join(f.root, 'saved.git'), foreign = path.join(f.root, 'foreign.git');
    if (fault === 'replaced') Store.create(foreign, { chatId: 'another-chat' });
    renameSync(store, saved);
    try {
      if (fault === 'replaced') {
        renameSync(foreign, store);
        const view = await f.manager.retryStorage(f.chatId);
        assert.equal(view.storageFault?.kind, 'replaced', 'the receipt worker rejects another chat’s Git identity');
        assert.equal(new Store(store).listMessages().length, 0);
      }
      await assert.rejects(f.manager.retryStorage(f.chatId), { code: 'storage-unavailable' });
      assert.equal(health.fault?.kind, fault);
      assert.equal(health.fault?.phase, 'stopped');
      assert.equal(f.live.acceptedDelivery.note.token, tokens[0]);
    } finally {
      if (fault === 'replaced') renameSync(store, foreign);
      renameSync(saved, store);
    }
    assert.equal(f.readmark(note), undefined);
    await f.manager.retryStorage(f.chatId);
    assert.equal(f.live.session, null);
    assert.equal(f.live.acceptedDelivery, null);
    assert.equal(f.readmark(note)?.token, tokens[0]);
    assert.ok(tokens.every(token => token === tokens[0]));
    assert.equal(f.inputs().length, 1);
  });
}

test('provider exit cancels an unknown start without recording it as delivered', async t => {
  const f = await fixture(t);
  const note = f.post('gated-start never acknowledged');
  let marks = 0;
  const delivered = f.link.delivered.bind(f.link);
  f.link.delivered = (...args) => { marks++; return delivered(...args); };
  const task = f.check();
  await until(() => f.session.inputBlock()?.kind === 'input', 'start timed out');
  f.session.child.kill();
  await task;
  await until(() => f.live.state === 'failed' && !f.live.session, 'provider exited');
  await f.manager.retryStorage(f.chatId);
  assert.equal(f.live.heldDelivery, null);
  assert.equal(f.live.acceptedDelivery, null);
  assert.equal(marks, 0);
  assert.equal(f.readmark(note), undefined);
});

for (const startedFirst of [false, true]) {
  test('a late start ACK permits a steer while the original turn is active, started ' + (startedFirst ? 'first' : 'last'), async t => {
    const f = await fixture(t);
    const note = f.post('gated-start hold-result' + (startedFirst ? ' started-before-ack' : ''));
    const task = f.check();
    let nativeStarted;
    const notify = f.session.onNotification.bind(f.session);
    f.session.onNotification = message => {
      notify(message);
      if (message.method === 'turn/started') nativeStarted = message.params.turn.id;
    };
    await until(() => f.session.inputBlock()?.kind === 'input', 'start timed out');
    f.release('start');
    if (startedFirst) {
      await until(() => nativeStarted, 'turn/started before ACK');
      assert.equal(f.session.inputBlock()?.kind, 'input');
      assert.equal(f.readmark(note), undefined);
      f.release('ack');
      await task;
    } else {
      await task;
      assert.equal(nativeStarted, undefined);
      assert.equal(f.session.inputBlock(), null);
      f.release('ack');
      await until(() => nativeStarted, 'turn/started after ACK');
    }
    assert.equal(f.readmark(note)?.by, 'inline');
    assert.equal(f.live.turn, nativeStarted);
    assert.equal(f.session.inputBlock(), null);
    assert.equal(f.session.isIdle(), false);
    const input = f.manager.sendInput(f.chatId, f.agentId, { text: 'steer after late ACK', whenBusy: 'steer' });
    assert.equal(input.queued, false);
    await until(() => f.inputs().length === 2, 'steer on wire');
    assert.equal(f.inputs()[1].method, 'turn/steer');
    assert.equal(f.inputs()[1].params.expectedTurnId, nativeStarted);
    assert.equal(f.log().some(event => event.type === 'turn-completed'), false);
    assert.deepEqual(f.controls(), []);
    f.release('result');
  });
}

test('late start ACK preserves a separate unknown steer and the pending model change', async t => {
  const f = await fixture(t, { startTimeout: 1800 });
  const note = f.post('gated-start started-before-ack hold-result');
  const task = f.check();
  f.release('start');
  await until(() => f.live.turn, 'native turn started while start RPC is pending');
  assert.equal(f.send('ack-steer-overlap').queued, false);
  await until(() => f.session.startFlight.uncertain && [...f.session.steers].some(steer => steer.status === 'unknown'),
    'both RPC outcomes are unknown');
  f.release('ack');
  await task;
  assert.equal(f.readmark(note)?.by, 'inline');
  assert.equal(f.session.startFlight.uncertain, null);
  assert.equal(f.session.inputBlock()?.kind, 'input');
  assert.equal(f.send('held by unknown steer').queued, true);
  await f.change();
  f.release('overlap');
  await until(() => !f.session.inputBlock(), 'steer ACK received');
  assert.equal(f.settings().status, 'waiting');
  assert.equal(f.session.isIdle(), false);
  assert.equal(f.send('held by model change').queued, true);
  assert.equal(f.inputs().length, 2);
  assert.deepEqual(f.controls(), []);
  f.release('result');
  await until(() => f.inputs().length === 4, 'owner queue resumed at idle');
  assert.equal(f.settings().status, 'accepted');
  assert.equal(f.controls().length, 1);
  assert.match(f.inputs()[2].params.input[0].text, /held by unknown steer/);
  assert.match(f.inputs()[3].params.input[0].text, /held by model change/);
});

test('late tracked ACK consumes only captured context and preserves the newer Telegram instruction receipt', async t => {
  const f = await fixture(t, { controller: true });
  const settings = () => JSON.parse(readFileSync(f.settingsFile, 'utf8'));
  f.send('hold-result');
  await until(() => f.live.turn, 'controller turn');
  await f.service.configure({ accessScope: 'personal' });
  const note = f.post('ack-steer-context keep-awaiting', true);
  const batch = f.check();
  await until(() => f.inputs().some(row => row.params.input[0].text.includes('ack-steer-context')), 'older packet on wire');
  const revisionBefore = settings().deliveredInstructionRevision;
  assert.notEqual(revisionBefore, 'bundled-2:1:personal:external');
  assert.equal(f.readmark(note), undefined);
  await f.service.configure({ accessScope: 'program' });
  f.send('newer context from owner');
  await until(() => f.inputs().some(row => row.params.input[0].text.includes('newer context from owner')), 'newer accepted context');
  await until(() => f.session.steers.size === 2 && [...f.session.steers].at(-1)?.status === 'accepted', 'newer ACK');
  const newerRevision = settings().deliveredInstructionRevision;
  assert.equal(newerRevision, 'bundled-2:2:program:external');
  await f.service.configure({ accessScope: 'personal' });
  f.live.rosterContext = true;
  const roster = f.live.rosterContext;
  f.chat.agents[0].session.contextPending = 'Newer pending context';
  f.release('context');
  await batch;
  assert.equal(f.readmark(note)?.by, 'inline');
  assert.equal(settings().deliveredInstructionRevision, newerRevision);
  assert.equal(f.live.rosterContext, roster);
  assert.equal(f.chat.agents[0].session.contextPending, 'Newer pending context');
  f.send('consume new context');
  await until(() => f.inputs().some(row => row.params.input[0].text.includes('consume new context')), 'newest context sent');
  assert.equal(settings().deliveredInstructionRevision, 'bundled-2:3:personal:external');
  assert.match(f.inputs().at(-1).params.input[0].text, /Newer pending context/);
  f.release('result');
});
