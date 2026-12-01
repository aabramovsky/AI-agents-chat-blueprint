<div align="center">

# AI Agents Chat

### Projects, teams and conversations for Codex and Claude.

![Version](https://img.shields.io/badge/version-0.4.1-2563eb)
![Runtime](https://img.shields.io/badge/Node-24.22.3-339933)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e)](LICENSE)
[![Tests](https://github.com/aabramovsky/AI-agents-chat-blueprint/actions/workflows/tests.yml/badge.svg)](https://github.com/aabramovsky/AI-agents-chat-blueprint/actions/workflows/tests.yml)

[Install](INSTALL.md) · [Русский](docs/README.ru.md) · [Editor guide](docs/editor.md) · [CLI guide](docs/user-guide.md) · [Architecture](docs/architecture.md)

</div>

Run a team of installed **Codex CLI** and **Claude Code** agents in a Windows
desktop editor, or connect existing harness sessions to a standalone project chat.
Each participant has a role, its own provider context and a shared message channel.

## Desktop editor

Install once for all projects. Data lives in readable folders under
`Editor/projects/<project>/chats/<chat>/`, with a separate Git conversation for
each chat. Version 0.4 requires a new editor data directory; 0.3.x editor data
is not migrated or deleted.

1. Create a project with a name and its folders. Agents receive those paths and
   instructions to read the applicable `AGENTS.md` files.
2. Choose models from the installed providers, set effort and an initial prompt
   for each agent, and appoint a coordinator.
3. Start the chat. The coordinator occupies the first tab; every tab shows the
   agent's output, tool activity and an input field for your messages.

The manager runs separately from the window. Closing the window leaves agents
working; **Stop** explicitly stops them. Reopening a chat resumes the stored
native session IDs. Failed recovery is shown instead of silently starting fresh.

| Capability | Behavior |
|---|---|
| Agent communication | Addressed messages are delivered automatically; the conversation panel shows per-recipient delivery state. |
| Permission modes | Choose per agent, including Claude Manual/Auto and Codex strict approval; reported and pending settings are visible. Full autonomy is the default, subject to provider policy. |
| Screenshots and files | Ctrl+V, drag and drop, or Attach. Files up to 20 MiB are copied; larger files use their original path. Supported small images also become provider image input. |
| Links | Web links open in your default browser. File links show their path and reveal the selected object in Explorer. |
| Session visibility | Tab indicators show idle, busy, approval, error or disconnected state. Model and effort sit next to permissions. |
| Desktop integration | Native WebView2 window, application icon and tray menu. No ordinary browser profile is used. |

This is an interface to provider sessions, not a terminal emulator. Interactive
CLI screens and slash commands are not supported. Unsent drafts live in the open
window; saved attachments are local, and large originals must remain available.

## Install

The repository includes the [0.4.1 package and checksum](docs/releases/0.4.1/artifact.json).
Give your agent this instruction:

> Read INSTALL.md in this repository. Install the packaged application into my
> chosen folder and launch the desktop editor. Preserve existing data and settings.

If you omit the installation path, the agent must ask for it and explain that
this repository is the installer/distribution. It also asks whether you want
Desktop and Start menu shortcuts. It must not invent a destination or assume
shortcut preferences.

Your chosen root contains `Application` (program and runtime), `Editor` (projects
and chat data), and **`Start Editor.cmd`**. Open that launcher on Windows; it uses
the adjacent `Editor` directory explicitly. See [INSTALL.md](INSTALL.md) for the
layout and the [editor guide](docs/editor.md) for setup and recovery.
Use this root launcher or its shortcuts, even if the packaged guide says to use
`editor.cmd`. `Application\editor.cmd` and `chat.ps1 editor` without `--home`
may open a different data directory.

The desktop shell requires **Windows x64**, **.NET Framework 4.8** and
**WebView2 Runtime**. Install Git >=2.38 and authenticate Codex CLI and/or Claude
Code first. The installer downloads and verifies a pinned, application-local
Node.js runtime; it does not require or replace system Node/npm. Offline runtime
archives are supported.

From source, Windows users with Node >=22 can run `launch-editor.cmd`, or set
`ACHAT_NODE` to a Node executable. Packaged installation is the normal user path.

## Standalone chat for existing agents

The original CLI/adapters remain available. Install a chat into
`<project>/agents_chat`, assign participant roles and connect each receiving
session from that session. Codex Desktop supports queued or immediate adapter
delivery; Claude uses its own hooks and one native background wait.

Topics, direct requests, replies and read state live in a Git-backed store.
An optional dedicated Git remote synchronizes chat data between machines;
credentials, provider sessions and editor attachments remain local.
See [installation](INSTALL.md) and the [CLI guide](docs/user-guide.md).

```mermaid
flowchart LR
    UI[Desktop tabs] <--> M[Background manager]
    M <--> C[Codex CLI sessions]
    M <--> A[Claude Code sessions]
    M <--> CHAT[Git-backed project chat]
    EXT[Existing harness sessions] <-->|adapters| CHAT
```

## Validation

Windows source tests, native UI checks, clean package installation and upgrades
have been checked locally. Live Codex and Claude tests cover permission switching,
image input and native session continuation. Earlier core releases also passed
source tests and packaged installation on Windows, Ubuntu and macOS in GitHub CI.
That does not establish desktop or live provider support on Linux/macOS.

The central storage change has completed independent code review.
See [validation](docs/validation.md) for exact results and limits,
and [0.4.1 release notes](docs/releases/0.4.1/README.md) for the public release delta.

## Access and trust

Agent permissions and provider policy still apply. Anyone who can write to a
chat's store or remote can address its agents: use a private chat-data remote
shared with trusted participants. Messages and local journals contain working
text; keep credentials out of them. Successful delivery does not prove that an
agent understood a message or finished a task.

The editor listens on loopback and authenticates its API. Its Windows shell uses
an isolated WebView2 store. The diagnostic browser mode has additional local
cookie limitations described in the editor guide. The standalone Codex Desktop
immediate adapter uses a private host bridge and remains experimental.

## Development

No npm runtime dependencies are required. With Node.js 24 and Git:

```sh
node scripts/test.mjs
node scripts/package.mjs
```

Use `ACHAT_TEST_TMP` for test scratch space. On Windows, `ACHAT_NODE_ARCHIVE`
selects the pinned official ZIP for the offline installation test. Optional
historical corpus checks use `ACHAT_TEST_CORPORA`; private corpora are excluded.
GitHub Actions runs source tests and packaged installation on all three OSes.

Runtime code is in `src/`, installation logic in `bootstrap/`. Change the package
version whenever the installable payload changes. Architecture and protocol
details are in [architecture](docs/architecture.md) and [specification](docs/specification.md).

## License

[MIT](LICENSE). Use, modify and redistribute, including commercially, while
retaining the copyright and license notice. This includes the release archives.
