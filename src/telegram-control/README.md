# Personal Telegram component

The part of Agents Chat that works as the owner's own Telegram account: it makes the forum group
of a chat, keeps groups in a dialog folder, and — when the owner chose that — reads, searches and
sends in any chat of the account. It is optional and Windows-only. Everything it needs lives in
one folder, `<InstallRoot>/Telegram`; nothing is installed system-wide and no MCP server is
registered anywhere.

```text
<InstallRoot>/Telegram/
  app/            this code and component.json (written last; its presence means "installed")
  runtime/        pinned Python 3.14 (embeddable) and the pinned packages
  data/           the saved login (DPAPI), the lock, results of exports and downloads
  cache/          downloaded archives and temporary files
  logs/
  Connect.cmd     the local login window
```

## Install

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -Root <InstallRoot>\Telegram [-CacheDirectory <dir>]
```

`runtime-lock.json` pins every download by SHA-256. A repeat keeps what is intact and rebuilds
what is missing or changed; `data/` is never touched. The installer refuses to run while the
helper or a login window holds the account. Without a network it works when the cache folder
already holds the files named in the lock.

## One process, one connection

The Manager starts `python -u app/helper.py --root <Root>` (paths come from `app/component.json`)
and talks to it in JSON lines over standard input and output. That process is the only one that
opens the account. `app/helper.py` documents the protocol: `health`, `tools`, `call` for the
general tools, and `program.provision / folders / folder / delete / start` for the ready-made
operations on the program's own chats. `helper.py --root <Root> --status` reports the lock and
the accounts without connecting.

The helper does not decide what the controlling agent may do. The choice between "chats of the
program only" and "also personal chats" is enforced by the Manager, which simply does not pass
general calls in the narrower mode.

## Login

`Connect.cmd` is run by the owner on this computer (start it through Explorer, so that nothing
typed there reaches another program's output). It asks for the API pair of the owner's Telegram
application once, shows a QR code in the console (or takes a phone number and a code), asks for the
two-step password when Telegram wants one, and stores the session encrypted for the current
Windows user. `Connect.cmd --logout` revokes that session in Telegram and forgets it; deleting the
folder alone does not revoke anything. In the account's device list the session is named
"Agents Chat · <computer name>".

## What the protection is and is not

DPAPI keeps the saved login away from other Windows users and other computers. It does not keep
it away from programs running as the same user, and a Telegram session is never limited to some
chats. An agent with full access to this computer can therefore reach the account whatever mode
was chosen. Who needs a real barrier should not log a personal account in on this machine.

## Tests

`test/telegram-control` holds the component's tests. They run with the component's own Python
against an in-memory fake of Telegram: no network and no account. See the head of
`telegram-control.test.mjs` for the two environment variables that enable them.

Never verified by these tests, only by a real login: the QR code as a phone sees it, the answers
of Telegram's servers, limits and waiting times.

Origin of the reused code and the licences of the pinned packages: `PROVENANCE.md`.
