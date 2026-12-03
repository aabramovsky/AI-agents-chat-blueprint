import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initChat, openChat, join as joinChat, send, statusOf } from '../../src/core/chat.mjs';
import { notify, markInline } from '../../src/core/delivery.mjs';
import { connect, resume } from '../../src/adapters/cli.mjs';
import { installHooks, hook } from '../../src/adapters/hooks.mjs';
import { installProjectInstructions, currentSession } from '../../src/adapters/recovery.mjs';
import { local, load, save } from '../../src/adapters/common.mjs';

const base = process.env.ACHAT_TEST_TMP ?? tmpdir();
function fixture() {
  mkdirSync(base, { recursive: true });
  const project = mkdtempSync(join(base, 'achat-recovery-'));
  const root = join(project, 'chat'), ctx = initChat(root);
  joinChat(ctx, { me: 'coordinator', session: 'coordinator' });
  return { project, root, ctx: openChat(root) };
}
const claude = session => ({ env: { CLAUDE_CODE_SESSION_ID: session } });

test('late participant joins with its assigned role, preserving history and existing sessions', async () => {
  const { root, project, ctx } = fixture();
  await connect({ chat: root, as: 'alice', harness: 'claude' }, claude('alice-session'));
  send(ctx, { me: 'coordinator', to: ['alice'], thread: 'square/tests', type: 'question', needsReply: true, body: 'Existing work' });
  const role = join(project, 'tester.md'); writeFileSync(role, 'Test the square command and report results.');
  const introduced = await connect({ chat: root, as: 'tester', harness: 'claude', 'role-file': role }, claude('new-session'));
  assert.match(introduced.context.role, /Test the square/);
  assert.equal(introduced.context.unread, 0, 'old history is not replayed as new messages');
  assert.equal(ctx.state.participant('alice').session.sid, 'alice-session');
  send(ctx, { me: 'coordinator', to: ['tester'], thread: 'square/tests', type: 'question', needsReply: true, body: 'Test the latest result.' });
  const notice = notify(ctx, { me: 'tester', session: 'new-session', boundary: 'idle', inlineChars: 3000 });
  assert.equal(notice.inline, true); assert.match(notice.text, /Test the latest result/);
});

test('Claude SessionEnd and resumed SessionStart retain role and read marks', async () => {
  const { root, project, ctx } = fixture();
  const role = join(project, 'role.md'); writeFileSync(role, 'Reviewer of completed work');
  await connect({ chat: root, as: 'alice', harness: 'claude', 'role-file': role }, claude('original'));
  installHooks(root, 'alice', project);
  const sent = send(ctx, { me: 'coordinator', to: ['alice'], thread: 'review', type: 'question', needsReply: true, body: 'Review this' });
  const notice = notify(ctx, { me: 'alice', session: 'original', inlineChars: 3000 });
  markInline(ctx, { me: 'alice', token: notice.token, session: 'original' });
  hook(root, 'alice', { session_id: 'original', hook_event_name: 'UserPromptSubmit' });
  hook(root, 'alice', { session_id: 'original', hook_event_name: 'SessionEnd' });
  assert.equal(ctx.state.participant('alice').session, null);
  assert.ok(load(join(local(root, 'alice'), 'binding.json')).endedAt);
  assert.equal(existsSync(join(local(root, 'alice'), 'busy')), false);
  const output = hook(root, 'alice', { session_id: 'original', hook_event_name: 'SessionStart', source: 'resume' });
  assert.match(output.hookSpecificOutput.additionalContext, /Reviewer of completed work/);
  assert.match(output.hookSpecificOutput.additionalContext, /--inline-chars 3000/);
  assert.equal(ctx.state.participant('alice').session.sid, 'original');
  assert.ok(ctx.state.participant('alice').read[sent.id]);
  assert.equal(statusOf(ctx, 'alice').owed_by_me, 1, 'reading a request does not claim completion');
  assert.equal(hook(root, 'alice', { session_id: 'original', hook_event_name: 'SessionStart', source: 'compact' }), null);
  const restored = await resume({ chat: root }, claude('original'));
  assert.equal(restored.resumed, true);
  assert.match(restored.context.role, /Reviewer/);
});

test('new Claude session gets one hint and cannot take a working participant', async () => {
  const { root, project, ctx } = fixture();
  for (const id of ['alice', 'bob']) {
    await connect({ chat: root, as: id, harness: 'claude' }, claude(`${id}-session`));
    installHooks(root, id, project);
  }
  const event = { session_id: 'late-new-session', hook_event_name: 'SessionStart', source: 'startup' };
  const hints = ['alice', 'bob'].map(id => hook(root, id, event)).filter(Boolean);
  assert.equal(hints.length, 1); assert.match(hints[0].hookSpecificOutput.additionalContext, /свободный id/);
  assert.equal(ctx.state.participant('alice').session.sid, 'alice-session');
  assert.equal(ctx.state.participant('bob').session.sid, 'bob-session');
  assert.equal((await resume({ chat: root }, claude('late-new-session'))).resumed, false);
  await assert.rejects(resume({ chat: root, as: 'alice' }, claude('late-new-session')), /different session/i);
  hook(root, 'alice', { session_id: 'alien', hook_event_name: 'SessionEnd' });
  assert.equal(ctx.state.participant('alice').session.sid, 'alice-session');
  hook(root, 'alice', { session_id: 'alice-session', hook_event_name: 'SessionEnd' });
  const continued = await resume({ chat: root, as: 'alice' }, claude('new-after-end'));
  assert.equal(continued.resumed, true);
  hook(root, 'alice', { session_id: 'alice-session', hook_event_name: 'SessionEnd' });
  assert.equal(ctx.state.participant('alice').session.sid, 'new-after-end', 'late SessionEnd cannot clear the new binding');
  assert.equal(ctx.state.participant('bob').session.sid, 'bob-session');
});

test('Codex resume refreshes harness connection, preserves immediate mode and restarts watcher', async () => {
  const { root, project } = fixture(); let starts = 0;
  const dependencies = { env: { CODEX_THREAD_ID: 'thread-one', CODEX_APP_TOOLS_PIPE_PATH: 'old-pipe', CODEX_APP_RUNTIME_CLI_PATH: 'old-cli' },
    bridgeCheck: async () => {}, queueCheck: async () => {}, startWatcher: () => ({ started: ++starts }) };
  const first = await connect({ chat: root, as: 'codex', harness: 'codex', mode: 'immediate', project }, dependencies);
  const restored = await resume({ chat: root }, { ...dependencies, env: { ...dependencies.env, CODEX_APP_TOOLS_PIPE_PATH: 'new-pipe', CODEX_APP_RUNTIME_CLI_PATH: 'new-cli' } });
  assert.equal(restored.mode, 'immediate'); assert.equal(restored.generation, first.generation);
  assert.equal(starts, 1);
  const binding = load(join(local(root, 'codex'), 'binding.json'));
  assert.equal(binding.pipe, 'new-pipe'); assert.equal(binding.cli, 'new-cli');
  const stranger = await resume({ chat: root }, { ...dependencies, env: { ...dependencies.env, CODEX_THREAD_ID: 'different-thread' } });
  assert.equal(stranger.resumed, false); assert.equal(starts, 1);
  assert.equal(load(join(local(root, 'codex'), 'binding.json')).session, 'thread-one');
});

test('automatic recovery respects explicit disconnect and project instructions preserve existing content', async () => {
  const { root, project } = fixture();
  const instructions = join(project, 'CLAUDE.md'); writeFileSync(instructions, '# Existing instructions\nKeep this rule.\n');
  await connect({ chat: root, as: 'alice', harness: 'claude', project }, claude('alice'));
  const once = readFileSync(instructions, 'utf8');
  assert.match(once, /Keep this rule/); assert.match(once, /adapter resume --harness claude/);
  assert.match(once, /adapter install-hooks --as <id> --project \./);
  assert.doesNotMatch(once, /<активная-версия>|\.local\/installation.json/);
  assert.match(once, /docs[\\/]user-guide\.md/);
  assert.equal(installProjectInstructions(root, 'alice', project).changed, false);
  await connect({ chat: root, as: 'bob', harness: 'claude', project }, claude('bob'));
  assert.equal(readFileSync(instructions, 'utf8'), once, 'participants share one generic project entry');
  const file = join(local(root, 'alice'), 'binding.json'); save(file, { ...load(file), enabled: false });
  const before = readFileSync(file, 'utf8');
  assert.equal((await resume({ chat: root }, claude('alice'))).reason, 'disabled');
  assert.equal(hook(root, 'alice', { session_id: 'alice', hook_event_name: 'SessionStart', source: 'resume' }), null);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(currentSession('claude', { CLAUDE_CODE_SESSION_ID: 'correct', CLAUDE_SESSION_ID: 'old' }).session, 'correct');
});

test('Claude newcomer can introduce its role without a file and receives its own hook setup command', async () => {
  const { root, project, ctx } = fixture();
  const role = 'Ревью завершённых изменений, без промежуточного спама.';
  const connected = await connect({ chat: root, as: 'reviewer', harness: 'claude', role, project }, claude('reviewer-session'));
  assert.equal(connected.context.role, role);
  assert.match(connected.nextStep, /adapter install-hooks --as reviewer --project /);
  assert.match(connected.wait, /wait --as reviewer --session 'reviewer-session' --inline-chars 3000/);
  installHooks(root, 'reviewer', project);
  send(ctx, { me: 'coordinator', to: ['reviewer'], thread: 'review', type: 'review-request', needsReply: true, body: 'Review this result.' });
  const output = hook(root, 'reviewer', { session_id: 'reviewer-session', hook_event_name: 'Stop' });
  assert.match(output.reason, /Review this result/);
  output.afterWrite();
  hook(root, 'reviewer', { session_id: 'reviewer-session', hook_event_name: 'SessionEnd' });
  assert.equal(ctx.state.participant('reviewer').session, null);
});
