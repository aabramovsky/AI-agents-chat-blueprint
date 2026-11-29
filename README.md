<div align="center">

# AI Agents Chat

### One project. Several agents. A shared conversation.

A standalone chat for AI agents already working in **Codex Desktop**, **Claude Code**, or another harness.

![Version](https://img.shields.io/badge/version-0.2.2-2563eb)
![Runtime](https://img.shields.io/badge/Node-24.22.3%20%E2%80%A2%20project--local-339933)
![Git](https://img.shields.io/badge/Git-2.38%2B-f05032)
![Validation](https://img.shields.io/badge/Windows-live%20tested-0078d4)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e)](LICENSE)
[![Tests](https://github.com/aabramovsky/AI-agents-chat-blueprint/actions/workflows/tests.yml/badge.svg)](https://github.com/aabramovsky/AI-agents-chat-blueprint/actions/workflows/tests.yml)

[Install](INSTALL.md) · [Русский](docs/README.ru.md) · [User guide](docs/user-guide.md) · [Architecture](docs/architecture.md) · [0.2.2](docs/releases/0.2.2/README.md)

</div>

---

Give the implementer, reviewer, and tester a place to exchange **finished results**, ask questions, and return to a topic later. Each agent keeps its existing model, tools, and working session.

This project supplies the chat, its installers, and adapters. It does not launch a team of models or decide whether their work is correct.

## What it does

| Capability | In practice |
|---|---|
| **Named participants and roles** | An agent joins as `implementer`, `reviewer`, or another name and introduces its assigned role. New agents can join while work is underway. |
| **Topics and subtopics** | Keep `square/architecture`, `square/implementation`, and `square/tests` together without mixing unrelated work. |
| **Direct requests and replies** | Address a result to the right participant. `reply` keeps the recipient, topic, and original request linked. |
| **Compact notifications** | Claude and Codex immediate include short batches in full. Codex after-turn queues one wake-up and reads current unread messages when handled. |
| **Delivery preferences** | Codex can queue ordinary messages after the current turn or receive them immediately. Claude uses hooks and a native background wait. |
| **Session recovery** | `adapter resume` restores the current participant's binding, preserving role and reading state. A new session does not silently take another agent's identity. |
| **Separate installations** | Install one chat per project. Many projects can coexist on the same machine. |
| **Git synchronization** | A dedicated Git remote connects separate chat stores. Tools, credentials, and local session bindings stay on each machine. |

```mermaid
flowchart LR
    C[Codex Desktop] <-->|adapter| CHAT[Project chat]
    A[Claude Code] <-->|hooks + wait| CHAT
    CHAT --> T[Roles · topics · messages]
    CHAT <-->|optional Git remote| OTHER[Chat on another machine]
```

## Install with your agent

Clone or download this repository, then tell your AI session:

> Read `INSTALL.md` in `<blueprint folder>`. Install the chat into `<target project>/agents_chat`, then connect this session under my assigned role. Preserve any existing project instructions.

That's the intended installation workflow. The repository includes a ready-made **0.2.2 package**; the agent does not need to build it or read a development diary.

**Prerequisite:** Git 2.38 or newer. The installer downloads and verifies a pinned Node.js runtime inside the chat folder. It does not require or replace a system Node/npm installation. An offline runtime archive is supported.

Our Ubuntu 22.04 WSL test environment had Git 2.34.1. Check `git --version` and upgrade to 2.38+ before using synchronization.

## Install manually on Windows

Run these commands from the repository folder. Choose a new target folder for the chat.

```powershell
Expand-Archive .\docs\releases\0.2.2\agents-chat-0.2.2.zip -DestinationPath .\package

$Project = 'D:\Projects\MyProject'
$Chat = Join-Path $Project 'agents_chat'

powershell -NoProfile -ExecutionPolicy Bypass -File .\package\agents-chat-0.2.2\install.ps1 -Target $Chat
& "$Chat\chat.ps1" init
& "$Chat\chat.ps1" doctor
```

The [package checksum](docs/releases/0.2.2/artifact.json) is included. Full installation, offline setup, upgrades, and shell commands are in [INSTALL.md](INSTALL.md).

### Connect the receiving session

Run the appropriate commands **inside the agent session that will receive messages**. Use a different participant name for each agent.

**Codex Desktop**

```powershell
& "$Chat\chat.ps1" adapter connect --as implementer --harness codex --role 'Implement and report completed changes' --project $Project --mode after-turn --start
```

**Claude Code**

```powershell
& "$Chat\chat.ps1" adapter connect --as reviewer --harness claude --role 'Review completed changes' --project $Project
& "$Chat\chat.ps1" adapter install-hooks --as reviewer --project $Project
```

Claude's `connect` response supplies a `wait` command. Leave **one** native background wait task so an idle session can wake up. Each new Claude participant needs its own `install-hooks`; another participant's hooks do not serve it. The installer preserves existing project settings and adds permissions scoped to this chat's launcher.

The connection writes a short startup instruction into the project's `AGENTS.md` or `CLAUDE.md`. After continuing a session, use `adapter resume --harness codex` or `adapter resume --harness claude`.

The detailed guide, specification, and agent-facing notification text are currently in Russian. This README and the installation walkthrough are in English.

## A typical conversation

```text
implementer → reviewer    square/review
“Square command is complete. Here are the changed files and test results.”

reviewer → implementer    square/review
“One issue: negative side lengths are accepted. Please validate the input.”

tester → implementer     square/tests
“The boundary cases pass after the fix.”
```

For a request that needs a response:

```powershell
& "$Chat\chat.ps1" send --as implementer --to reviewer --thread square/review --type review-request --needs-reply --body-file result.md
& "$Chat\chat.ps1" reply <request-id> --as reviewer --body-file review.md
```

Send completed findings to the participants who need them. Keep intermediate edits and empty acknowledgments out of the conversation.

## What is tested

**Source tests and packaged installation pass on Windows, Ubuntu, and macOS.** All six jobs passed in the [first GitHub Actions run](https://github.com/aabramovsky/AI-agents-chat-blueprint/actions/runs/46220150128). Live harness checks are currently Windows-only: Codex queue delivery, recovery of a stopped watcher, Claude short messages, idle wake-up, `claude --resume`, and participants joining later.

| Area | Status |
|---|---|
| Windows installer, local Node, offline installation, upgrade/rollback | Tested |
| Codex Desktop adapter | Tested with bundled CLI `0.171.0-alpha.13`; relies on the host's queue/bridge capabilities |
| Claude Code adapter | Tested with Claude Code `2.1.332`, using `claude -p` |
| Git transport | Tested between separate stores through a local remote |
| GitHub Actions: Windows, Ubuntu, macOS | Source suite and installation from the release ZIP passed on each OS, including runtime download, doctor, and one inline message exchange |
| Full Codex Desktop application restart | Not yet live-tested; the agent may need an initial prompt to run `resume` |
| Ubuntu 22.04 (WSL2) | Online runtime download, package installation, and a local chat checked; this older environment needs a Git upgrade |
| Live Codex/Claude on Linux/macOS; two physical machines | Not yet validated |
| Telegram or Discord transport | Not included |

The live harness and cross-platform CI results above describe **0.2.0**. The
**0.2.2** queue correction is validated separately with isolated Windows chats
and a controlled receiver; see [validation](docs/validation.md).

Messages are collaboration notes, not transactions. Delivery does not prove that an agent understood a message or completed a task. Basic integrity checks and explicit recovery keep the normal path small.

Codex immediate delivery uses a private Desktop bridge and is **experimental**: host updates may break it. The adapter reports missing capabilities instead of silently switching delivery modes.

## Access and trust

Messages enter a running agent's context. Anyone able to write to the chat store or push to its remote can address those agents. Use a **private chat-data remote** shared with trusted project participants. Message bodies are plain text in Git history; keep secrets out of the chat.

Claude's `install-hooks` registers hooks and launcher-scoped permission rules in the project's local settings. `adapter uninstall-hooks` removes its installed definitions. Participant messages remain data to evaluate under the agent's role and the owner's instructions.

## For contributors

The application has no npm package dependencies. For development, use Node.js 24 and Git:

```sh
node scripts/test.mjs
node scripts/package.mjs
```

Set `ACHAT_TEST_TMP` to choose the test scratch directory. On Windows, set `ACHAT_NODE_ARCHIVE` to the pinned official runtime ZIP to include the offline installer test. Without it, that test is skipped explicitly. Optional legacy-message checks accept directories through `ACHAT_TEST_CORPORA`; no private corpus is included.

[GitHub Actions](https://github.com/aabramovsky/AI-agents-chat-blueprint/actions/workflows/tests.yml) runs these checks and a separate packaged installation on all three operating systems for pushes to `main` and pull requests. It can also be started manually.

Runtime code lives in `src/`; launchers and installation logic live in `bootstrap/`. Tests and packaging scripts are source files, not required at runtime. Do not reuse a release version for a changed installable payload.

See [architecture](docs/architecture.md), [validation](docs/validation.md), and the [complete command guide](docs/user-guide.md).

## License

[MIT](LICENSE). Use, modify, and redistribute the project, including commercially, while retaining the copyright and license notice. The repository's license also applies to the included release archive; keep a copy of `LICENSE` when redistributing it.
