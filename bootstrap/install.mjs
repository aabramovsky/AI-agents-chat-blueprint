import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync, renameSync, openSync, closeSync, unlinkSync, chmodSync } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function inside(root, file) {
  if (typeof file !== 'string' || !file || file.includes('\\') || file.split('/').some(x => x === '..' || x === '.' || !x)) throw new Error(`Invalid package path: ${file}`);
  const dest = resolve(root, file);
  if (isAbsolute(relative(root, dest)) || relative(root, dest).startsWith('..')) throw new Error('Path escapes installation');
  return dest;
}
function atomicJson(file, data) {
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
  renameSync(temp, file);
}
function restoreLaunchers(target, app, previous) {
  const hashes = {}, obsolete = [];
  for (const name of ['chat.ps1', 'chat.cmd', 'chat.sh', 'editor.cmd', 'editor.sh']) {
    if (!existsSync(join(app, 'bootstrap', name))) {
      const dest = join(target, name);
      if (previous?.launchers?.[name] && existsSync(dest) && hash(readFileSync(dest)) === previous.launchers[name]) obsolete.push(dest);
      continue;
    }
    const bytes = readFileSync(join(app, 'bootstrap', name)), dest = join(target, name);
    if (existsSync(dest) && hash(readFileSync(dest)) !== hash(bytes) && hash(readFileSync(dest)) !== previous?.launchers?.[name]) throw new Error(`Locally changed launcher: ${name}`);
    hashes[name] = hash(bytes);
  }
  for (const name of Object.keys(hashes)) {
    const dest = join(target, name), temp = `${dest}.${randomUUID()}.tmp`;
    copyFileSync(join(app, 'bootstrap', name), temp);
    if (name.endsWith('.sh')) chmodSync(temp, 0o755);
    renameSync(temp, dest);
  }
  for (const dest of obsolete) unlinkSync(dest);
  return hashes;
}
function parse(args) {
  const result = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--rollback') result.rollback = true;
    else if (['--target', '--package', '--node'].includes(args[i]) && args[i + 1]) result[args[i++].slice(2)] = args[i];
    else throw new Error(`Unknown installer argument ${args[i]}`);
  }
  if (!result.target) throw new Error('--target is required');
  return result;
}
function verifyRelease(root, manifest) {
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(manifest.version) || !Array.isArray(manifest.files) || !manifest.files.length) throw new Error('Invalid release manifest');
  const paths = new Set();
  for (const file of manifest.files) {
    if (paths.has(file.path) || !/^[0-9a-f]{64}$/.test(file.sha256)) throw new Error('Invalid/duplicate manifest entry');
    paths.add(file.path);
    if (hash(readFileSync(inside(root, file.path))) !== file.sha256) throw new Error(`Package checksum mismatch: ${file.path}`);
  }
  if (!paths.has('src/cli/achat.mjs') || !paths.has('runtime-lock.json')) throw new Error('Incomplete release');
}
export function install(options) {
  const target = resolve(options.target);
  mkdirSync(join(target, '.local'), { recursive: true });
  const marker = join(target, '.local', 'installation.json');
  const lock = join(target, '.local', 'install.lock');
  let lockFd;
  try { lockFd = openSync(lock, 'wx'); } catch { throw new Error(`Installation in progress or interrupted: ${lock}. Inspect before removing this lock.`); }
  try {
    writeFileSync(lockFd, JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
    const previous = existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')) : null;
    if (options.rollback) {
      if (!previous?.previous) throw new Error('No previous installation to restore');
      const restored = previous.previous;
      const app = inside(target, restored.app);
      verifyRelease(app, JSON.parse(readFileSync(join(app, 'release.json'), 'utf8')));
      if (hash(readFileSync(inside(target, restored.node))) !== restored.nodeSha256) throw new Error('Previous runtime checksum mismatch');
      const launchers = restoreLaunchers(target, app, previous);
      atomicJson(marker, { ...restored, launchers, previous: { ...previous, previous: null } });
      return { target, version: restored.version, rollback: true };
    }
    const source = resolve(options.package ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
    const configFile = join(target, '.local', 'config.json');
    const config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {};
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid local config; preserve and repair it before installation');
    const manifest = JSON.parse(readFileSync(join(source, 'release.json'), 'utf8'));
    verifyRelease(source, manifest);
    const runtime = JSON.parse(readFileSync(join(source, 'runtime-lock.json'), 'utf8'));
    if (process.version !== runtime.version || !runtime.platforms[`${process.platform}-${process.arch}`]) throw new Error(`Installer must use pinned ${runtime.version}, got ${process.version}/${process.arch}`);
    const node = resolve(options.node ?? process.execPath);
    const nodeRelative = relative(target, node).split('\\').join('/');
    inside(target, nodeRelative);
    const appRelative = `app/releases/${manifest.version}`;
    const app = inside(target, appRelative);
    if (existsSync(app)) {
      const installedManifest = JSON.parse(readFileSync(join(app, 'release.json'), 'utf8'));
      if (hash(JSON.stringify(installedManifest)) !== hash(JSON.stringify(manifest))) throw new Error('Version already exists with different payload; use a new version');
      verifyRelease(app, manifest);
    } else {
      const stage = join(target, '.local', `install-${randomUUID()}`);
      mkdirSync(stage);
      for (const file of manifest.files) {
        const dest = inside(stage, file.path);
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(inside(source, file.path), dest);
      }
      copyFileSync(join(source, 'release.json'), join(stage, 'release.json'));
      verifyRelease(stage, manifest);
      mkdirSync(dirname(app), { recursive: true });
      renameSync(stage, app);
    }
    // Stable launchers only select a validated release. Never overwrite unrelated files.
    const launcherHashes = restoreLaunchers(target, app, previous);
    const selection = { schema: 1, version: manifest.version, app: appRelative, node: nodeRelative,
      nodeSha256: hash(readFileSync(node)), platform: `${process.platform}-${process.arch}`, launchers: launcherHashes,
      previous: previous && previous.version !== manifest.version ? { ...previous, previous: null } : previous?.previous ?? null };
    config.launcher = join(target, process.platform === 'win32' ? 'chat.ps1' : 'chat.sh');
    atomicJson(configFile, config);
    atomicJson(marker, selection);
    const readme = join(target, 'README.md');
    if (!existsSync(readme)) writeFileSync(readme,
      '# Agents Chat\n\nThis installation belongs to this project.\n\n'
      + 'Start with `chat.ps1 --help` on Windows or `./chat.sh --help` on Linux/macOS.\n'
      + 'Run `init` once, then `join --as <participant>` and read the participant role.\n'
      + 'The current release is selected in `.local/installation.json`. Its full guide is\n'
      + '`app/releases/<version>/docs/user-guide.md`.\n\n'
      + 'Publish completed results, address only the intended participants, and use topics.\n'
      + 'The Git store transports data only; tools and harness bindings are local.\n');
    return { target, version: manifest.version, node: runtime.version, platform: selection.platform };
  } finally { closeSync(lockFd); unlinkSync(lock); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(install(parse(process.argv.slice(2))))); }
  catch (error) { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; }
}
