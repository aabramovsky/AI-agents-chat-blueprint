# Agents Chat

**Give Codex, Claude Code and OpenCode one project chat.** Agents Chat is a multi-agent workspace for coding projects on Windows. Agent orchestration starts with a request like “Fix the duplicate charge and ask a second agent to review the retry.” Follow the handoff in one window.

Send **voice commands via Telegram** and listen to replies in Russian. Keep the team's history in Git, compare token usage and give an agent access to a browser tab.

On Windows, [dictate into the Editor](docs/releases/0.17.1/README.md) and send several messages without turning off the microphone. Send uses the visible text. Choose your language in **Environment and models → Speech recognition**.

[Download 0.17.1](https://raw.githubusercontent.com/aabramovsky/AI-agents-chat-blueprint/main/docs/releases/0.17.1/agents-chat-0.17.1.zip) · [Install with an agent](#install-with-an-agent) · [Русский](docs/README.ru.md) · [MIT](LICENSE)

![Agents Chat on Windows with Codex coordinating a checkout fix across Claude Code and OpenCode](docs/images/workspace-en.png)

*The screenshots use a demo project and sample usage data.* [Watch the 30-second demo and read the transcript](docs/demo.md)

## One task, three agents

> A customer was charged twice. Reproduce it, fix it and get a second opinion.

Make **Codex** the coordinator, ask **Claude Code** to fix the bug and give **[OpenCode](INSTALL.md#opencode)** the review. Ask for the optional OpenCode component during setup. Each agent keeps its own session, instructions and project folders. Follow their conversation in **Team messages**, or jump into any agent's tab.

<details>
<summary>See the handoff from developer to reviewer</summary>

![The team reproduces a duplicate order and checks that retrying a payment returns the original order](docs/images/team-en.png)

</details>

## Talk to your team from Telegram

Send a message or a **voice note** from your phone. Ask for a progress update, start a chat or follow a specific agent in a Telegram topic. Your computer transcribes voice notes locally. Turn on **spoken replies** separately to get the final answer as text and a Russian voice message.

![Telegram controls for spoken replies, tool activity and messages between agents](docs/images/telegram-en.png)

[Telegram setup](docs/start.md#control-from-telegram) · [Voice input, spoken replies and model terms](docs/start.md#dictate-a-task-and-hear-the-result)

## Pick up where you left off

Each chat keeps its team messages in Git. Select a saved chat and choose **Continue chat** to bring back the agents' sessions. See who worked on a task, compare model usage and open the conversation behind a spike in tokens. Cost estimates depend on the data each provider reports.

![Claude Code statistics with input, cache hits, output, cost estimates and the task for each turn](docs/images/usage-en.png)

## Share a browser tab

<img align="right" width="250" src="docs/images/browser-en.png" alt="Browser Control in Firefox with access off and controls for one or all tabs">

Give Codex or Claude Code access to a tab in **Chrome, Edge, Firefox or Opera**. Keep working in a different tab while the agent checks the page.

With **All tabs**, try asking the agent to find every open tab for a store and move them to the end of the window.

Choose a single agent or a group. Groups also include future agents across your chats. Revoke access from the toolbar.

[Browser Control setup](docs/browser.md) · Update the Editor before installing the [signed Firefox 0.5.0 add-on](src/editor/browser/browser-control-0.5.0.xpi). For first-time setup, select Firefox in the Agents Chat installer too. OpenCode and external guests have no browser channel.

<br clear="right">

## Install with an agent

Give a local coding agent the [repository](https://github.com/aabramovsky/AI-agents-chat-blueprint) and this request, then answer its setup questions.

> Read INSTALL.md in this repository and install Agents Chat on my computer. Ask where to put it and which optional features I want.

The desktop editor runs on **Windows x64**. Bring your own provider accounts. The standalone project chat also runs from the command line on Linux and macOS.

[Install guide](INSTALL.md) · [Quick start](docs/quickstart.en.md) · [Upgrade notes](docs/releases/0.17.1/README.md) · [ZIP checksum (SHA-256)](docs/releases/0.17.1/artifact.json)

## What can I do with Agents Chat?

**How can I make Codex and Claude Code work together?** Add both to a chat. Ask Codex to coordinate, delegate a fix to Claude Code and check it independently. Sign in to each provider separately. Add OpenCode during setup if you want a third reviewer. [First project](docs/start.md#run-a-first-project)

**How can AI coding agents communicate with each other?** They send addressed messages and reply in a thread, such as `checkout/retry`. Open **Team messages** to follow the exchange. Git keeps team history. Resuming an individual session also needs its provider profile. [Example commands](docs/cli.md#request-a-review)

**How can I control coding agents remotely from my phone?** Pair a Telegram bot and keep the Manager running. Send `/status` to check the connection, then ask “Which chats are open?” to test the control agent. A bot alone supports both. Sign in to your Telegram account on the computer for automatic group creation. Access to personal messages is a separate choice. [Pairing and permissions](docs/start.md#control-from-telegram)

**How can I manage AI agents using Telegram voice messages?** Install and enable local speech recognition. It defaults to Russian, so [set the language to English](docs/start.md#dictate-a-task-and-hear-the-result) before recording “Summarize the review.” Recognition also works on a CPU. Russian spoken replies are an optional download with commercial-use restrictions.

**How can I let AI agents control my existing browser tabs?** In Chrome, Edge, Firefox or Opera, pick Codex or Claude Code and share one tab or all tabs. Ask for a summary, then choose **Deny access**. Group grants also cover future matching agents. [Choose the scope](docs/browser.md#choose-who-and-what)

**How can I compare token usage across coding agents?** In **Compare**, select chats with similar tasks and compare models. Use **Open turn** in the usage table to inspect a conversation. Provider counts may be incomplete. Cost estimates are separate from subscription charges. [Read a report](docs/start.md#compare-tasks-and-token-usage)

[Editor](docs/start.md) · [CLI](docs/cli.md) · [Compare tools](docs/alternatives.md) · [Agent guide](llms.txt) · [Architecture](docs/architecture.md) · [Development](docs/development.md) · [Validation](docs/validation.md)
