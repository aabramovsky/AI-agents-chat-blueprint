import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { scratch, cleanup } from '../core/helpers.mjs';

function fixture(t) {
  const root = scratch('package-lines'); t.after(() => cleanup(root));
  const put = (name, text) => { const file = join(root, name); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
  const runtime = { version: 'v24.22.3', platforms: { test: { archive: 'node.zip', sha256: 'hash' } } };
  put('package.json', JSON.stringify({ version: '0.0.0' }) + '\n');
  put('runtime-lock.json', JSON.stringify(runtime) + '\n');
  put('bootstrap/runtime-lock.tsv', 'test\tv24.22.3\tnode.zip\thash\n');
  for (const name of ['install.ps1', 'install-editor.ps1', 'INSTALL.md', 'install.sh', 'docs/user-guide.md', 'docs/editor.md', 'docs/quickstart.ru.md', 'docs/quickstart.en.md', 'docs/releases/0.0.0/README.md']) put(name, '# fixture\n');
  put('src/cli.mjs', '#!/usr/bin/env node\nconsole.log("ok");\n');
  put('bootstrap/chat.cmd', '@echo off\r\n');
  put('src/binary.bin', Buffer.from([0, 13, 10, 255]));
  const script = join(root, 'scripts', 'package.mjs'); mkdirSync(dirname(script), { recursive: true });
  copyFileSync(fileURLToPath(new URL('../../scripts/package.mjs', import.meta.url)), script);
  const target = join(root, 'result');
  return { put, target, run: () => spawnSync(process.execPath, [script, target], { encoding: 'utf8', windowsHide: true }) };
}

test('packaging rejects CRLF in a portable entry point before creating any output', t => {
  const f = fixture(t); f.put('src/cli.mjs', '#!/usr/bin/env node\r\nconsole.log("ok");\r\n');
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /CR in text payload: src\/cli\.mjs/);
  assert.equal(existsSync(f.target), false);
  f.put('src/cli.mjs', '#!/usr/bin/env node\n');
  f.put('src/helper.py', '#!/usr/bin/env python3\r\n');
  assert.match(f.run().stderr, /CR in text payload: src\/helper\.py/);
  assert.equal(existsSync(f.target), false);
});

test('packaging preserves intentional CMD and binary bytes and hashes the written payload', t => {
  const f = fixture(t), result = f.run(); assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(readFileSync(join(f.target, 'release.json'), 'utf8'));
  for (const item of manifest.files) assert.equal(createHash('sha256').update(readFileSync(join(f.target, item.path))).digest('hex'), item.sha256);
  assert.equal(readFileSync(join(f.target, 'bootstrap/chat.cmd'), 'utf8'), '@echo off\r\n');
  assert.deepEqual(readFileSync(join(f.target, 'src/binary.bin')), Buffer.from([0, 13, 10, 255]));
  assert.equal(f.run().status, 1, 'an existing package is never overwritten');
});
