# Use Unicode registry values even when the console uses a legacy code page.
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 emits the JSON array as one object. An extra array
# wrapper would join multiple browser keys into a single registry path.
$items = $env:ACHAT_REGISTRATION | ConvertFrom-Json
$user = [Microsoft.Win32.Registry]::CurrentUser
# A previous installation can have been removed without removing its registry key.
# Never infer absence from a denied read, disconnected drive or an arbitrary path.
function Test-RetiredManifest($value, $key) {
    if ($value -isnot [string] -or $value -notmatch '^[A-Z]:\\(?:[^\\:]+\\)*Application\\\.local\\browser-control\\[a-f0-9]{12}\\(mozilla|chromium)\.json$') { return $false }
    if (($Matches[1] -eq 'mozilla') -ne $key.StartsWith('Software\Mozilla\')) { return $false }
    if ([IO.Path]::GetFullPath($value) -ne $value) { return $false }
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($value))
    if (-not $drive.IsReady -or $drive.DriveType -ne 'Fixed') { return $false }
    try { [void][IO.File]::GetAttributes($value); return $false }
    catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
        # The drive letter alone cannot tell us about mounted volumes or junctions.
        $parent = $drive.RootDirectory.FullName
        foreach ($part in [IO.Path]::GetDirectoryName($value).Substring($parent.Length).Split('\')) {
            $parent = [IO.Path]::Combine($parent, $part)
            try { $attributes = [IO.File]::GetAttributes($parent) }
            catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { return $true }
            if (($attributes -band [IO.FileAttributes]::ReparsePoint) -or
                -not ($attributes -band [IO.FileAttributes]::Directory)) { return $false }
        }
        return $true
    }
}
function Assert-Registration($item) {
    $current = $user.OpenSubKey($item.key)
    if ($null -eq $current) {
        if ($item.refresh) { throw 'The native host registration was removed. Choose this browser explicitly to restore it.' }
        return $null
    }
    try {
        $value = $current.GetValue('', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        # Only REG_SZ is written by this installer. An expandable path can
        # name a live host even if its literal directory does not exist.
        if ($value -isnot [string] -or -not $value -or
            $current.GetValueKind('') -ne [Microsoft.Win32.RegistryValueKind]::String) {
            throw "Expected a plain path (REG_SZ) at $($item.key). Check the existing native host registration before retrying."
        }
        if ((Test-RegistrationPath $value $item.path) -or (Test-RegistrationPath $value $item.previous)) { return $value }
        foreach ($candidate in $item.pending) {
            if (Test-RegistrationPath $value $candidate.path) { return $value }
        }
        if ($item.refresh -or -not (Test-RetiredManifest $value $item.key)) {
            throw "Native host is already registered by another installation at $($item.key)"
        }
        return $value
    } finally { $current.Dispose() }
}
# A case-sensitive directory may contain different files with case-only differences.
# Compare the raw registry value to the exact paths validated by prepare.mjs.
function Test-RegistrationPath($left, $right) {
    return [string]::Equals($left, $right, [StringComparison]::Ordinal)
}
function Save-RegistrationTransition($item, $prior) {
    # Keep the observed intermediate value until the next SetValue succeeds.
    # A crash on either side of that call must leave a usable receipt.
    $before = $null
    foreach ($candidate in $item.pending) {
        if (Test-RegistrationPath $candidate.path $prior) { $before = $candidate; break }
    }
    $record = @{
        key=$item.key; installation=$item.installation; epoch=$item.epoch; before=$before
        after=@{path=$item.path; exeHash=$item.exeHash}
    } | ConvertTo-Json -Compress -Depth 4
    $temp = $item.receipt + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    $stream = [IO.File]::Open($temp,'CreateNew','Write','None')
    try {
        try {
            $bytes = [Text.Encoding]::UTF8.GetBytes($record)
            $stream.Write($bytes,0,$bytes.Length)
            $stream.Flush($true)
        } finally { $stream.Dispose() }
        if ([IO.File]::Exists($item.receipt)) { [IO.File]::Replace($temp,$item.receipt,[NullString]::Value) }
        else { [IO.File]::Move($temp,$item.receipt) }
    } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
}
foreach ($item in $items) {
    if ($item.key -notmatch '^Software\\(Mozilla|Google\\Chrome|Microsoft\\Edge)\\NativeMessagingHosts\\[a-z0-9_.]+$') {
        throw 'Unexpected native host registration'
    }
    $item | Add-Member NoteProperty ready (Test-RegistrationPath (Assert-Registration $item) $item.path)
}
foreach ($item in $items) {
    if ($item.ready) { continue }
    $prior = Assert-Registration $item
    if (Test-RegistrationPath $prior $item.path) { continue }
    if (-not (Test-RegistrationPath $item.path $item.previous)) {
        Save-RegistrationTransition $item $prior
        if (-not (Test-RegistrationPath $prior (Assert-Registration $item))) { throw 'Native host registration changed during setup.' }
    }
    $destination = $user.CreateSubKey($item.key)
    try { $destination.SetValue('', $item.path, [Microsoft.Win32.RegistryValueKind]::String) }
    finally { $destination.Dispose() }
}
