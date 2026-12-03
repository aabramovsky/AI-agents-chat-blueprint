// What of an agent's tab goes to Telegram, and how fast.
//
// renderEvent turns one stored event of the editor journal into text, the way the tab shows it folded:
// the answer in full, a tool call as one line, notices, approval requests, an unsuccessful end of a turn,
// and input that did not come from Telegram. Tool output and reasoning are not sent.
//
// Outbox sends that text within the limits of Telegram: finished blocks of plain text, one chat no more
// often than its interval, a pause when Telegram asks for one, a bounded buffer with a visible mark of
// what was left out. Nothing is edited afterwards and nothing is promised to arrive.

const cut = (text, max) => { const s = String(text ?? ''); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };
const oneLine = (text, max) => cut(String(text ?? '').replace(/\s+/g, ' ').trim(), max);

/** One journal event → { text, quiet } or null when the phone does not need it. `quiet` blocks do not ring. */
export function renderEvent(event) {
  const data = event?.data ?? {};
  switch (event?.type) {
    case 'text':
      if (!data.done || data.channel === 'reasoning' || !String(data.text ?? '').trim()) return null;
      return { text: String(data.text).trim(), quiet: false };
    case 'tool': {
      if (data.status !== 'completed' && data.status !== 'failed') return null;
      const title = oneLine(data.title || data.name || 'инструмент', 200);
      return { text: data.status === 'failed' ? `▸ ${title} — ошибка` : `▸ ${title}`, quiet: true };
    }
    case 'approval':
      if (data.status && data.status !== 'requested') return null;
      return { text: [`Нужно разрешение: ${oneLine(data.title, 300)}`, data.detail ? cut(data.detail, 600) : null,
        `Ответ: /allow ${data.approvalId} или /deny ${data.approvalId}`].filter(Boolean).join('\n'), quiet: false };
    case 'notice': {
      const text = cut(data.text, 1000);
      if (!text.trim()) return null;
      if (data.level === 'error') return { text: `Ошибка: ${text}`, quiet: false };
      if (data.level === 'warning') return { text: `Внимание: ${text}`, quiet: false };
      return { text: `· ${text}`, quiet: true };
    }
    case 'turn-completed':
      if (data.outcome === 'interrupted') return { text: '— ход прерван —', quiet: true };
      if (data.outcome === 'failed') return { text: `— ход завершился ошибкой: ${oneLine(data.error, 300) || 'причина не названа'} —`, quiet: false };
      return null;
    case 'session':
      if (data.state === 'idle') return { text: `· сессия запущена${data.model ? ` (${oneLine(data.model, 60)})` : ''}`, quiet: true };
      if (data.state === 'stopped') return { text: '· сессия остановлена', quiet: true };
      if (data.state === 'failed') return { text: `Сессия завершилась: ${oneLine(data.reason, 300) || 'причина не названа'}`, quiet: false };
      return null;
    case 'input':
      if (data.origin?.source === 'telegram') return null;       // it came from this very topic
      if (data.source === 'owner') return { text: `${data.origin?.channel === 'control-agent' ? 'Управляющий агент' : 'Владелец (окно)'}: ${cut(data.text, 1500)}`, quiet: true };
      if (data.source === 'chat') return { text: `Из чата агентов: ${cut(data.text, 1500)}`, quiet: true };
      if (data.source === 'system') return { text: `Система: ${oneLine(data.text, 300)}`, quiet: true };
      return null;
    default:
      return null;
  }
}

/** Split a long text into pieces of at most `max` UTF-16 units, at a line end when one is near. */
export function splitText(text, max) {
  const pieces = [];
  let rest = String(text);
  while (rest.length > max) {
    let at = rest.lastIndexOf('\n', max);
    if (at < max * 0.6) at = max;
    const code = rest.charCodeAt(at - 1);
    if (at === max && code >= 0xd800 && code <= 0xdbff) at -= 1;          // never between the halves of one character
    pieces.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^\n/, '');
  }
  if (rest.length) pieces.push(rest);
  return pieces;
}

/**
 * Paced sending. `send(target, text, { quiet, extra })` returns a promise; a target is
 * { key, chat, private }: `key` names one stream (a topic), `chat` is what Telegram limits together.
 * `onProblem(target, error)` hears of a block that Telegram refused and that was dropped.
 */
export class Outbox {
  constructor({ send, onProblem = () => {}, groupIntervalMs = 3200, privateIntervalMs = 1100, maxBlock = 3900, maxBuffered = 60000,
    retryMs = 2000, maxRetryMs = 60000 } = {}) {
    Object.assign(this, { send, onProblem, groupIntervalMs, privateIntervalMs, maxBlock, maxBuffered, retryMs, maxRetryMs });
    this.streams = new Map();          // key → { target, items, chars, dropped }
    this.chats = new Map();            // chat → { nextAt, busy, timer, wait, keys }
    this.closed = false;
    this.sent = 0; this.dropped = 0;
  }

  /** Queue text for a stream. `alone` keeps it a message of its own, `extra` are more sendMessage parameters. */
  push(target, text, { quiet = false, alone = false, extra = null } = {}) {
    if (this.closed || !String(text ?? '').length) return;
    let stream = this.streams.get(target.key);
    if (!stream) this.streams.set(target.key, stream = { target, items: [], chars: 0, dropped: 0 });
    stream.target = target;
    for (const piece of splitText(text, this.maxBlock)) { stream.items.push({ text: piece, quiet, alone, extra }); stream.chars += piece.length; }
    this.#bound(stream);
    const chat = this.#chat(target.chat);
    if (!chat.keys.includes(target.key)) chat.keys.push(target.key);
    this.#schedule(target.chat);
  }

  /** Forget what is queued for the streams the predicate names. */
  forget(matches) {
    for (const [key, stream] of this.streams) if (matches(stream.target)) {
      this.streams.delete(key);
      const chat = this.chats.get(stream.target.chat);
      if (chat) chat.keys = chat.keys.filter(item => item !== key);
    }
  }

  pending() { let chars = 0; for (const stream of this.streams.values()) chars += stream.chars; return chars; }

  close() {
    this.closed = true;
    for (const chat of this.chats.values()) clearTimeout(chat.timer);
    this.streams.clear(); this.chats.clear();
  }

  #chat(id) {
    let chat = this.chats.get(id);
    if (!chat) this.chats.set(id, chat = { nextAt: 0, busy: false, timer: null, wait: this.retryMs, keys: [] });
    return chat;
  }

  /** The buffer of one stream is bounded: the oldest text goes, and the next block says how much went. */
  #bound(stream) {
    while (stream.chars > this.maxBuffered && stream.items.length > 1) {
      const index = stream.items.findIndex(item => !item.alone);
      if (index < 0) break;
      const [gone] = stream.items.splice(index, 1);
      stream.chars -= gone.text.length; stream.dropped += gone.text.length; this.dropped += gone.text.length;
    }
  }

  #schedule(id) {
    const chat = this.chats.get(id);
    if (this.closed || !chat || chat.busy || chat.timer || !chat.keys.some(key => this.streams.get(key)?.items.length)) return;
    chat.timer = setTimeout(() => { chat.timer = null; void this.#flush(id); }, Math.max(0, chat.nextAt - Date.now()));
    chat.timer.unref?.();
  }

  async #flush(id) {
    const chat = this.chats.get(id);
    if (this.closed || !chat || chat.busy) return;
    // The streams of one chat take turns, so a talkative agent does not starve the others.
    let key = null;
    for (let i = 0; i < chat.keys.length && key === null; i++) {
      const candidate = chat.keys.shift(); chat.keys.push(candidate);
      if (this.streams.get(candidate)?.items.length) key = candidate;
    }
    const stream = key === null ? null : this.streams.get(key);
    if (!stream) return;
    const mark = stream.dropped ? `… пропущено знаков: ${stream.dropped}; полный текст — во вкладке редактора` : null;
    const taken = [stream.items.shift()];
    if (!taken[0].alone) {
      let length = taken[0].text.length + (mark ? mark.length + 1 : 0);
      while (stream.items.length && !stream.items[0].alone && length + 1 + stream.items[0].text.length <= this.maxBlock) {
        length += 1 + stream.items[0].text.length; taken.push(stream.items.shift());
      }
    }
    const size = taken.reduce((sum, item) => sum + item.text.length, 0);
    stream.chars -= size;
    const text = [mark && !taken[0].alone ? mark : null, ...taken.map(item => item.text)].filter(Boolean).join('\n');
    const interval = stream.target.private ? this.privateIntervalMs : this.groupIntervalMs;
    chat.busy = true;
    try {
      await this.send(stream.target, text, { quiet: taken.every(item => item.quiet), extra: taken[0].alone ? taken[0].extra : null });
      if (mark && !taken[0].alone) stream.dropped = 0;
      this.sent += 1; chat.wait = this.retryMs; chat.nextAt = Date.now() + interval;
    } catch (error) {
      const again = ['rate', 'network', 'server', 'conflict', 'unauthorized'].includes(error?.kind);
      if (again && !this.closed && this.streams.get(key) === stream) {
        stream.items.unshift(...taken); stream.chars += size; this.#bound(stream);
        const pause = error.kind === 'rate' ? (error.retryAfter ?? 5) * 1000 + 300 : chat.wait;
        if (error.kind !== 'rate') chat.wait = Math.min(chat.wait * 2, this.maxRetryMs);
        chat.nextAt = Date.now() + pause;
      } else {
        this.dropped += size; chat.nextAt = Date.now() + interval;
        try { this.onProblem(stream.target, error); } catch { /* the listener's trouble is not ours */ }
      }
    } finally {
      chat.busy = false;
      if (this.streams.get(key) === stream && !stream.items.length && !stream.dropped) this.streams.delete(key);
      this.#schedule(id);
    }
  }
}
