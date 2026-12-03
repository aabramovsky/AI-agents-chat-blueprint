// A local client for the running Manager. The host key never enters a prompt or argv.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { homePaths } from './layout.mjs';

export async function controlRequest(home, request, { fetchImpl = fetch } = {}) {
  let marker;
  try { marker = JSON.parse(readFileSync(homePaths(home).hostFile, 'utf8')); }
  catch { throw new Error('Менеджер не запущен. Откройте Agents Chat.'); }
  const url = new URL(marker.origin);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('Некорректный локальный адрес менеджера');
  const response = await fetchImpl(`${url.origin}/control/command`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-editor-control': marker.controlKey },
    body: JSON.stringify(request), signal: AbortSignal.timeout(180000), redirect: 'error',
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message || `Manager HTTP ${response.status}`);
  return result;
}

export function parseControlArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!['--home', '--operation', '--body-file'].includes(key) || !argv[i + 1]) throw new Error('Нужны --home PATH --operation NAME [--body-file JSON]');
    options[key.slice(2)] = argv[++i];
  }
  if (!options.home || !options.operation) throw new Error('Нужны --home PATH --operation NAME [--body-file JSON]');
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = parseControlArgs(process.argv.slice(2));
    const body = args['body-file'] ? JSON.parse(readFileSync(args['body-file'], 'utf8').replace(/^\uFEFF/, '')) : {};
    console.log(JSON.stringify(await controlRequest(args.home, { operation: args.operation, args: body }), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
