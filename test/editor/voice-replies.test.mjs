import test from 'node:test';
import assert from 'node:assert/strict';
import { createVoiceReplies } from '../../src/editor/telegram/voice-replies.mjs';
import { Outbox } from '../../src/editor/telegram/stream.mjs';
import { spokenText } from '../../src/editor/speech/replies.mjs';
import { until } from './telegram-fake-api.mjs';

test('spoken copy keeps labels, expands numbers and omits code, addresses and markdown', () => {
  assert.equal(spokenText('## **Готово**\n- [Отчёт](https://example.org) для Codex и Claude.\n' +
    'Прошло 44 теста, 100%.\n~~~js\nignore()\n~~~\nhttps://example.org'),
    'Готово\nОтчёт для Кодекс и Клод.\nПрошло сорок четыре теста, сто процентов.');
  assert.equal(spokenText('0 5 17 20 109 114 900 008'), 'ноль пять семнадцать двадцать сто девять сто четырнадцать девятьсот ноль ноль восемь');
  assert.equal(spokenText('![image](https://test)\n~~~\nsome code'), '');
});

const target = { chat: 1, key: 'chat/a', private: false };
test('a dropped text piece prevents a voice receipt, and a pending voice slot can be cancelled', async t => {
  const sent = [], controller = new AbortController();
  const outbox = new Outbox({ groupIntervalMs: 20, maxBuffered: 12, maxBlock: 8,
    send: async (_target, text) => { sent.push(text); return { messageId: sent.length }; } });
  t.after(() => outbox.close());
  let receipts = 0;
  outbox.push(target, '12345678ABCDEFGH', { onSent: () => receipts++ });
  const slot = outbox.voiceSlot(target, controller.signal);
  controller.abort();
  assert.equal(await slot, false);
  await until(() => sent.length === 1);
  assert.equal(receipts, 0);
  assert.ok(sent[0].endsWith('ABCDEFGH'));
});

test('bounded synthesis keeps only four replies and rechecks the destination after work', async () => {
  const posted = [], problems = [];
  let release;
  const first = new Promise(resolve => { release = resolve; });
  let revision = 1;
  const replies = createVoiceReplies({
    speech: { render: async () => { await first; return Buffer.from('OggS'); } },
    current: job => job.revision === revision, outbox: { voiceSlot: async () => true },
    api: { sendVoice: async p => posted.push(p) }, report: code => problems.push(code),
  });
  function complete(i) {
    const agent = { chatId: 'chat', agentId: 'a' };
    const receipt = replies.track({ ...agent, data: { channel: 'answer', done: true, text: 'тест' } }, target, revision);
    receipt({ messageId: i, threadId: 11 });
    replies.event({ ...agent, type: 'turn-completed', data: { outcome: 'ok' } });
  }
  for (let i = 1; i <= 5; i++) complete(i);
  assert.deepEqual(problems, ['busy']);
  await Promise.resolve();
  revision++;
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(posted, []);
  complete(6);
  await until(() => posted.length);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].reply_parameters.message_id, 6);
  await replies.close();
});
