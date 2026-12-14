// Program texts of the server, Manager, Telegram and machines in both languages: canonical Russian stays in
// errors, journals and data; a person reads the installation language; the model and the neighbour see no change.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openManager, EditorError } from '../../src/editor/manager.mjs';
import { Storage } from '../../src/editor/storage.mjs';
import { prepareHome, programError, programField, programText, renderStored } from '../../src/editor/layout.mjs';
import { startServer } from '../../src/editor/server.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { driverError, discoveryError } from '../../src/editor/providers/contract.mjs';
import { createSpeechRecognizer } from '../../src/editor/speech/recognizer.mjs';
import { createCommands } from '../../src/editor/commands.mjs';
import { resumeProblemText } from '../../src/editor/session-binding.mjs';
import { renderEvent } from '../../src/editor/telegram/stream.mjs';
import { createTelegramBridge } from '../../src/editor/telegram/bridge.mjs';
import { boundedCause } from '../../src/editor/telegram/service.mjs';
import { renderMessage, renderFields } from '../../src/i18n/node.mjs';
import { startFakeTelegram, until, OWNER, TOKEN } from '../editor/telegram-fake-api.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

async function served(t, language) {
  const root = scratch('achat-i18n-server'), home = join(root, 'Editor');
  t.after(() => cleanup(root));
  prepareHome(home, { language });
  const manager = await openManager({ home, drivers: { fake: fakeDriver() }, pollMs: 25 });
  t.after(() => manager.close({ stopAgents: true }).catch(() => {}));
  const host = await startServer({ home, manager, publish: false });
  t.after(() => host.close({ closeManager: false }));
  const json = data => data === undefined ? {} : { 'content-type': 'application/json' };
  const key = new URL(host.url).hash.slice(5);
  const auth = await fetch(host.origin + '/api/auth', { method: 'POST', headers: json({}), body: JSON.stringify({ key }) });
  const cookie = auth.headers.get('set-cookie').split(';')[0];
  const call = async (path, method = 'GET', data) => {
    const response = await fetch(host.origin + path, { method, headers: { cookie, ...json(data) }, body: data === undefined ? undefined : JSON.stringify(data) });
    return { status: response.status, body: await response.json() };
  };
  return { root, home, manager, call };
}

test('HTTP errors of the program follow the installation language; codes, details and canonical messages stay', async t => {
  const { root, manager, call } = await served(t, 'ru');
  const missing = join(root, 'нет такой папки');
  const ru = await call('/api/projects', 'POST', { name: 'Проект', paths: [missing] });
  assert.deepEqual([ru.status, ru.body.error], [400, { code: 'invalid', message: `Это не папка: ${missing}` }]);
  assert.throws(() => manager.saveProject({ name: 'Проект', paths: [missing] }), { code: 'invalid', message: `not a folder: ${missing}` });
  manager.configureLanguage({ language: 'en' });
  const en = await call('/api/projects', 'POST', { name: 'Проект', paths: [missing] });
  assert.deepEqual([en.status, en.body.error], [400, { code: 'invalid', message: `Not a folder: ${missing}` }]);
  assert.equal((await call('/api/chats', 'POST', { projectId: 'p-none', name: 'x', agents: [] })).body.error.code, 'not-found');
  assert.equal((await call('/api/links/resolve', 'POST', { target: 'ftp://example' })).body.error.message, 'HTTP/HTTPS web links and file links are supported.');
  const link = await call('/api/links/resolve', 'POST', { target: join(root, 'absent.txt') });
  assert.deepEqual([link.body.exists, link.body.error, 'errorI18n' in link.body], [false, 'The file or folder was not found.', false]);
});

test('a failed language save answers with the raw reason, its code and only the public details', async t => {
  const { manager, call } = await served(t, 'ru');
  manager.storage.saveSettings = () => { throw new EditorError('conflict', 'disk reason', { agentId: 'a1', path: 'P:/private' }); };
  const ru = await call('/api/settings/language', 'PATCH', { language: 'en' });
  assert.deepEqual([ru.status, ru.body.error], [409, { code: 'conflict', message: 'Не удалось сохранить язык программы: disk reason', details: { agentId: 'a1' } }]);
  assert.equal(manager.language, 'ru');
  manager.catalog.settings.language = 'en';
  const en = await call('/api/settings/language', 'PATCH', { language: 'ru' });
  assert.deepEqual(en.body.error, { code: 'conflict', message: 'Could not save the application language: disk reason', details: { agentId: 'a1' } });
});

test('a kept agent failure changes language without restarting, and the journal keeps its canonical text', async t => {
  const { root, manager } = await served(t, 'ru');
  const folder = join(root, 'repo');
  mkdirSync(folder);
  const project = manager.saveProject({ name: 'Проект', paths: [folder] });
  const chat = await manager.createChat({ projectId: project.id, name: 'Чат', agents: [{ id: 'solo', name: 'Соло', provider: 'fake', model: 'fake', prompt: '' }] });
  rmSync(folder, { recursive: true });
  await manager.startChat(chat.id);
  const agent = () => manager.snapshot().chats[0].agents[0];
  await until(() => agent().state === 'failed', 'the agent failed');
  assert.match(agent().error, /^Папки агента недоступны: .*Сохранённая сессия не сброшена\.$/);
  const events = manager.history(chat.id, 'solo', { limit: 1000 }).events.length;
  manager.configureLanguage({ language: 'en' });
  assert.match(agent().error, /^The agent folders are unavailable: .*The saved session is not reset\.$/);
  assert.equal(agent().state, 'failed');
  assert.equal('errorI18n' in agent(), false);
  const journal = manager.history(chat.id, 'solo', { limit: 1000 }).events;
  assert.equal(journal.length, events, 'switching the language writes nothing');
  const failed = journal.findLast(event => event.type === 'session' && event.data.state === 'failed');
  assert.match(failed.data.reason, /^Папки агента недоступны/);
  assert.equal(failed.data.reasonI18n.key, 'errors.agent.foldersMissingAtStart');
  assert.match(renderEvent(failed, 'en').text, /^The session ended: The agent folders are unavailable/);
  assert.match(renderEvent(failed, 'ru').text, /^Сессия завершилась: Папки агента недоступны/);
});

test('notices keep canonical text with a descriptor; a mode label and an own cause are read in the language of the reader', () => {
  const notice = programText('notices.permissions.savedForStart', { mode: 'Полный доступ' }, { mode: 'permissions.full' });
  assert.equal(notice.text, 'Разрешения: Полный доступ · сохранено для запуска.');
  assert.equal(renderStored('ru', notice.i18n, notice.text), notice.text);
  assert.match(renderStored('en', notice.i18n, notice.text), /^Permissions: .+ · saved for the start\.$/);
  assert.doesNotMatch(renderStored('en', notice.i18n, notice.text), /[А-Яа-яЁё]/);
  const cause = programText('errors.storage.unavailable');
  const nested = programText('notices.delivery.chatFailed', { detail: cause.text }, { detail: cause.i18n });
  assert.equal(nested.text, 'Доставка из чата не удалась: Хранилище чата недоступно. Ввод и доставка приостановлены.');
  assert.equal(renderStored('en', nested.i18n, nested.text), 'Delivery from the chat failed: The chat storage is unavailable. Input and delivery are paused.');
  const foreign = programText('notices.delivery.chatFailed', { detail: 'EPERM: provider text' });
  assert.equal(renderStored('en', foreign.i18n, foreign.text), 'Delivery from the chat failed: EPERM: provider text');
  assert.equal(renderStored('en', undefined, 'Текст модели'), 'Текст модели', 'a text without a descriptor is shown as written');
  const event = { seq: 1, chatId: 'c', agentId: 'a', type: 'notice', data: { level: 'warning', code: 'storage-gap', ...programText('notices.storage.gap', { count: 3 }) } };
  assert.equal(renderEvent(event, 'en').text, 'Warning: Events not saved during the storage failure: 3. The journal has a gap.');
  assert.equal(renderEvent(event, 'ru').text, 'Внимание: Во время сбоя хранилища не сохранено событий: 3. Журнал содержит пропуск.');
});

test('provider and speech texts of the program follow the reader; provider words and older English stay canonical', t => {
  const refused = driverError('timeout', 'errors.driver.claudePermissionsTimeout');
  assert.deepEqual([refused.code, refused.message, renderMessage('en', refused)], ['timeout', 'Claude не подтвердил смену разрешений', 'Claude did not confirm the permissions change']);
  const missing = discoveryError('Claude Code is not installed or is not on PATH', 'errors.driver.claudeNotInstalled');
  assert.equal(missing.error, 'Claude Code is not installed or is not on PATH', 'the older English text stays for diagnostics');
  assert.equal(renderFields('ru', missing, ['error']).error, 'Claude Code не установлен или не найден в PATH');
  const approval = { seq: 2, chatId: 'c', agentId: 'a', type: 'approval', data: { approvalId: 'r1', status: 'requested',
    ...programField('title', 'notices.driver.approvalFileChanges'), ...programField('detail', 'notices.driver.approvalFolder', { path: 'P:/repo' }) } };
  assert.equal(approval.data.title, 'Изменение файлов');
  assert.match(renderEvent(approval, 'en').text, /^Permission needed: File changes\nFolder: P:\/repo\n/);
  const foreign = { ...approval, data: { approvalId: 'r2', status: 'requested', title: 'Shell: npm test', detail: 'Codex: нужен доступ к сети' } };
  assert.match(renderEvent(foreign, 'en').text, /^Permission needed: Shell: npm test\nCodex: нужен доступ к сети\n/, 'the provider reason is shown as written');
  const home = scratch('achat-i18n-speech');
  t.after(() => cleanup(home));
  const speech = createSpeechRecognizer({ home }).status();
  assert.deepEqual([speech.ready, speech.detail, speech.detailI18n.key], [false,
    'Голосовой ввод ещё не установлен. Запустите установку распознавания из руководства программы.', 'errors.speech.notInstalled']);
  assert.equal(renderFields('en', speech, ['detail']).detail, 'Voice input is not installed yet. Run the recognition installation described in the program guide.');
});

test('older English refusals of the storage keep their text and code; the own nested look is read in either language', t => {
  const root = scratch('achat-i18n-storage'), home = join(root, 'data');
  t.after(() => cleanup(root));
  const storage = new Storage(home, { language: 'ru' }).open();
  t.after(() => storage.close());
  assert.throws(() => storage.chatDir('chat-0000000000000000'), error => error.code === 'not-found' && error.message === 'no such chat: chat-0000000000000000'
    && renderStored('ru', error.i18n, error.message) === 'Чат не найден: chat-0000000000000000');
  renameSync(join(home, 'storage.json'), join(home, 'storage.aside'));
  const look = storage.checkHome();
  assert.deepEqual([look.ok, look.kind, look.detail], [false, 'missing', 'storage.json of the data directory is missing']);
  assert.deepEqual([look.detailI18n.key, look.detailI18n.labels.what.key], ['errors.storage.look.fileMissing', 'errors.storage.subject.home']);
  assert.throws(() => storage.saveSettings(), error => {
    assert.deepEqual([error.code, error.message, error.details.detail], ['storage-unavailable',
      'the data directory is unavailable: storage.json of the data directory is missing', 'storage.json of the data directory is missing']);
    assert.equal(renderStored('ru', error.i18n, error.message), 'Папка данных недоступна: папка данных: нет файла storage.json');
    assert.equal(renderStored('en', error.i18n, error.message), 'The data folder is unavailable: storage.json of the data folder is missing');
    return true;
  });
});

test('a refused data folder names its reason in the language of the reader; the canonical message is the former one', t => {
  const root = scratch('achat-i18n-home'), home = join(root, 'other');
  t.after(() => cleanup(root));
  mkdirSync(home);
  writeFileSync(join(home, 'notes.txt'), 'x');
  assert.throws(() => prepareHome(home, { language: 'ru' }), error => {
    assert.deepEqual([error.code, error.details.reason], ['home', 'the folder holds something else']);
    assert.equal(error.message, `Каталог не пуст и не является каталогом данных редактора; программа ничего в нём не меняет: ${home} (the folder holds something else)`);
    assert.equal(renderStored('ru', error.i18n, error.message), `Каталог не пуст и не является каталогом данных редактора; программа ничего в нём не меняет: ${home} (в папке лежит что-то другое)`);
    assert.equal(renderStored('en', error.i18n, error.message), `The folder is not empty and is not an editor data folder; the program changes nothing in it: ${home} (the folder holds something else)`);
    return true;
  });
});

test('a nested cause under a limit keeps its descriptor only while every translation fits; a longer one is read now and cut', () => {
  const long = programError('errors.agent.foldersMissing', { name: 'a', folders: 'P'.repeat(101) });
  assert.deepEqual([long.message.length, renderStored('en', long.i18n, long.message).length], [130, 139], 'a canonical text within the limit, a longer translation');
  const en = boundedCause('en', long, 130);
  assert.equal(en.labels, undefined);
  assert.equal(en.params.detail, renderStored('en', long.i18n, long.message).slice(0, 130));
  const refusal = programText('errors.telegram.controlStart', en.params, en.labels);
  assert.ok(renderStored('en', refusal.i18n, refusal.text).startsWith(`${en.params.detail} Check the model`), 'the translated cause stays within 130 characters');
  const short = programError('errors.agent.foldersMissing', { name: 'a', folders: 'P:/x' });
  const kept = boundedCause('en', short, 130);
  assert.deepEqual([kept.params.detail, kept.labels.detail.key], [short.message, 'errors.agent.foldersMissing'], 'a cause that fits everywhere follows a later switch');
  assert.deepEqual(boundedCause('en', new Error('x'.repeat(200)), 130), { params: { detail: 'x'.repeat(130) } }, 'a foreign cause is cut as before');
});

test('a saved binding reason with a descriptor is read in either language; an older one stays literal', () => {
  const chat = { id: 'c' }, project = { id: 'p', paths: [] };
  const lost = resumeProblemText(chat, project, { session: { recoveryRequired: true, reason: 'Файл привязок сессий отсутствует или повреждён.', reasonI18n: { key: 'errors.session.bindingsLost', params: {} } } }, 'P:/x');
  assert.equal(renderStored('en', lost.i18n, lost.text), 'The session bindings file is missing or damaged.');
  const older = resumeProblemText(chat, project, { session: { recoveryRequired: true, reason: 'старая причина' } }, 'P:/x');
  assert.deepEqual(older, { text: 'старая причина' });
  assert.equal(resumeProblemText(chat, { id: 'other' }, { session: { chatId: 'c', projectId: 'p' } }, 'P:/x').i18n.key, 'errors.session.otherProject');
});

test('command answers name the problem in the installation language; codes and operations do not change', async () => {
  const manager = { language: 'en', snapshot: () => ({ projects: [], chats: [] }) };
  const commands = createCommands({ manager });
  await assert.rejects(commands.execute({ operation: 'no.such', args: {} }), error => error.code === 'invalid'
    && error.message === 'Неизвестная операция: no.such. Список: help' && renderMessage('en', error) === 'Unknown operation: no.such. List: help');
  const help = await commands.execute({ operation: 'help' });
  assert.ok(help.commands.some(item => item.operation === 'machine.status' && /[А-Яа-яЁё]/.test(item.description)), 'the reference of the control agent is unchanged');
});

async function telegram(t, { language = 'en', settings = { enabled: true, ownerId: OWNER, machineName: 'винда' } } = {}) {
  const home = scratch('achat-i18n-telegram');
  const fake = await startFakeTelegram();
  const manager = { language, events: new EventEmitter(), snapshot: () => ({ schema: 1, projects: [], chats: [] }), sendInput: () => ({ inputId: 'in-1' }) };
  let token = TOKEN;
  const secretStore = { describe: () => ({ stored: token !== null, kind: 'memory', canStore: true }), load: async () => token, save: async value => { token = value; }, clear: async () => { token = null; } };
  const bridge = createTelegramBridge({ home, manager, options: { apiBase: fake.apiBase, pollSeconds: 1, secretStore,
    outbox: { groupIntervalMs: 10, privateIntervalMs: 10, retryMs: 10, maxRetryMs: 40 } } });
  t.after(async () => { await bridge.close(); await fake.close(); cleanup(home); });
  await bridge.configure(settings);
  await bridge.start();
  return { manager, bridge, fake };
}

test('Telegram replies are formed in the installation language; kept status details follow a later switch', async t => {
  const { manager, bridge, fake } = await telegram(t);
  await until(() => bridge.status().state === 'online', 'the bridge online');
  fake.message({ text: '/start' });
  await until(() => fake.sent.length === 1, 'the answer to /start');
  assert.equal(fake.sent[0].text, 'This dialog controls the machine “винда”. Commands: /help');
  manager.language = 'ru';
  fake.message({ text: '/start' });
  await until(() => fake.sent.length === 2, 'the second answer');
  assert.equal(fake.sent[1].text, 'Этот диалог управляет машиной «винда». Команды: /help');
  assert.equal(fake.sent[0].text, 'This dialog controls the machine “винда”. Commands: /help', 'a sent reply is not edited');

  const other = await telegram(t, { language: 'en', settings: { enabled: true, ownerId: null } });
  await until(() => other.bridge.status().state === 'unconfigured', 'waiting for an owner');
  assert.equal(other.bridge.status().detail, 'Connect the owner with the “Link Telegram” button in the settings.');
  other.manager.language = 'ru';
  assert.equal(other.bridge.status().detail, 'Подключите владельца кнопкой «Привязать Telegram» в настройках.');
});
