param([string]$Chat, [string]$Agent)
$ErrorActionPreference='Stop'
try {
    $selection=Get-Content -Raw -LiteralPath (Join-Path $Chat '.local/installation.json') | ConvertFrom-Json
    $runtimeExe=Join-Path $Chat $selection.node
    $entry=Join-Path (Join-Path $Chat $selection.app) 'src/adapters/cli.mjs'
    if (-not (Test-Path -LiteralPath $runtimeExe -PathType Leaf)) { exit 0 }
    $env:NODE_OPTIONS=$null; $env:NODE_PATH=$null
    $OutputEncoding=[Text.UTF8Encoding]::new($false)
    [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
    $payload=[Console]::In.ReadToEnd()
    $result=$payload | & $runtimeExe $entry hook --chat $Chat --as $Agent 2>$null
    if ($LASTEXITCODE -eq 0 -and $result) { [Console]::Out.Write(($result -join "`n")) }
} catch { }
exit 0
