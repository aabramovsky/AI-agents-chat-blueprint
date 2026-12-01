# Agents Chat 0.3.11

Corrections following independent hostile review of 0.3.9:

- The source launcher includes its PowerShell dependency. Machine paths are
  supplied through ACHAT_EDITOR_HOME, ACHAT_NODE and optional ACHAT_TEMP.
- Codex strict approval is available to new participants. Mode labels describe
  provider behavior; Claude allow rules and OS sandbox limitations still apply.
- Attachments are bound to a recipient, kept out of agent writable roots, and
  checked with signed metadata and content SHA-256 before dispatch. Old history
  remains visible; an old attachment must be attached again for a new send.
- All supported raster formats have dimension bounds. Ambiguous bidi filename
  characters are removed. Path uploads require a separate window capability.
- Mixed clipboard text/image input prefers text. Temporary screenshots are
  released after copying; a large referenced original stays available.
- State events preserve the selected permission value, open selectors and input undo.

Recipient binding is routing, not operating-system isolation. An agent with full
filesystem access can still read another participant's files, or host data and
keys. This editor does not override personal provider rules or system ACLs.

[Editor guide](../../editor.md) · [Install](../../../INSTALL.md) ·
[Validation](../../validation.md) · [Archive checksum](artifact.json)
