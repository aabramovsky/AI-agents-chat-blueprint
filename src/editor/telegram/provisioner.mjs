// Optional personal-account helper. The application exposes only forum provisioning.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { programError } from '../layout.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

export function connectorConfiguration(root) {
  if (typeof root !== 'string' || !root.trim()) throw programError('errors.provision.folder');
  root = resolve(root);
  let entry;
  try { entry = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8')).mcpServers?.telegram_control; }
  catch { throw programError('errors.provision.mcp'); }
  if (!entry?.command || !existsSync(entry.command) || !existsSync(join(root, 'scripts', 'vault.py')))
    throw programError('errors.provision.missing');
  return { root, python: entry.command, data: entry.env?.TELEGRAM_CONTROL_DATA };
}

export function provisionTelegramGroup({ connectorRoot, account, title, botUsername, botId, chatId, retry = false, scratchDir }) {
  let config;
  try {
    config = connectorConfiguration(connectorRoot);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(account || '')) throw programError('errors.provision.alias');
    if (!chatId) throw programError('errors.provision.chatId');
  } catch (error) { error.definite = true; throw error; }
  return new Promise((resolvePromise, reject) => {
    const child = spawn(config.python, ['-B', join(HERE, 'provision.py'), '--connector', config.root], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', ...(config.data ? { TELEGRAM_CONTROL_DATA: config.data } : {}),
        ...(scratchDir ? { TEMP: scratchDir, TMP: scratchDir, TELEGRAM_CONTROL_RESULTS: scratchDir } : {}) },
    });
    let output = '', done = false;
    const finish = (error, result) => { if (done) return; done = true; clearTimeout(timer); error ? reject(error) : resolvePromise(result); };
    const timer = setTimeout(() => { child.kill(); finish(programError('errors.provision.timeout')); }, 90000);
    child.stdout.on('data', data => { output += data; if (output.length > 64000) { child.kill(); finish(programError('errors.provision.badAnswer')); } });
    child.stderr.resume(); // Never echo arbitrary credential/library diagnostics.
    child.on('error', () => finish(Object.assign(programError('errors.provision.startFailed'), { definite: true })));
    child.on('close', code => {
      try {
        const result = JSON.parse(output);
        if (code || !result.telegramChatId) return finish(result.error ? new Error(result.error) : programError('errors.provision.failed'));
        finish(null, result);
      } catch { finish(programError('errors.provision.noResult')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ account, title, botUsername, botId, chatId, retry }));
  });
}
