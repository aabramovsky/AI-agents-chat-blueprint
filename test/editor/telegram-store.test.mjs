import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTelegramStore } from '../../src/editor/telegram/store.mjs';
import { createSecretStore, TOKEN_ENV } from '../../src/editor/telegram/secret.mjs';

function folder(t) {
  const home = mkdtempSync(join(process.env.ACHAT_TEST_TMP || tmpdir(), 'editor-telegram-store-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}
const open = home => { const store = createTelegramStore({ configFile: join(home, 'config', 'telegram.json'), stateFile: join(home, 'state', 'telegram.json') }); store.load(); return store; };
const DUMMY = `${4242}:${'D'.repeat(35)}`;          // shaped like a token, obviously not one

test('settings start disabled, are checked, and survive a restart', t => {
  const home = folder(t);
  const store = open(home);
  assert.deepEqual(store.config, { v: 1, enabled: false, ownerId: null, machineName: '', staleSeconds: 300,
    forwardService: false, forwardAgentMessages: false, voiceReplies: false });
  store.saveConfig({ enabled: true, ownerId: '5001', machineName: '  винда ' });
  assert.deepEqual(open(home).config, { v: 1, enabled: true, ownerId: 5001, machineName: 'винда', staleSeconds: 300,
    forwardService: false, forwardAgentMessages: false, voiceReplies: false });
  for (const patch of [{ ownerId: -1 }, { ownerId: 'abc' }, { ownerId: 1.5 }, { enabled: 'yes' }, { machineName: 'a\nb' }, { machineName: 'x'.repeat(41) }, { staleSeconds: 5 }, { token: 'x' }])
    assert.throws(() => store.saveConfig(patch), { code: 'invalid' }, JSON.stringify(patch));
  assert.equal(open(home).config.ownerId, 5001, 'a refused change writes nothing');
  assert.ok(!readFileSync(join(home, 'config', 'telegram.json'), 'utf8').includes('token'));
});

test('existing connections opt into each forwarding preference independently', t => {
  const home = folder(t);
  mkdirSync(join(home, 'config'));
  const file = join(home, 'config', 'telegram.json');
  const previous = JSON.stringify({ v: 1, enabled: true, ownerId: 5001, machineName: 'work' });
  writeFileSync(file, previous);
  const store = open(home);
  assert.equal(store.config.forwardService, false);
  assert.equal(store.config.forwardAgentMessages, false);
  assert.equal(store.config.voiceReplies, false);
  assert.equal(readFileSync(file, 'utf8'), previous);
  store.saveConfig({ forwardService: true });
  open(home).saveConfig({ forwardAgentMessages: true });
  for (const patch of [{ forwardService: 'false' }, { forwardAgentMessages: 1 }, { forwardAgentMessages: null }, { voiceReplies: 1 }])
    assert.throws(() => store.saveConfig(patch), { code: 'invalid' });
  const next = open(home);
  assert.equal(next.config.forwardAgentMessages, true);
  assert.equal(next.config.forwardService, true);
  next.saveConfig({ forwardService: false, voiceReplies: true });
  assert.deepEqual(open(home).config, { ...JSON.parse(previous), staleSeconds: 300, forwardService: false, forwardAgentMessages: true, voiceReplies: true });
});

test('state is written at once and a damaged file is put aside with a notice', t => {
  const home = folder(t);
  const store = open(home);
  assert.deepEqual(store.state, { v: 1, lastUpdateId: null, bot: null, control: null, chats: {} });
  store.saveState(s => { s.lastUpdateId = 41; s.chats['chat-1'] = { telegramChatId: -100, title: 'т', topics: { a: 7 } }; });
  assert.equal(open(home).state.chats['chat-1'].topics.a, 7);
  assert.equal(store.takeNotice(), null);

  writeFileSync(join(home, 'state', 'telegram.json'), '{ "lastUpdateId": 41, "chats": ');
  const again = open(home);
  assert.deepEqual(again.state, { v: 1, lastUpdateId: null, bot: null, control: null, chats: {} });
  const notice = again.takeNotice();
  assert.match(notice.text, /повреждено.*привязать снова/);
  assert.equal(notice.i18n.key, 'service.telegram.stateReset');
  assert.match(notice.i18n.params.file, /^telegram.json.broken-/);
  assert.equal(again.takeNotice(), null, 'the notice is given once');
  assert.ok(readdirSync(join(home, 'state')).some(name => name.startsWith('telegram.json.broken-')), 'the damaged file is kept');
});

test('unreadable settings are an error, not silent defaults', t => {
  const home = folder(t);
  mkdirSync(join(home, 'config'));
  writeFileSync(join(home, 'config', 'telegram.json'), '{ "enabled": true, "ownerId": ');
  assert.throws(() => open(home), { code: 'invalid' });
  writeFileSync(join(home, 'config', 'telegram.json'), JSON.stringify({ enabled: true, ownerId: 'nobody' }));
  assert.throws(() => open(home), { code: 'invalid' });
});

test('the secret store keeps the token out of the file and falls back to the environment', async t => {
  const home = folder(t);
  const file = join(home, 'telegram.secret');
  const seen = [];
  const protect = async (operation, input) => { seen.push(operation); return operation === 'protect' ? Buffer.from(`sealed:${input}`).toString('hex') : Buffer.from(input, 'hex').toString().slice(7); };
  const store = createSecretStore({ file, platform: 'win32', env: {}, protect });
  assert.deepEqual(store.describe(), { stored: false, kind: 'none', canStore: true });
  assert.equal(await store.load(), null);
  await store.save(DUMMY);
  assert.deepEqual(store.describe(), { stored: true, kind: 'dpapi', canStore: true });
  assert.ok(!readFileSync(file, 'utf8').includes(DUMMY), 'the file holds the protected form only');
  assert.equal(await store.load(), DUMMY);
  await store.clear();
  assert.equal(existsSync(file), false);

  const env = createSecretStore({ file, platform: 'linux', env: { [TOKEN_ENV]: DUMMY }, protect });
  assert.deepEqual(env.describe(), { stored: false, kind: 'env', canStore: false });
  assert.equal(await env.load(), DUMMY);
  const refused = await env.save(DUMMY).catch(error => error);
  assert.equal(refused.code, 'unsupported');
  assert.ok(!refused.message.includes(DUMMY));
  assert.equal(existsSync(file), false);

  writeFileSync(file, 'not json');
  assert.equal((await createSecretStore({ file, platform: 'win32', env: {}, protect }).load().catch(error => error)).code, 'invalid');
});

test('Windows protects the token for the current user and gives it back', { skip: process.platform !== 'win32' }, async t => {
  const home = folder(t);
  const file = join(home, 'telegram.secret');
  const store = createSecretStore({ file, env: {} });
  await store.save(DUMMY);
  const written = readFileSync(file, 'utf8');
  assert.ok(!written.includes(DUMMY) && !written.includes('D'.repeat(35)), 'the token is not in the file');
  assert.equal(JSON.parse(written).kind, 'dpapi');
  assert.equal(await createSecretStore({ file, env: {} }).load(), DUMMY);
});
