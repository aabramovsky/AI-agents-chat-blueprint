import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../core/atomic-file.mjs';

const psQuote = text => "'" + String(text).replace(/'/g, "''") + "'";
const shQuote = text => "'" + String(text).replace(/'/g, "'\\''") + "'";
const slashPath = file => file.replace(/\\/g, '/');
const withBom = text => '\uFEFF' + text;
const windows = lines => withBom([...lines, ''].join('\r\n'));
const shell = lines => [...lines, ''].join('\n');

/** Exact templates used by older Editor releases. Also used to recognise files before migration. */
export function directConversationFiles(node, cli) {
  const adapter = path.resolve(path.dirname(cli), '../adapters/cli.mjs');
  const files = {
    'chat.ps1': [
      "$ErrorActionPreference = 'Stop'",
      '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
      '$OutputEncoding = [Text.UTF8Encoding]::new($false)',
      '$oldOptions = $env:NODE_OPTIONS; $oldNodePath = $env:NODE_PATH',
      `$entry = ${psQuote(cli)}`,
      '$forwardArgs = @($args)',
      'if ($forwardArgs.Count -gt 0 -and $forwardArgs[0] -eq \'adapter\') {',
      `    $entry = ${psQuote(adapter)}`,
      '    $forwardArgs = @($forwardArgs | Select-Object -Skip 1)',
      '}',
      'try {',
      '    $env:NODE_OPTIONS = $null; $env:NODE_PATH = $null',
      `    & ${psQuote(node)} $entry @forwardArgs --chat $PSScriptRoot`,
      '    $achatExit = $LASTEXITCODE',
      '} finally { $env:NODE_OPTIONS = $oldOptions; $env:NODE_PATH = $oldNodePath }',
      'exit $achatExit', '',
    ].join('\r\n'),
    'chat.sh': [
      '#!/bin/sh',
      'dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
      `entry=${shQuote(cli)}`,
      `if [ "\${1:-}" = adapter ]; then shift; entry=${shQuote(adapter)}; fi`,
      `NODE_OPTIONS= NODE_PATH= exec ${shQuote(node)} "$entry" "$@" --chat "$dir"`, '',
    ].join('\n'),
  };
  return { 'chat.ps1': withBom(files['chat.ps1']), 'chat.sh': files['chat.sh'] };
}

/** Editor 0.4.2 wrote these exact files, before the adapter branch and PowerShell BOM. */
export function legacy042ConversationFiles(node, cli) {
  return {
    'chat.ps1': [
      "$ErrorActionPreference = 'Stop'",
      '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
      '$OutputEncoding = [Text.UTF8Encoding]::new($false)',
      '$oldOptions = $env:NODE_OPTIONS; $oldNodePath = $env:NODE_PATH',
      'try {',
      '    $env:NODE_OPTIONS = $null; $env:NODE_PATH = $null',
      `    & ${psQuote(node)} ${psQuote(cli)} @args --chat $PSScriptRoot`,
      '    $achatExit = $LASTEXITCODE',
      '} finally { $env:NODE_OPTIONS = $oldOptions; $env:NODE_PATH = $oldNodePath }',
      'exit $achatExit', '',
    ].join('\r\n'),
    'chat.sh': shell([
      '#!/bin/sh',
      'dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
      `NODE_OPTIONS= NODE_PATH= exec ${shQuote(node)} ${shQuote(cli)} "$@" --chat "$dir"`,
    ]),
  };
}

export function readRouteFile(file) {
  try {
    if (!lstatSync(file).isFile()) throw new Error(`Expected a regular file at ${file}`);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  return readFileSync(file);
}

export function publishRouteFile(file, bytes) {
  let mode;
  if (file.endsWith('.sh')) mode = 0o755;
  if (file.endsWith('.json')) {
    try { mode = lstatSync(file).mode & 0o777; }
    catch (error) { if (error.code !== 'ENOENT') throw error; mode = 0o600; }
  }
  writeAtomic(file, bytes, { mode });
}

export function ensureRouteFiles(root, files) {
  const updates = Object.entries(files).flatMap(([name, text]) => {
    const file = path.join(root, name);
    const current = readRouteFile(file);
    if (current && !current.equals(Buffer.from(text))) throw new Error(`Unrecognised managed route: ${file}`);
    return current ? [] : [[file, text]];
  });
  for (const [file, text] of updates) publishRouteFile(file, text);
}

/** A conversation always passes its own root, even though selection belongs to Application. */
export function managedConversationFiles({ application, home, rootId }) {
  return {
    'chat.ps1': windows([
      "$ErrorActionPreference = 'Stop'",
      '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
      '$OutputEncoding = [Text.UTF8Encoding]::new($false)',
      `$application = ${psQuote(application)}`,
      `$editor = ${psQuote(home)}`,
      `$rootId = ${psQuote(rootId)}`,
      '$oldOptions = $env:NODE_OPTIONS; $oldNodePath = $env:NODE_PATH; $oldApplication = $env:ACHAT_APPLICATION',
      'try {',
      "    if (Test-Path -LiteralPath (Join-Path $application '.local/installation-transition.json')) { throw 'Installation transition requires completion' }",
      "    $selection = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $application '.local/installation.json') | ConvertFrom-Json",
      "    $storage = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $editor 'storage.json') | ConvertFrom-Json",
      "    if ($selection.dataScope -ne 'editor' -or $selection.editorStatus -ne 'bound' -or $selection.editorHome -ne $editor -or $selection.editorRootId -cne $rootId -or $storage.rootId -cne $rootId) { throw 'Editor is not bound to this selection' }",
      "    $projects = (Join-Path $editor 'projects') + [IO.Path]::DirectorySeparatorChar",
      "    if (-not $PSScriptRoot.StartsWith($projects, [StringComparison]::OrdinalIgnoreCase)) { throw 'Conversation is outside the selected Editor' }",
      '    foreach ($value in @($selection.node, $selection.app)) {',
      "        if ($value -isnot [string] -or $value -cnotmatch '^[A-Za-z0-9._/-]+$' -or ($value -split '/') -contains '' -or ($value -split '/') -contains '.' -or ($value -split '/') -contains '..') { throw 'Invalid installation path' }",
      '    }',
      '    $runtime = Join-Path $application $selection.node',
      '    $release = Join-Path $application $selection.app',
      '    $forward = @($args)',
      "    $entry = Join-Path $release 'src/cli/achat.mjs'",
      "    if ($forward.Count -gt 0 -and $forward[0] -eq 'adapter') {",
      "        $entry = Join-Path $release 'src/adapters/cli.mjs'",
      '        $forward = @($forward | Select-Object -Skip 1)',
      '    }',
      '    $env:NODE_OPTIONS = $null; $env:NODE_PATH = $null; $env:ACHAT_APPLICATION = $application',
      "    if ($MyInvocation.ExpectingInput) { $input | & $runtime $entry @forward --chat $PSScriptRoot }",
      '    else { & $runtime $entry @forward --chat $PSScriptRoot }',
      '    $status = $LASTEXITCODE',
      '} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }',
      'finally { $env:NODE_OPTIONS = $oldOptions; $env:NODE_PATH = $oldNodePath; $env:ACHAT_APPLICATION = $oldApplication }',
      'exit $status',
    ]),
    'chat.sh': shell([
      '#!/bin/sh', 'set -eu',
      'dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)',
      `application=${shQuote(slashPath(application))}`,
      `editor=${shQuote(slashPath(home))}`,
      `root_id=${shQuote(rootId)}`,
      `editor_binding=${shQuote(`  "editorHome": ${JSON.stringify(home)},`)}`,
      'fail() { echo "$1" >&2; exit 1; }',
      '[ ! -e "$application/.local/installation-transition.json" ] || fail "Installation transition requires completion"',
      'selection=$(cat "$application/.local/installation.json")',
      `printf '%s\\n' "$selection" | grep -Fxq -- "$editor_binding" || fail "Editor path differs from the selected installation"`,
      'projects=$(CDPATH= cd -- "$editor/projects" && pwd -P)',
      'case "$dir" in "$projects/"*) ;; *) fail "Conversation is outside the selected Editor";; esac',
      `field() { printf '%s\\n' "$1" | sed -n 's/^  "'"$2"'": "\\([^"]*\\)",*$/\\1/p'; }`,
      'storage=$(cat "$editor/storage.json")',
      '[ "$(field "$selection" dataScope)" = editor ] && [ "$(field "$selection" editorStatus)" = bound ] &&',
      '  [ "$(field "$selection" editorRootId)" = "$root_id" ] && [ "$(field "$storage" rootId)" = "$root_id" ] || fail "Editor is not bound to this selection"',
      'node=$(field "$selection" node); app=$(field "$selection" app)',
      'for relative in "$node" "$app"; do',
      '    case "$relative" in ""|/*|*/|*//*|*[!A-Za-z0-9._/-]*) fail "Invalid installation path";; esac',
      '    case "/$relative/" in */../*|*/./*) fail "Invalid installation path";; esac',
      'done',
      'entry="$application/$app/src/cli/achat.mjs"',
      'if [ "${1:-}" = adapter ]; then shift; entry="$application/$app/src/adapters/cli.mjs"; fi',
      'unset NODE_OPTIONS NODE_PATH',
      'export ACHAT_APPLICATION="$application"',
      'exec "$application/$node" "$entry" "$@" --chat "$dir"',
    ]),
  };
}

export function managedHookFiles() {
  return {
    'hook.ps1': windows([
      'param([string]$Agent)',
      "$ErrorActionPreference = 'Stop'",
      'try {',
      '    $OutputEncoding = [Text.UTF8Encoding]::new($false)',
      '    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
      '    [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)',
      '    $request = [Console]::In.ReadToEnd()',
      "    $response = $request | & (Join-Path $PSScriptRoot 'chat.ps1') adapter hook --as $Agent 2>$null",
      '    if ($LASTEXITCODE -eq 0 -and $response) { [Console]::Out.Write(($response -join "`n")) }',
      '} catch { }', 'exit 0',
    ]),
    'hook.sh': shell([
      '#!/bin/sh',
      'dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 0',
      '"$dir/chat.sh" adapter hook --as "$1" 2>/dev/null',
      'exit 0',
    ]),
  };
}

export function managedHookInvocation(root, id, platform = process.platform) {
  if (platform === 'win32') return { command: path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'hook.ps1'), '-Agent', id] };
  return { command: '/bin/sh', args: [path.join(root, 'hook.sh'), id] };
}
