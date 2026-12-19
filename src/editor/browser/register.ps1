# Use Unicode registry values even when the console uses a legacy code page.
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 emits the JSON array as one object. An extra array
# wrapper would join multiple browser keys into a single registry path.
$items = $env:ACHAT_REGISTRATION | ConvertFrom-Json
$user = [Microsoft.Win32.Registry]::CurrentUser
function Assert-Registration($item) {
    $current = $user.OpenSubKey($item.key)
    if ($null -eq $current) { return }
    try {
        $value = $current.GetValue('')
        if (-not $value -or ($value -ne $item.path -and $value -ne $item.previous)) {
            throw "Native host is already registered by another installation at $($item.key)"
        }
    } finally { $current.Dispose() }
}
foreach ($item in $items) {
    if ($item.key -notmatch '^Software\\(Mozilla|Google\\Chrome|Microsoft\\Edge)\\NativeMessagingHosts\\[a-z0-9_.]+$') {
        throw 'Unexpected native host registration'
    }
    Assert-Registration $item
}
foreach ($item in $items) {
    Assert-Registration $item
    $destination = $user.CreateSubKey($item.key)
    try { $destination.SetValue('', $item.path, [Microsoft.Win32.RegistryValueKind]::String) }
    finally { $destination.Dispose() }
}
