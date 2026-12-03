import { spawn } from 'node:child_process';
import { cleanEnv } from './common.mjs';
import { queueCommand } from './codex-runtime.mjs';

export class QueueError extends Error {
  constructor(message, outcome) { super(message); this.outcome = outcome; }
}
// Uses the exact CLI selected and capability-checked at connect time.
// A receipt means queued, not read by the model. The caller decides whether an
// ambiguous signal can be retried; message bodies are never retried ambiguously.
export function enqueue(binding, text, { timeout = 20000, spawnProcess = spawn } = {}) {
  return new Promise((resolve, reject) => {
    if (!binding.cli) return reject(new QueueError('No queue-capable Codex CLI binding; reconnect from the receiving session', 'not_sent'));
    const env = cleanEnv();
    if (binding.codexHome) env.CODEX_HOME = binding.codexHome;
    let child;
    const [file, args] = queueCommand(binding.cli, ['queue', '--thread', binding.threadId, '--message', text]);
    try { child = spawnProcess(file, args, {
      env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    }); } catch (error) { return reject(new QueueError(error.message, 'not_sent')); }
    let stdout = '', stderr = '', settled = false;
    const finish = (error, result) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(result); };
    const timer = setTimeout(() => { child.kill(); finish(new QueueError('Queue command timed out; delivery may have happened', 'unknown')); }, timeout);
    child.stdout.on('data', data => { stdout += data; if (stdout.length > 65536) { child.kill(); finish(new QueueError('Queue output exceeded limit', 'unknown')); } });
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-65536); });
    child.on('error', error => finish(new QueueError(error.message, 'not_sent')));
    child.on('close', code => {
      const match = /Queued message ([0-9a-f-]{36})/i.exec(stdout);
      if (code === 0 && match) finish(null, { state: 'queued', queueId: match[1], warning: stderr.trim() || null });
      else finish(new QueueError(`Queue command did not confirm enqueue (exit ${code}): ${stderr.trim().slice(0, 500)}`, 'unknown'));
    });
  });
}
