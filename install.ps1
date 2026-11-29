[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Target,
    [string]$RuntimeArchive,
    [switch]$Rollback
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Text.UTF8Encoding]::new($false)
function Get-Digest([string]$LiteralPath) {
    $stream=[IO.File]::OpenRead($LiteralPath)
    $algorithm=[Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($algorithm.ComputeHash($stream))).Replace('-', '').ToLowerInvariant() }
    finally { $algorithm.Dispose(); $stream.Dispose() }
}
$sourceRoot = $PSScriptRoot
$targetRoot = [IO.Path]::GetFullPath($Target)
$localDir = Join-Path $targetRoot '.local'
[IO.Directory]::CreateDirectory($localDir) | Out-Null
$oldOptions=$env:NODE_OPTIONS; $oldNodePath=$env:NODE_PATH
try {
    $env:NODE_OPTIONS=$null; $env:NODE_PATH=$null
    if ($Rollback) {
        $selection = Get-Content -Raw -LiteralPath (Join-Path $localDir 'installation.json') | ConvertFrom-Json
        $runtimeExe = Join-Path $targetRoot $selection.node
        & $runtimeExe (Join-Path $sourceRoot 'bootstrap/install.mjs') --target $targetRoot --rollback
        exit $LASTEXITCODE
    }
    $lockSpec = Get-Content -Raw -LiteralPath (Join-Path $sourceRoot 'runtime-lock.json') | ConvertFrom-Json
    $machineArch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    $runtimeArch = switch ($machineArch.ToUpperInvariant()) { 'AMD64' { 'x64' } 'ARM64' { 'arm64' } default { throw "Unsupported architecture $machineArch" } }
    $platform = $lockSpec.platforms.("win32-$runtimeArch")
    if (-not $platform) { throw 'No pinned runtime for this platform' }
    $stage = Join-Path $localDir ('bootstrap-' + [Guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($stage) | Out-Null
    $archive = Join-Path $stage $platform.archive
    if ($RuntimeArchive) { Copy-Item -LiteralPath ([IO.Path]::GetFullPath($RuntimeArchive)) -Destination $archive }
    else {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -UseBasicParsing -Uri ("https://nodejs.org/dist/" + $lockSpec.version + '/' + $platform.archive) -OutFile $archive
    }
    if ((Get-Digest $archive) -ne $platform.sha256) { throw 'Node archive checksum mismatch; nothing activated' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($archive)
    try {
        $prefix = [IO.Path]::GetFileNameWithoutExtension($platform.archive)
        foreach ($entryName in @('node.exe','LICENSE')) {
            $entry=$zip.GetEntry("$prefix/$entryName")
            if (-not $entry) { throw "Missing runtime entry $entryName" }
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $stage $entryName), $false)
        }
    } finally { $zip.Dispose() }
    $candidate = Join-Path $stage 'node.exe'
    if ((& $candidate --version) -ne $lockSpec.version -or $LASTEXITCODE -ne 0) { throw 'Runtime does not run at pinned version' }
    $runtimeDir = Join-Path $localDir ("runtime/node-" + $lockSpec.version + "-win-$runtimeArch")
    [IO.Directory]::CreateDirectory($runtimeDir) | Out-Null
    foreach ($entryName in @('node.exe','LICENSE')) {
        $destination=Join-Path $runtimeDir $entryName
        if (Test-Path -LiteralPath $destination) {
            if ((Get-Digest $destination) -ne (Get-Digest (Join-Path $stage $entryName))) { throw "Existing runtime differs: $destination. Preserve it and install into a new target or diagnose corruption." }
        } else { Copy-Item -LiteralPath (Join-Path $stage $entryName) -Destination $destination }
    }
    $runtimeExe=Join-Path $runtimeDir 'node.exe'
    & $runtimeExe (Join-Path $sourceRoot 'bootstrap/install.mjs') --target $targetRoot --package $sourceRoot --node $runtimeExe
    $achatExit=$LASTEXITCODE
    if ($achatExit -ne 0) { throw "Installation failed ($achatExit); previous selection retained" }
    # Staging is retained on failure for diagnosis, and cleaned only after success.
    foreach ($entryName in @($platform.archive,'node.exe','LICENSE')) { Remove-Item -LiteralPath (Join-Path $stage $entryName) }
    Remove-Item -LiteralPath $stage
    exit 0
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
finally { $env:NODE_OPTIONS=$oldOptions; $env:NODE_PATH=$oldNodePath }
