import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('personal-account helper recovers renamed groups and grants only topic rights', t => {
  const python = process.env.ACHAT_TEST_PYTHON || 'python';
  if (spawnSync(python, ['--version'], { windowsHide: true }).status !== 0) return t.skip('optional Python runtime is not installed');
  const result = spawnSync(python, ['-B', fileURLToPath(new URL('./telegram-provision.py', import.meta.url))], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
