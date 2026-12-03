// Select tests explicitly so child-process helpers in test/ are not run as tests.
import { readdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function collect(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry =>
    entry.isDirectory() ? collect(join(dir, entry.name)) : entry.name.endsWith('.test.mjs') ? [join(dir, entry.name)] : []);
}
const env = { ...process.env };
if (env.ACHAT_TEST_TMP) {
  env.TEMP = env.ACHAT_TEST_TMP; env.TMP = env.ACHAT_TEST_TMP; env.TMPDIR = env.ACHAT_TEST_TMP;
}
const result = spawnSync(process.execPath, ['--test', '--test-concurrency=4', ...collect(join(root, 'test'))], { cwd: root, env, stdio: 'inherit', windowsHide: true });
process.exitCode = result.status ?? 1;
