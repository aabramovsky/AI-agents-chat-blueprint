$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
    # Optional machine policy, supplied by the caller rather than baked into the release.
    if ($env:ACHAT_TEMP) {
        [IO.Directory]::CreateDirectory($env:ACHAT_TEMP) | Out-Null
        $env:TEMP = $env:ACHAT_TEMP
        $env:TMP = $env:ACHAT_TEMP
    }
    if (Test-Path -LiteralPath (Join-Path $PSScriptRoot '.local/installation.json')) {
        & (Join-Path $PSScriptRoot 'chat.ps1') editor @args
        exit $LASTEXITCODE
    }
    $editorNode = if ($env:ACHAT_NODE) { $env:ACHAT_NODE } else { (Get-Command node -ErrorAction Stop).Source }
    & $editorNode (Join-Path $PSScriptRoot 'src/editor/launch.mjs') @args
    if ($LASTEXITCODE -ne 0) { throw 'The editor could not start. Run this script in a terminal to see the error.' }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Agents Chat', 'OK', 'Error') | Out-Null
    exit 1
}
