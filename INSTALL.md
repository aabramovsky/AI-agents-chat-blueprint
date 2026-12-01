# Install AI Agents Chat into another project

This is the entry point for an AI session asked to install the chat from this blueprint. Complete installation and connect the receiving session where the harness supports it.

For the desktop editor, install once into a central application folder, such as
`D:\AgentsChat\Application`, then run its `chat.ps1 editor --home 'D:\AgentsChat\Editor'`.
Create projects and teams in the GUI; this route does not need `init`. Editor
data paths on Windows must be at most 79 UTF-16 units long; choose a short path.
Long project/chat folder names are shortened as needed; GUI titles stay complete.
Editor
0.4 data is incompatible with 0.3.x: choose a new data directory. Existing editor
data is not migrated or deleted. The standalone CLI workflow below remains available.

Only two paths are required:

- **Blueprint**: the clone or downloaded copy of this repository.
- **Target**: the owner's requested installation folder. If they specify a project but no chat subfolder, use `<project>/agents_chat`.

Identify the target **Project** root separately: its `AGENTS.md` / `CLAUDE.md` and harness settings belong to that project, not to the blueprint.

## 1. Use the packaged release

The current package is `docs/releases/0.4.1/agents-chat-0.4.1.zip`. Check its SHA-256 against `docs/releases/0.4.1/artifact.json`, then extract it into a suitable scratch or package folder. This archive has `release.json`, installers and its own `docs/user-guide.md` directly at its root, without an enclosing version folder.

Read the packaged guide. The source checkout itself is not an installable release: its root has no `release.json`. No build or global Node/npm is needed for the packaged installation.

Require Git >=2.38. The installer fetches official Node24.22.3, verifies its pinned checksum, and stores it in the target chat. System Node is not changed. For offline installation, supply the matching official archive listed in `runtime-lock.json`.

## 2. Install without overwriting unrelated work

Inspect Target first. If this product is already installed, follow the upgrade procedure in its guide, preserving data and local state. If the folder holds an incompatible chat implementation or conflicting files, report that concrete conflict instead of overwriting it.

Windows, with paths adapted to the owner's project:

```powershell
$Blueprint = (Get-Location).Path
$Project = 'D:\Projects\Example'
$Target = Join-Path $Project 'agents_chat'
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
sh package/install.sh --target '/path/to/project/agents_chat'
'/path/to/project/agents_chat/chat.sh' init
```

Core releases have passed source tests and ZIP installation on Windows, Ubuntu
and macOS. The desktop shell and live editor providers are Windows-only verified;
see [validation](docs/validation.md). Require Git >=2.38 for synchronization.
Offline syntax: `--runtime-archive <official-node-tar.gz>`.

If the owner supplied a remote **for the chat**, use `init --remote <URL>` on the first initialization. It is a dedicated chat-data repository, separate from the project's code repository. Without a remote, create a local chat. Install tools separately on each machine; only chat data is synchronized.

If Target is inside a code repository, ignore that exact chat folder in the project's `.gitignore`. If Target equals the project root, ignore only the chat-created paths (`.local/`, `store.git/`, `app/releases/`, and launchers), not the entire project. Keep local harness settings local according to the project's rules.

## 3. Launch the editor or connect an existing session

For the Windows desktop editor, open `editor.cmd` in Target, or run:

```powershell
& "$Target\chat.ps1" editor
```

The desktop shell requires Windows x64, .NET Framework 4.8 and WebView2 Runtime.
Install and authenticate Codex CLI and/or Claude Code first. Create projects and
teams in the editor; it starts its own sessions and manages their message delivery.
The following adapter steps apply only to already-running external sessions.
See the [editor guide](docs/editor.md) for its separate data directory, permissions,
attachments, background operation and session recovery.

### Connect the receiving external agent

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

## 4. Recovery and project instructions

`connect --project` and Claude's `install-hooks` maintain a short block in `AGENTS.md` / `CLAUDE.md`, preserving other instructions. Check that it points to the installed chat and explains startup recovery, new participant IDs, and completed-result messaging.

At session start or continuation, run `adapter resume --harness codex` or `adapter resume --harness claude`. This finds only the current session's binding. Codex refreshes its CLI/bridge and starts an absent watcher. Claude's SessionStart/SessionEnd support continuation and remind the agent about its wait task.

To continue an existing role from a different session, specify `resume --as <id>` explicitly. Replacing an occupied session requires an explicit `--takeover`. A deliberately disconnected subscription requires `connect`; `resume` does not re-enable it.

Full Codex Desktop restart has not been live-tested. An initial owner prompt may be needed to let the agent run its recovery instruction.

## 5. Verify and report

```powershell
& "$Target\chat.ps1" doctor
& "$Target\chat.ps1" who
& "$Target\chat.ps1" adapter status --as '<your-id>'
```

If another participant is already available, verify one request/reply exchange. Otherwise, state that inter-agent delivery has not yet been tested; do not create or impersonate a peer just to claim a successful check.

Report the installation path, version, participant and role, delivery mode, doctor result, actual exchange checked, and any concrete remaining step. Successful connection alone is not proof of message delivery.
