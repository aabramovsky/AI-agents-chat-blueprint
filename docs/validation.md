# Validation and supported environments

## 0.18.0

[ZIP checksum](releases/0.18.0/artifact.json) · [Upgrade notes](releases/0.18.0/README.md)

An isolated Windows x64 installation upgraded from 0.17.1 to 0.18.0
with the same Editor data root ID. All 263 installed files matched the
manifest. The standalone CLI installed and initialized from both an
extracted ZIP and a repository layout using the verified offline runtime.

## 0.17.1

[ZIP checksum](releases/0.17.1/artifact.json) · [Upgrade notes](releases/0.17.1/README.md)

An isolated Windows x64 installation upgraded from 0.17.0 to 0.17.1 with
the same Editor data root ID. All 261 installed files matched the manifest.
Firefox preparation preserved the signed 0.5.0 add-on.

WebView2 tests used a simulated microphone to send two messages in a row,
discard a late recognition result and keep the draft after a failed send.
An interrupted state update left the draft and recording intact. Local tests
with synthetic audio covered CPU, GPU and automatic device selection.

## 0.17.0

[ZIP checksum](releases/0.17.0/artifact.json) · [Upgrade notes](releases/0.17.0/README.md)

An isolated Windows x64 installation upgraded from 0.16.0 to 0.17.0.
The Editor kept the data root ID. All 261 installed files matched the
manifest. Firefox preparation preserved the signed 0.5.0 add-on.

WebView2 tests with a simulated audio source covered manual edits, delayed
results, cancellation, stopping and the shared model timeout. A separate
end-to-end trial during development used a virtual microphone with synthetic
Russian speech and a local GPU. The CPU worker was also tested with synthetic
audio. These checks did not use a physical microphone.

## 0.16.0

[ZIP checksum](releases/0.16.0/artifact.json) · [Upgrade notes](releases/0.16.0/README.md)

An isolated Windows x64 installation upgraded from 0.15.3 to 0.16.0.
The Editor kept the same data root ID. All 257 installed files matched
the manifest. Firefox preparation preserved the signed 0.5.0 add-on.

In WebView2, the theme checks used sample chats to exercise the eight
palettes, keyboard selection, preview, cancellation and saving.
A two-client test verified that both windows receive the same settings
revision. A separate UI test simulated a change from a second window
while the settings dialog was open.

## 0.15.3

[ZIP checksum](releases/0.15.3/artifact.json) · [Upgrade notes](releases/0.15.3/README.md)

An isolated Windows x64 installation upgraded from 0.15.2 to 0.15.3.
The Editor kept the same data root ID and all 256 installed files matched
the new manifest. Firefox preparation produced the signed Browser Control
0.5.0 package with the expected extension ID, without changing the registry.

With synthetic projects, Codex CLI 0.177.1 displayed the assigned name in
its resume list. Claude Code 2.1.353 kept the name across a restart but
omitted the programmatic session from its picker. OpenCode 2.5.1 returned
the assigned title before and after resuming the same session.

## 0.15.2

[ZIP checksum](releases/0.15.2/artifact.json) · [Firefox setup](browser.md)

An isolated Windows x64 installation upgraded from the 0.15.1 ZIP to
0.15.2. The Editor data root ID stayed the same and all 246 installed
files matched the manifest. Firefox preparation produced the signed
XPI and the matching native host configuration. This check stopped
before writing to the Windows registry.

Firefox 162.0.1 accepted this XPI in a clean test profile with signature
checks enabled. Browser Control 0.4.1 stayed active after restart.
These checks used no personal browser data or live agent accounts.

## 0.15.1

[ZIP checksum](releases/0.15.1/artifact.json) · [Upgrade notes](releases/0.15.1/README.md)

An isolated Windows x64 installation upgraded from the 0.15.0 ZIP to
0.15.1 with a verified offline Node.js archive. All 245 installed files
matched the new manifest. Optional integrations and live accounts were
outside this check. Tests covered busy and stopped installations and
simulated process lists on Linux and macOS.

See [GitHub Actions](https://github.com/aabramovsky/AI-agents-chat-blueprint/actions/workflows/tests.yml)
for native results by commit. Check the three source jobs and the three
CLI installation jobs separately. The latter install the ZIP, check the
runtime and exchange a message. The desktop Editor targets Windows x64.

On a system without reliable process identification, including macOS, a lock
left by a crash may still require offline inspection. Preserve the data and
verify the owner has exited before any recovery. An ambiguous process check
can still stop an upgrade. The Linux fallback assumes the bundled commands
keep their normal process names.

## 0.15.0

[ZIP checksum](releases/0.15.0/artifact.json) · [Upgrade notes](releases/0.15.0/README.md)

An isolated Windows x64 installation upgraded from the published 0.14.0 ZIP
to 0.15.0. The editor kept its data root ID. All 245 installed files matched
the release manifest. This check used the offline Node.js archive and skipped
optional integrations and live provider accounts.

The screenshots show the editor and the extension menu with sample data.
Browser Control requires a separate grant in each browser profile. Firefox
used a temporary add-on in 0.15.0. See the [browser guide](../src/editor/browser/README.md)
for the supported agents and access modes.

## 0.14.0

[Package and SHA-256](releases/0.14.0/artifact.json) · [Upgrade notes](releases/0.14.0/README.md)

The Windows upgrade check used the published 0.13.0 package and the 0.14.0
archive in an isolated folder. One running chat resumed its previous session
with a Codex simulator, a stopped chat stayed stopped, and all four guest
listeners returned. Checks covered settings, Git history, journal prefixes,
session bindings and the data copy. This exercise used local processes
and simulated agent sessions. It did not test live providers or Telegram.

The standard package keeps the existing receipt format. Tests of the optional
SQLite migration used separate experimental packages.

## 0.13.0

[Package and SHA-256](releases/0.13.0/artifact.json) · [Upgrade notes](releases/0.13.0/README.md)

Focused checks covered journal rotation and recovery, turn correlation, task
assignment, usage and price calculations, retained history, attachments and
Telegram forwarding. The Windows OpenCode checks used a separate profile and
a local provider simulator. They do not establish availability or pricing
of any particular hosted model. Desktop support is scoped to Windows.
Historical source snapshots, local provider binaries and private message
corpora are optional test inputs and are excluded from the repository.

Automatic takeover after a crash requires proof that the previous writer
has exited in the same process domain. Windows and Linux can provide this
information. On macOS, or when identification is unavailable, a remaining
owner marker blocks restart pending offline inspection. Tests exercise
this refusal before setting aside only the marker of their own exited child
in a disposable fixture. They then verify the recovered data.

## 0.9.2 neutral texts

Historical package: [0.9.2 receipt and SHA-256](releases/0.9.2/artifact.json),
117 payload files, 686602 bytes. It is the 0.9.1 program with neutral examples
and input hints, a neutral name for a newly created control agent and the
pairing trust warning in the packaged editor guide. Compared with 0.9.1, the
payload changes guide text, two input hints, the initial name of a new control
agent, three source header comments, the version and the release notes. An
existing control chat keeps its participant name and session when it is
prepared again; a test covers both cases. All payload hashes matched the source
commit, the package manifest, the archive by its raw entry names, Windows
`Expand-Archive` and standard `unzip` under WSL.

The 0.9.2 public source tree passed **385 tests: 384 passed, 0 failed, 1 skipped**
on Windows x64 / Node 24.22.3; the skip is the optional legacy-chat corpus. The
run includes the Telegram component's Python suite and installer on their pinned
runtime and a clean installation that starts the Manager through its launcher.
The whole suite also ran under Ubuntu 22.04 WSL2 with portable Node 24.22.3 and
the system Git 2.34.1: 385 tests, 362 passed, 6 failed, 17 skipped. All six
failures are store merges through Git, which need `git merge-tree --write-tree`
from Git 2.38, the version the installer requires; the skips are Windows-only
checks and optional runtimes. This is a compatibility check, not Linux support.
The public archive installed through the CI steps on Windows and, extracted with
standard `unzip`, through `install.sh` under WSL; both delivered an inline
question, and `doctor` under WSL reported only the old Git. A clean desktop
installation from it started through Explorer in 1.4 s and stopped through its
API.

## 0.9.1 shared chats between installations

The 0.9.1 package, 117 payload files and 686669 bytes, was not published;
0.9.2 replaces it. All payload hashes matched the source, the package manifest,
the archive by its raw entry names, Windows `Expand-Archive`, standard `unzip`
under WSL, a fresh installation and the upgraded working installation. The code
and the archive passed independent review.

Focused checks on Windows x64 / Node 24.22.3, December 2026:

- From a clean source export, core, transport, adapters, membership, machines
  and Telegram: **186 passed, 0 failed, 1 skipped** (optional legacy corpus).
- The same export under Ubuntu 22.04 WSL2 with portable Node 24.22.3:
  machines and Telegram **99 passed, 0 failed, 2 skipped** (Windows DPAPI and
  WebView2). The end-to-end test of two Manager/worker pairs passed. WSL used a
  test secret store and Git 2.34.1, below the installer's Git >=2.38; this is a
  compatibility check, not Linux support.
- Records, recovery, ordering and the machine service with two Managers, fake
  Telegram and fake models: 13/13, including byte-identical records, separate
  old histories, one mirror per request, pause/backlog/resume and a lost first
  handshake reply. Registry and Telegram service: 23/23. A concurrent writer race
  at the store: 2/2. WebView2 checks of Machines, linking, cancellation and
  recovery: 44.

Live check: two separate processes on one Windows computer and network, each
with its own Manager, worker, store, DPAPI secrets and temporary Telegram bot;
fake models. All **11 steps passed** in 117 s. Accepting an invitation twice
gave one pair and activation one conversation. Text reached the other store in
about 2.4 s in both directions, also after restarts; a 64 KiB attachment in about
4.8 s, with identical message and attachment bytes. Nothing was delivered during
a 15 s pause; three records from both sides arrived about 10 s after resuming.
An ordinary restart and a crash with restart kept positions and history, and a
message sent to a stopped peer arrived after it started. All ten messages and
twenty copies matched byte for byte; each bot had at most one `getUpdates` in
flight and no 409 conflict occurred. The temporary bots and test data were
removed afterwards.

The 0.9.0 candidate was not released: its clean installation was refused at the
first start, because the installer and launcher wrote into `Editor` before the
program prepared it. The 0.8.0 installer writes in the same order, so a clean
0.8.0 installation meets the same refusal. In 0.9.1 the installer runs the
program's preparation first and the launcher writes nothing there. A test
installs the real package, starts the Manager through `Start Editor.cmd`, stops
it, and checks that foreign folders stay untouched, an unmodified earlier
launcher is replaced and a modified one is kept: 2/2. A clean installation
opened the native window when started through Explorer.

The archive stores forward slashes in its raw entry names, so standard `unzip`
extracts it; it is packed by `scripts/package-zip.py` (3/3 tests, including a
race with an archive created by another process).

Upgrading the working installation stopped and resumed three idle teams and
preserved eight native session bindings, the earlier journal records and the
appearance settings. Telegram came back online and the local speech self-test
passed on GPU. The Machines window opens; no links were created there because a
second machine was not yet available.

The 0.9.1 public source tree passed **385 tests: 384 passed, 0 failed, 1 skipped** on
Windows x64 / Node 24.22.3; the skip is the optional legacy-chat corpus. This run
includes the Telegram component's Python suite and installer on their pinned
runtime and a clean installation that starts the Manager through its launcher.
Under Ubuntu 22.04 WSL2 with Node 24.22.3, the
machine, Telegram, speech, packaging, appearance, control-group and manager tests
passed: 163 tests, 161 passed, 0 failed, 2 Windows-only skips. The 0.9.1 archive installed
through the CI steps on Windows and, extracted with standard `unzip`, through
`install.sh` under WSL; both delivered an inline question. A clean desktop
installation from it started through Explorer and stopped through its API.

Not established: two computers in different networks, pairing on Linux or macOS
(there is no key store for them yet), the 16 MiB transfer limit, long offline
periods, load, and the bridge with real models.

## Features included since 0.8.0

0.8.1 and 0.8.2 made the control project a managed group: listed first and
highlighted, hidden without a control source, refusing manual chats and
participants in the GUI, HTTP API and control CLI. Checked with focused tests
(66/66 after the last change), independent probes and 12 WebView2 scenarios;
quota exhaustion was simulated with a test provider. 0.8.3–0.8.5 added the
settings gear and shared appearance: focused suites 37/37 and 8/8, 66 WebView2
checks of settings and widths, automatic text color on 4096 backgrounds and all
five presets. Saving appearance after a downgrade to 0.8.4 drops the newer text
color field; chat data is unaffected. These intermediate packages were local and
are not published; 0.9.1 and 0.9.2 contain their changes.

## 0.8.0 bundled Telegram and portable installation

Package: [0.8.0 receipt and SHA-256](releases/0.8.0/artifact.json).
3 December 2026, Windows x64 / Node 24.22.3: **300 passed, 0 failed, 1 skipped**
with concurrency limited to four. The skip is the optional external legacy-chat
corpus. This run includes the component wrapper's 80 Python checks on its pinned
runtime. The final review corrections separately passed 65 focused checks.
The public export subsequently passed **307 tests, 0 failed, 1 skipped**, using
the same optional runtime inputs and bounded runner. Code and immutable archive
were independently reviewed; all 109 payload hashes
matched source, archive, fresh installation and the upgraded working installation.

A clean install into a Unicode path worked without system Node, Python, uv or an
external Telegram plugin. A later analysis found that the first start of a clean
0.8.0 installation is refused; see the 0.9.1 section above. Local runtime repair and synthetic speech warmup passed
on GPU. An earlier unbounded test run was stopped after two recovery timeouts;
those tests passed separately and in the bounded full run. The stopped run is
not counted as successful acceptance.

Live checks used a new local Telegram login: program scope rejected arbitrary
account tools; creating a forum, retrying without a duplicate, adding the bot,
creating a topic and modifying an existing folder passed. Personal mode passed
test-message send/read/edit/delete and concurrent upload/download/export jobs.
Downloaded bytes matched; test objects were removed and the entire pre-existing
folder configuration was preserved. The old external integration was untouched.
Creation of a new folder was blocked by the account's folder limit and is only
covered by mocked tests. The local login method was not recorded, so scanning
the console QR with a phone is not claimed as separately verified. An overlong
folder name currently returns a technical Telegram error.

Upgrading the working installation preserved eight native bindings and thirteen
journal/Git-history records, then resumed three teams. PCU/UIA verified personal
scope and the connected account in the GUI. A Telegram test reached the existing
control agent, refreshed its instructions, invoked the bundled `telegram.folders`
operation and returned a reply to Telegram in the same model session.

The optional personal connector, desktop shell and speech installation are
Windows-only verified. CI reports its own platform results and optional skips;
the Python/component installer checks need `ACHAT_TELEGRAM_RUNTIME` and
`ACHAT_TELEGRAM_DOWNLOADS` as documented in `test/telegram-control`.
GitHub CI is not a live Telegram or live model test.

## Features included since 0.4.1

0.5 added live team membership, named external peers and per-agent folders.
0.6 added opt-in Telegram control and topic mapping. 0.7 added local voice
transcription; real voice-to-agent replies and GPU transcription were checked
on Windows. These intermediate archives are not required to install 0.8.0.
No multi-machine GUI federation, durable model-job queue or unattended boot
startup is claimed. Existing local 0.4+ data is preserved; 0.3.x needs a separate
editor data directory. The text form of `who` still omits display names;
`who --json` includes them.

## 0.4.1 UTF-8 filename correction

The first 0.4.0 CI run exposed a Linux failure in the long attachment filename
test: a limit in characters exceeded the filesystem's UTF-8 byte limit. The
copy-name allocator now enforces both limits. All nine attachment checks pass
locally on Windows; the same regression is retained for Linux CI. The 0.4.0
archive remains unchanged. Core and storage tests on Ubuntu and macOS passed;
this does not establish support for native desktop GUI or live providers there.

## 0.4.0 central storage

1 December 2026, Windows x64 / Node 24.22.3: **193 passed, 0 failed, 1 skipped**
(optional external corpus), 194 tests. Coverage includes exclusive bootstrap,
lock takeover/release races, exact schemas, discovery of 200 chats without Git,
duplicate identities, malformed bindings, participant generations, missing or
replaced stores, isolated fault handling, paused input queues, interruption
failures, bounded output buffering, signed relative attachments, and Windows
path limits after both chat and project removal. Native shell, HTTP and actual
WebView2 composer checks are included. Independent code review is complete.

Real Codex CLI 0.171.0-alpha.13 and Claude Code 2.1.333 recalled a random nonce
after process closure and resume. Both rejected unknown IDs and IDs opened in
an empty provider profile. This was tested on one Windows machine.

A separate GUI with a test provider confirmed input/reply, history after closing
and reopening the window, blocked input during a descriptor fault, explicit retry,
stopping, editing the stopped team, and removal with the retained folder path.
A fresh install of the final ZIP passed all manifest hashes, init/doctor, chat
creation, input, attachment, manager reopen/resume and retained-folder removal.

No automatic migration of 0.3.x editor data is provided. Provider profiles remain
external. Multi-machine GUI federation and concurrent use of a shared network
data directory are not implemented. These checks do not establish desktop or
live provider support outside Windows.

## 0.3.14 project folder picker

Windows x64 / Node24.22.3: **17 focused checks passed** (native build, bridge,
HTTP and actual WebView2 composer). A separate desktop instance confirmed that
the picker was foreground, owned by the disabled editor window, and could select
a child directory containing Cyrillic, spaces, parentheses and an ampersand.
The selected path reached the form and persisted in the project catalog.
Reopening and Cancel preserved the path. The HTTP fallback also came to the
foreground and returned null on Cancel. A fresh candidate install, version check
and init/doctor passed. The full suite was not repeated locally for this UI change.
Independent review approved the change. Its invalid-initial-path finding was
fixed before packaging: real .NET reflection tests cover quoted paths, tabs,
newlines, invalid characters, relative paths and missing folders. All 17 checks
passed again. A live dialog with quoted input opened successfully, Cancel kept
the text, and pressing Space reopened it, confirming keyboard focus restoration.

## 0.3.13 Unicode topics

1 December 2026, Windows x64 / Node24.22.3: **141 passed, 0 failed, 1 skipped**
(optional external corpus), 142 tests. The focused run passed 16 checks with the
same optional skip. Coverage includes Cyrillic send/read/reply/owed, canonical
queries, segment boundaries, Unicode Git commit subjects and replies between two
local installations, invisible characters, punctuation and canonical length limits.

The actual 0.3.11 archive reader accepted a new Unicode topic; its writer rejected
a reply, confirming the documented requirement to update all participants.
The intermediate 0.3.12 ZIP passed manifest checks, a fresh offline Windows install, doctor,
an inline message and a Cyrillic topic query through the PowerShell launcher.
The public export has 129 files; file allowlist, documentation links and old archive
checksums passed. These local checks do not establish operation on the unavailable
machine that prompted the report. Cross-platform CI results are recorded by GitHub.
The final 0.3.13 delta also reads the CLI version from the package manifest; all
three CLI integration tests passed again. Its complete suite was not repeated locally.
The final archive also passed manifest, clean-install, doctor, actual `--version`
and Cyrillic launcher checks. The upgrade preserved three native sessions, message
blobs, journal prefixes and permission choices. Independent review approved the
Unicode implementation and final version-reading delta. Its additional numerical
character regression passed (eight format tests and one optional skip). An actual
0.3.11 writer could close a Unicode request using `send --reply-to` in an ASCII topic.

## 0.3.11 review corrections

1 December 2026, Windows x64, Node24.22.3: **137 passed, 0 failed, 1 skipped**
(optional external corpus), including offline installation. After a final native
cleanup-method refactor, the actual Windows shell test passed again; the added
assertion that attachments do not widen provider roots also passed.

Regression checks cover signed metadata substitution, same-size payload changes,
recipient mismatch, old-history preview versus new sends, raster dimension bounds,
path upload with a stolen cookie alone, source launcher dependencies, mixed
clipboard priority and deletion of only owned temporary screenshots.

An isolated browser UI with a fake provider and repeated state events preserved
an expanded permission selector and textarea undo; text and attachment-only sends
succeeded. These UI tests do not establish new live provider or OS sandbox guarantees.
The 0.3.11 delta passed eight focused tests, including a regression in the actual
WebView2 engine (when installed). The full suite was not repeated for this delta.
The 0.3.11 UI correction also retains the selected value when option nodes move
between selectors; repeated state refreshes are checked with the control unfocused.
A clean archive install, doctor and inline exchange passed; upgrading preserved
existing message blobs, journals and all three native provider session IDs.
Independent review confirmed the corrections and closed the final 0.3.11 review.
The reviewer ran the new WebView2 test three times and verified that reverting
four relevant fixes makes it fail. The tree fixture does not test renderChat's
choice of readOnly itself; a live UI send checked that integration. The window
keeps keyboard focus after a Ctrl+Enter send. Public-source launcher and WebView2
regression checks also passed directly from the exported tree (2/2).

## 0.3.9 desktop editor

The cleaned public 0.3.9 export was checked again on 1 December 2026:
**133 passed, 0 failed, 1 skipped**, including the offline Windows installer test.
The skipped check requires an optional external historical corpus. A fresh
installation from the included ZIP passed doctor and a two-participant inline
message exchange. All 70 payload checksums matched; internal documentation links
and the export's file list were checked. The two older public ZIPs are unchanged.

1 December 2026, Windows x64, Node24.22.3: the latest complete source run before
the layout-only changes was **133 passed, 0 failed, 1 skipped** (optional external
corpus), including offline installation. The latest layout changes passed syntax
checks, native UI inspection and isolated provider-state checks. Fresh 0.3.9 ZIP
installation and an upgrade preserved existing message blobs, journal prefixes
and all three native provider session IDs.

Live Codex and Claude checks covered permission changes, native resume with
unchanged IDs, and image input containing shapes and a control word, recognized
without tools and remembered after resume. The live image check used PNG; other
supported raster formats have not all been checked against live models.

Native Windows UI checks covered clipboard images, Explorer file lists, plain
text, PNG/large-file drag and drop, attachment removal and draft separation between
tabs, attachment-only send and reopening history. File reveal selected the target
and brought Explorer forward, including a previously minimized window.

The compact layout was checked with idle, busy, approval and failure states.
Independent hostile review of the newest permissions, attachments and layout
changes is requested; no completed review or unrun cross-platform editor tests
are claimed. The historical CI results below describe the indicated core releases.

## 0.2.2 correction

29 November 2026, Windows, Node24.22.3: **64 passed, 0 failed, 1 skipped**
(optional external corpus), independently confirmed on a clean copy. Tests run
the real watcher and CLI with a controlled host queue process, including failed
enqueue recovery, partial reads, readable output, and a fast receive between polls.
The continuous-watcher test was rerun successfully with a 20-second per-step budget.

All 32 payload checksums, a fresh installation and doctor, and an isolated upgrade
from 0.2.0 passed. Participant state was preserved byte for byte. The installed
PowerShell launcher printed only the new unread body and consumed the matching wake.
The standalone package includes the MIT license. Active project chats were not changed.

The local 0.2.1 candidate was withdrawn after review and is not part of the public
export. These results do not claim live Desktop or new Linux/macOS harness checks.

## Local 0.2.1 candidate — withdrawn, never published

29 November 2026, Windows, Node24.22.3: **58 passed, 0 failed, 1 skipped**
(optional external legacy corpus), including the offline bootstrap check.
The two core regressions failed before the fix; the focused suite passed 24/24
afterwards. New tests cover one pending after-turn wake, manual reads before
delivery, current unread output, bounded draining, stale tokens, successful-output
acknowledgement, urgent bypass, and immediate inline delivery.

The 0.2.1 ZIP passed all 31 payload checksums, a fresh Windows PowerShell5.1
installation and doctor. An isolated upgrade from 0.2.0 preserved participant
state byte for byte. The installed receive command printed only new unread text,
cleared the wake after stdout, and kept the previous application release.

The queue/bridge receivers in the new checks are controlled test doubles in
isolated chats. Active project installations and queues were not changed.
No new live Desktop run or cross-platform CI result is claimed for 0.2.1.

## Previous release

Version **0.2.0**, validated on Windows on 28 November 2026.

The cleaned public source was checked again on **29 November 2026**: **53 passed,
0 failed, 1 skipped**. The skipped test is the optional external legacy corpus;
the Windows offline installer test was included. Installation from the public
package into a fresh project folder also passed `doctor`.

On **29 November 2026**, all six jobs in the [first public GitHub Actions run](https://github.com/aabramovsky/AI-agents-chat-blueprint/actions/runs/46220150128)
passed against commit `5c6700fd644c1216a62f02e858d0ed3716e83786`:

| Runner | Source suite | Install the unchanged 0.2.0 ZIP |
|---|---|---|
| `windows-latest` | Passed | Passed using Windows PowerShell 5.1 |
| `ubuntu-latest` | Passed | Passed |
| `macos-latest` | Passed | Passed |

Each installation job verifies the archive checksum, downloads the pinned runtime,
installs into a path containing spaces, runs init and doctor, joins two participants,
and checks inline delivery of a message. Source tests include Git synchronization
through a local remote. No private corpus or offline runtime archive is supplied to
these jobs, so their optional tests are skipped. The Ubuntu source job reported
Node24.22.3 and Git2.56.1. After this first successful run, automatic checks were
enabled for pushes to `main` and pull requests; manual dispatch remains available.

These headless checks do not exercise live Codex Desktop or Claude sessions on
Linux/macOS, or communication between two physical machines.

| Check | Result and scope |
|---|---|
| Historical development suite before public cleanup | 56/56 passed on 28 November; included three local corpus cases. The public suite now has one optional environment-configured corpus test and contains no private corpus |
| Adapter tests | 13/13 passed: session scope, inline handover, recovery, explicit disconnect, and late participants |
| Packaged installation | Clean Windows PowerShell 5.1 installation with the pinned official offline Node archive; doctor passed |
| Upgrade | Installed 0.1 → 0.2 with participant state unchanged and the previous release retained |
| Bootstrap behavior | Paths with spaces/Unicode, polluted Node environment, upgrade/rollback, altered payload rejection |
| Git transport | Separate stores exchanged a request, attachment, and review through a local bare Git remote |
| Codex Desktop live delivery | Short notification and reply without `read`; stopped test watcher restarted through `resume`, followed by a second exchange |
| Claude Code live delivery | Short notification, idle wait, large-message fallback, real `claude --resume`, and a new participant |
| Late Claude participant after review fixes | Role supplied as text; its own five hooks installed; SessionEnd and resume/reply worked |
| Archive verification | Every payload file checked against its manifest; extracted archive installed again and passed doctor |
| Public Windows online installation | Runtime downloaded by the installer; init and doctor passed |
| Ubuntu 22.04.3 under WSL2 | Runtime download, shell installer, local init/join/send/inline notify/status passed. System Git2.34.1 failed the >=2.38 requirement and synchronization tests |

Environment: Node24.22.3, Git2.39.1.windows.1, Codex Desktop bundled CLI
0.171.0-alpha.13, Claude Code2.1.332. Claude live checks used `claude -p` with
Haiku5.5 and permissions scoped to the chat launcher.

## Reproduce the public checks

```sh
node scripts/test.mjs
```

The public source suite excludes private historical message corpora. Optional
legacy checks take message directories from `ACHAT_TEST_CORPORA` (separated by the
platform's path delimiter) and are skipped when it is unset. Set
`ACHAT_TEST_TMP` to choose where disposable test files are written. The Windows
offline installer check requires `ACHAT_NODE_ARCHIVE` pointing to the official
archive named in `runtime-lock.json`; otherwise it is explicitly skipped.

The public export is also checked for installation from its included ZIP, internal
documentation links, and absence of private history or local session state.

## Limits of these results

- Full Codex Desktop application restart was not live-tested. Recovery of its
  standalone watcher was tested. An initial prompt may be needed to run `resume`.
- Changes to stale CLI/bridge paths were covered with a controlled test environment;
  the live recovery experiment already had matching paths.
- Claude's interactive terminal was not tested; the live checks used `claude -p`.
- Live Codex/Claude sessions on Linux/macOS and communication between two physical machines have not passed acceptance. The cross-platform CI checks cover source behavior and packaged installation; the harness checks remain Windows-only.
- Queue acceptance or successful stdout output is not proof of task completion.
- No exactly-once delivery or external chat-service transport is claimed.
