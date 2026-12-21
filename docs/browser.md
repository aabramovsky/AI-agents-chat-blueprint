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
   Select `Application/Extensions/Firefox/browser-control-0.5.0.xpi` and confirm.
   Pin the toolbar button. Update the Editor before moving from 0.4.x to 0.5.0.
   Browser Control 0.5.0 requires Editor 0.15.3 or later. If Firefox updates
   the extension before the Editor, browser control stops working. Update and
   restart the Editor, then choose access once in the extension menu.
   Your chats and their history stay available during this mismatch.

   From 0.4.2 on, Firefox checks the [GitHub Pages feed](https://aabramovsky.github.io/AI-agents-chat-blueprint/firefox/updates.json)
   for signed updates. Leave automatic updates enabled in the add-on settings.
   To check now, open **Ctrl+Shift+A → ⚙ → Check for Updates**.
3. Restart the Editor after setup. Start a Codex or Claude Code agent, open
   the page you want to share and choose the agent from the extension menu.
   Check the profile label, window number, chat and agent. Labels can coincide.
   The agent’s AI provider may receive the profile label, site origins, titles,
   requested page text and action results. OpenCode and external guests do
   not have this channel.

## Update an existing extension

The Windows Editor installer checks previously prepared extensions even if
you omit `-Browsers`. The folders under `Application/Extensions` keep their
names across releases. The installer leaves browser profiles alone.

- **Chrome, Edge and Opera.** Load the folder named after your browser once.
  After an update, reload the extension and check the badge. During migration
  the installer links verified 0.4.0 and 0.4.1 folders to the new location.
- **Firefox.** The installer prepares a signed XPI for first use. Firefox
  handles subsequent updates for 0.4.2 and later. Keep a newer installed version.
- If the unpacked files have local edits or the new manifest changes access,
  setup stops for that browser. Check the reported path and preserve your edits.
  Restore the original files before retrying. After an interrupted replacement,
  rerun setup for that browser to recover the verified copy. If the new
  version is already in place, setup checks the remaining old files before
  removing them.
- If relay registration failed after the files changed, you can retry with
  a newer release. To restore a removed registration, explicitly include
  the browser in `-Browsers`.

## Choose who and what

An individual choice follows the same agent when restarted. Another agent
with the same name does not inherit it. **Any agent**, **Codex**
and **Claude** are groups. They include matching current and future agents
across all chats connected to this Editor while the grant lasts. A group can
include agents responding to Telegram. Choose an individual for a single task.

| Toolbar action | What it allows |
| --- | --- |
| Only this tab | The chosen tab, even in the background or after navigation to another site. Closing or replacing it ends access. A new tab never inherits it. |
| All tabs | Current and future ordinary web pages in that profile, across windows. The agent can open, switch, move and close tabs. |
| Deny access | Stops the agent channel. Previous actions stay in effect. Review site permissions separately in the browser. |

Both modes request site access so the agent can navigate across sites.
The profile saves your choice. All tabs persists across restarts. Only this
tab requires a valid browser session marker and tab ID. Select the tab again
if that marker is lost. The ! badge signals a pause or a problem. Check the
menu. If Deny access cannot be saved, retry or disable the add-on before
restarting. The × badge confirms that access is off. If site permissions
are withdrawn, choose a recipient and scope again to resume.

The extension retries a lost connection after about a minute. A command
timeout leaves access unchanged. The channel remains busy until the previous
operation completes or the connection closes. Check the outcome before
taking further action. Never automatically replay a command.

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
