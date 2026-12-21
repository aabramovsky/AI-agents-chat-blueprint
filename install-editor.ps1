[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Root,
    [ValidateSet('keep','yes','no')][string]$DesktopShortcut = 'keep',
    [ValidateSet('keep','yes','no')][string]$StartShortcut = 'keep',
    [ValidateSet('keep','none','bot','personal')][string]$Telegram = 'keep',
    [ValidateSet('keep','program','personal')][string]$TelegramAccess = 'keep',
    [ValidateSet('keep','yes','no')][string]$Voice = 'keep',
    [ValidateSet('ru','en')][string]$Language,
    [string]$Browsers,
    [string]$BrowserBundle,
    [string]$RuntimeArchive,
    [switch]$UpdateLaunchers
)
# The AI installer obtains the owner's missing choices. This script never guesses
# an installation root or starts a model, logs in, or creates a Telegram group.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$installRoot = [IO.Path]::GetFullPath($Root)
$application = Join-Path $installRoot 'Application'
$editor = Join-Path $installRoot 'Editor'
if ($env:OS -ne 'Windows_NT' -or [IntPtr]::Size -ne 8) { throw 'The desktop installer requires Windows x64.' }
if ($editor.Length -gt 79) { throw 'Editor path is longer than 79 UTF-16 characters. Ask the owner for a shorter root.' }
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'release.json'))) { throw 'Use the reviewed release package, not an unpackaged source tree.' }
# Even a settings-only update must not race the Manager's in-memory copy.
$hostFile = Join-Path $editor 'run/host.json'
if (Test-Path -LiteralPath $hostFile) {
    $running = $false
    try {
        $hostInfo = Get-Content -Raw -Encoding UTF8 -LiteralPath $hostFile | ConvertFrom-Json
        if ($hostInfo.port -ge 1 -and $hostInfo.port -le 65535 -and $hostInfo.controlKey -match '^[0-9a-f]{64}$') {
            $health = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $hostInfo.port + '/control/health') -Headers @{'x-editor-control'=$hostInfo.controlKey} -TimeoutSec 3
            $running = $health.ok -and $health.instanceId -eq $hostInfo.instanceId -and $health.pid -eq $hostInfo.pid
        }
    } catch { } # A stale marker does not prevent repair.
    if ($running) { throw 'Stop this installation Manager normally before updating its program or settings. Closing the window is not enough.' }
}
$preferencesFile = Join-Path $editor 'config/installation.json'
$saved = $null
$preferences = @{ v=1; desktopShortcut='no'; startShortcut='no'; telegram='none'; telegramAccess='program'; voice='no' }
if (Test-Path -LiteralPath $preferencesFile) {
    $saved = Get-Content -Raw -Encoding UTF8 -LiteralPath $preferencesFile | ConvertFrom-Json
    foreach ($key in @('desktopShortcut','startShortcut','telegram','telegramAccess','voice')) {
        if ($saved.PSObject.Properties.Name -contains $key) { $preferences[$key] = $saved.$key }
    }
}
foreach ($item in @(@('desktopShortcut',$DesktopShortcut),@('startShortcut',$StartShortcut),@('telegram',$Telegram),@('telegramAccess',$TelegramAccess),@('voice',$Voice))) {
    if ($item[1] -ne 'keep') { $preferences[$item[0]] = $item[1] }
}
$launchCmd = Join-Path $installRoot 'Start Editor.cmd'
$launchPs = Join-Path $installRoot 'Start Editor.ps1'
$cmdText = "@echo off`r`n`"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"%~dp0Start Editor.ps1`" %*`r`nexit /b %ERRORLEVEL%`r`n"
$psText = @'
# Agents Chat managed launcher v2
# Writes nothing into Editor: the program prepares and checks its data folder, then keeps its temporary
# files there. A folder written into first would no longer be an empty one for the program to take.
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'Application/chat.ps1') editor --home (Join-Path $PSScriptRoot 'Editor') @args
exit $LASTEXITCODE
'@
# Launchers this installer wrote before: replaced without -UpdateLaunchers, as they are exactly its own text.
$previousPsTexts = @(@'
# Agents Chat managed launcher v1
$ErrorActionPreference = 'Stop'
$editorData = Join-Path $PSScriptRoot 'Editor'
$runtimeTemp = Join-Path $editorData 'cache/temp'
[IO.Directory]::CreateDirectory($runtimeTemp) | Out-Null
$env:TEMP = $runtimeTemp; $env:TMP = $runtimeTemp
& (Join-Path $PSScriptRoot 'Application/chat.ps1') editor --home $editorData @args
exit $LASTEXITCODE
'@)
foreach ($item in @(@($launchCmd,$cmdText,@()),@($launchPs,$psText,$previousPsTexts))) {
    if (-not (Test-Path -LiteralPath $item[0])) { continue }
    $existing = Get-Content -Raw -LiteralPath $item[0]
    if ($existing -cne $item[1] -and $item[2] -cnotcontains $existing -and -not $UpdateLaunchers) {
        throw "Existing launcher differs: $($item[0]). Inspect it; use -UpdateLaunchers only for this installation's launcher."
    }
}
# Nothing is written into Editor before the program has prepared it: the program install keeps its
# temporary files inside Application.
$cache = Join-Path $application '.local/install-temp'
[IO.Directory]::CreateDirectory($cache) | Out-Null
$priorTemp=$env:TEMP; $priorTmp=$env:TMP
try {
    $env:TEMP=$cache; $env:TMP=$cache
    $installArgs = @('-NoProfile','-ExecutionPolicy','Bypass','-File',(Join-Path $PSScriptRoot 'install.ps1'),'-Target',$application,'-DataScope','editor','-EditorHome',$editor)
    if ($RuntimeArchive) { $installArgs += @('-RuntimeArchive',[IO.Path]::GetFullPath($RuntimeArchive)) }
    if ($Language) { $installArgs += @('-EditorLanguage',$Language) }
    $prepared = & powershell.exe @installArgs
    if ($LASTEXITCODE -eq 75) { exit 75 }
    if ($LASTEXITCODE -ne 0) { throw 'Program installation or Editor binding could not be confirmed. Inspect the installation before restarting.' }
    $preparedLine = $prepared | Where-Object { -not [String]::IsNullOrWhiteSpace([string]$_) } | Select-Object -Last 1
    $preparedInfo = $preparedLine | ConvertFrom-Json
    if ($preparedInfo.editorStatus -ne 'bound') { throw 'The Editor identity was not confirmed.' }
    if ($preparedInfo.languagePreserved) { Write-Host 'The existing application language was preserved. Change it in the application if needed.' }
    $cache = Join-Path $editor 'cache/install'
    [IO.Directory]::CreateDirectory($cache) | Out-Null
    $env:TEMP=$cache; $env:TMP=$cache
    [IO.File]::WriteAllText($launchCmd,$cmdText,[Text.ASCIIEncoding]::new())
    [IO.File]::WriteAllText($launchPs,$psText,[Text.UTF8Encoding]::new($true))
    $selection = Get-Content -Raw -LiteralPath (Join-Path $application '.local/installation.json') | ConvertFrom-Json
    $node = Join-Path $application $selection.node
    $release = Join-Path $application $selection.app
    $optional = @{}
    if ($Browsers -or (Test-Path -LiteralPath (Join-Path $application '.local/browser-control/config.json'))) {
        $browserResults = @{}
        try {
            & (Join-Path $release 'src/editor/browser/install.ps1') -Root $installRoot -Browsers "$Browsers" -IncludeInstalled -BrowserBundle $BrowserBundle -Results $browserResults
        } catch {
            if (-not $browserResults.Count) { $browserResults.setup = 'failed' }
            Write-Warning ("Optional browser control failed. The editor remains available. " + $_.Exception.Message)
        }
        $optional.browsers = $browserResults
    }
    # Optional results describe each component's last preparation.
    # Carry forward unselected browsers without triggering any new installation.
    if ($saved.optional.browsers) {
        if (-not $optional.browsers) { $optional.browsers = @{} }
        foreach ($name in @('chrome','edge','opera','firefox','foundry')) {
            if ($saved.optional.browsers.$name -in @('prepared','failed') -and -not $optional.browsers.ContainsKey($name)) {
                $optional.browsers[$name] = $saved.optional.browsers.$name
            }
        }
    }
    if ($preferences.telegram -eq 'personal') {
        try {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'src/telegram-control/install.ps1') -Root (Join-Path $installRoot 'Telegram')
            if ($LASTEXITCODE -ne 0) { throw 'Personal Telegram component installation failed.' }
            # Derive the standalone login language from the single Editor preference. No auth data is read.
            $projectLanguage = 'const {pathToFileURL}=await import(''node:url''); const {join}=await import(''node:path''); const {writeConnectorLanguage}=await import(pathToFileURL(join(process.argv[1],''src/i18n/language.mjs''))); if(!writeConnectorLanguage(process.argv[2],process.argv[3])) process.exitCode=1;'
            & $node --input-type=module -e $projectLanguage $release (Join-Path $installRoot 'Telegram') $preparedInfo.language
            if ($LASTEXITCODE -ne 0) { Write-Warning 'The Telegram login language could not be updated. The program retries before opening login.' }
            $optional.telegram = 'installed; local login/configuration may still be needed'
        } catch { $optional.telegram = $_.Exception.Message; Write-Warning $optional.telegram }
    }
    if ($preferences.voice -eq 'yes') {
        try {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'src/editor/speech/install.ps1') -EditorHome $editor -RuntimeRoot (Join-Path $application '.local/speech')
            if ($LASTEXITCODE -ne 0) { throw 'Voice component installation failed.' }
            & $node (Join-Path $PSScriptRoot 'src/editor/speech/selftest.mjs') --home $editor
            if ($LASTEXITCODE -ne 0) { throw 'Voice warmup failed; local GUI remains available.' }
            $optional.voice = 'installed and warmed up'
        } catch { $optional.voice = $_.Exception.Message; Write-Warning $optional.voice }
    }
    $shell = New-Object -ComObject WScript.Shell
    foreach ($item in @(@('desktopShortcut','DesktopDirectory'),@('startShortcut','Programs'))) {
        if ($preferences[$item[0]] -ne 'yes') { continue }
        $directory = [Environment]::GetFolderPath($item[1])
        $linkPath = Join-Path $directory 'Agents Chat.lnk'
        $shortcut = $shell.CreateShortcut($linkPath)
        if ((Test-Path -LiteralPath $linkPath) -and $shortcut.TargetPath -ne $launchCmd) { throw "Shortcut belongs to another installation: $linkPath" }
        $shortcut.TargetPath=$launchCmd; $shortcut.WorkingDirectory=$installRoot
        $shortcut.Description='Agents Chat'
        $icon = Join-Path $release 'src/editor/ui/icon.ico'
        if (Test-Path -LiteralPath $icon) { $shortcut.IconLocation = $icon }
        $shortcut.Save()
    }
    [IO.Directory]::CreateDirectory((Split-Path -Parent $preferencesFile)) | Out-Null
    $controlSettingsFile = Join-Path $editor 'config/telegram-control.json'
    $controlSettings = @{ v=1 }
    if (Test-Path -LiteralPath $controlSettingsFile) {
        $old = Get-Content -Raw -Encoding UTF8 -LiteralPath $controlSettingsFile | ConvertFrom-Json
        foreach ($property in $old.PSObject.Properties) { $controlSettings[$property.Name] = $property.Value }
    }
    $controlChanged = $false
    if ($TelegramAccess -ne 'keep' -or -not $controlSettings.ContainsKey('accessScope')) {
        $controlSettings.accessScope = $preferences.telegramAccess
        $controlSettings.instructionRevision = 1 + [int]$controlSettings.instructionRevision
        $controlChanged = $true
    } else { $preferences.telegramAccess = $controlSettings.accessScope }
    if ($preferences.telegram -eq 'personal') {
        $controlSettings.personalConnectorRoot = Join-Path $installRoot 'Telegram'
        $controlChanged = $true
    }
    if ($controlChanged) {
        $controlStage = "$controlSettingsFile.new"
        [IO.File]::WriteAllText($controlStage,($controlSettings | ConvertTo-Json -Depth 20),[Text.UTF8Encoding]::new($false))
        if (Test-Path -LiteralPath $controlSettingsFile) { [IO.File]::Replace($controlStage,$controlSettingsFile,[NullString]::Value) } else { [IO.File]::Move($controlStage,$controlSettingsFile) }
    }
    $preferences.optional = $optional
    $staged = "$preferencesFile.new"
    [IO.File]::WriteAllText($staged,($preferences | ConvertTo-Json -Depth 5),[Text.UTF8Encoding]::new($false))
    if (Test-Path -LiteralPath $preferencesFile) { [IO.File]::Replace($staged,$preferencesFile,[NullString]::Value) } else { [IO.File]::Move($staged,$preferencesFile) }
    Write-Host "Installed in $installRoot. Launch Start Editor.cmd through Explorer. Optional results are recorded in Editor/config/installation.json."
} finally { $env:TEMP=$priorTemp; $env:TMP=$priorTmp }
