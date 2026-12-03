# 0.8.0 — Telegram, voice and installation in one folder

This release includes the changes since the previous public version, 0.4.1.

- Add agents from the tab bar, including while a team is running. Invite an
  existing Codex or Claude session with a readable alias. Give individual agents
  their own project folders when needed.
- Control the application through Telegram commands or a dedicated Astra
  extra-high-effort agent. Mirror only requested chats into forum groups with
  topics for individual agents.
- Send Telegram voice messages to control or an agent topic. Optional local
  Whisper large-v3-turbo/VAD produces text for the provider, without a separate
  cloud transcription service.
- Install the optional personal Telegram connector, its pinned Python/Telethon,
  and optional speech runtime/models under the selected application root.
  No system Python, pip, uv or per-agent MCP registration is required.
- Choose program chats only or also personal correspondence. Raising access
  later requires the GUI or a direct owner slash command. This is application
  policy, not OS isolation from full-access agents.
- The AI installer asks only missing path, shortcut, Telegram/voice and access
  choices. It verifies downloads, repairs its own incomplete runtimes and
  preserves existing settings, chat history and provider bindings on upgrades.

The package is immutable; its checksum is in [artifact.json](artifact.json).
Its embedded installation guide is in Russian; the repository's English
[INSTALL.md](../../../INSTALL.md) covers the same current workflow.

Existing external Telegram connectors retain their sessions. Moving to the
bundled connector requires one new local login; later upgrades preserve it.
Bot registration through BotFather remains a user step. A bot-only fallback
supports prepared groups without personal account login or folder management.

Windows installation, runtime repair, live Telegram operations, local speech,
and preservation of running teams' session bindings were verified. The code and
archive passed independent review. The public source tree passed 307 tests with one
optional skip; see [validation](../../validation.md) for scope and limitations.
Cross-platform core CI does not establish non-Windows GUI support. Multi-machine
GUI federation, unattended boot startup and durable model-job queues remain
future work. Existing 0.3.x editor data still requires a separate data directory.
