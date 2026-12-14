import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, lstatSync } from 'node:fs';
import { resolve, join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const target = resolve(process.argv[2] ?? join(root, 'artifacts', `agents-chat-${pkg.version}-${Date.now()}`));
if (existsSync(target)) throw new Error('Choose a new output directory; existing package is preserved');
const payload = [];
const lfText = new Set(['.sh', '.mjs', '.js', '.py', '.md', '.json', '.yml', '.yaml', '.tsv', '.ps1', '.css', '.html', '.cs', '.svg', '.xml', '.txt']);
function include(file) {
  if (file.split('/').includes('__pycache__') || file.endsWith('.pyc')) return;
  if (file === 'src/transport/faulty.mjs') return; // test fixture, not part of the installed product
  const source = join(root, file);
  const stat = lstatSync(source);
  if (stat.isSymbolicLink()) throw new Error(`Symlink in payload: ${file}`);
  if (stat.isDirectory()) { for (const entry of readdirSync(source).sort()) include(`${file}/${entry}`); return; }
  if (!stat.isFile()) throw new Error(`Not a regular file: ${file}`);
  const bytes = readFileSync(source);
  // .cmd intentionally uses CRLF (.gitattributes); binary vendor files are not text.
  if ((lfText.has(extname(file).toLowerCase()) || file === 'LICENSE') && bytes.includes(13))
    throw new Error(`CR in text payload: ${file}. Use LF before packaging; the existing release is not changed.`);
  payload.push({ path: file, bytes, sha256: createHash('sha256').update(bytes).digest('hex') });
}
for (const entry of ['src', 'bootstrap', 'install.ps1', 'install-editor.ps1', 'INSTALL.md', 'install.sh', 'runtime-lock.json', 'package.json', 'docs/user-guide.md', 'docs/editor.md', 'docs/quickstart.ru.md', 'docs/quickstart.en.md', `docs/releases/${pkg.version}/README.md`]) include(entry);
if (existsSync(join(root, 'LICENSE'))) include('LICENSE');
const runtime = JSON.parse(readFileSync(join(root, 'runtime-lock.json'), 'utf8'));
const tsv = Object.entries(runtime.platforms).map(([platform, item]) => [platform, runtime.version, item.archive, item.sha256].join('\t')).join('\n') + '\n';
if (readFileSync(join(root, 'bootstrap/runtime-lock.tsv'), 'utf8') !== tsv) throw new Error('runtime-lock.tsv is stale');
// Validate the entire input before creating the destination. Write the checked bytes,
// so an edit to the shared checkout cannot race a second read during packaging.
mkdirSync(target, { recursive: true });
for (const item of payload) {
  mkdirSync(dirname(join(target, item.path)), { recursive: true });
  writeFileSync(join(target, item.path), item.bytes);
}
const files = payload.map(({ path, sha256 }) => ({ path, sha256 }));
const manifest = { version: pkg.version, format: 1, runtime: runtime.version, files: files.sort((a, b) => a.path.localeCompare(b.path)) };
writeFileSync(join(target, 'release.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify({ directory: target, files: files.length, version: pkg.version }));
