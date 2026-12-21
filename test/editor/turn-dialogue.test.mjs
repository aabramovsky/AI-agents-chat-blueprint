import test from 'node:test';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { prepareDesktop } from '../../src/editor/native/desktop.mjs';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, readdirSync, renameSync, unlinkSync, existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { setup, refs } from './turn-fixture.mjs';
import { openManager } from '../../src/editor/manager.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const usage = { input: 101, cached: 92, output: 11, reasoning: 3 };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==','base64');
test('dialogue: old unmeasured turns, filtered pagination, recovered context stays private', async t => {
  const { record, json, api, turn, journal, manager, chat } = await setup(t);
  assert.equal((await json('/token-usage?scope=all')).turns, 0);
  assert.equal(existsSync(journal.file), false);
  for (let n = 1; n <= 74; n++) record('turn-completed', { outcome: 'ok' });
  record('input', { source: 'system', delivery: 'turn', text: 'private-path' });
  record('turn-started', { turnId: 'T' });
  record('input', { source: 'system', systemKind: 'recovery', delivery: 'steer', text: 'private-native-id', membershipContext: 'private-roster' });
  record('input', { source: 'system', systemKind: 'initial-prompt', delivery: 'steer', text: 'visible prompt' });
  record('text', { itemId: 'x', text: 'duplicate' });
  record('text', { itemId: 'x', text: 'answer' });
  record('turn-completed', { outcome: 'ok', turnId: 'T', usage });
  record('turn-completed', { outcome: 'failed', cost: { amount: 0.005, unit: 'USD', source: 'opencode-reported' } });
  const { rows: [row], turns, measured, before } = await json('/token-usage');
  assert.deepEqual([row.number, turns, measured, before], [75,76,1,null]);
  const ref = row.turnRef;
  const endpoint = turn(ref);
  assert.equal((await api(endpoint, null, '')).status, 401);
  for (const prop of ['generation','digest','projectId'])
    assert.equal((await api(turn({ ...ref, [prop]: 'f'.repeat(64) }))).status, 409);
  assert.equal((await api(turn({ ...ref, endSeq: 1000 }))).status, 404);
  const view = await json(endpoint);
  assert.equal(view.next, undefined);
  assert.equal(view.previous, undefined);
  assert.equal(view.header.usage.input, 101);
  assert.equal(view.events[0].link, 'approximate');
  assert.doesNotMatch(JSON.stringify(view), /private-|duplicate/);
  assert.deepEqual(view.events.map(e => e.text), ['System input, text hidden','Session recovery','visible prompt','answer']);
  const md = await json(turn(ref, { snapshotId: view.snapshotId }, '/export'), {});
  assert.doesNotMatch(readFileSync(md.path, 'utf8'), /private-|duplicate/);
  for (let n = 0; n < 100; n++) record('turn-completed', { outcome: 'ok' });
  const { rows, before: cursor } = await json('/token-usage?scope=all');
  assert.equal(rows.length, 100);
  assert.equal(cursor, 76);
  const earlier = await json('/token-usage?scope=all&before=' + cursor);
  assert.equal(earlier.rows[0].cost.amount, 0.005);
  assert.equal('input' in earlier.rows[0], false);
  assert.deepEqual((await json(turn(rows.at(-1).turnRef, { scope: 'all' }))).previous, earlier.rows[0].turnRef);
  assert.equal(manager.tokenHistory(chat.id, 'b').turns, 0);
  assert.deepEqual((await json('/token-usage')).rows[0].turnRef, ref);
});

test('dialogue: late acceptance, one immutable snapshot across parts, pages and file access', async t => {
  const { manager, chat, record, json, turn, api, journal, home, getCookie } = await setup(t);
  journal.partBytes = 16000;
  const file = await manager.attachments(chat.id, 'a').add({ name: 'image.png', bytes: png });
  const { id, name, mode, size, mime } = file;
  const input = { runId: 'r', inputId: 'i', tracking: 1, delivery: 'turn', source: 'owner' };
  record('input', { ...input, text: 'late', attachments: [{ id, name, mode, size, mime }] });
  record('turn-started', { turnKey: 'k' });
  record('tool', { itemId: 'one', status: 'started', name: 'tool' });
  for (let i = 0; i < 206; i++) record('text', { itemId: String(i), text: 'line-' + i + ' '.repeat(80) });
  record('tool', { itemId: 'one', status: 'failed', output: 'fail' });
  record('turn-completed', { turnKey: 'k', outcome: 'ok', usage });
  assert.ok(journal.number >= 2);
  const ref = (await json('/token-usage')).rows[0].turnRef;
  const old = await json(turn(ref));
  assert.equal(old.events.length, 200);
  assert.equal(old.header.tools, 1);
  assert.equal(old.header.errors, 1);
  assert.equal(old.unknown[0].text, 'late');
  record('input-status', { ...input, turnKey: 'k', status: 'accepted' });
  record('text', { text: 'x'.repeat(17000) });
  const later = await json(turn(ref, { snapshotId: old.snapshotId, cursor: old.cursor }));
  assert.equal(later.events.length, 8);
  assert.equal(later.cursor, null);
  const current = await json(turn(ref));
  const { snapshotId, cursor } = current;
  assert.equal(current.events[0].link, 'confirmed');
  assert.equal(current.unknown.length, 0);
  assert.equal((await api(turn(ref, { snapshotId, cursor: old.cursor }))).status, 409);
  assert.equal((await api(turn(ref, { snapshotId }), undefined, await getCookie())).status, 409);
  const preview = (s, seq = 1) => turn(ref, { snapshotId: s, attachmentId: id, inputSeq: seq }, '/preview');
  assert.equal((await api(preview(old.snapshotId))).status, 404);
  assert.equal((await api(preview(snapshotId, 2))).status, 404);
  const image = await api(preview(snapshotId));
  assert.equal(image.status, 200, String(image.status));
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  const save = turn(ref, { snapshotId }, '/export');
  assert.equal((await api(save, { path: '../test' })).status, 400);
  const md = readFileSync((await json(save, {})).path, 'utf8');
  assert.match(md, /late/);
  assert.match(md, /line-205/);
  assert.doesNotMatch(md, /xxxxx/);
  assert.equal(md.includes(file.path), false);
  const part = journal.parts.pathOf(journal.number - 1);
  const original = readFileSync(part, 'utf8');
  assert.match(original, /accepted/);
  writeFileSync(part, original.replace('accepted', 'rejected'));
  for (const endpoint of [preview(snapshotId), turn(ref, { snapshotId, cursor }), save])
    assert.equal((await api(endpoint, endpoint === save ? {} : undefined)).status, 409);
  assert.equal(readdirSync(path.join(home,'exports')).length, 1);
  writeFileSync(part, original);
});

test('dialogue: four accepted steers, queued owner and a preview fault cannot touch delivery or storage', async t => {
  const { manager, chat, record, journal, json, api, turn } = await setup(t);
  const file = await manager.attachments(chat.id, 'a').add({ name: 'visible.png', bytes: png });
  await manager.startChat(chat.id);
  const live = manager.agentRuntime(chat.id, 'a');
  const session = live.session;
  const calls = [];
  for (const key of ['send', 'interrupt', 'close']) {
    const original = session[key].bind(session);
    session[key] = (...args) => { calls.push(key); return original(...args); };
  }
  const send = (text, options) => manager.sendInput(chat.id, 'a', { text, ...options });
  const waitFor = async predicate => {
    for (let i = 0; i < 500; i++) {
      if (predicate()) return;
      await pause(20);
    }
    assert.fail('fake turn did not finish');
  };
  send('/hold', { attachments: [file.id] });
  assert.ok(send('queued', { whenBusy: 'queue' }).queued);
  for (let i = 0; i < 4; i++) assert.equal(send('edit ' + i, i ? {} :
    { origin: { source: 'telegram', telegramChatId: 'secret-chat' } }).queued, false);
  await waitFor(() => journal.dialogue.state.rows.length === 2);
  const list = await json('/token-usage?scope=all');
  assert.deepEqual([list.turns, list.measured], [2, 0]);
  const [second, first] = list.rows;
  const view = await json(turn(first.turnRef, { scope: 'all' }));
  const inputs = view.events.filter(e => e.type === 'input');
  assert.deepEqual(inputs.map(e => e.text), ['/hold','edit 0','edit 1','edit 2','edit 3']);
  assert.ok(inputs.every(e => e.link === 'confirmed'));
  assert.equal(inputs[1].channel, 'telegram');
  assert.doesNotMatch(JSON.stringify(view), /secret-chat|membershipContext/);
  const next = await json(turn(second.turnRef, { scope: 'all' }));
  assert.deepEqual(next.events.filter(e => e.type === 'input').map(e => e.text), ['queued']);
  assert.ok(next.events[0].queuedAt);
  send('/hold');
  const health = manager.health(chat.id), guardFile = manager.storage.paths.guardFile;
  const preview = turn(first.turnRef, { scope: 'all', snapshotId: view.snapshotId,
    attachmentId: file.id, inputSeq: inputs[0].seq }, '/preview');
  const writes = journal.last;
  const inspect = manager.storage.inspectHistory.bind(manager.storage);
  manager.storage.inspectHistory = () => { throw Error('transient failure'); };
  assert.equal((await api(preview)).status, 409);
  manager.storage.inspectHistory = inspect;
  renameSync(guardFile, guardFile + '.off');
  try {
    assert.equal((await api(preview)).status, 409);
    assert.equal(existsSync(guardFile), false);
  } finally { renameSync(guardFile + '.off', guardFile); }
  writeFileSync(file.path, 'different');
  assert.equal((await api(preview)).status, 409);
  assert.equal(health.view(), null);
  assert.equal(health.timer, null);
  assert.equal(journal.last, writes);
  assert.equal(live.state, 'busy');
  assert.deepEqual(calls, Array(7).fill('send'));
  assert.ok((await json(turn(first.turnRef, { scope: 'all', snapshotId: view.snapshotId }))).events.length);
  await manager.stopChat(chat.id);
  assert.deepEqual((await json(turn(first.turnRef, { scope: 'all' }))).turnRef, first.turnRef);
});

test('dialogue: rebuild from immutable parts keeps a late ACK and the original end key', async t => {
  const { journal, record, options, manager, chat, host } = await setup(t);
  journal.partBytes = 500;
  record('input', { tracking: 1, inputId: 'late', runId: 'R', text: 'test' });
  record('turn-started', { turnKey: 'T' });
  record('turn-completed', { turnKey: 'T', usage });
  const before = manager.tokenHistory(chat.id, 'a');
  record('text', { text: 'one'.repeat(256) });
  record('input-status', { inputId: 'late', runId: 'R', turnKey: 'T', status: 'accepted' });
  record('text', { text: 'two'.repeat(256) });
  assert.ok(journal.number >= 3);
  const originals = journal.chain.closed.map(c => readFileSync(journal.parts.pathOf(c.number)));
  await host.close();
  await manager.close();
  for (const rebuild of [false, true]) {
    if (rebuild) unlinkSync(journal.parts.paths.index);
    const restored = await openManager(options);
    try {
      const seen = [];
      restored.storage.journalOptions = { onRead: file => seen.push(file) };
      assert.deepEqual(restored.tokenHistory(chat.id, 'a'), before);
      const j = restored.storage.journal(chat.id, 'a');
      assert.equal(j.dialogue.select(j.dialogue.state.rows[0]).get(1).link, 'confirmed');
      assert.equal(seen.length, rebuild ? j.number + 1 : 1);
      originals.forEach((bytes, i) => assert.deepEqual(bytes, readFileSync(j.parts.pathOf(i))));
    } finally { await restored.close(); }
  }
});

test('dialogue: an unchanged index cannot vouch for different bytes in an earlier closed part', async t => {
  const { journal, record, json, api, turn, manager, options, chat, host, home } = await setup(t);
  journal.partBytes = 1000;
  record('turn-started', { turnKey: 'first' });
  record('text', { text: 'original-A' });
  record('turn-completed', { turnKey: 'first', usage });
  record('notice', { text: 'x'.repeat(1100) });
  journal.partBytes = 32000;
  const begin = record('turn-started', { turnKey: 'later' });
  record('text', { text: 'answer' });
  record('turn-completed', { turnKey: 'later', usage });
  assert.ok(journal.chain.closed[0].last < begin.seq);
  const ref = (await json('/token-usage')).rows[0].turnRef;
  const { snapshotId } = await json(turn(ref));
  const original = readFileSync(journal.file, 'utf8');
  assert.match(original, /original-A/);
  writeFileSync(journal.file, original.replace('original-A', 'original-B'));
  assert.equal((await api(turn(ref, { snapshotId }, '/export'), {})).status, 409);
  assert.equal((await api(turn(ref))).status, 409);
  assert.equal(existsSync(path.join(home, 'exports')), false);
  await host.close();
  await manager.close();

  const restored = await openManager(options);
  try {
    const reads = [];
    restored.storage.journalOptions = { onRead: file => reads.push(file) };
    const page = restored.tokenHistory(chat.id, 'a');
    assert.ok(page.problem);
    assert.ok(page.rows.every(row => !row.turnRef));
    const { TurnViews } = await import('../../src/editor/turn-view.mjs');
    const views = new TurnViews(restored);
    const open = () => views.request('me', chat.id, 'a', String(ref.endSeq), refs(ref));
    assert.throws(open, e => e.code === 'conflict');
    assert.equal(restored.health(chat.id).view(), null);
    writeFileSync(journal.file, original);
    assert.deepEqual(restored.tokenHistory(chat.id, 'a').rows[0].turnRef, ref);
    reads.length = 0;
    assert.equal(open().events[0].text, 'answer');
    assert.ok(!reads.includes(journal.file), 'a freshly verified prefix is reusable');
  } finally { await restored.close(); }
});

test('dialogue: successful dispatch determines replay order across pages, files and reversed ACKs', async t => {
  const { manager, chat, journal, record, json, api, turn } = await setup(t);
  journal.partBytes = 8000;
  const file = await manager.attachments(chat.id, 'a').add({ name: 'replay.png', bytes: png });
  const { id, name, mode, size, mime } = file;
  const input = (inputId, delivery, attachments) => record('input', {
    inputId, delivery, tracking: 1, runId: 'run', source: 'owner', text: 'prompt-' + inputId, attachments,
  }).seq;
  const status = (inputId, attemptId, status, turnKey = 'second') => record('input-status', {
    inputId, attemptId, status, turnKey, runId: 'run', delivery: inputId === 'B' ? 'turn' : 'steer',
  });
  record('turn-started', { turnKey: 'first' });
  const a = input('A', 'steer', [{ id, name, mode, size, mime }]);
  status('A', 'old', 'sent', 'first');
  status('A', 'old', 'unknown', 'first');
  record('turn-completed', { turnKey: 'first', usage });
  record('notice', { text: 'x'.repeat(8100) });
  const b = input('B', 'turn');
  status('B', 'new', 'sent');
  record('turn-started', { turnKey: 'second' });
  for (let i = 0; i < 199; i++) record('text', { text: 'update-' + i });
  status('A', 'old', 'rejected', 'first');
  status('A', 'retry', 'sent');
  const c = input('C', 'steer');
  status('C', 'last', 'sent');
  for (const [name, attempt] of [['C', 'last'], ['A', 'retry'], ['B', 'new']])
    status(name, attempt, 'accepted');
  record('text', { text: 'final-answer' });
  record('turn-completed', { turnKey: 'second', usage });
  const [second, first] = (await json('/token-usage')).rows;
  assert.deepEqual((await json(turn(first.turnRef))).events, []);
  const ref = second.turnRef;
  const { events, cursor, snapshotId } = await json(turn(ref));
  assert.equal(events[0].seq, b);
  assert.equal(events.at(-1).text, 'update-198');
  const next = await json(turn(ref, { cursor, snapshotId }));
  assert.deepEqual(next.events.map(e => e.text), ['prompt-A', 'prompt-C', 'final-answer']);
  assert.deepEqual(next.events.slice(0, 2).map(e => e.seq), [a, c]);
  assert.deepEqual(next.events[0].attempts.map(e => e.status), ['sent','unknown','rejected','sent','accepted']);
  const image = await api(turn(ref, { snapshotId, inputSeq: a, attachmentId: id }, '/preview'));
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  const md = readFileSync((await json(turn(ref, { snapshotId }, '/export'), {})).path, 'utf8');
  assert.match(md, /prompt-B.*update-198.*prompt-A.*replay\.png.*prompt-C.*final-answer/s);
  assert.equal(md.match(/prompt-A/g).length, 1);
});

test('dialogue: OpenCode requires delivery in one continuous execution, also for a resumed input', async () => {
  const { TurnHistory } = await import('../../src/editor/turn-history.mjs');
  const { sessionFingerprint, rememberOpenCodeInputs } = await import('../../src/editor/input-trace.mjs');
  const { OpenCodeSession } = await import('../../src/editor/providers/opencode-session.mjs');
  const dialogue = new TurnHistory();
  const add = (type, data) => dialogue.add({ seq: dialogue.state.last + 1, type, data });
  const lookedUp = [], delivered = [];
  const session = Object.assign(Object.create(OpenCodeSession.prototype), {
    id: 'ses_here', location: { project: { id: 'p' }, directory: 'D' },
    selected: { model: {}, ref: {} }, flight: { id: 'msg_new' }, approvals: new Set(),
    inspectInput: async id => { lookedUp.push(id); return 'inbox'; },
    emit: (type, data) => {
      if (type === 'input-delivered') {
        delivered.push(data.messageId);
        add('input-status', { ...live.receipts.get(data.messageId), status: 'accepted', turnKey: 'K' });
      }
    },
  });
  const info = { sessionId: session.id, profileId: 'test' };
  const agent = { id: 'a', provider: 'opencode', generation: 'g' }, chat = { id: 'c' };
  const binding = sessionFingerprint(chat, agent, session, info);
  const live = { session };
  add('session', {});
  for (const [n, messageId] of ['msg_old', 'msg_batch'].entries()) {
    add('input', { runId: 'previous', tracking: 1, inputId: 'i' + n, correlation: { messageId, binding, attemptId: messageId } });
    add('input-status', { runId: 'previous', inputId: 'i' + n, status: 'unknown' });
  }
  add('session', {});
  const recover = fingerprint => rememberOpenCodeInputs(live, { dialogue }, fingerprint, data => add('input-status', data), 'msg_batch');
  recover(sessionFingerprint(chat, agent, session, { ...info, profileId: 'other' }));
  assert.equal(live.receipts.size, 0);
  recover(binding);
  await pause(0);
  assert.deepEqual(lookedUp, ['msg_old']);
  assert.equal(live.receipts.size, 2);
  add('input', { runId: 'current', tracking: 1, inputId: 'msg_new' });
  add('input-status', { runId: 'current', inputId: 'msg_new', status: 'admitted' });
  add('turn-started', { turnKey: 'K' });
  const emit = (seq, inboxID, sessionID = session.id) => session.onEvent({
    type: inboxID ? 'session.inbox.delivered' : 'session.execution.started',
    data: { sessionID, inboxID }, durable: { aggregateID: session.id, seq },
  });
  emit(10); emit(11, 'msg_old', 'ses_other'); emit(11, 'msg_old'); emit(11, 'msg_old');
  emit(12, 'msg_batch'); emit(14, 'msg_new');
  assert.deepEqual(delivered, ['msg_old','msg_batch']);
  add('turn-completed', { turnKey: 'K' });
  const links = dialogue.select(dialogue.state.rows[0]);
  assert.deepEqual([...links.values()].map(v => v.link), ['confirmed','confirmed','unknown']);
});

async function openCodeStream(t) {
  const { OpenCodeSession } = await import('../../src/editor/providers/opencode-session.mjs');
  const id = 'ses_gap';
  let session;
  const driver = {
    id: 'opencode', label: 'OpenCode test',
    discover: async () => ({ ok: true, models: [{ id: 'p/m', label: 'M', efforts: [] }], permissions: ['ask'] }),
    open(_options, emit) {
      session = Object.assign(Object.create(OpenCodeSession.prototype), {
        id, emit, selected: { model: { limit: { context: 1000 } }, ref: { id: 'm', providerID: 'p' } },
        idle: { changed() {} }, input: new AbortController(), approvals: new Set(),
        ready: Promise.resolve({ sessionId: id, profileId: 'test', model: 'p/m' }),
        initialized: true, close: async () => {},
        send(_text, _files, { messageId, trace }) {
          assert.ok(this.isIdle());
          this.flight = { id: messageId, replyPending: false, uncertain: false, completed: false };
          trace.attempt('turn').report('admitted', null);
        },
      });
      return session;
    },
  };
  const { manager, chat, journal, json, turn } = await setup(t, driver);
  await manager.startChat(chat.id);
  const live = manager.agentRuntime(chat.id, 'a');
  const send = text => {
    manager.sendInput(chat.id, 'a', { text });
    return session.flight.id;
  };
  const evt = (seq, type, extra = {}) => session.onEvent({
    id: 'e-' + seq, type: type.startsWith('permission.') ? type : 'session.' + type,
    data: { sessionID: id, ...extra }, durable: { aggregateID: id, seq },
  });
  const step = (seq, assistantMessageID, input) => {
    evt(seq, 'step.started', { assistantMessageID, model: { providerID: 'p', id: 'm' } });
    evt(seq + 1, 'text.ended', { assistantMessageID, ordinal: 0, text: 'reply-' + assistantMessageID });
    evt(seq + 2, 'step.ended', { assistantMessageID, tokens: { input, output: 8, reasoning: 1, cache: { read: 4, write: 0 } } });
  };
  return { session, live, journal, json, turn, send, evt, step, manager, chat };
}

for (const close of ['form.replied', 'form.cancelled']) {
  test('dialogue: OpenCode ' + close + ' after a gap preserves only the matching attempt', async t => {
    const { session, live, journal, send, evt, manager, chat } = await openCodeStream(t);
    const calls = [];
    session.lifecycle = new AbortController();
    session.endpoint = '/api/session/' + session.id;
    session.request = async (method, url) => {
      calls.push([method, url.split('?')[0]]);
      if (method !== 'DELETE') throw new Error('offline');
    };
    send('prompt');
    evt(1, 'execution.started');
    const { turnKey, runId } = live;
    const form = (seq, type, id, sessionID = session.id) => {
      const data = { id, sessionID };
      session.onEvent({ type, durable: { seq, aggregateID: session.id },
        data: type === 'form.created' ? { form: { ...data, metadata: { kind: 'question' },
          fields: [{ key: 'q0', type: 'string', description: 'Choice?', custom: true }] } } : data });
    };
    form(2, 'form.created', 'frm_first');
    form(3, 'form.created', 'frm_other');
    const [first, other] = live.questions.keys();
    const answer = { answers: [{ text: 'original answer' }] };
    await assert.rejects(manager.answerQuestion(chat.id, 'a', first, answer), { code: 'conflict' });
    form(5, close, 'frm_first', 'ses_foreign');
    assert.equal(live.questions.size, 2);
    form(5, close, 'frm_first');
    form(5, close, 'frm_first');
    const warnings = journal.events.filter(e => e.data.code === 'question-unconfirmed');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].data.text, /original answer/);
    assert.deepEqual([warnings[0].data.level, warnings[0].data.turnKey, warnings[0].data.runId],
      ['warning', turnKey, runId]);
    assert.notEqual(live.turnKey, turnKey);
    assert.equal(live.questions.size, 0);
    await assert.rejects(manager.answerQuestion(chat.id, 'a', other, answer), { code: 'conflict' });
    const base = session.endpoint + '/form/';
    assert.deepEqual(calls, [['POST', base + 'frm_first/reply'], ['GET', base + 'frm_first'], ['DELETE', base + 'frm_other']]);
    evt(6, 'execution.succeeded');
  });
}

test('dialogue: missing OpenCode start after A saves only the observed suffix of B and drains C once', async t => {
  const { session, live, journal, json, turn, send, evt, step, manager, chat } = await openCodeStream(t);
  const a = send('prompt-A');
  evt(1, 'inbox.enqueued', { inboxID: a });
  evt(2, 'execution.started');
  evt(3, 'inbox.delivered', { inboxID: a });
  step(4, 'A', 3);
  evt(7, 'execution.succeeded');
  assert.ok(session.isIdle());
  const b = send('prompt-B');
  evt(8, 'inbox.enqueued', { inboxID: b });
  // Missing execution.started at 9. Neither a foreign session nor an
  // unsequenced delivery can create a fragment or advance the cursor.
  evt(10, 'inbox.delivered', { inboxID: b, sessionID: 'ses_other' });
  session.onEvent({ type: 'session.inbox.delivered', data: { sessionID: session.id, inboxID: b } });
  assert.ok(!session.turn);
  evt(10, 'inbox.delivered', { inboxID: b });
  evt(10, 'inbox.delivered', { inboxID: b });
  step(11, 'B', 10);
  assert.ok(manager.sendInput(chat.id, 'a', { text: 'prompt-C', whenBusy: 'queue' }).queued);
  evt(13, 'execution.succeeded');
  evt(14, 'execution.succeeded', { sessionID: 'ses_other' });
  session.onEvent({ type: 'session.execution.succeeded', data: { sessionID: session.id } });
  assert.equal(session.flight.id, b);
  assert.equal(live.queue.length, 1);
  evt(14, 'execution.succeeded');
  await pause(0);
  const c = session.flight.id;
  assert.notEqual(c, b);
  assert.equal(live.queue.length, 0);
  assert.equal(live.state, 'busy');
  assert.equal(journal.events.filter(e => e.type === 'turn-started').length, 1);
  assert.equal(journal.events.filter(e => e.data.text === 'prompt-C').length, 1);
  evt(14, 'execution.succeeded');
  evt(15, 'inbox.delivered', { inboxID: b }); // other message in this session
  evt(16, 'execution.succeeded');
  assert.equal(session.flight.id, c);
  assert.ok(!session.turn);
  evt(17, 'execution.started');
  evt(18, 'inbox.delivered', { inboxID: c });
  step(19, 'C', 19);
  evt(22, 'execution.succeeded');
  assert.equal(live.state, 'idle');
  assert.equal(session.isIdle(), true);
  const rows = (await json('/token-usage')).rows;
  assert.deepEqual(rows.map(r => r.input), [23, 14, 7]);
  const [last, middle, first] = await Promise.all(rows.map(r => json(turn(r.turnRef))));
  assert.deepEqual(first.events.map(e => e.text), ['prompt-A', 'reply-A']);
  assert.deepEqual(last.events.map(e => e.text), ['prompt-C', 'reply-C']);
  assert.deepEqual(middle.events.map(e => e.text), ['reply-B']);
  assert.deepEqual(middle.unknown.map(e => e.text), ['prompt-B']);
  assert.equal(middle.unknown[0].attempts.at(-1).status, 'admitted');
  assert.equal(middle.header.incomplete, true);
  assert.equal(middle.header.started, undefined);
  assert.equal(middle.header.duration, null);
  const md = readFileSync((await json(turn(rows[1].turnRef, { snapshotId: middle.snapshotId }, '/export'), {})).path, 'utf8');
  assert.match(md, /incomplete/);
  assert.match(md, /reply-B/);
  assert.doesNotMatch(md, /prompt-|reply-A|reply-C/);
});

test('dialogue: repeated OpenCode gaps cannot release a queued prompt on an unsequenced terminal', async t => {
  const { session, live, journal, manager, chat, send, evt, step } = await openCodeStream(t);
  const a = send('prompt-A');
  evt(1, 'inbox.enqueued', { inboxID: a });
  evt(2, 'execution.started');
  evt(3, 'inbox.delivered', { inboxID: a });
  step(4, 'A', 3);
  evt(7, 'execution.succeeded');
  const b = send('prompt-B');
  evt(8, 'inbox.enqueued', { inboxID: b });
  evt(10, 'inbox.delivered', { inboxID: b }); // start 9 lost
  evt(12, 'text.ended', { assistantMessageID: 'msg_b', ordinal: 0, text: 'suffix-B' }); // 11 lost too
  assert.ok(manager.sendInput(chat.id, 'a', { text: 'prompt-C', whenBusy: 'queue' }).queued);
  const countC = () => journal.events.filter(e => e.data.text === 'prompt-C').length;
  for (const outcome of ['succeeded', 'interrupted', 'failed']) {
    for (const durable of [undefined, { aggregateID: session.id }, { aggregateID: session.id, seq: 12 },
      { aggregateID: session.id, seq: '13' }, { aggregateID: 'ses_other', seq: 13 }]) {
      session.onEvent({ type: 'session.execution.' + outcome, data: { sessionID: session.id }, durable });
    }
  }
  await pause(0);
  assert.equal(session.lastSequence, 12);
  assert.equal(session.flight.id, b);
  assert.equal(session.flight.completed, false);
  assert.equal(live.queue.length, 1);
  assert.equal(countC(), 0);
  assert.equal(journal.dialogue.state.rows.length, 1);
  assert.ok(journal.events.some(e => e.data.text === 'suffix-B'));
  evt(13, 'execution.succeeded');
  await pause(0);
  const c = session.flight.id;
  assert.notEqual(c, b);
  assert.equal(countC(), 1);
  assert.equal(live.queue.length, 0);
  assert.equal(journal.dialogue.state.rows.length, 2);
  assert.equal(journal.dialogue.state.rows[1].incomplete, true);
  evt(13, 'execution.succeeded');
  evt(14, 'execution.started');
  evt(15, 'inbox.delivered', { inboxID: c });
  session.onEvent({ type: 'session.execution.failed', data: { sessionID: session.id } });
  assert.equal(session.flight.id, c);
  evt(16, 'execution.interrupted');
  assert.equal(journal.dialogue.state.rows.length, 3);
  assert.equal(session.isIdle(), true);
  assert.equal(countC(), 1);
});

test('dialogue: missed OpenCode terminal, duplicate, new start and detached tail cannot merge executions', async t => {
  const { session, live, journal, json, turn, send, evt, step } = await openCodeStream(t);
  const a = send('prompt-A');
  evt(1, 'execution.started');
  evt(2, 'inbox.delivered', { inboxID: a });
  step(3, 'A', 40);
  evt(6, 'tool.input.started', { id: 'tool-a', name: 'shell' });
  evt(7, 'permission.asked', { id: 'per_a', action: 'shell' });
  assert.equal(live.tools.size, 1);
  assert.equal(live.approvals.size, 1);
  evt(9, 'execution.started'); // lost completion at 8
  evt(9, 'execution.started');
  assert.equal(live.state, 'busy');
  assert.equal(live.tools.size + live.approvals.size + session.approvals.size, 0);
  assert.equal(live.turnContext, undefined);
  evt(10, 'inbox.delivered', { inboxID: 'msg_foreign' });
  step(11, 'B', 20);
  evt(14, 'execution.succeeded');
  assert.equal(journal.dialogue.state.rows.length, 1);
  const ref = (await json('/token-usage')).rows[0].turnRef;
  const view = await json(turn(ref));
  assert.deepEqual(view.events.map(e => e.text), ['reply-B']);
  assert.equal(view.header.incomplete, true);
  assert.equal(view.header.usage.input, 24);
  assert.equal(view.unknownCount, 0);
  const md = readFileSync((await json(turn(ref, { snapshotId: view.snapshotId }, '/export'), {})).path, 'utf8');
  assert.match(md, /reply-B/);
  assert.doesNotMatch(md, /prompt-A|reply-A/);

  const c = send('prompt-C');
  evt(15, 'execution.started');
  evt(16, 'inbox.delivered', { inboxID: c });
  evt(17, 'permission.asked', { id: 'per_c', action: 'shell' });
  assert.equal(live.state, 'waiting-approval');
  step(19, 'detached', 45); // no known beginning after the gap
  assert.equal(live.state, 'busy');
  assert.equal(live.approvals.size + session.approvals.size, 0);
  evt(22, 'execution.succeeded');
  const detached = await json(turn((await json('/token-usage?scope=all')).rows[0].turnRef, { scope: 'all' }));
  assert.equal(detached.header.incomplete, true);
  assert.deepEqual(detached.events, []);
  assert.ok(journal.events.some(e => e.data.text === 'reply-detached'));
  const d = send('prompt-D');
  evt(23, 'execution.started');
  evt(24, 'inbox.delivered', { inboxID: d });
  step(25, 'D', 15);
  evt(28, 'execution.succeeded');
  const rows = (await json('/token-usage')).rows;
  assert.deepEqual(rows.map(row => row.input), [19, 24]);
  const next = await json(turn(rows[0].turnRef));
  assert.equal(next.header.incomplete, false);
  assert.deepEqual(next.events.map(e => e.text), ['prompt-D','reply-D']);
  assert.equal(next.events[0].link, 'confirmed');

  // A distinct start supersedes the old execution even with no seq gap.
  const e = send('prompt-E');
  evt(29, 'execution.started');
  evt(30, 'inbox.delivered', { inboxID: e });
  evt(31, 'execution.started');
  step(32, 'F', 3);
  evt(35, 'execution.succeeded');
  const fresh = await json(turn((await json('/token-usage')).rows[0].turnRef));
  assert.deepEqual(fresh.events.map(e => e.text), ['reply-F']);
  assert.equal(fresh.header.usage.input, 7);
  assert.equal(fresh.header.incomplete, true);
});

test('dialogue: a truncated tail leaves completed history visible with a warning and disables export', async t => {
  const { json, api, record, turn, journal } = await setup(t);
  record('turn-started', { turnId: 't' });
  record('text', { text: 'complete' });
  record('turn-completed', { turnId: 't', usage });
  const ref = (await json('/token-usage')).rows[0].turnRef;
  const original = readFileSync(journal.file, 'utf8') + '{"seq":4,"type":"text"';
  writeFileSync(journal.file, original);
  journal.load();
  const summary = await json('/token-usage');
  assert.ok(summary.problem);
  assert.deepEqual(summary.rows[0].turnRef, ref);
  const view = await json(turn(ref));
  assert.equal(view.header.incomplete, true);
  assert.equal(view.events[0].text, 'complete');
  assert.equal((await api(turn(ref, { snapshotId: view.snapshotId }, '/export'), {})).status, 409);
  assert.equal(readFileSync(journal.file, 'utf8'), original);
});

test('dialogue: native WebView2 opens a stopped turn and saves a server-side file', {
  skip: process.platform !== 'win32' || process.arch !== 'x64', timeout: 80000,
}, async t => {
  const { host, chat, record, home, json, turn } = await setup(t);
  record('turn-started', { turnId: 'assigned' });
  record('turn-completed', { outcome: 'ok', turnId: 'assigned', usage });
  const { snapshotId } = await json(turn((await json('/token-usage')).rows[0].turnRef));
  const { revision, previewId } = await json('/../../tasks/preview',
    { revision: 0, kind: 'assign', title: 'Linked task', snapshotId });
  const { focus } = await json('/../../tasks/commit', { revision, previewId, operationId: randomUUID() });
  record('input', { delivery: 'turn', source: 'owner', text: 'Original question' });
  record('turn-started', { turnId: '1' });
  record('text', { done: true, text: '**Test response**', channel: 'answer' });
  record('turn-completed', { outcome: 'ok', turnId: '1', usage });
  const temp = scratch('turn-web');
  t.after(() => cleanup(temp));
  const executable = await prepareDesktop(temp);
  const testPage = `
    if (location.origin === ${JSON.stringify(host.origin)}) {
      sessionStorage.setItem('selection', JSON.stringify(${JSON.stringify({
        selectedProject: chat.projectId, selectedChat: chat.id, selectedAgent: 'a',
      })}));
      window.addEventListener('DOMContentLoaded', async () => {
        const wait = async selector => {
          for (let n = 0; n < 250; n++) {
            const node = document.querySelector(selector);
            if (node) return node;
            await new Promise(r => setTimeout(r, 40));
          }
          throw Error(selector);
        };
        try {
          (await wait('.token-control')).click();
          const checked = await wait('.token-list tbody input');
          checked.click();
          const linked = await wait('.token-list tbody tr:nth-child(2)');
          for (const [type, detail] of [['click', 1], ['click', 2], ['dblclick', 2]])
            linked.cells[2].dispatchEvent(new MouseEvent(type, { bubbles: true, detail }));
          await wait('.task-dialog .task-sums');
          const task = document.querySelector('.task-dialog');
          if (task.querySelector('h2').textContent !== 'Linked task · ${focus.slice(0, 6)}') throw Error('wrong task');
          task.close();
          if (!checked.checked || linked.querySelector('input').checked || !linked.matches('[aria-current=true]'))
            throw Error('opening the linked task changed the checkboxes or lost the highlight');
          (await wait('.token-dialog .dialog-footer .primary')).click();
          await wait('.turn-dialog[aria-labelledby="turn-title"] .turn-values');
          const title = document.querySelector('#turn-title');
          if (!title.textContent.startsWith('Turn 1 ·')) throw Error('linked turn is not accessible');
          title.closest('dialog').close();
          (await wait('.selection-bar button:not(:disabled):first-of-type')).click();
          if ((await wait('.selection-dialog .markdown strong')).textContent !== 'Test response') throw Error('group');
          await new Promise(resolve => {
            const group = document.querySelector('.selection-dialog');
            group.addEventListener('close', resolve, { once: true });
            group.close();
          });
          (await wait('.token-list tbody tr')).dispatchEvent(new MouseEvent('dblclick'));
          const reply = (await wait('.turn-dialog .markdown strong')).textContent;
          (await wait('.turn-dialog .dialog-footer .primary')).click();
          (await wait('.turn-note .primary')).click();
          for (let n = 0; n < 100 && !document.querySelector('.turn-note').textContent.includes('dialogue.md'); n++)
            await new Promise(r => setTimeout(r, 40));
          window.__result = JSON.stringify({ reply, saved: document.querySelector('.turn-note').textContent.includes('dialogue.md') });
        } catch (error) { window.__result = JSON.stringify({ error: String(error) }); }
        document.title = 'done';
      });
    }
  `;
  const template = readFileSync(new URL('./fixtures/composer.ps1', import.meta.url), 'utf8');
  const ps = template.slice(0, template.indexOf('$app = ')) + template.slice(template.indexOf('$form = '));
  const script = ps.replace('$view.CoreWebView2.NavigateToString($html)', () => `
  $registered = $view.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(@'
${testPage}
'@)
  Wait-Task $registered
  $view.CoreWebView2.Navigate('${host.windowUrl()}')
  `);
  const probe = path.join(temp, 'view.ps1');
  writeFileSync(probe, '\uFEFF' + script);
  const run = promisify(execFile);
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', probe,
    '-Root', fileURLToPath(new URL('../../', import.meta.url)), '-Scratch', temp, '-Executable', executable], {
    windowsHide: true, env: { ...process.env, TMP: temp, TEMP: temp }, timeout: 61000,
  });
  assert.deepEqual(JSON.parse(stdout), { reply: 'Test response', saved: true });
  const folders = readdirSync(path.join(home, 'exports'));
  assert.equal(folders.length, 1);
  assert.match(readFileSync(path.join(home, 'exports', folders[0], 'dialogue.md'), 'utf8'), /Original question/);
});
