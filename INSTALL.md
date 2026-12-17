# Install Agents Chat

This is the entry point for an AI agent asked to install the application. Install
and launch the desktop editor by default. Use the standalone CLI workflow below
only when explicitly requested. The agent performs the setup; no separate GUI
installer or global Python, Node, pip, uv or MCP registration is needed.

## 1. Collect only missing choices

This folder is the installer/distribution (**Blueprint**), not the destination.
**If the owner supplied no installation path, ask for it and wait. Never invent
one.** Explain what will go there, and combine the missing choices in one question:

> Where should I install the program and its project/chat data? This folder is
> the distribution. Which shortcuts do you want: Desktop, Start menu, both or
> neither? Set up Telegram: no, text, or text and voice? Automatic groups and
> folders require a local personal-account login. Should the program handle
> only its own chats, or also your personal correspondence? This is a program
> policy, not isolation from agents with full computer access.

Reuse answers already given and, on upgrades, inspect
`Editor/config/installation.json` together with actual Telegram/speech settings.
Do not ask again. A bot-only fallback is available if personal login is unwanted:
control and topics in prepared groups work, but automatic groups and personal
folders do not. Do not burden every owner with a separate technical question.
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
installed/authenticated Codex CLI and/or Claude Code for agents. Their existing
profiles are external prerequisites, not silently relocated by this installer.
Node and optional Python/speech are private runtimes verified against their lock
files. Before installing voice, explain its download size (current CUDA bundle
about 1.3 GB, plus extraction space). Choose technical runtime/CPU/GPU details
from the machine and locks; do not ask the owner to select dependency versions.

## 2. Install, connect and verify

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
resume the guest listeners. See the [0.14.0 upgrade notes](docs/releases/0.14.0/README.md).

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

From the verified package use `install-editor.ps1`. Its `Root` means the whole
installation, unlike the older `install.ps1 -Target`, which means the application
or standalone CLI-chat folder. Example with choices already supplied:

```powershell
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$Package/install-editor.ps1" -Root $InstallRoot -DesktopShortcut yes -StartShortcut no -Telegram personal -TelegramAccess program -Voice yes
if ($LASTEXITCODE -ne 0) { throw 'Core installation failed; inspect the reported cause' }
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

Complete the selected options:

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
Optional OpenCode 2.5.1 uses a separate profile on Windows x64. See
[OpenCode](docs/editor.md#участники-opencode) and
[local Russian voice replies](docs/editor.md#голосовые-ответы-агентов)
for optional setup. Install these components only when requested.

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
$PackageDir = Join-Path $Blueprint 'package'

$Receipt = Get-Content (Join-Path $Blueprint 'docs\releases\0.14.0\artifact.json') -Raw | ConvertFrom-Json
$Archive = Join-Path $Blueprint $Receipt.archive
if ((Get-FileHash $Archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $Receipt.sha256) {
    throw 'Package checksum mismatch'
}
Expand-Archive $Archive -DestinationPath $PackageDir
$Package = $PackageDir

powershell -NoProfile -ExecutionPolicy Bypass -File "$Package\install.ps1" -Target $Target
if ($LASTEXITCODE -ne 0) { throw 'Installation failed; inspect the error above' }
& "$Target\chat.ps1" init
```

Choose another extraction folder if `package` already contains work. For offline setup, add `-RuntimeArchive '<official-node-zip>'` to the installer.

Linux/macOS, from the repository folder (compare the printed SHA-256 with `artifact.json` before extracting):

```sh
sha256sum docs/releases/0.14.0/agents-chat-0.14.0.zip  # macOS: shasum -a 256 <archive>
unzip docs/releases/0.14.0/agents-chat-0.14.0.zip -d package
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
