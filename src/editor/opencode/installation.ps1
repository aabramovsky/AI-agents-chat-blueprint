# Shared path and identity checks for the optional component and its login.
function Assert-OpenCodeDirectory([string]$Directory,[switch]$Create) {
    $parent = [IO.Path]::GetDirectoryName($Directory)
    if ($parent) { Assert-OpenCodeDirectory $parent -Create:$Create }
    if ($Create -and -not (Test-Path -LiteralPath $Directory)) { [IO.Directory]::CreateDirectory($Directory) | Out-Null }
    $item = Get-Item -LiteralPath $Directory -Force
    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "The OpenCode path is not an ordinary directory: $Directory"
    }
}

function Assert-OpenCodeDigest([string]$File,[string]$Digest) {
    $item = Get-Item -LiteralPath $File -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $Digest -cnotmatch '^[0-9a-f]{64}$') {
        throw "Invalid OpenCode file or digest: $File"
    }
    if ((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Digest) {
        throw "OpenCode SHA-256 mismatch: $File"
    }
}

function Get-OpenCodeInstallation([string]$Root) {
    $installationRoot = [IO.Path]::GetFullPath($Root)
    $application = Join-Path $installationRoot 'Application'
    $editor = Join-Path $installationRoot 'Editor'
    Assert-OpenCodeDirectory (Join-Path $application '.local')
    Assert-OpenCodeDirectory $editor
    $selectionFile = Join-Path $application '.local/installation.json'
    $storageFile = Join-Path $editor 'storage.json'
    foreach ($file in @($selectionFile,$storageFile)) {
        $item = Get-Item -LiteralPath $file -Force
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "The installation identity file is redirected: $file"
        }
    }
    $selection = Get-Content -LiteralPath $selectionFile -Raw -Encoding utf8 | ConvertFrom-Json
    $storage = Get-Content -LiteralPath $storageFile -Raw -Encoding utf8 | ConvertFrom-Json
    if ($selection.dataScope -cne 'editor' -or $selection.editorStatus -cne 'bound' -or
        $selection.editorHome -ne $editor -or $selection.editorRootId -cne $storage.rootId -or -not $storage.rootId) {
        throw 'The selected Application is not bound to this Editor.'
    }
    [pscustomobject]@{ Application=$application; Editor=$editor; Selection=$selection }
}
