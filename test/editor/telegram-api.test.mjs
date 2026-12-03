import test from 'node:test';
import assert from 'node:assert/strict';
import { createBotApi, TelegramError } from '../../src/editor/telegram/bot-api.mjs';
import { startFakeTelegram, TOKEN } from './telegram-fake-api.mjs';

test('a call returns the result and an error names the method, never the address or the token', async t => {
  const fake = await startFakeTelegram();
  t.after(() => fake.close());
  const api = createBotApi({ token: TOKEN, apiBase: fake.apiBase });
  assert.equal((await api.call('getMe')).username, fake.bot.username);

  fake.fail('sendMessage', { error_code: 400, description: `Bad Request: echo ${TOKEN}` });
  const refused = await api.call('sendMessage', { chat_id: 1, text: 'x' }).catch(error => error);
  assert.ok(refused instanceof TelegramError);
  assert.equal(refused.kind, 'rejected');
  assert.equal(refused.method, 'sendMessage');
  for (const text of [refused.message, refused.description, JSON.stringify(refused), String(refused.stack)]) {
    assert.ok(!text.includes(TOKEN), 'the token must not appear in an error');
    assert.ok(!text.includes(fake.apiBase), 'the address must not appear in an error');
  }
});

test('answers of Telegram map to kinds the bridge acts on', async t => {
  const fake = await startFakeTelegram();
  t.after(() => fake.close());
  const api = createBotApi({ token: TOKEN, apiBase: fake.apiBase });
  const kind = async answer => { fake.fail('getMe', answer); return (await api.call('getMe').catch(error => error)); };
  assert.equal((await kind({ error_code: 401, description: 'Unauthorized' })).kind, 'unauthorized');
  assert.equal((await kind({ error_code: 409, description: 'Conflict: terminated by other getUpdates request' })).kind, 'conflict');
  const rate = await kind({ error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } });
  assert.equal(rate.kind, 'rate'); assert.equal(rate.retryAfter, 7);
  assert.equal((await kind({ error_code: 502, description: 'Bad Gateway' })).kind, 'server');

  const wrong = createBotApi({ token: `999:${'W'.repeat(35)}`, apiBase: fake.apiBase });
  assert.equal((await wrong.call('getMe').catch(error => error)).kind, 'unauthorized');
});

test('no answer is a network error: unreachable host, timeout, stop', async t => {
  const fake = await startFakeTelegram();
  t.after(() => fake.close());
  const dead = createBotApi({ token: TOKEN, apiBase: 'http://127.0.0.1:9' });
  const offline = await dead.call('getMe', {}, { timeoutMs: 3000 }).catch(error => error);
  assert.equal(offline.kind, 'network');
  assert.ok(!offline.message.includes(TOKEN));

  const api = createBotApi({ token: TOKEN, apiBase: fake.apiBase });
  const slow = await api.call('getUpdates', { timeout: 5 }, { timeoutMs: 150 }).catch(error => error);
  assert.equal(slow.kind, 'network');

  const controller = new AbortController();
  const pending = api.call('getUpdates', { timeout: 5 }, { timeoutMs: 8000, signal: controller.signal }).catch(error => error);
  setTimeout(() => controller.abort(), 50);
  assert.equal((await pending).kind, 'network');
});

test('what is not shaped like a bot token is refused before any request', () => {
  for (const value of ['', 'password', '123', 'abc:def', null, undefined, 12345]) {
    const error = (() => { try { createBotApi({ token: value }); return null; } catch (caught) { return caught; } })();
    assert.ok(error instanceof TelegramError);
    assert.equal(error.kind, 'unauthorized');
    if (typeof value === 'string' && value.length > 3) assert.ok(!error.message.includes(value));
  }
});

test('audio download checks metadata, actual streamed bytes and path; errors never reveal the token', async t => {
  const fake = await startFakeTelegram(); t.after(() => fake.close());
  const api = createBotApi({ token: TOKEN, apiBase: fake.apiBase });
  fake.file('ok', Buffer.from('ogg'));
  assert.equal((await api.downloadFile('ok')).toString(), 'ogg');
  fake.file('large', Buffer.alloc(200), { declaredSize: 1 });
  assert.equal((await api.downloadFile('large', { maxBytes: 100 }).catch(error => error)).kind, 'size');
  fake.file('metadata', Buffer.from('x'), { declaredSize: 200 });
  const before = fake.calls.filter(call => call.method === 'downloadFile').length;
  assert.equal((await api.downloadFile('metadata', { maxBytes: 100 }).catch(error => error)).kind, 'size');
  assert.equal(fake.calls.filter(call => call.method === 'downloadFile').length, before);
  for (const filePath of ['../secret', '/etc/passwd', 'https://example.com/steal', 'voice/%2e%2e/key']) {
    fake.file('unsafe', Buffer.from('x'), { filePath });
    assert.equal((await api.downloadFile('unsafe').catch(error => error)).kind, 'server');
  }
  fake.fail('getFile', { error_code: 400, description: `cannot read ${TOKEN}` });
  const error = await api.downloadFile('ok').catch(error => error);
  assert.ok(!String(error.stack).includes(TOKEN)); assert.ok(!JSON.stringify(error).includes(TOKEN));
  const release = fake.hold('downloadFile');
  const controller = new AbortController();
  const pending = api.downloadFile('ok', { signal: controller.signal });
  setTimeout(() => controller.abort(), 30);
  const aborted = await pending.catch(error => error); release();
  assert.equal(aborted.kind, 'network'); assert.ok(!String(aborted.stack).includes(TOKEN));
});
