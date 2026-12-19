[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '../opencode/installation.ps1')
$install = Get-OpenCodeInstallation $Root
$browser = Join-Path ([IO.Path]::GetFullPath($Root)) 'Browser'
$script = Join-Path $browser 'tools/browser.ps1'
Assert-OpenCodeDirectory (Join-Path $browser 'tools')
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script open
if ($LASTEXITCODE -ne 0) { throw 'Could not open Browser for Agents.' }
$node = Join-Path $install.Application $install.Selection.node
& $node (Join-Path $PSScriptRoot 'share.mjs') $install.Application (Join-Path $browser 'app')
if ($LASTEXITCODE -ne 0) { throw 'Sharing session ended with an error.' }
