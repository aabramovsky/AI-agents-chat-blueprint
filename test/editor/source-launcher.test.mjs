import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { scratch, cleanup } from '../core/helpers.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
test('source launcher: every cmd dependency is present; source start works with an explicit runtime', t => {
  for (const match of readFileSync(path.join(root, 'launch-editor.cmd'), 'utf8').matchAll(/%~dp0([^"\s]+)/g))
    assert.ok(existsSync(path.join(root, match[1])), `Missing source launcher dependency: ${match[1]}`);
  if (process.platform !== 'win32') return;
  const temp = scratch('achat-source-launcher'); t.after(() => cleanup(temp));
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'launch-editor.ps1'), '--help'],
    { encoding: 'utf8', windowsHide: true, timeout: 15000, env: { ...process.env, ACHAT_NODE: process.execPath, ACHAT_TEMP: temp, ACHAT_EDITOR_HOME: temp } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Agents Chat editor/);
});
