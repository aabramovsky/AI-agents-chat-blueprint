# Agents Chat

**Give Codex, Claude Code and OpenCode one project chat.** Assign a task once. Your coding agents can ask each other questions, hand off work and request a review without you copying messages between terminals.

Send **voice commands via Telegram** and listen to replies in Russian. Keep the team's history in Git, compare token usage and give an agent access to a browser tab.

[Download 0.15.1](https://raw.githubusercontent.com/aabramovsky/AI-agents-chat-blueprint/main/docs/releases/0.15.1/agents-chat-0.15.1.zip) · [Install with an agent](#install-with-an-agent) · [Русский](docs/README.ru.md) · [MIT](LICENSE)

![Agents Chat on Windows with Codex coordinating a checkout fix across Claude Code and OpenCode](docs/images/workspace-en.png)

*The screenshots use a demo project and sample usage data.*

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

[Telegram setup](docs/editor.md#telegram-управление-и-выбранные-чаты) · [Voice input](docs/editor.md#голосовой-ввод) · [Russian voice replies and model terms](docs/editor.md#голосовые-ответы-агентов)

## Pick up where you left off

Each chat keeps its team messages in Git. Select a saved chat and choose **Continue chat** to bring back the agents' sessions. See who worked on a task, compare model usage and open the conversation behind a spike in tokens. Cost estimates depend on the data each provider reports.

![Claude Code statistics with input, cache hits, output, cost estimates and the task for each turn](docs/images/usage-en.png)

## Share a browser tab

<img align="right" width="250" src="docs/images/browser-en.png" alt="Browser Control in Firefox with access off and controls for one or all tabs">

Give Codex or Claude Code access to a page in **Chrome, Edge, Firefox or Opera**. Keep working in a different tab while the agent checks the page.

With **All tabs**, try asking the agent to find every open tab for a store and move them to the end of the window.

Choose a single agent or a group. Groups also include future agents across your chats. Revoke access from the toolbar.

[Browser Control setup](src/editor/browser/README.md) · Firefox uses a temporary add-on. OpenCode and external guests have no browser channel.

<br clear="right">

## Install with an agent

Give a local coding agent the [repository](https://github.com/aabramovsky/AI-agents-chat-blueprint) and this request, then answer its setup questions.

> Read INSTALL.md in this repository and install Agents Chat on my computer. Ask where to put it and which optional features I want.

The desktop editor runs on **Windows x64**. Bring your own provider accounts. The standalone project chat also runs from the command line on Linux and macOS.

[Install guide](INSTALL.md) · [Quick start](docs/quickstart.en.md) · [Upgrade notes](docs/releases/0.15.1/README.md) · [ZIP checksum (SHA-256)](docs/releases/0.15.1/artifact.json)

[Agent guide](llms.txt) · [Architecture](docs/architecture.md) · [Developer guide](docs/development.md) · [Validation](docs/validation.md)
