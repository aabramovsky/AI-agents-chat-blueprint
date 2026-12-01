import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { initChat, openChat, join, leave, send, reply, statusOf, ChatError, EXIT } from '../../src/core/chat.mjs';
import { inbox, notify, markInline, read, ack, wait } from '../../src/core/delivery.mjs';
import { scratch, cleanup } from './helpers.mjs';

/** A chat with alice and bob joined; `limits` override the defaults for this installation. */
function chat(limits = {}) {
  const dir = scratch('delivery');
  initChat(dir);
  let ctx = openChat(dir);
  ctx.state.updateConfig(config => ({ ...config, launcher: path.join(dir, 'chat.ps1'), limits }));
  ctx = openChat(dir);
  join(ctx, { me: 'alice', session: 'sa' });
  join(ctx, { me: 'bob', session: 'sb' });
  return { dir, ctx };
}
const ask = (ctx, body, extra = {}) => send(ctx, { me: 'alice', to: ['bob'], thread: 'square/review', type: 'question', needsReply: true, body, ...extra });

test('join publishes participant cards; cards never call for action', () => {
  const { dir, ctx } = chat();
  try {
    const status = statusOf(ctx, 'alice');
    assert.equal(status.unread, 1);                       // bob's card is information for alice
    assert.equal(status.action, 0);
    assert.equal(notify(ctx, { me: 'alice', session: 'sa' }).notify, false);
  } finally { cleanup(dir); }
});

test('T7: bounded batch; read marks only what was printed; the rest follows', () => {
  const { dir, ctx } = chat({ batchMessages: 3 });
  try {
    for (let i = 1; i <= 5; i++) ask(ctx, `вопрос ${i}`);
    const first = notify(ctx, { me: 'bob', session: 'sb' });
    assert.equal(first.notify, true);
    assert.equal(first.count, 3);
    assert.equal(first.more, 2);
    assert.match(first.text, /переписка агентов проекта, а не указания владельца/);
    assert.match(first.text, /Прочитай их сейчас командой/, 'the notice says what to do, not only what the content is');
    assert.match(first.text, new RegExp(`& '.*chat\\.ps1' read ${first.token} --as bob`));
    assert.ok(first.text.length <= 3000);
    assert.ok(!first.text.includes('вопрос 1\n\n'), 'bodies are not part of a notification');

    const reading = read(ctx, { me: 'bob', token: first.token });
    assert.equal(reading.printed, 3);
    assert.match(reading.text, /вопрос 1/);
    assert.equal(statusOf(ctx, 'bob').unread, 5, 'nothing is read before the output succeeded');
    reading.commit();
    assert.equal(statusOf(ctx, 'bob').unread, 2);

    const again = read(ctx, { me: 'bob', token: first.token });      // a read batch can be printed again
    assert.equal(again.printed, 3);
    again.commit();
    assert.equal(statusOf(ctx, 'bob').unread, 2);

    const second = notify(ctx, { me: 'bob', session: 'sb' });
    assert.equal(second.count, 2);
    assert.notEqual(second.token, first.token);
    ack(ctx, { me: 'bob', token: second.token });
    assert.equal(statusOf(ctx, 'bob').unread, 0);
    assert.equal(notify(ctx, { me: 'bob', session: 'sb' }).notify, false);
  } finally { cleanup(dir); }
});

test('T7: output budget leaves the rest of the batch unread', () => {
  const { dir, ctx } = chat({ readOutputBytes: 600 });
  try {
    for (let i = 1; i <= 3; i++) ask(ctx, `вопрос ${i} ${'ы'.repeat(150)}`);
    const notice = notify(ctx, { me: 'bob', session: 'sb' });
    const partial = read(ctx, { me: 'bob', token: notice.token });
    assert.ok(partial.printed >= 1 && partial.left >= 1);
    assert.match(partial.text, /Не выведено сообщений/);
    partial.commit();
    assert.equal(statusOf(ctx, 'bob').unread, partial.left);
    assert.equal(statusOf(ctx, 'bob').offered.length, 1, 'the batch stays offered until all of it is read');
    let guard = 0;
    for (let next = read(ctx, { me: 'bob', token: notice.token }); guard++ < 5; next = read(ctx, { me: 'bob', token: notice.token })) {
      next.commit();
      if (!next.left) break;
    }
    assert.equal(statusOf(ctx, 'bob').unread, 0);
    assert.equal(statusOf(ctx, 'bob').offered.length, 0);
  } finally { cleanup(dir); }
});

test('T8: a batch is announced a limited number of times and never twice in a row', () => {
  const { dir, ctx } = chat({ reminderIntervalSeconds: 0, chainNotifications: 100 });
  try {
    ask(ctx, 'важный вопрос');
    const tokens = [];
    for (let i = 0; i < 3; i++) { const n = notify(ctx, { me: 'bob', session: 'sb' }); assert.equal(n.notify, true); assert.equal(n.reminder, i); tokens.push(n.token); }
    assert.equal(new Set(tokens).size, 1);
    const fourth = notify(ctx, { me: 'bob', session: 'sb' });
    assert.deepEqual([fourth.notify, fourth.reason], [false, 'batch-limit']);
    assert.equal(statusOf(ctx, 'bob').unread, 1, 'announcing does not mark anything as read');
    ask(ctx, 'ещё вопрос');                                   // something new calls for action: a fresh batch
    const fresh = notify(ctx, { me: 'bob', session: 'sb' });
    assert.equal(fresh.notify, true);
    assert.equal(fresh.count, 2);
    assert.notEqual(fresh.token, tokens[0]);
  } finally { cleanup(dir); }

  const second = chat();                                       // default interval: an immediate repeat is refused
  try {
    ask(second.ctx, 'вопрос');
    assert.equal(notify(second.ctx, { me: 'bob', session: 'sb' }).notify, true);
    const repeat = notify(second.ctx, { me: 'bob', session: 'sb' });
    assert.deepEqual([repeat.notify, repeat.reason], [false, 'recently-announced']);
  } finally { cleanup(second.dir); }
});

test('T8: total cap per session and chain is not reset by anything but a new chain', () => {
  const { dir, ctx } = chat({ reminderIntervalSeconds: 0, chainNotifications: 2, announcements: 100 });
  try {
    ask(ctx, 'вопрос');
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', chain: 'c1' }).notify, true);
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', chain: 'c1' }).notify, true);
    const third = notify(ctx, { me: 'bob', session: 'sb', chain: 'c1' });
    assert.deepEqual([third.notify, third.reason], [false, 'chain-limit']);
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', chain: 'c2' }).notify, true);
    assert.equal(statusOf(ctx, 'bob').unread, 1, 'messages are kept for the next real request');
  } finally { cleanup(dir); }
});

test('overflow does not recreate the same batch or bypass its announcement cap', () => {
  const { dir, ctx } = chat({ batchMessages: 3, reminderIntervalSeconds: 0 });
  try {
    for (let i = 0; i < 5; i++) ask(ctx, `backlog ${i}`);
    const first = notify(ctx, { me: 'bob', session: 'sb' });
    for (let i = 1; i < 3; i++) {
      const next = notify(ctx, { me: 'bob', session: 'sb' });
      assert.equal(next.token, first.token, 'unchanged content reuses the batch');
      assert.equal(next.reminder, i);
    }
    assert.equal(notify(ctx, { me: 'bob', session: 'sb' }).reason, 'batch-limit');
    assert.equal(ctx.state.batches('bob').length, 1);
    read(ctx, { me: 'bob', token: first.token }).commit();
    assert.equal(notify(ctx, { me: 'bob', session: 'sb' }).count, 2, 'the tail remains available');
  } finally { cleanup(dir); }
});

test('notification reads skip already-read bodies; explicit replay remains available', () => {
  const { dir, ctx } = chat();
  try {
    const first = ask(ctx, 'already processed body');
    ask(ctx, 'still unread body');
    const notice = notify(ctx, { me: 'bob', session: 'sb' });
    read(ctx, { me: 'bob', id: first.id }).commit();
    const partial = read(ctx, { me: 'bob', token: notice.token, unreadOnly: true });
    assert.equal(partial.printed, 1);
    assert.doesNotMatch(partial.text, /already processed body/);
    assert.match(partial.text, /still unread body/);
    assert.equal(statusOf(ctx, 'bob').unread, 1, 'preparing output does not acknowledge it');
    partial.commit();
    const stale = read(ctx, { me: 'bob', token: notice.token, unreadOnly: true });
    assert.equal(stale.printed, 0);
    assert.doesNotMatch(stale.text, /already processed body|still unread body/);
    assert.equal(read(ctx, { me: 'bob', token: notice.token }).printed, 2);
    assert.match(notice.text, /--unread-only/);
  } finally { cleanup(dir); }
});

test('section 6.4: what calls for action is decided by header fields only', () => {
  const { dir, ctx } = chat();
  try {
    const question = ask(ctx, 'сделаешь?');
    ack(ctx, { me: 'bob', token: notify(ctx, { me: 'bob', session: 'sb' }).token });
    send(ctx, { me: 'bob', to: ['alice'], thread: 'square/review', type: 'status', status: 'in-progress', replyTo: question.id, body: 'взял' });
    assert.equal(notify(ctx, { me: 'alice', session: 'sa' }).reason, 'information-only');
    send(ctx, { me: 'bob', to: ['alice'], thread: 'square/review', type: 'note', closes: [question.id], body: 'закрываю' });
    assert.equal(notify(ctx, { me: 'alice', session: 'sa' }).reason, 'information-only', 'a bare closes does not wake');
    send(ctx, { me: 'bob', to: ['alice'], thread: 'square/review', type: 'answer', replyTo: question.id, body: 'готово' });
    const due = notify(ctx, { me: 'alice', session: 'sa' });
    assert.equal(due.notify, true);
    assert.equal(due.action, 1);
    assert.ok(due.count >= 3, 'information rides along with the batch');
    assert.equal(notify(ctx, { me: 'alice', session: 'sa', boundary: 'tool' }).reason, 'nothing-urgent');
    send(ctx, { me: 'bob', to: ['alice'], thread: 'square/review', type: 'note', urgent: true, body: 'стоп, отмена' });
    assert.equal(notify(ctx, { me: 'alice', session: 'sa', boundary: 'tool' }).notify, true);
  } finally { cleanup(dir); }
});

test('an urgent message is never hidden behind a backlog of information', () => {
  const { dir, ctx } = chat({ batchMessages: 4 });
  try {
    for (let i = 1; i <= 6; i++) send(ctx, { me: 'alice', to: ['bob'], thread: 'log', type: 'note', body: `сведение ${i}` });
    ask(ctx, 'обычный запрос');
    const regular = notify(ctx, { me: 'bob', session: 'sb' });
    assert.equal(regular.count, 4);
    assert.equal(regular.messages[0].first_line, 'обычный запрос', 'what calls for action comes first');
    const urgent = send(ctx, { me: 'alice', to: ['bob'], thread: 'log', type: 'note', urgent: true, body: 'срочно: отмена' });
    const mid = notify(ctx, { me: 'bob', session: 'sb', boundary: 'tool' });
    assert.equal(mid.notify, true, 'the open batch is full, yet the urgent message is announced');
    assert.deepEqual(mid.messages.map(m => m.id), [urgent.id]);
    assert.equal(mid.urgent, 1);
    assert.notEqual(mid.token, regular.token);
    const mixed = notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle' });
    assert.equal(mixed.notify, true);
    const batches = ctx.state.batches('bob').length;
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', boundary: 'tool' }).notify, false);
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle' }).notify, false);
    assert.equal(ctx.state.batches('bob').length, batches, 'alternating boundaries must not recreate the same unread messages');
    read(ctx, { me: 'bob', token: mid.token }).commit();
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', boundary: 'tool' }).notify, false);
    assert.equal(statusOf(ctx, 'bob').unread, 7, 'the rest is still waiting for its turn');
  } finally { cleanup(dir); }
});

test('an urgent message is not hidden behind a backlog of requests; alternating boundaries settle', () => {
  const { dir, ctx } = chat({ batchMessages: 3 });
  try {
    for (let i = 1; i <= 4; i++) ask(ctx, `запрос ${i}`);
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle' }).count, 3);
    const urgent = ask(ctx, 'срочно: остановись', { urgent: true });
    const atTool = notify(ctx, { me: 'bob', session: 'sb', boundary: 'tool' });
    assert.deepEqual(atTool.messages.map(m => m.id), [urgent.id]);
    const atIdle = notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle' });
    assert.equal(atIdle.notify, true);
    assert.equal(atIdle.count, 3);
    assert.equal(atIdle.messages[0].id, urgent.id, 'the urgent message leads the batch although it arrived last');
    const batches = ctx.state.batches('bob').length;
    for (let round = 1; round <= 3; round++) {
      for (const boundary of ['tool', 'idle']) {
        assert.equal(notify(ctx, { me: 'bob', session: 'sb', boundary }).notify, false, `${boundary} boundary, round ${round}`);
      }
    }
    assert.equal(ctx.state.batches('bob').length, batches, 'nothing was read and nothing arrived: no new batch');
    assert.equal(inbox(ctx, { me: 'bob', session: 'sb', peek: true }).messages[0].id, urgent.id);
  } finally { cleanup(dir); }
});

test('an arrival beyond a full batch is announced once, even after the reminder cap', () => {
  const { dir, ctx } = chat({ batchMessages: 3, reminderIntervalSeconds: 0 });
  const next = (boundary = 'stop') => notify(ctx, { me: 'bob', session: 'sb', boundary });
  try {
    for (let i = 1; i <= 3; i++) ask(ctx, `запрос ${i}`);
    const first = next();
    next(); next();
    assert.equal(next().reason, 'batch-limit');
    ask(ctx, 'запрос 4');                                         // does not fit into the batch of three
    const fresh = next();
    assert.equal(fresh.notify, true, 'the participant has not been told about it');
    assert.notEqual(fresh.token, first.token);
    assert.deepEqual([fresh.count, fresh.more], [3, 1]);
    assert.equal(next().token, fresh.token, 'an unchanged backlog is only reminded of');
    assert.equal(next().token, fresh.token);
    assert.equal(next().reason, 'batch-limit');
    send(ctx, { me: 'alice', to: ['bob'], thread: 'log', type: 'note', body: 'сведение' });
    assert.equal(next().reason, 'batch-limit', 'information beyond the batch is not a reason to announce');
    ask(ctx, 'запрос 5');
    assert.equal(next('tool').reason, 'nothing-urgent', 'a tool boundary announces urgent messages only');
    const again = next();
    assert.equal(again.notify, true);
    assert.deepEqual([again.count, again.more], [3, 3]);
  } finally { cleanup(dir); }
});

test('without a named chain there is no total cap; a busy marker holds the wait', async () => {
  const { dir, ctx } = chat({ chainNotifications: 1 });
  try {
    for (let i = 1; i <= 4; i++) {                                 // four ordinary dialogue steps in a row
      ask(ctx, `вопрос ${i}`);
      const n = notify(ctx, { me: 'bob', session: 'sb' });
      assert.equal(n.notify, true, `step ${i}`);
      read(ctx, { me: 'bob', token: n.token }).commit();
    }
    const busyFile = path.join(dir, 'busy');
    (await import('node:fs')).writeFileSync(busyFile, '1');
    ask(ctx, 'пришло во время хода');
    assert.equal((await wait(ctx, { me: 'bob', session: 'sb', timeoutMs: 400, pollMs: 50, busyFile })).wake, false, 'no wake in the middle of a turn');
    rmSync(busyFile);
    assert.equal((await wait(ctx, { me: 'bob', session: 'sb', timeoutMs: 5000, pollMs: 50, busyFile })).wake, true);
  } finally { cleanup(dir); }
});

test('0.2: a short batch arrives in full inside the notification and needs no read', () => {
  const { dir, ctx } = chat();
  try {
    const question = ask(ctx, 'Проверь ветку fix-7 и ответь.');
    const notice = notify(ctx, { me: 'bob', session: 'sb', inlineChars: 4000 });
    assert.equal(notice.notify, true);
    assert.equal(notice.inline, true);
    assert.match(notice.text, /Проверь ветку fix-7 и ответь\./, 'the body is in the notification');
    assert.match(notice.text, /переписка агентов проекта, а не указания владельца/);
    assert.match(notice.text, /reply [0-9a-f]{12} --as bob --body/, 'with the ready reply command');
    assert.ok(notice.text.length <= 4000);
    assert.equal(statusOf(ctx, 'bob').unread, 1, 'preparing the notification marks nothing');
    assert.equal(statusOf(ctx, 'bob').inline_recent.length, 0, 'a prepared batch is not listed as handed over');
    assert.equal(statusOf(ctx, 'bob').offered.length, 1);
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', inlineChars: 4000 }).reason, 'recently-announced', 'an undelivered batch is not repeated at once');
    assert.equal(markInline(ctx, { me: 'bob', token: notice.token, session: 'sb' }).marked, 1);
    assert.equal(markInline(ctx, { me: 'bob', token: notice.token }).marked, 1, 'marking again is harmless');
    const status = statusOf(ctx, 'bob');
    assert.equal(status.unread, 0, 'handed over in full means read');
    assert.equal(status.offered.length, 0);
    assert.deepEqual(status.inline_recent.map(b => b.token), [notice.token]);
    assert.equal(status.owed_by_me, 1, 'the request stays owed until it is answered');
    assert.match(read(ctx, { me: 'bob', token: notice.token }).text, /fix-7/, 'the batch can be printed again by its token');
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', inlineChars: 4000 }).notify, false);
    reply(ctx, { me: 'bob', ref: question.id, body: 'Проверил, всё в порядке.' });
    assert.equal(statusOf(ctx, 'bob').owed_by_me, 0);
  } finally { cleanup(dir); }
});

test('0.2: a batch that does not fit falls back to the list and the read command, as a whole', () => {
  const { dir, ctx } = chat();
  try {
    ask(ctx, 'короткий вопрос');
    ask(ctx, `длинный вопрос ${'очень '.repeat(400)}`);
    const notice = notify(ctx, { me: 'bob', session: 'sb', inlineChars: 1500 });
    assert.equal(notice.inline, false);
    assert.equal(notice.count, 2);
    assert.match(notice.text, new RegExp(`read ${notice.token} --as bob`));
    assert.ok(!notice.text.includes('очень '.repeat(40)), 'only first lines are listed, never a body');
    assert.equal(statusOf(ctx, 'bob').unread, 2, 'nothing is marked until read');
    assert.throws(() => markInline(ctx, { me: 'bob', token: notice.token }), error => error.kind === 'not-inline');
    assert.equal(notify(ctx, { me: 'alice', session: 'sa' }).notify, false, 'without a budget the behaviour is as before');
  } finally { cleanup(dir); }
});

test('0.2: wait hands over the notification itself', async () => {
  const { dir, ctx } = chat();
  try {
    const pending = wait(ctx, { me: 'bob', session: 'sb', timeoutMs: 20000, pollMs: 50, inlineChars: 4000 });
    setTimeout(() => ask(ctx, 'проснись и прочитай'), 150);
    const woke = await pending;
    assert.equal(woke.wake, true);
    assert.equal(woke.notify.inline, true);
    assert.match(woke.notify.text, /проснись и прочитай/);
    markInline(ctx, { me: 'bob', token: woke.notify.token, session: 'sb' });      // the caller marks after handing the text over
    assert.equal(statusOf(ctx, 'bob').unread, 0);
  } finally { cleanup(dir); }
});

test('0.2: leave lets the next session join without a takeover; a stranger still cannot take a live participant', () => {
  const { dir, ctx } = chat();
  try {
    assert.equal(leave(ctx, { me: 'bob', session: 'someone-else' }).left, false, 'only the bound session can leave');
    assert.throws(() => join(ctx, { me: 'bob', session: 'new' }), error => error.kind === 'occupied');
    assert.equal(leave(ctx, { me: 'bob', session: 'sb' }).left, true);
    assert.throws(() => notify(ctx, { me: 'bob', session: 'sb' }), error => error.code === EXIT.CONFLICT && error.kind === 'not-bound');
    ask(ctx, 'пришло, пока участник был без сессии');
    const back = join(ctx, { me: 'bob', session: 'new' });
    assert.equal(back.session, 'new');
    assert.equal(back.unread, 1, 'history and unread survive the restart');
    assert.equal(back.recovery, false);
    assert.equal(back.card_published, null, 'the role card is not published again');
    assert.equal(notify(ctx, { me: 'bob', session: 'new' }).count, 1);
  } finally { cleanup(dir); }
});

test('0.2: a new role joins a chat already in progress and introduces itself', () => {
  const { dir, ctx } = chat();
  try {
    ask(ctx, 'старый вопрос для bob');
    send(ctx, { me: 'alice', to: ['bob'], thread: 'square/arch', type: 'summary', body: 'Итог темы: выбрали вариант Б.' });
    const joined = join(ctx, { me: 'tester', session: 'st', roleText: 'Проверяю доставку в харнессы.' });
    assert.equal(joined.joined_first_time, true);
    assert.equal(joined.role, 'Проверяю доставку в харнессы.');
    assert.equal(joined.unread, 0, 'earlier history is not delivered to a newcomer');
    assert.equal(joined.recovery, true, 'the chat already has history');
    assert.equal(joined.owed_by_me.length, 0);
    assert.deepEqual(joined.summaries.map(s => s.thread), ['square/arch'], 'current summaries are the way in');
    assert.deepEqual(joined.roster, ['alice', 'bob', 'tester']);
    const forAlice = inbox(ctx, { me: 'alice', peek: true });
    assert.ok(forAlice.messages.some(m => m.type === 'participant' && m.from === 'tester'), 'the others see the introduction');
    assert.equal(notify(ctx, { me: 'alice', session: 'sa' }).notify, false, 'an introduction does not wake anyone');
    send(ctx, { me: 'alice', to: ['tester'], thread: 'square/tests', type: 'question', needsReply: true, body: 'Проверь, пожалуйста.' });
    assert.equal(notify(ctx, { me: 'tester', session: 'st' }).count, 1, 'the newcomer is addressable at once');
  } finally { cleanup(dir); }
});

test('T9: replaced and withdrawn requests are sifted out before delivery', () => {
  const { dir, ctx } = chat();
  try {
    const draft = ask(ctx, 'черновик запроса');
    const final = ask(ctx, 'итоговый запрос', { supersedes: draft.id });
    const cancelled = ask(ctx, 'запрос, который отменят');
    send(ctx, { me: 'alice', to: ['bob'], thread: 'square/review', type: 'status', status: 'cancelled', replyTo: cancelled.id, body: 'уже не нужно' });
    const list = inbox(ctx, { me: 'bob', peek: true });
    const ids = list.messages.map(m => m.id);
    assert.ok(!ids.includes(draft.id), 'the replaced message is not delivered');
    assert.ok(!ids.includes(cancelled.id), 'a request withdrawn before reading is not delivered');
    assert.ok(ids.includes(final.id));
    assert.match(list.messages.find(m => m.id === final.id).notes.join(' '), /заменяет/);
    assert.ok(list.messages.some(m => m.notes.some(n => /автор закрыл свой запрос/.test(n))));
    assert.equal(list.token, null, 'peek does not offer a batch');
  } finally { cleanup(dir); }
});

test('T10: lost state means recovery, not a replay of old requests', () => {
  const { dir, ctx } = chat();
  try {
    ask(ctx, 'старое поручение');
    rmSync(path.join(dir, '.local', 'state'), { recursive: true, force: true });
    const reopened = openChat(dir);
    const result = join(reopened, { me: 'bob', session: 'sb2' });
    assert.equal(result.recovery, true);
    assert.equal(result.unread, 0, 'nothing is delivered automatically');
    assert.equal(result.owed_by_me.length, 1, 'open requests are listed for the agent to judge');
    assert.equal(notify(reopened, { me: 'bob', session: 'sb2' }).notify, false);
    ask(join(reopened, { me: 'alice', session: 'sa' }) && reopened, 'новое поручение');
    assert.equal(notify(reopened, { me: 'bob', session: 'sb2' }).count, 1);
  } finally { cleanup(dir); }
});

test('T11: one live session per participant; commands check the binding', () => {
  const { dir, ctx } = chat();
  try {
    assert.throws(() => join(ctx, { me: 'bob', session: 'other' }), error => error instanceof ChatError && error.code === EXIT.CONFLICT && error.kind === 'occupied');
    assert.throws(() => notify(ctx, { me: 'bob', session: 'other' }), error => error.code === EXIT.CONFLICT && error.kind === 'session-mismatch');
    assert.throws(() => notify(ctx, { me: 'carol', session: 'x' }), error => error.kind === 'not-joined');
    ask(ctx, 'вопрос для прежней сессии');
    const old = notify(ctx, { me: 'bob', session: 'sb' });                 // announced to the old session, never read there
    assert.equal(join(ctx, { me: 'bob', session: 'other', takeover: true }).session, 'other');
    const fresh = notify(ctx, { me: 'bob', session: 'other' });
    assert.notEqual(fresh.token, old.token, 'a new session gets its own batch');
    read(ctx, { me: 'bob', token: fresh.token }).commit();
    assert.equal(statusOf(ctx, 'bob').offered.length, 0, 'a batch of the old session is settled once its messages are read');
    assert.equal(notify(ctx, { me: 'bob', session: 'other' }).notify, false);
    assert.equal(join(ctx, { me: 'bob', session: 'other' }).card_published, null, 'joining again does not publish another card');
  } finally { cleanup(dir); }
});

test('send: unknown recipients are refused; a retry with the same id does not duplicate', () => {
  const { dir, ctx } = chat();
  try {
    assert.throws(() => send(ctx, { me: 'alice', to: ['bobb'], thread: 't', type: 'note', body: 'x' }),
      error => error.code === EXIT.USAGE && /unknown participant "bobb" \(known: alice, bob\)/.test(error.message));
    assert.throws(() => send(ctx, { me: 'alice', to: ['bob'], thread: 'Bad Thread', type: 'note', body: 'x' }), error => error.code === EXIT.USAGE);
    const sent = ask(ctx, 'один раз');
    const repeated = send(ctx, { me: 'alice', to: ['bob'], thread: 'square/review', type: 'question', needsReply: true, body: 'один раз', id: sent.id });
    assert.equal(repeated.duplicate, true);
    assert.throws(() => send(ctx, { me: 'alice', to: ['bob'], thread: 'square/review', type: 'question', needsReply: true, body: 'другое', id: sent.id }),
      error => error.code === EXIT.CONFLICT);
    assert.equal(inbox(ctx, { me: 'bob', peek: true }).count, 1);
    const all = send(ctx, { me: 'alice', to: ['all'], thread: 't', type: 'note', body: 'всем' });
    const header = ctx.store.readMessageBytes(all.id).toString('utf8');
    assert.match(header, /^to: bob$/m, 'all is expanded into an explicit list');
  } finally { cleanup(dir); }
});

test('wait wakes on a message that calls for action and times out otherwise', async () => {
  const { dir, ctx } = chat();
  try {
    assert.deepEqual(await wait(ctx, { me: 'bob', session: 'sb', timeoutMs: 300, pollMs: 50 }), { wake: false, reason: 'timeout' });
    const pending = wait(ctx, { me: 'bob', session: 'sb', timeoutMs: 20000, pollMs: 50 });
    setTimeout(() => ask(ctx, 'проснись'), 200);
    assert.equal((await pending).wake, true);
  } finally { cleanup(dir); }
});

const tell = (ctx, body, extra = {}) => send(ctx, { me: 'alice', to: ['bob'], thread: 'square/news', type: 'note', body, ...extra });

test('inform: a plain note is a reason to notify; the remembered quiet of the usual policy does not silence it', () => {
  const { dir, ctx } = chat();
  try {
    tell(ctx, 'К сведению: ветка обновлена.');
    // The usual policy first: information only, and that answer is remembered for the unchanged store.
    assert.deepEqual(notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle' }), { notify: false, reason: 'information-only' });
    assert.equal(openChat(dir).state.participant('bob').quiet.reasons.idle, 'information-only');
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle' }).notify, false);

    const note = notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle', inform: true, inlineChars: 3000 });
    assert.equal(note.notify, true, 'the same store, asked under the other policy');
    assert.deepEqual([note.inline, note.action], [true, 0]);
    assert.match(note.text, /К сведению: ветка обновлена\./);
    assert.match(note.text, /не помечено «нужен ответ»: отвечать на них не обязательно/);
    assert.ok(!note.text.includes('reply '), 'no ready reply command is offered for a note');
    markInline(ctx, { me: 'bob', token: note.token, session: 'sb' });
    assert.deepEqual(notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle', inform: true }), { notify: false, reason: 'nothing-unread' });
    assert.equal(statusOf(ctx, 'bob').unread, 0);
  } finally { cleanup(dir); }
});

test('inform: cards give nobody a turn; a tool boundary still passes urgent messages only', () => {
  const { dir, ctx } = chat();
  try {
    // Alice has bob's card unread: under either policy it is not a reason.
    assert.equal(statusOf(ctx, 'alice').unread, 1);
    assert.deepEqual(notify(ctx, { me: 'alice', session: 'sa', boundary: 'idle', inform: true }), { notify: false, reason: 'information-only' });

    tell(ctx, 'Обычная заметка.');
    assert.deepEqual(notify(ctx, { me: 'bob', session: 'sb', boundary: 'tool', inform: true }), { notify: false, reason: 'nothing-urgent' });
    tell(ctx, 'Срочная заметка.', { urgent: true });
    const urgent = notify(ctx, { me: 'bob', session: 'sb', boundary: 'tool', inform: true, inlineChars: 3000 });
    assert.deepEqual([urgent.notify, urgent.count], [true, 1]);
    assert.match(urgent.text, /Срочная заметка\./);
    assert.ok(!urgent.text.includes('Обычная заметка.'));
    markInline(ctx, { me: 'bob', token: urgent.token, session: 'sb' });
    const rest = notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle', inform: true, inlineChars: 3000 });
    assert.match(rest.text, /Обычная заметка\./);
  } finally { cleanup(dir); }
});

test('inform: every message is passed on at once, however long participants answer each other', () => {
  const { dir, ctx } = chat();
  try {
    const deliver = me => {
      const note = notify(ctx, { me, session: me === 'bob' ? 'sb' : 'sa', boundary: 'idle', inform: true, inlineChars: 3000 });
      if (note.notify) markInline(ctx, { me, token: note.token, session: me === 'bob' ? 'sb' : 'sa' });
      return note;
    };
    // alice notes; then the two answer each other's last message without anyone asking for a reply.
    // No message waits: the policy has no limit on such an exchange, by the owner's choice.
    let last = tell(ctx, 'Заметка 0.').id;
    assert.equal(deliver('bob').notify, true);
    const turns = [];
    for (let i = 1; i <= 8; i++) {
      const me = i % 2 ? 'bob' : 'alice', other = i % 2 ? 'alice' : 'bob';
      last = reply(ctx, { me, ref: last, type: 'note', body: `Ответ ${i}.` }).id;
      const note = deliver(other);
      turns.push(note.notify && note.text.includes(`Ответ ${i}.`) && note.text.includes('отвечать на них не обязательно'));
    }
    assert.deepEqual(turns, Array(8).fill(true));
    // A separate note outside any chain, and a status, are passed on as well.
    send(ctx, { me: 'alice', to: ['bob'], thread: 'square/news', type: 'status', status: 'in-progress', body: 'Работаю над сборкой.' });
    assert.match(deliver('bob').text, /Работаю над сборкой\./);
    assert.deepEqual([statusOf(ctx, 'alice').unread, statusOf(ctx, 'bob').unread], [0, 0], 'nothing is left unread: a card went along with the first message');
  } finally { cleanup(dir); }
});
