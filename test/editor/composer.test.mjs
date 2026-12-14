import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { scratch, cleanup } from '../core/helpers.mjs';
import { prepareDesktop } from '../../src/editor/native/desktop.mjs';

test('composer: actual WebView2 keeps selected permissions, input undo and pending-send focus through refresh', {
  skip: process.platform !== 'win32' || process.arch !== 'x64', timeout: 70000,
}, async t => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const temp = scratch('achat-composer'); t.after(() => cleanup(temp));
  const executable = await prepareDesktop(temp);
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(root, 'test/editor/fixtures/composer.ps1'), '-Root', root, '-Scratch', temp, '-Executable', executable], {
    windowsHide: true, encoding: 'utf8', timeout: 60000, env: { ...process.env, TEMP: temp, TMP: temp },
  });
  if (result.status === 77) return t.skip('WebView2 runtime unavailable');
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const out = JSON.parse(result.stdout);
  assert.equal(out.error, undefined);
  assert.equal(out.retained, true);
  assert.equal(out.afterSameStateRefresh.value, 'auto');
  assert.equal(out.afterSameStateRefresh.selectedIndex, 2);
  assert.equal(out.afterProviderChangedMode.value, 'full');
  assert.equal(out.afterProviderChangedMode.text, 'mode full');
  assert.equal(out.focusedSelect.value, 'full');
  assert.equal(out.focusedSelect.active, 'agent-permissions');
  assert.equal(out.focusedSelect.blurHandler, 'function');
  assert.equal(out.refreshedOnBlur, 1);
  assert.equal(out.sameInputNode, true);
  assert.equal(out.sameDividerNode, true);
  assert.equal(out.transcriptReplaced, true);
  assert.equal(out.sameMaximum, true);
  assert.equal(out.maximumFits, true);
  assert.equal(out.insertText, true);
  assert.equal(out.undo, true);
  assert.equal(out.valueAfterUndo, '');
  assert.equal(out.readOnlyWhileSending, true);
  assert.equal(out.activeWhileSending, 'message-input');
  assert.equal(out.activeAfterSending, 'message-input');
  assert.equal(out.readOnlyAfterSending, false);
  assert.equal(out.valueAfterSending, '');
});
