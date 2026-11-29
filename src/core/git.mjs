// Git process wrapper: explicit repository, sanitized environment, no hooks, no prompts.
import { spawnSync } from 'node:child_process';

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

/**
 * Run git against a bare repository.
 * options: input (string|Buffer), env (extra variables), allowFail, raw (return stdout as Buffer), timeoutMs.
 * Returns { status, stdout, stderr }; throws GitError on failure unless allowFail is set.
 */
export function git(gitDir, args, options = {}) {
  const exe = process.env.ACHAT_GIT || 'git';
  const full = ['-c', 'core.hooksPath=', '-c', 'core.quotepath=false', '-c', 'gc.auto=0', '-c', 'core.autocrlf=false',
    ...(gitDir ? [`--git-dir=${gitDir}`] : []), ...args];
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
