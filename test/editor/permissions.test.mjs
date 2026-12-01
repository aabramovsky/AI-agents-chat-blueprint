import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { claudeDriver } from '../../src/editor/providers/claude.mjs';
import { codexDriver } from '../../src/editor/providers/codex.mjs';
import { canonicalPermission, validPermission, permissionOptions } from '../../src/editor/permissions.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const until = async check => {
  for (let i = 0; i < 1000; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('condition timed out');
};
function start(t, provider, permissions, env = {}) {
  const dir = scratch('achat-permissions'), events = [], log = path.join(dir, 'requests.jsonl');
  t.after(() => cleanup(dir));
  const driver = provider === 'claude' ? claudeDriver() : codexDriver();
  const session = driver.open({ executable: fileURLToPath(new URL(`./stand-in-${provider}.mjs`, import.meta.url)),
    cwd: dir, addDirs: [dir], model: 'haiku', permissions, env: { ...process.env, ...env, STANDIN_LOG: log } },
  (type, data) => events.push({ type, ...data }));
  t.after(() => session.close().catch(() => {}));
  return { session, events, mode: () => events.filter(e => e.type === 'permissions').at(-1),
    log: () => readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse),
    turns: () => events.filter(e => e.type === 'turn-completed') };
}

test('permission aliases preserve the strict legacy Codex mode and reject provider-specific values', () => {
  assert.ok(permissionOptions('codex').some(option => option.value === 'ask' && !option.legacy && !option.disabled));
  assert.equal(canonicalPermission('codex', 'ask'), 'ask');
  assert.equal(canonicalPermission('codex', 'edits'), 'manual');
  assert.equal(canonicalPermission('claude', 'ask'), 'manual');
  assert.equal(validPermission('claude', 'plan'), true);
  assert.equal(validPermission('codex', 'plan'), false);
});

test('Claude: auto to manual produces an approval; changing mode does not answer a pending request', async t => {
  const s = start(t, 'claude', 'auto');
  const before = await s.session.ready;
  assert.equal(s.mode().effective, 'auto');
  await s.session.setPermissions('manual');
  assert.equal(s.mode().effective, 'manual');
  s.session.send('use-tool');
  await until(() => s.events.some(e => e.type === 'approval'));
  const approval = s.events.find(e => e.type === 'approval');
  await s.session.setPermissions('auto');
  assert.equal(s.turns().length, 0, 'switching never approves an existing request');
  s.session.approve(approval.approvalId, 'allow');
  await until(() => s.turns().length === 1);
  assert.equal((await s.session.ready).sessionId, before.sessionId);
  assert.equal(s.events.filter(e => e.type === 'notice').length, 0, 'no spurious mismatch on a requested switch');
});

test('Claude: refusing bypass preserves effective mode and disables just that option', async t => {
  const s = start(t, 'claude', 'full', { STANDIN_NO_BYPASS: '1' });
  await s.session.ready;
  assert.equal(s.mode().effective, 'auto');
  assert.ok(s.mode().unavailable.full);
  await s.session.setPermissions('manual');
  await assert.rejects(s.session.setPermissions('full'), /disabled by settings/);
  assert.equal(s.mode().effective, 'manual');
  await s.session.setPermissions('plan');
  assert.equal(s.mode().effective, 'plan');
});

test('Codex: busy mode remains effective until the next turn; explicit reviewer and project roots are sent', async t => {
  const s = start(t, 'codex', 'manual');
  const before = await s.session.ready;
  s.session.send('slow');
  await until(() => s.events.some(e => e.type === 'turn-started'));
  await s.session.setPermissions('auto');
  assert.equal(s.mode().effective, 'manual');
  assert.equal(s.mode().pending, 'auto');
  await until(() => s.turns().length === 1);
  assert.equal(s.mode().effective, 'auto');
  assert.equal(s.mode().pending, null);
  await s.session.setPermissions('full');
  assert.equal(s.mode().effective, 'full');
  assert.equal((await s.session.ready).sessionId, before.sessionId);
  const changed = s.log().filter(e => e.method === 'thread/settings/update');
  assert.equal(changed[0].params.approvalsReviewer, 'auto_review');
  assert.ok(changed[0].params.sandboxPolicy.writableRoots.length);
  assert.equal(changed[1].params.approvalsReviewer, 'user');
  assert.equal(changed[1].params.approvalPolicy, 'never');
});

test('Codex: new input waits for confirmation, and an unsupported update leaves the prior mode usable', async t => {
  const s = start(t, 'codex', 'full', { STANDIN_SETTINGS_DELAY: '100' });
  await s.session.ready;
  const switching = s.session.setPermissions('manual');
  s.session.send('use-tool');
  await switching;
  await until(() => s.events.some(e => e.type === 'approval'));
  const log = s.log();
  assert.ok(log.findIndex(e => e.method === 'thread/settings/update') < log.findIndex(e => e.method === 'turn/start'));
  s.session.approve(s.events.find(e => e.type === 'approval').approvalId, 'deny');
  await until(() => s.turns().length === 1);
  const old = start(t, 'codex', 'manual', { STANDIN_NO_SETTINGS: '1' });
  await old.session.ready;
  await assert.rejects(old.session.setPermissions('auto'), /unknown method/);
  assert.equal(old.mode().effective, 'manual');
  old.session.send('hello');
  await until(() => old.turns().length === 1);
});
