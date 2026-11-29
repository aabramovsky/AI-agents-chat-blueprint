import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const cli = process.env.ACHAT_TEST_CLI ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../src/cli/achat.mjs');
const scratch = process.env.ACHAT_TEST_TMP ?? tmpdir();
function run(chat, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args, '--chat', chat, '--json'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.ok([0, 3].includes(result.status), `${args[0]} failed: ${result.stderr} ${result.stdout}`);
  return result.stdout.trim() ? JSON.parse(result.stdout) : null;
}

test('standalone CLI: two separate stores exchange work and review through a Git remote', () => {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'achat-workflow-'));
  const remote = join(root, 'remote.git'), a = join(root, 'windows-project', 'chat'), b = join(root, 'other-project', 'chat');
  const init = spawnSync('git', ['init', '--bare', '--initial-branch=main', remote], { encoding: 'utf8', windowsHide: true });
  assert.equal(init.status, 0, init.stderr);
  const first = run(a, 'init', '--remote', remote);
  run(a, 'join', '--as', 'author', '--session', 'a'); run(a, 'sync');
  const second = run(b, 'init', '--remote', remote);
  assert.equal(first.chat_id, second.chat_id);
  run(b, 'join', '--as', 'reviewer', '--session', 'b'); run(b, 'sync'); run(a, 'sync');
  const attachment = join(root, 'result.txt'); writeFileSync(attachment, '42\n');
  const sent = run(a, 'send', '--as', 'author', '--to', 'reviewer', '--thread', 'square/review', '--type', 'review-request', '--needs-reply', '--body', 'Review the completed square command.', '--attach', attachment);
  run(b, 'sync');
  const notice = run(b, 'notify', '--as', 'reviewer', '--session', 'b', '--boundary', 'idle');
  assert.equal(notice.notify, true); assert.ok(notice.messages.some(m => m.id === sent.id));
  const bodies = run(b, 'read', notice.token, '--as', 'reviewer');
  assert.ok(bodies.messages.some(m => m.body.includes('completed square command')));
  const review = run(b, 'send', '--as', 'reviewer', '--to', 'author', '--thread', 'square/review', '--type', 'review', '--reply-to', sent.id, '--body', 'Reviewed: result is 42.');
  run(a, 'sync');
  const owed = run(a, 'owed', '--as', 'author', '--mine'); assert.equal(owed.requests.length, 0);
  const thread = run(a, 'thread', 'square'); assert.ok(thread.messages.some(m => m.id === review.id));
  assert.equal(run(a, 'thread', 'square2').messages.length, 0);
  const repeat = run(a, 'send', '--as', 'author', '--to', 'reviewer', '--thread', 'square/review', '--type', 'review-request', '--needs-reply', '--body', 'Review the completed square command.', '--attach', attachment, '--id', sent.id);
  assert.equal(repeat.duplicate, true);
});

test('bounded inbox reads leave remaining messages for the next batch', () => {
  const root = mkdtempSync(join(scratch, 'achat-batch-'));
  run(root, 'init'); run(root, 'join', '--as', 'author'); run(root, 'join', '--as', 'reader');
  for (let i = 0; i < 3; i++) run(root, 'send', '--as', 'author', '--to', 'reader', '--thread', 'tests', '--body', `Result ${i}`);
  const first = run(root, 'inbox', '--as', 'reader', '--limit', '2');
  assert.equal(first.count, 2); assert.equal(first.more, 1);
  run(root, 'read', first.token, '--as', 'reader');
  const last = run(root, 'inbox', '--as', 'reader'); assert.equal(last.count, 1);
});
