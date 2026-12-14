// The personal Telegram component is Python with its own pinned runtime, so it is tested with that runtime.
//
//   ACHAT_TELEGRAM_RUNTIME    an installed component root (<InstallRoot>/Telegram). The component's own
//                             test suite runs with its Python against the source tree. No network, no
//                             Telegram account: the tests use an in-memory fake.
//   ACHAT_TELEGRAM_DOWNLOADS  a folder holding the files named in src/telegram-control/runtime-lock.json.
//                             The installer itself is then run from it: fresh, repeated, damaged, busy.
//
// Without a variable the matching test is skipped and says so.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const source = resolve(here, '../../src/telegram-control');
const scratch = process.env.ACHAT_TEST_TMP || tmpdir();
const runtime = process.env.ACHAT_TELEGRAM_RUNTIME;
const downloads = process.env.ACHAT_TELEGRAM_DOWNLOADS;
const windows = process.platform === 'win32';

const component = root => JSON.parse(readFileSync(join(root, 'app', 'component.json'), 'utf8'));

test('the lock file pins every download by SHA-256 and an https address', () => {
  const lock = JSON.parse(readFileSync(join(source, 'runtime-lock.json'), 'utf8'));
  for (const item of [lock.python, ...lock.packages]) {
    assert.match(item.sha256, /^[0-9a-f]{64}$/, item.file);
    assert.match(item.url, /^https:\/\/(www\.python\.org|files\.pythonhosted\.org)\//, item.file);
    assert.ok(item.url.endsWith('/' + item.file), item.file);
    assert.ok(item.license, item.file);
  }
  assert.deepEqual(lock.packages.map(item => item.name), ['Telethon', 'pyaes', 'rsa', 'pyasn1', 'qrcode', 'colorama']);
});

test('the installer script is plain ASCII, as Windows PowerShell 5.1 needs without a byte order mark', () => {
  for (const name of ['install.ps1', 'install_runtime.py'])
    assert.equal(/[^\x09\x0a\x0d\x20-\x7e]/.test(readFileSync(join(source, name), 'latin1')), false, name);
});

test('the component passes its own test suite on its pinned runtime',
  { skip: !runtime && 'set ACHAT_TELEGRAM_RUNTIME to an installed component root to run the Python tests' }, () => {
    const python = join(runtime, component(runtime).python);
    const done = spawnSync(python, ['-X', 'utf8', '-B', '-m', 'unittest', 'discover', '-s', join(here, 'py'), '-p', 'test_*.py'],
      { encoding: 'utf8', env: { ...process.env, ACHAT_TGC_APP: join(source, 'app'), ACHAT_TEST_TMP: scratch }, timeout: 600000, windowsHide: true });
    const report = `${done.stdout}\n${done.stderr}`;
    assert.equal(done.status, 0, report.slice(-4000));
    const ran = Number(/Ran (\d+) tests/.exec(report)?.[1]);
    assert.ok(ran >= 80, `only ${ran} Python tests ran`);
  });

test('the installer builds, reuses, repairs and refuses a busy component',
  { skip: (!windows && 'the component is for Windows') || (!downloads && 'set ACHAT_TELEGRAM_DOWNLOADS to the pinned files to run the installer') }, async () => {
    const base = mkdtempSync(join(scratch, 'achat-tgc-install-'));
    const root = join(base, 'Папка с пробелом 试', 'Telegram');
    const install = () => spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(source, 'install.ps1'),
      '-Root', root, '-CacheDirectory', downloads], { encoding: 'utf8', timeout: 600000, windowsHide: true });
    try {
      // A login saved earlier must survive everything the installer does.
      const saved = join(root, 'data', 'credentials', 'account-kept.bin');
      mkdirSync(dirname(saved), { recursive: true });
      writeFileSync(saved, 'kept');

      let done = install();
      assert.equal(done.status, 0, done.stdout + done.stderr);
      const made = component(root);
      assert.deepEqual([made.protocol, made.helper, made.connect, made.telethon], [1, 'app/helper.py', 'Connect.cmd', '1.45.0']);
      const python = join(root, made.python);
      const launcher = readFileSync(join(root, 'Connect.cmd'), 'latin1');
      assert.equal(/[^\x0a\x0d\x20-\x7e]/.test(launcher), false);
      assert.ok(launcher.includes('\r\n') && launcher.includes('%~dp0app\\connect.py'));
      const status = () => JSON.parse(spawnSync(python, ['-X', 'utf8', join(root, made.helper), '--root', root, '--status'], { encoding: 'utf8', windowsHide: true }).stdout);
      assert.deepEqual([status().lock, status().version], ['free', made.version]);
      // The login window's texts are part of the code; the copy of the program's language is not.
      const texts = language => join(root, 'app', 'locales', language + '.json');
      for (const language of ['ru', 'en'])
        assert.equal(readFileSync(texts(language), 'utf8'), readFileSync(join(source, 'app', 'locales', language + '.json'), 'utf8'));
      const projection = join(root, 'language.json');
      writeFileSync(projection, '{"language":"en"}\n');

      done = install();                                          // nothing changed: nothing is rebuilt
      assert.equal(done.status, 0, done.stdout + done.stderr);
      assert.doesNotMatch(done.stdout, /unpacked|copied|rebuilding/);
      assert.equal(readFileSync(projection, 'utf8'), '{"language":"en"}\n');

      // Damage as after an interrupted unpacking or an antivirus: in the runtime, in a package, in the code.
      const dll = join(dirname(python), 'python3.dll');
      const packageFile = join(dirname(dirname(python)), readFileSync(join(dirname(python), 'python314._pth'), 'utf8').split(/\r?\n/)[2].replace('..\\', ''), 'telethon', 'version.py');
      const code = join(root, 'app', 'helper.py');
      const packageBefore = readFileSync(packageFile, 'utf8');

      // While the helper (or a login window) holds the account the installer changes nothing,
      // not even to repair: the lock is taken before the first change.
      const holder = spawn(python, ['-X', 'utf8', '-B', '-c',
        'import sys; from lock import RootLock; lock = RootLock(sys.argv[1], "helper"); print(lock.acquire(), flush=True); sys.stdin.read()', join(root, 'data')],
        { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      try {
        await new Promise((ready, failed) => { holder.stdout.once('data', ready); holder.once('error', failed); holder.once('exit', failed); });
        assert.equal(status().lock, 'helper');
        unlinkSync(dll);
        appendFileSync(packageFile, '\n# changed\n');
        unlinkSync(code);
        unlinkSync(texts('en'));
        done = install();
        assert.equal(done.status, 1);
        assert.match(done.stdout + done.stderr, /in use/);
        assert.doesNotMatch(done.stdout, /unpacked|copied|rebuilding/);
        assert.ok(!existsSync(dll) && !existsSync(code) && !existsSync(texts('en')), 'a busy component was repaired');
        assert.equal(readFileSync(packageFile, 'utf8'), packageBefore + '\n# changed\n');
        assert.ok(existsSync(join(root, 'app', 'component.json')));
      } finally { holder.stdin.end(); await new Promise(closed => holder.once('exit', closed)); }

      done = install();                                          // the account is free again: one run repairs all three
      assert.equal(done.status, 0, done.stdout + done.stderr);
      assert.match(done.stdout, /rebuilding/);
      assert.match(done.stdout, /Packages unpacked/);
      assert.match(done.stdout, /Component code copied/);
      assert.ok(existsSync(dll) && existsSync(code) && existsSync(texts('en')));
      assert.equal(readFileSync(projection, 'utf8'), '{"language":"en"}\n', 'a repair keeps the language copy');
      assert.equal(readFileSync(packageFile, 'utf8'), packageBefore);
      assert.equal(status().lock, 'free');

      assert.equal(readFileSync(saved, 'utf8'), 'kept');
    } finally { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  });
