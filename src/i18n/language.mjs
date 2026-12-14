import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { normalizeLanguage } from './runtime.mjs';

/** Read only. Old, damaged and unknown settings never change their historical Russian default. */
export function readLanguage(home) {
  try {
    const settings = JSON.parse(readFileSync(join(home, 'config', 'settings.json'), 'utf8').replace(/^\uFEFF/, ''));
    return settings?.schema === 1 ? normalizeLanguage(settings.language) : 'ru';
  } catch { return 'ru'; }
}

function windowsCultures() {
  const script = "$ProgressPreference = 'SilentlyContinue'; @((Get-UICulture).Name, (Get-Culture).Name) | ConvertTo-Json -Compress";
  const exe = join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const result = JSON.parse(execFileSync(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 3000, maxBuffer: 16384, stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  if (!Array.isArray(result) || result.length !== 2 || result.some(value => typeof value !== 'string' || !value)) throw new Error('Culture is unavailable');
  return result;
}
const russian = value => typeof value === 'string' && /^ru(?:-|$)/i.test(value);

/** Called only when the initial settings are created. Sources can be injected without changing OS settings. */
export function detectLanguage({ platform = process.platform, readWindowsCultures = windowsCultures,
  regionalLocale = () => new Intl.DateTimeFormat().resolvedOptions().locale } = {}) {
  if (platform === 'win32') {
    try {
      const cultures = readWindowsCultures();
      if (Array.isArray(cultures) && cultures.length === 2 && cultures.every(value => typeof value === 'string' && value))
        return cultures.some(russian) ? 'ru' : 'en';
    } catch { /* A regional locale is the fallback when Windows UI culture cannot be read. */ }
  }
  try { return russian(regionalLocale()) ? 'ru' : 'en'; } catch { return 'en'; }
}

/** Optional non-secret projection for the standalone login window. Never creates a connector or touches auth data. */
export function writeConnectorLanguage(root, language) {
  let temporary;
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'app', 'component.json'), 'utf8'));
    if (manifest?.protocol !== 1) return false;
    const file = join(root, 'language.json');
    language = normalizeLanguage(language);
    try { if (JSON.parse(readFileSync(file, 'utf8'))?.language === language) return true; } catch { /* Write only this derived file. */ }
    temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify({ language }) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temporary, file);
    temporary = null;
    return true;
  } catch { return false; }
  finally { if (temporary) { try { unlinkSync(temporary); } catch { /* No other file is affected. */ } } }
}
