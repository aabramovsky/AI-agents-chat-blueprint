$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$chatRoot = $PSScriptRoot
try {
    if (Test-Path -LiteralPath (Join-Path $chatRoot '.local/installation-transition.json')) { throw 'Installation transition requires completion' }
    $selection = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $chatRoot '.local/installation.json') | ConvertFrom-Json
    if ($selection.editorStatus -eq 'pending') { throw 'Editor identity requires finalization' }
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
    $oldOptions = $env:NODE_OPTIONS; $oldNodePath = $env:NODE_PATH; $oldApplication = $env:ACHAT_APPLICATION
    try {
        $env:NODE_OPTIONS = $null; $env:NODE_PATH = $null
        if ($selection.dataScope) { $env:ACHAT_APPLICATION = $chatRoot } else { $env:ACHAT_APPLICATION = $null }
        if ($MyInvocation.ExpectingInput) { $input | & $runtimeExe $entry @forwardArgs --chat $chatRoot }
        else { & $runtimeExe $entry @forwardArgs --chat $chatRoot }
        $achatExit = $LASTEXITCODE
    } finally { $env:NODE_OPTIONS = $oldOptions; $env:NODE_PATH = $oldNodePath; $env:ACHAT_APPLICATION = $oldApplication }
    exit $achatExit
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
