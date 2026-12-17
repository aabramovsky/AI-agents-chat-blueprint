// The launcher root stays stable across an offline transition. Keep the Git
// directory, delivery state and adapter bindings in the same data generation.
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const ISOLATED_STORE = 'Agents Chat storage v2. Use the updated launcher.\n';
// Only an explicit layout 3 package creates this generation. An older v2
// reader rejects the marker, and an already opened context has other paths.
export const KEYED_STORE = 'Agents Chat storage v3. Use the updated launcher.\n';
export const isKeyedLocal = dir => path.basename(dir) === '.mail-v3';
export const isIsolatedLocal = dir => path.basename(dir) === '.mail' || isKeyedLocal(dir);

function incomplete(file) {
  throw Object.assign(new Error(`Missing or invalid conversation storage at ${file}. Restore the complete chat before opening it.`),
    { kind: 'store-unreadable' });
}

// These are created by init, including for empty chats. Cache, logs,
// subscriptions and bridge settings are optional. Never enumerate messages.
export function checkIsolated(localDir) {
  for (const name of ['', 'git', 'git/objects', 'git/refs', 'state', 'state/participants', 'state/batches', 'state/outgoing']) {
    const dir = path.join(localDir, name);
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) incomplete(dir);
  }
  for (const name of ['git/HEAD', 'git/config', 'config.json']) {
    const file = path.join(localDir, name);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) incomplete(file);
  }
  if (isKeyedLocal(localDir)) {
    const file = path.join(localDir,'state','receipts.sqlite');
    const s = lstatSync(file,{throwIfNoEntry:false});
    if (!s?.isFile() || s.nlink !== 1 || !s.size) incomplete(file);
  }
}

export function conversationFiles(root) {
  const dir = path.resolve(root);
  const marker = path.join(dir, 'store.git');
  const entry = lstatSync(marker, { throwIfNoEntry: false });
  const previous = path.join(dir, '.mail'), keyed = path.join(dir,'.mail-v3');
  if (!entry?.isFile()) {
    if (!entry && (lstatSync(previous, { throwIfNoEntry: false }) || lstatSync(keyed,{throwIfNoEntry:false}))) incomplete(marker);
    return { gitDir: marker, localDir: path.join(dir, '.local'), isolated: false };
  }
  // Never let init or a recovery command manufacture an empty store in
  // place of a partially installed conversation.
  if (entry.size !== ISOLATED_STORE.length) incomplete(marker);
  const version = readFileSync(marker,'utf8');
  if (version !== ISOLATED_STORE && version !== KEYED_STORE) incomplete(marker);
  const localDir = version === KEYED_STORE ? keyed : previous;
  checkIsolated(localDir);
  return { gitDir:path.join(localDir,'git'), localDir, isolated: true };
}

// A Store already has a pinned directory. Resolve its lock and identity
// without consulting the filesystem again in each publication attempt.
export function localForStore(gitDir) {
  const parent = path.dirname(gitDir);
  return path.basename(gitDir) === 'git' && isIsolatedLocal(parent)
    ? parent : path.join(parent, '.local');
}
