import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { scratch, cleanup } from '../core/helpers.mjs';

test('speech extraction repairs missing and corrupt files from a pinned archive while retaining unrelated files', { skip: process.platform !== 'win32' }, t => {
  const root = scratch('speech-repair'); t.after(() => cleanup(root));
  const installer = fileURLToPath(new URL('../../src/editor/speech/install.ps1', import.meta.url));
  const script = join(root, 'probe.ps1');
  writeFileSync(script, `param($Installer,$Scratch)
    $ErrorActionPreference='Stop'
    $speechRoot=Join-Path $Scratch 'runtime'
    $tokens=$null; $errors=$null
    $ast=[Management.Automation.Language.Parser]::ParseFile($Installer,[ref]$tokens,[ref]$errors)
    if($errors.Count){throw ($errors | Out-String)}
    foreach($name in @('Get-SpeechDigest','Expand-Asset')) {
      $fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true)
      . ([scriptblock]::Create($fn.Extent.Text))
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    Add-Type -AssemblyName System.IO.Compression
    $archive=Join-Path $Scratch 'runtime.zip'
    $zip=[IO.Compression.ZipFile]::Open($archive,[IO.Compression.ZipArchiveMode]::Create)
    foreach($name in @('bin/a.dll','bin/b.dll')){
      $entry=$zip.CreateEntry($name); $writer=[IO.StreamWriter]::new($entry.Open()); $writer.Write('expected'); $writer.Dispose()
    }
    $zip.Dispose()
    $target=Expand-Asset $archive 'test'
    [IO.File]::WriteAllText((Join-Path $target 'bin/a.dll'),'corrupt')
    Remove-Item -LiteralPath (Join-Path $target 'bin/b.dll')
    [IO.File]::WriteAllText((Join-Path $target 'keep.txt'),'untouched')
    $again=Expand-Asset $archive 'test'
    if($again -ne $target){throw 'duplicate extraction'}
    foreach($name in @('bin/a.dll','bin/b.dll')){if([IO.File]::ReadAllText((Join-Path $target $name)) -ne 'expected'){throw 'not repaired'}}
    if([IO.File]::ReadAllText((Join-Path $target 'keep.txt')) -ne 'untouched'){throw 'unrelated file changed'}
    [IO.File]::WriteAllText((Join-Path $Scratch 'result.txt'),'ok')
  `);
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Installer', installer, '-Scratch', root], {
    windowsHide: true, encoding: 'utf8', timeout: 30000, env: { ...process.env, TEMP: root, TMP: root },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(join(root, 'result.txt'), 'utf8'), 'ok');
});
