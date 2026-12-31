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

## Copy or save one message

Use the icons beside the author to copy plain or formatted text or to save
a TXT or HTML file. Formatted copy includes a plain text fallback. The app
where you paste controls how tables and links appear. Attachments are listed
by name.

## Save and resume

**Stop** stops the team. Closing the window alone leaves the Manager running.
Open the same installation, select the saved chat and choose **Continue chat**.
Each chat has its own Git message history. The editor stores individual transcripts,
session bindings and settings separately. Resuming a provider session needs the
original provider profile and a session that still exists there.

If a session is missing, check your account and profile before starting a replacement.
To upgrade, follow the [shutdown and backup steps](../INSTALL.md#a-check-the-location-and-prerequisites)
and use the same installation folder.

## Control from Telegram

Create a dedicated bot with @BotFather. Enter its token in **Telegram** settings
on your computer, give the machine a name, enable Telegram and save.
Keep credentials out of prompts and screenshots.

**Start with the bot.** On first setup without an owner ID or a personal login,
saving opens a one-time link. Press **Start** in the private bot chat within
ten minutes. If you need a fresh link, choose **Link Telegram without looking
up the ID**. This replaces the previous link. Keep the computer and
Manager running. Only the paired owner can give commands. Use text or a Telegram
voice note, or send files to the bot or a participant topic. Each file can be
up to 20 MiB. The bot groups up to ten items from an album in one message.
Files stay in `Attachments/Telegram` beside `Editor` until you remove them.
Include that folder in backups.

1. Send `/status` for projects and chat IDs. The program answers this command
   and `/help` directly, even when a model is unavailable.
2. Ask “Which chats are running?” in the same private chat. Ordinary text goes
   to a separate control agent in **Telegram Control**. It uses Codex by default.
   If only the command works, check provider sign-in and send `/model` to see
   the available choices, including Claude Code. Switching providers starts
   a new context.

**Want a group with a topic per agent?** With just the bot, create a forum
group yourself, make the bot an administrator with permission to manage topics
and link the group by ID. To have the program create groups for you, install
the bundled Telegram component and sign in to your own Telegram account on this
computer. Choose **Open the local Telegram sign-in**, finish signing in, then
choose **Connect after local sign-in**. In the project chat use **Telegram → Connect**.

**Choose what the program may access.** Keep **Only the application's chats**
for automatic group setup. Choose **Personal conversations too** only if you want
the agent to work with your personal messages. Results may reach the model,
the log and the control chat. These settings govern the app's Telegram tools.
Agents with full computer access can still use other software on the computer.

Telegram stores bot messages on its servers without end-to-end encryption.
[Setup choices and installer arguments](../INSTALL.md#translate-the-choices-into-installer-arguments)

## Dictate a task and hear the result

Ask for local recognition, Russian spoken replies or both during setup.
In **Environment and models → Speech recognition**, choose English or automatic
detection. The default is Russian. For short messages, select a specific language.
These settings apply to both Editor dictation and Telegram voice messages.

In Windows Editor, click the microphone next to Send. You can send several drafts
in a row while the microphone stays on. Telegram is optional.

For voice notes, enable **Recognize voice messages on this computer** in Telegram settings.
Send “Summarize the last review” as a voice note to the bot or an agent topic.

Recognition uses local whisper.cpp, FFmpeg and downloaded models. It runs
on a CPU, though long recordings take more time. The GPU package is about
1.3 GB. Voice notes can be up to ten minutes. Telegram keeps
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
