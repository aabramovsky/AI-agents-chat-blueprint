# Validation and supported environments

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
