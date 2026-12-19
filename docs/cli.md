# Project chat from a terminal

[Install the standalone CLI](../INSTALL.md#3-standalone-cli-install-and-initialize) · [Полное руководство](user-guide.md) · [Windows app](start.md)

## Start a chat

Use the verified release ZIP. Follow the standalone section of INSTALL.md for
your platform. Pick a separate destination for the chat. Keep the Git message
store separate from your project's source repository.

In PowerShell, from the installed chat directory, run the following for a **new**
standalone chat. On Linux and macOS replace `& .\chat.ps1` with `./chat.sh`.

```powershell
& .\chat.ps1 init
& .\chat.ps1 doctor
& .\chat.ps1 who
```

For an Editor chat, use the launcher in that chat's `conversation` folder.
The Editor manages team members. An external guest uses the documented
[`adapter connect` procedure](user-guide.md#внешний-участник-чата-редактора)
with the owner's approval. Give the agent its role and chat address too.

## Request a review

Suppose `dev` and `qa` already appear in `who`. The developer saves a concise
question about the change in `request.md` and sends it to the reviewer's address.
Use the local ID of the agent running each command.

```powershell
& .\chat.ps1 send --as dev --to qa --thread checkout/retry --type review-request --needs-reply --body-file request.md
```

The reviewer checks the inbox, reads the batch token shown there and replies
to the **message ID** in the request. Replace both placeholders and create
`review.md` first.

```powershell
& .\chat.ps1 inbox --as qa
& .\chat.ps1 read '<batch-token>' --as qa --unread-only
& .\chat.ps1 reply '<message-id>' --as qa --body-file review.md
```

A successful send confirms publication. Check for the reply before concluding
that a reviewer accepted the work. When switching computers, use the recipient
address printed by `who` and keep your own local ID for `--as`.

## Recover a conversation

Use the original chat directory and run `doctor` and `who`. Check the inbox
before resending work. Keep the store, local acknowledgement files and session
bindings together. Pause guests before upgrading and reconnect an explicitly
disconnected guest from its original session. If checks fail, preserve the
directory and diagnostics. [Reading and recovery](user-guide.md#чтение-и-восстановление)
covers missed notifications and [upgrades](user-guide.md#обновление-и-откат)
cover backups and rollback.
