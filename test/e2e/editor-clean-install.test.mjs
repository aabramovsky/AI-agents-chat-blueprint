// A clean desktop installation starts. The installer has the installed program prepare a new data folder before
// it writes its own files there, and the managed launcher writes nothing into a folder the program has not made.
// A data folder of another kind is refused before anything is written into it; the launcher an earlier installer
// wrote is replaced as its own. Uses the real package of this checkout and starts a real Manager once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { classifyHome } from '../../src/editor/layout.mjs';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const archive = process.env.ACHAT_NODE_ARCHIVE ?? '';
const scratch = process.env.ACHAT_TEST_TMP ?? tmpdir();
const skip = process.platform !== 'win32' || !existsSync(archive) ? 'Requires Windows and the pinned offline archive' : false;
const options = ['-DesktopShortcut', 'no', '-StartShortcut', 'no', '-Telegram', 'none', '-TelegramAccess', 'keep', '-Voice', 'no'];

function ps(args) {
  return spawnSync(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 180000, env: { ...process.env, NODE_OPTIONS: '--invalid-node-option', NODE_PATH: 'bad-node-path' },
  });
}
function realPackage(root) {
  const pkg = join(root, 'package');
  const result = spawnSync(process.execPath, [join(source, 'scripts/package.mjs'), pkg], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return pkg;
}
const install = (pkg, target, extra = []) => ps(['-File', join(pkg, 'install-editor.ps1'), '-Root', target, '-RuntimeArchive', archive, ...options, ...extra]);
const tree = dir => readdirSync(dir, { recursive: true }).map(name => name.replaceAll('\\', '/')).sort();
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** The Manager of `editor`, stopped through its own API without stopping agents: a fresh window key, then shutdown. */
async function shutdown(editor) {
  const info = JSON.parse(readFileSync(join(editor, 'run', 'host.json'), 'utf8'));
  const origin = `http://127.0.0.1:${info.port}`;
  const open = await fetch(`${origin}/control/open`, { method: 'POST', headers: { 'x-editor-control': info.controlKey } });
  const key = new URLSearchParams(new URL((await open.json()).url).hash.slice(1)).get('key');
  const auth = await fetch(origin + '/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key }) });
  const cookie = auth.headers.get('set-cookie')?.split(';')[0];
  const stop = await fetch(origin + '/api/shutdown', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ stopAgents: false }) });
  for (let i = 0; i < 100 && alive(info.pid); i++) await new Promise(r => setTimeout(r, 100));
  return { open: open.status, auth: auth.status, stop: stop.status, stopped: !alive(info.pid) };
}

test('a clean installation prepares its data folder first, and the launcher starts the Manager there', { skip, timeout: 600000 }, async t => {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'eci-'));
  let started = false;
  const pkg = realPackage(root), target = join(root, 'чистая'), editor = join(target, 'Editor');
  t.after(async () => { if (started) await shutdown(editor).catch(() => {}); rmSync(root, { recursive: true, force: true }); });

  let result = install(pkg, target);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(classifyHome(editor).state, 'ready', 'the program made the data folder');
  assert.ok(existsSync(join(editor, 'config', 'installation.json')), 'the installer wrote its preferences after that');
  assert.match(readFileSync(join(target, 'Start Editor.ps1'), 'utf8'), /managed launcher v2/);

  // The launcher of the clean installation starts a real Manager in that folder (before the fix it was refused
  // as "not a data folder of the editor").
  result = ps(['-File', join(target, 'Start Editor.ps1'), '--no-open', '--json']);
  started = result.status === 0;
  assert.equal(result.status, 0, result.stderr);
  const host = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(resolve(host.home), resolve(editor));
  assert.ok(existsSync(join(editor, 'cache', 'temp')), 'the program made its temporary folder after preparing the data folder');
  const stopped = await shutdown(editor);
  assert.equal(stopped.stopped, true, `the Manager stops: ${JSON.stringify(stopped)}`);
  started = false;

  // A data folder that is gone is not pre-filled by the launcher: the program makes it anew, nothing else.
  rmSync(editor, { recursive: true, force: true });
  result = ps(['-File', join(target, 'Start Editor.ps1'), '--prepare']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)).created, true);
  assert.equal(classifyHome(editor).state, 'ready');
  assert.equal(existsSync(join(editor, 'cache', 'temp')), false, 'the temporary folder is made only by a start, after the preparation');
});

test('a data folder of another kind is refused untouched; the launcher of an earlier installer is replaced as its own', { skip, timeout: 600000 }, async t => {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'efi-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = realPackage(root), target = join(root, 'target'), editor = join(target, 'Editor');
  mkdirSync(editor, { recursive: true });
  writeFileSync(join(editor, 'notes.txt'), 'not ours');

  let result = install(pkg, target);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Editor is not ready/);
  assert.equal(existsSync(join(target, 'Application/.local/installation.json')), false);
  assert.deepEqual(tree(editor), ['notes.txt'], 'nothing was written into the foreign folder');
  assert.equal(existsSync(join(target, 'Start Editor.ps1')), false);

  // The folder emptied by its owner, with the launcher an earlier installer wrote: no -UpdateLaunchers needed.
  rmSync(join(editor, 'notes.txt'));
  const v1 = [
    '# Agents Chat managed launcher v1',
    "$ErrorActionPreference = 'Stop'",
    "$editorData = Join-Path $PSScriptRoot 'Editor'",
    "$runtimeTemp = Join-Path $editorData 'cache/temp'",
    '[IO.Directory]::CreateDirectory($runtimeTemp) | Out-Null',
    '$env:TEMP = $runtimeTemp; $env:TMP = $runtimeTemp',
    "& (Join-Path $PSScriptRoot 'Application/chat.ps1') editor --home $editorData @args",
    'exit $LASTEXITCODE'].join('\n');                  // as the installer wrote it: no final line break
  writeFileSync(join(target, 'Start Editor.ps1'), '\uFEFF' + v1);
  result = install(pkg, target);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(readFileSync(join(target, 'Start Editor.ps1'), 'utf8'), /managed launcher v2/);
  assert.equal(classifyHome(editor).state, 'ready');

  // A storage.json that is not this program's: the launcher starts nothing and writes nothing, the bytes stay.
  rmSync(editor, { recursive: true, force: true }); mkdirSync(editor);
  const foreign = '{"owner":"another program"}\n';
  writeFileSync(join(editor, 'storage.json'), foreign);
  result = ps(['-File', join(target, 'Start Editor.ps1'), '--no-open', '--json']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /storage\.json/);
  assert.deepEqual(tree(editor), ['storage.json'], 'no cache, run or log folder appeared');
  assert.equal(readFileSync(join(editor, 'storage.json'), 'utf8'), foreign);

  // Any other launcher text is still not this installer's to replace.
  writeFileSync(join(target, 'Start Editor.ps1'), 'foreign script');
  result = install(pkg, target);
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(join(target, 'Start Editor.ps1'), 'utf8'), 'foreign script');
});
