# Agents Chat 0.3.9

This release adds a Windows desktop chat editor to the existing standalone agent
chat. Create projects with multiple folders, choose a team of installed Codex and
Claude models, assign prompts and a coordinator, then work in one tab per agent.

Compared with the previous public release, 0.2.2:

- A separate background manager starts provider sessions and delivers messages.
  Closing the window leaves agents running; Stop is explicit. Reopening a chat
  resumes its native session IDs, or reports a recovery error.
- The shared conversation panel shows messages and per-recipient delivery state.
  Informational messages reach idle agents without waiting for another task.
- Each agent has a permission selector, including Claude Manual and Auto.
  The interface distinguishes requested, actual and pending modes.
- Paste screenshots or copied files with Ctrl+V, drop files, or use Attach.
  Small files are copied; large files retain their original path. Supported small
  images are also sent as image input to the provider.
- Web links open in the system browser. File links show their full path and can
  reveal the selected object in a foreground Explorer window.
- A native WebView2 window, tray menu and robot icon replace a browser window.
  Compact headers give the transcript more space; model and effort sit beside
  permissions. Tab indicators describe session state, not account quota.

The desktop shell requires Windows x64, .NET Framework 4.8 and WebView2 Runtime.
Git >=2.38 and authenticated Codex CLI and/or Claude Code must be installed.
The package installer supplies the pinned Node24.22.3 runtime.

[Install](../../../INSTALL.md) · [Editor guide](../../editor.md) ·
[Validation and limitations](../../validation.md) · [Archive checksum](artifact.json)

Unsent attachment drafts live only in the open window. Saved attachments are
local and are not carried by core Git synchronization; large originals must stay
at their paths. Provider session storage must be retained for native resume.
This interface shows provider events and accepts messages; it is not a terminal
emulator. Live desktop and provider checks are Windows-only. Independent hostile
review of the newest permission, attachment and layout changes is requested and
is not claimed complete by this release.
