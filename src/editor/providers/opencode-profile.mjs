import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command } from './contract.mjs';

const release = JSON.parse(readFileSync(new URL('../opencode/release.json', import.meta.url), 'utf8'));
export const OPEN_CODE_VERSION = release.version;

export function sameOpenCodePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !path.isAbsolute(left) || !path.isAbsolute(right)) return false;
  const key = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return key(left) === key(right);
}

export function openCodeExecutable(application, executable) {
  if (executable && !path.isAbsolute(executable)) return null;
  if (!executable && (!application || process.platform !== 'win32' || process.arch !== 'x64')) return null;
  const file = path.resolve(executable || path.join(application, '.local', 'opencode', OPEN_CODE_VERSION, 'opencode.exe'));
  try { return lstatSync(file).isFile() && sameOpenCodePath(file, realpathSync(file)) ? file : null; }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function verifyInstalledOpenCode(application,file) {
  if (!application||!sameOpenCodePath(file,path.join(application,'.local','opencode',OPEN_CODE_VERSION,'opencode.exe'))) return;
  if (lstatSync(file).size!==release.executableBytes) throw new Error('The installed OpenCode executable differs from the pinned release');
  const hash=createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  if (hash.digest('hex')!==release.executableSha256) throw new Error('The installed OpenCode executable differs from the pinned release');
}

// Check each parent before creating anything below it, including junctions.
function directory(dir) {
  if (!existsSync(dir)) {
    directory(path.dirname(dir));
    try { mkdirSync(dir); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  if (!lstatSync(dir).isDirectory() || !sameOpenCodePath(dir, realpathSync(dir))) throw new Error('OpenCode profile contains a redirected directory');
  return dir;
}

const systemPaths = () => {
  if (process.platform !== 'win32') return ['/usr/bin', '/bin'];
  const system = realpathSync(process.env.SystemRoot);
  const git = path.join(path.dirname(system), 'Program Files', 'Git', 'cmd');
  return [path.join(system, 'System32'), system, path.join(system, 'System32', 'WindowsPowerShell', 'v1.0'), git]
    .filter(dir => existsSync(dir) && sameOpenCodePath(dir, realpathSync(dir)));
};

export function createOpenCodeProfile(dataDir, configuration) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new Error('OpenCode requires an absolute Editor profile path');
  const root = directory(path.resolve(dataDir));
  const idFile = path.join(root,'profile-id');
  try { writeFileSync(idFile,randomUUID()+'\n',{flag:'wx',mode:0o600}); }
  catch (error) { if (error.code!=='EEXIST') throw error; }
  if (!lstatSync(idFile).isFile() || !sameOpenCodePath(idFile,realpathSync(idFile))) throw new Error('Invalid OpenCode profile identity');
  const id = readFileSync(idFile,'utf8').trim();
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid OpenCode profile identity');
  const profileId = createHash('sha256').update(id+'\n'+(process.platform==='win32'?root.toLowerCase():root)).digest('hex');
  const runRoot = directory(path.join(root, 'run'));
  const run = mkdtempSync(path.join(runRoot, 'instance-'));
  const fresh = name => directory(path.join(run, name));
  const persistent = name => directory(path.join(root, name));
  const userDir = fresh('home'), temp = fresh('temp'), configHome = fresh('config');
  const configDir = directory(path.join(configHome, 'opencode'));
  const configFile = path.join(run, 'editor.json');
  writeFileSync(configFile, JSON.stringify(configuration) + '\n', { flag: 'wx', mode: 0o600 });
  const cwd = fresh('work');
  const paths = systemPaths();
  const env = {
    PATH: paths.join(path.delimiter),
    HOME: userDir, USERPROFILE: userDir,
    HOMEDRIVE: path.parse(userDir).root.slice(0, 2), HOMEPATH: userDir.slice(2),
    APPDATA: fresh('appdata'), LOCALAPPDATA: fresh('localappdata'),
    TEMP: temp, TMP: temp, TMPDIR: temp,
    XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: persistent('data'),
    XDG_CACHE_HOME: persistent('cache'), XDG_STATE_HOME: persistent('state'), XDG_RUNTIME_DIR: fresh('xdg-runtime'),
    BUN_INSTALL_CACHE_DIR: persistent('bun-cache'), NPM_CONFIG_CACHE: persistent('npm-cache'),
    OPENCODE_CONFIG: configFile, OPENCODE_CONFIG_DIR: configDir,
    OPENCODE_CONFIG_PROJECT_DISABLE: '1', OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_TELEMETRY: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1', OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
    OPENCODE_DISABLE_FFF: '1', OPENCODE_DISABLE_FILEWATCHER: '1',
  };
  if (process.platform === 'win32') {
    const system = realpathSync(process.env.SystemRoot);
    Object.assign(env, {
      SystemRoot: system, WINDIR: system, SYSTEMDRIVE: path.parse(system).root.slice(0, 2),
      COMSPEC: path.join(system, 'System32', 'cmd.exe'), PATHEXT: '.COM;.EXE;.BAT;.CMD',
      OS: 'Windows_NT', PROCESSOR_ARCHITECTURE: process.arch === 'arm64' ? 'ARM64' : 'AMD64',
    });
  }
  function close() {
    if (!existsSync(run)) return;
    const actual = realpathSync(run);
    if (!sameOpenCodePath(actual, run) || !sameOpenCodePath(path.dirname(actual), runRoot)) throw new Error('OpenCode runtime path changed');
    rmSync(actual, { recursive: true, force: true, maxRetries: 2 });
  }
  return { root, profileId, cwd, env, configFile, configDir, configuration, close };
}

export async function openOpenCodeLogin(executable, dataDir, configuration) {
  const profile = createOpenCodeProfile(dataDir, configuration);
  try {
    return await new Promise((resolve, reject) => {
      const [file,args] = command(executable,['--standalone']);
      const child = spawn(file,args,{cwd:profile.cwd,env:profile.env,stdio:'inherit'});
      child.once('error', reject);
      child.once('exit', code => resolve(code ?? 1));
    });
  } finally { profile.close(); }
}

if (process.argv[1] && sameOpenCodePath(path.resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  const [operation, application, dataDir] = process.argv.slice(2);
  try {
    if (operation !== 'login') throw new Error('Expected the OpenCode login command');
    const executable = openCodeExecutable(application);
    if (!executable) throw new Error('The optional OpenCode CLI is not installed');
    const { openCodeConfiguration } = await import('./opencode-policy.mjs');
    process.exitCode = await openOpenCodeLogin(executable, dataDir, openCodeConfiguration);
  } catch (error) {
    process.stderr.write('Cannot open OpenCode: ' + error.message + '\n');
    process.exitCode = 1;
  }
}
