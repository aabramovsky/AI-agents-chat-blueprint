// Where the bot token is kept. The value never goes into a command line, a log, an error or a status.
//
// Windows: a file with the token protected by DPAPI for the current user. PowerShell does the protecting;
// the token reaches it through standard input, and the script itself holds no secret.
// Other systems: nothing is stored yet. The token is read from the ACHAT_TELEGRAM_BOT_TOKEN environment
// variable, which also works on Windows when no file is stored.
//
//   const secrets = createSecretStore({ file });
//   secrets.describe()      → { stored, kind: 'dpapi' | 'env' | 'none', canStore }
//   await secrets.load()    → the token or null
//   await secrets.save(t)   → stores it (Windows) or throws EditorError('unsupported')
//   await secrets.clear()   → forgets the stored one
import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { EditorError, readJsonFile, writeJsonFile } from '../layout.mjs';

export const TOKEN_ENV = 'ACHAT_TELEGRAM_BOT_TOKEN';

const SCRIPT = operation => [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Security',
  '$text = [Console]::In.ReadToEnd().Trim()',
  operation === 'protect'
    ? '$out = [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($text), $null, "CurrentUser"))'
    : '$out = [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($text), $null, "CurrentUser"))',
  '[Console]::Out.Write($out)',
].join('\n');

/** Run the protecting script with `input` on standard input. Nothing of the input or the output is ever reported. */
function dpapi(operation, input) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(SCRIPT(operation), 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => child.kill(), 20000);
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.on('error', () => { clearTimeout(timer); reject(new EditorError('unsupported', 'Защищённое хранилище Windows недоступно: PowerShell не запустился.')); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0 && out) resolve(out);
      else reject(new EditorError('unsupported', 'Защищённое хранилище Windows не выполнило операцию с токеном.'));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export function createSecretStore({ file, platform = process.platform, env = process.env, protect = dpapi } = {}) {
  const canStore = platform === 'win32';
  const stored = () => existsSync(file);
  return {
    describe() { return { stored: stored(), kind: stored() ? 'dpapi' : env[TOKEN_ENV] ? 'env' : 'none', canStore }; },
    async load() {
      if (stored()) {
        const read = readJsonFile(file);
        if (read.status !== 'ok' || typeof read.value?.blob !== 'string') throw new EditorError('invalid', 'Файл с токеном бота повреждён; задайте токен заново.');
        return protect('unprotect', read.value.blob);
      }
      return env[TOKEN_ENV] || null;
    },
    async save(token) {
      if (!canStore) throw new EditorError('unsupported', `На этой системе токен не сохраняется: задайте переменную окружения ${TOKEN_ENV}.`);
      writeJsonFile(file, { v: 1, kind: 'dpapi', blob: await protect('protect', token) });
    },
    async clear() { rmSync(file, { force: true }); },
  };
}
