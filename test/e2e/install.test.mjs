import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const archive = process.env.ACHAT_NODE_ARCHIVE ?? '';
const scratch = process.env.ACHAT_TEST_TMP ?? tmpdir();
const sha = data => createHash('sha256').update(data).digest('hex');

function fixture(root, version, marker, { editor = false } = {}) {
  const pkg = join(root, `package-${version}`); mkdirSync(pkg, { recursive: true });
  const paths = ['install.ps1', 'runtime-lock.json', 'bootstrap/install.mjs', 'bootstrap/chat.ps1', 'bootstrap/chat.cmd', 'bootstrap/chat.sh'];
  if (editor) paths.push('bootstrap/editor.cmd', 'bootstrap/editor.sh');
  for (const file of paths) { mkdirSync(dirname(join(pkg, file)), { recursive: true }); copyFileSync(join(source, file), join(pkg, file)); }
  mkdirSync(join(pkg, 'src/cli'), { recursive: true });
  writeFileSync(join(pkg, 'src/cli/achat.mjs'), `console.log(JSON.stringify({fixture:${JSON.stringify(marker)},version:process.version,args:process.argv.slice(2),nodeOptions:process.env.NODE_OPTIONS??null}));`);
  paths.push('src/cli/achat.mjs');
  const manifest = { format: 1, version, files: paths.map(path => ({ path, sha256: sha(readFileSync(join(pkg, path))) })) };
  writeFileSync(join(pkg, 'release.json'), JSON.stringify(manifest, null, 2));
  return pkg;
}
function ps(args, options = {}) {
  return spawnSync(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 60000, env: { ...process.env, NODE_OPTIONS: '--invalid-node-option', NODE_PATH: 'bad-node-path', ...options.env },
  });
}

test('offline Windows bootstrap: spaces/Unicode, polluted Node env, update/rollback, checksum rejection', {
  skip: process.platform !== 'win32' || !existsSync(archive) ? 'Requires Windows and the pinned offline archive' : false,
}, () => {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'achat-install-'));
  const target = join(root, 'project space кириллица', 'chat');
  const p1 = fixture(root, '0.1.0', 'one');
  const setup = pkg => ps(['-File', join(pkg, 'install.ps1'), '-Target', target, '-RuntimeArchive', archive]);
  let result = setup(p1); assert.equal(result.status, 0, result.stderr + result.stdout);
  const launch = () => ps(['-File', join(target, 'chat.ps1'), 'probe', '--literal', 'value with spaces']);
  result = launch(); assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.equal(value.fixture, 'one'); assert.equal(value.nodeOptions, null); assert.equal(value.version, 'v24.22.3');
  assert.ok(value.args.includes('value with spaces')); assert.ok(value.args.includes(target));
  writeFileSync(join(target, '.local', 'receipt-kept.txt'), 'keep');
  const p2 = fixture(root, '0.1.1', 'two', { editor: true });
  result = setup(p2); assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(JSON.parse(launch().stdout).fixture, 'two');
  assert.ok(existsSync(join(target, 'editor.cmd')));
  assert.ok(existsSync(join(target, 'editor.sh')));
  result = ps(['-File', join(p2, 'install.ps1'), '-Target', target, '-Rollback']);
  assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(launch().stdout).fixture, 'one');
  assert.equal(existsSync(join(target, 'editor.cmd')), false);
  assert.equal(existsSync(join(target, 'editor.sh')), false);
  assert.equal(readFileSync(join(target, '.local', 'receipt-kept.txt'), 'utf8'), 'keep');
  const before = readFileSync(join(target, '.local', 'installation.json'), 'utf8');
  writeFileSync(join(p2, 'src/cli/achat.mjs'), 'tampered');
  result = setup(p2); assert.notEqual(result.status, 0); assert.match(result.stderr, /checksum/i);
  assert.equal(readFileSync(join(target, '.local', 'installation.json'), 'utf8'), before);
});
