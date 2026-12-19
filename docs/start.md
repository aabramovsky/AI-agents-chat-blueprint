# Agents Chat on Windows

[Quick start](quickstart.en.md) · [Install and verify](../INSTALL.md) · [Русское руководство](editor.md) · [CLI](cli.md) · [Browser Control](browser.md)

## Run a first project

You need Windows x64, Git 2.38 or later, WebView2 and .NET Framework 4.8.
Sign in to the providers you plan to use. Codex CLI and Claude Code have
their own installations. Ask separately for the [OpenCode component](../INSTALL.md#opencode).
You supply provider accounts and pay for any model usage.

1. Ask a local coding agent to follow [INSTALL.md](../INSTALL.md). Tell it where
   to install. You can try the editor before connecting Telegram or your browser.
   Open **Start Editor.cmd**.
2. Choose **Create project**, select your project folders and click **New chat**.
   Give each member a name, provider and model. Pick a coordinator. Review
   each member's folders and permissions before delegating changes.
3. Press **Start chat** beside the tabs or **Start agents** in the empty chat.
   Both start the team. In the coordinator's tab, press **Alt+N** to mark a new
   task, then send the request with **Ctrl+Enter**.

> Codex, ask Claude Code to fix the duplicate payment. Review the change independently.
> Test a retry after a lost response and report the result.

With three agents, name OpenCode as the reviewer. A member's tab addresses
that member. **Team messages** shows the handoff and delivery status. A receipt
means the input was received. Wait for the reviewer's findings before treating
the change as verified.

## Save and resume

**Stop** stops the team. Closing the window alone leaves the Manager running.
Open the same installation, select the saved chat and choose **Continue chat**.
Each chat has its own Git message history. The editor stores individual transcripts,
session bindings and settings separately. Resuming a provider session needs the
original provider profile and a session that still exists there.

Before an upgrade, finish active turns, pause guest listeners, shut down the
Manager and back up the whole Editor data folder. Keep the same installation
root. [Follow the update steps](../INSTALL.md#a-check-the-location-and-prerequisites).
If a process cannot be checked, confirm which installation is still running
and close it normally before retrying. If the provider session is missing,
verify the account and profile before starting a replacement.
Keep the existing data folder and logs for recovery.

## Control from Telegram

Create a dedicated bot with @BotFather. Enter its token in **Telegram** settings
on your computer, give the machine a name, enable Telegram and save.
Keep credentials out of prompts and screenshots.

- **Bot only.** Choose **Link Telegram without looking up the ID** and press
  **Start** in the private chat within ten minutes. Send `/status` for projects
  and chat IDs. Then ask “Which chats are running?” in ordinary text to check
  that the control agent can respond. Keep the computer and Manager running.
  If only the command works, check Codex sign-in and model availability.
- **Automatic groups and topics.** Add local sign-in to let the program create
  groups for selected chats. Use **Open the local Telegram sign-in** and
  **Connect after local sign-in**. Open the chosen chat and use
  **Telegram → Connect**. A topic addresses its agent. With only a bot,
  prepare and link an existing group manually.
- **Personal correspondence.** This is a separate permission. Program chats
  alone support control and automatic group setup. Grant broader access only
  when you want the agent to work with personal correspondence.

Telegram stores bot messages on its servers without end-to-end encryption.
[Setup choices and installer arguments](../INSTALL.md#translate-the-choices-into-installer-arguments)

## Dictate a task and hear the result

Ask for local recognition, Russian spoken replies or both during setup.
Enable **Recognize voice messages on this computer** and send a short Telegram
voice note to the bot or an agent topic. Try “Summarize the last review.”
Recognition uses local whisper.cpp, FFmpeg and downloaded models. The GPU
package is about 1.3 GB. Voice notes can be up to ten minutes. Telegram keeps
the recording. The transcript appears in the chat and goes to the model provider.

**Read agent replies aloud with Aidar** adds a Russian voice message after the
final text. The separate CPU download is about 340 MB. Ask the agent to answer
in Russian. Long replies or synthesis failures may leave just the text. Check
the [Silero model terms](https://github.com/snakers4/silero-models#licence)
before commercial use. [Install spoken replies](../INSTALL.md#spoken-replies)

## Compare tasks and token usage

Choose **Tokens** in an agent's tab. Hover over a column for its meaning.
Click a row to highlight it. Tick boxes to group turns with **Add to task**.
Double-click to open the main task, or the conversation for an unassigned turn.
**Open turn** leads to the available conversation even for an assigned turn.

Choose **Compare** in a project or chat, select chats and click **Prepare report**.
Compare similar tasks of similar difficulty. Filter by model, role or period.
Matching one turn can bring the whole task into the report. Reports use stored
measurements and assignments. Agents can stay stopped.

Missing data appears as a dash. Cache share refers to input tokens.
Estimates use Standard credits for Codex and USD for Claude Code and OpenCode.
They do not tell you how much of a subscription was spent.
[Detailed accounting](editor.md#расход-токенов)
