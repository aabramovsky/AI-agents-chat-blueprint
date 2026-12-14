[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'installation.ps1')
$installation = Get-OpenCodeInstallation $Root
$selection = $installation.Selection
$pin = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'release.json') -Raw -Encoding utf8 | ConvertFrom-Json
if ($selection.node -cnotmatch '^\.local/runtime/[A-Za-z0-9_.-]+/node\.exe$' -or
    $selection.app -cnotmatch '^app/releases/[A-Za-z0-9][A-Za-z0-9_.-]*$') {
    throw 'The selected Application runtime path is invalid.'
}
$node = Join-Path $installation.Application $selection.node
$release = Join-Path $installation.Application $selection.app
$openCode = Join-Path $installation.Application ('.local/opencode/' + $pin.version + '/opencode.exe')
Assert-OpenCodeDirectory (Split-Path -Parent $node)
Assert-OpenCodeDirectory $release
Assert-OpenCodeDirectory (Split-Path -Parent $openCode)
Assert-OpenCodeDigest $node $selection.nodeSha256
Assert-OpenCodeDigest $openCode $pin.executableSha256
$entry = Join-Path $release 'src/editor/providers/opencode-profile.mjs'
$data = Join-Path $installation.Editor 'state/providers/opencode'
$oldOptions = $env:NODE_OPTIONS
$oldNodePath = $env:NODE_PATH
try {
    [Environment]::SetEnvironmentVariable('NODE_OPTIONS',$null,'Process')
    [Environment]::SetEnvironmentVariable('NODE_PATH',$null,'Process')
    & $node $entry login $installation.Application $data
    $code = $LASTEXITCODE
} finally {
    [Environment]::SetEnvironmentVariable('NODE_OPTIONS',$oldOptions,'Process')
    [Environment]::SetEnvironmentVariable('NODE_PATH',$oldNodePath,'Process')
}
exit $code
