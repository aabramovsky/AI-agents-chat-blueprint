import test from 'node:test';
import assert from 'node:assert/strict';
import { Outbox, renderEvent, splitText } from '../../src/editor/telegram/stream.mjs';
import { until } from './telegram-fake-api.mjs';

const event = (type, data) => ({ seq: 1, at: '2026-12-02T10:00:00.000Z', chatId: 'chat-1', agentId: 'a', type, data });
const fast = { groupIntervalMs: 15, privateIntervalMs: 15, retryMs: 15, maxRetryMs: 60 };
const group = key => ({ key, chat: -100, private: false });

test('a refused delivery is reported once even when the rest of its stream is forgotten', async t => {
  const refused = [], sent = [];
  const box = new Outbox({ ...fast, maxBlock: 4,
    send: async () => { throw Object.assign(Error('group gone'), { kind: 'invalid' }); },
    onProblem: target => box.forget(other => other.key === target.key),
  });
  t.after(() => box.close());
  for (const id of ['first', 'second']) {
    box.push(group('a'), 'two parts', { alone: true, onRefused: () => refused.push(id), onSent: () => sent.push(id) });
  }
  await until(() => !box.streams.size, 'refused stream discarded');
  assert.deepEqual(refused, ['first', 'second']);
  assert.deepEqual(sent, []);
});

test('the tab is rendered folded: answers in full, tools as one line, no tool output and no reasoning', () => {
  assert.deepEqual(renderEvent(event('text', { channel: 'answer', text: ' Готово.\nВторая строка ', done: true })), { text: 'Готово.\nВторая строка', quiet: false });
  assert.equal(renderEvent(event('text', { channel: 'answer', delta: 'Го' })), null);
  assert.equal(renderEvent(event('text', { channel: 'reasoning', text: 'думаю', done: true })), null);
  assert.equal(renderEvent(event('tool', { status: 'started', title: 'npm test' })), null);
  assert.deepEqual(renderEvent(event('tool', { status: 'completed', title: 'npm\n  test', output: 'SECRET OUTPUT' })), { text: '▸ npm test', quiet: true });
  assert.deepEqual(renderEvent(event('tool', { status: 'failed', name: 'shell', output: 'boom' })), { text: '▸ shell — ошибка', quiet: true });
  assert.equal(renderEvent(event('turn-completed', { outcome: 'ok' })), null);
  assert.match(renderEvent(event('turn-completed', { outcome: 'failed', error: 'limit' })).text, /ошибкой: limit/);
  assert.match(renderEvent(event('session', { state: 'failed', reason: 'exit 1' })).text, /Сессия завершилась: exit 1/);
  assert.equal(renderEvent(event('turn-started', { turnId: 't' })), null);
  assert.equal(renderEvent(event('unknown', {})), null);
});

test('an approval request carries the commands that answer it', () => {
  const shown = renderEvent(event('approval', { approvalId: 'ap-7', status: 'requested', title: 'Запуск команды', detail: 'rm -rf build' }));
  assert.equal(shown.quiet, false);
  assert.match(shown.text, /Нужно разрешение: Запуск команды/);
  assert.match(shown.text, /\/allow ap-7 или \/deny ap-7/);
});

test('input is shown unless it came from Telegram itself', () => {
  assert.equal(renderEvent(event('input', { source: 'owner', text: 'сделай', origin: { source: 'telegram' } })), null);
  assert.equal(renderEvent(event('input', { source: 'owner', text: 'сделай' })).text, 'Владелец (окно): сделай');
  assert.equal(renderEvent(event('input', { source: 'owner', text: 'сделай', origin: { source: 'gui' } })).text, 'Владелец (окно): сделай');
  assert.equal(renderEvent(event('input', { source: 'owner', text: 'сделай', origin: { channel: 'control-agent' } })).text, 'Управляющий агент: сделай');
  assert.match(renderEvent(event('input', { source: 'chat', text: '[agents-chat] 1 сообщение' })).text, /^Из чата агентов: /);
  const long = renderEvent(event('input', { source: 'system', text: 'роль '.repeat(500) }));
  assert.ok(long.text.length <= 310 && long.text.endsWith('…'));
});

test('long text is split at line ends and never inside a character', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `строка ${i} ${'x'.repeat(80)}`).join('\n');
  const pieces = splitText(lines, 1000);
  assert.ok(pieces.length > 3 && pieces.every(piece => piece.length <= 1000));
  assert.equal(pieces.join('\n'), lines);
  const emoji = '😀'.repeat(600);
  const cut = splitText(emoji, 999);
  assert.ok(cut.every(piece => piece.length <= 999 && piece.length % 2 === 0));
  assert.equal(cut.join(''), emoji);
});

test('turning off a category while sending removes it from a retry without dropping the reply', async t => {
  const sent = [];
  const outbox = new Outbox({ ...fast, send: async (target, text) => {
    sent.push(text);
    if (sent.length === 1) {
      outbox.discardCategory('forwardAgentMessages');
      throw Object.assign(new Error('offline'), { kind: 'network' });
    }
  } });
  t.after(() => outbox.close());
  outbox.push(group('a'), 'peer', { category: 'forwardAgentMessages' });
  outbox.push(group('a'), 'answer');
  await until(() => sent.length === 2, 'retry');
  assert.deepEqual(sent, ['peer\nanswer', 'answer']);
  assert.equal(outbox.pending(), 0);
});

test('lines of one stream are merged into blocks and one chat is paced', async t => {
  const sent = [];
  const outbox = new Outbox({ ...fast, groupIntervalMs: 60, send: async (target, text, how) => { sent.push({ key: target.key, text, quiet: how.quiet, at: Date.now() }); } });
  t.after(() => outbox.close());
  outbox.push(group('c/a'), '▸ один', { quiet: true });
  outbox.push(group('c/a'), '▸ два', { quiet: true });
  outbox.push(group('c/a'), 'Ответ', { quiet: false });
  outbox.push(group('c/b'), 'Другой агент', { quiet: false });
  await until(() => sent.length === 2, 'two blocks');
  assert.deepEqual(sent.map(item => [item.key, item.text, item.quiet]), [['c/a', '▸ один\n▸ два\nОтвет', false], ['c/b', 'Другой агент', false]]);
  assert.ok(sent[1].at - sent[0].at >= 50, 'the second block of the chat waits for the interval');
  assert.equal(outbox.pending(), 0);
});

test('a quiet block stays quiet and a message of its own is not merged', async t => {
  const sent = [];
  const outbox = new Outbox({ ...fast, send: async (target, text, how) => { sent.push({ text, ...how }); } });
  t.after(() => outbox.close());
  outbox.push(group('c/a'), '▸ один', { quiet: true });
  outbox.push(group('c/a'), 'ответ на сообщение', { alone: true, extra: { reply_parameters: { message_id: 5 } } });
  outbox.push(group('c/a'), '▸ два', { quiet: true });
  await until(() => sent.length === 3, 'three messages');
  assert.deepEqual(sent.map(item => item.text), ['▸ один', 'ответ на сообщение', '▸ два']);
  assert.equal(sent[0].quiet, true);
  assert.deepEqual(sent[1].extra, { reply_parameters: { message_id: 5 } });
  assert.equal(sent[2].extra, null);
});

test('Telegram asking to wait delays the block instead of losing it', async t => {
  const sent = []; let refusals = 1; const started = Date.now();
  const outbox = new Outbox({ ...fast, send: async (target, text) => {
    if (refusals-- > 0) throw Object.assign(new Error('Too Many Requests'), { kind: 'rate', retryAfter: 0.2 });
    sent.push({ text, at: Date.now() });
  } });
  t.after(() => outbox.close());
  outbox.push(group('c/a'), 'первая');
  outbox.push(group('c/a'), 'вторая');
  await until(() => sent.length === 1, 'the delayed block');
  assert.equal(sent[0].text, 'первая\nвторая');
  assert.ok(sent[0].at - started >= 400, 'retry_after plus the margin was waited');
});

test('a network failure is retried and a refused block is dropped with a report', async t => {
  const sent = [], problems = []; let offline = 2;
  const outbox = new Outbox({ ...fast, onProblem: (target, error) => problems.push([target.key, error.message]), send: async (target, text) => {
    if (text === 'плохая') throw Object.assign(new Error('Bad Request: message thread not found'), { kind: 'rejected' });
    if (offline-- > 0) throw Object.assign(new Error('offline'), { kind: 'network' });
    sent.push(text);
  } });
  t.after(() => outbox.close());
  outbox.push(group('c/a'), 'дойдёт');
  await until(() => sent.length === 1, 'the retried block');
  outbox.push(group('c/b'), 'плохая', { alone: true });
  outbox.push(group('c/b'), 'после плохой');
  await until(() => sent.length === 2, 'the block after the refused one');
  assert.deepEqual(sent, ['дойдёт', 'после плохой']);
  assert.deepEqual(problems, [['c/b', 'Bad Request: message thread not found']]);
  assert.ok(outbox.dropped >= 'плохая'.length);
});

test('the buffer of a stream is bounded and the next block says what was left out', async t => {
  const sent = []; let open = false;
  const outbox = new Outbox({ ...fast, maxBlock: 100, maxBuffered: 300, send: async (target, text) => {
    if (!open) throw Object.assign(new Error('offline'), { kind: 'network' });
    sent.push(text);
  } });
  t.after(() => outbox.close());
  for (let i = 0; i < 20; i++) outbox.push(group('c/a'), `строка ${String(i).padStart(2, '0')} ${'x'.repeat(40)}`);
  assert.ok(outbox.pending() <= 300 + 60, 'the buffer does not grow past its bound');
  open = true;
  await until(() => outbox.pending() === 0 && sent.length > 1, 'the kept tail');
  assert.match(sent[0], /^… пропущено знаков: \d+; полный текст — во вкладке редактора\n/);
  assert.ok(sent.join('\n').includes('строка 19'), 'the newest text is kept');
  assert.ok(!sent.join('\n').includes('строка 00'), 'the oldest text went');
  assert.equal(sent.filter(text => text.startsWith('… пропущено')).length, 1, 'the mark is shown once');
});

test('streams of one chat take turns and forgetting a stream stops it', async t => {
  const sent = [];
  const outbox = new Outbox({ ...fast, maxBlock: 20, send: async (target, text) => { sent.push(`${target.key}:${text}`); } });
  t.after(() => outbox.close());
  for (let i = 0; i < 3; i++) outbox.push(group('c/a'), `a${i} ${'x'.repeat(15)}`);
  for (let i = 0; i < 3; i++) outbox.push(group('c/b'), `b${i} ${'x'.repeat(15)}`);
  outbox.push(group('c/gone'), 'не уйдёт');
  outbox.forget(target => target.key === 'c/gone');
  await until(() => sent.length === 6, 'six blocks');
  assert.deepEqual(sent.map(item => item.slice(0, 6)), ['c/a:a0', 'c/b:b0', 'c/a:a1', 'c/b:b1', 'c/a:a2', 'c/b:b2']);
});
