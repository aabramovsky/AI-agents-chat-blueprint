import { mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync, existsSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { conversationFiles } from '../core/conversation-files.mjs';
import { randomUUID } from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';

export const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '../cli/achat.mjs');
export function agentId(value) { if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(value ?? '')) throw new Error('A valid --as participant is required'); return value; }
export function local(root, id, files = conversationFiles(root)) {
  agentId(id);
  const dir = join(files.localDir, 'adapters', id);
  mkdirSync(dir, { recursive: true });
  return dir;
}
export function load(file, fallback = null) { return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback; }
export function save(file, value) { mkdirSync(dirname(file), { recursive: true }); const tmp = `${file}.${randomUUID()}.tmp`; writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); renameSync(tmp, file); }
export function cleanEnv() { const env = { ...process.env }; delete env.NODE_OPTIONS; delete env.NODE_PATH; return env; }
export function core(root, args, options = {}) {
  const result = spawnSync(process.execPath, [CLI, '--chat', resolve(root), ...args, '--json'], {
    encoding: 'utf8', env: cleanEnv(), windowsHide: true, timeout: options.timeout ?? 15000, maxBuffer: 2 * 1024 * 1024,
  });
  if (result.error || ![0, 3].includes(result.status)) throw new Error(result.error?.message ?? result.stderr?.trim() ?? `Core exited ${result.status}`);
  try { return result.stdout.trim() ? JSON.parse(result.stdout) : { notify: false }; }
  catch { throw new Error('Invalid JSON from chat core'); }
}
export function coreBackground(root, args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, '--chat', root, ...args, '--json'], { env: cleanEnv(), windowsHide: true, stdio: 'ignore' });
    child.once('error', () => resolve(false)); child.once('close', code => resolve(code === 0 || code === 3));
  });
}
export function log(root, id, message) {
  try { appendFileSync(join(local(root, id), 'adapter.log'), JSON.stringify({ at: new Date().toISOString(), message: String(message).slice(0, 2000) }) + '\n'); } catch { /* best effort; never block the harness */ }
}
export function withLock(file, fn) {
  let fd;
  try { fd = openSync(file, 'wx'); } catch (error) { if (error.code === 'EEXIST') return null; throw error; }
  try { writeFileSync(fd, JSON.stringify({ pid: process.pid, started: new Date().toISOString() })); return fn(); }
  finally { closeSync(fd); unlinkSync(file); }
}
