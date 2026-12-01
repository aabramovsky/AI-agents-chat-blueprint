# Agents Chat 0.4.0 — central project and chat storage

One editor installation serves multiple projects. Human-readable directories
under `projects/<project>/chats/<chat>/` separate descriptors, each chat's Git
conversation, native session bindings, journals and attachments. Configuration,
window profiles, temporary state, compiled shell and logs have their own folders.

Resume validates project, working directory, chat location, participant generation
and provider. Missing or incompatible context requires explicit recovery. A lost
or replaced store stops only the affected chat; persistent uncertain I/O pauses
delivery and preserves queued input until an explicit retry. Buffered output is
bounded and gaps are reported.

Copied attachments use signed relative paths. Removing a project or chat from the
list retains its files in a `.removed-…` directory and reserves its former name.

**Editor data from 0.3.x is not migrated.** Use a new `ACHAT_EDITOR_HOME` or
`editor --home` directory. Existing data is neither overwritten nor deleted.
Standalone CLI chat data is unchanged. Provider profiles and credentials remain
external; copying editor data alone does not transfer native model context.

Desktop GUI: Windows x64 with WebView2. A shared network home for concurrent
managers and multi-machine GUI federation are not supported.

See the [editor guide](../../editor.md) and [validation](../../validation.md).
