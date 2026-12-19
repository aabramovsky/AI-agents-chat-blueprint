# Agents Chat — quick start

[Русская версия](quickstart.ru.md)

Agents Chat is a window where you put together a team of Codex, Claude Code and OpenCode
agents and work with it. The agents talk to each other through a shared chat;
you see each of them in a tab and write to the coordinator or to any member.
The full [editor guide](editor.md) is in Russian for now.

## 1. What you need first

- Windows x64 with the WebView2 Runtime and .NET Framework 4.8 (usually present).
- Git 2.38 or newer.
- Your choice of a signed-in Codex CLI, Claude Code or the optional
  [OpenCode component](../INSTALL.md#opencode). You can mix providers.

## 2. How to ask for the installation

Open a session of an AI agent (Codex or Claude Code) and write, for example:

> Here is the blueprint folder `<path to the folder>`. Install the application from it into `D:\AgentsChat`.

The agent follows `INSTALL.md` in that folder. In one message it asks only
what you have not said yet:

- the installation folder: it never picks one by itself. The path of the `Editor`
  folder inside it must be at most 79 characters long;
- shortcuts on the desktop and in the Start menu;
- whether to use Telegram. A bot alone gives you a private control chat after
  pairing. Adding local sign-in automates group and folder creation. You can
  keep access limited to program chats and still use both features.
- whether to dictate commands or hear Russian replies in Telegram, or both.
- which [browser extensions](../src/editor/browser/README.md) to prepare for
  Codex and Claude Code. You grant access separately in each browser.

If you name no language, a new installation chooses Russian when the Windows
display language or regional format is Russian, and English otherwise.
You can say it right away: "the program language is English".

The installation folder gets `Application` (the program), `Editor` (your projects
and chats), `Telegram` if you asked for it, and the `Start Editor.cmd` launcher.

## 3. First start

Open the program with a shortcut or with `Start Editor.cmd`. You may close the
window: the agents keep working, and the next start connects to them again.

## 4. Project and team

1. **Create project**: a name and one or more existing folders.
   The first folder becomes the agents' working folder.
2. **New chat**: the team. For each member a name, provider, model, reasoning
   level and, if you like, a starting prompt. One member is the coordinator.
3. **Start chat**. Write in the coordinator's tab: the coordinator hands out tasks
   and collects the results. The field in another tab sends text only to that
   member. `Ctrl+Enter` sends a message.

**Stop** ends the team's work and keeps the context for later.
Each member's permission mode is changed in the bottom row of their tab.

## 5. Telegram (optional)

With Telegram you can give the program tasks and talk to the agents of chosen
chats from your phone.

1. Create a bot with @BotFather.
2. Click **Telegram** at the bottom of the sidebar, enter the bot token and a machine name,
   tick **Enable Telegram** and save.
3. For groups created automatically, click **Open the local Telegram sign-in** and
   sign in in the separate window with a QR code or your phone number. Enter the
   password, codes and API pair only in that window and never send them to an AI chat.
   Then click **Connect after local sign-in**.
4. To link a working chat with Telegram, open it and click
   **Telegram → Connect**. The chat gets a group, and each member a topic in it.

Telegram keeps these messages on its servers without end-to-end encryption.
Details and the option without a personal sign-in are in the Telegram section of the guide.

## 6. Program language

The **Русский / English** switch is at the bottom of the sidebar and applies to
the whole installation. It changes the window's labels and new program messages.
Your messages, the agents' answers, roles, names and paths are not translated;
you choose the language in which you talk to the agents. Switching does not stop
the agents or clear a draft. The choice is kept when the program is updated.
A new team form fills its default initial prompt in the selected language; you
can edit it before saving. Existing and copied teams keep their prompts, and
switching languages preserves the text of a form that is already open.
The Telegram sign-in window uses the same language. The service instructions
that the program itself gives the agents stay in Russian, so the agents may answer
in Russian; ask them to write in the language you need.
