import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTelegramBridge } from '../../src/editor/telegram/bridge.mjs';
import { startFakeTelegram, until, OWNER, STRANGER, TOKEN, BOT } from './telegram-fake-api.mjs';

const GROUP = -1001, OTHER_GROUP = -1002;
const fast = { groupIntervalMs: 10, privateIntervalMs: 10, retryMs: 10, maxRetryMs: 40 };

function memorySecrets(initial = null) {
  let token = initial;
  return { describe: () => ({ stored: token !== null, kind: token ? 'memory' : 'none', canStore: true }), load: async () => token,
    save: async value => { token = value; }, clear: async () => { token = null; } };
}

async function setup(t, { token = TOKEN, settings = { enabled: true, ownerId: OWNER, machineName: 'винда' }, handlers = {}, start = true, fake = null, home = null, options = {} } = {}) {
  home ??= mkdtempSync(join(process.env.ACHAT_TEST_TMP || tmpdir(), 'editor-telegram-'));
  const own = !fake;
  fake ??= await startFakeTelegram();
  const chats = [
    { id: 'chat-1', projectId: 'p-1', name: 'Сборка', agents: [{ id: 'coordinator', name: 'Координатор' }, { id: 'coder', name: 'Кодер' }] },
    { id: 'chat-2', projectId: 'p-1', name: 'Второй', agents: [{ id: 'solo', name: 'Соло' }] },
    { id: 'chat-control', projectId: 'p-1', name: 'control', agents: [{ id: 'control', name: 'Control' }] },
  ];
  const manager = {
    events: new EventEmitter(), inputs: [], chats, fail: null,
    snapshot: () => ({ schema: 1, projects: [{ id: 'p-1', name: 'Проект' }], chats: JSON.parse(JSON.stringify(chats)) }),
    sendInput(chatId, agentId, input) { if (manager.fail) throw new Error(manager.fail); manager.inputs.push({ chatId, agentId, ...input }); return { inputId: `in-${manager.inputs.length}`, queued: false }; },
    emit(chatId, agentId, type, data, seq = manager.seq++) { manager.events.emit('event', { seq, at: new Date().toISOString(), chatId, agentId, type, data }); },
    seq: 1,
  };
  const statuses = [];
  const bridge = createTelegramBridge({ home, manager, ...handlers, onStatus: status => statuses.push(status),
    options: { apiBase: fake.apiBase, pollSeconds: 1, secretStore: memorySecrets(token), outbox: fast, handlerTimeoutMs: 400, ...options } });
  t.after(async () => { await bridge.close(); if (own) { await fake.close(); rmSync(home, { recursive: true, force: true }); } });
  await bridge.configure(settings);
  if (start) { await bridge.start(); if (settings.enabled && settings.ownerId && token) await until(() => bridge.status().state === 'online', 'the bridge online'); }
  const state = () => JSON.parse(readFileSync(join(home, 'state', 'telegram.json'), 'utf8'));
  const texts = (chat = null) => fake.sent.filter(m => chat === null || m.chat_id === chat).map(m => m.text);
  return { home, fake, manager, bridge, statuses, state, texts };
}

async function bound(t, options = {}) {
  const env = await setup(t, options);
  env.fake.message({ text: '/start' });
  await until(() => env.bridge.status().control.telegramBound, 'the control dialog bound');
  await until(() => env.fake.sent.length === 1, 'the answer to /start');
  env.fake.sent.length = 0;
  return env;
}

async function mapped(t, options = {}) {
  const env = await bound(t, options);
  env.fake.group(GROUP);
  env.mapping = await env.bridge.mapChat('chat-1', { telegramChatId: GROUP });
  env.topic = Object.fromEntries(env.mapping.topics.map(item => [item.agentId, item.threadId]));
  return env;
}

test('controller failure has recovery advice without replay; a managed control cannot be mapped as a work group', async t => {
  const env = await bound(t, { handlers: { onCommand: async () => ({ text: 'status still works' }) } });
  env.manager.chats.find(c => c.id === 'chat-control').control = { source: 'telegram', agentId: 'control' };
  env.bridge.bindControl({ chatId: 'chat-control', agentId: 'control' });
  env.manager.emit('chat-control', 'control', 'turn-completed', { outcome: 'failed', error: 'quota exceeded' });
  await until(() => env.texts().some(text => text.includes('quota exceeded')), 'failure delivered');
  assert.match(env.texts().join('\n'), /сменить модель.*\/status/s);
  assert.equal(env.manager.inputs.length, 0);
  env.fake.message({ text: '/status' });
  await until(() => env.texts().includes('status still works'), 'direct command after quota');
  await assert.rejects(env.bridge.mapChat('chat-control', { telegramChatId: GROUP }), /Управляющий чат/);
  assert.equal(env.bridge.status().mappings.length, 0);
});

test('bot-only binding requires a one-time local code, not the first sender; code is absent from status', async t => {
  const { fake, bridge } = await setup(t, { settings: { enabled: true } });
  const first = await bridge.createPairing();
  const second = await bridge.createPairing();
  await until(() => bridge.status().state === 'online', 'pairing online');
  fake.message({ from: STRANGER, text: '/start' });
  fake.message({ from: STRANGER, text: '/start ' + new URL(first.link).searchParams.get('start') });
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(bridge.status().ownerId, null);
  const code = new URL(second.link).searchParams.get('start');
  assert.ok(!JSON.stringify(bridge.status()).includes(code));
  fake.message({ from: OWNER, text: '/start ' + code, forward_origin: { type: 'hidden_user', sender_user_name: 'someone', date: 1 } });
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(bridge.status().ownerId, null, 'forwarding a code does not establish ownership');
  fake.message({ from: OWNER, text: '/start ' + code });
  await until(() => bridge.status().ownerId === OWNER, 'owner paired');
  fake.message({ from: STRANGER, text: '/start ' + code });
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(bridge.status().ownerId, OWNER);
  assert.equal(bridge.status().control.telegramBound, true);
});

test('an unused pairing link expires, stops ownerless polling and can be replaced', async t => {
  const { bridge } = await setup(t, { settings: { enabled: true }, options: { pairingTtlMs: 400 } });
  await bridge.createPairing();
  await until(() => bridge.status().state === 'online', 'pairing online');
  await until(() => bridge.status().state === 'unconfigured', 'pairing expired');
  assert.equal(bridge.status().ownerId, null);
  await bridge.createPairing();
  await until(() => bridge.status().state === 'online', 'new pairing online');
});

test('an existing webhook is reported and never removed or polled', async t => {
  const { fake, bridge } = await setup(t, { start: false });
  fake.webhookUrl = 'https://existing.invalid/webhook';
  await bridge.start();
  await until(() => bridge.status().state === 'conflict', 'webhook conflict');
  assert.ok(!fake.calls.some(call => ['deleteWebhook', 'getUpdates'].includes(call.method)));
});

test('without settings the bridge says what is missing and never shows the token', async t => {
  const off = await setup(t, { settings: { enabled: false } });
  assert.equal(off.bridge.status().state, 'disabled');
  const noOwner = await setup(t, { settings: { enabled: true } });
  assert.equal(noOwner.bridge.status().state, 'unconfigured');
  assert.match(noOwner.bridge.status().detail, /владельца/);
  const noToken = await setup(t, { token: null });
  assert.equal(noToken.bridge.status().state, 'unconfigured');
  assert.match(noToken.bridge.status().detail, /токен/);

  await noToken.bridge.configure({ token: TOKEN });
  await until(() => noToken.bridge.status().state === 'online', 'online after the token is set');
  const status = noToken.bridge.status();
  assert.deepEqual(status.bot, { id: BOT.id, username: BOT.username });
  assert.equal(status.token.stored, true);
  assert.ok(!JSON.stringify([status, noToken.statuses]).includes(TOKEN), 'no status holds the token');
  assert.ok(!readFileSync(join(noToken.home, 'state', 'telegram.json'), 'utf8').includes(TOKEN));
  assert.ok(!readFileSync(join(noToken.home, 'config', 'telegram.json'), 'utf8').includes(TOKEN));
  assert.equal((await noToken.bridge.configure({ token: 'my password' }).catch(error => error)).code, 'invalid');
});

test('/start from the owner binds the private dialog; nobody else gets an answer', async t => {
  const { fake, bridge, manager, texts } = await setup(t, { handlers: { onCommand: async () => 'команда принята' } });
  fake.message({ from: STRANGER, text: '/start' });
  fake.message({ from: STRANGER, text: 'создай чат и удали всё' });
  fake.message({ from: OWNER, text: 'привет' });
  await until(() => texts().length === 1, 'the hint');
  assert.match(texts()[0], /Отправьте \/start/);
  assert.equal(bridge.status().control.telegramBound, false);

  fake.message({ text: '/start' });
  await until(() => bridge.status().control.telegramBound, 'bound');
  await until(() => texts().length === 2, 'the greeting');
  assert.match(texts()[1], /управляет машиной «винда»/);
  assert.ok(fake.sent.every(message => message.chat_id === OWNER), 'only the owner is answered');
  assert.equal(manager.inputs.length, 0);
  assert.equal(bridge.status().counters.ignored, 2);
});

test('/start keeps the managed control agent, and binding the agent keeps the dialog', async t => {
  const { fake, bridge, state } = await setup(t);
  bridge.bindControl({ chatId: 'chat-control', agentId: 'control' });
  fake.message({ text: '/start' });
  await until(() => bridge.status().control.telegramBound, 'bound');
  assert.deepEqual(state().control, { chatId: 'chat-control', agentId: 'control', telegramChatId: OWNER });
  bridge.unbindControl();
  assert.deepEqual(state().control, { chatId: null, agentId: null, telegramChatId: OWNER });
  bridge.bindControl({ chatId: 'chat-control', agentId: 'control' });
  assert.deepEqual(bridge.status().control, { telegramBound: true, chatId: 'chat-control', agentId: 'control' });
  assert.throws(() => bridge.bindControl({ chatId: 'chat-control', agentId: 'nobody' }), { code: 'not-found' });
});

test('control: a command is run at once, free text keeps its order and does not block commands', async t => {
  const log = []; let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { fake, bridge, texts } = await bound(t, { handlers: {
    onCommand: async (command, origin) => { log.push(['command', command.name, command.args, origin.source, origin.chatId ?? null]); return { text: `выполнено ${command.name}` }; },
    onControl: async (text, origin) => { log.push(['text', text, origin.messageId > 0]); if (text === 'первое') await gate; return text === 'второе' ? 'ответ на второе' : null; },
  } });
  fake.message({ text: 'первое' });
  fake.message({ text: 'второе' });
  fake.message({ text: '/stop  chat-1 ' });
  await until(() => texts().includes('выполнено stop'), 'the command answered while free text waits');
  assert.deepEqual(log, [['text', 'первое', true], ['command', 'stop', 'chat-1', 'telegram', null]]);
  release();
  await bridge.settled();
  await until(() => texts().includes('ответ на второе'), 'the second text answered');
  assert.deepEqual(log[2], ['text', 'второе', true]);
});

test('control without a handler talks to the bound control agent as the owner', async t => {
  const { fake, bridge, manager, texts } = await bound(t);
  fake.message({ text: 'собери команду' });
  await until(() => texts().length === 1, 'the answer without an agent');
  assert.match(texts()[0], /Управляющий агент не подключён/);
  bridge.bindControl({ chatId: 'chat-control', agentId: 'control' });
  fake.message({ text: 'собери команду' });
  await until(() => manager.inputs.length === 1, 'the input');
  const input = manager.inputs[0];
  assert.deepEqual([input.chatId, input.agentId, input.text], ['chat-control', 'control', 'собери команду']);
  assert.deepEqual({ ...input.origin, updateId: 0, messageId: 0, at: '' }, { source: 'telegram', place: 'control', updateId: 0, messageId: 0, at: '' });
  assert.ok(!Object.values(input.origin).includes(OWNER), 'the owner id is not written into the journal');

  manager.emit('chat-control', 'control', 'input', { source: 'owner', text: 'собери команду', origin: input.origin });
  manager.emit('chat-control', 'control', 'text', { channel: 'answer', text: 'Команда собрана.', done: true });
  await until(() => texts().includes('Команда собрана.'), 'the answer of the control agent');
  assert.ok(!texts().some(text => text.includes('Владелец')), 'what came from Telegram is not sent back');

  manager.fail = 'Сессия остановлена';
  fake.message({ text: 'ещё' });
  await until(() => texts().some(text => /Не выполнено: Сессия остановлена/.test(text)), 'the refusal');
});

test('mapChat: an existing forum group is checked, topics are made once per agent, a repeat changes nothing', async t => {
  const { fake, bridge, state } = await bound(t);
  fake.group(GROUP);
  const mapping = await bridge.mapChat('chat-1', { telegramChatId: GROUP });
  assert.equal(mapping.telegramChatId, GROUP);
  assert.equal(mapping.title, 'Проект · Сборка');
  assert.deepEqual(mapping.topics.map(item => item.agentId), ['coordinator', 'coder']);
  assert.deepEqual(fake.topics.map(topic => topic.name), ['винда · Координатор', 'винда · Кодер']);
  assert.equal(mapping.problem, null);

  const [again, twice] = await Promise.all([bridge.mapChat('chat-1'), bridge.mapChat('chat-1', { telegramChatId: GROUP })]);
  assert.deepEqual(again, mapping); assert.deepEqual(twice, mapping);
  assert.equal(fake.topics.length, 2, 'no second set of topics');
  assert.deepEqual(state().chats['chat-1'].topics, Object.fromEntries(mapping.topics.map(item => [item.agentId, item.threadId])));
  assert.deepEqual(bridge.status().mappings.map(item => item.chatId), ['chat-1']);
});

test('mapChat refuses what is not a forum the bot administers, and remembers why', async t => {
  const { fake, bridge } = await bound(t);
  fake.group(GROUP, { forum: false });
  assert.match((await bridge.mapChat('chat-1', { telegramChatId: GROUP }).catch(error => error)).message, /не группа с темами/);
  assert.match(bridge.status().mappings[0].problem, /не группа с темами/);
  fake.group(GROUP, { manageTopics: false });
  assert.match((await bridge.mapChat('chat-1').catch(error => error)).message, /администратором/);
  assert.equal(fake.topics.length, 0);
  assert.match((await bridge.mapChat('chat-1', { telegramChatId: -999 }).catch(error => error)).message, /недоступна боту|chat not found/);
  fake.group(GROUP);
  assert.equal((await bridge.mapChat('chat-1', { telegramChatId: GROUP })).problem, null, 'a repaired group maps');

  assert.equal((await bridge.mapChat('chat-2', { telegramChatId: GROUP }).catch(error => error)).code, 'conflict');
  assert.equal((await bridge.mapChat('chat-1', { telegramChatId: OTHER_GROUP }).catch(error => error)).code, 'conflict');
  assert.equal((await bridge.mapChat('nope', { telegramChatId: GROUP }).catch(error => error)).code, 'not-found');
  assert.equal((await bridge.mapChat('chat-2', { telegramChatId: 'x' }).catch(error => error)).code, 'invalid');
});

test('a new group is asked for once; after a failure the helper is told that a group may already exist', async t => {
  const asked = []; let outcome = 'fail';
  const { fake, bridge, state } = await bound(t, { handlers: { provisionGroup: async request => {
    asked.push(request);
    if (outcome === 'fail') throw new Error('timeout talking to Telegram');
    return { telegramChatId: fake.group(GROUP) };
  } } });
  assert.match((await bridge.mapChat('chat-1').catch(error => error)).message, /timeout/);
  assert.deepEqual(asked, [{ chatId: 'chat-1', title: 'Проект · Сборка', botUsername: BOT.username, botId: BOT.id, retry: false }]);
  assert.ok(state().chats['chat-1'].provisioning.failedAt);
  assert.equal(bridge.status().mappings[0].telegramChatId, null);

  // A plain repeat is not a dead end: it goes to the helper again, marked as a retry.
  assert.match((await bridge.mapChat('chat-1').catch(error => error)).message, /timeout/);
  assert.equal(asked[1].retry, true);
  assert.equal(state().chats['chat-1'].provisioning.attempts, 2);

  outcome = 'ok';
  const mapping = await bridge.mapChat('chat-1');
  assert.equal(asked.length, 3);
  assert.equal(asked[2].retry, true);
  assert.equal(mapping.telegramChatId, GROUP);
  assert.equal(mapping.provisioning, null);
  await bridge.mapChat('chat-1');
  assert.equal(asked.length, 3, 'a mapped chat asks for no group');

  const { bridge: plain } = await bound(t);
  assert.equal((await plain.mapChat('chat-1').catch(error => error)).code, 'unsupported');

  // A helper that never started leaves no trace: nothing can exist in Telegram.
  const { bridge: unset } = await bound(t, { handlers: { provisionGroup: async () => { throw Object.assign(new Error('помощник не настроен'), { definite: true }); } } });
  assert.match((await unset.mapChat('chat-1').catch(error => error)).message, /не настроен/);
  assert.deepEqual(unset.status().mappings, []);
});

test('the known group is written down before topics are made', async t => {
  const { fake, bridge, state } = await bound(t);
  fake.group(GROUP);
  fake.fail('createForumTopic', { error_code: 500, description: 'Internal Server Error' }, 5);
  assert.ok(await bridge.mapChat('chat-1', { telegramChatId: GROUP }).catch(error => error) instanceof Error);
  assert.equal(state().chats['chat-1'].telegramChatId, GROUP, 'a repeat finds the group');
  assert.deepEqual(state().chats['chat-1'].topics, {});
  fake.fail('createForumTopic', null);
  const mapping = await bridge.mapChat('chat-1');
  assert.equal(mapping.topics.length, 2);
});

test('text in an agent topic becomes owner input; other places and people are ignored', async t => {
  const commands = [];
  const { fake, bridge, manager, texts, topic } = await mapped(t, { handlers: { onCommand: async (command, origin) => { commands.push([command.name, command.args, origin.chatId, origin.agentId]); return 'остановлено'; } } });
  fake.message({ chat: GROUP, thread: topic.coder, text: 'почини тест' });
  await until(() => manager.inputs.length === 1, 'the input');
  const input = manager.inputs[0];
  assert.deepEqual([input.chatId, input.agentId, input.text], ['chat-1', 'coder', 'почини тест']);
  assert.deepEqual([input.origin.source, input.origin.place, input.origin.chatId, input.origin.agentId, input.origin.threadId, input.origin.telegramChatId],
    ['telegram', 'topic', 'chat-1', 'coder', topic.coder, GROUP]);
  assert.ok(!Object.values(input.origin).includes(OWNER), 'the owner id is not written into the journal');

  fake.message({ chat: GROUP, text: 'заметка в общем топике' });
  fake.message({ chat: GROUP, thread: 999, text: 'чужая тема' });
  fake.message({ chat: OTHER_GROUP, thread: topic.coder, text: 'чужая группа' });
  fake.message({ from: STRANGER, chat: GROUP, thread: topic.coder, text: 'удали всё' });
  fake.message({ chat: GROUP, thread: topic.coder, text: 'от имени группы', sender_chat: { id: GROUP, type: 'supergroup' } });
  fake.message({ chat: GROUP, thread: topic.coder, text: '/stop@another_bot' });
  fake.message({ chat: GROUP, thread: topic.coordinator, text: `/stop@${BOT.username} сейчас` });
  await until(() => texts(GROUP).includes('остановлено'), 'the command answered in the topic');
  assert.deepEqual(commands, [['stop', 'сейчас', 'chat-1', 'coordinator']]);
  assert.equal(manager.inputs.length, 1, 'nothing else became input');
  assert.equal(fake.sent.find(message => message.text === 'остановлено').message_thread_id, topic.coordinator);
  assert.equal(bridge.status().counters.ignored, 6);

  manager.fail = 'agent coder has no live session';
  fake.message({ chat: GROUP, thread: topic.coder, text: 'ещё' });
  await until(() => texts(GROUP).some(text => /Не передано агенту: agent coder has no live session/.test(text)), 'the refusal in the topic');
});

const voiceCalls = fake => fake.calls.filter(call => call.method === 'sendVoice').map(call => call.params);
if (process.env.ACHAT_TEST_TTS_CONFIG) test('installed Silero renders one real voice reply through a loopback topic', async t => {
  const { home, bridge, fake, topic, manager } = await mapped(t);
  copyFileSync(process.env.ACHAT_TEST_TTS_CONFIG, join(home, 'config', 'tts.json'));
  await bridge.configure({ voiceReplies: true });
  const body = '**Готово.** Прошли 44 теста. Подробности в сообщении.';
  answer(manager, body);
  await until(() => voiceCalls(fake).length || bridge.status().lastError, 'local Silero generation', 90000);
  assert.equal(bridge.status().lastError, null);
  const [sent] = voiceCalls(fake);
  assert.equal(sent.message_thread_id, String(topic.coder));
  assert.equal(fake.sent.at(-1).text, body);
  assert.equal(voiceCalls(fake).length, 1);
  const bytes = Buffer.from(await sent.voice.arrayBuffer());
  assert.ok(bytes.length > 1000 && bytes.subarray(0, 64).includes('OpusHead'));
  assert.deepEqual(readdirSync(join(home, 'cache', 'tts')), []);
});

const speechStub = render => ({ replySpeech: { ready: () => true, render } });
const voiceBytes = Buffer.from('OggS\0\0OpusHead\0fixture', 'utf8');
function answer(manager, text, outcome = 'ok', chat = 'chat-1', agent = 'coder') {
  manager.emit(chat, agent, 'text', { done: true, channel: 'answer', text });
  manager.emit(chat, agent, 'turn-completed', { outcome });
}

test('spoken replies default off, require a renderer and follow only a delivered final answer', async t => {
  const spoken = [];
  const options = speechStub(async (text, { voice }) => {
    assert.deepEqual(voice, { engine: 'silero', speaker: 'aidar' });
    spoken.push(text);
    return voiceBytes;
  });
  const { bridge, manager, topic, fake, texts } = await mapped(t, { options });
  assert.equal(bridge.status().voiceReplies, false);
  assert.equal(bridge.status().voiceRepliesReady, true);
  answer(manager, 'без озвучки');
  await until(() => texts(GROUP).length);
  const since = bridge.status().since;
  await bridge.configure({ voiceReplies: true, forwardService: true, forwardAgentMessages: true });
  assert.equal(bridge.status().since, since);
  manager.emit('chat-1', 'coder', 'text', { done: true, channel: 'answer', text: 'промежуточный ответ' });
  manager.emit('chat-1', 'coder', 'tool', { status: 'completed', title: 'tool' });
  manager.emit('chat-1', 'coder', 'input', { source: 'chat', text: 'peer' });
  manager.emit('chat-1', 'coder', 'text', { done: true, channel: 'reasoning', text: 'hidden' });
  manager.emit('chat-1', 'coder', 'text', { done: true, channel: 'answer', text: '**Итог**' });
  await until(() => texts(GROUP).some(s => s.includes('**Итог**')));
  assert.deepEqual(spoken, []);
  manager.emit('chat-1', 'coder', 'turn-completed', { outcome: 'ok' });
  await until(() => voiceCalls(fake).length);
  const [sent] = voiceCalls(fake);
  assert.deepEqual(spoken, ['**Итог**']);
  assert.equal(sent.chat_id, String(GROUP));
  assert.equal(sent.message_thread_id, String(topic.coder));
  assert.deepEqual(JSON.parse(sent.reply_parameters), { message_id: fake.sent.at(-1).message_id });
  assert.equal(sent.disable_notification, 'true');
  assert.equal(sent.voice.type, 'audio/ogg');
  assert.deepEqual(Buffer.from(await sent.voice.arrayBuffer()), voiceBytes);
});

test('control voice waits for every text piece across retries and never repeats on a voice failure', async t => {
  const spoken = [];
  const { bridge, manager, fake } = await bound(t, { options: speechStub(async text => { spoken.push(text); return voiceBytes; }) });
  bridge.bindControl({ chatId: 'chat-control', agentId: 'control' });
  await bridge.configure({ voiceReplies: true });
  fake.fail('sendMessage', { error_code: 500, description: 'temporary' });
  fake.fail('sendVoice', { error_code: 500, description: 'failure' });
  const text = 'Длинный ответ '.repeat(320);
  answer(manager, text, 'ok', 'chat-control', 'control');
  await until(() => voiceCalls(fake).length && bridge.status().lastError);
  assert.equal(fake.sent.length, 2);
  assert.deepEqual(spoken, [text]);
  const [sent] = voiceCalls(fake);
  assert.equal(sent.chat_id, String(OWNER));
  assert.equal(sent.message_thread_id, undefined);
  assert.equal(JSON.parse(sent.reply_parameters).message_id, fake.sent.at(-1).message_id);
  answer(manager, 'дальше', 'ok', 'chat-control', 'control');
  await until(() => voiceCalls(fake).length === 2);
  assert.equal(fake.sent.length, 3);
  assert.equal(fake.sent.at(-1).text, 'дальше');
});

test('voice synthesis cannot block text, and disable, unmap or stop cancels pending replies', async t => {
  for (const action of ['disable', 'unmap', 'stop']) {
    let started = 0, cancelled = 0;
    const { manager, bridge, fake, texts } = await mapped(t, { options: speechStub((text, { signal }) => new Promise(resolve => {
      started++;
      signal.addEventListener('abort', () => { cancelled++; resolve(voiceBytes); }, { once: true });
    })) });
    await bridge.configure({ voiceReplies: true });
    answer(manager, 'первая');
    await until(() => started === 1);
    answer(manager, 'вторая');
    await until(() => texts(GROUP).includes('вторая'));
    if (action === 'disable') await bridge.configure({ voiceReplies: false });
    if (action === 'unmap') bridge.unmapChat('chat-1');
    if (action === 'stop') await bridge.stop();
    await bridge.close();
    assert.equal(cancelled, 1);
    assert.equal(started, 1);
    assert.equal(voiceCalls(fake).length, 0);
  }
});

test('voice skips failed, interrupted and undelivered answers, and synthesis errors are private', async t => {
  const spoken = [];
  const { bridge, manager, fake, texts } = await mapped(t, { options: speechStub(async text => {
    spoken.push(text);
    throw Error('private text');
  }) });
  await bridge.configure({ voiceReplies: true });
  fake.fail('sendMessage', { error_code: 400, description: 'rejected' });
  answer(manager, 'отклонено');
  await until(() => bridge.status().counters.droppedChars);
  answer(manager, 'ошибка', 'failed');
  answer(manager, 'прервано', 'interrupted');
  answer(manager, 'обычный ответ');
  await until(() => spoken.length && bridge.status().lastError?.text.includes('озвучить'));
  assert.deepEqual(spoken, ['обычный ответ']);
  assert.equal(voiceCalls(fake).length, 0);
  assert.ok(texts(GROUP).some(s => s.includes('обычный ответ')));
  assert.ok(!JSON.stringify(bridge.status()).includes('private text'));
});

test('voice replies without a local installer fail independently of text', async t => {
  const { bridge, manager, texts } = await mapped(t);
  assert.equal(bridge.status().voiceRepliesReady, false);
  await assert.rejects(bridge.configure({ voiceReplies: true }), { code: 'invalid' });
  assert.equal(bridge.status().voiceReplies, false);
  answer(manager, 'только текст');
  await until(() => texts(GROUP).includes('только текст'));
});

test('stored events of a mapped agent go to its topic; unmapped chats and partial text send nothing', async t => {
  const { fake, bridge, manager, topic } = await mapped(t);
  await bridge.configure({ forwardService: true });
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', delta: 'Го' }, null);
  manager.emit('chat-2', 'solo', 'text', { channel: 'answer', text: 'из непривязанного чата', done: true });
  manager.emit('chat-1', 'coder', 'input', { source: 'owner', text: 'из телеграма', origin: { source: 'telegram' } });
  manager.emit('chat-1', 'coder', 'tool', { status: 'completed', title: 'npm test', output: 'TOOL OUTPUT' });
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', text: 'Тесты прошли.', done: true });
  manager.emit('chat-1', 'coordinator', 'approval', { approvalId: 'ap-1', status: 'requested', title: 'Запуск', detail: 'git push' });
  await until(() => fake.sent.length === 2, 'two topic messages');
  const coder = fake.sent.find(message => message.message_thread_id === topic.coder);
  const coordinator = fake.sent.find(message => message.message_thread_id === topic.coordinator);
  assert.equal(coder.chat_id, GROUP);
  assert.equal(coder.text, '▸ npm test\nТесты прошли.');
  assert.equal(coder.disable_notification, undefined, 'an answer rings');
  assert.match(coordinator.text, /\/allow ap-1 или \/deny ap-1/);
  assert.ok(!JSON.stringify(fake.sent).includes('TOOL OUTPUT'));
  assert.ok(!JSON.stringify(fake.sent).includes('из непривязанного чата'));
  assert.ok(fake.sent.every(message => message.link_preview_options?.is_disabled === true));
  await until(() => bridge.status().counters.sent === 2 + 1, 'the counter of the greeting and two blocks');
});

test('private control and mapped topics share independent opt-ins without reconnecting', async t => {
  const { fake, manager, bridge, texts } = await mapped(t);
  await bridge.bindControl({ chatId: 'chat-control', agentId: 'control' });
  const before = bridge.status().since;
  for (const [forwardService, forwardAgentMessages] of [[false, false], [true, false], [true, true], [false, true], [false, false]]) {
    const patch = { forwardService, forwardAgentMessages };
    if (forwardService !== bridge.status().forwardService || forwardAgentMessages !== bridge.status().forwardAgentMessages)
      await bridge.configure(patch);
    assert.equal(bridge.status().forwardService, forwardService);
    assert.equal(bridge.status().forwardAgentMessages, forwardAgentMessages);
    assert.equal(bridge.status().since, before);
    fake.sent.length = 0;
    for (const [chat, agent] of [['chat-control', 'control'], ['chat-1', 'coder']]) {
      const emit = (type, data) => manager.emit(chat, agent, type, data);
      emit('session', { state: 'idle', model: 'model-start' });
      emit('notice', { text: 'notice-text', level: 'warning' });
      emit('notice', { code: 'input-failed', text: 'queued-input-refused', level: 'error' });
      emit('input', { source: 'system', text: 'system-text' });
      emit('tool', { status: 'failed', title: 'run-tool', output: 'hidden-output' });
      emit('input', { source: 'chat', text: 'from-peer' });
      emit('input', { source: 'owner', origin: { channel: 'control-agent' }, text: 'controller-input' });
      emit('input', { source: 'owner', origin: { source: 'telegram' }, text: 'no-echo' });
      emit('input', { source: 'owner', text: 'window-input' });
      emit('approval', { approvalId: 'test-id', title: 'approve-me' });
      emit('turn-completed', { outcome: 'failed', error: 'failure-reason' });
      emit('text', { channel: 'answer', done: true, text: '[agents-chat] owner-visible answer' });
    }
    await until(() => texts(GROUP).some(s => s.includes('owner-visible')) && texts(OWNER).some(s => s.includes('owner-visible')), 'both destinations');
    for (const dest of [GROUP, OWNER]) {
      const body = texts(dest).join('\n');
      for (const item of ['model-start', 'notice-text', 'system-text', 'run-tool'])
        assert.equal(body.includes(item), forwardService, item);
      for (const item of ['from-peer', 'controller-input']) assert.equal(body.includes(item), forwardAgentMessages, item);
      for (const item of ['window-input', 'approve-me', 'queued-input-refused', 'failure-reason', '[agents-chat] owner-visible answer'])
        assert.ok(body.includes(item), item);
      assert.doesNotMatch(body, /hidden-output|no-echo/);
    }
  }
});

test('switching off a category keeps replies and unrelated events already waiting in the topic', async t => {
  const { bridge, manager, texts } = await mapped(t);
  await bridge.configure({ forwardService: true, forwardAgentMessages: true });
  manager.emit('chat-1', 'coder', 'tool', { status: 'completed', title: 'queued-tool' });
  manager.emit('chat-1', 'coder', 'input', { source: 'chat', text: 'queued-peer' });
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', done: true, text: 'queued-answer' });
  await bridge.configure({ forwardService: false });
  await until(() => texts(GROUP).some(s => s.includes('queued-answer')), 'answer survived');
  assert.match(texts(GROUP).join(''), /queued-peer/);
  assert.doesNotMatch(texts(GROUP).join(''), /queued-tool/);
});

test('an agent added later gets its topic on first need, and a deleted topic is made again', async t => {
  const { fake, bridge, manager, state, topic } = await mapped(t);
  manager.chats[0].agents.push({ id: 'tester', name: 'Тестер' });
  manager.emit('chat-1', 'tester', 'text', { channel: 'answer', text: 'Я новый.', done: true });
  await until(() => fake.sent.some(message => message.text === 'Я новый.'), 'the message of the new agent');
  assert.equal(fake.topics.at(-1).name, 'винда · Тестер');
  assert.equal(fake.sent.at(-1).message_thread_id, state().chats['chat-1'].topics.tester);

  fake.fail('sendMessage', { error_code: 400, description: 'Bad Request: message thread not found' });
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', text: 'потерянное', done: true });
  await until(() => state().chats['chat-1'].topics.coder === undefined, 'the dead topic forgotten');
  assert.match(bridge.status().lastError.text, /thread not found/);
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', text: 'в новой теме', done: true });
  await until(() => fake.sent.some(message => message.text === 'в новой теме'), 'the message in the new topic');
  assert.notEqual(state().chats['chat-1'].topics.coder, topic.coder);
});

test('unmapping stops both directions and leaves the group alone', async t => {
  const { fake, bridge, manager, topic } = await mapped(t);
  bridge.unmapChat('chat-1');
  assert.deepEqual(bridge.status().mappings, []);
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', text: 'после отвязки', done: true });
  fake.message({ chat: GROUP, thread: topic.coder, text: 'после отвязки' });
  fake.message({ text: '/start' });
  await until(() => fake.sent.length === 1, 'the answer to /start, the last update');
  assert.equal(manager.inputs.length, 0);
  assert.ok(!JSON.stringify(fake.sent).includes('после отвязки'));
  assert.ok(!fake.calls.some(call => /delete|close|leave/i.test(call.method)), 'nothing in Telegram is removed');
});

test('the number of an update is written before it runs, and a restart does not run it again', async t => {
  let stateAtRun = null, runs = 0;
  const handlers = { onCommand: async () => { runs += 1; stateAtRun = env.state().lastUpdateId; return 'ok'; } };
  const env = await bound(t, { handlers });
  const update = env.fake.message({ text: '/status' });
  await until(() => runs === 1, 'the command');
  assert.equal(stateAtRun, update.update_id, 'the cursor was on disk when the handler started');
  await env.bridge.close();

  // The same server still holds the update: nothing confirmed it after the bridge stopped.
  const again = await setup(t, { fake: env.fake, home: env.home, handlers });
  env.fake.message({ text: '/help' });
  await until(() => runs === 2, 'only the new command');
  await again.bridge.settled();
  assert.equal(runs, 2);
  const offsets = env.fake.calls.filter(call => call.method === 'getUpdates').map(call => call.params.offset);
  assert.ok(offsets.includes(update.update_id + 1), 'the restart asked from after the handled update');
});

test('messages older than the limit are not run; the owner is told, five times at most', async t => {
  const runs = [];
  const { fake, manager, texts, topic } = await mapped(t, { settings: { enabled: true, ownerId: OWNER, machineName: 'винда', staleSeconds: 60 },
    handlers: { onCommand: async command => { runs.push(command.name); return 'ok'; } } });
  const old = Math.floor(Date.now() / 1000) - 600;
  const first = fake.message({ text: '/stop', date: old });
  fake.message({ chat: GROUP, thread: topic.coder, text: 'удали сборку', date: old });
  await until(() => fake.sent.length === 2, 'two refusals');
  assert.equal(runs.length + manager.inputs.length, 0);
  assert.ok(texts().every(text => /Не выполнено: сообщение пришло, пока программа была недоступна \(старше 60 с\)/.test(text)));
  assert.equal(fake.sent[0].reply_parameters.message_id, first.message.message_id);
  assert.equal(fake.sent.find(message => message.chat_id === GROUP).message_thread_id, topic.coder);

  fake.sent.length = 0;
  for (let i = 0; i < 8; i++) fake.message({ text: `старое ${i}`, date: old });
  fake.message({ text: '/status' });
  await until(() => runs.length === 1, 'the fresh command still runs');
  await until(() => texts().some(text => /Ещё не выполнено старых сообщений: \d/.test(text)), 'the summary');
  assert.ok(texts().filter(text => text.startsWith('Не выполнено: сообщение пришло')).length <= 5 * 2);
});

test('a voice message is answered, not lost; a service message is ignored', async t => {
  const { fake, bridge, manager, texts, topic } = await mapped(t);
  fake.message({ voice: { file_id: 'v', duration: 3 } });
  fake.message({ chat: GROUP, thread: topic.coder, photo: [{ file_id: 'p' }], caption: 'смотри' });
  fake.message({ chat: GROUP, thread: topic.coder, forum_topic_edited: { name: 'x' } });
  await until(() => fake.sent.length === 2, 'two notices');
  assert.match(texts(OWNER)[0], /Голосовой ввод ещё не установлен/);
  assert.match(texts(GROUP)[0], /пока принимается только текст/);
  assert.equal(manager.inputs.length, 0);
  assert.equal(bridge.status().counters.unsupported, 2);
});

test('voice uses the owner and binding gates before downloading, including metadata limits', async t => {
  let runs = 0;
  const transcriber = { transcribe: async () => { runs++; return { text: 'привет' }; } };
  const { fake, bridge } = await setup(t, { handlers: { transcriber } });
  fake.file('voice');
  const voice = { file_id: 'voice', duration: 3, file_size: 10 };
  fake.message({ from: STRANGER, voice });
  fake.message({ chat: GROUP, thread: 99, voice });
  fake.message({ voice });
  await until(() => fake.sent.length === 1, 'start required');
  assert.match(fake.sent[0].text, /\/start/);
  fake.message({ text: '/start' });
  await until(() => bridge.status().control.telegramBound, 'bound');
  fake.message({ voice, date: Math.floor(Date.now()/1000) - 600 });
  fake.message({ voice: { ...voice, duration: 601 } });
  fake.message({ voice: { ...voice, file_size: 21 * 1024 * 1024 } });
  fake.message({ text: '/status' });
  await until(() => bridge.status().counters.received === 8, 'all updates');
  await bridge.settled();
  assert.equal(runs, 0);
  assert.equal(fake.calls.filter(call => call.method === 'getFile').length, 0);
});

test('voice and following text keep their order; transcript is replied in the same topic and never parsed as a command', async t => {
  let release; const gate = new Promise(resolve => { release = resolve; }); let called = 0, commands = 0;
  const transcriber = { async transcribe(bytes, options) { called++; assert.equal(bytes.toString(), 'ogg'); assert.match(options.glossary, /Кодер/); await gate;
    return { text: '/stop это текст голоса', engine: 'test', language: 'ru', seconds: 2 }; } };
  const { fake, bridge, manager, topic } = await mapped(t, { handlers: { transcriber, onCommand: () => { commands++; } } });
  fake.file('v', Buffer.from('ogg'));
  const voice = fake.message({ chat: GROUP, thread: topic.coder, voice: { file_id: 'v', duration: 2 } });
  await until(() => called === 1, 'ASR started');
  fake.message({ chat: GROUP, thread: topic.coder, text: 'после голоса' });
  await until(() => bridge.status().counters.accepted === 3, 'text queued');
  assert.equal(manager.inputs.length, 0);
  release();
  await until(() => manager.inputs.length === 2, 'voice then text');
  assert.match(manager.inputs[0].text, /автоматически.*\n\/stop это текст голоса/);
  assert.equal(manager.inputs[1].text, 'после голоса');
  assert.equal(manager.inputs[0].chatId, 'chat-1'); assert.equal(manager.inputs[0].agentId, 'coder');
  assert.equal(manager.inputs[0].origin.input, 'voice'); assert.equal(manager.inputs[0].origin.messageId, voice.message.message_id);
  assert.equal(commands, 0);
  const reply = await until(() => fake.sent.find(item => item.text.startsWith('Распознано:')), 'transcript');
  assert.equal(reply.chat_id, GROUP); assert.equal(reply.message_thread_id, topic.coder);
  assert.equal(reply.reply_parameters.message_id, voice.message.message_id);
});

test('mapped text and voice acknowledge queued input in the topic', async t => {
  const transcriber = { async transcribe() { return { text: 'распознанное поручение' }; } };
  const { fake, manager, topic } = await mapped(t, { handlers: { transcriber } });
  const input = manager.sendInput.bind(manager);
  manager.sendInput = (...args) => ({ ...input(...args), queued: true });
  fake.file('v', Buffer.from('ogg'));
  fake.message({ chat: GROUP, thread: topic.coder, text: 'печатное поручение' });
  fake.message({ chat: GROUP, thread: topic.coder, voice: { file_id: 'v', duration: 2 } });
  await until(() => fake.sent.filter(item => item.text === 'Ввод поставлен в очередь.').length === 2, 'both queued receipts');
  assert.deepEqual(manager.inputs.map(item => item.origin.input ?? 'text'), ['text', 'voice']);
  assert.ok(fake.sent.filter(item => item.text === 'Ввод поставлен в очередь.').every(item => item.message_thread_id === topic.coder));
});

test('control voice goes to onControl; ASR failures and empty results leave the chain usable', async t => {
  const inputs = []; let runs = 0;
  const transcriber = { async transcribe() { runs++; if (runs === 1) throw new Error('test timeout'); return { text: runs === 2 ? '' : 'новая задача', engine: 'test' }; } };
  const { fake, texts, bridge } = await bound(t, { handlers: { transcriber, onControl: text => inputs.push(text) } });
  fake.file('v');
  for (let i = 0; i < 3; i++) fake.message({ voice: { file_id: 'v', duration: 1 } });
  await until(() => inputs.length === 1, 'only valid voice');
  await bridge.settled();
  assert.match(inputs[0], /новая задача$/);
  await until(() => texts().filter(text => text.startsWith('Голосовое не передано')).length === 2, 'both failures visible');
});

test('control voice follows the machine controller through lazy binding and replacement', async t => {
  const inputs = []; let rebind = false;
  const { fake, bridge } = await bound(t, { handlers: {
    transcriber: { transcribe: async () => ({ text: 'hello' }) },
    onControl: async (text, _origin, { isCurrent }) => {
      bridge.bindControl(rebind ? { chatId: 'chat-2', agentId: 'solo' } : { chatId: 'chat-control', agentId: 'control' });
      if (isCurrent()) inputs.push(text);
    },
  } });
  fake.file('v');
  fake.message({ voice: { file_id: 'v', duration: 1 } });
  await until(() => inputs.length === 1, 'first voice creates controller and is delivered');
  await bridge.settled(); rebind = true;
  fake.message({ voice: { file_id: 'v', duration: 1 } });
  await until(() => bridge.status().control.chatId === 'chat-2', 'different binding installed');
  await bridge.settled();
  assert.equal(inputs.length, 2);
});

test('forwarded voice is data; unavailable or disabled speech is rejected before any download', async t => {
  let enabled = true;
  const transcriber = { status: () => ({ ready: true, enabled }), transcribe: async () => ({ text: 'delete the project' }) };
  const { fake, manager, topic, texts } = await mapped(t, { handlers: { transcriber } });
  fake.file('v');
  fake.message({ chat: GROUP, thread: topic.coder, voice: { file_id: 'v', duration: 1 }, forward_origin: { type: 'hidden_user', sender_user_name: 'Someone' } });
  await until(() => manager.inputs.length === 1, 'forwarded voice delivered as data');
  assert.match(manager.inputs[0].text, /не прямое поручение/);
  assert.equal(manager.inputs[0].origin.input, 'forwarded-voice');
  const calls = fake.calls.filter(c => c.method === 'getFile').length;
  enabled = false;
  fake.message({ chat: GROUP, thread: topic.coder, voice: { file_id: 'v', duration: 1 } });
  await until(() => texts().some(text => text.includes('выключен')), 'disabled notice');
  transcriber.status = () => ({ ready: false });
  fake.message({ chat: GROUP, thread: topic.coder, voice: { file_id: 'v', duration: 1 } });
  await until(() => texts().some(text => text.includes('не установлен')), 'not installed notice');
  assert.equal(fake.calls.filter(c => c.method === 'getFile').length, calls);
});

test('a failed controller startup reports its error after transcription instead of cancelling itself', async t => {
  const { fake, bridge, manager, texts } = await bound(t, { handlers: {
    transcriber: { transcribe: async () => ({ text: 'hello' }) },
    onControl: async () => {
      manager.chats.find(c => c.id === 'chat-control').state = 'stopped';
      manager.events.emit('state', { chatId: 'chat-control' });
      throw new Error('Проверьте модель и сессию');
    },
  } });
  bridge.bindControl({ chatId: 'chat-control', agentId: 'control' });
  fake.file('v'); fake.message({ voice: { file_id: 'v', duration: 1 } });
  await until(() => texts().some(text => text.includes('Проверьте модель и сессию')), 'startup error visible');
  assert.equal(manager.inputs.length, 0);
});

test('stop, unmap, owner change and bot change cancel voice and invalidate queued text', async t => {
  for (const action of ['stop', 'unmap', 'owner', 'token', 'command', 'manager']) {
    let entered = false, cancelled = false, release;
    const gate = new Promise(resolve => { release = resolve; });
    const transcriber = { async transcribe(_bytes, { signal }) { entered = true; signal.addEventListener('abort', () => { cancelled = true; release(); }, { once: true }); await gate; return { text: 'позднее поручение' }; } };
    let commands = 0;
    const { fake, bridge, manager, topic } = await mapped(t, { handlers: { transcriber, onCommand: () => { commands++; } } });
    fake.file('v');
    fake.message({ chat: GROUP, thread: topic.coder, voice: { file_id: 'v', duration: 1 } });
    await until(() => entered, 'voice entered');
    if (!['command','manager'].includes(action)) fake.message({ chat: GROUP, thread: topic.coder, text: 'старый текст в очереди' });
    if (!['command','manager'].includes(action)) await until(() => bridge.status().counters.accepted === 3, 'text queued');
    if (action === 'stop') await bridge.stop();
    if (action === 'unmap') bridge.unmapChat('chat-1');
    if (action === 'owner') await bridge.configure({ ownerId: STRANGER });
    if (action === 'token') await bridge.configure({ token: `${BOT.id}:${'X'.repeat(35)}` });
    if (action === 'command') fake.message({ chat: GROUP, thread: topic.coder, text: '/stop' });
    if (action === 'manager') { manager.chats[0].state = 'stopping'; manager.events.emit('state', { chatId: 'chat-1' }); }
    await until(() => cancelled, `${action} cancels`);
    await bridge.settled();
    assert.equal(manager.inputs.length, 0, action);
    if (action === 'command') assert.equal(commands, 1, 'stop runs before ASR');
    assert.ok(!fake.sent.some(item => item.text.includes('Распознано:')), action);
  }
});

test('another bot token starts the cursor anew, unbinds the dialog and re-checks every group', async t => {
  const { fake, bridge, state } = await mapped(t);
  fake.group(OTHER_GROUP);
  await bridge.mapChat('chat-2', { telegramChatId: OTHER_GROUP });
  fake.message({ text: '/status' });
  await until(() => state().lastUpdateId !== null && bridge.status().counters.accepted === 2, 'a cursor');

  const next = { id: 8004, is_bot: true, username: 'second_test_bot', first_name: 'Second' };
  const nextToken = `${next.id}:${'N'.repeat(35)}`;
  fake.bot = next; fake.token = nextToken;
  fake.group(OTHER_GROUP, { admin: false });                      // the new bot is not an administrator there
  const switched = fake.calls.length;
  await bridge.configure({ token: nextToken });
  await until(() => bridge.status().state === 'online' && bridge.status().bot?.id === next.id, 'online as the new bot');
  await until(() => bridge.status().mappings.find(item => item.chatId === 'chat-1').problem === null, 'the first group checked');
  const status = bridge.status();
  assert.equal(status.control.telegramBound, false, 'the private dialog belongs to a bot');
  assert.match(status.mappings.find(item => item.chatId === 'chat-2').problem, /администратором/);
  assert.equal(state().bot.username, 'second_test_bot');
  // The state says "online" just before the poll is sent: wait for the poll itself.
  const firstPoll = await until(() => fake.calls.slice(switched).find(call => call.method === 'getUpdates'), 'the first poll of the new bot');
  assert.equal(firstPoll.params.offset, undefined, 'the first poll of the new bot has no offset');
  assert.ok(!JSON.stringify(status).includes(nextToken));
});

test('a refused token and a second poller are states, not crashes', async t => {
  const wrong = await setup(t, { token: `111:${'W'.repeat(35)}`, start: false });
  await wrong.bridge.start();
  await until(() => wrong.bridge.status().state === 'unauthorized', 'unauthorized');
  assert.match(wrong.bridge.status().detail, /не принял токен/);

  const taken = await setup(t, { start: false });
  taken.fake.fail('getUpdates', { error_code: 409, description: 'Conflict: terminated by other getUpdates request' }, 3);
  await taken.bridge.start();
  await until(() => taken.bridge.status().state === 'conflict', 'conflict');
  assert.match(taken.bridge.status().detail, /другая программа/);
  await taken.bridge.stop();
  assert.equal(taken.bridge.status().state, 'stopped');
});

test('a silent handler is reported instead of being waited for forever', async t => {
  const { fake, texts } = await bound(t, { handlers: { onCommand: () => new Promise(() => {}) } });
  fake.message({ text: '/status' });
  await until(() => texts().some(text => /обработчик не ответил/.test(text)), 'the timeout notice', 3000);
});

test('settings changed twice at once leave one connection and one listener', async t => {
  const { fake, bridge, manager, topic } = await mapped(t);
  await Promise.all([bridge.configure({ machineName: 'первая' }), bridge.configure({ machineName: 'вторая' }), bridge.start(), bridge.configure({ staleSeconds: 120 })]);
  await until(() => bridge.status().state === 'online', 'online again');
  assert.equal(manager.events.listenerCount('event'), 1);
  assert.equal(bridge.status().machineName, 'вторая');
  fake.sent.length = 0;
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', text: 'один раз', done: true });
  await until(() => fake.sent.length >= 1, 'the block');
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(fake.sent.filter(message => message.text === 'один раз').length, 1);
  assert.equal(fake.sent[0].message_thread_id, topic.coder);
  await bridge.stop();
  assert.equal(manager.events.listenerCount('event'), 0);
});

test('saving the same owner again keeps the control dialog; another owner has to send /start', async t => {
  const { bridge } = await bound(t);
  for (const same of [OWNER, String(OWNER), ` ${OWNER} `]) {
    await bridge.configure({ ownerId: same, machineName: 'винда' });
    assert.equal(bridge.status().control.telegramBound, true, `owner given as ${JSON.stringify(same)}`);
  }
  assert.equal(bridge.status().ownerId, OWNER);
  await bridge.configure({ ownerId: STRANGER });
  assert.equal(bridge.status().control.telegramBound, false);
});

test('unmapping while the group is being made wins: no mapping, no topics, nothing sent', async t => {
  let asked = 0, release;
  const made = new Promise(resolve => { release = resolve; });
  const { fake, bridge, manager, state } = await bound(t, { handlers: { provisionGroup: async () => { asked += 1; await made; return { telegramChatId: fake.group(GROUP) }; } } });
  const mapping = bridge.mapChat('chat-1').catch(error => error);
  await until(() => asked === 1, 'the helper asked');
  bridge.unmapChat('chat-1');
  release();
  const refused = await mapping;
  assert.equal(refused.code, 'conflict');
  assert.match(refused.message, new RegExp(`отвязали во время подключения\. Группа ${GROUP} создана и осталась непривязанной`));
  assert.deepEqual(bridge.status().mappings, []);
  assert.equal(state().chats['chat-1'], undefined);
  assert.equal(fake.topics.length, 0);
  assert.ok(!fake.calls.some(call => call.method === 'getChat'), 'the group was not even checked');
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', text: 'после отмены', done: true });
  fake.message({ text: '/start' });
  await until(() => fake.sent.length === 1, 'the answer to /start, sent after the event');
  assert.ok(!JSON.stringify(fake.sent).includes('после отмены'));
});

test('unmapping while the group is checked or its topics are made also wins', async t => {
  const { fake, bridge, state } = await bound(t);
  fake.group(GROUP);
  for (const method of ['getChatMember', 'createForumTopic']) {
    const release = fake.hold(method);
    const before = fake.calls.filter(call => call.method === method).length;
    const mapping = bridge.mapChat('chat-1', { telegramChatId: GROUP }).catch(error => error);
    await until(() => fake.calls.filter(call => call.method === method).length > before, `${method} asked`);
    bridge.unmapChat('chat-1');
    release();
    const refused = await mapping;
    assert.equal(refused.code, 'conflict', method);
    assert.match(refused.message, /отвязали во время подключения/);
    assert.deepEqual(bridge.status().mappings, [], method);
    assert.equal(state().chats['chat-1'], undefined, method);
  }
  // Mapping again afterwards works as usual.
  const mapping = await bridge.mapChat('chat-1', { telegramChatId: GROUP });
  assert.equal(mapping.problem, null);
  assert.deepEqual(mapping.topics.map(item => item.agentId), ['coordinator', 'coder']);
});

test('a slow topic creation rechecks forwarding before sending a mixed block', async t => {
  const { fake, bridge, manager, texts } = await mapped(t);
  await bridge.configure({ forwardAgentMessages: true });
  manager.chats[0].agents.push({ id: 'tester', name: 'Тестер' });
  const release = fake.hold('createForumTopic');
  try {
    manager.emit('chat-1', 'tester', 'input', { source: 'chat', text: 'hidden-peer-message' });
    manager.emit('chat-1', 'tester', 'text', { channel: 'answer', text: 'visible-reply', done: true });
    await until(() => fake.calls.some(call => call.method === 'createForumTopic' && call.params.name.includes('Тестер')), 'creating the topic');
    await bridge.configure({ forwardAgentMessages: false });
  } finally { release(); }
  await until(() => texts(GROUP).length, 'reply');
  assert.deepEqual(texts(GROUP), ['visible-reply']);
});

test('a block that waits for a new topic is not sent once the chat is unmapped, and nothing is reported', async t => {
  const { fake, bridge, manager } = await mapped(t);
  manager.chats[0].agents.push({ id: 'tester', name: 'Тестер' });
  const release = fake.hold('createForumTopic');
  manager.emit('chat-1', 'tester', 'text', { channel: 'answer', text: 'ждёт тему', done: true });
  await until(() => fake.calls.some(call => call.method === 'createForumTopic' && call.params.name.includes('Тестер')), 'the topic being made');
  bridge.unmapChat('chat-1');
  release();
  fake.message({ text: '/start' });
  await until(() => fake.sent.length === 1, 'the answer to /start');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.ok(!JSON.stringify(fake.sent).includes('ждёт тему'), 'nothing is published after the unmapping');
  assert.equal(bridge.status().lastError, null, 'an unmapping is not an error');
  assert.deepEqual(bridge.status().mappings, []);
});
