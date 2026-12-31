import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, renameSync, readdirSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { prepareDesktop, nativeTexts, NATIVE_KEYS, windowsSoundReader, windowEnvironment } from "../../src/editor/native/desktop.mjs";
import { scratch, cleanup } from "../core/helpers.mjs";

test("desktop message files: refuse new collisions and changed targets, replace only a confirmed file", {
  skip: process.platform !== "win32" || process.arch !== "x64",
}, async t => {
  const home = scratch("achat-save-message");
  t.after(() => cleanup(home));
  const executable = await prepareDesktop(home);
  const dir = join(home, "files");
  mkdirSync(dir);
  const probe = spawnSync("powershell.exe", ["-NoProfile", "-Command", `
    $ErrorActionPreference = 'Stop'
    $write = [Reflection.Assembly]::LoadFrom($env:TEST_EXE).GetType('EditorWindow').GetMethod('WriteMessage', [Reflection.BindingFlags]'Static,NonPublic')
    $file = [IO.Path]::Combine($env:TEST_DIR, 'message.txt')
    $html = [IO.Path]::Combine($env:TEST_DIR, 'message.html')
    $write.Invoke($null, @($html, '<p>hello</p>', $null))
    [IO.File]::WriteAllText($file, 'other')
    try { $write.Invoke($null, @($file, 'unexpected', $null)) } catch [IO.IOException] {}
    if ([IO.File]::ReadAllText($file) -ne 'other') { throw 'collision' }
    $seen = [IO.FileInfo]::new($file)
    [void]$seen.Exists
    [IO.File]::WriteAllText($file, 'updated by another application')
    try { $write.Invoke($null, @($file, 'unexpected', $seen)) } catch [IO.IOException] {}
    if ([IO.File]::ReadAllText($file) -ne 'updated by another application') { throw 'changed target' }
    $seen = [IO.FileInfo]::new($file)
    [void]$seen.Exists
    $hold = [IO.File]::OpenRead($file)
    try {
      try { $write.Invoke($null, @($file, 'locked', $seen)) } catch [IO.IOException] {}
    } finally { $hold.Dispose() }
    if ([IO.File]::ReadAllText($file) -ne 'updated by another application') { throw 'locked file' }
    $write.Invoke($null, @($file, 'confirmed', $seen))
  `], { windowsHide: true, encoding: "utf8", timeout: 20000, env: { ...process.env, TEST_EXE: executable, TEST_DIR: dir } });
  assert.equal(probe.status, 0, probe.stderr || String(probe.error));
  assert.deepEqual(readdirSync(dir).sort(), ["message.html", "message.txt"]);
  assert.equal(readFileSync(join(dir, "message.txt"), "utf8"), "confirmed");
  assert.equal(readFileSync(join(dir, "message.html"), "utf8"), "<p>hello</p>");
});

test("desktop: read a local sound through the verified handle and recover a missing cached EXE", {
  skip: process.platform !== "win32" || process.arch !== "x64",
}, async t => {
  const home = scratch("achat-sound-reader");
  t.after(() => cleanup(home));
  const sound = join(home, 'melody.wav');
  const data = readFileSync(new URL('../../src/editor/ui/sounds/finished.wav', import.meta.url));
  writeFileSync(sound, data);
  const read = windowsSoundReader(home);
  assert.deepEqual(await read(sound), data);
  const exe = await prepareDesktop(home);
  renameSync(exe, exe + '.held');
  assert.equal(await read(sound), null);
  assert.deepEqual(await read(sound), data);
  assert.notEqual(await prepareDesktop(home), exe);
  assert.ok(existsSync(exe + '.held'));
  const stop = new AbortController();
  const pending = read(sound, { signal: stop.signal });
  const other = read(sound);
  // Let the warm reader start its helper, then close just that request.
  queueMicrotask(() => stop.abort());
  assert.equal(await pending, null);
  assert.deepEqual(await other, data);
  assert.equal(await read(sound, { signal: stop.signal }), null);
  assert.deepEqual(await read(sound), data);
});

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
    const quotedExe = executable.replaceAll("'", "''");
    // Use the shipping shell helper on unshown controls before a handle or a browser core exists.
    const env = windowEnvironment('graphite');
    assert.equal(env.WEBVIEW2_DEFAULT_BACKGROUND_COLOR, 'FF1C1F25');
    assert.equal(windowEnvironment('unknown').WEBVIEW2_DEFAULT_BACKGROUND_COLOR, 'FFF4EEDF');
    const startup = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-Command', `
      $ErrorActionPreference = 'Stop'
      Add-Type -AssemblyName System.Windows.Forms
      $assembly = [Reflection.Assembly]::LoadFrom('${quotedExe}')
      $method = $assembly.GetType('EditorWindow').GetMethod('SetWindowBackground', [Reflection.BindingFlags]'Static,NonPublic')
      [void][Reflection.Assembly]::LoadFrom((Join-Path (Split-Path $assembly.Location) 'Microsoft.Web.WebView2.WinForms.dll'))
      $form = New-Object System.Windows.Forms.Form
      $view = New-Object Microsoft.Web.WebView2.WinForms.WebView2
      try {
        $method.Invoke($null, @($form.PSObject.BaseObject, $view.PSObject.BaseObject))
        @($form.BackColor.ToArgb().ToString('X8'), $view.BackColor.ToArgb().ToString('X8'),
          $view.DefaultBackgroundColor.ToArgb().ToString('X8'), $form.IsHandleCreated,
          ($null -eq $view.CoreWebView2)) | ConvertTo-Json -Compress
      } finally { $view.Dispose(); $form.Dispose() }
    `], { windowsHide: true, encoding: 'utf8', timeout: 15000, env: { ...env, TEMP: home, TMP: home } });
    assert.equal(startup.status, 0, startup.stderr);
    assert.deepEqual(JSON.parse(startup.stdout), ['FF1C1F25','FF1C1F25','FF1C1F25',false,true]);
    // Exercise the actual C# clipboard selection without modifying the user's clipboard.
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
    // The window's labels come only from the --ui-texts file: native.* strings are taken, anything else is ignored,
    // and an unreadable file leaves the keys visible instead of a hidden second dictionary.
    const english = nativeTexts("en");
    writeFileSync(join(home, "texts-en.json"), JSON.stringify(english), "utf8");
    writeFileSync(join(home, "texts-mixed.json"), JSON.stringify({ "native.tray.show": 5, "ui.app.title": "x", "native.clipboard.screenshot": "a/b" }), "utf8");
    writeFileSync(join(home, "texts-broken.json"), "{", "utf8");
    const labels = spawnSync('powershell.exe', ['-NoProfile', '-Command',
      `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $u = [Reflection.Assembly]::LoadFrom('${quotedExe}').GetType('UiTexts'); $f = [Reflection.BindingFlags]'Static,NonPublic'; function Get-Label($k) { $u.GetMethod('Get',$f).Invoke($null,@($k)) }; function Get-FileLabel { $u.GetMethod('FileName',$f).Invoke($null,@('native.clipboard.screenshot','Screenshot')) }; function Read-Labels($p) { [void]$u.GetMethod('Load',$f).Invoke($null,@([string](Join-Path '${quotedHome}' $p))) }; $keys = '${NATIVE_KEYS.join(",")}'.Split(','); $before = Get-Label 'native.tray.show'; Read-Labels 'texts-en.json'; $en = [ordered]@{}; foreach ($k in $keys) { $en[$k] = Get-Label $k }; $enFile = Get-FileLabel; Read-Labels 'texts-mixed.json'; $mixed = @((Get-Label 'native.tray.show'), (Get-Label 'ui.app.title'), (Get-FileLabel)); Read-Labels 'texts-broken.json'; @{before=$before; en=$en; enFile=$enFile; mixed=$mixed; broken=(Get-Label 'native.window.title')} | ConvertTo-Json -Compress`],
      { windowsHide: true, encoding: 'utf8', timeout: 15000, env: { ...process.env, TEMP: home, TMP: home } });
    assert.equal(labels.status, 0, labels.stderr);
    const shown = JSON.parse(labels.stdout);
    assert.equal(shown.before, "native.tray.show", "without a texts file the shell shows keys, not built-in Russian");
    assert.deepEqual(shown.en, english);
    assert.ok(Object.values(shown.en).every((text) => text && !/[А-Яа-яЁё]/.test(text)), "English labels contain no Russian text");
    assert.equal(shown.enFile, english["native.clipboard.screenshot"]);
    assert.deepEqual(shown.mixed, ["native.tray.show", "ui.app.title", "Screenshot"]);
    assert.equal(shown.broken, "native.window.title");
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
