// Git process wrapper: explicit repository, sanitized environment, no hooks, no prompts.
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';

export class GitError extends Error {
  constructor(args, status, stderr) {
    super(`git ${args[0]}: ${String(stderr).trim() || `exit ${status}`}`);
    this.args = args; this.status = status; this.stderr = String(stderr);
  }
}

const INHERITED = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT'];

function baseEnv(extra) {
  const env = { ...process.env };
  for (const key of INHERITED) delete env[key];
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.LC_ALL = 'C';
  return { ...env, ...extra };
}

function command(gitDir, args) {
  const exe = process.env.ACHAT_GIT || 'git';
  const full = ['-c', 'core.hooksPath=', '-c', 'core.quotepath=false', '-c', 'gc.auto=0', '-c', 'core.autocrlf=false',
    ...(gitDir ? [`--git-dir=${gitDir}`] : []), ...args];
  return { exe, full };
}

/**
 * Run git against a bare repository.
 * options: input (string|Buffer), env (extra variables), allowFail, raw (return stdout as Buffer), timeoutMs.
 * Returns { status, stdout, stderr }; throws GitError on failure unless allowFail is set.
 */
export function git(gitDir, args, options = {}) {
  const { exe, full } = command(gitDir, args);
  const result = spawnSync(exe, full, {
    input: options.input, env: baseEnv(options.env), windowsHide: true, maxBuffer: 256 * 1024 * 1024,
    timeout: options.timeoutMs ?? 120000,
  });
  if (result.error) throw new GitError(args, -1, result.error.message);
  const stderr = result.stderr?.toString('utf8') ?? '';
  const stdout = options.raw ? result.stdout : (result.stdout?.toString('utf8') ?? '');
  if (result.status !== 0 && !options.allowFail) throw new GitError(args, result.status, stderr);
  return { status: result.status, stdout, stderr };
}

// Git serializes prepare with every update-ref writer, including other CLI processes.
// No ref is modified. Run the synchronous action only while Git holds the verified ref.
export async function withVerifiedRef(gitDir, ref, oid, action) {
  if (!/^refs\/heads\/[a-zA-Z0-9_-]+$/.test(ref) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) return false;
  const { exe, full } = command(gitDir, ['update-ref', '--stdin']);
  const child = spawn(exe, full, { env: baseEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  const ready = new Promise(resolve => {
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => { if (line === 'prepare: ok') resolve(true); });
    lines.once('close', () => resolve(false));
    child.once('error', () => resolve(false));
    child.stdin.on('error', () => resolve(false));
  });
  try {
    child.stdin.write(`start\nverify ${ref} ${oid}\nprepare\n`);
    if (!(await ready) || child.exitCode !== null || child.signalCode !== null) return false;
    action();
    return true;
  } finally {
    child.stdin.end('abort\n');
    await closed;
  }
}

export function gitVersion() {
  const out = git(null, ['--version']).stdout.trim();
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(out);
  return match ? { text: out, major: Number(match[1]), minor: Number(match[2]) } : { text: out, major: 0, minor: 0 };
}

/** merge-tree --write-tree needs Git 2.38 or newer. */
export function gitIsSupported(version = gitVersion()) {
  return version.major > 2 || (version.major === 2 && version.minor >= 38);
}

export const identity = (authorName, committerName = authorName) => ({
  GIT_AUTHOR_NAME: authorName, GIT_AUTHOR_EMAIL: `${authorName}@agents.local`,
  GIT_COMMITTER_NAME: committerName, GIT_COMMITTER_EMAIL: `${committerName}@agents.local`,
});
