// scripts/package-zip.py packs a release directory into a portable ZIP: forward slashes in every stored name,
// exactly the manifest's files plus release.json, the same bytes. The archive is read here without Python, from
// its central directory, so a platform's name normalisation cannot hide a backslash.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import { tmpdir } from 'node:os';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const scratch = process.env.ACHAT_TEST_TMP ?? tmpdir();
const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0);
const sha = data => createHash('sha256').update(data).digest('hex');
const pack = (pkg, zip) => spawnSync(python, [join(source, 'scripts/package-zip.py'), pkg, zip], { encoding: 'utf8' });

/** Entries as stored: raw names from the central directory and the inflated bytes from the local headers. */
function entries(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const result = new Map();
  for (let i = 0; i < count; i++) {
    assert.equal(buffer.readUInt32LE(at), 0x02014b50);
    const method = buffer.readUInt16LE(at + 10), size = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28), extra = buffer.readUInt16LE(at + 30), comment = buffer.readUInt16LE(at + 32);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const stored = buffer.subarray(start, start + size);
    result.set(name, method === 8 ? inflateRawSync(stored) : Buffer.from(stored));
    at += 46 + nameLength + extra + comment;
  }
  return result;
}

function fixture(root) {
  const pkg = join(root, 'package');
  const files = { 'install.ps1': 'x\n', 'src/editor/ui/app.js': 'a\n', 'src/editor/native/vendor/x.dll': Buffer.from([0, 13, 10, 255]), 'bootstrap/chat.cmd': '@echo off\r\n' };
  for (const [path, data] of Object.entries(files)) { mkdirSync(dirname(join(pkg, path)), { recursive: true }); writeFileSync(join(pkg, path), data); }
  const manifest = { version: '0.0.1', format: 1, runtime: 'v0', files: Object.keys(files).sort().map(path => ({ path, sha256: sha(readFileSync(join(pkg, path))) })) };
  writeFileSync(join(pkg, 'release.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { pkg, files };
}

test('the archive stores forward slashes and exactly the manifest bytes; an existing archive is kept', { skip: python ? false : 'needs Python 3' }, t => {
  const root = mkdtempSync(join(scratch, 'package-zip-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const { pkg, files } = fixture(root), zip = join(root, 'out', 'release.zip');
  const result = pack(pkg, zip);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout), bytes = readFileSync(zip);
  assert.equal(report.sha256, sha(bytes)); assert.equal(report.entries, 5);
  const stored = entries(bytes);
  assert.deepEqual([...stored.keys()].sort(), [...Object.keys(files), 'release.json'].sort());
  assert.ok([...stored.keys()].every(name => !name.includes('\\')), 'no backslash in any stored name');
  for (const [path, data] of Object.entries(files)) assert.deepEqual(stored.get(path), Buffer.from(data), path);
  assert.deepEqual(stored.get('release.json'), readFileSync(join(pkg, 'release.json')));

  const again = pack(pkg, zip);
  assert.notEqual(again.status, 0); assert.match(again.stderr, /never replaced/);
  assert.equal(sha(readFileSync(zip)), report.sha256);
});

test('a package that differs from its manifest is refused before an archive exists', { skip: python ? false : 'needs Python 3' }, t => {
  const root = mkdtempSync(join(scratch, 'package-zip-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const { pkg } = fixture(root);
  writeFileSync(join(pkg, 'src/editor/ui/app.js'), 'changed\n');
  let result = pack(pkg, join(root, 'a.zip'));
  assert.notEqual(result.status, 0); assert.match(result.stderr, /does not match its hash/);
  assert.equal(existsSync(join(root, 'a.zip')), false);
  const { pkg: other } = fixture(join(root, 'second'));
  writeFileSync(join(other, 'stray.txt'), 'not in the manifest');
  result = pack(other, join(root, 'b.zip'));
  assert.notEqual(result.status, 0); assert.match(result.stderr, /differs from its manifest/);
  assert.equal(existsSync(join(root, 'b.zip')), false);
});

// Another process creates the archive after the existence check: the script runs with that check blinded to the
// archive path, so its exclusive creation meets the file. It refuses and leaves the other archive in place.
const blindCheck = `
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location('package_zip', sys.argv[1])
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
target, real = pathlib.Path(sys.argv[3]).resolve(), pathlib.Path.exists
pathlib.Path.exists = lambda self, *a, **k: False if self == target else real(self, *a, **k)
module.main(sys.argv[2:])
`;

test('an archive created by someone else after the check is refused and kept', { skip: python ? false : 'needs Python 3' }, t => {
  const root = mkdtempSync(join(scratch, 'package-zip-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const { pkg } = fixture(root), zip = join(root, 'theirs.zip');
  writeFileSync(zip, 'an archive written by another process');
  const result = spawnSync(python, ['-c', blindCheck, join(source, 'scripts/package-zip.py'), pkg, zip], { encoding: 'utf8' });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /never replaced/);
  assert.equal(readFileSync(zip, 'utf8'), 'an archive written by another process');
});
