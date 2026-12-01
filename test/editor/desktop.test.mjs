import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { prepareDesktop } from "../../src/editor/native/desktop.mjs";
import { scratch, cleanup } from "../core/helpers.mjs";

test(
  "desktop: build the actual Windows shell, cache it, reject non-local launch URLs before showing a window",
  {
    skip: process.platform !== "win32" || process.arch !== "x64",
  },
  async (t) => {
    const home = scratch("achat-desktop");
    t.after(() => cleanup(home));
    const executable = await prepareDesktop(home);
    assert.ok(existsSync(executable));
    assert.equal(await prepareDesktop(home), executable);
    // Exercise the actual C# clipboard selection without modifying the user's clipboard.
    const quotedExe = executable.replaceAll("'", "''");
    const clipboardPolicy = spawnSync('powershell.exe', ['-NoProfile', '-Command',
      `[void][Reflection.Assembly]::LoadFrom('${quotedExe}'); $m = [Reflection.Assembly]::LoadFrom('${quotedExe}').GetType('EditorWindow').GetMethod('ClipboardKind'); @($m.Invoke($null,@($false,$true,$true)); $m.Invoke($null,@($true,$true,$true)); $m.Invoke($null,@($false,$false,$true))) | ConvertTo-Json -Compress`],
      { windowsHide: true, encoding: 'utf8', timeout: 15000, env: { ...process.env, TEMP: home, TMP: home } });
    assert.equal(clipboardPolicy.status, 0, clipboardPolicy.stderr);
    assert.deepEqual(JSON.parse(clipboardPolicy.stdout), ['text', 'files', 'image']);
    const quotedHome = home.replaceAll("'", "''");
    const folderInputs = [home, `"${home}"`, `${home}\t`, `${home}\n`, `${home}<bad>`, `${home}|bad`, '.', '', null, join(home, 'missing')];
    const encodedFolders = Buffer.from(JSON.stringify(folderInputs), 'utf8').toString('base64');
    const folderHints = spawnSync('powershell.exe', ['-NoProfile', '-Command',
      `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $m = [Reflection.Assembly]::LoadFrom('${quotedExe}').GetType('EditorWindow').GetMethod('InitialProjectFolder'); $inputs = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedFolders}')) | ConvertFrom-Json; @(foreach ($value in $inputs) { $parameters = New-Object object[] 1; $parameters[0] = $value; [pscustomobject]@{value=$m.Invoke($null,$parameters)} }) | ConvertTo-Json -Compress`],
      { windowsHide: true, encoding: 'utf8', timeout: 15000, env: { ...process.env, TEMP: home, TMP: home } });
    assert.equal(folderHints.status, 0, folderHints.stderr);
    assert.deepEqual(JSON.parse(folderHints.stdout).map(x => x.value), [home, ...folderInputs.slice(1).map(() => null)],
      'invalid optional folder hints never prevent the Windows picker from opening');
    const clipboardRelease = spawnSync('powershell.exe', ['-NoProfile', '-Command',
      `$ErrorActionPreference = 'Stop'; $m = [Reflection.Assembly]::LoadFrom('${quotedExe}').GetType('EditorWindow').GetMethod('ReleaseClipboardFile'); $owned = New-Object 'System.Collections.Generic.HashSet[string]'; $copy = Join-Path '${quotedHome}' 'copy.png'; $keep = Join-Path '${quotedHome}' 'keep.png'; $foreign = Join-Path '${quotedHome}' 'user-file.png'; foreach ($f in @($copy,$keep,$foreign)) { [IO.File]::WriteAllText($f,'test') }; [void]$owned.Add($copy); [void]$owned.Add($keep); function Release-Test($file,$keepFile) { $parameters = New-Object object[] 3; $parameters[0] = $owned.PSObject.BaseObject; $parameters[1] = $file.PSObject.BaseObject; $parameters[2] = $keepFile.PSObject.BaseObject; $m.Invoke($null,$parameters) }; Release-Test $copy $false; Release-Test $keep $true; Release-Test $foreign $false; @{copiedRemoved=!(Test-Path -LiteralPath $copy); referenceKept=(Test-Path -LiteralPath $keep); foreignKept=(Test-Path -LiteralPath $foreign); tracked=$owned.Count} | ConvertTo-Json -Compress`],
      { windowsHide: true, encoding: 'utf8', timeout: 15000, env: { ...process.env, TEMP: home, TMP: home } });
    assert.equal(clipboardRelease.status, 0, clipboardRelease.stderr);
    assert.deepEqual(JSON.parse(clipboardRelease.stdout), { copiedRemoved: true, referenceKept: true, foreignKept: true, tracked: 0 });
    for (const url of [
      "https://example.com/",
      "http://localhost:1234/",
      "http://user@127.0.0.1:1234/",
    ]) {
      const result = spawnSync(
        executable,
        [url, join(home, "view"), join(home, "ready")],
        { windowsHide: true, timeout: 5000 },
      );
      assert.equal(result.status, 2);
    }
    assert.equal(existsSync(join(home, "view")), false);
    for (const [action, target] of [
      ["--open-web", "file:///C:/Windows/notepad.exe"],
      ["--open-web", "javascript:alert(1)"],
      ["--open-web", "shell:AppsFolder"],
      ["--open-web", "https://user:pass@example.org"],
      ["--reveal", "shell:AppsFolder"],
      ["--reveal", join(home, "missing.exe")],
    ]) {
      const result = spawnSync(executable, [action, target], { windowsHide: true, timeout: 5000 });
      assert.equal(result.status, 2, target);
    }
  },
);
