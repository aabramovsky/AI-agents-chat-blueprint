// What of an agent's tab goes to Telegram, and how fast.
//
// renderEvent turns one stored event of the editor journal into text, the way the tab shows it folded:
// the answer in full, a tool call as one line, notices, approval requests, an unsuccessful end of a turn,
// and input that did not come from Telegram. Tool output and reasoning are not sent.
//
// Outbox sends that text within the limits of Telegram: finished blocks of plain text, one chat no more
// often than its interval, a pause when Telegram asks for one, a bounded buffer with a visible mark of
// what was left out. Nothing is edited afterwards and nothing is promised to arrive.

import { t } from '../../i18n/node.mjs';
import { renderStored } from '../layout.mjs';

const cut = (text, max) => { const s = String(text ?? ''); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };
const oneLine = (text, max) => cut(String(text ?? '').replace(/\s+/g, ' ').trim(), max);

// Classify the journal envelope, never the wording of an answer. Requests for
// approval and failed turns/sessions require the owner's attention even in quiet mode.
export function forwardingKey({ type, data = {} }) {
  // A rejected queued input never starts a turn, so this is its only failure report.
  if (type === 'notice' && data.code === 'input-failed') return null;
  if (type === 'input') {
    if (data.source === 'chat' || (data.source === 'owner' && data.origin?.channel === 'control-agent'))
      return 'forwardAgentMessages';
    if (data.source === 'system') return 'forwardService';
  }
  if (type === 'tool' || type === 'notice' || (type === 'session' && data.state !== 'failed')
      || (type === 'turn-completed' && data.outcome === 'interrupted')) return 'forwardService';
  return null;
}

/**
 * One journal event → { text, quiet } or null when the phone does not need it. `quiet` blocks do not ring.
 * Program wording follows `language`; what the agent, the owner or the provider wrote is sent as it is.
 */
export function renderEvent(event, language = 'ru') {
  const data = event?.data ?? {};
  const tr = (key, params) => t(language, key, params);
  switch (event?.type) {
    case 'text':
      if (!data.done || data.channel === 'reasoning' || !String(data.text ?? '').trim()) return null;
      return { text: String(data.text).trim(), quiet: false };
    case 'tool': {
      if (data.status !== 'completed' && data.status !== 'failed') return null;
      const title = oneLine(data.title || data.name || tr('bot.event.tool'), 200);
      return { text: data.status === 'failed' ? tr('bot.event.toolFailed', { title }) : `▸ ${title}`, quiet: true };
    }
    case 'approval':
      if (data.status && data.status !== 'requested') return null;
      return { text: [tr('bot.event.approval', { title: oneLine(renderStored(language, data.titleI18n, data.title), 300) }),
        data.detail ? cut(renderStored(language, data.detailI18n, data.detail), 600) : null,
        tr('bot.event.approvalAnswer', { id: data.approvalId })].filter(Boolean).join('\n'), quiet: false };
    case 'notice': {
      const text = cut(renderStored(language, data.i18n, data.text), 1000);
      if (!text.trim()) return null;
      if (data.level === 'error') return { text: tr('bot.event.error', { text }), quiet: false };
      if (data.level === 'warning') return { text: tr('bot.event.warning', { text }), quiet: false };
      return { text: `· ${text}`, quiet: true };
    }
    case 'turn-completed':
      if (data.outcome === 'interrupted') return { text: tr('bot.event.interrupted'), quiet: true };
      if (data.outcome === 'failed') return { text: tr('bot.event.turnFailed', { reason: oneLine(renderStored(language, data.errorI18n, data.error), 300) || tr('bot.event.noReason') }), quiet: false };
      return null;
    case 'session':
      if (data.state === 'idle') return { text: data.model ? tr('bot.event.sessionModel', { model: oneLine(data.model, 60) }) : tr('bot.event.session'), quiet: true };
      if (data.state === 'stopped') return { text: tr('bot.event.sessionStopped'), quiet: true };
      if (data.state === 'failed') return { text: tr('bot.event.sessionFailed', { reason: oneLine(renderStored(language, data.reasonI18n, data.reason), 300) || tr('bot.event.noReason') }), quiet: false };
      return null;
    case 'input':
      if (data.origin?.source === 'telegram') return null;       // it came from this very topic
      if (data.source === 'owner') return { text: tr(data.origin?.channel === 'control-agent' ? 'bot.event.fromControlAgent' : 'bot.event.fromWindow', { text: cut(data.text, 1500) }), quiet: true };
      if (data.source === 'chat') return { text: tr('bot.event.fromChat', { text: cut(data.text, 1500) }), quiet: true };
      if (data.source === 'system') return { text: tr('bot.event.fromSystem', { text: oneLine(data.text, 300) }), quiet: true };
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
    retryMs = 2000, maxRetryMs = 60000, language = () => 'ru' } = {}) {
    Object.assign(this, { send, onProblem, groupIntervalMs, privateIntervalMs, maxBlock, maxBuffered, retryMs, maxRetryMs, language });
    this.streams = new Map();          // key → { target, items, chars, dropped }
    this.chats = new Map();            // chat → { nextAt, busy, timer, wait, keys }
    this.closed = false;
    this.sent = 0; this.dropped = 0;
  }

  /** Queue text for a stream. `alone` keeps it a message of its own, `extra` are more sendMessage parameters. */
  push(target, text, { quiet = false, alone = false, extra = null, category = null, onSent = null, onRefused = null, expected = null } = {}) {
    if (this.closed || !String(text ?? '').length) return;
    let stream = this.streams.get(target.key);
    if (!stream) this.streams.set(target.key, stream = { target, items: [], chars: 0, dropped: 0 });
    stream.target = target;
    const pieces = splitText(text, this.maxBlock);
    // All pieces must actually reach Telegram. A dropped or refused part can
    // never produce a voice reply, and retries do not count twice.
    const receipt = (onSent || onRefused) && { remaining: pieces.length, onSent, onRefused };
    for (const piece of pieces) { stream.items.push({ text: piece, quiet, alone, extra, category, receipt, expected }); stream.chars += piece.length; }
    this.#bound(stream);
    const chat = this.#chat(target.chat);
    if (!chat.keys.includes(target.key)) chat.keys.push(target.key);
    this.#schedule(target.chat);
  }

  // A request already at Telegram cannot be recalled. If it fails, retry
  // only the parts still enabled, even if a block combined several categories.
  discardCategory(category, key = null) {
    for (const stream of key === null ? this.streams.values() : [this.streams.get(key)]) {
      if (!stream) continue;
      stream.items = stream.items.filter(item => {
        if (item.category !== category) return true;
        stream.chars -= item.text.length;
        return false;
      });
      if (stream.sending) stream.sending = stream.sending.filter(item => item.category !== category);
    }
  }

  // A refused delivery can be restored by its owner. Retries keep the same receipt.
  #refuse(items) {
    for (const {receipt} of items) {
      if (!receipt?.onRefused) continue;
      const notify = receipt.onRefused;
      receipt.onRefused = null;
      try { notify(); } catch { /* Never retry a refused message because of its listener. */ }
    }
  }

  /** Forget what is queued for the streams the predicate names. */
  forget(matches) {
    for (const [key, stream] of this.streams) if (matches(stream.target)) {
      this.streams.delete(key);
      this.#refuse(stream.items);
      if (stream.sending) this.#refuse(stream.sending);
      const chat = this.chats.get(stream.target.chat);
      if (chat) chat.keys = chat.keys.filter(item => item !== key);
    }
  }

  pending() { let chars = 0; for (const stream of this.streams.values()) chars += stream.chars; return chars; }

  // A single synthesizer submits one voice at a time. Reserve the next
  // free send interval, giving text priority even during synthesis.
  voiceSlot(target, signal) {
    if (this.closed || signal.aborted) return Promise.resolve(false);
    const chat = this.#chat(target.chat);
    return new Promise(resolve => {
      const cancel = () => finish(false);
      const finish = ok => {
        signal.removeEventListener('abort', cancel);
        chat.voice = null;
        resolve(ok);
      };
      chat.voice = { private: target.private, finish };
      signal.addEventListener('abort', cancel, { once: true });
      this.#schedule(target.chat);
    });
  }

  close() {
    this.closed = true;
    for (const chat of this.chats.values()) { clearTimeout(chat.timer); chat.voice?.finish(false); }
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
    if (this.closed || !chat || chat.busy || chat.timer || (!chat.voice && !chat.keys.some(key => this.streams.get(key)?.items.length))) return;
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
    if (!stream) {
      if (chat.voice) {
        chat.nextAt = Date.now() + (chat.voice.private ? this.privateIntervalMs : this.groupIntervalMs);
        chat.voice.finish(true);
      }
      return;
    }
    const mark = stream.dropped ? t(this.language(), 'bot.event.dropped', { count: stream.dropped }) : null;
    const taken = [stream.items.shift()];
    if (!taken[0].alone) {
      let length = taken[0].text.length + (mark ? mark.length + 1 : 0);
      while (stream.items.length && !stream.items[0].alone && length + 1 + stream.items[0].text.length <= this.maxBlock) {
        length += 1 + stream.items[0].text.length; taken.push(stream.items.shift());
      }
    }
    const size = taken.reduce((sum, item) => sum + item.text.length, 0);
    stream.chars -= size;
    const interval = stream.target.private ? this.privateIntervalMs : this.groupIntervalMs;
    chat.busy = true;
    const destination = stream.target;
    stream.sending = taken;
    const block = () => {
      const items = stream.sending;
      if (this.closed || !items?.length || this.streams.get(key) !== stream) return null;
      return {
        text: [mark && !items[0].alone ? mark : null, ...items.map(item => item.text)].filter(Boolean).join('\n'),
        ...(items[0].expected && {expected:items[0].expected}),
        quiet: items.every(item => item.quiet), extra: items[0].alone ? items[0].extra : null,
      };
    };
    try {
      const { text, ...how } = block();
      // Topic creation can take seconds. Let the sender recheck the block
      // just before sendMessage if forwarding changed in the meantime.
      const result = await this.send(destination, text, how, block);
      if (result === false) return this.#refuse(stream.sending);
      if (mark && !taken[0].alone) stream.dropped = 0;
      this.sent += 1; chat.wait = this.retryMs; chat.nextAt = Date.now() + interval;
      if (!this.closed && this.streams.get(key) === stream) for (const { receipt } of stream.sending) {
        if (receipt && --receipt.remaining === 0) {
          try { receipt.onSent?.(result); } catch { /* A voice failure must never replay sent text. */ }
        }
      }
    } catch (error) {
      const again = ['rate', 'network', 'server', 'conflict', 'unauthorized'].includes(error?.kind);
      if (again && !this.closed && this.streams.get(key) === stream) {
        stream.items.unshift(...stream.sending);
        for (const item of stream.sending) stream.chars += item.text.length;
        this.#bound(stream);
        const pause = error.kind === 'rate' ? (error.retryAfter ?? 5) * 1000 + 300 : chat.wait;
        if (error.kind !== 'rate') chat.wait = Math.min(chat.wait * 2, this.maxRetryMs);
        chat.nextAt = Date.now() + pause;
      } else {
        this.dropped += size; chat.nextAt = Date.now() + interval;
        if (this.closed || this.streams.get(key) !== stream) return;
        this.#refuse(stream.sending);
        try { this.onProblem(destination, error); } catch { /* the listener's trouble is not ours */ }
      }
    } finally {
      stream.sending = null;
      chat.busy = false;
      if (this.streams.get(key) === stream && !stream.items.length && !stream.dropped) this.streams.delete(key);
      this.#schedule(id);
    }
  }
}
