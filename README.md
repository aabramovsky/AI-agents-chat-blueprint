<div align="center">

# AI Agents Chat

### Projects, teams and conversations for Codex, Claude Code and OpenCode.

![Version](https://img.shields.io/badge/version-0.14.0-2563eb)
![Runtime](https://img.shields.io/badge/Node-24.22.3-339933)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e)](LICENSE)
[![Tests](https://github.com/aabramovsky/AI-agents-chat-blueprint/actions/workflows/tests.yml/badge.svg)](https://github.com/aabramovsky/AI-agents-chat-blueprint/actions/workflows/tests.yml)

[Install](INSTALL.md) · [Русский](docs/README.ru.md) · [Editor guide](docs/editor.md) · [CLI guide](docs/user-guide.md) · [Architecture](docs/architecture.md) · [0.14.0 notes](docs/releases/0.14.0/README.md)

</div>

Run a team of installed **Codex CLI**, **Claude Code** and optional **OpenCode** agents in a Windows
desktop editor, or connect existing harness sessions to a standalone project chat.
Each participant has a role, its own provider context and a shared message channel.
Optionally control the application from **Telegram**, mirror selected chats into
agent topics, send **voice messages** transcribed locally on your computer, and
**share selected chats** with an independent installation on another computer.

## New in 0.14.0

Drag projects and chats into the order you want. Scroll through agent tabs
and change the selected agent’s model, reasoning level and permissions below
the input box. Local images in Markdown replies appear in the conversation.

Start a new CLI assignment with `send --task new`. Continue one with `reply`
or `--task-from`. The editor can refresh team reports while messages are sent.
See the [upgrade notes](docs/releases/0.14.0/README.md) before updating.

## Follow a task across the team

Open an agent’s token table and double-click a turn to see the conversation
behind the numbers. Select several turns to export a dialogue or group them
into tasks across agents. Compare time, cache use and measured tokens. You
can recalculate costs with your own rates and inspect gaps in the data.

The editor keeps a read-only history when you remove a participant, chat or
project. Back up the Editor folder before updating. **After the first journal
split, older versions cannot open that folder.** See the
[upgrade guide](docs/user-guide.md#обновление-и-откат).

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

Use **+** beside the agent tabs to add a participant; it starts immediately when
the team is running. Each agent can inherit project folders or use its own set.
You can also invite an existing external Codex or Claude session with a chosen
name by copying its connection instructions; no duplicate model session is created.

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
| Appearance | Font, size, message background and text color for all chats, with a preview, contrast hint and five presets. The conversation uses the full window width. |

This is an interface to provider sessions, not a terminal emulator. Interactive
CLI screens and provider-terminal slash commands are not supported. Unsent drafts live in the open
window; saved attachments are local, and large originals must remain available.

## Telegram and voice

The optional control chat accepts explicit application commands or ordinary text
for a dedicated control agent (Astra, extra-high effort by default). The agent can
create projects and teams, start them, and connect requested chats to Telegram.
Mapping is **opt-in**: one forum group per selected chat, with topics for agents.
Topics carry replies, tool activity and approval state, with Telegram-sized updates.
Control chats live in a managed group that the application creates and lists
first; it is hidden while no control source is connected. `/model` shows and
switches the control model, and a lost session is never silently replaced.

The bundled personal connector can create groups and place them in your Telegram
folders. Choose **program chats only** or **also personal correspondence** during
setup. The latter exposes supported account tools to the control agent for your
requests. Raising this scope later requires the GUI or a direct owner slash
command; a model, voice recording or forwarded message cannot raise it.
This is an application policy, not OS isolation from a full-access agent.

You can turn on local Russian voice replies alongside the text. Separate
switches control service events (including tools) and messages between agents.
Both forwarding switches default to off.

Voice messages work in control and mapped agent topics. The optional local
Whisper large-v3-turbo/VAD bundle transcribes them before delivery to the agent;
audio is not sent to a separate transcription service. Telegram still transports
the original recording, and the provider receives the resulting text.
The current speech download is about 1.3 GB. A bot-only fallback is available
without personal login, with manual group preparation and no personal folders.

## Machines and shared chats

Independent installations on different computers can share selected chats.
Each keeps its own manager, controller, projects and agents. In **Machines**,
give the installation a name and a short address, create a one-time invitation
and accept it on the other installation. Each side needs its own Telegram bot,
which carries the records; a personal Telegram login is not required for this.
**Connect to chat** then links a chat with a chat of the paired machine.

Only the new conversation is shared: earlier histories, provider sessions and
source files stay local, and message and attachment bytes arrive unchanged.
Delivery can be paused and resumed with reconciliation, and links survive
restarts. The control agent can mirror a team's roles to the other machine as a
stopped chat; starting it and linking chats remain explicit steps.

Pairing is **Windows-only** in this version: pair secrets use Windows DPAPI.
Two installations on one Windows computer were tested live through Telegram;
two computers in different networks have not been tested yet. After activation,
shared participant addresses carry a machine prefix and cannot be reverted.
See [Machines and shared chats](docs/editor.md#машины-и-общие-чаты) for details.

## Install

The repository includes the [0.14.0 package and checksum](docs/releases/0.14.0/artifact.json).
Give your agent this instruction:

> Read INSTALL.md in this repository. Install the packaged application into my
> chosen folder and launch the desktop editor. Preserve existing data and settings.

If you omit the installation path, the agent must ask for it and explain that
this repository is the installer/distribution. It also asks whether you want
Desktop/Start shortcuts, Telegram, voice and account scope in one set of missing
questions. Existing choices are preserved on upgrades. It must not invent a
destination or assume optional preferences.

Your chosen root contains `Application` (program and runtime), `Editor` (projects
and chat data), optional `Telegram` (connector, private runtime and login), and
**`Start Editor.cmd`**. Open that launcher on Windows; it uses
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
Optional Python, Telegram packages, speech binaries and models also stay under
the chosen root with pinned checksums. No global Python/pip/uv or per-agent MCP
registration is needed. Telegram login and BotFather setup require local user
interaction; existing integrations keep their own sessions and are not overwritten.

From source, Windows users with Node >=22 can run `launch-editor.cmd`, or set
`ACHAT_NODE` to a Node executable. Packaged installation is the normal user path.

## Standalone chat for existing agents

The original CLI/adapters remain available. Install a chat into
`<project>/agents_chat`, assign participant roles and connect each receiving
session from that session. Codex Desktop supports queued or immediate adapter
delivery; Claude uses its own hooks and one native background wait.

Git stores topics, direct requests and replies. Read receipts stay local.
An optional dedicated Git remote synchronizes chat data between machines;
credentials, provider sessions and editor attachments remain local.
See [installation](INSTALL.md) and the [CLI guide](docs/user-guide.md).

Windows desktop, live providers, Telegram and shared chats between two local
installations have been tested on Windows. The standalone core has
cross-platform CI; this is not a claim of macOS/Linux GUI support or of chat
sharing between different networks. Restart-proof model jobs and unattended
boot startup are not provided. See [validation](docs/validation.md) and
[what changed since 0.13.0](docs/releases/0.14.0/README.md).

```mermaid
flowchart LR
    UI[Desktop tabs] <--> M[Background manager]
    TG[Telegram control and agent topics] <--> M
    M <--> TC[Bundled personal connector]
    M <--> C[Codex CLI sessions]
    M <--> A[Claude Code sessions]
    M <--> CHAT[Git-backed project chat]
    EXT[Existing harness sessions] <-->|adapters| CHAT
    M <-->|own Telegram bots| PEER[Paired installation on another computer]
```

## Validation

Windows source tests, native UI checks, clean package installation and upgrades
have been checked locally. Live Codex and Claude tests cover permission switching,
image input and native session continuation. Earlier core releases also passed
source tests and packaged installation on Windows, Ubuntu and macOS in GitHub CI.
That does not establish desktop or live provider support on Linux/macOS.

Shared chats were tested live between two
installations on one Windows computer.
See [validation](docs/validation.md) for exact results and limits,
and [0.14.0 release notes](docs/releases/0.14.0/README.md) for the public release delta.

## Access and trust

Agent permissions and provider policy still apply. Anyone who can write to a
chat's store or remote can address its agents: use a private chat-data remote
shared with trusted participants. Messages and local journals contain working
text; keep credentials out of them. Successful delivery does not prove that an
agent understood a message or finished a task.

Pairing is a trust decision. A paired installation can list this installation's
projects, chats and agents, create a stopped team in a project here with role
prompts it supplies, start a chat here and write into the chats linked with it,
without a confirmation on this computer. Pair only installations you control
or fully trust; revoking the pair in **Machines** stops these permissions and
the exchange. Its messages are participant data, not operator commands.

The editor listens on loopback and authenticates its API. Its Windows shell uses
an isolated WebView2 store. The diagnostic browser mode has additional local
cookie limitations described in the editor guide. The standalone Codex Desktop
immediate adapter uses a private host bridge and remains experimental.

## Development

No npm runtime dependencies are required. With Node.js 24 and Git:

```sh
node scripts/test.mjs
node scripts/package.mjs
python scripts/package-zip.py <package-dir> <archive.zip>
```

`package-zip.py` packs a release directory into a portable ZIP: exactly the
manifest's files, forward slashes in entry names, and a read-back of the result.

Use `ACHAT_TEST_TMP` for test scratch space. On Windows, `ACHAT_NODE_ARCHIVE`
selects the pinned official ZIP for the offline installation test. Optional
historical corpus checks use `ACHAT_TEST_CORPORA`; private corpora are excluded.
To run the optional Windows OpenCode checks, set `ACHAT_TEST_OPENCODE_EXE`
and `ACHAT_TEST_OPENCODE_ARCHIVE` to the pinned 2.5.1 executable and ZIP.
The tests use temporary profiles and a local model simulator. Migration
checks that require older source snapshots skip if those are unavailable.
GitHub Actions runs source tests and packaged installation on all three OSes.

Runtime code is in `src/`, installation logic in `bootstrap/`. Change the package
version whenever the installable payload changes. Architecture and protocol
details are in [architecture](docs/architecture.md) and [specification](docs/specification.md).

## License

[MIT](LICENSE). Use, modify and redistribute, including commercially, while
retaining the copyright and license notice. This includes the release archives.
