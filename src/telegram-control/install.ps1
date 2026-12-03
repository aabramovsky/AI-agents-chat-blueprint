# Installs the personal Telegram component into one folder: its own Python, its packages and its code.
#
#   install.ps1 -Root <InstallRoot>\Telegram [-CacheDirectory <dir>]
#
# Everything is pinned by SHA-256 in runtime-lock.json. Nothing is installed system-wide and no
# system Python, pip or uv is used. <Root>\data (the saved login) is never touched. A repeat reuses
# what is intact and rebuilds what is missing or changed. Without a network it works when the cache
# directory already holds the files named in the lock. Exit code 0 means <Root>\app\component.json
# has been written and the component is complete.
#
# The account's lock is taken before anything is changed and held to the end: while the helper or
# a login window is running, nothing in the component is touched.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Root,
    [string]$CacheDirectory
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$guard = $null
$code = 1
# The byte the helper and the login window lock (app/lock.py): the same lock, taken from here.
$lockOffset = 2147418112
try {
    if ($env:OS -ne 'Windows_NT' -or [IntPtr]::Size -ne 8) { throw 'This component supports Windows x64.' }
    # No trailing backslash: before a closing quote it would swallow the quote of a native argument.
    $target = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    if (-not $CacheDirectory) { $CacheDirectory = Join-Path $target 'cache\downloads' }
    $cache = [IO.Path]::GetFullPath($CacheDirectory).TrimEnd('\')
    $runtime = Join-Path $target 'runtime'
    $data = Join-Path $target 'data'
    [IO.Directory]::CreateDirectory($data) | Out-Null
    $stream = [IO.File]::Open((Join-Path $data 'helper.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::ReadWrite)
    try { $stream.Lock($lockOffset, 1) }
    catch { $stream.Dispose(); throw 'The Telegram account is in use by the program or by a login window. Stop it and repeat.' }
    $guard = $stream
    $note = [Text.Encoding]::ASCII.GetBytes('{"role": "install", "pid": ' + $PID + ', "since": ' + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() + '}')
    $guard.SetLength(0); $guard.Write($note, 0, $note.Length); $guard.Flush()

    [IO.Directory]::CreateDirectory($cache) | Out-Null
    [IO.Directory]::CreateDirectory($runtime) | Out-Null
    $lockFile = Join-Path $PSScriptRoot 'runtime-lock.json'
    $lock = Get-Content -Raw -Encoding UTF8 -LiteralPath $lockFile | ConvertFrom-Json
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

    # Through .NET, not Get-FileHash: that one is a script function and is missing when Windows
    # PowerShell is started from an environment whose module path belongs to another PowerShell.
    function Get-Sha256([string]$LiteralPath) {
        $file = [IO.File]::OpenRead($LiteralPath); $hash = [Security.Cryptography.SHA256]::Create()
        try { return [BitConverter]::ToString($hash.ComputeHash($file)).Replace('-','').ToLowerInvariant() }
        finally { $hash.Dispose(); $file.Dispose() }
    }
    function Get-Asset($item) {
        $file = Join-Path $cache $item.file
        if ((Test-Path -LiteralPath $file) -and (Get-Sha256 $file) -ne $item.sha256) {
            Remove-Item -LiteralPath $file -Force          # an interrupted or foreign download
        }
        if (-not (Test-Path -LiteralPath $file)) {
            Write-Host "Downloading $($item.file)"
            $partial = "$file.partial-$([Guid]::NewGuid().ToString('N'))"
            try {
                Invoke-WebRequest -UseBasicParsing -Uri $item.url -OutFile $partial
                if ((Get-Sha256 $partial) -ne $item.sha256) { throw "Checksum mismatch: $($item.file)" }
                [IO.File]::Move($partial, $file)
            } finally { if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial -Force } }
        }
        return $file
    }
    # True when the folder holds exactly the bytes of the archive. The path file is ours and is
    # rewritten on every run, so it is not compared.
    function Test-Extracted([string]$archive, [string]$folder) {
        $zip = [IO.Compression.ZipFile]::OpenRead($archive)
        try {
            foreach ($entry in $zip.Entries) {
                if (-not $entry.Name -or $entry.Name -like '*._pth') { continue }
                $file = Join-Path $folder $entry.FullName
                if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $false }
                $content = $entry.Open(); $hash = [Security.Cryptography.SHA256]::Create()
                try { $expected = [BitConverter]::ToString($hash.ComputeHash($content)).Replace('-','').ToLowerInvariant() }
                finally { $content.Dispose(); $hash.Dispose() }
                if ((Get-Sha256 $file) -ne $expected) { return $false }
            }
        } finally { $zip.Dispose() }
        return $true
    }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $pythonArchive = Get-Asset $lock.python
    foreach ($package in $lock.packages) { Get-Asset $package | Out-Null }
    $pythonName = 'python-' + $lock.python.version + '-' + $lock.python.sha256.Substring(0, 12)
    $pythonDir = Join-Path $runtime $pythonName
    if ((Test-Path -LiteralPath $pythonDir) -and -not (Test-Extracted $pythonArchive $pythonDir)) {
        Write-Host 'Python runtime is incomplete or changed; rebuilding it.'
        Remove-Item -LiteralPath $pythonDir -Recurse -Force
    }
    if (-not (Test-Path -LiteralPath $pythonDir)) {
        # Extract beside the final place and rename: an interrupted run leaves no half-made runtime.
        $staging = Join-Path $runtime ('.staging-' + [Guid]::NewGuid().ToString('N'))
        try {
            [IO.Compression.ZipFile]::ExtractToDirectory($pythonArchive, $staging)
            [IO.Directory]::Move($staging, $pythonDir)
        } finally { if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force } }
    }
    $python = Join-Path $pythonDir 'python.exe'
    # The rest is done by the pinned Python itself, under the lock held here. It prints to standard output only.
    & $python -X utf8 -B (Join-Path $PSScriptRoot 'install_runtime.py') --root $target --source $PSScriptRoot --cache $cache --python $pythonName --locked
    if ($LASTEXITCODE -ne 0) { throw "Component setup failed with code $LASTEXITCODE; see the line above." }
    $code = 0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
} finally {
    if ($guard) { try { $guard.Unlock($lockOffset, 1) } catch { } ; $guard.Dispose() }
}
exit $code
