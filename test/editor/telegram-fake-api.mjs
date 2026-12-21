// A stand-in for the Telegram Bot API on a local port, for the bridge tests. Not a test file itself.
//
//   const fake = await startFakeTelegram();
//   fake.apiBase, fake.token            what the bridge is pointed at
//   fake.message({ from, chat, text, thread, date, ...more })   an update the bot will receive
//   fake.sent                           sendMessage calls, in order
//   fake.calls                          every call: { method, params }
//   fake.fail(method, answer, times)    the next `times` calls of the method get this error answer; null clears
//   const release = fake.hold(method)   calls of the method wait until release() is called
//   await fake.close()
import { createServer } from 'node:http';

export const OWNER = 5001, STRANGER = 6002, BOT = { id: 7003, is_bot: true, username: 'machine_test_bot', first_name: 'Machine' };
// Built at run time, obviously not a real token; it only has the shape the client checks.
export const TOKEN = `${BOT.id}:${'T'.repeat(35)}`;

export async function startFakeTelegram({ bot = BOT, token = TOKEN } = {}) {
  const updates = [], waiting = [], failures = new Map(), holds = new Map();
  const fake = {
    token, bot, calls: [], sent: [], topics: [], nextUpdate: 100, nextMessage: 1, nextTopic: 10,
    groups: new Map(),      // chat id → { chat, member }
    files: new Map(),
    file(id, bytes = Buffer.from('test audio'), { declaredSize = bytes.length, filePath = `voice/${id}.oga` } = {}) {
      fake.files.set(id, { bytes, filePath, declaredSize }); return id;
    },
    group(id, { forum = true, admin = true, manageTopics = true } = {}) {
      fake.groups.set(id, {
        chat: { id, type: 'supergroup', title: `group ${id}`, is_forum: forum },
        member: admin ? { status: 'administrator', can_manage_topics: manageTopics } : { status: 'member' },
      });
      return id;
    },
    message({ from = OWNER, chat = from, text, thread = null, date = Math.floor(Date.now() / 1000), type = null, ...more }) {
      const update = { update_id: fake.nextUpdate++, message: {
        message_id: fake.nextMessage++, date, from: { id: from, is_bot: false, first_name: 'User' },
        chat: { id: chat, type: type ?? (chat === from ? 'private' : 'supergroup') },
        ...(thread === null ? {} : { message_thread_id: thread, is_topic_message: true }),
        ...(text === undefined ? {} : { text }), ...more } };
      updates.push(update);
      for (const wake of waiting.splice(0)) wake();
      return update;
    },
    callback(message,data,from=OWNER) {
      const update={update_id:fake.nextUpdate++,callback_query:{id:'cb-'+fake.nextUpdate,data,from:{id:from,is_bot:false},
        message:{...message,date:Math.floor(Date.now()/1000),chat:{id:message.chat_id,type:message.chat_id===from?'private':'supergroup'}}}};
      updates.push(update);
      for (const wake of waiting.splice(0)) wake();
      return update;
    },
    hold(method) { let release; holds.set(method, new Promise(resolve => { release = resolve; })); return () => { holds.delete(method); release(); }; },
    fail(method, answer, times = 1) { if (answer) failures.set(method, { answer, times }); else failures.delete(method); },
    async close() { for (const wake of waiting.splice(0)) wake(); server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); },
  };

  const methods = {
    getWebhookInfo: () => ({ url: fake.webhookUrl || '' }),
    getMe: () => fake.bot,
    getFile({ file_id }) { const file = fake.files.get(file_id); if (!file) throw { error_code: 400, description: 'Bad Request: invalid file_id' };
      return { file_id, file_path: file.filePath, file_size: file.declaredSize }; },
    async getUpdates({ offset, timeout = 0 }) {
      if (Number.isInteger(offset)) while (updates.length && updates[0].update_id < offset) updates.shift();
      if (!updates.length && timeout > 0) await new Promise(resolve => { const timer = setTimeout(resolve, timeout * 1000); waiting.push(() => { clearTimeout(timer); resolve(); }); });
      return updates.slice();
    },
    answerCallbackQuery() {return true;},
    editMessageReplyMarkup() {return true;},
    sendMessage(params) { const message = { message_id: fake.nextMessage++, ...params }; fake.sent.push(message); return message; },
    createForumTopic({ chat_id, name }) { const topic = { message_thread_id: fake.nextTopic++, name, chat_id }; fake.topics.push(topic); return topic; },
    getChat({ chat_id }) { const group = fake.groups.get(chat_id); if (!group) throw { error_code: 400, description: 'Bad Request: chat not found' }; return group.chat; },
    getChatMember({ chat_id }) { const group = fake.groups.get(chat_id); if (!group) throw { error_code: 400, description: 'Bad Request: chat not found' }; return group.member; },
  };

  const server = createServer(async (req, res) => {
    if (req.url.startsWith(`/file/bot${fake.token}/`)) {
      const pathname = decodeURIComponent(req.url.slice(`/file/bot${fake.token}/`.length));
      fake.calls.push({ method: 'downloadFile', params: { pathname } });
      if (holds.has('downloadFile')) await holds.get('downloadFile');
      const file = [...fake.files.values()].find(item => item.filePath === pathname);
      if (!file) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, { 'content-type': 'audio/ogg' }); res.write(file.bytes); res.end(); return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const reply = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(req.url);
    if (!match) return reply(404, { ok: false, error_code: 404, description: 'Not Found' });
    if (match[1] !== fake.token) return reply(401, { ok: false, error_code: 401, description: 'Unauthorized' });
    const method = match[2];
    let params;
    if (method === 'sendVoice') {
      const form = await new Response(body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
      params = Object.fromEntries(form);
    } else params = body.length ? JSON.parse(body.toString('utf8')) : {};
    fake.calls.push({ method, params });
    if (holds.has(method)) await holds.get(method);
    const groupHold = holds.get(`${method}:${params.chat_id}`);
    if (groupHold) await groupHold;
    const failure = failures.get(method);
    if (failure) {
      if (--failure.times <= 0) failures.delete(method);
      return reply(failure.answer.error_code ?? 400, { ok: false, ...failure.answer });
    }
    if (method === 'sendVoice') return reply(200, { ok: true, result: { message_id: fake.nextMessage++ } });
    if (!methods[method]) return reply(404, { ok: false, error_code: 404, description: 'Not Found: method not found' });
    try { reply(200, { ok: true, result: await methods[method](params) }); }
    catch (error) { reply(error.error_code ?? 500, { ok: false, error_code: error.error_code ?? 500, description: error.description ?? String(error) }); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  fake.apiBase = `http://127.0.0.1:${server.address().port}`;
  return fake;
}

/** Wait until `check()` is truthy; fails the test with `what` after `ms`. */
export async function until(check, what = 'the expected state', ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}
