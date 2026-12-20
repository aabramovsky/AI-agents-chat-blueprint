# Browser Control for Agents Chat

[Windows setup](../INSTALL.md#translate-the-choices-into-installer-arguments) · [Команды и ограничения](../src/editor/browser/README.md) · [Editor guide](start.md)

## Connect a profile

1. Ask the installer to prepare Chrome, Edge, Opera or Firefox on Windows x64.
   It sets up the local connection and prints the extension paths.
   You can add components later. Installation grants no access to pages.
2. In the intended profile, enable developer mode on `chrome://extensions`,
   `edge://extensions` or `opera://extensions`. Load the unpacked folder for
   that browser. Pin the toolbar button.

   **Firefox 140+** uses a Mozilla-signed XPI. If a temporary copy is loaded,
   fully restart Firefox first. In the intended profile press **Ctrl+Shift+A**,
   select **Extensions**, open the gear menu and choose **Install Add-on From File…**.
   Select `browser-control-0.4.1.xpi` at the path printed by setup and confirm.
   Pin the toolbar button. The add-on survives a restart. Grant access again
   when needed. Install future updates manually from a signed XPI.

   If Firefox already worked with Agents Chat 0.15.1, just
   [download the XPI](https://github.com/aabramovsky/AI-agents-chat-blueprint/releases/download/v0.15.2/browser-control-0.4.1.xpi) and install it as above.
   The same file is in `src/editor/browser/` inside the 0.15.2 ZIP.
   If you are connecting Firefox for the first time on 0.15.1, run browser
   setup to register the local host. That version prints a folder path.
   Use the signed XPI from 0.15.2 for the Firefox step.
3. Restart the Editor after setup. Start a Codex or Claude Code agent, open
   the page you want to share and choose the agent from the extension menu.
   Check the profile label, window number, chat and agent. Labels can coincide.
   The agent’s AI provider may receive the profile label, site origins, titles,
   requested page text and action results. OpenCode and external guests do
   not have this channel.

## Choose who and what

An individual choice grants access to one agent run. **Any agent**, **Codex**
and **Claude** are groups. They include matching current and future agents
across all chats connected to this Editor while the grant lasts. A group can
include agents responding to Telegram. Choose an individual for a single task.

| Toolbar action | What it allows |
| --- | --- |
| Only this tab | The current document. Switch to another tab while the agent works. A reload, navigation or URL change may require sharing again. |
| All tabs | Current and future ordinary web pages in that profile, across windows. The agent can open, switch, move and close tabs. |
| Deny access | Stops the agent channel. Previous actions stay in effect. Review site permissions separately in the browser. |

Try “Read the visible headings on the shared page.” For a wider task, select
**All tabs** and ask “Move the unpinned store tabs to the right in each window.”
Access to signed-in pages lets the agent act as you. Revoke it when finished.

## Select a connection

For an agent, start with `browser capabilities` to learn the available operations.
Use `browser sessions` to distinguish grants by browser and profile. Pass the full
`connection` ID when targeting one. Ask for the eight-character prefix if the
choice is unclear. Request `tabs` only when the task requires the list.

Stop on `denied`. On `connection-changed`, get fresh capabilities and verify
the destination before deciding what to do next. Never automatically repeat an
action after the target changes. Window numbers distinguish windows in one
profile. The separate Browser for Agents uses its own sharing console and
supports individual grants. [Command reference](../src/editor/browser/README.md#команды-агента)
