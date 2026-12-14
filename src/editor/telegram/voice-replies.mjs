import { voiceFor } from '../speech/replies.mjs';

// The last finished answer and its sendMessage receipt can arrive in either
// order relative to turn-completed. Never speak progress, tools or failed turns.
export function createVoiceReplies({ speech, api, outbox, current, report }) {
  const candidates = new Map();
  const pending = new Set();
  let closed = false, tail = Promise.resolve();

  function schedule(job) {
    if (closed || !job.ok || !job.receipt || !current(job)) return;
    if (pending.size >= 4) { report('busy'); return; }
    job.controller = new AbortController();
    pending.add(job);
    const { signal } = job.controller;
    const valid = () => !closed && !signal.aborted && current(job);
    tail = tail.then(async () => {
      if (!valid()) return;
      const bytes = await speech.render(job.text, { signal, voice: voiceFor(job) });
      if (!bytes || !valid() || !await outbox.voiceSlot(job.target, signal) || !valid()) return;
      const { messageId, threadId } = job.receipt;
      await api.sendVoice({
        chat_id: job.target.telegramChatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        reply_parameters: { message_id: messageId }, disable_notification: true,
      }, bytes, { signal, timeoutMs: 30000 });
    }).catch(() => { if (valid()) report('failed'); }).finally(() => pending.delete(job));
  }

  function cancel(matches) {
    for (const [key, job] of candidates) if (matches(job)) candidates.delete(key);
    for (const job of pending) if (matches(job)) job.controller.abort();
  }

  return {
    track({ chatId, agentId, data }, target, revision) {
      if (closed || data.channel !== 'answer' || !data.done || !data.text?.trim()) return null;
      const job = { chatId, agentId, target, revision, text: data.text };
      candidates.set(target.key, job);
      return receipt => {
        if (closed || !Number.isSafeInteger(receipt?.messageId)) return;
        job.receipt = receipt;
        schedule(job);
      };
    },
    event({ chatId, agentId, type, data }) {
      if (type !== 'turn-completed' && type !== 'turn-started' &&
          !(type === 'session' && ['failed', 'stopped'].includes(data.state))) return;
      for (const [key, job] of candidates) {
        if (job.chatId !== chatId || job.agentId !== agentId) continue;
        candidates.delete(key);
        if (type === 'turn-completed' && data.outcome === 'ok') {
          job.ok = true;
          schedule(job);
        }
      }
    },
    cancel,
    close() { closed = true; cancel(() => true); return tail; },
  };
}
