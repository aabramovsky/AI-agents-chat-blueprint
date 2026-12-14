# Optional offline reply voice, independent of incoming Whisper and Telegram login.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Root,
    [string]$CacheDirectory
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:OS -ne 'Windows_NT' -or [IntPtr]::Size -ne 8) { throw 'Windows x64 required.' }
$rootDir = [IO.Path]::GetFullPath($Root)
$editor = Join-Path $rootDir 'Editor'
$config = Join-Path $editor 'config'
$runtime = Join-Path $rootDir 'Application/.local/tts'
if (-not (Test-Path -LiteralPath $config -PathType Container) -or
    -not (Test-Path -LiteralPath (Join-Path $rootDir 'Application/.local/installation.json') -PathType Leaf)) {
    throw 'Specify the installed Agents Chat root.'
}
if (-not $CacheDirectory) { $CacheDirectory = Join-Path $editor 'cache/tts-downloads' }
$cache = [IO.Path]::GetFullPath($CacheDirectory)
[IO.Directory]::CreateDirectory($cache) | Out-Null
[IO.Directory]::CreateDirectory($runtime) | Out-Null
$python = (Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot '../../telegram-control/runtime-lock.json') | ConvertFrom-Json).python
$ffmpeg = (Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'runtime-lock.json') | ConvertFrom-Json).ffmpeg
$lockFile = Join-Path $PSScriptRoot 'tts-lock.json'
$spec = Get-Content -Raw -Encoding UTF8 -LiteralPath $lockFile | ConvertFrom-Json
$assets = @($python,$ffmpeg,$spec.model) + $spec.wheels
$tag = (Get-FileHash -LiteralPath $lockFile -Algorithm SHA256).Hash.Substring(0,12)
$target = Join-Path $runtime ("silero-$tag-" + $python.sha256.Substring(0,8) + '-' + $ffmpeg.sha256.Substring(0,8))
$worker = Join-Path $PSScriptRoot 'silero.py'
function Test-VoiceRuntime([string]$dir) {
    $probe = Join-Path $cache ("tts-" + [Guid]::NewGuid().ToString('N') + '.wav')
    try {
        & (Join-Path $dir 'python.exe') -I -B -X utf8 -W ignore::SyntaxWarning $worker --test $probe
        if ($LASTEXITCODE -ne 0) { throw 'Silero synthesis failed.' }
        & (Join-Path $dir 'ffmpeg.exe') -nostdin -v error -i $probe -c:a libopus -f ogg -y NUL
        if ($LASTEXITCODE -ne 0) { throw 'Opus conversion failed.' }
    } finally { if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe -Force } }
}
function Install-VoiceRuntime {
    if (Test-Path -LiteralPath $target) { Test-VoiceRuntime $target; return }
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    foreach ($asset in $assets) {
        $file = Join-Path $cache $asset.file
        if (-not (Test-Path -LiteralPath $file)) {
            Write-Host "Downloading $($asset.file)"
            $part = "$file.partial-$([Guid]::NewGuid().ToString('N'))"
            try {
                Invoke-WebRequest -UseBasicParsing -Uri $asset.url -OutFile $part
                if ((Get-FileHash -LiteralPath $part -Algorithm SHA256).Hash -ne $asset.sha256) { throw "Checksum mismatch for $file" }
                [IO.File]::Move($part, $file)
            } finally { if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Force } }
        }
        if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $asset.sha256) { throw "Checksum mismatch for $file" }
    }
    $expand = @'
import json, pathlib, shutil, sys, zipfile
root = pathlib.Path(sys.executable).parent
cache, lock, ffmpeg = map(pathlib.Path, sys.argv[1:])
spec = json.loads(lock.read_text(encoding='utf-8'))
for wheel in spec['wheels']:
    with zipfile.ZipFile(cache / wheel['file']) as z:
        for name in z.namelist():
            if not name.startswith(('torch/include/', 'torch/test/')) and not name.endswith('.lib'):
                z.extract(name, root / 'packages')
with zipfile.ZipFile(ffmpeg) as z:
    exe, = [n for n in z.namelist() if n.lower().endswith('.exe') and 'ffmpeg' in n]
    with z.open(exe) as src, (root / 'ffmpeg.exe').open('xb') as dst:
        shutil.copyfileobj(src, dst)
shutil.copyfile(cache / spec['model']['file'], root / spec['model']['file'])
pth, = root.glob('python*._pth')
pth.write_text(pth.name.replace('._pth', '.zip')+'\n.\npackages\n', encoding='ascii')
'@
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $stage = Join-Path $runtime ('.new-' + [Guid]::NewGuid().ToString('N'))
    try {
        [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $cache $python.file), $stage)
        & (Join-Path $stage 'python.exe') -I -B -X utf8 -c $expand $cache $lockFile (Join-Path $cache $ffmpeg.file)
        if ($LASTEXITCODE -ne 0) { throw 'Cannot unpack the voice runtime.' }
        Test-VoiceRuntime $stage
        [IO.Directory]::Move($stage, $target)
    } finally {
        if (Test-Path -LiteralPath $stage) {
            $partial = Get-Item -LiteralPath $stage -Force
            if ($partial.Parent.FullName -eq $runtime -and $partial.Name -match '^\.new-[a-f0-9]{32}$' -and
                -not ($partial.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                Remove-Item -LiteralPath $partial.FullName -Recurse -Force
            }
        }
    }
}
$oldTemp, $oldTmp = $env:TEMP, $env:TMP
$oldProtocol = [Net.ServicePointManager]::SecurityProtocol
try {
    $env:TEMP = $cache
    $env:TMP = $cache
    Install-VoiceRuntime
} finally {
    $env:TEMP = $oldTemp
    $env:TMP = $oldTmp
    [Net.ServicePointManager]::SecurityProtocol = $oldProtocol
}
$file = Join-Path $config 'tts.json'
$staged = "$file.new-$([Guid]::NewGuid().ToString('N'))"
[IO.File]::WriteAllText($staged, (@{v=1; runtime=$target} | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
if (Test-Path -LiteralPath $file) { [IO.File]::Replace($staged, $file, [NullString]::Value) } else { [IO.File]::Move($staged, $file) }
Write-Host 'Silero Aidar installed. Enable voice replies in Telegram settings.'
