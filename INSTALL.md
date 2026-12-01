# Install AI Agents Chat

This is the entry point for an AI session asked to install the application from
this blueprint. Install and launch the desktop editor by default. Use the
standalone CLI workflow in section 3 onward only when explicitly requested.

## 1. Require a destination and ask about shortcuts

**Blueprint** is this folder: the installer/distribution, not the selected
installation destination. **InstallRoot** is the root supplied by the owner.
For example, if they specify `D:\AgentsChat`, create:

```text
D:\AgentsChat\
  Application\       program and local Node runtime
  Editor\            projects, chats, attachments, settings and editor state
  Start Editor.cmd   GUI launcher using the adjacent Editor folder
```

**If no installation path was supplied, ask for it and wait for the answer.**
Never invent a destination from the current directory, project directory,
neighboring folder, user profile or any other location. A supplied blueprint
path identifies the source, not the destination. While waiting, read instructions
and check dependencies; do not start installation or create shortcuts.

In that same question, explain what this folder is and briefly describe what
will be installed. Also ask about **Desktop** and **Start menu** shortcuts. Example:

> This folder is the Agents Chat installer/distribution. Which folder should I
> install it into? It will contain the program with its local runtime, project
> and chat data, and a launcher. Would you like shortcuts on the Desktop and in
> the Start menu: both, either one, or neither?

If a destination was already supplied, do not ask again; ask only for missing
shortcut preferences. Reuse previous answers. Silence does not authorize
shortcuts; with a known destination you may install the program while waiting
for the shortcut answer. Outside Windows, explain that the desktop shell is
only verified on Windows and ask whether a standalone CLI chat is wanted;
do not substitute that route for the GUI without an answer.

Example paths are not defaults. Explicit instructions for separate application
and data paths take precedence over this layout. Clarify an ambiguous path's
purpose instead of guessing. On Windows the full `Editor` path must be at most
79 UTF-16 units long; explain the limit and ask for a shorter path if needed,
without choosing one yourself. Calculate the length before installation: a
successful editor launch does not check this limit. Long project/chat folder names are shortened as
needed; GUI titles stay complete.

### Use the packaged release

The current package is `docs/releases/0.4.1/agents-chat-0.4.1.zip`. Check its SHA-256 against `docs/releases/0.4.1/artifact.json`, then extract it into a suitable scratch or package folder. This archive has `release.json`, installers and its own `docs/user-guide.md` directly at its root, without an enclosing version folder.

Read the packaged `docs/editor.md` for the GUI and the relevant parts of
`docs/user-guide.md`. The guide's standalone CLI examples do not replace this GUI
installation workflow. The source checkout itself is not an installable release:
its root has no `release.json`. No build or global Node/npm is needed.

Require Git >=2.38. The installer fetches official Node24.22.3, verifies its pinned checksum, and stores it in the application folder. System Node is not changed. For offline installation, supply the matching official archive listed in `runtime-lock.json`.

The desktop shell requires Windows x64, .NET Framework 4.8 and WebView2 Runtime.
Install and authenticate Codex CLI and/or Claude Code to run agents. Core releases
have passed source tests and ZIP installation on Windows, Ubuntu and macOS;
the desktop shell and live editor providers are Windows-only verified.
See [validation](docs/validation.md).

## 2. Install the GUI under the chosen root

Inspect `InstallRoot` and the paths to be created. Preserve existing data and
settings, including unrelated launchers and shortcuts. For an existing
installation, use its actual paths and follow the upgrade guide. Editor 0.4 data
is incompatible with 0.3.x: ask for another data path in that case; do not
automatically migrate, delete or take ownership of old data.

The package installer's `Target` means the **application folder**. Pass
`<InstallRoot>\Application`, then explicitly launch with `--home <InstallRoot>\Editor`.
Do not rely on `ACHAT_EDITOR_HOME` or the system default data directory.

```powershell
# Package and InstallRoot were determined from the verified release and the owner's answer.
$Application = Join-Path $InstallRoot 'Application'
$Editor = Join-Path $InstallRoot 'Editor'
powershell -NoProfile -ExecutionPolicy Bypass -File "$Package\install.ps1" -Target $Application
if ($LASTEXITCODE -ne 0) { throw 'Installation failed; inspect the error above' }
```

Create `<InstallRoot>\Start Editor.cmd` with this content:

```bat
@echo off
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0Application\chat.ps1" editor --home "%~dp0Editor" %*
exit /b %ERRORLEVEL%
```

The file uses only ASCII and resolves paths relative to itself. Adapt the
launcher when the owner explicitly chose a different data location, and check
the resulting `home`. Do not insert a literal non-ASCII path into an ordinary
CMD file: its encoding can corrupt the path. For arbitrary paths, use a separate
UTF-8-with-BOM PowerShell script that passes the path as an argument, leaving
CMD as an ASCII wrapper. Do not leave a backslash immediately before the closing
quote of a CMD `--home` argument.
If the
installation is inside a code repository, ignore its exact directory in that
repository's `.gitignore`, preserving other rules; do not ignore the whole project.

Create only the requested Windows `Agents Chat.lnk` shortcuts, separately on the
current user's Desktop and in their Start menu. Resolve the actual Windows known
folders (`DesktopDirectory` and `Programs`); do not construct paths under
`C:\Users\...`, since these folders may be relocated or synced through OneDrive.
Point both shortcuts to `Start Editor.cmd`, with `InstallRoot` as the working
directory. Update an existing shortcut only if it already points into this same
`InstallRoot`. If its name conflicts with another installation or application,
ask how to resolve that conflict; never silently redirect it.

Perform the first launch through the Windows shell, like a double click:

```powershell
explorer.exe (Join-Path $InstallRoot 'Start Editor.cmd')
```

Do not first start the manager by directly invoking CMD/PowerShell from the
installing agent's session or through `Start-Process`: the manager inherits that
session's environment and output handles and keeps them after the window closes.
Wait for the GUI to appear. Then use
`Application\chat.ps1 editor --home <Editor> --no-open --json` to check the running
manager's `home` field. Never run this check first instead of launching through
the shell: it starts a manager itself. The full JSON contains a temporary window
key; report only the needed field, not the URL containing that key.

For this layout, open the editor through the **root `Start Editor.cmd`** and its
shortcuts. The packaged `Application\editor.cmd` and `chat.ps1 editor` without
`--home` use the system/environment default and may open a different, empty data
directory. The packaged guide's instruction to launch `editor.cmd` does not
apply to this installation. Explain this in the final report to the owner too.

Create projects and teams in the window; this route needs no `init`, external
session connection or edits to project `AGENTS.md`/`CLAUDE.md` files.

Report the version, application and data paths, launcher, shortcuts created,
actual verification and any remaining steps. **The GUI installation ends here.
Continue below only for an explicitly requested standalone CLI chat.**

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

$Receipt = Get-Content (Join-Path $Blueprint 'docs\releases\0.4.1\artifact.json') -Raw | ConvertFrom-Json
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
sha256sum docs/releases/0.4.1/agents-chat-0.4.1.zip  # macOS: shasum -a 256 <archive>
unzip docs/releases/0.4.1/agents-chat-0.4.1.zip -d package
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
