import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, cpSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const archive = process.env.ACHAT_NODE_ARCHIVE ?? '';
const scratch = process.env.ACHAT_TEST_TMP ?? tmpdir();
const sha = data => createHash('sha256').update(data).digest('hex');

function fixture(root, version, marker, { editor = false } = {}) {
  const pkg = join(root, `package-${version}`); mkdirSync(pkg, { recursive: true });
  const paths = ['install.ps1', 'install-editor.ps1', 'runtime-lock.json', 'bootstrap/install.mjs', 'bootstrap/transition-data.mjs', 'bootstrap/route-transition.mjs', 'bootstrap/chat.ps1', 'bootstrap/chat.cmd', 'bootstrap/chat.sh'];
  if (editor) paths.push('bootstrap/editor.cmd', 'bootstrap/editor.sh');
  for (const file of paths) { mkdirSync(dirname(join(pkg, file)), { recursive: true }); copyFileSync(join(source, file), join(pkg, file)); }
  cpSync(join(source, 'src'), join(pkg, 'src'), { recursive: true });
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
  const selection = JSON.parse(readFileSync(join(target, '.local', 'installation.json')));
  writeFileSync(join(target, selection.node), 'corrupted own runtime');
  result = setup(p1); assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(JSON.parse(launch().stdout).fixture, 'one');
  const before = readFileSync(join(target, '.local', 'installation.json'), 'utf8');
  writeFileSync(join(p2, 'src/cli/achat.mjs'), 'tampered');
  result = setup(p2); assert.notEqual(result.status, 0); assert.match(result.stderr, /checksum/i);
  assert.equal(readFileSync(join(target, '.local', 'installation.json'), 'utf8'), before);
});

test('desktop installer stores everything below explicit Unicode root, keeps preferences and protects unknown launchers', {
  skip: process.platform !== 'win32' || !existsSync(archive) ? 'Requires Windows and the pinned offline archive' : false,
}, () => {
  const root = mkdtempSync(join(scratch, 'desktop-install-'));
  const target = join(root, 'тест'), pkg = fixture(root, '0.1.0', 'desktop', { editor: true });
  const install = args => ps(['-File', join(pkg, 'install-editor.ps1'), '-Root', target, '-RuntimeArchive', archive, ...args]);
  let result = install(['-DesktopShortcut', 'no', '-StartShortcut', 'no', '-Telegram', 'bot', '-TelegramAccess', 'personal', '-Voice', 'no']);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.ok(existsSync(join(target, 'Application', 'chat.ps1')));
  const preferences = join(target, 'Editor', 'config', 'installation.json');
  assert.equal(JSON.parse(readFileSync(preferences)).telegram, 'bot');
  assert.equal(JSON.parse(readFileSync(join(target, 'Editor', 'config', 'telegram-control.json'))).accessScope, 'personal');
  result = install([]); assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(JSON.parse(readFileSync(preferences)).telegramAccess, 'personal');
  const launcher = join(target, 'Start Editor.ps1');
  // The launcher writes nothing into Editor; the program makes its temporary folder after preparing the data folder.
  assert.match(readFileSync(launcher, 'utf8'), /managed launcher v2/);
  assert.doesNotMatch(readFileSync(launcher, 'utf8'), /CreateDirectory|cache\/temp/);
  writeFileSync(launcher, 'foreign script');
  result = install([]); assert.notEqual(result.status, 0);
  assert.equal(readFileSync(launcher, 'utf8'), 'foreign script');
});

test('desktop installer refuses a live Manager before changing settings or runtime', { skip: process.platform !== 'win32' }, async t => {
  const root = mkdtempSync(join(scratch, 'desktop-live-'));
  const target = join(root, 'installed'), pkg = fixture(root, '0.1.0', 'desktop', { editor: true });
  const server = spawn(process.execPath, ['--input-type=module', '-e', `
    import http from 'node:http'; import {mkdirSync,writeFileSync} from 'node:fs'; import {join} from 'node:path';
    const s=http.createServer((q,r)=>{r.setHeader('content-type','application/json');r.end(JSON.stringify({ok:true,pid:process.pid,instanceId:'test'}));});
    s.listen(0,'127.0.0.1',()=>{const dir=join(process.argv[1],'Editor/run');mkdirSync(dir,{recursive:true});
      writeFileSync(join(dir,'host.json'),JSON.stringify({port:s.address().port,pid:process.pid,instanceId:'test',controlKey:'a'.repeat(64)}));process.stdout.write('ready');});
  `, target], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => server.kill());
  await new Promise((resolve, reject) => { server.stdout.once('data', resolve); server.once('error', reject); server.once('exit', () => reject(new Error('test host exited'))); });
  const result = ps(['-File', join(pkg, 'install-editor.ps1'), '-Root', target, '-TelegramAccess', 'personal']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr + result.stdout, /Stop this installation Manager/);
  assert.equal(existsSync(join(target, 'Application')), false);
  assert.equal(existsSync(join(target, 'Editor/config')), false);
});
