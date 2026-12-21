[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Root,
    [Parameter(Mandatory=$true)][AllowEmptyString()][string]$Browsers,
    [switch]$IncludeInstalled,
    [string]$BrowserBundle,
    [hashtable]$Results = @{}
)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or -not [Environment]::Is64BitProcess) { throw 'Use 64-bit PowerShell on Windows.' }
. (Join-Path $PSScriptRoot '../opencode/installation.ps1')
$install = Get-OpenCodeInstallation $Root
$choices = @()
if ($Browsers) { $choices = @($Browsers.ToLowerInvariant().Split(',') | ForEach-Object { $_.Trim() }) }
elseif (-not $IncludeInstalled) { throw 'Choose at least one browser.' }
foreach ($choice in $choices) {
    if ($choice -notin @('chrome','edge','opera','firefox','foundry')) { throw 'Choose chrome, edge, opera, firefox or foundry.' }
}
$requested = $choices
$node = Join-Path $install.Application $install.Selection.node
$live = Join-Path $install.Application $install.Selection.app
$prepare = Join-Path $live 'src/editor/browser/prepare.mjs'
if (-not (Test-Path -LiteralPath $prepare)) { throw 'Update Agents Chat to a release with browser support first.' }
$previousTemp = $env:TEMP
$previousTmp = $env:TMP
$lock = $null
try {
    $base = Join-Path $install.Application '.local/browser-control'
    Assert-OpenCodeDirectory $base -Create
    $lock = [IO.File]::Open((Join-Path $base 'install.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    $config = Join-Path $base 'config.json'
    if ($IncludeInstalled -and (Test-Path -LiteralPath $config)) {
        $file = Get-Item -LiteralPath $config -Force
        if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected browser configuration path.' }
        try { $savedControl = Get-Content -LiteralPath $config -Raw -Encoding UTF8 | ConvertFrom-Json }
        catch { throw 'Cannot read browser configuration.' }
        if ($savedControl.rootId -cne $install.Selection.editorRootId) { throw 'Wrong browser installation.' }
        foreach ($browser in @('chrome','edge','opera','firefox')) {
            if ($savedControl.choices -ccontains $browser) { $choices += $browser }
        }
    }
    if (-not $choices.Count) { return }
    $stage = Join-Path $install.Application '.local/install-temp'
    Assert-OpenCodeDirectory $stage -Create
    $env:TEMP=$stage
    $env:TMP=$stage
    function Install-DedicatedBrowser {
        if (-not $BrowserBundle) { throw 'Pass -BrowserBundle with the extracted Browser for Agents package.' }
        $bundle = [IO.Path]::GetFullPath($BrowserBundle)
        $meta = Join-Path $bundle 'app/.foundry'
        Assert-OpenCodeDirectory $meta
        $manifest = Join-Path $meta 'bundle-manifest.json'
        Assert-OpenCodeDigest $manifest 'bfcc255d67410da86c5bc2cbf54b13ae12c7b47990cb8f0f8f5778de8d656efb'
        $spec = Get-Content -Raw -Encoding UTF8 -LiteralPath $manifest | ConvertFrom-Json
        if ($spec.product -cne 'agentschat') {throw 'Incorrect product.'}
        $updater = Join-Path $meta 'update.ps1'
        Assert-OpenCodeDigest $updater $spec.files.'app/.foundry/update.ps1'
        $destination = Join-Path ([IO.Path]::GetFullPath($Root)) 'Browser'
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $updater -BundlePath $bundle -InstallPath $destination
        if ($LASTEXITCODE -ne 0) { throw 'Browser installation failed.' }
    }
    $failed = @()
    foreach ($choice in ($choices | Select-Object -Unique)) {
        try {
            if ($choice -eq 'foundry') { Install-DedicatedBrowser }
            $mode = if ($requested -contains $choice) { 'install' } else { 'refresh' }
            & $node $prepare $install.Application $install.Selection.editorRootId $choice $mode
            if ($LASTEXITCODE -ne 0) { throw 'Browser control setup failed.' }
            $Results[$choice] = 'prepared'
        } catch {
            $Results[$choice] = 'failed'
            $failed += $choice
            Write-Warning ("$choice failed. " + $_.Exception.Message)
        }
    }
    if ($Results.Values -contains 'prepared') {
        Write-Host 'Restart Agents Chat and enable the prepared extensions in the intended profiles. Access starts disabled.'
    }
    if ($failed.Count) {
        $script = $PSCommandPath.Replace("'","''")
        $dest = $Root.Replace("'","''")
        $retry = "& '$script' -Root '$dest' -Browsers '$($failed -join ',')'"
        if ($failed -contains 'foundry') { $retry += ' -BrowserBundle $Bundle' }
        throw "Retry the remaining components after fixing the issue. $retry"
    }
} finally {
    if ($lock) { $lock.Dispose() }
    $env:TEMP=$previousTemp
    $env:TMP=$previousTmp
}
