// An in-memory Telegram Bot API for the machine-bridge tests: several bots, bot-to-bot private messages,
// multipart sendDocument, getFile and download. Not a test file itself. Behaviour copied from a live probe:
// a bot may write to another bot only when both enabled
// can_communicate_with_bots; otherwise 403. 409 for a second poller is this fake's assumption.
//
//   const tg = createFakeTelegram({ bots: [{ id, username }, …] })
//   tg.fetch                           pass as `fetch` to createBotApi / the bridge options
//   tg.token(botId), tg.apiBase
//   tg.ownerMessage(botId, { from, text, ...more })   an owner's update for that bot
//   tg.inject(botId, message)          any message as an update for that bot
//   tg.sent                            every sendMessage/sendDocument: { botId, method, params }
//   tg.calls                           every call: { botId, method }
//   tg.fail(method, answer, times)     the next calls get this error answer
//   tg.hold('download' | 'upload') → release   downloads or sendDocument wait until released or aborted
//   tg.pollers(botId)                  most getUpdates that ran at once for this bot
export const OWNER = 5001;

export function createFakeTelegram({ bots }) {
  const byId = new Map(), byToken = new Map(), byName = new Map();
  for (const [index, bot] of bots.entries()) {
    const entry = { ...bot, token: `${bot.id}:${String.fromCharCode(65 + index).repeat(35)}`, botToBot: false, updates: [], waiting: [], nextUpdate: 1, polling: 0, maxPolling: 0 };
    byId.set(bot.id, entry); byToken.set(entry.token, entry); byName.set(bot.username.toLowerCase(), entry);
  }
  const files = new Map(), failures = new Map(), holds = new Map();
  let nextMessage = 1, nextFile = 1;

  const tg = {
    apiBase: 'https://fake.telegram.test', sent: [], calls: [],
    token: id => byId.get(id).token,
    pollers: id => byId.get(id).maxPolling,
    botToBot: id => byId.get(id).botToBot,
    fail(method, answer, times = 1) { if (answer) failures.set(method, { answer, times }); else failures.delete(method); },
    hold(name) { let release; holds.set(name, new Promise(resolve => { release = resolve; })); return () => { holds.delete(name); release(); }; },
    inject(botId, message) { return push(byId.get(botId), { message_id: nextMessage++, date: Math.floor(Date.now() / 1000), ...message }); },
    ownerMessage(botId, { from = OWNER, text, ...more }) {
      return tg.inject(botId, { from: { id: from, is_bot: false, first_name: 'Owner' }, chat: { id: from, type: 'private' }, text, ...more });
    },
    fetch: (url, init = {}) => handle(String(url), init),
  };

  function push(bot, message) {
    const update = { update_id: bot.nextUpdate++, message };
    bot.updates.push(update);
    for (const wake of bot.waiting.splice(0)) wake();
    return update;
  }

  const ok = result => new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  const error = (code, description, more = {}) => new Response(JSON.stringify({ ok: false, error_code: code, description, ...more }), { status: code, headers: { 'content-type': 'application/json' } });

  function target(chatId) {
    if (typeof chatId === 'string' && chatId.startsWith('@')) return byName.get(chatId.slice(1).toLowerCase()) ?? null;
    return byId.get(Number(chatId)) ?? null;
  }

  function deliver(from, chatId, content) {
    const to = target(chatId);
    if (!to) return { human: true };
    if (!from.botToBot || !to.botToBot) return { refused: true };
    push(to, { message_id: nextMessage++, date: Math.floor(Date.now() / 1000),
      from: { id: from.id, is_bot: true, first_name: from.username, username: from.username }, chat: { id: from.id, type: 'private', username: from.username }, ...content });
    return { delivered: true };
  }

  /** A held request waits for its release; an abort ends the wait as fetch would. */
  function held(name, signal) {
    if (!holds.has(name)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const abort = () => reject(new DOMException('aborted', 'AbortError'));
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener?.('abort', abort, { once: true });
      holds.get(name).then(() => { signal?.removeEventListener?.('abort', abort); if (signal?.aborted) abort(); else resolve(); });
    });
  }

  async function handle(url, init) {
    const signal = init.signal;
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const fileMatch = /^https:\/\/fake\.telegram\.test\/file\/bot([^/]+)\/(.+)$/.exec(url);
    if (fileMatch) {
      const bot = byToken.get(fileMatch[1]);
      tg.calls.push({ botId: bot?.id, method: 'download' });
      await held('download', signal);
      const file = [...files.values()].find(item => item.path === decodeURIComponent(fileMatch[2]));
      if (!bot || !file) return new Response('not found', { status: 404 });
      return new Response(file.bytes, { status: 200, headers: { 'content-length': String(file.bytes.length) } });
    }
    const match = /^https:\/\/fake\.telegram\.test\/bot([^/]+)\/([A-Za-z]+)$/.exec(url);
    if (!match) return error(404, 'Not Found');
    const bot = byToken.get(match[1]);
    if (!bot) return error(401, 'Unauthorized');
    const method = match[2];
    tg.calls.push({ botId: bot.id, method });
    const failure = failures.get(method);
    if (failure) { if (--failure.times <= 0) failures.delete(method); return error(failure.answer.error_code, failure.answer.description, failure.answer.parameters ? { parameters: failure.answer.parameters } : {}); }
    if (method === 'sendDocument') await held('upload', signal);
    let params = {}, upload = null;
    if (init.body instanceof FormData) {
      // Serialized and parsed again, so the real multipart encoding of the client is what is checked.
      const form = await new Request(url, { method: 'POST', body: init.body }).formData();
      for (const [key, value] of form.entries()) {
        if (typeof value === 'string') params[key] = value;
        else upload = { name: value.name, type: value.type, bytes: Buffer.from(await value.arrayBuffer()) };
      }
    } else if (init.body) params = JSON.parse(init.body);

    switch (method) {
      case 'getWebhookInfo': return ok({ url: '' });
      case 'getMe': return ok({ id: bot.id, is_bot: true, first_name: bot.username, username: bot.username });
      case 'setMySettings':
        if (typeof params.can_communicate_with_bots === 'boolean') bot.botToBot = params.can_communicate_with_bots;
        return ok(true);
      case 'getUpdates': {
        bot.polling += 1; bot.maxPolling = Math.max(bot.maxPolling, bot.polling);
        try {
          if (Number.isInteger(params.offset)) while (bot.updates.length && bot.updates[0].update_id < params.offset) bot.updates.shift();
          if (!bot.updates.length && params.timeout > 0) {
            await new Promise(resolve => {
              const timer = setTimeout(done, params.timeout * 1000);
              function done() { clearTimeout(timer); signal?.removeEventListener?.('abort', done); resolve(); }
              bot.waiting.push(done);
              signal?.addEventListener?.('abort', done, { once: true });
            });
          }
          if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
          return ok(bot.updates.slice());
        } finally { bot.polling -= 1; }
      }
      case 'sendMessage': {
        if (typeof params.text !== 'string' || !params.text.length) return error(400, 'Bad Request: message text is empty');
        if (params.text.length > 4096) return error(400, 'Bad Request: message is too long');
        const result = deliver(bot, params.chat_id, { text: params.text });
        if (result.refused) return error(403, "Forbidden: bots can't send messages to bots");
        tg.sent.push({ botId: bot.id, method, params });
        return ok({ message_id: nextMessage++, chat: { id: params.chat_id }, text: params.text });
      }
      case 'sendDocument': {
        if (!upload) return error(400, 'Bad Request: there is no document in the request');
        if (upload.bytes.length > 50 * 1024 * 1024) return error(413, 'Request Entity Too Large');
        const id = `file-${nextFile++}`;
        files.set(id, { path: `documents/${id}.bin`, bytes: upload.bytes });
        const result = deliver(bot, params.chat_id, {
          document: { file_id: id, file_unique_id: `u-${id}`, file_name: upload.name, mime_type: upload.type || 'application/octet-stream', file_size: upload.bytes.length },
          ...(params.caption ? { caption: params.caption } : {}),
        });
        if (result.refused) return error(403, "Forbidden: bots can't send messages to bots");
        tg.sent.push({ botId: bot.id, method, params: { ...params, document: { name: upload.name, size: upload.bytes.length } } });
        return ok({ message_id: nextMessage++ });
      }
      case 'getFile': {
        const file = files.get(params.file_id);
        if (!file) return error(400, 'Bad Request: invalid file_id');
        return ok({ file_id: params.file_id, file_path: file.path, file_size: file.bytes.length });
      }
      default: return error(400, `Bad Request: method ${method} is not in this fake`);
    }
  }

  /** A document whose declared size differs from its bytes, for size checks. */
  tg.document = (bytes, declared = bytes.length) => {
    const id = `file-${nextFile++}`;
    files.set(id, { path: `documents/${id}.bin`, bytes });
    return { file_id: id, file_unique_id: `u-${id}`, file_size: declared };
  };
  return tg;
}

export async function until(check, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}
