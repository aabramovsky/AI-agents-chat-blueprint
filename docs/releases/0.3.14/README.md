# Agents Chat 0.3.14

The project form's Choose button now opens the Windows folder dialog above the
desktop editor. Previously a background helper could leave it behind the window.

- The native dialog uses the editor as its owner and starts at the existing input folder.
- A selection updates the path; Cancel preserves it. Repeated opening works.
- The button shows a pending state, and errors appear inside the project form.
- The browser fallback shows and activates its helper owner before opening the dialog.

Chats, session IDs, history and permission choices are unchanged. Restart the
editor to apply the update; save unfinished forms and messages before closing it.

[Editor guide](../../editor.md) · [Install](../../../INSTALL.md) ·
[Validation](../../validation.md) · [Archive checksum](artifact.json)
