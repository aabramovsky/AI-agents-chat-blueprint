// Adapted from the owner's codex-harness-tools/git_connector/codex.mjs.
// The private Desktop bridge is optional; local credentials never enter store.git.
import net from 'node:net';
import { randomUUID } from 'node:crypto';

export class DeliveryError extends Error {
  constructor(message, delivery) { super(message); this.delivery = delivery; }
}

// Private desktop app-tools transport; not the public App Server protocol.
export function request(pipe, method, params, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    if (!pipe) return reject(new DeliveryError('No Codex pipe configured; run connect from Codex.', 'not_sent'));
    const id = randomUUID();
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    if (body.length > 8 * 1024 * 1024) return reject(new DeliveryError('Frame too large', 'not_sent'));
    const frame = Buffer.alloc(body.length + 4);
    frame.writeUInt32LE(body.length); body.copy(frame, 4);
    let buffer = Buffer.alloc(0), sent = false, done = false;
    const socket = net.createConnection(pipe);
    const finish = (error, value) => {
      if (done) return;
      done = true; clearTimeout(timer); socket.destroy();
      error ? reject(error) : resolve(value);
    };
    const uncertain = message => new DeliveryError(message, sent ? 'unknown' : 'not_sent');
    const timer = setTimeout(() => finish(uncertain('Codex bridge timeout')), timeoutMs);
    socket.on('error', error => finish(uncertain(error.message)));
    socket.on('close', () => finish(uncertain('Codex bridge closed')));
    socket.on('connect', () => { sent = true; socket.write(frame); });
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = buffer.readUInt32LE(0);
        if (length > 8 * 1024 * 1024) return finish(uncertain('Response too large'));
        if (buffer.length < length + 4) return;
        let response;
        try { response = JSON.parse(buffer.subarray(4, length + 4).toString('utf8')); }
        catch { return finish(uncertain('Invalid response')); }
        buffer = buffer.subarray(length + 4);
        if (response.id !== id) continue;
        if (response.error) return finish(new DeliveryError(response.error.message, 'unknown'));
        return finish(null, response.result);
      }
    });
  });
}

export async function checkConnection(pipe) {
  const catalog = await request(pipe, 'tools/list', { threadStartKind: 'all' });
  if (!catalog.tools?.some(t => t.namespace === 'codex_app' && t.name === 'send_message_to_thread')) {
    throw new Error('This Codex app does not expose send_message_to_thread.');
  }
}

export async function send(binding, prompt) {
  const result = await request(binding.pipe, 'tools/call', {
    namespace: 'codex_app', tool: 'send_message_to_thread', callerSource: 'codex',
    threadId: binding.callerThreadId,
    callId: `git-connector-${randomUUID()}`, turnId: `git-connector-${randomUUID()}`,
    arguments: { threadId: binding.threadId, prompt },
  }, 45_000);
  if (result?.success === false) throw new DeliveryError(JSON.stringify(result.contentItems), 'rejected');
  if (result?.success !== true) throw new DeliveryError('Unexpected Codex response', 'unknown');
  return result;
}
