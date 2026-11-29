$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$chatRoot = $PSScriptRoot
try {
    $selection = Get-Content -Raw -LiteralPath (Join-Path $chatRoot '.local/installation.json') | ConvertFrom-Json
    foreach ($relativePath in @($selection.node, $selection.app)) {
        if ([string]::IsNullOrWhiteSpace($relativePath) -or [IO.Path]::IsPathRooted($relativePath) -or ($relativePath -split '[/\\]') -contains '..') { throw 'Invalid installation selection' }
    }
    $runtimeExe = Join-Path $chatRoot $selection.node
    $entry = Join-Path (Join-Path $chatRoot $selection.app) 'src/cli/achat.mjs'
    $forwardArgs = @($args)
    if ($forwardArgs.Count -gt 0 -and $forwardArgs[0] -eq 'adapter') {
        $entry=Join-Path (Join-Path $chatRoot $selection.app) 'src/adapters/cli.mjs'
        $forwardArgs=@($forwardArgs | Select-Object -Skip 1)
    }
    if (-not (Test-Path -LiteralPath $runtimeExe -PathType Leaf)) { throw 'Local Node runtime is missing; run the installer again.' }
    $oldOptions = $env:NODE_OPTIONS; $oldNodePath = $env:NODE_PATH
    try {
        $env:NODE_OPTIONS = $null; $env:NODE_PATH = $null
        & $runtimeExe $entry @forwardArgs --chat $chatRoot
        $achatExit = $LASTEXITCODE
    } finally { $env:NODE_OPTIONS = $oldOptions; $env:NODE_PATH = $oldNodePath }
    exit $achatExit
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
