#!/usr/bin/env node
// agents-chat command line (specification, section 10).
// Exit codes: 0 success, 1 usage or validation, 3 nothing to do, 4 conflict, 5 transport unavailable, 10 internal.
// Exit code 2 is never used: harness hooks read it as a request to continue the turn.
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { conversationFiles } from '../core/conversation-files.mjs';
import { fileURLToPath } from 'node:url';
import { openChat, initChat, join, leave, send, reply, retryOutgoing, statusOf, who, snapshot, ChatError, EXIT } from '../core/chat.mjs';
import { inbox, notify, markInline, read, ack, wait } from '../core/delivery.mjs';
import { owedBy, owedTo, threadMessages, currentSummaries } from '../core/views.mjs';
import { wireId } from '../core/identity.mjs';
import { resolveRef, parseId, attachmentDir, RefError } from '../core/ids.mjs';
import { parseMessage } from '../core/format.mjs';
import { Store, StoreError } from '../core/store.mjs';
import { StateError } from '../core/state.mjs';
import { git, gitVersion, gitIsSupported, GitError } from '../core/git.mjs';
import { createTransport, syncOnce } from '../transport/api.mjs';
import { fetchRemoteHead } from '../transport/git.mjs';

delete process.env.ACHAT_TASK_CHANNEL;

export const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const FLAGS = new Set(['json', 'needs-reply', 'urgent', 'takeover', 'peek', 'mine', 'summary', 'watch', 'retry', 'no-sync', 'help', 'version', 'unread-only', 'inform']);
const MULTI = new Set(['to', 'closes', 'attach']);
// How many arguments without a name a command takes. Anything beyond that is an error, never ignored:
// a recipient list split by the shell used to lose every recipient but the first without a word.
const POSITIONAL = { reply: 1, read: 1, ack: 1, show: 1, thread: 1, export: 1 };

function parseArgs(argv) {
  const options = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { options._.push(arg); continue; }
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
    if (key.startsWith('task') && (!['task','task-stage','task-from'].includes(key) || Object.hasOwn(options, key)))
      throw new ChatError('invalid or repeated task option');
    if (FLAGS.has(key)) { options[key] = true; continue; }
    const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (value === undefined) throw new ChatError(`option --${key} needs a value`, EXIT.USAGE, 'usage');
    if (MULTI.has(key)) (options[key] ??= []).push(value); else options[key] = value;
    // PowerShell passes `--to a,b` as two arguments, `a` and `b`: every value up to the next option is a recipient.
    if (key === 'to' && eq < 0) while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) options.to.push(argv[++i]);
  }
  return options;
}

function checkPositional(name, options) {
  const extra = options._.slice(POSITIONAL[name] ?? 0);
  if (!extra.length) return;
  throw new ChatError(`unexpected argument${extra.length > 1 ? 's' : ''} for ${name}: ${extra.join(' ')}. Nothing was done. `
    + "A value with a comma or a space must be one argument: quote it, as in --to 'id1,id2' or --body \"text\".", EXIT.USAGE, 'usage');
}

function chatRoot(options) {
  const root = options.chat ?? process.env.ACHAT_HOME ?? (existsSync(path.join(process.cwd(), 'store.git')) ? process.cwd() : null);
  if (!root) throw new ChatError('chat location is unknown: pass --chat <path> or set ACHAT_HOME', EXIT.USAGE, 'no-chat');
  return path.resolve(root);
}

const seconds = (value, name) => {
  if (value === undefined) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new ChatError(`--${name} must be a number of seconds`, EXIT.USAGE, 'usage');
  return n * 1000;
};

const chars = value => {
  if (value === undefined) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new ChatError('--inline-chars must be a non-negative whole number', EXIT.USAGE, 'usage');
  return n;
};

function ageText(secondsAgo) {
  if (secondsAgo < 90) return `${secondsAgo} с`;
  if (secondsAgo < 5400) return `${Math.round(secondsAgo / 60)} мин`;
  if (secondsAgo < 172800) return `${Math.round(secondsAgo / 3600)} ч`;
  return `${Math.round(secondsAgo / 86400)} дн`;
}
const line = m => `${parseId(m.id)?.hex ?? m.id}  ${m.from} · ${m.thread} · ${m.type}${m.needs_reply ? ' · нужен ответ' : ''}${m.urgent ? ' · срочно' : ''}\n   ${m.first_line}`;

function resolveInStore(ctx, ref) {
  const snap = snapshot(ctx,{refs:[ref]});
  try { return { id: resolveRef(ref, snap.messages.map(m => m.id)), snap }; } catch (error) {
    if (error instanceof RefError) throw new ChatError(`${error.message}${error.candidates.length ? `: ${error.candidates.join(', ')}` : ''}`, EXIT.USAGE, error.kind);
    throw error;
  }
}

async function runSync(ctx) {
  const transport = createTransport(ctx);
  return syncOnce(ctx, transport);
}

const commands = {
  async init(options) {
    const root = chatRoot(options);
    const remote = options.remote ?? null;
    let adoptRemote = null;
    const files = conversationFiles(root);
    if (remote && !files.isolated && !Store.exists(files.gitDir)) {
      // Decide before creating anything: an existing remote chat is adopted, an empty remote gets a new chat.
      const probeDir = path.join(files.localDir, 'probe.git');
      mkdirSync(probeDir, { recursive: true });
      git(null, ['init', '-q', '--bare', probeDir]);
      let probe;
      try { probe = fetchRemoteHead(new Store(probeDir), remote); } finally { rmSync(probeDir, { recursive: true, force: true }); }
      if (!probe.reachable) throw new ChatError(`remote is unreachable, cannot tell whether it already holds a chat: ${probe.error}`, EXIT.TRANSPORT, 'offline');
      if (probe.head) adoptRemote = store => { const fetched = fetchRemoteHead(store, remote); return fetched.head; };
    }
    let result;
    try { result = initChat(root, { chatId: options['chat-id'], remote, adoptRemote }); } catch (error) {
      if (error instanceof StoreError && error.kind === 'not-a-chat') throw new ChatError(error.message, EXIT.CONFLICT, 'not-a-chat');
      throw error;
    }
    if (remote && !result.created && !result.config.transport) {
      result.state.updateConfig(config => ({ ...config, transport: { name: 'git', remote } }));
    }
    const ctx = openChat(root);
    let sync = null;
    if (ctx.config.transport && !options['no-sync']) sync = await runSync(ctx);
    return { data: { chat: root, created: result.created, adopted: Boolean(result.adopted), chat_id: ctx.store.chatInfo()?.chat_id ?? null,
      transport: ctx.config.transport?.name ?? null, sync },
      text: `${result.created ? (result.adopted ? 'Чат подключён к существующему remote' : 'Чат создан') : 'Чат уже существует'}: ${root}`
        + `${sync && sync.state !== 'ok' ? `\nСинхронизация: ${sync.state}${sync.detail ? ` — ${sync.detail}` : ''}` : ''}` };
  },

  async join(options) {
    const ctx = openChat(chatRoot(options));
    const result = join(ctx, { me: options.as, session: options.session ?? 'manual', harness: options.harness ?? null,
      roleFile: options['role-file'] ?? null, roleText: options.role ?? null, name: options.name ?? null, takeover: Boolean(options.takeover) });
    const lines = [`[agents-chat] ${result.participant} подключён (сессия ${result.session}). Участники: ${result.roster.join(', ')}.`];
    if (result.role) lines.push('', '## Роль', result.role);
    if (result.rules) lines.push('', '## Правила чата', result.rules);
    lines.push('', `Непрочитанных: ${result.unread}, из них требуют действия: ${result.action}.`);
    if (result.recovery) lines.push('', 'ВОССТАНОВЛЕНИЕ: локального состояния не было, а в чате есть история. Ничего не доставлено автоматически.',
      'Ниже запросы без твоего ответа. Сверь каждый, прежде чем выполнять: часть могла быть уже выполнена или устарела.');
    if (result.owed_by_me.length) { lines.push('', '## Ждут твоего ответа'); for (const m of result.owed_by_me) lines.push(`${line(m)}   (${ageText(m.age_seconds)} назад)`); }
    if (result.owed_to_me.length) { lines.push('', '## Ты ждёшь ответа'); for (const m of result.owed_to_me) lines.push(`${line(m)}   (не ответили: ${m.waiting_for.join(', ')})`); }
    if (result.summaries.length) { lines.push('', '## Сводки активных тем'); for (const s of result.summaries) lines.push(`${s.thread}: ${s.first_line}  (${parseId(s.id)?.hex ?? s.id})`); }
    return { data: result, text: lines.join('\n') };
  },

  async send(options) {
    const ctx = openChat(chatRoot(options));
    if (options.retry) {
      const results = retryOutgoing(ctx);
      const sync = ctx.config.transport && !options['no-sync'] && results.length ? await runSync(ctx) : null;
      return { data: { retried: results, sync }, text: results.length ? results.map(r => `${r.cleanupPending ? 'Очистка отложена. ' : ''}опубликовано: ${r.id}`).join('\n') : 'Неопубликованных черновиков нет.',
        code: results.length ? EXIT.OK : EXIT.NOTHING };
    }
    let body = options.body ?? null;
    if (options['body-file']) body = readFileSync(options['body-file'], 'utf8');
    else if (body === null && !process.stdin.isTTY) body = readFileSync(0, 'utf8');
    const result = send(ctx, { task: options.task, taskFrom: options['task-from'], taskStage: options['task-stage'], me: options.as, session: options.session ?? null, to: options.to ?? [], thread: options.thread, type: options.type,
      needsReply: Boolean(options['needs-reply']), urgent: Boolean(options.urgent), status: options.status ?? null,
      replyTo: options['reply-to'] ?? null, closes: options.closes ?? [], supersedes: options.supersedes ?? null,
      participant: options.participant ?? null, slug: options.slug ?? null, attach: options.attach ?? [], id: options.id ?? null, body: body ?? '' });
    let sync = 'none';
    if (ctx.config.transport) {
      if (options['no-sync']) sync = 'pending';
      else { const s = await runSync(ctx); sync = s.state === 'ok' ? 'ok' : s.state; }
    }
    return { data: { id: result.id, commit: result.commit, duplicate: result.duplicate, sync, cleanupPending: result.cleanupPending, taskSkipped: result.taskSkipped },
      text: `${result.taskSkipped ? 'Метка задачи не поместилась. ' : ''}${result.cleanupPending ? 'Очистка отложена. ' : ''}${result.duplicate ? 'уже было опубликовано' : 'опубликовано'}: ${result.id}${sync !== 'none' && sync !== 'ok' ? `\nсинхронизация: ${sync} (сообщение сохранено локально и уйдёт при следующей синхронизации)` : ''}` };
  },

  async reply(options) {
    const ctx = openChat(chatRoot(options));
    if (!options._[0]) throw new ChatError('reply needs the id of the message you are answering', EXIT.USAGE, 'usage');
    let body = options.body ?? null;
    if (options['body-file']) body = readFileSync(options['body-file'], 'utf8');
    else if (body === null && !process.stdin.isTTY) body = readFileSync(0, 'utf8');
    const result = reply(ctx, { taskStage: options['task-stage'], me: options.as, ref: options._[0], type: options.type ?? null, body: body ?? '', session: options.session ?? null,
      needsReply: Boolean(options['needs-reply']), urgent: Boolean(options.urgent), closes: options.closes ?? [], attach: options.attach ?? [] });
    let sync = 'none';
    if (ctx.config.transport) {
      if (options['no-sync']) sync = 'pending';
      else { const s = await runSync(ctx); sync = s.state; }
    }
    return { data: { id: result.id, commit: result.commit, duplicate: result.duplicate, sync, cleanupPending: result.cleanupPending },
      text: `${result.cleanupPending ? 'Очистка отложена. ' : ''}ответ опубликован: ${result.id}${sync !== 'none' && sync !== 'ok' ? `\nсинхронизация: ${sync} (сообщение сохранено локально и уйдёт при следующей синхронизации)` : ''}` };
  },

  async inbox(options) {
    const ctx = openChat(chatRoot(options));
    const result = inbox(ctx, { me: options.as, session: options.session ?? null, peek: Boolean(options.peek),
      limit: options.limit ? Number(options.limit) : null });
    if (!result.count) return { data: result, text: 'Непрочитанных сообщений нет.', code: EXIT.NOTHING };
    const lines = [`[agents-chat] Для ${options.as}: ${result.count} в пачке${result.more ? `, ещё ${result.more} в очереди` : ''}.`];
    result.messages.forEach((m, i) => lines.push(`${i + 1}. ${line(m)}${m.notes.length ? `\n   (${m.notes.join('; ')})` : ''}`));
    if (result.token) lines.push(`Прочитать тела: read ${result.token} --as ${options.as}`);
    return { data: result, text: lines.join('\n') };
  },

  async notify(options) {
    const ctx = openChat(chatRoot(options));
    const result = notify(ctx, { me: options.as, session: options.session ?? null, boundary: options.boundary ?? 'stop', chain: options.chain ?? null,
      inlineChars: chars(options['inline-chars']), inform: Boolean(options.inform) });
    // A batch delivered in full is marked as read only after this output has been written.
    return { data: result, text: result.notify ? result.text : `Уведомление не требуется (${result.reason}).`,
      after: result.notify && result.inline ? () => markInline(ctx, { me: options.as, token: result.token, session: options.session ?? null }) : null };
  },

  async leave(options) {
    const ctx = openChat(chatRoot(options));
    const result = leave(ctx, { me: options.as, session: options.session ?? null });
    return { data: result, text: result.left ? `Привязка сессии участника ${result.participant} снята.` : `Привязка не изменена: участник ${result.participant} привязан к другой сессии либо не привязан.` };
  },


  async wait(options) {
    const ctx = openChat(chatRoot(options));
    const result = await wait(ctx, { me: options.as, session: options.session ?? null, timeoutMs: seconds(options.timeout, 'timeout'),
      syncIntervalMs: seconds(options['sync-interval'], 'sync-interval'), chain: options.chain ?? null, boundary: options.boundary ?? 'idle',
      busyFile: options['busy-file'] ?? null, inlineChars: chars(options['inline-chars']), inform: Boolean(options.inform),
      sync: ctx.config.transport ? () => runSync(ctx) : null });
    // On waking the notification is printed at once: its text either carries the messages or names the read command.
    return { data: result, text: result.wake ? result.notify.text : 'Время ожидания истекло.', code: result.wake ? EXIT.OK : EXIT.NOTHING,
      after: result.wake && result.notify.inline ? () => markInline(ctx, { me: options.as, token: result.notify.token, session: options.session ?? null }) : null };
  },

  async read(options) {
    const ctx = openChat(chatRoot(options));
    const token = options._[0] ?? null;
    const result = read(ctx, { me: options.as, token, ref:options.id, session: options.session ?? null, unreadOnly: Boolean(options['unread-only']) });
    const payload = options.json
      ? `${JSON.stringify({ token: result.token, printed: result.printed, left: result.left,
        messages: result.messages.map(m => ({ id: m.id, header: m.header, body: m.body, attachments: m.attachments, notes: m.notes })) })}\n`
      : result.text;
    // The messages count as read only after the output has been written without an error.
    await new Promise((resolve, reject) => process.stdout.write(payload, error => (error ? reject(error) : resolve())));
    result.commit();
    return { printed: true };
  },

  async ack(options) {
    const ctx = openChat(chatRoot(options));
    const result = ack(ctx, { me: options.as, token: options._[0], session: options.session ?? null });
    return { data: result, text: `Пачка ${result.token} отмечена прочитанной без вывода (${result.marked}).` };
  },

  async show(options) {
    const ctx = openChat(chatRoot(options));
    const { id } = resolveInStore(ctx, options._[0]);
    const bytes = ctx.store.readMessageBytes(id);
    const parsed = parseMessage(bytes);
    return { data: { id, header: parsed.raw, body: parsed.body, diagnostics: parsed.diagnostics }, text: `=== ${id}\n${bytes.toString('utf8')}` };
  },

  async thread(options) {
    const ctx = openChat(chatRoot(options));
    const prefix = options._[0] ?? '';
    const snap = snapshot(ctx,options.summary ? undefined : {thread:prefix,limit:Number(options.limit)});
    const list = options.summary ? currentSummaries(snap.index, prefix) : threadMessages(snap.index, prefix);
    const limited = options.limit ? list.slice(-Number(options.limit)) : list;
    const rows = limited.map(m => ({ id: m.id, created_at: m.fields.createdAt, from: m.fields.from, to: m.fields.to, thread: m.fields.thread,
      type: m.fields.type, needs_reply: m.fields.needsReply, first_line: m.firstLine }));
    return { data: { prefix, count: snap.total ?? list.length, messages: rows }, code: rows.length ? EXIT.OK : EXIT.NOTHING,
      text: rows.length ? rows.map(r => `${parseId(r.id)?.hex ?? r.id}  ${r.created_at}  ${r.from} → ${r.to.join(', ') || 'all'}  [${r.thread}] ${r.type}\n   ${r.first_line}`).join('\n') : 'В теме нет сообщений.' };
  },

  async owed(options) {
    const ctx = openChat(chatRoot(options));
    if (!options.as) throw new ChatError('a participant id is required: --as <id>', EXIT.USAGE, 'no-participant');
    const snap = snapshot(ctx);
    const rows = options.mine
      ? owedTo(wireId(snap.binding, options.as), snap.index).map(o => ({ id: o.message.id, thread: o.message.fields.thread, first_line: o.message.firstLine, waiting_for: o.waitingFor }))
      : owedBy(wireId(snap.binding, options.as), snap.index).map(m => ({ id: m.id, from: m.fields.from, thread: m.fields.thread, first_line: m.firstLine }));
    return { data: { participant: options.as, mine: Boolean(options.mine), requests: rows }, code: rows.length ? EXIT.OK : EXIT.NOTHING,
      text: rows.length ? rows.map(r => `${parseId(r.id)?.hex ?? r.id}  [${r.thread}] ${r.from ? `от ${r.from}` : `ждём: ${r.waiting_for.join(', ')}`}\n   ${r.first_line}`).join('\n')
        : (options.mine ? 'Все твои запросы получили ответ.' : 'Долгов по ответам нет.') };
  },

  async who(options) {
    const ctx = openChat(chatRoot(options));
    const rows = who(ctx);
    return { data: { participants: rows }, text: rows.map(r => `${r.id} — ${r.name}${options.as && r.localAgentId === options.as ? ` · это вы (--as ${options.as})` : ''}`
      + `${r.machineAddress ? ` · машина ${r.machineName} [${r.machineAddress}]` : ''}  последнее сообщение: ${r.last_message_at ?? '—'}`
      + `${r.local_session ? `  · сессия на этой машине: ${r.local_session.harness ?? '?'} ${r.local_session.alive ? 'активна' : 'неактивна'}` : ''}`).join('\n') };
  },

  async status(options) {
    const ctx = openChat(chatRoot(options));
    const result = statusOf(ctx, options.as, options.session ?? null);
    const lines = [`[agents-chat] ${result.participant}: непрочитанных ${result.unread}, требуют действия ${result.action}; `
      + `жду ответа по ${result.owed_to_me}, должен ответ по ${result.owed_by_me}.`,
      `Транспорт: ${result.transport.name ?? 'нет'} (${result.transport.state})${result.transport.ahead ? `, не отправлено коммитов: ${result.transport.ahead}` : ''}.`];
    for (const b of result.offered) lines.push(`Пачка ${b.token}: выдана ${b.offered_at}, сообщений ${b.count}, объявлений ${b.announcements} — тела не прочитаны.`);
    if (result.inline_recent.length) lines.push(`Последние пачки, выданные целиком в уведомлении (перечитать: read <token>): ${result.inline_recent.map(b => `${b.token} (${b.count})`).join(', ')}.`);
    for (const w of result.warnings) lines.push(`ВНИМАНИЕ: ${w}`);
    return { data: result, text: lines.join('\n') };
  },

  async sync(options) {
    const ctx = openChat(chatRoot(options));
    if (!ctx.config.transport) return { data: { state: 'none', received: 0, published: 0, detail: null }, text: 'Транспорт не настроен.', code: EXIT.NOTHING };
    if (options.watch) {
      const interval = Math.max(2000, seconds(options.interval ?? 20, 'interval'));
      for (;;) {
        try { await runSync(ctx); } catch { /* keep going */ }
        await new Promise(resolve => setTimeout(resolve, interval));
      }
    }
    const result = await runSync(ctx);
    const code = result.state === 'ok' ? EXIT.OK : result.state === 'offline' ? EXIT.TRANSPORT : EXIT.CONFLICT;
    return { data: result, code, text: `Синхронизация: ${result.state}; принято ${result.received}, отправлено ${result.published}${result.detail ? ` — ${result.detail}` : ''}.` };
  },

  async export(options) {
    const ctx = openChat(chatRoot(options));
    const target = path.resolve(options._[0] ?? '');
    if (!options._[0]) throw new ChatError('export needs a target directory', EXIT.USAGE, 'usage');
    const snap = snapshot(ctx);
    mkdirSync(path.join(target, 'messages'), { recursive: true });
    let files = 0;
    for (const m of snap.messages) {
      writeFileSync(path.join(target, 'messages', m.id), ctx.store.readMessageBytes(m.id)); files++;
      for (const a of m.fields.attachments) {
        const bytes = ctx.store.readAttachment(m.id, a.name);
        if (!bytes) continue;
        mkdirSync(path.join(target, 'attachments', attachmentDir(m.id)), { recursive: true });
        writeFileSync(path.join(target, 'attachments', attachmentDir(m.id), a.name), bytes); files++;
      }
    }
    return { data: { target, files, head: snap.head }, text: `Выгружено файлов: ${files} → ${target}` };
  },

  async doctor(options) {
    const checks = [];
    const add = (name, ok, detail = null) => checks.push({ name, ok, detail });
    const version = gitVersion();
    add('git', gitIsSupported(version), `${version.text}; нужен 2.38 или новее`);
    let ctx = null;
    try { ctx = openChat(chatRoot(options)); add('chat', true, ctx.root); } catch (error) { add('chat', false, error.message); }
    if (ctx) {
      const verified = ctx.store.verify();
      add('store', verified.ok, verified.problems.join('; ') || `head ${ctx.store.head()}`);
      try { ctx.state.withLock(() => {}); add('state', true, ctx.state.stateDir); } catch (error) { add('state', false, error.message); }
      const drafts = ctx.state.outgoingIds();
      add('outgoing', drafts.length === 0, drafts.length ? `неопубликованные черновики: ${drafts.join(', ')} (send --retry)` : 'нет');
      const invalid = snapshot(ctx).messages.filter(m => !m.valid);
      add('messages', invalid.length === 0, invalid.length ? `некорректных сообщений: ${invalid.length} (${invalid.slice(0, 3).map(m => m.id).join(', ')})` : 'все разобраны');
      if (ctx.config.transport) {
        const tstate = ctx.state.transport();
        add('transport', !tstate.quarantined && tstate.state !== 'error', tstate.quarantined ? `карантин: ${tstate.quarantined.reason}` : `${ctx.config.transport.name}: ${tstate.state ?? 'ещё не синхронизировался'}`);
      } else add('transport', true, 'не настроен');
      add('launcher', Boolean(ctx.config.launcher), ctx.config.launcher ?? 'не записан установкой: в уведомлениях будет имя achat');
    }
    const ok = checks.every(c => c.ok);
    return { data: { ok, checks }, code: ok ? EXIT.OK : EXIT.CONFLICT, text: checks.map(c => `${c.ok ? 'OK  ' : 'FAIL'} ${c.name}: ${c.detail ?? ''}`).join('\n') };
  },
};

const HELP = `agents-chat ${VERSION}
Команды: init, join, leave, send, reply, inbox, read, ack, notify, wait, show, thread, owed, who, status, sync, export, doctor, editor.
join/connect --name <имя> задаёт понятное имя участника. leave завершает привязку сессии; прощание отправляется обычным сообщением.
notify/wait --inform доставляют также адресованные сообщения к сведению; ответ на них не обязателен.
Редактор проектов и команд: editor [--home <каталог данных>] [--no-open].
Поручение: question --needs-reply или review-request. Продолжение: --task-from <id>. Отдельная задача: --task new. Без задачи: --task none.
Этап send или reply: --task-stage work|review|fix|recheck|requirements|escalation.
Ответить на сообщение: reply <id> --as <id> --body "текст" (или --body-file <путь>).
Новое сообщение: send --as <id> --to 'id1,id2' --thread <тема> --type question|answer|review-request|review|note|status|summary [--needs-reply] --body "текст".
Несколько адресатов: одно значение в кавычках через запятую, либо --to id1 --to id2, либо all — всем участникам.
Темы: команда/перекличка — буквы любых языков, цифры и дефис, без пробелов; регистр приводится к строчному (Unicode NFKC), максимум 120 кодовых точек.
Общие параметры: --chat <путь> (или ACHAT_HOME), --as <id>, --json.
Подробности: docs/specification.md, раздел 10.`;

export async function main(argv) {
  if (argv[0] === 'browser') {
    try { return await (await import('../editor/browser/cli.mjs')).browserCommand(argv.slice(1)); }
    catch (error) { process.stderr.write('browser: ' + error.message + '\n'); return EXIT.USAGE; }
  }
  delete process.env.ACHAT_BROWSER_CHANNEL;
  if (argv[0] === 'editor') {
    try { return await (await import('../editor/launch.mjs')).main(argv.slice(1)); }
    catch (error) { process.stderr.write(`achat editor: ${error.message}\n`); return EXIT.USAGE; }
  }
  let options;
  try {
    options = parseArgs(argv);
    if (options.version) { process.stdout.write(`${VERSION}\n`); return EXIT.OK; }
    const name = options._.shift();
    if ((options.task != null || options['task-from'] != null) && name !== 'send' ||
        options['task-stage'] != null && !['send','reply'].includes(name) ||
        options.retry && ['task','task-from','task-stage'].some(k => k in options))
      throw new ChatError('invalid task options for command');
    if (!name || options.help || name === 'help') { process.stdout.write(`${HELP}\n`); return name || options.help ? EXIT.OK : EXIT.USAGE; }
    const command = commands[name];
    if (!command) throw new ChatError(`unknown command: ${name}`, EXIT.USAGE, 'usage');
    checkPositional(name, options);
    const result = await command(options);
    if (result.printed) return EXIT.OK;
    const output = options.json ? `${JSON.stringify(result.data)}\n` : `${result.text}\n`;
    await new Promise((resolve, reject) => process.stdout.write(output, error => (error ? reject(error) : resolve())));
    if (result.after) result.after();
    return result.code ?? EXIT.OK;
  } catch (error) {
    let code = EXIT.INTERNAL;
    let kind = 'internal';
    if (error instanceof ChatError) { code = error.code; kind = error.kind; }
    else if (error instanceof StoreError) { code = error.kind === 'conflict' ? EXIT.CONFLICT : error.kind === 'busy' ? EXIT.INTERNAL : EXIT.USAGE; kind = error.kind; }
    else if (error instanceof StateError) {
      kind = error.kind;
      // A competing offer and a competing receipt exhaust the same retry.
      if (kind === 'offer-changed') code = EXIT.CONFLICT;
    }
    else if (error?.kind === 'store-unreadable') { kind = error.kind; }
    else if (error instanceof GitError) { kind = 'git'; }
    const message = error?.message ?? String(error);
    if (options?.json) process.stdout.write(`${JSON.stringify({ error: { kind, message, code } })}\n`);
    process.stderr.write(`achat: ${message}\n`);
    return code;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
