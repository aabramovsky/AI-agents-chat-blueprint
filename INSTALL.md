# Install Agents Chat

This is the entry point for an AI agent asked to install the application. Install
and launch the desktop editor by default. Use the standalone CLI workflow below
only when explicitly requested. The agent performs the setup; no separate GUI
installer or global Python, Node, pip, uv or MCP registration is needed.

## 1. Help a first-time user choose

Explain the choices in the user's language, even when the agent usually replies
briefly. In **one message**, ask only about missing choices. Use complete
sentences and a concrete example for each option. Explain what works, what
they give up, what requires a separate sign-in or download and what they can
change later. Keep the relevant explanations below in the question itself.
A list of switches or a link to this guide is insufficient. If a form has only
short labels, send the explanation before displaying it.

### Example first message

> **Where should I install Agents Chat?** This folder contains the installer.
> Choose a separate location for the app, projects, settings and chat history.
> You'll open it with **Start Editor.cmd**. Would you also like a shortcut on
> the desktop, in the Start menu, in both places or neither?
>
> **How would you like to use Telegram?** The control chat is your private
> conversation with the bot. You can ask “What is my team working on?” or
> start a chat from your phone while the computer and Manager are running.
>
> 1. **Skip Telegram.** Work in the desktop app. There is no remote control
>    via Telegram until you set it up later.
> 2. **Bot only.** Choose this for remote control without signing in to your
>    personal Telegram account on this PC. Create a bot with @BotFather, enter
>    its token in the app, then use the one-time link and press **Start**.
>    The control chat works. For a separate topic per agent you must prepare
>    a forum group yourself and give the bot permission to manage topics.
> 3. **Bot plus local Telegram sign-in.** Choose this to create project groups
>    and organize them into Telegram folders automatically. You'll also need
>    Telegram API credentials and a separate sign-in on this PC. Only chats
>    you select are linked. Participants in a linked group can see messages
>    sent there, including excerpts and file paths.
>
> **For option 3, what can the connector access?** I recommend **Only the
> application's chats** for team work. Control, groups and folders still work.
> **Personal conversations too** also lets agents use your account to search, read
> and send messages outside the project's chats. Results may reach a model,
> a local log or the control chat. You can change this in Telegram settings.
> These rules apply to the connector. They cannot limit other tools an agent
> can use with full access to your computer.
> You never need to share a password, bot token or login code here.
>
> **Would you like voice input in Editor or Telegram?** On Windows, you can dictate into an Editor draft without Telegram. In Telegram, you can dictate commands,
> listen to replies, or use both. Voice input transcribes microphone messages
> on this computer using a CPU or GPU (the GPU package is about 1.3 GB).
> Recognition defaults to Russian. Tell me if you want English instead.
> Spoken replies add a
> Russian voice message after the final text (about 340 MB, separate model
> with commercial use restrictions). Both can be added or turned off later.
>
> **Can agents work in a browser?** By default nothing is connected. Choose
> Chrome, Edge, Opera, Firefox or any combination to work with your own
> signed-in tabs. You'll enable the extension per profile and decide whether
> to share one tab or all tabs. The signed Firefox add-on stays installed after restart.
> Browser for Agents uses a separate browser and requires its own download.
> Skip this if you only need code and chat.
>
> For example, “Install in my chosen folder, desktop shortcut only, bot only,
> voice input, no spoken replies, Chrome.”

If the location is missing, wait for the owner's path. Never make one up.
If they say just “Telegram” or “voice”, clarify the missing choice by describing
the outcome. Ask about personal correspondence only for the local sign-in.
A sign-in does not grant that permission. The scope is an application policy,
not an OS sandbox for an agent with full access to the computer.
Before running the installer, summarize the choices and any manual steps.
Respect prior answers. If they skip Telegram, skip questions about its options.

### Translate the choices into installer arguments

| What the user wants | Arguments for a fresh installation | How to check |
| --- | --- | --- |
| Local editor only | `-Telegram none -Voice no` | The editor opens without Telegram pairing. |
| Bot and control chat | `-Telegram bot -TelegramAccess program` | Pair the bot, then try `/status` in the private chat. |
| Automatic groups and folders | `-Telegram personal -TelegramAccess program` | Activate the local login and pair the bot. |
| Also personal correspondence, explicitly requested | `-Telegram personal -TelegramAccess personal` | Check the scope in Telegram settings. |
| Local dictation in Editor or Telegram voice input | Add `-Voice yes` | Check the speech self-test. For Editor, allow microphone access for desktop apps and use the microphone beside Send. For Telegram, enable voice input in its settings. |
| Spoken replies | Run the [separate installer](#spoken-replies) | Enable spoken replies in Telegram settings. |

**Do not confuse** `-Telegram personal` (install the local connector) with
`-TelegramAccess personal` (allow access beyond program chats). When setting
up just the bot, leave the owner ID empty. Saving with Telegram enabled
opens a one-time link. Press **Start** in the private chat within ten minutes.
Use **Link Telegram without looking up the ID** only if you need a new link.
It replaces the previous one. Preserve an existing owner ID on upgrades.
If `/status` works but free text fails, check the control agent's sign-in,
model, permissions and quota. Enabling personal correspondence will not fix
a model error.

Tell the user **before sharing a tab** that the agent can read, click and type
as them. All tabs includes future tabs and allows opening, moving and closing
tabs. Groups include future matching agents across chats. The toolbar can
revoke access. Browser control is available to Codex and Claude Code only.

On Windows, if the package includes `src/editor/browser/install.ps1`, also offer
Chrome, Edge, Opera, Firefox and a dedicated Browser for Agents in the initial question.
Default to none. Allow any combination. Pass the chosen names to `install-editor.ps1`
using e.g. `-Browsers 'chrome,edge,firefox'`. The `foundry` choice additionally needs
`-BrowserBundle` with the extracted compatible Browser for Agents package.
Check individual results. Enable extensions manually in the intended profiles.
For later setup use the package's `src/editor/browser/install.ps1` with the same
`-Root`, `-Browsers` and, where needed, `-BrowserBundle` arguments. Access starts off. See the [browser setup guide](docs/browser.md).

On updates, `install-editor.ps1` also checks previously prepared extensions.
Show the chosen browser folders under `Application/Extensions`. After files
change, ask the user to reload the extension in Chrome, Edge or Opera and check
the badge. Ask them to choose access once after moving from 0.4.x.
Report failures by browser and preserve local edits.

For desktop Firefox 140+, update the Editor first. Show the full path to
the signed `browser-control-0.5.0.xpi` in Application/Extensions/Firefox.
Install it over 0.4.x in each intended profile. Keep newer versions.
Firefox checks GitHub Pages for subsequent updates when automatic updates
are enabled. If a temporary copy is loaded,
restart Firefox first. In the intended profile press **Ctrl+Shift+A**, select
**Extensions**, open the gear menu and choose **Install Add-on From File…**.
Select the XPI and confirm. Before granting access, explain that the AI
provider may receive the profile label, site origins, titles, requested page
text and action results. Both modes request HTTP(S) permissions for navigation.
Only this tab allows the chosen tab across sites until closed. If the browser
loses its session marker, select the tab again. All tabs survives restarts.
Choose access once when upgrading from 0.4.x.

Reuse answers already given and, on upgrades, inspect
`Editor/config/installation.json` together with actual Telegram/speech settings.
Do not ask again. A bot-only fallback is available if personal login is unwanted:
control and topics in prepared groups work, but automatic groups and personal
folders do not. Explain this difference when presenting the choices.
While a destination is missing, inspect prerequisites but do not install.
With a known destination, independent preparation may continue while a missing
optional choice is pending; silence is not consent to shortcuts or Telegram.

```text
<InstallRoot>/
  Application/       program, pinned Node, optional local speech runtime/models
  Editor/            projects, chats, settings, controller workspace, cache
  Telegram/          optional personal connector
    app/             bundled code
    runtime/         its pinned Python and packages
    data/            encrypted login and operation results
    cache/           downloads and temporary files
    logs/
  Start Editor.cmd
```

All example paths are illustrations, never defaults. Explicit separate program
and data paths take precedence. On Windows the complete `Editor` path may have
at most 79 UTF-16 units; check before installing and ask for a shorter root if
necessary, without choosing one yourself. Only Windows x64 desktop is verified;
on another OS, ask whether the standalone CLI is wanted instead.

Use the package named by the release receipt, verify its SHA-256 and read the
packaged `docs/editor.md` and relevant `docs/user-guide.md`. The source checkout
without `release.json` is not an installable release. The current public package
is named in [validation](docs/validation.md); do not substitute an older package
that lacks the requested optional components. The archive has installers and
`release.json` directly at its root. Keep extracted packages and scratch under
the chosen root where practical; preserve any existing contents.

If `release.json` already sits beside this INSTALL.md, this folder is the extracted
package: use it directly as `Package` and verify its manifest. Do not search for
another blueprint or nested release archive inside it.

Prerequisites: Git >=2.38, Windows x64, .NET Framework 4.8, WebView2 Runtime, and
a signed-in Codex CLI or Claude Code, or the [optional OpenCode component](#opencode). Their existing
profiles are external prerequisites, not silently relocated by this installer.
Node and optional Python/speech are private runtimes verified against their lock
files. Before installing voice, explain its download size (current CUDA bundle
about 1.3 GB, plus extraction space). Choose technical runtime/CPU/GPU details
from the machine and locks; do not ask the owner to select dependency versions.
If the owner asks for English dictation, [set the recognition language](docs/start.md#dictate-a-task-and-hear-the-result)
after installing voice input. Changing the interface language alone leaves
the recognition language unchanged.

## 2. Install, connect and verify

Run the steps in the same 64-bit Windows PowerShell session.
Before each step explain what is about to change. Afterwards describe
what succeeded, what still needs the owner and how to recover from a failure.

### A. Check the location and prerequisites

Set `$InstallRoot` to the absolute path the owner supplied. Check the printed
Git version (2.38 or later) and inspect any existing files before proceeding.

```powershell
$ErrorActionPreference = 'Stop'
if (-not $InstallRoot -or $InstallRoot -notmatch '^(?:[A-Za-z]:[\\/]|\\\\)') {
    throw 'Set $InstallRoot to the absolute path chosen by the owner'
}
$InstallRoot = [IO.Path]::GetFullPath($InstallRoot)
$Editor = Join-Path $InstallRoot 'Editor'
if ($Editor.Length -gt 79) { throw 'Ask for a shorter installation path' }
if (-not [Environment]::Is64BitProcess -or $env:OS -ne 'Windows_NT') { throw 'Use 64-bit Windows PowerShell' }
git --version
if ($LASTEXITCODE) { throw 'Git is required' }
if (Test-Path -LiteralPath $InstallRoot) { Get-ChildItem -LiteralPath $InstallRoot -Force -Name }
```

Inspect the destination first. Preserve chats, settings, authorization, foreign
files and shortcuts. Editor 0.3 data is incompatible with 0.4+: request another
data location rather than deleting or silently migrating it. The installer lets
the program prepare or verify `Editor` before writing anything there, and stops
without changes if the folder belongs to something else or a newer version.
A clean 0.8.0 installation that never started left an `Editor` with only its
installer's `cache/` and `config/` files, which is refused as well: show the
owner its contents and, with consent, move it aside or use another data path. Stop this Manager
normally before replacing active components. Closing its window does not stop
it. If teams are busy and a restart was not authorized, finish preparation and
arrange the restart time; never stop an unrelated process.

Pause guest listeners and finish any CLI commands that use this installation.
If the installer reports an active process, let it finish before retrying.
After updating, verify the same history, settings and session bindings, then
resume the guest listeners. After an explicit disconnect, run `adapter connect` from the same guest session. See the [guest guide](docs/user-guide.md#внешний-участник-чата-редактора), [upgrade procedure](docs/user-guide.md#обновление-и-откат) and the [0.18.0 upgrade notes](docs/releases/0.18.0/README.md).

Back up Editor after stopping the writers. Once a journal is split, the entire
Editor root requires a compatible release. The installer blocks rollback.
For an existing installation with a working personal connector, update the
program with `install.ps1 -Target <Application> -DataScope editor -EditorHome <Editor>`
using the existing folders. This preserves connector and speech components.

This also applies to settings-only updates: the installer refuses a live Manager
to avoid overwriting its in-memory settings. For offline setup, prefill the files
listed by the locks in `Application/.local/downloads`, `Telegram/cache/downloads`
and `Editor/cache/speech-downloads`. Node also accepts `-RuntimeArchive`.
With separately chosen application/data paths, explicitly save the connector's
absolute root as `personalConnectorRoot` in `Editor/config/telegram-control.json`
while Manager is stopped; the standard wrapper writes it automatically.

### B. Get and verify 0.18.0

Start in the repository root, the trusted extracted package, or an empty
working folder if you only have the GitHub link. This uses the local ZIP
when available. Otherwise it fetches the ZIP and its receipt from GitHub
into a fresh staging directory. Check an externally obtained ZIP against
the [published checksum](docs/releases/0.18.0/artifact.json) before extraction.
The final line must print `0.18.0`. Stop on a mismatch.

```powershell
$Blueprint = (Get-Location).Path
$Release = 'docs/releases/0.18.0'
$Zip = 'agents-chat-0.18.0.zip'
if (Test-Path -LiteralPath "$Blueprint/release.json") {
    $Package = $Blueprint
} else {
    $Stage = Join-Path $InstallRoot ('.setup-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $Stage | Out-Null
    $Source = Join-Path $Blueprint $Release
    if (-not (Test-Path -LiteralPath "$Source/artifact.json")) {
        $Source = $Stage
        $Url = "https://raw.githubusercontent.com/aabramovsky/AI-agents-chat-blueprint/main/$Release"
        foreach ($Name in @('artifact.json', $Zip)) {
            Invoke-WebRequest -UseBasicParsing -Uri "$Url/$Name" -OutFile "$Stage/$Name"
        }
    }
    $Receipt = Get-Content -LiteralPath "$Source/artifact.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    $Archive = Join-Path $Source $Zip
    if ($Receipt.version -ne '0.18.0' -or $Receipt.archive -ne "$Release/$Zip" -or
        (Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash -ne $Receipt.sha256) {
        throw 'Unexpected package or SHA-256 mismatch'
    }
    $Package = Join-Path $Stage 'package'
    Expand-Archive -LiteralPath $Archive -DestinationPath $Package
}
$Manifest = Get-Content -LiteralPath "$Package/release.json" -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Manifest.version -ne '0.18.0' -or $Manifest.files.Count -ne 263) { throw 'Unexpected release' }
foreach ($File in $Manifest.files) {
    if ((Get-FileHash -LiteralPath (Join-Path $Package $File.path) -Algorithm SHA256).Hash -ne $File.sha256) {
        throw "Invalid package file: $($File.path)"
    }
}
$Manifest.version
```

### C. Install the editor

For a **new installation**, use the owner's choices. The first example is a
local editor without extras. The second adds a desktop shortcut, bot, voice
input and two extensions. Use `keep` for unchanged settings during upgrades.
For existing personal connectors use the upgrade instructions above.
For offline Node append `$Options += @('-RuntimeArchive', $NodeZip)` before running.

```powershell
$Options = @('-DesktopShortcut','no','-StartShortcut','no','-Telegram','none','-Voice','no')
# For the second example, replace the line above with these two lines:
# $Options = @('-DesktopShortcut','yes','-StartShortcut','no',
#              '-Telegram','bot','-TelegramAccess','program','-Voice','yes','-Browsers','chrome,firefox')
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$Package/install-editor.ps1" -Root $InstallRoot @Options
if ($LASTEXITCODE -ne 0) { throw 'Installation stopped. Inspect the error above.' }
```

### D. Check the result before opening a window

Expect the requested version, the intended Editor directory and a matching
data identity. Look at each requested component. If a browser, Telegram
or voice step failed, explain what still works and repair only the failed
part. A new installation without extras has an empty optional results object.

```powershell
$App = Join-Path $InstallRoot 'Application'
$Active = Get-Content -LiteralPath "$App/.local/installation.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$Storage = Get-Content -LiteralPath "$Editor/storage.json" -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Active.version -ne $Manifest.version -or -not $Storage.rootId -or
    $Storage.rootId -ne $Active.editorRootId -or $Active.editorHome -ne $Editor -or
    -not (Test-Path -LiteralPath "$InstallRoot/Start Editor.cmd" -PathType Leaf)) {
    throw 'Check version, editor binding and launcher before starting'
}
$Active | Select-Object version,editorHome
(Get-Content -LiteralPath "$Editor/config/installation.json" -Raw -Encoding UTF8 | ConvertFrom-Json).optional
```

If the owner has already specified an application language, pass `-Language ru`
or `-Language en`. Do not add a mandatory setup question. A fresh installation
otherwise selects Russian when either the Windows UI language or regional format
is Russian, and English otherwise. The program writes this preference during
`editor --prepare --language ru|en`; do not edit it directly. Updates preserve the
existing choice. The sidebar's **Русский / English** selector changes program
text without changing the language of conversations with agents.
Short guides: [English](docs/quickstart.en.md), [Русский](docs/quickstart.ru.md).

Shortcuts and voice accept yes/no/keep; Telegram accepts none/bot/personal/keep;
access accepts program/personal/keep. `keep` preserves prior choices; on a fresh
installation it does not enable an unspecified option. The script does not ask
questions, log in or publish chats. It installs selected components, writes
relative launchers and preferences, and creates only requested shortcuts using
the actual Windows Desktop/Programs known folders. It refuses foreign launcher
or shortcut conflicts. `-UpdateLaunchers` is appropriate only after verifying
that an older launcher belongs to this installation. An optional component's
failure is recorded for repair without preventing local GUI use.

### E. Launch once and finish setup

Start via the Windows shell, as a double click, so the Manager does not inherit
the installing agent's output handles or environment:

```powershell
explorer.exe (Join-Path $InstallRoot 'Start Editor.cmd')
```

Then check the running Manager's home with
`Application/chat.ps1 editor --home <InstallRoot>/Editor --no-open --json`.
Do not run this check before shell launch: it can start a Manager itself. Report
only the needed home/version, never the temporary key in the returned URL.
Always use the root launcher or its shortcuts; `Application/editor.cmd` without
an explicit home can open another data directory.

Complete the selected options. In the personal control chat ask the owner to
send `/status`, then “What projects do I have?” The command checks the bot
connection. The question also checks that the control agent can respond.
For topics in bot-only mode, create a forum group manually, add the bot as
an admin with Manage Topics and enter the group ID for the chosen chat.

1. Personal Telegram: open the local login from GUI -> Telegram, or open
   `Telegram/Connect.cmd` through Explorer before Manager startup. API hash,
   QR/code and 2FA belong in that local window, never in a model conversation
   or tool log. The API pair comes from the owner's application at
   my.telegram.org. After login, use the GUI activation button: it checks the
   account and discovers the owner's ID automatically. First migration from an
   external connector needs a **new authorization**; never copy its vault or
   StringSession. The old external group-creation path remains selected until
   activation succeeds. Later upgrades preserve this installation's login.
2. Bot: preserve an existing dedicated bot for this installation. Otherwise
   explain `/newbot` in @BotFather and local token entry in GUI -> Telegram;
   automatic BotFather registration is not promised. Do not disable a foreign
   webhook/poller. With personal login, the automatic control-connect button
   sends `/start` as the owner. Bot-only mode supplies a random one-use pairing
   link valid for 10 minutes, avoiding manual numeric-ID lookup. It does not
   trust whichever stranger messages the bot first.
3. Voice: the wrapper installs and repairs the pinned speech bundle and runs
   its synthetic-audio self-test. Follow the actual result, not merely the
   presence of files. Repair own incomplete runtimes in place, preserving data.
4. Verify the intended Editor home, saved access mode, control response and
   single helper process. Map only explicitly requested chats. Use a clearly
   named test chat for authorized live tests; creating a team alone does not
   authorize publishing its stream. Do not claim live login, delivery or voice
   testing from mocked tests alone.

Raising access to personal correspondence requires GUI or the owner's direct
Telegram control command:
`/command telegram.access.set {"scope":"personal"}`.
A model, free text or voice cannot raise it. Lowering cancels outstanding helper
work; an already-sent write may have happened and is not replayed. Personal
results may enter the model, local journal and control chat. Exports/downloads
default to `Telegram/data/results`; another destination needs a specific task.
`Connect.cmd --logout` revokes this installation's own Telegram session; deleting
its files alone does not revoke it. Existing foreign integrations are untouched.

Shared chats with another installation are set up later in the GUI under
**Machines**, only when the owner asks; pairing is Windows-only in this version
and each installation needs its own Telegram bot. The installer does not pair.

If installation is inside a code repository, ignore that exact directory while
preserving other ignore rules. Report installed version, paths, shortcuts,
selected/ready components, actual checks and any concrete remaining login step.

### OpenCode

If requested, add OpenCode 2.5.1 after installing the Windows x64 editor.
Use the verified package from this release and the same installation root.

```powershell
$OpenCode = Join-Path $Package 'src/editor/opencode'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$OpenCode/install.ps1" -Root $InstallRoot -Download
if ($LASTEXITCODE -ne 0) { throw 'OpenCode installation failed' }
```

This installs a separate copy and profile. For offline setup replace
`-Download` with `-Archive $ZipPath` or `-Executable $ExePath`. The script
checks SHA-256. If a provider needs sign-in, the owner can run the following
command and use `/connect` in this profile.

```powershell
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$OpenCode/open.ps1" -Root $InstallRoot
```

Close the interactive CLI and refresh the model list in the editor.
Use **+** next to the tabs to [add an OpenCode agent](docs/editor.md#участники-opencode).

### Spoken replies

Only if requested, run the following after step D. Explain the separate
340 MB download and the [model terms](docs/editor.md#голосовые-ответы-агентов)
first. This step does not require voice input.

```powershell
$Tts = Join-Path $App "$($Active.app)/src/editor/speech/install-tts.ps1"
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Tts -Root $InstallRoot
if ($LASTEXITCODE) { throw 'Voice output setup failed. Check the speech self-test.' }
```

Reopen Telegram settings and enable spoken replies. A successful answer
arrives as text followed by Russian audio. A dictated question with a text
answer only is a valid setup when the owner chose voice input alone.

### Finish the desktop setup

After verifying the requested components, clean up only the staging directory
created by this run if it contains only this run's files. Preserve the original
distribution, installed components and Editor data. Summarize what works, which
features need manual activation and where to launch the editor.

The GUI installation ends here. Continue only for an explicit standalone CLI request.

## 3. Standalone CLI: install and initialize

Here **Target** is the exact standalone chat folder supplied by the owner,
without automatically appending `Application` or `Editor`. If absent, ask as in
section 1; never invent `<project>/agents_chat`. Identify the target **Project**
root separately: its instructions and harness settings belong to that project,
not to the blueprint. If CLI shortcuts are requested, clarify what they should
launch; the GUI shortcuts do not automatically apply to this route.

Inspect Target first. If this product is already installed, follow the upgrade procedure in its guide, preserving data and local state. If the folder holds an incompatible chat implementation or conflicting files, report that concrete conflict instead of overwriting it.

Windows, with paths adapted to the owner's project:

```powershell
$Blueprint = (Get-Location).Path
$Project = '<target project root>'
$Target = '<exact CLI chat destination supplied by the owner>'
$Package = $Blueprint
if (-not (Test-Path -LiteralPath "$Package\release.json" -PathType Leaf)) {
    $Package = Join-Path $Blueprint 'package'
    $Source = Join-Path $Blueprint 'docs\releases\0.18.0'
    $Receipt = Get-Content -LiteralPath "$Source\artifact.json" -Raw -ErrorAction Stop | ConvertFrom-Json
    $Archive = Join-Path $Source 'agents-chat-0.18.0.zip'
    if ($Receipt.version -ne '0.18.0' -or (Get-FileHash -LiteralPath $Archive -Algorithm SHA256 -ErrorAction Stop).Hash -ne $Receipt.sha256) {
        throw 'Unexpected version or package checksum mismatch'
    }
    if (Test-Path -LiteralPath $Package) { throw 'Choose an unused extraction directory' }
    Expand-Archive -LiteralPath $Archive -DestinationPath $Package -ErrorAction Stop
}
$Manifest = Get-Content -LiteralPath "$Package\release.json" -Raw -ErrorAction Stop | ConvertFrom-Json
if ($Manifest.version -ne '0.18.0') { throw 'Unexpected package version' }

powershell -NoProfile -ExecutionPolicy Bypass -File "$Package\install.ps1" -Target $Target
if ($LASTEXITCODE -ne 0) { throw 'Installation failed; inspect the error above' }
& "$Target\chat.ps1" init
```

Choose another extraction folder if `package` already contains work. For offline setup, add `-RuntimeArchive '<official-node-zip>'` to the installer.

Linux/macOS, from the repository folder (compare the printed SHA-256 with `artifact.json` before extracting):

```sh
sha256sum docs/releases/0.18.0/agents-chat-0.18.0.zip  # macOS: shasum -a 256 <archive>
unzip docs/releases/0.18.0/agents-chat-0.18.0.zip -d package
sh package/install.sh --target '<owner-supplied-CLI-chat-path>'
'<owner-supplied-CLI-chat-path>/chat.sh' init
```

Core releases have passed source tests and ZIP installation on Windows, Ubuntu
and macOS. The desktop shell and live editor providers are Windows-only verified;
see [validation](docs/validation.md). Require Git >=2.38 for synchronization.
Offline syntax: `--runtime-archive <official-node-tar.gz>`.

If the owner supplied a remote **for the chat**, use `init --remote <URL>` on the first initialization. It is a dedicated chat-data repository, separate from the project's code repository. Without a remote, create a local chat. Install tools separately on each machine; only chat data is synchronized.

If Target is inside a code repository, ignore that exact chat folder in the project's `.gitignore`. If Target equals the project root, ignore only the chat-created paths (`.local/`, `store.git/`, `app/releases/`, and launchers), not the entire project. Keep local harness settings local according to the project's rules.

## 4. Standalone CLI: connect the receiving external agent

Use the role assigned by the owner and a free participant ID. An agent can join at any time. A new participant receives current summaries without replaying the entire old conversation. Use `who` to inspect existing participants.

Run connection commands **from the receiving session**. Do not attach another person's or agent's session on its behalf. Pass a short role with `--role '<role text>'`; use `--role-file <UTF-8-file>` for longer descriptions.

### Codex Desktop

```powershell
& "$Target\chat.ps1" adapter connect --as implementer --harness codex --role 'Implement and report completed changes' --project $Project --mode after-turn --start
& "$Target\chat.ps1" adapter status --as implementer
```

Choose `--mode immediate` when the owner requests immediate delivery. If the host lacks the chosen capability, report it; do not silently change the promised mode. Manual `inbox` / `read` remains available.

### Claude Code

```powershell
& "$Target\chat.ps1" adapter connect --as reviewer --harness claude --role 'Review completed changes' --project $Project
& "$Target\chat.ps1" adapter install-hooks --as reviewer --project $Project
```

The adapter uses `CLAUDE_CODE_SESSION_ID` (or `CLAUDE_SESSION_ID`); if absent, pass the real session ID explicitly through `--session`. Never invent a session ID for a live agent.

Each new Claude participant must install its own hooks. `connect` supplies that exact command in `nextStep` and a `wait` command. Run **one native background wait task** to wake an idle session. It includes `--inline-chars 3000`, a sync interval, and the participant's busy-file. After a wake, process the notification and leave one wait again. A short batch includes its bodies; a large batch contains a read command.

`install-hooks` preserves existing settings and adds permissions for all commands of this installed chat's launcher, without granting blanket shell permission. In one-shot `claude -p`, a background wait keeps the process running; omit it when no continuing participation is intended.

For an unsupported harness, finish the installation and document manual `inbox` / `read` usage instead of claiming automatic delivery works.

## 5. Standalone CLI: recovery and project instructions

`connect --project` and Claude's `install-hooks` maintain a short block in `AGENTS.md` / `CLAUDE.md`, preserving other instructions. Check that it points to the installed chat and explains startup recovery, new participant IDs, and completed-result messaging.

At session start or continuation, run `adapter resume --harness codex` or `adapter resume --harness claude`. This finds only the current session's binding. Codex refreshes its CLI/bridge and starts an absent watcher. Claude's SessionStart/SessionEnd support continuation and remind the agent about its wait task.

To continue an existing role from a different session, specify `resume --as <id>` explicitly. Replacing an occupied session requires an explicit `--takeover`. A deliberately disconnected subscription requires `connect`; `resume` does not re-enable it.

Full Codex Desktop restart has not been live-tested. An initial owner prompt may be needed to let the agent run its recovery instruction.

## 6. Standalone CLI: verify and report

```powershell
& "$Target\chat.ps1" doctor
& "$Target\chat.ps1" who
& "$Target\chat.ps1" adapter status --as '<your-id>'
```

If another participant is already available, verify one request/reply exchange. Otherwise, state that inter-agent delivery has not yet been tested; do not create or impersonate a peer just to claim a successful check.

Report the installation path, version, participant and role, delivery mode, doctor result, actual exchange checked, and any concrete remaining step. Successful connection alone is not proof of message delivery.
