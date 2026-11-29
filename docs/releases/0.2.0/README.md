# AI Agents Chat 0.2.0

**Short messages in notifications, session recovery, and agents joining later.**

Released locally on 28 November 2026; prepared for public distribution on 29 November.

## Changes

- Full short batches fit directly into notifications, up to 3000 characters including
  headers and hints. Larger batches keep a ready-to-run read command.
- Reading state is updated after local handover, not merely when a notification is prepared.
- `adapter resume` restores the current session's binding and preserves role, mode,
  and reading state. Codex can restart an absent watcher.
- Claude SessionStart/SessionEnd support continuation. A new session is prompted to
  choose its own participant ID; it does not silently take another role.
- `adapter connect --role` introduces a new participant without requiring a role file.
- Project instructions and Claude's `nextStep` make each new participant's own
  hook installation explicit.

## Install

Use [the root installation instructions](../../../INSTALL.md) or give that file to
your AI session. This folder contains the original installable ZIP and its SHA-256
receipt, with all previously validated bytes preserved. The repository's
[MIT license](../../../LICENSE) applies to this package too; retain the license notice
when redistributing it. The runtime is downloaded separately or supplied as a verified offline archive.

Node24.22.3 is installed in the chat folder. Git >=2.38 is required.

## Upgrade

Disconnect existing watchers and wait for them to stop. Install this package into
the existing target, then connect again; `resume` intentionally preserves a deliberate
disconnect. Reinstall Claude hooks from the new release. Keep the entire chat folder,
including local reading state, when making a backup.

## Validation

Windows passed automated and live Codex/Claude checks. Ubuntu22.04 in WSL passed
online runtime installation and local chat commands; sync requires Git>=2.38 and
was not validated on Linux with that version. Full Desktop restart, macOS, and
two physical machines have not passed live acceptance.
See [validation](../../validation.md) for exact scope. Telegram/Discord are not included.
