// Telegram transport of the machine bridge, through the editor's Telegram bridge and its one poller.
// Two machines pair and exchange frames over an in-memory Bot API; the owner's messages keep working.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTelegramBridge } from '../../src/editor/telegram/bridge.mjs';
import { createBotApi, TelegramError } from '../../src/editor/telegram/bot-api.mjs';
import { createMachineRegistry } from '../../src/editor/machines/registry.mjs';
import { createTelegramTransport } from '../../src/editor/machines/telegram-transport.mjs';
import { encodeControl, decodeControl, encodeFrame, encodeRecord, decodeRecord, peekFrame, toText, FRAME_MAX } from '../../src/editor/machines/wire.mjs';
import { createFakeTelegram, until, OWNER } from './machines-fake-telegram.mjs';
import { programError } from '../../src/editor/layout.mjs';

const BOTS = { win: { id: 810001, username: 'win_machine_bot' }, mac: { id: 810002, username: 'mac_machine_bot' }, rogue: { id: 810003, username: 'rogue_machine_bot' } };
const fast = { groupIntervalMs: 10, privateIntervalMs: 10, retryMs: 10, maxRetryMs: 40 };
const ID = '20261204-120000_win-coordinator_status_0123456789ab.md';

function memorySecrets(value) {
  let token = value;
  return { describe: () => ({ stored: true, kind: 'memory', canStore: true }), load: async () => token, save: async next => { token = next; }, clear: async () => { token = null; } };
}
function fakeSecretFactory() {
  const values = new Map();
  return file => ({ async load() { return values.get(file) ?? null; }, async save(v) { values.set(file, v); }, async clear() { values.delete(file); } });
}
function fakeManager() {
  return { events: new EventEmitter(), inputs: [], snapshot: () => ({ schema: 1, projects: [], chats: [] }),
    sendInput(chatId, agentId, input) { this.inputs.push({ chatId, agentId, ...input }); return { inputId: 'x', queued: false }; } };
}

/** One machine: registry, transport and the editor's Telegram bridge with the transport as its peer handler. */
async function machine(t, tg, root, name, { active = true, handlers = {} } = {}) {
  const home = path.join(root, name);
  const registry = createMachineRegistry({ home, secretStoreFactory: fakeSecretFactory() });
  await registry.configure({ address: name, displayName: name });
  const received = [], problems = [];
  const transport = createTelegramTransport({
    knownBot: registry.knownBot, acceptsHello: registry.acceptsHello, isActive: () => typeof active === 'function' ? active() : active, limits: { spacingMs: 0 },
    onProblem: problem => problems.push(problem),
    async onFrame({ bytes, botId }) {
      const { kind } = peekFrame(bytes);
      if (kind === 'hello') { const answer = await registry.handleHello(bytes, { botId }); await transport.send({ botId, username: answer.peer.username }, answer.reply); }
      else if (kind === 'ready') await registry.ready(bytes, { botId });
      else received.push(await registry.open(bytes, { botId }));
    },
  });
  const manager = fakeManager();
  const bridge = createTelegramBridge({ home, manager, peerHandler: transport, ...handlers,
    options: { apiBase: tg.apiBase, fetch: tg.fetch, pollSeconds: 1, secretStore: memorySecrets(tg.token(BOTS[name].id)), outbox: fast, handlerTimeoutMs: 400 } });
  t.after(() => bridge.close());
  await bridge.configure({ enabled: true, ownerId: OWNER, machineName: name });
  await bridge.start();
  await until(() => bridge.status().state === 'online', `${name} online`);
  return { name, bot: BOTS[name], registry, transport, bridge, manager, received, problems };
}

function workspace(t) {
  const root = mkdtempSync(path.join(process.env.ACHAT_TEST_TMP ?? os.tmpdir(), 'machines-transport-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, tg: createFakeTelegram({ bots: Object.values(BOTS) }) };
}

async function pair(a, b) {
  const { invitation, text } = await a.registry.invite({ bot: a.bot });
  const { frame } = await b.registry.accept(text, { bot: b.bot });
  await b.transport.send({ botId: a.bot.id, username: a.bot.username }, frame);
  await until(() => b.registry.getPeer(invitation.pairId)?.state === 'ready', 'pair ready on both sides');
  assert.equal(a.registry.getPeer(invitation.pairId).state, 'ready');
  return invitation.pairId;
}

test('two machines pair over Telegram and exchange text and document frames with exact bytes', async t => {
  const { root, tg } = workspace(t);
  const win = await machine(t, tg, root, 'win'), mac = await machine(t, tg, root, 'mac');
  assert.equal(win.bridge.status().peer.botToBot, true);
  assert.equal(tg.botToBot(BOTS.win.id), true);
  const pairId = await pair(win, mac);

  const heads = await win.registry.seal(pairId, { kind: 'heads', body: encodeControl({ heads: [{ seq: 0 }] }) });
  const attachment = Buffer.alloc(200 * 1024); for (let i = 0; i < attachment.length; i++) attachment[i] = (i * 31) & 255;
  const message = Buffer.from('---\nschema-version: 3\n---\nбайты как есть\r\n', 'utf8');
  const body = encodeRecord({ conversationId: pairId, origin: win.registry.identity().installationId, seq: 1, id: ID, bytes: message, attachments: [{ name: 'data.bin', bytes: attachment }] });
  const record = await win.registry.seal(pairId, { kind: 'record', body });
  const peer = { botId: mac.bot.id, username: mac.bot.username };
  assert.equal((await win.transport.send(peer, heads.frame)).via, 'text');
  assert.equal((await win.transport.send(peer, record.frame)).via, 'document');
  await until(() => mac.received.length === 2, 'both frames on mac');
  assert.deepEqual(mac.received.map(item => item.header.packetId), [heads.packetId, record.packetId]);
  assert.deepEqual(decodeControl(mac.received[0].body), { heads: [{ seq: 0 }] });
  const got = decodeRecord(mac.received[1].body);
  assert.ok(got.bytes.equals(message));
  assert.ok(got.attachments[0].bytes.equals(attachment));
  const upload = tg.sent.find(item => item.method === 'sendDocument');
  assert.equal(upload.params.caption, 'ACB1');
  assert.equal(upload.params.document.name, `acb1-${record.packetId}.bin`);

  // One poller per bot, nothing for the owner, no echo.
  assert.equal(tg.pollers(BOTS.win.id), 1);
  assert.equal(tg.pollers(BOTS.mac.id), 1);
  assert.deepEqual([...win.manager.inputs, ...mac.manager.inputs], []);
  assert.equal(tg.sent.filter(item => item.params.chat_id === OWNER).length, 0);
  assert.equal(mac.bridge.status().counters.peer, 3);           // the hello went to win; mac took ready, heads and record
  assert.equal(win.bridge.status().counters.peer, 1);
  assert.deepEqual(mac.problems, []);
});

test("the owner's messages behave as before beside the peer handler", async t => {
  const { root, tg } = workspace(t);
  const controls = [];
  const win = await machine(t, tg, root, 'win', { handlers: { onControl: async text => { controls.push(text); return `ответ: ${text}`; } } });
  tg.ownerMessage(BOTS.win.id, { text: '/start' });
  await until(() => win.bridge.status().control.telegramBound, 'control bound');
  tg.ownerMessage(BOTS.win.id, { text: 'привет' });
  await until(() => controls.length === 1, 'owner text handled');
  // The outbox may join this answer with the one to /start into one block when both wait.
  await until(() => tg.sent.some(item => item.params.chat_id === OWNER && item.params.text?.includes('ответ: привет')), 'owner answered');
  // A bot's plain text, and a stranger's ACB1-looking text, are not owner input and get no answer.
  tg.inject(BOTS.win.id, { from: { id: BOTS.rogue.id, is_bot: true, username: BOTS.rogue.username }, chat: { id: BOTS.rogue.id, type: 'private' }, text: 'привет, я бот' });
  tg.inject(BOTS.win.id, { from: { id: BOTS.rogue.id, is_bot: true, username: BOTS.rogue.username }, chat: { id: BOTS.rogue.id, type: 'private' }, text: '/stop' });
  await until(() => win.bridge.status().counters.received === 4, 'four updates seen');
  await win.bridge.settled();
  assert.deepEqual(controls, ['привет']);
  assert.equal(win.bridge.status().counters.peer, 0);
  assert.equal(tg.sent.filter(item => item.params.chat_id === BOTS.rogue.id).length, 0);
});

test('a wrong bot, a forwarded frame and unexpected documents are dropped before any download', async t => {
  const { root, tg } = workspace(t);
  const win = await machine(t, tg, root, 'win'), mac = await machine(t, tg, root, 'mac');
  const pairId = await pair(win, mac);
  const sealed = await win.registry.seal(pairId, { kind: 'ack', body: encodeControl({ through: 1 }) });
  const rogue = createBotApi({ token: tg.token(BOTS.rogue.id), apiBase: tg.apiBase, fetch: tg.fetch });
  await rogue.call('setMySettings', { can_communicate_with_bots: true });
  // The rogue bot replays a frame it saw: right MAC, wrong bot.
  await rogue.call('sendMessage', { chat_id: `@${BOTS.mac.username}`, text: toText(sealed.frame) });
  await rogue.sendDocument({ chat_id: `@${BOTS.mac.username}`, caption: 'ACB1' }, { name: `acb1-${sealed.packetId}.bin`, bytes: sealed.frame });
  // A frame of the real neighbour, but forwarded; and documents of the neighbour with a bad size or caption.
  const fromWin = { from: { id: BOTS.win.id, is_bot: true, username: BOTS.win.username }, chat: { id: BOTS.win.id, type: 'private' } };
  tg.inject(BOTS.mac.id, { ...fromWin, text: toText(sealed.frame), forward_origin: { type: 'user', date: 1 } });
  tg.inject(BOTS.mac.id, { ...fromWin, caption: 'ACB1', document: { ...tg.document(sealed.frame, FRAME_MAX + 1), file_name: `acb1-${sealed.packetId}.bin` } });
  tg.inject(BOTS.mac.id, { ...fromWin, caption: 'other', document: { ...tg.document(sealed.frame), file_name: `acb1-${sealed.packetId}.bin` } });
  tg.inject(BOTS.mac.id, { ...fromWin, caption: 'ACB1', document: { ...tg.document(sealed.frame), file_name: 'run.exe' } });
  await until(() => mac.problems.length === 6, 'six drops reported');
  assert.deepEqual(mac.problems.map(problem => problem.code), ['unknown-bot', 'unknown-bot', 'forwarded', 'too-large', 'malformed', 'malformed']);
  assert.deepEqual(mac.received, []);
  assert.equal(tg.calls.filter(call => call.botId === BOTS.mac.id && (call.method === 'getFile' || call.method === 'download')).length, 0);
  assert.deepEqual(mac.manager.inputs, []);
  assert.ok(!JSON.stringify(mac.problems).includes(tg.token(BOTS.mac.id)));
});

test('without bot-to-bot on the neighbour a send fails visibly, and an inactive handler enables nothing', async t => {
  const { root, tg } = workspace(t);
  const win = await machine(t, tg, root, 'win'), mac = await machine(t, tg, root, 'mac', { active: false });
  assert.equal(mac.bridge.status().peer.botToBot, null);
  assert.equal(tg.calls.filter(call => call.botId === BOTS.mac.id && call.method === 'setMySettings').length, 0);
  const frame = encodeFrame({ kind: 'ack', pairId: '00000000-0000-4000-8000-000000000001', from: '00000000-0000-4000-8000-000000000002', to: '00000000-0000-4000-8000-000000000003', packetId: '00000000-0000-4000-8000-000000000004' }, Buffer.from('{}'), Buffer.alloc(32));
  const failed = await win.transport.send({ botId: BOTS.mac.id, username: BOTS.mac.username }, frame).catch(error => error);
  assert.ok(failed instanceof TelegramError);
  assert.equal(failed.code, 403);
});

test('refreshPeer enables bot-to-bot after the first invitation without restarting the owner poller', async t => {
  const { root, tg } = workspace(t);
  let winActive = false, macActive = false;
  const controls = [];
  const win = await machine(t, tg, root, 'win', { active: () => winActive, handlers: { onControl: async text => { controls.push(text); return 'ok'; } } });
  const mac = await machine(t, tg, root, 'mac', { active: () => macActive });
  assert.equal(win.bridge.status().peer.botToBot, null);
  assert.equal(await win.bridge.refreshPeer().then(peer => peer.botToBot), null);        // still nothing to do
  const { text } = await win.registry.invite({ bot: win.bot });
  winActive = true;
  assert.deepEqual(await win.bridge.refreshPeer(), { botToBot: true });
  const { frame } = await mac.registry.accept(text, { bot: mac.bot });
  macActive = true;
  assert.deepEqual(await mac.bridge.refreshPeer(), { botToBot: true });
  assert.deepEqual(await mac.bridge.refreshPeer(), { botToBot: true });                    // a repeat changes nothing
  assert.equal(tg.calls.filter(call => call.botId === BOTS.mac.id && call.method === 'setMySettings').length, 1);
  await mac.transport.send({ botId: win.bot.id, username: win.bot.username }, frame);
  await until(() => mac.registry.peers()[0]?.state === 'ready', 'pair ready after refresh');
  // The owner's connection was never restarted: one getMe per bot, one poller, and the owner still answered.
  assert.equal(tg.calls.filter(call => call.botId === BOTS.win.id && call.method === 'getMe').length, 1);
  assert.equal(tg.pollers(BOTS.win.id), 1);
  tg.ownerMessage(BOTS.win.id, { text: '/start' });
  await until(() => win.bridge.status().control.telegramBound, 'control bound');
  tg.ownerMessage(BOTS.win.id, { text: 'после связи' });
  await until(() => controls.length === 1, 'owner text handled');
  // No neighbour left: the handler is stopped and bot messages go back to the owner filter, which ignores them.
  winActive = false;
  assert.deepEqual(await win.bridge.refreshPeer(), { botToBot: null });
  assert.equal(win.transport.status().online, false);
});

test('Telegram refusing bot-to-bot leaves the owner bridge online', async t => {
  const { root, tg } = workspace(t);
  tg.fail('setMySettings', { error_code: 400, description: 'Bad Request: method is unavailable' });
  const controls = [];
  const win = await machine(t, tg, root, 'win', { handlers: { onControl: async text => { controls.push(text); return 'ok'; } } });
  assert.equal(win.bridge.status().peer.botToBot, false);
  assert.match(win.bridge.status().lastError.text, /переписку ботов/);
  tg.ownerMessage(BOTS.win.id, { text: '/start' });
  await until(() => win.bridge.status().control.telegramBound, 'control bound');
  tg.ownerMessage(BOTS.win.id, { text: 'задача' });
  await until(() => controls.length === 1, 'owner text handled');
});

// ---- the transport alone, with a stub Bot API ----------------------------------------------------

function stubApi() {
  const api = { calls: [], active: 0, most: 0, release: null,
    async call(method, params) { api.calls.push({ method, params }); if (api.failNext) { const e = api.failNext; api.failNext = null; throw e; } return { message_id: api.calls.length }; },
    async sendDocument(params, file) { api.calls.push({ method: 'sendDocument', params, file }); return { message_id: api.calls.length }; },
    async downloadFile(fileId) {
      api.active += 1; api.most = Math.max(api.most, api.active);
      try { await new Promise(resolve => { api.waiters.push(resolve); }); return api.files.get(fileId); } finally { api.active -= 1; }
    },
    waiters: [], files: new Map(),
  };
  return api;
}
const botMessage = (botId, more) => ({ message_id: 1, date: 1, from: { id: botId, is_bot: true, username: `bot_${botId}` }, chat: { id: botId, type: 'private' }, ...more });
const someFrame = (packetId = crypto.randomUUID()) => encodeFrame({ kind: 'ack', pairId: crypto.randomUUID(), from: crypto.randomUUID(), to: crypto.randomUUID(), packetId }, Buffer.from('{}'), Buffer.alloc(32));

test('at most 20 frames wait per neighbour and they are handed over in order', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const seen = [], problems = [];
  const transport = createTelegramTransport({ knownBot: id => id === 1 ? 'pair-1' : null, onProblem: p => problems.push(p.code),
    async onFrame({ bytes }) { await gate; seen.push(peekFrame(bytes).packetId); } });
  const api = stubApi();
  transport.onReady({ api, bot: { id: 9 } });
  const ids = [];
  for (let i = 0; i < 25; i++) { const frame = someFrame(); ids.push(peekFrame(frame).packetId); assert.equal(transport.handleUpdate(botMessage(1, { text: toText(frame) }), { api }), true); }
  assert.deepEqual(problems, Array(5).fill('overflow'));
  release();
  await transport.settled();
  assert.deepEqual(seen, ids.slice(0, 20));
  transport.onStop();
});

test('a handler failure keeps its descriptor only while the cut reason is whole; a foreign reason stays literal', async () => {
  const failures = [programError('errors.machines.notReady'), programError('errors.machines.frameRejected', { detail: 'x'.repeat(300) }),
    Object.assign(new Error('EPERM: provider words'), { i18n: undefined })];
  const problems = [];
  let index = 0;
  const transport = createTelegramTransport({ knownBot: () => 'pair-1', onProblem: p => problems.push(p), async onFrame() { throw failures[index++]; } });
  const api = stubApi();
  transport.onReady({ api, bot: { id: 9 } });
  for (let i = 0; i < 3; i++) transport.handleUpdate(botMessage(1, { text: toText(someFrame()) }), { api });
  await transport.settled();
  transport.onStop();
  assert.deepEqual(problems.map(p => [p.code, p.detail.length <= 200, p.detailI18n?.key ?? null]), [
    ['handler', true, 'errors.machines.notReady'], ['handler', true, null], ['handler', true, null]]);
  assert.equal(problems[0].detail, failures[0].message);
  assert.equal(problems[1].detail, failures[1].message.slice(0, 200), 'the cut canonical text, without a translation that would restore it');
  assert.equal(problems[2].detail, 'EPERM: provider words');
});

test('one document downloads at a time, and its declared size and name must match the frame', async () => {
  const seen = [], problems = [];
  const transport = createTelegramTransport({ knownBot: id => `pair-${id}`, onProblem: p => problems.push(p.code), async onFrame({ bytes }) { seen.push(peekFrame(bytes).packetId); } });
  const api = stubApi();
  transport.onReady({ api, bot: { id: 9 } });
  const first = someFrame(), second = someFrame(), wrong = someFrame();
  api.files.set('f1', first); api.files.set('f2', second); api.files.set('f3', wrong);
  const doc = (botId, fileId, frame, name = `acb1-${peekFrame(frame).packetId}.bin`) =>
    botMessage(botId, { caption: 'ACB1', document: { file_id: fileId, file_name: name, file_size: frame.length } });
  transport.handleUpdate(doc(1, 'f1', first), { api });
  transport.handleUpdate(doc(2, 'f2', second), { api });
  transport.handleUpdate(doc(3, 'f3', wrong, `acb1-${peekFrame(first).packetId}.bin`), { api });   // name of another frame
  await until(() => api.waiters.length === 1, 'first download started');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(api.active, 1);
  while (seen.length + problems.length < 3) { api.waiters.shift()?.(); await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.equal(api.most, 1);
  assert.deepEqual(seen, [peekFrame(first).packetId, peekFrame(second).packetId]);
  assert.deepEqual(problems, ['download']);
  transport.onStop();
});

test('sending respects pacing per neighbour and the retry_after of a 429', async () => {
  const transport = createTelegramTransport({ knownBot: () => null, onFrame: async () => {}, limits: { spacingMs: 200 } });
  const api = stubApi();
  transport.onReady({ api, bot: { id: 9 } });
  const peer = { botId: 1, username: 'peer_one_bot' };
  const started = Date.now();
  await transport.send(peer, someFrame());
  await transport.send(peer, someFrame());
  assert.ok(Date.now() - started >= 190, 'second frame waited for the spacing');
  api.failNext = new TelegramError('rate', 'Telegram отклонил sendMessage: Too Many Requests', { method: 'sendMessage', code: 429, retryAfter: 1 });
  await assert.rejects(transport.send(peer, someFrame()), error => error.kind === 'rate');
  const after = Date.now();
  await transport.send(peer, someFrame());
  assert.ok(Date.now() - after >= 900, 'the next frame waited for retry_after');
  assert.deepEqual(api.calls.map(call => call.params.chat_id), Array(4).fill('@peer_one_bot'));
  transport.onStop();
  await assert.rejects(transport.send(peer, someFrame()), error => error.kind === 'network');
});

test('a stop cancels the sends of its session: one waiting for its turn, one uploading, and none survives into the next', async () => {
  const transport = createTelegramTransport({ knownBot: () => null, onFrame: async () => {}, limits: { spacingMs: 60000 } });
  const api = stubApi();
  const uploads = [];
  api.sendDocument = (params, file, { signal }) => new Promise((resolve, reject) => {
    api.calls.push({ method: 'sendDocument', params, file }); uploads.push(signal);
    signal.addEventListener('abort', () => reject(new TelegramError('network', 'Telegram недоступен (sendDocument): остановлено')), { once: true });
  });
  transport.onReady({ api, bot: { id: 9 } });
  const one = { botId: 1, username: 'peer_one_bot' }, two = { botId: 2, username: 'peer_two_bot' };
  const big = encodeFrame({ kind: 'ack', pairId: crypto.randomUUID(), from: crypto.randomUUID(), to: crypto.randomUUID(), packetId: crypto.randomUUID() }, Buffer.alloc(8000, 7), Buffer.alloc(32));
  await transport.send(one, someFrame());                          // the next frame to `one` waits a minute
  const waiting = transport.send(one, someFrame());
  const queued = transport.send(one, someFrame());                 // behind it in the same turn
  const uploading = transport.send(two, big);                      // no caller signal: only the stop can end it
  await until(() => uploads.length === 1, 'upload started');
  const started = Date.now();
  transport.onStop();
  const results = await Promise.allSettled([waiting, queued, uploading]);
  assert.ok(Date.now() - started < 1000, 'the stop did not wait for the spacing or the upload');
  assert.deepEqual(results.map(result => result.status), ['rejected', 'rejected', 'rejected']);
  assert.ok(results.every(result => result.reason?.kind === 'network'), JSON.stringify(results.map(result => result.reason?.message)));
  assert.equal(uploads[0].aborted, true);
  assert.deepEqual(api.calls.map(call => call.method), ['sendMessage', 'sendDocument']);   // nothing went after the stop

  // A send while stopped fails at once; after a restart a new send goes, and a caller's own signal still cancels.
  await assert.rejects(transport.send(one, someFrame()), error => error.kind === 'network');
  transport.onReady({ api, bot: { id: 9 } });
  api.sendDocument = async (params, file) => { api.calls.push({ method: 'sendDocument', params, file }); return { message_id: 99 }; };
  assert.equal((await transport.send(two, big)).via, 'document');
  const caller = new AbortController();
  const mine = transport.send(two, someFrame(), { signal: caller.signal });
  caller.abort();
  await assert.rejects(mine, error => error.kind === 'network');
  assert.equal(transport.status().online, true, 'a caller abort does not stop the transport');
  transport.onStop();
});

test('closing the Telegram bridge cancels an upload in flight instead of waiting for it', async t => {
  const { root, tg } = workspace(t);
  const win = await machine(t, tg, root, 'win'), mac = await machine(t, tg, root, 'mac');
  const pairId = await pair(win, mac);
  const body = encodeRecord({ conversationId: pairId, origin: win.registry.identity().installationId, seq: 1, id: ID, bytes: Buffer.from('---\nschema-version: 3\n---\nx\n'), attachments: [{ name: 'data.bin', bytes: Buffer.alloc(64 * 1024, 1) }] });
  const record = await win.registry.seal(pairId, { kind: 'record', body });
  const release = tg.hold('upload');
  t.after(release);
  const sending = win.transport.send({ botId: mac.bot.id, username: mac.bot.username }, record.frame);
  await until(() => tg.calls.some(call => call.botId === BOTS.win.id && call.method === 'sendDocument'), 'upload started');
  const started = Date.now();
  await win.bridge.close();
  await assert.rejects(sending, error => error.kind === 'network');
  assert.ok(Date.now() - started < 3000, `close waited ${Date.now() - started} ms`);
  assert.equal(win.transport.status().online, false);
  assert.equal(mac.received.length, 0);
});
