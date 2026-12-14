[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Root,
    [Parameter(Mandatory=$true,ParameterSetName='Archive')][string]$Archive,
    [Parameter(Mandatory=$true,ParameterSetName='Executable')][string]$Executable,
    [Parameter(Mandatory=$true,ParameterSetName='Download')][switch]$Download
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$pin = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'release.json') -Raw -Encoding utf8 | ConvertFrom-Json
. (Join-Path $PSScriptRoot 'installation.ps1')
$installation = Get-OpenCodeInstallation $Root
if ($env:OS -ne 'Windows_NT' -or [IntPtr]::Size -ne 8 -or ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64')) {
    throw 'The optional OpenCode package is for Windows x64.'
}

if ($Archive) {
    $Archive = [IO.Path]::GetFullPath($Archive)
    Assert-OpenCodeDigest $Archive $pin.archiveSha256
}
if ($Executable) {
    $Executable = [IO.Path]::GetFullPath($Executable)
    Assert-OpenCodeDigest $Executable $pin.executableSha256
}
if ($Download -and $PSCmdlet.ParameterSetName -ne 'Download') { throw 'Select a single OpenCode installation source.' }
if ($PSCmdlet.ParameterSetName -eq 'Download' -and -not $Download) { throw 'Download must be explicitly enabled.' }
$component = Join-Path $installation.Application '.local/opencode'
$destination = Join-Path $component $pin.version
$target = Join-Path $destination 'opencode.exe'
if (Test-Path -LiteralPath $destination) {
    Assert-OpenCodeDirectory $destination
    Assert-OpenCodeDigest $target $pin.executableSha256
    "OpenCode $($pin.version) is already installed at $target"
    exit 0
}
Assert-OpenCodeDirectory $component -Create
$stage = Join-Path $component ('.stage-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($stage) | Out-Null
$stagedExe = Join-Path $stage 'opencode.exe'
$downloaded = $null
try {
    if ($Download) {
        $downloaded = Join-Path $stage 'download.zip'
        Invoke-WebRequest -Uri $pin.url -UseBasicParsing -OutFile $downloaded
        Assert-OpenCodeDigest $downloaded $pin.archiveSha256
        $Archive = $downloaded
    }
    if ($Archive) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $zip = [IO.Compression.ZipFile]::OpenRead($Archive)
        try {
            if ($zip.Entries.Count -ne 1 -or $zip.Entries[0].FullName -cne 'opencode.exe' -or $zip.Entries[0].Length -ne $pin.executableBytes) {
                throw 'Unexpected OpenCode archive entries.'
            }
            [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.Entries[0],$stagedExe,$false)
        } finally { $zip.Dispose() }
    } else {
        [IO.File]::Copy($Executable,$stagedExe,$false)
    }
    Assert-OpenCodeDigest $stagedExe $pin.executableSha256
    if ($downloaded) { [IO.File]::Delete($downloaded) }
    [IO.Directory]::Move($stage,$destination)
    "OpenCode $($pin.version) installed at $target"
} finally {
    # The only files the script creates in its own staging directory.
    if (Test-Path -LiteralPath $stage) {
        Assert-OpenCodeDirectory $stage
        if (Test-Path -LiteralPath $stagedExe) { [IO.File]::Delete($stagedExe) }
        if ($downloaded -and (Test-Path -LiteralPath $downloaded)) { [IO.File]::Delete($downloaded) }
        [IO.Directory]::Delete($stage)
    }
}
