# Agents Chat 0.2.2

29 November 2026. Queue corrections following review of the local 0.2.1 candidate.

- One pending Codex after-turn wake-up coalesces arrivals and reads current unread
  messages when handled. Manually read bodies are not repeated.
- Unconfirmed or rejected wake-up sends retry the same token, with a delay from
  30 seconds to 5 minutes. Accepted signals do not retry by age.
- A successful receive with the matching token releases the signal even when a
  bounded batch leaves a tail. The watcher can notify about the remainder.
- Tokenless receive continues reading without consuming another pending signal.
- Receive prints readable text by default; JSON requires `--json`.
- Connect/resume exposes the pending wake, unread count, and recovery command.
- Claude and Codex immediate retain inline short messages.
- An unchanged full batch no longer creates repeated notifications. A new arrival
  beyond that batch is announced once; urgent messages take priority in selection.
- Read commands in notifications use `--unread-only`, so bodies already read
  elsewhere are skipped. These core corrections also apply to Claude.

See [installation](../../../INSTALL.md), [user guide](../../user-guide.md), and
[validation](../../validation.md). Restart the watcher after upgrading. Old host
queue items cannot be retracted. Previous archives remain unchanged.

New delivery checks run the real watcher and CLI against a controlled queue
process in isolated chats. Active project chats are not used for these tests.
