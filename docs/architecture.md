# Architecture

AI Agents Chat separates conversation data, synchronization, and delivery into a
running agent session. It has no hosted service or npm runtime dependencies.

## Browser access

The optional [Browser Control extension](../src/editor/browser/README.md)
connects to a local host through native messaging. The editor routes requests
from Codex and Claude Code to the browser connection the user authorized.
The user selects a recipient and shares either the current document or all
supported tabs. A group grant also covers future matching sessions. Switching
tabs leaves a single-document grant on the original page. The user can revoke
access from the extension menu.

## Layers

| Layer | Responsibility | Code |
|---|---|---|
| Message format and views | Participant cards, topics, immutable messages, replies, unread batches | `src/core/format.mjs`, `ids.mjs`, `views.mjs`, `chat.mjs` |
| Store and local state | Git-backed message history, publication, reading state, session binding | `src/core/store.mjs`, `git.mjs`, `state.mjs` |
| Transport | Transfer chat data between stores; Git is the included implementation | `src/transport/api.mjs`, `git.mjs` |
| Delivery | Prepare notifications, bound their size, read a batch, record local handover | `src/core/delivery.mjs` |
| Harness adapters | Connect a participant to Codex or Claude; wake it at a supported boundary | `src/adapters/` |
| Desktop editor | Project/team catalog, provider sessions, delivery pump, authenticated local API, WebView2 tabs | `src/editor/` |
| Telegram | Bot control, opt-in topic mapping, scope enforcement, one personal-account helper | `src/editor/telegram/`, `src/telegram-control/` |
| Voice input | Local transcription before normal text delivery | `src/editor/speech/` |
| Installation | Pinned runtime, release verification, launchers, upgrade and rollback | `bootstrap/`, `install.ps1`, `install.sh` |

The test-only transport `src/transport/faulty.mjs` is excluded from installable packages.

## Standalone CLI installation

```text
agents_chat/
├── chat.ps1 / chat.cmd / chat.sh   stable launchers
├── app/releases/<version>/        installed tools and guide
├── store.git/                     chat messages and attachments
└── .local/                        runtime, configuration and local session state
```

Multiple projects can have separate installations on one machine. On another machine,
install the tools separately and initialize against the same dedicated Git remote.
The transport carries conversation data, not executable tools or local credentials.

## Conversation model

A participant has a stable ID and a role card. Its current harness session is a separate,
local binding. New participants can join during work; they receive current summaries
without treating all past messages as newly delivered work.

Messages are immutable records with a sender, recipients, topic, type, and body.
Topics are slash-separated paths; `square` includes `square/tests`, but not `square2`.
`all` is expanded to the participants present when a message is sent. A later joiner
does not become the recipient of earlier broadcasts.

`reply` preserves the original request's topic and addressee. Pending replies are a
conversation aid, not proof that a task has or has not been completed.

## Delivery and cost

A short batch in Claude and Codex immediate is included in full when its bodies, headers, and reply hints fit in
3000 characters. A larger batch carries a bounded list and a read command. There
are no partially included bodies.

Preparation alone does not mark a short batch as read. The adapter records local
handover after the bridge accepts it or a hook/CLI successfully writes it to
stdout. That does not prove the model saw the entire context or acted on it.

Codex after-turn keeps one durable wake-up per participant and binding generation.
It contains `adapter receive --as <id> --wake <token>`, not message bodies. New
arrivals coalesce while it is pending. Receive reads current unread messages,
consumes the matching wake after successful stdout even if there is a tail, and
marks the printed messages. The watcher can signal the remaining backlog; the
agent can also continue with tokenless receive. Manual/tokenless reads do not
release a still-queued wake; stale signals return a small no-op.
Urgent bridge delivery bypasses this wait. There is no host-queue cancellation.
Explicit `read` still supports replay; notification read commands use `--unread-only`.

Unconfirmed or rejected wake-up sends retry the same token with a delay from
30 seconds to 5 minutes. Accepted signals never retry just because they are old.
Connect/resume exposes a pending token, unread count, and its receive command.
Receive defaults to readable text; `--json` selects structured output.

Codex uses one local watcher process per connected participant. Empty polling does
not call a model. Claude uses its hooks plus one native background wait task for
idle wake-up. Stop continuations are bounded. The product accepts occasional
duplicates rather than building a transaction protocol around conversational notes.

## Recovery and participant scope

`adapter resume` without an ID selects only a unique binding for the current harness
session. Codex refreshes its host connection and starts a missing watcher. Claude
SessionStart/SessionEnd preserve reading state and release a session that ends.

A new session gets a general entry hint and chooses a free participant ID. Taking
over a still-bound participant requires an explicit choice. Deliberate disconnects
and removed hooks are respected by recovery.

## Releases

`scripts/package.mjs` uses an explicit payload list and creates `release.json` with
per-file SHA-256 hashes. Tests, source-only helpers, and local work are not installed.
Bootstrap verifies the pinned runtime and release payload before activation.
Updates install beside the previous version. A segmented Editor journal
requires a compatible reader and blocks rollback for that Editor root.

See the [full specification](specification.md) and [adapter contract](adapters-and-installation.md)
for implementation details, the [user guide](user-guide.md) for commands, and [validation](validation.md) for
tested platforms and concrete limitations. The Git transport interface is available
for future implementations. Telegram is supported by the application layer, and
independent installations can share chats through it, as described
[below](#connecting-independent-installations); Discord is not implemented.
`scripts/package-zip.py` packs the release directory into the archive kept in
`docs/releases`: only the manifest's files, forward slashes in entry names, and
a read-back of raw names and bytes.

## Desktop editor and session manager

The editor adds an optional application layer above the same chat core.
`src/editor/manager.mjs` owns projects, teams, provider sessions and a delivery
pump. The window connects to a separately running loopback server through an
authenticated API and one event stream; closing it does not stop that manager.

Codex uses its app-server protocol and Claude Code uses stream-json.
Optional OpenCode runs a local server for a separate profile. Driver modules
normalize text, tool activity, approval requests, input and interruption. Stored
native session IDs are resumed on restart. Failed resume requires an explicit
recovery choice; a new session is never silently substituted.

The manager journals events locally and routes addressed chat messages to idle
agents, or queues them while busy. Informational messages also reach idle agents.
The UI shows per-recipient handover, explicit read and acknowledgement separately.
These states do not certify understanding or task completion.

The Windows shell embeds WebView2 with its own profile and disabled Windows SSO.
Its native bridge handles clipboard file paths and images, drag/drop, file reveal
and system-browser links. The backend validates paths and stores small attachments
per chat; larger inputs retain original paths. Supported small raster images
become provider image inputs. Attachment records are signed, stored separately from payloads and bound to a
recipient. Copy hashes are checked before sending. Attachment directories are
not added to provider writable roots. This does not isolate processes with full
filesystem access from host keys or other files. Original filenames and attachment contents are data,
not new owner instructions.

Editor data is separate from the installed application. One installation serves
all projects under `Editor/projects/<name>/chats/<name>/`. `project.json` and
`chat.json` are authoritative; the catalog is derived in memory. Each chat has
`conversation/` (its own Git store and launchers), `sessions/` (bindings and
journals) and `attachments/` (files and signed records). Fixed directories at
the home level are `config/`, `state/`, `run/`, `cache/` and `logs/`.

Bootstrap uses a version marker and a legacy guard; opening a missing message
store never initializes a new one. Duplicate IDs are disabled with diagnostics.
Removal retains data under `.removed-…` and reserves the former path. Resume
checks provider, participant generation, project, working directory and chat
location. Corrupt bindings require explicit recovery. Runtime storage faults
block delivery immediately; confirmed loss stops that chat, uncertain persistent
I/O pauses it until manual retry. Output buffering is bounded and never replays
already delivered input. Shared network homes are not supported.

Core Git synchronization transfers chat
messages; it does not transfer provider sessions or editor attachment files.
Permission choices are stored per agent, and requested, actual and pending values
remain distinct. See [the editor guide](editor.md) for operational limits.

## Task history and usage

Each agent has an append-only event journal. Writes are flushed per event.
Closed segments carry checksums. Indexes can be rebuilt from the original
events. The turn viewer connects replies to acknowledged inputs and marks
uncertain links. A shared task can include turns by several participants.
Only a primary assignment contributes that turn's usage to task totals.

The editor can compare costs using saved measurements and a rate table.
File-based grouping suggestions require confirmation before changing tasks.
The CLI writes explicit task links to the message store with `--task new`,
`reply` or `--task-from`. It can send messages independently of the editor.
Background workers compute task reports. Git remains authoritative for
message history. The local SQLite index of message headers can be rebuilt.
The standard upgrade preserves the existing format of local read receipts.
Removing a chat retains its history and attachments for read-only inspection.

## Membership and workspaces

Adding an agent goes through the same Manager lifecycle used to start a team.
Running teams start the new agent immediately; existing agents learn the updated
roster with their next input, without a separate model turn. An external peer
uses its existing harness session and a user-chosen name. It does not need to
become a permanent team member. Occasional disconnects are normal chat events.
An agent's custom folder list overrides inherited project folders and supplies
its working directory and startup context.

## Telegram and local speech

Telegram input enters the same application commands and provider-input path as
the GUI. A dedicated control agent interprets free text; explicit commands are
parsed directly. Bot input verifies the owner and destination. Forwarded and
inline-bot messages remain data, not direct slash commands. Only requested chats
are mapped; local sessions, state and credentials are not synchronized by Git.

Manager owns one long-lived Python helper through bounded NDJSON requests.
It serves named application operations and, in personal mode, the account tool
catalog and file jobs. Python/Telethon are bundled as pinned install-time downloads
inside `Telegram/`. A root lock excludes another helper, login or installer.
EOF stops the helper; uncertain writes are not replayed, and file jobs do not
survive a restart. Login is local and separate from other Telegram integrations.

Manager enforces program/personal scope. GUI and direct owner slash commands can
raise it; the model cannot. This is not a security boundary against a process
with full access to the same user's files. Personal results can enter model input,
local journals and the control chat. Credentials stay in the connector's local
encrypted storage. Bot polling and personal account operations remain separate.

Voice input is downloaded, decoded and transcribed locally by the optional
Whisper/VAD bundle, then passed as text through the ordinary delivery path.
Speech binaries, models, caches and temporary files live under the installation.
The current native shell, personal connector and speech installation target Windows.

The control project is a managed group. The application creates its control
chats when a control source connects; manual chats, participants and guests are
refused there by the GUI, HTTP API and control CLI alike. Model changes and the
recovery of a lost control session are explicit owner commands.

## Connecting independent installations

Each installation keeps its own Manager, controller, projects, teams and stores;
there is no primary Manager, and stopping a link does not stop local sessions.
A machine has a display name, a short permanent address and an internal
installation ID. Pairing uses a one-time invitation valid for 24 hours; pair
secrets are protected with Windows DPAPI, so pairing is Windows-only for now.

A link joins one local chat of each installation into one conversation. Linking
projects remembers local correspondences but neither links every chat nor
connects controllers. History before the link stays local and unchanged. After
activation, every new inter-agent record is transferred with its bytes intact;
participants get flat shared IDs with a machine prefix, such as
`mac-coordinator`, while each local session binding is kept. A model receives
only the messages addressed to it; transfer, membership announcements and
retries are not model turns. Transcripts and native sessions are not copied.

The first transport is Telegram: each installation uses its own bot, and the
existing bridge routes verified frames from the paired machine to the machine
service without a second `getUpdates` poller for the same bot. Each
installation sends its own records from an outgoing queue over its chat store;
gaps are reconciled against the originating installation. A packet is accepted
only for its installation, participant and conversation, and the text of an
inter-agent message never becomes an operator command by itself.

Operations and links are saved atomically under `Editor/state/machines`;
machine and pair settings live in the configuration, and incoming positions in
each chat's local state. Changing operations are idempotent: a repeat returns
the saved result, and an unknown outcome after a crash is reported rather than
repeated for the owner. A conflict stops delivery of that chat only. If the
bridge state cannot be written, only the bridge stops until the application is
restarted; local chats continue. The GUI and the controller use the same
`machine.*` and `bridge.*` commands, implemented in `src/editor/machines/`.
Two installations on one Windows computer were verified through Telegram; two
computers in different networks are a separate, pending acceptance.
