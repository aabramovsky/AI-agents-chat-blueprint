import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openManager } from '../../src/editor/manager.mjs';
import { prepareHome } from '../../src/editor/layout.mjs';
import { startServer, assetFiles } from '../../src/editor/server.mjs';
import { createTranslator } from '../../src/i18n/runtime.mjs';
import { renderFields, describeError, renderMessage, catalogs } from '../../src/i18n/node.mjs';
import { localizeHtml } from '../../src/i18n/html.mjs';
import { StorageHealth } from '../../src/editor/storage-health.mjs';
import { renderStored } from '../../src/editor/layout.mjs';
import { useCatalogs, setLanguage, tStored } from '../../src/editor/ui/i18n.js';
import { scratch, cleanup } from '../core/helpers.mjs';

async function setup(t, locale = 'ru') {
  const root = scratch('achat-i18n-state'), home = join(root, 'Editor');
  t.after(() => cleanup(root));
  prepareHome(home, { language: locale });
  const manager = await openManager({ home, drivers: {} });
  t.after(() => manager.close({ stopAgents: true }));
  return { home, manager };
}

test('saved language is installation-wide, transactional and independent from appearance and runtime', async t => {
  const { home, manager } = await setup(t);
  const other = await setup(t, 'en');
  const settingsFile = join(home, 'config', 'settings.json');
  manager.catalog.settings.extra = { retained: true };
  manager.configureAppearance({ fontSize: 20 });
  const appearance = manager.snapshot().appearance;
  let events = 0, inputs = 0;
  manager.events.on('event', () => inputs++);
  manager.events.on('state', () => { events++; assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).language, manager.language); });
  const runtime = manager.chatRuntime('sentinel'), queue = [];
  runtime.pending = { marker: 'same operation' };
  runtime.agents.set('sentinel', { state: 'busy', queue, session: null });
  const pending = runtime.pending;
  assert.deepEqual(manager.configureLanguage({ language: 'en' }), { language: 'en' });
  assert.equal(manager.snapshot().language, 'en');
  assert.deepEqual(manager.snapshot().appearance, appearance);
  assert.deepEqual(manager.catalog.settings.extra, { retained: true });
  assert.equal(manager.chatRuntime('sentinel').pending, pending);
  assert.equal(manager.agentRuntime('sentinel', 'sentinel').queue, queue);
  assert.equal(events, 1);
  assert.equal(inputs, 0);
  const before = readFileSync(settingsFile);
  for (const value of [null, [], {}, { language: 'de' }, { language: 'en', extra: true }, 'ru']) {
    assert.throws(() => manager.configureLanguage(value), { code: 'invalid' });
    assert.deepEqual(readFileSync(settingsFile), before);
  }
  manager.storage.settingsDamaged = true;
  assert.throws(() => manager.configureLanguage({ language: 'ru' }), { code: 'invalid' });
  assert.equal(manager.language, 'en');
  assert.equal(events, 1);
  assert.equal(other.manager.language, 'en');
  manager.storage.settingsDamaged = false;
  const save = manager.storage.saveSettings;
  const failure = Object.assign(new Error('disk reason'), { code: 'EACCES', details: { operation: 'save' } });
  manager.storage.saveSettings = () => { throw failure; };
  assert.throws(() => manager.configureLanguage({ language: 'ru' }), error => error === failure && error.code === 'EACCES' && error.details.operation === 'save');
  assert.equal(failure.message, 'disk reason');
  assert.deepEqual(failure.i18n, { key: 'settings.language.unavailable', params: { reason: 'disk reason' } });
  assert.equal(manager.language, 'en');
  manager.storage.saveSettings = save;
  manager.runtime.delete('sentinel');
});

test('old or malformed language fields read as Russian without writing a migration', async t => {
  const { home, manager } = await setup(t, 'en');
  await manager.close();
  const file = join(home, 'config', 'settings.json');
  for (const settings of [{ schema: 1 }, { schema: 1, language: 'es' }]) {
    const before = JSON.stringify(settings);
    writeFileSync(file, before);
    const opened = await openManager({ home, drivers: {} });
    assert.equal(opened.snapshot().language, 'ru');
    assert.equal(readFileSync(file, 'utf8'), before);
    await opened.close();
  }
});

test('HTTP language change authenticates normally; pre-auth HTML and errors follow saved state', async t => {
  const { home, manager } = await setup(t);
  const host = await startServer({ home, manager, publish: false });
  t.after(() => host.close({ closeManager: false }));
  const request = (path, method = 'GET', data, cookie, origin) => fetch(host.origin + path, { method,
    headers: { ...(data !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}) },
    body: data === undefined ? undefined : JSON.stringify(data) });
  assert.equal((await request('/api/settings/language', 'PATCH', { language: 'en' })).status, 401);
  const key = new URL(host.url).hash.slice(5);
  const auth = await request('/api/auth', 'POST', { key });
  const cookie = auth.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/api/settings/language', 'PATCH', { language: 'en' }, cookie, 'https://example.org')).status, 403);
  assert.equal(manager.language, 'ru');
  const saved = await request('/api/settings/language', 'PATCH', { language: 'en' }, cookie);
  assert.deepEqual(await saved.json(), { language: 'en' });
  const html = await (await request('/')).text();
  assert.match(html, /<html lang="en"/);
  assert.match(html, /Agents Chat — chat editor/);
  const invalid = await request('/api/settings/language', 'PATCH', { language: 'de' }, cookie);
  assert.equal(invalid.status, 400);
  assert.deepEqual((await invalid.json()).error, { code: 'invalid', message: 'Choose Russian or English.' });
  for (const asset of ['/i18n/runtime.mjs', '/i18n/locales/ru.json', '/i18n/locales/en.json']) assert.equal((await request(asset)).status, 200);
  const unauthorized = await request('/api/state');
  assert.equal(unauthorized.status, 401);
  assert.match((await unauthorized.json()).error.message, /Access denied/);
});

test('Node, cached fields, notices and the window render the same explicit nested program cause', () => {
  useCatalogs(catalogs);
  const descriptor = { key: 'notices.delivery.chatFailed', params: { detail: 'canonical cause' },
    labels: { detail: { key: 'errors.storage.unavailable', params: {} } } };
  const original = { error: 'canonical outer', errorI18n: descriptor };
  for (const language of ['en', 'ru']) {
    setLanguage(language);
    const text = renderStored(language, descriptor, original.error);
    assert.equal(renderMessage(language, { message: original.error, i18n: descriptor }), text);
    assert.deepEqual(renderFields(language, original, ['error']), { error: text });
    assert.equal(tStored(descriptor, original.error), text);
  }
  assert.equal(original.error, 'canonical outer');
  assert.equal(descriptor.params.detail, 'canonical cause');
});

test('explicit state descriptors change human text without replacing canonical stored fields or foreign messages', () => {
  const original = { error: 'canonical', errorI18n: { key: 'settings.language.invalid', params: {} }, name: 'имя пользователя' };
  assert.equal(renderFields('en', original, ['error']).error, 'Choose Russian or English.');
  assert.equal('errorI18n' in renderFields('en', original, ['error']), false);
  assert.deepEqual(original.errorI18n, { key: 'settings.language.invalid', params: {} });
  assert.equal(renderFields('ru', original, ['error']).error, 'Выберите русский или английский язык.');
  assert.equal(original.error, 'canonical');
  assert.equal(renderFields('en', original, ['error']).name, original.name);
  assert.equal(renderFields('en', { error: 'Причина провайдера' }, ['error']).error, 'Причина провайдера');
  assert.equal(renderMessage('en', { key: 'settings.language.invalid', message: 'foreign key' }), 'foreign key');
  assert.deepEqual(describeError(Object.assign(new Error('canonical'), { i18n: original.errorI18n })), { text: 'canonical', i18n: original.errorI18n });
});

test('server HTML interpolation affects only marked static text and keeps markup out of attributes', () => {
  const source = '<html lang="ru"><title data-i18n="ui.app.title">old</title><button aria-label="old" data-i18n-aria-label="settings.language.invalid">keep</button><p>Имя пользователя</p></html>';
  const html = localizeHtml(source, 'en');
  assert.match(html, /aria-label="Choose Russian or English\."/);
  assert.match(html, /<p>Имя пользователя<\/p>/);
  assert.match(html, />keep<\/button>/);
  // The shared translator does no HTML interpretation; each renderer owns escaping.
  const translate = createTranslator({ en: { name: '{{value}}' } });
  assert.equal(translate('en', 'name', { value: '<script>"{{value}}' }), '<script>"{{value}}');
  assert.equal(localizeHtml('<span data-i18n="unknown.key">A &amp; B</span>', 'en'), '<span data-i18n="unknown.key">A &amp; B</span>');
  const previous = catalogs.en['settings.language.invalid'];
  try {
    catalogs.en['settings.language.invalid'] = '$& <tag> $\' "quoted"';
    const inserted = localizeHtml('<button data-i18n-title="settings.language.invalid">keep</button>', 'en');
    assert.match(inserted, /title="\$&amp; &lt;tag&gt; \$&#39; &quot;quoted&quot;"/);
  } finally { catalogs.en['settings.language.invalid'] = previous; }
});

test('every static route points to a real file in the source payload', () => {
  for (const { url, file } of assetFiles()) assert.equal(statSync(file).isFile(), true, `${url} -> ${file}`);
});

test('Manager can select a fresh language explicitly and does not overwrite an existing choice', async t => {
  const root = scratch('achat-language-explicit'); t.after(() => cleanup(root));
  const home = join(root, 'Editor');
  const first = await openManager({ home, language: 'en', drivers: {} });
  assert.equal(first.language, 'en');
  await first.close();
  const next = await openManager({ home, language: 'ru', drivers: {} });
  assert.equal(next.language, 'en');
  await next.close();
});

test('cached discovery and a failed agent change language without rediscovery or rewriting their history', async t => {
  const root = scratch('achat-language-discovery');
  const home = join(root, 'Editor');
  let discoveries = 0, failure = Object.assign(new Error('canonical discovery failure'), {
    i18n: { key: 'settings.language.invalid' },
  });
  const driver = { id: 'fake', label: 'Test provider', async discover() { discoveries++; throw failure; },
    open() { throw new Error('A failed discovery must not start a provider'); } };
  const manager = await openManager({ home, language: 'ru', drivers: { fake: driver } });
  const host = await startServer({ home, manager, publish: false });
  t.after(async () => { await host.close({ stopAgents: true }); cleanup(root); });
  const auth = await fetch(host.origin + '/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: new URL(host.url).hash.slice(5) }) });
  const cookie = auth.headers.get('set-cookie').split(';')[0];
  const get = async path => (await fetch(host.origin + path, { headers: { cookie } })).json();
  assert.equal((await get('/api/catalog')).providers[0].error, 'Выберите русский или английский язык.');
  const project = manager.saveProject({ name: 'Test project', paths: [root] });
  const chat = await manager.createChat({ projectId: project.id, name: 'Test chat', agents: [
    { id: 'coordinator', name: 'Coordinator', provider: 'fake', model: 'small', coordinator: true, prompt: '' },
  ] });
  await manager.startChat(chat.id);
  const history = JSON.stringify(manager.history(chat.id, 'coordinator'));
  const rawDiscovery = JSON.stringify(manager.found);
  manager.configureLanguage({ language: 'en' });
  const state = await get('/api/state');
  assert.equal(state.providers[0].error, 'Choose Russian or English.');
  assert.equal('errorI18n' in state.providers[0], false);
  assert.equal((await get('/api/catalog')).providers[0].error, state.providers[0].error);
  assert.equal(state.chats[0].agents[0].error, state.providers[0].error);
  assert.equal(state.chats[0].agents[0].state, 'failed');
  assert.equal(discoveries, 1);
  assert.equal(JSON.stringify(manager.found), rawDiscovery);
  assert.equal(JSON.stringify(manager.history(chat.id, 'coordinator')), history);
  assert.equal(manager.agentRuntime(chat.id, 'coordinator').error, failure.message);

  await manager.stopChat(chat.id);
  assert.equal(manager.viewChat(manager.chat(chat.id)).agents[0].error, null);
  failure = new Error('Foreign provider detail {{literal}}');
  await manager.discover({ refresh: true });
  await manager.startChat(chat.id);
  assert.equal(manager.viewChat(manager.chat(chat.id)).agents[0].error, failure.message);
  assert.equal(manager.agentRuntime(chat.id, 'coordinator').errorI18n, null);
});

test('storage retry replaces the translation descriptor together with its actual cause', async t => {
  let cause = Object.assign(new Error('canonical storage failure'), { i18n: { key: 'settings.language.invalid' } });
  const health = new StorageHealth({ check() { if (cause) throw cause; return { ok: true }; },
    append() {}, changed() {}, suspend() {}, resumed() {}, delays: [60000] });
  t.after(() => health.close());
  assert.throws(() => health.require(), { code: 'storage-unavailable' });
  assert.equal(renderFields('en', health.view(), ['detail']).detail, 'Choose Russian or English.');
  assert.equal(health.view().detail, 'canonical storage failure');
  cause = new Error('Foreign OS detail {{literal}}');
  await assert.rejects(() => health.retry(), { code: 'storage-unavailable' });
  assert.equal(renderFields('en', health.view(), ['detail']).detail, cause.message);
  assert.equal(health.view().detailI18n, undefined);
  cause = null;
  await health.retry();
  assert.equal(health.view(), null);
});
