# Runs the real el() and retainComposer() from src/editor/ui/app.js in the WebView2 engine the product window uses
# (vendored assemblies, single sign-on off, scratch data folder, window shown off-screen without activation).
# Usage: composer-probe.ps1 -Root <blueprint root> -Scratch <scratch dir>
param([Parameter(Mandatory)][string]$Root, [Parameter(Mandatory)][string]$Scratch, [Parameter(Mandatory)][string]$Executable)
$ErrorActionPreference = 'Stop'
if (-not [Environment]::Is64BitProcess) { throw 'needs a 64-bit PowerShell' }
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$stage = Join-Path $Scratch 'bin'; $data = Join-Path $Scratch 'data'
New-Item -ItemType Directory -Force $stage, $data | Out-Null
Copy-Item (Join-Path $Root 'src\editor\native\vendor\*.dll') $stage -Force
$env:PATH = "$stage;$env:PATH"
[void][Reflection.Assembly]::LoadFrom((Join-Path $stage 'Microsoft.Web.WebView2.Core.dll'))
[void][Reflection.Assembly]::LoadFrom((Join-Path $stage 'Microsoft.Web.WebView2.WinForms.dll'))
# Reuse the compiled product's P/Invoke. PowerShell's separate CodeDOM compiler
# fails with a Win32 path error on the hosted Windows runner's scratch directory.
$native = [Reflection.Assembly]::LoadFrom($Executable).GetType('DesktopLinks').GetMethod('ShowWindow', [Reflection.BindingFlags]'NonPublic,Static')
if (-not $native) { throw 'Product ShowWindow import unavailable' }
try { [void][Microsoft.Web.WebView2.Core.CoreWebView2Environment]::GetAvailableBrowserVersionString($null) } catch { Write-Output 'WebView2 runtime unavailable'; exit 77 }
function Wait-Task($task, $seconds = 40) {
  $end = (Get-Date).AddSeconds($seconds)
  while (-not $task.IsCompleted) { [Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 15; if ((Get-Date) -gt $end) { throw 'timeout' } }
  if ($task.IsFaulted) { throw $task.Exception.InnerException }
}

$app = [IO.File]::ReadAllText((Join-Path $Root 'src\editor\ui\app.js'))
function Get-Source($from, $to) { $a = $app.IndexOf($from); $b = $app.IndexOf($to, $a); if ($a -lt 0 -or $b -lt 0) { throw "not found: $from" }; $app.Substring($a, $b - $a) }
$elSource = Get-Source 'function el(tag' 'function button('
$retainSource = Get-Source 'function retainComposer(' 'function renderMain('
$resizeSource = [IO.File]::ReadAllText((Join-Path $Root 'src\editor\ui\composer-resize.js')).Replace('export function ', 'function ')
$css = [IO.File]::ReadAllText((Join-Path $Root 'src\editor\ui\style.css'))

$test = @'
const sleep = ms => new Promise(r => setTimeout(r, ms));
let refreshed = 0; async function refresh() { refreshed++; }
// One render of the session panel with the structure of renderChat() and permissionControl().
function render(mode, text, disabled) {
  const next = el('div');
  const select = el('select', { id: 'agent-permissions' }, ['manual', 'edits', 'auto', 'full'].map(v => el('option', { value: v }, 'mode ' + v)));
  select.value = mode;
  const bar = el('div', { class: 'permissions-bar' }, el('label', { for: 'agent-permissions' }, 'Разрешения', select),
    el('span', { class: 'permission-status' }, 'reported ' + mode));
  let textarea = el('textarea', { id: 'message-input', rows: 2, value: text });
  textarea.readOnly = disabled;
  const composer = el('div', { class: 'composer-area' }, el('div', { class: 'composer-resize', role: 'separator' }), bar,
    el('div', { class: 'composer' }, el('div', { class: 'attachment-list' }), textarea, el('div', { class: 'composer-footer' })),
    el('div', { class: 'composer-hint' }));
  let session = el('section', { class: 'session' }, el('div', { id: 'transcript', class: 'transcript' }));
  composer.bindInput = node => { textarea = node; };
  session.bindSession = node => { session = node; };
  session.append(composer); next.append(el('div', { class: 'topbar' }), session);
  return next;
}
const select = () => document.getElementById('agent-permissions');
const shown = () => ({ value: select().value, selectedIndex: select().selectedIndex, options: select().options.length, text: select().selectedOptions[0]?.textContent ?? null });
const active = () => document.activeElement?.id || document.activeElement?.tagName;
(async () => {
  const out = {};
  try {
    const main = document.getElementById('main');
    main.replaceChildren(...render('auto', '', false).childNodes);
    const resize = createComposerResize({ main, label: key => key });
    const reconcile = (...args) => {
      const retained = retainComposer(main, render(...args));
      resize.mount();
      return retained;
    };
    resize.mount();
    out.firstRender = shown();
    const divider = main.querySelector('.composer-resize');
    const oldTranscript = main.querySelector('.transcript');
    const initialMaximum = divider.getAttribute('aria-valuemax');
    out.retained = reconcile('auto', '', false);
    out.transcriptReplaced = !oldTranscript.isConnected && main.querySelector('.transcript') !== oldTranscript;
    out.sameMaximum = divider.getAttribute('aria-valuemax') === initialMaximum;
    divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End' }));
    out.maximumFits = main.scrollHeight === main.clientHeight
      && main.querySelector('.transcript').getBoundingClientRect().height >= 150
      && main.querySelector('.composer-hint').getBoundingClientRect().bottom <= main.getBoundingClientRect().bottom;
    divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' }));
    out.sameDividerNode = main.querySelector('.composer-resize') === divider;
    out.afterSameStateRefresh = shown();
    reconcile('full', '', false);
    out.afterProviderChangedMode = shown();
    out.statusText = document.querySelector('.permission-status').textContent;

    // Focused list: options must stay, refresh is deferred to blur.
    select().focus(); const before = select().selectedIndex;
    reconcile('edits', '', false);
    out.focusedSelect = { active: active(), selectedIndexBefore: before, ...shown(), blurHandler: typeof select().onblur };

    // Undo history of the input across a refresh.
    const input = document.getElementById('message-input');
    input.focus(); out.inputFocused = active();
    // An inactive off-screen WebView does not dispatch focus events itself.
    select().dispatchEvent(new FocusEvent('blur'));
    out.insertText = document.execCommand('insertText', false, 'abc'); if (!out.insertText) input.value = 'abc';
    reconcile('auto', input.value, false);
    out.sameInputNode = document.getElementById('message-input') === input;
    out.undo = document.execCommand('undo'); out.valueAfterUndo = input.value;

    // Sending uses readOnly while the request is pending; focus and the draft stay.
    input.value = 'next message'; input.focus();
    reconcile('auto', 'next message', true);
    await sleep(250); out.activeWhileSending = active(); out.readOnlyWhileSending = input.readOnly;
    reconcile('auto', '', false);
    await sleep(100); out.activeAfterSending = active(); out.valueAfterSending = input.value; out.readOnlyAfterSending = input.readOnly; out.refreshedOnBlur = refreshed;
    out.documentHasFocus = document.hasFocus();
  } catch (error) { out.error = String(error && error.stack || error); }
  window.__result = JSON.stringify(out); document.title = 'done';
})();
'@
$html = "<!doctype html><meta charset=`"utf-8`"><title>probe</title><style>$css</style><div id=`"main`" class=`"main-pane`" style=`"height:100vh`"></div><script>`n$elSource`n$retainSource`n$resizeSource`n$test`n</script>"

$form = New-Object Windows.Forms.Form
$form.ShowInTaskbar = $false; $form.StartPosition = 'Manual'; $form.FormBorderStyle = 'None'
$form.Location = New-Object Drawing.Point(-30000, -30000); $form.Size = New-Object Drawing.Size(800, 600)
$view = New-Object Microsoft.Web.WebView2.WinForms.WebView2; $view.Dock = 'Fill'; $form.Controls.Add($view)
$showArgs = New-Object object[] 2
$showArgs[0] = $form.Handle; $showArgs[1] = [int]4
[void]$native.Invoke($null, $showArgs)   # SW_SHOWNOACTIVATE: the owner's keyboard focus stays where it is
try {
  # The constructor has only optional parameters; Windows PowerShell does not fill them in by itself.
  $ctor = [Microsoft.Web.WebView2.Core.CoreWebView2EnvironmentOptions].GetConstructors() | Sort-Object { $_.GetParameters().Count } | Select-Object -First 1
  $options = $ctor.Invoke(@($ctor.GetParameters() | ForEach-Object { if ($_.HasDefaultValue) { $_.DefaultValue } else { $null } }))
  $options.AllowSingleSignOnUsingOSPrimaryAccount = $false
  $envTask = [Microsoft.Web.WebView2.Core.CoreWebView2Environment]::CreateAsync($null, $data, $options); Wait-Task $envTask
  $ensure = $view.EnsureCoreWebView2Async($envTask.Result); Wait-Task $ensure

  $view.CoreWebView2.NavigateToString($html)
  $end = (Get-Date).AddSeconds(30)
  do {
    $title = $view.CoreWebView2.ExecuteScriptAsync('document.title'); Wait-Task $title
    if ((Get-Date) -gt $end) { throw 'the page did not finish' }
  } while ($title.Result -ne '"done"')
  $result = $view.CoreWebView2.ExecuteScriptAsync('window.__result'); Wait-Task $result
  ($result.Result | ConvertFrom-Json) | ConvertFrom-Json | ConvertTo-Json -Depth 5
} finally {
  $view.Dispose(); $form.Dispose()
  # The calling test owns and cleans the scratch directory.
}
