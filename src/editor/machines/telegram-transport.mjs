// Telegram carrier of machine-bridge frames (overview: docs/architecture.md). It moves opaque
// frames between bots and knows nothing of conversations, sessions or models. It shares the one poller of
// the Telegram bridge as its peerHandler; it never calls getUpdates itself.
//
//   const transport = createTelegramTransport({ knownBot, acceptsHello, onFrame, onProblem, isActive })
//   createTelegramBridge({ …, peerHandler: transport })
//   await transport.send({ botId, username }, frame, { signal })  → { via: 'text' | 'document', messageId }
//     rejects at once while the transport is stopped; onStop cancels every send of its session, waiting or uploading
//   transport.status()
//
//   knownBot(botId)        → pairId | null   a bot of a ready pair, or of a pair waiting for its ready frame
//   acceptsHello(pairId)   → boolean          an unknown bot may send only a small hello for an open invitation
//   onFrame({ bytes, botId, pairId, via })   async; checks MAC and content itself. A throw is reported, not retried
//   onProblem({ code, botId, pairId, detail, detailI18n? })   codes: forwarded, malformed, unknown-bot, overflow, offline, too-large, download, handler
//     detail is canonical Russian; detailI18n is its catalog descriptor when the text is the program's own
//
// Incoming. Only a message of a bot in its private chat with us, not forwarded, not via another bot, with an
// ACB1 text or an ACB1 document. Sizes and the sender are checked before anything is downloaded; documents
// only from known bots. At most `pendingPerPair` frames wait per pair, one document downloads at a time, and
// nothing is kept on disk: a dropped frame has no ACK, so its source sends it again.
// Outgoing. A frame goes as text when it fits, otherwise as a document; at most one frame a second per
// neighbour, and after 429 not before Telegram's retry_after. Errors go to the caller, who decides on repeats.
// A stop of the poller cancels the sends of that session, so closing the service never waits for an upload.
import { TelegramError, telegramError } from '../telegram/bot-api.mjs';
import { programError, programField } from '../layout.mjs';
import { FRAME_MAX, DOCUMENT_CAPTION, TEXT_PREFIX, toText, fromText, peekFrame, documentName, packetIdOfDocument } from './wire.mjs';

const DOWNLOAD_CAP = 20 * 1024 * 1024;

export function createTelegramTransport({ knownBot, acceptsHello = () => false, onFrame, onProblem = () => {}, isActive = () => true, limits = {} } = {}) {
  if (typeof knownBot !== 'function' || typeof onFrame !== 'function') throw new Error('the transport needs knownBot and onFrame');
  const pendingPerPair = limits.pendingPerPair ?? 20;
  const pendingUnknown = limits.pendingUnknown ?? 20;
  const spacingMs = limits.spacingMs ?? 1000;
  const downloadTimeoutMs = limits.downloadTimeoutMs ?? 120000;
  const uploadTimeoutMs = limits.uploadTimeoutMs ?? 300000;
  const maxFrame = Math.min(limits.maxFrame ?? FRAME_MAX, DOWNLOAD_CAP);

  let api = null, bot = null, stop = null;
  const queues = new Map();          // key (pairId, or `hello:<botId>`) → { jobs: [], running }
  let downloads = Promise.resolve(); // one document at a time
  let downloading = 0;
  const pace = new Map();            // botId → { chain, next }: when the next frame may go
  const counters = { received: 0, delivered: 0, dropped: 0, sent: 0, documents: 0 };

  // A cause cut to the limit of the problem keeps no descriptor: a translation would bring back what was cut.
  const causeOf = error => { const whole = String(error?.message ?? error); return { detail: whole.slice(0, 200), detailI18n: whole.length <= 200 ? error?.i18n : null }; };
  const report = (code, { botId = null, pairId = null, detail = null, detailI18n = null } = {}) => {
    counters.dropped += code === 'handler' ? 0 : 1;
    try { onProblem({ code, botId, pairId, detail, ...(detailI18n ? { detailI18n } : {}) }); } catch { /* the listener's own failure */ }
  };
  const forwarded = message => Boolean(message.forward_origin || message.forward_from || message.forward_from_chat || message.forward_date
    || message.forward_sender_name || message.is_automatic_forward || message.via_bot || message.sender_chat);

  // ---- peerHandler of the Telegram bridge ---------------------------------------------------------

  function active() { try { return Boolean(isActive()); } catch { return false; } }

  function onReady({ api: client, bot: me, signal = null } = {}) {
    api = client; bot = me ? { ...me } : null;
    stop = new AbortController();
    if (signal) { if (signal.aborted) stop.abort(); else signal.addEventListener('abort', () => stop?.abort(), { once: true }); }
  }

  function onStop() {
    stop?.abort();
    for (const queue of queues.values()) { counters.dropped += queue.jobs.length; queue.jobs.length = 0; }
    queues.clear();
    api = null; bot = null; stop = null;
  }

  /** True when the message is a bridge frame (taken or dropped here); false leaves it to the owner filter. */
  function handleUpdate(message, { api: client = api } = {}) {
    const text = typeof message?.text === 'string' && message.text.startsWith(TEXT_PREFIX) ? message.text : null;
    const document = message?.document && (message.caption === DOCUMENT_CAPTION || packetIdOfDocument(message.document.file_name)) ? message.document : null;
    if (!text && !document) return false;
    counters.received += 1;
    const botId = message.from?.id;
    if (message.from?.is_bot !== true || message.chat?.type !== 'private' || message.chat.id !== botId || !Number.isSafeInteger(botId)) {
      report('malformed', { botId: Number.isSafeInteger(botId) ? botId : null, ...programField('detail', 'service.machines.transport.notBotChat') }); return true;
    }
    if (forwarded(message)) { report('forwarded', { botId, ...programField('detail', 'service.machines.transport.forwarded') }); return true; }
    if (!client) { report('offline', { botId, ...programField('detail', 'service.machines.transport.notStarted') }); return true; }
    const pairId = knownBot(botId);

    if (text) {
      const bytes = fromText(text);
      let header = null;
      try { if (bytes) header = peekFrame(bytes); } catch { /* reported below */ }
      if (!header) { report('malformed', { botId, pairId, ...programField('detail', 'service.machines.transport.notFrameText') }); return true; }
      if (!pairId && !(header.kind === 'hello' && acceptsHello(header.pairId))) { report('unknown-bot', { botId, ...programField('detail', 'service.machines.transport.unknownBot') }); return true; }
      enqueue(pairId ?? `hello:${botId}`, { botId, pairId, via: 'text', bytes }, !pairId);
      return true;
    }

    // A document: only from a known bot, only our name and caption, only a size the frame can have.
    if (!pairId) { report('unknown-bot', { botId, ...programField('detail', 'service.machines.transport.unknownBotFile') }); return true; }
    const packetId = packetIdOfDocument(document.file_name);
    if (message.caption !== DOCUMENT_CAPTION || !packetId || typeof document.file_id !== 'string') {
      report('malformed', { botId, pairId, ...programField('detail', 'service.machines.transport.notFrameDocument') }); return true;
    }
    if (!Number.isSafeInteger(document.file_size) || document.file_size <= 0 || document.file_size > maxFrame) {
      report('too-large', { botId, pairId, ...programField('detail', 'service.machines.transport.documentSize') }); return true;
    }
    enqueue(pairId, { botId, pairId, via: 'document', fileId: document.file_id, size: document.file_size, packetId, client }, false);
    return true;
  }

  function enqueue(key, job, unknown) {
    const waiting = [...queues.entries()].filter(([name]) => name.startsWith('hello:')).reduce((sum, [, queue]) => sum + queue.jobs.length + (queue.running ? 1 : 0), 0);
    let queue = queues.get(key);
    const size = queue ? queue.jobs.length + (queue.running ? 1 : 0) : 0;
    if (size >= pendingPerPair || (unknown && waiting >= pendingUnknown)) { report('overflow', { botId: job.botId, pairId: job.pairId, ...programField('detail', 'service.machines.transport.queueFull') }); return; }
    if (!queue) queues.set(key, queue = { jobs: [], running: false });
    queue.jobs.push(job);
    if (!queue.running) void drain(key, queue);
  }

  /** Frames of one neighbour are handed over in the order they came, a document included. */
  async function drain(key, queue) {
    queue.running = true;
    try {
      while (queue.jobs.length) {
        const job = queue.jobs.shift();
        const bytes = job.via === 'document' ? await fetchDocument(job) : job.bytes;
        if (!bytes || queues.get(key) !== queue) continue;
        try { await onFrame({ bytes, botId: job.botId, pairId: job.pairId, via: job.via }); counters.delivered += 1; }
        catch (error) { report('handler', { botId: job.botId, pairId: job.pairId, ...causeOf(error) }); }
      }
    } finally {
      queue.running = false;
      if (queues.get(key) === queue && !queue.jobs.length) queues.delete(key);
    }
  }

  function fetchDocument(job) {
    const signal = stop?.signal ?? null;
    const run = downloads.then(async () => {
      if (!signal || signal.aborted) return null;
      downloading += 1;
      try {
        const bytes = await job.client.downloadFile(job.fileId, { maxBytes: Math.min(job.size, maxFrame), timeoutMs: downloadTimeoutMs, signal });
        if (bytes.length !== job.size) throw programError('service.machines.transport.downloadSize');
        const header = peekFrame(bytes);
        if (header.packetId !== job.packetId) throw programError('service.machines.transport.documentName');
        counters.documents += 1;
        return bytes;
      } catch (error) {
        if (!signal.aborted) report(error instanceof TelegramError && error.kind === 'size' ? 'too-large' : 'download',
          { botId: job.botId, pairId: job.pairId, ...(error instanceof TelegramError ? { detail: `Telegram: ${error.kind}` } : causeOf(error)) });
        return null;
      } finally { downloading -= 1; }
    });
    downloads = run.catch(() => null);
    return run;
  }

  // ---- outgoing -----------------------------------------------------------------------------------

  /** A send belongs to the session it was made in: onStop cancels its wait, its upload and its turn in the queue. */
  function send(peer, frame, { signal: caller = null } = {}) {
    if (!Number.isSafeInteger(peer?.botId) || typeof peer.username !== 'string' || !/^[A-Za-z0-9_]{5,32}$/.test(peer.username))
      return Promise.reject(telegramError('rejected', 'errors.machines.peerNoBotName'));
    let header;
    try { header = peekFrame(frame); } catch (error) { return Promise.reject(error); }
    const session = stop;
    if (!session || !api) return Promise.reject(telegramError('network', 'errors.machines.linkNotRunning'));
    const signal = caller ? AbortSignal.any([session.signal, caller]) : session.signal;
    const slot = pace.get(peer.botId) ?? { chain: Promise.resolve(), next: 0 };
    pace.set(peer.botId, slot);
    const run = slot.chain.then(async () => {
      const client = api;
      if (stop !== session || !client) throw telegramError('network', 'errors.machines.sendStopped');
      if (signal.aborted) throw telegramError('network', 'errors.machines.sendCancelled');
      const wait = slot.next - Date.now();
      if (wait > 0) await delay(wait, signal);
      if (signal.aborted) throw telegramError('network', session.signal.aborted ? 'errors.machines.sendStopped' : 'errors.machines.sendCancelled');
      const chat = `@${peer.username}`;
      const text = toText(frame);
      try {
        const sent = text
          ? await client.call('sendMessage', { chat_id: chat, text }, { signal })
          : await client.sendDocument({ chat_id: chat, caption: DOCUMENT_CAPTION }, { name: documentName(header.packetId), bytes: frame }, { signal, timeoutMs: uploadTimeoutMs });
        counters.sent += 1;
        return { via: text ? 'text' : 'document', messageId: Number.isSafeInteger(sent?.message_id) ? sent.message_id : null };
      } catch (error) {
        if (error?.kind === 'rate') slot.next = Math.max(slot.next, Date.now() + (error.retryAfter ?? 5) * 1000);
        throw error;
      } finally { slot.next = Math.max(slot.next, Date.now() + spacingMs); }
    });
    slot.chain = run.catch(() => {});
    return run;
  }

  function status() {
    let pending = 0;
    for (const queue of queues.values()) pending += queue.jobs.length + (queue.running ? 1 : 0);
    return { online: Boolean(api), bot: bot ? { ...bot } : null, pending, downloading, counters: { ...counters } };
  }

  /** For tests: resolves when no frame waits to be handed over. */
  async function settled() { while ([...queues.values()].some(queue => queue.running || queue.jobs.length)) await new Promise(resolve => setTimeout(resolve, 5)); }

  return { active, onReady, onStop, handleUpdate, send, status, settled };
}

function delay(ms, signal) {
  return new Promise(resolve => {
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener?.('abort', done); resolve(); }
    signal?.addEventListener?.('abort', done, { once: true });
  });
}
