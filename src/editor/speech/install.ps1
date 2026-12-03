[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$EditorHome,
    [Parameter(Mandatory=$true)][string]$RuntimeRoot,
    [ValidateSet('auto','cpu','gpu')][string]$Device = 'auto',
    [string]$CacheDirectory
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$speechHome = [IO.Path]::GetFullPath($EditorHome)
$speechRoot = [IO.Path]::GetFullPath($RuntimeRoot)
if ($env:OS -ne 'Windows_NT' -or [IntPtr]::Size -ne 8) { throw 'This voice installer supports Windows x64.' }
$lock = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'runtime-lock.json') | ConvertFrom-Json
if (-not $CacheDirectory) { $CacheDirectory = Join-Path $speechHome 'cache/speech-downloads' }
$speechCache = [IO.Path]::GetFullPath($CacheDirectory)
[IO.Directory]::CreateDirectory($speechCache) | Out-Null
[IO.Directory]::CreateDirectory($speechRoot) | Out-Null
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Get-SpeechDigest([string]$File) {
    $stream=[IO.File]::OpenRead($File); $hash=[Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-','').ToLowerInvariant() }
    finally { $stream.Dispose(); $hash.Dispose() }
}

function Get-Asset($item) {
    $target = Join-Path $speechCache $item.file
    if ((Test-Path -LiteralPath $target) -and (Get-SpeechDigest $target) -ne $item.sha256) {
        Remove-Item -LiteralPath $target -Force
    }
    if (-not (Test-Path -LiteralPath $target)) {
        Write-Host "Downloading $($item.file)"
        $partial = "$target.partial-$([Guid]::NewGuid().ToString('N'))"
        try {
            Invoke-WebRequest -UseBasicParsing -Uri $item.url -OutFile $partial
            if ((Get-SpeechDigest $partial) -ne $item.sha256) { throw "Checksum mismatch: $($item.file)" }
            [IO.File]::Move($partial, $target)
        } finally { if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial -Force } }
    }
    if ((Get-SpeechDigest $target) -ne $item.sha256) { throw "Checksum mismatch: $($item.file)" }
    return $target
}
function Expand-Asset($archive, $name) {
    $digest = Get-SpeechDigest $archive
    $target = Join-Path $speechRoot ($name + '-' + $digest.Substring(0,12))
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Directory]::CreateDirectory($target) | Out-Null
    $zip = [IO.Compression.ZipFile]::OpenRead($archive)
    try {
        foreach ($entry in $zip.Entries) {
            if (-not $entry.Name) { continue }
            $file = [IO.Path]::GetFullPath((Join-Path $target $entry.FullName))
            if (-not $file.StartsWith($target.TrimEnd('\','/') + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'Unsafe archive entry' }
            $stream = $entry.Open(); $hash = [Security.Cryptography.SHA256]::Create()
            try { $expected = [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-','') }
            finally { $stream.Dispose(); $hash.Dispose() }
            if ((Test-Path -LiteralPath $file -PathType Leaf) -and (Get-SpeechDigest $file) -eq $expected) { continue }
            [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file)) | Out-Null
            $stagedFile = "$file.repair-$([Guid]::NewGuid().ToString('N'))"
            try {
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $stagedFile, $false)
                if ((Get-SpeechDigest $stagedFile) -ne $expected) { throw 'Voice extraction checksum mismatch' }
                if (Test-Path -LiteralPath $file) { [IO.File]::Replace($stagedFile, $file, [NullString]::Value) } else { [IO.File]::Move($stagedFile, $file) }
            } finally { if (Test-Path -LiteralPath $stagedFile) { Remove-Item -LiteralPath $stagedFile -Force } }
        }
    } finally { $zip.Dispose() }
    return $target
}
$cuda = $Device -eq 'gpu'
if ($Device -eq 'auto') {
    $probe = Get-Command nvidia-smi -ErrorAction SilentlyContinue
    if ($probe) {
        $probeId = [Guid]::NewGuid().ToString('N')
        $gpuCheck = Start-Process -FilePath $probe.Source -ArgumentList '--query-gpu=name','--format=csv,noheader' -WindowStyle Hidden -Wait -PassThru `
            -RedirectStandardOutput (Join-Path $speechCache "$probeId.out") -RedirectStandardError (Join-Path $speechCache "$probeId.err")
        $cuda = $gpuCheck.ExitCode -eq 0
        Remove-Item -LiteralPath (Join-Path $speechCache "$probeId.out"),(Join-Path $speechCache "$probeId.err") -Force
    }
}
$whisperAsset = if ($cuda) { $lock.whisperCuda } else { $lock.whisperCpu }
$whisperDir = Expand-Asset (Get-Asset $whisperAsset) 'whisper-1.9.1'
$ffmpegDir = Expand-Asset (Get-Asset $lock.ffmpeg) 'ffmpeg-0.6.0'
$exe = @(Get-ChildItem -LiteralPath $whisperDir -Recurse -Filter 'whisper-cli.exe')[0].FullName
$ffmpeg = @(Get-ChildItem -LiteralPath $ffmpegDir -Recurse -Filter 'ffmpeg*.exe')[0].FullName
if (-not $exe -or -not $ffmpeg) { throw 'Voice archive is missing an executable.' }
$models = Join-Path $speechRoot 'models'
[IO.Directory]::CreateDirectory($models) | Out-Null
foreach ($asset in @($lock.model, $lock.vad)) {
    $target = Join-Path $models $asset.file
    if (-not (Test-Path -LiteralPath $target) -or (Get-SpeechDigest $target) -ne $asset.sha256) {
        $repair = "$target.repair-$([Guid]::NewGuid().ToString('N'))"
        try {
            Copy-Item -LiteralPath (Get-Asset $asset) -Destination $repair
            if (Test-Path -LiteralPath $target) { [IO.File]::Replace($repair, $target, [NullString]::Value) } else { [IO.File]::Move($repair, $target) }
        } finally { if (Test-Path -LiteralPath $repair) { Remove-Item -LiteralPath $repair -Force } }
    }
}
foreach ($probe in @(@{exe=$exe;arg='--help'}, @{exe=$ffmpeg;arg='-version'})) {
    $probeId = [Guid]::NewGuid().ToString('N')
    $checked = Start-Process -FilePath $probe.exe -ArgumentList $probe.arg -WindowStyle Hidden -Wait -PassThru `
        -RedirectStandardOutput (Join-Path $speechCache "$probeId.out") -RedirectStandardError (Join-Path $speechCache "$probeId.err")
    Remove-Item -LiteralPath (Join-Path $speechCache "$probeId.out"),(Join-Path $speechCache "$probeId.err") -Force
    if ($checked.ExitCode -ne 0) { throw 'Voice executable could not start.' }
}
$configDir = Join-Path $speechHome 'config'
[IO.Directory]::CreateDirectory($configDir) | Out-Null
$settingsPath = Join-Path $configDir 'speech.json'
$settings = [ordered]@{ v=1; enabled=$true; engine='whisper.cpp'; executable=$exe; ffmpeg=$ffmpeg;
    model=(Join-Path $models $lock.model.file); vadModel=(Join-Path $models $lock.vad.file);
    language='ru'; device=$Device; threads=8 }
if (Test-Path -LiteralPath $settingsPath) {
    $old = Get-Content -Raw -Encoding UTF8 -LiteralPath $settingsPath | ConvertFrom-Json
    foreach ($key in @('enabled','language','glossary')) { if ($old.PSObject.Properties.Name -contains $key) { $settings[$key] = $old.$key } }
}
$staged = "$settingsPath.new-$([Guid]::NewGuid().ToString('N'))"
[IO.File]::WriteAllText($staged, (($settings | ConvertTo-Json -Depth 4) + "`n"), [Text.UTF8Encoding]::new($false))
if (Test-Path -LiteralPath $settingsPath) { [IO.File]::Replace($staged, $settingsPath, [NullString]::Value) } else { [IO.File]::Move($staged, $settingsPath) }
Write-Host 'Voice recognition installed. Audio stays on this computer. No restart required for speech settings.'
