# Choosing a workspace for coding agents

[Agents Chat](../README.md) · [First project](start.md) · [Browser access](browser.md)

Checked on 19 December 2026. Each heading links to the reviewed version of
the project's own documentation. “Unconfirmed” means the cited material did
not establish the feature. These are documentation findings, not benchmarks.

| Workflow | [Agents Chat 0.15.1](start.md) | [Repowire 244b4bc](https://github.com/prassanna-ravishankar/repowire/blob/244b4bc4d2a6b1285baa36314809811fb8310248/README.md) | [Codey 039182d](https://github.com/its-ahoh/codey/blob/039182d97c7f49fefad7ee1f8f7899f8a9a83b42/README.md) | [hcom 47e6d9f](https://github.com/aannoo/hcom/blob/47e6d9f94618e695f2e6125c2fe1553149dd62eb/README.md) |
| --- | --- | --- | --- | --- |
| Platform | Windows x64 editor, standalone CLI also on Linux and macOS | macOS and Linux | Native macOS app | macOS, Linux, Windows |
| Coding agents | Codex, Claude Code, optional OpenCode | Claude Code, Codex, OpenCode, Pi | Claude Code, Codex, OpenCode, pi and others | Claude Code, Codex, OpenCode and others |
| Coordination | Project teams, coordinator and threaded review requests | Addressed peer messaging across repositories and machines | Teams, routing and parallel runs | Terminal messaging, activity watches and spawning agents |
| History | Git team messages plus local turns and assignments | SQLite state, replay of linked conversations | Conversation history, summaries and team state | SQLite events and searchable transcripts |
| Phone | Telegram bot, private control, optional group topics | Telegram and Slack | Telegram, Discord and iMessage | Telegram through a Hermes gateway |
| Voice input / output | Telegram notes transcribed locally / optional Russian audio | Both unconfirmed | Mac dictation / spoken conversation mode | Both unconfirmed |
| Browser | [Share existing Chrome, Edge, Firefox or Opera tabs](browser.md) | Web dashboard, control of existing tabs unconfirmed | Built-in agent-controlled browser, sharing existing profiles unconfirmed | Existing tab access unconfirmed |
| Statistics | Per-turn tokens, cache share and task comparison | Equivalent report unconfirmed | Service metrics, equivalent report unconfirmed | Context and token usage visible, task comparison unconfirmed |
| Installation | [Verified ZIP](../INSTALL.md) with setup scripts | Homebrew and setup, tmux for some workflows | macOS release download | uv, Homebrew or install script |

For a Windows operator who wants private Telegram control and per-task reports,
start with [bot pairing](start.md#control-from-telegram). If you already have
terminal sessions across repositories, compare Repowire's peer model with
hcom's event subscriptions. For a Mac menu-bar workflow with dictation,
look at Codey's native interface.
