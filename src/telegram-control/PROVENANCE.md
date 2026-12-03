# Provenance

## Code reused from the Telegram Control connector

`app/` continues an earlier private connector by the author of this project, "Telegram Control".
Its owner allowed its reusable code to be included in the public Agents Chat distribution on
2026-12-03; settings, sessions, messages and secrets were never part of what was taken.

| Here | Came from | What changed |
|---|---|---|
| `app/core.py`, `app/tools.py` | `scripts/telegram_control.py` | No MCP server: the tools are plain functions behind the helper's JSON lines. One connection per account is shared by concurrent operations instead of being held for the length of each one. Failures carry a fixed code. Messages for people are in Russian. Results default to the component's own folder. |
| `app/vault.py` | `scripts/vault.py` | DPAPI is called through `ctypes`, without pywin32. The folder is always given explicitly; there is no per-user system default. |
| `app/connect.py` | `scripts/connect.py` | The QR code is drawn in the console instead of a Tk window. The window takes the component's lock and leaves a marker while it is open. A refused API pair is forgotten. |
| `app/program.py` (`provision`) | `src/editor/telegram/provision.py` of this project | The same search-by-marker and creation, called inside the long-lived helper instead of a process per call. |

New here: `app/helper.py`, `app/lock.py`, `app/qr.py`, the folder, deletion and `/start` operations
in `app/program.py`, the installer and the tests.

The whole component is under this project's licence (MIT, see `LICENSE` at the root).

## Pinned third-party software

Downloaded at installation from the addresses in `runtime-lock.json` and checked by SHA-256.
Nothing of it is stored in this repository.

| Software | Version | Licence | Source |
|---|---|---|---|
| Python (Windows embeddable package, x64) | 3.14.10 | PSF-2.0 | python.org |
| Telethon | 1.45.0 | MIT | PyPI |
| pyaes | 1.6.1 | MIT | PyPI (source archive; only the `pyaes` package is unpacked) |
| rsa | 4.9.1 | Apache-2.0 | PyPI |
| pyasn1 | 0.6.5 | BSD-2-Clause | PyPI |
| qrcode | 8.2 | BSD | PyPI |
| colorama | 0.4.6 | BSD-3-Clause | PyPI |

The licence names are those the packages declare on PyPI and python.org. The checksums in the
lock file were compared with the digests published there on 2026-12-03.
