# Validation and supported environments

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
