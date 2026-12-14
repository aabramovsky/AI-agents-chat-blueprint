// Client of the Telegram Bot API: plain HTTPS with JSON, long polling, no listening port.
//
// The Bot API puts the bot token into the request address. So nothing here may put the address into an
// error, and nothing here logs a request. An error says the method and Telegram's own description only.
//
//   const api = createBotApi({ token });
//   await api.call('getMe')                          → the `result` of the answer
//   await api.call('getUpdates', { timeout: 25 }, { timeoutMs: 35000, signal })
//   await api.sendDocument({ chat_id, caption }, { name, bytes }, { timeoutMs, signal })   multipart upload
//
// Errors are TelegramError with `kind`:
//   unauthorized  the token is not accepted (401, 404)
//   conflict      another program polls this bot (409)
//   rate          too many requests; `retryAfter` seconds (429)
//   rejected      Telegram refused this request (other 4xx); `description` says why
//   server        Telegram failed (5xx) or answered something that is not its JSON
//   network       no answer: offline, timeout, aborted

import { programText } from '../layout.mjs';

export const TOKEN_RE = /^\d{3,20}:[A-Za-z0-9_-]{20,}$/;

export class TelegramError extends Error {
  constructor(kind, message, { method = null, code = null, retryAfter = null, description = null, i18n = null } = {}) {
    super(message);
    this.name = 'TelegramError'; this.kind = kind; this.method = method; this.code = code;
    this.retryAfter = retryAfter; this.description = description;
    if (i18n) this.i18n = i18n;
  }
}
/** A TelegramError of this program: canonical Russian message and its catalog descriptor. Telegram's own words stay in params. */
export function telegramError(kind, key, params = {}, extra = {}) {
  const { text, i18n } = programText(key, params);
  return new TelegramError(kind, text, { ...extra, i18n });
}

const KIND = code => code === 401 || code === 404 ? 'unauthorized' : code === 409 ? 'conflict' : code === 429 ? 'rate'
  : code >= 500 ? 'server' : 'rejected';

export function createBotApi({ token, apiBase = 'https://api.telegram.org', fetch: fetchImpl = globalThis.fetch } = {}) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw telegramError('unauthorized', 'errors.telegram.notToken');
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available in this runtime');
  const root = String(apiBase).replace(/\/+$/, '');
  const base = `${root}/bot${token}/`;
  const clean = text => String(text ?? '').split(token).join('[token]');

  const call = (method, params = {}, options = {}) =>
    request(method, { headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) }, options);

  /**
   * sendDocument with the file in a multipart body. `file`: { name, bytes, type }. Other parameters are sent as
   * form fields, objects as JSON. Errors are the same as those of call(); the bytes are never reported.
   */
  async function upload(method, field, params = {}, { name, bytes, type = 'application/octet-stream' } = {}, { timeoutMs = 120000, signal = null } = {}) {
    if (typeof name !== 'string' || !name || !(bytes instanceof Uint8Array)) throw new Error(method + ' needs a file name and bytes');
    const form = new FormData();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;
      form.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
    }
    form.append(field, new Blob([bytes], { type }), name);
    return request(method, { body: form }, { timeoutMs, signal });
  }
  const sendDocument = (params, file, options) => upload('sendDocument', 'document', params, file, options);
  const sendVoice = (params, bytes, options) => upload('sendVoice', 'voice', params,
    { name: 'reply.ogg', bytes, type: 'audio/ogg' }, options);

  async function request(method, init, { timeoutMs = 20000, signal = null } = {}) {
    if (!/^[A-Za-z]+$/.test(method)) throw new Error('invalid Bot API method name');
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, timeoutMs);
    if (signal) { if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true }); }
    let response, body;
    try {
      response = await fetchImpl(base + method, { method: 'POST', ...init, signal: controller.signal });
      body = await response.text();
    } catch (error) {
      // The cause of a failed fetch names the host at most; the address with the token is never copied.
      const code = error?.cause?.code ?? error?.code ?? null;
      if (signal?.aborted) throw telegramError('network', 'errors.telegram.unreachableStopped', { method }, { method });
      if (controller.signal.aborted) throw telegramError('network', 'errors.telegram.unreachableTimeout', { method }, { method });
      if (code == null) throw telegramError('network', 'errors.telegram.unreachableOffline', { method }, { method });
      throw telegramError('network', 'errors.telegram.unreachable', { method, detail: clean(code) }, { method });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', abort);
    }
    let answer = null;
    try { answer = JSON.parse(body); } catch { /* not JSON: reported below */ }
    if (answer?.ok === true) return answer.result;
    const code = Number.isInteger(answer?.error_code) ? answer.error_code : response.status;
    const description = clean(answer?.description ?? `HTTP ${response.status}`).slice(0, 300);
    const retryAfter = Number.isFinite(answer?.parameters?.retry_after) ? answer.parameters.retry_after : null;
    throw telegramError(answer ? KIND(code) : 'server', 'errors.telegram.refused', { method, description }, { method, code, retryAfter, description });
  }

  async function downloadFile(fileId, { maxBytes = 20 * 1024 * 1024, timeoutMs = 60000, signal = null } = {}) {
    const deadline = Date.now() + timeoutMs;
    if (typeof fileId !== 'string' || !fileId.length || fileId.length > 4096)
      throw telegramError('rejected', 'errors.telegram.noAudioId', {}, { method: 'getFile' });
    const info = await call('getFile', { file_id: fileId }, { timeoutMs, signal });
    const parts = typeof info?.file_path === 'string' ? info.file_path.split('/') : [];
    if (!parts.length || parts.some(part => !part || part === '.' || part === '..' || !/^[A-Za-z0-9_.-]+$/.test(part)))
      throw telegramError('server', 'errors.telegram.badAudioPath', {}, { method: 'getFile' });
    if (Number.isFinite(info.file_size) && info.file_size > maxBytes)
      throw telegramError('size', 'errors.telegram.voiceTooLarge', {}, { method: 'getFile' });
    const controller = new AbortController(), abort = () => controller.abort();
    const timer = setTimeout(abort, Math.max(0, deadline - Date.now()));
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
    try {
      const response = await fetchImpl(`${root}/file/bot${token}/${parts.map(encodeURIComponent).join('/')}`, { signal: controller.signal, redirect: 'error' });
      if (!response.ok || !response.body) throw telegramError('rejected', 'errors.telegram.noAudioFile', {}, { method: 'getFile' });
      if (Number(response.headers.get('content-length')) > maxBytes) throw telegramError('size', 'errors.telegram.voiceTooLarge', {}, { method: 'getFile' });
      const chunks = []; let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > maxBytes) throw telegramError('size', 'errors.telegram.voiceTooLarge', {}, { method: 'getFile' });
        chunks.push(Buffer.from(chunk));
      }
      if (!size) throw telegramError('rejected', 'errors.telegram.emptyAudio', {}, { method: 'getFile' });
      return Buffer.concat(chunks, size);
    } catch (cause) {
      if (cause instanceof TelegramError) throw cause;
      throw telegramError('network', signal?.aborted ? 'errors.telegram.downloadCancelled' : 'errors.telegram.downloadTimeout', {}, { method: 'getFile' });
    } finally { controller.abort(); clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }

  return { call, sendDocument, sendVoice, downloadFile };
}
