"""The one long-lived process that holds the personal Telegram account for the Manager.

Started as `python -u helper.py --root <InstallRoot>/Telegram`. It speaks UTF-8 JSON lines:

    stdout, first line   {"event": "ready", "protocol": 1, "version": "..."}
                         or {"event": "fatal", "code": "locked", "holder": "helper" | "login"}, exit code 3
    stdin                {"id": ..., "method": "...", "args": {...}}
    stdout               {"id": ..., "result": ...}  or  {"id": ..., "error": {"code", "message", ...}}

Requests run side by side and answers come as they finish. A line without "id" is an event.
When stdin closes (the Manager stopped or died) requests already accepted get three seconds to
answer, then they and the jobs are cancelled and the process exits with 0.
Nothing but these JSON lines is written to stdout; stderr carries only codes and method names.

Methods: health, tools, call, program.provision, program.folders, program.folder, program.delete,
program.start. `--status` prints one line and exits without connecting:
    {"lock": "free" | "helper" | "login" | "install", "setup": null | {"state"}, "version", "protocol", "accounts": [alias]}
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import tempfile
import threading
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from lock import RootLock, clear_setup, holder, read_setup          # noqa: E402
from vault import Vault                                             # noqa: E402
from version import PROTOCOL, VERSION                               # noqa: E402

MAX_LINE = 1024 * 1024
GRACE_SECONDS = 3


def write_line(value: dict):
    data = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    sys.stdout.buffer.write(data + b"\n")
    sys.stdout.buffer.flush()


def note(text: str):
    sys.stderr.buffer.write(("[telegram-helper] " + text + "\n").encode("utf-8", "replace"))
    sys.stderr.buffer.flush()


def status(root: Path) -> dict:
    data = root / "data"
    state = holder(data)
    if state == "free":
        clear_setup(data)            # nobody holds the lock, so a setup marker is a leftover
    # Aliases only: an installing agent may run this, and the owner's Telegram id is not its business.
    return {"lock": state, "setup": read_setup(data), "version": VERSION, "protocol": PROTOCOL,
            "accounts": Vault(data).aliases()}


class Server:
    def __init__(self, root: Path):
        # Imported here: loading the Telegram library takes seconds, and --status must not wait for it.
        import core
        import program
        import tools
        self.core, self.program, self.tools = core, program, tools
        self.control = core.Control(Vault(root / "data"), root / "data" / "results")
        tools.bind(self.control)
        self.running = set()

    def accounts(self) -> list[dict]:
        return [{"account": item["account"], "ownerId": item["user_id"]} for item in self.control.vault.accounts()]

    async def health(self, args: dict) -> dict:
        result = {"version": VERSION, "protocol": PROTOCOL, "accounts": self.accounts()}
        if not args.get("connect"):
            return result
        alias = None
        try:
            alias = self.control.resolve_alias(str(args.get("account") or ""))
            async with self.control.account(alias) as client:
                me = await client.get_me()
        except self.core.HelperError as error:
            if error.code != "not-authorized":
                raise
            return {**result, "authorized": False, "account": alias, "reason": error.message}
        from telethon import utils
        return {**result, "authorized": True, "account": alias, "ownerId": me.id,
                "name": utils.get_display_name(me), "username": me.username}

    async def dispatch(self, method: str, args: dict):
        HelperError, program, control = self.core.HelperError, self.program, self.control
        if method == "health":
            return await self.health(args)
        if method == "tools":
            return {"tools": self.tools.describe(), "guide": self.tools.GUIDE}
        if method == "call":
            return await self.tools.call(str(args.get("tool") or ""), args.get("args"))
        if method not in ("program.provision", "program.folders", "program.folder", "program.delete", "program.start"):
            raise HelperError("unknown-method", "Неизвестный метод помощника.")
        account = str(args.get("account") or "")
        async with control.account(account) as client:
            if method == "program.provision":
                return await program.provision(client, args.get("title"), args.get("botUsername"), args.get("botId"),
                                               args.get("marker"), bool(args.get("retry")))
            if method == "program.folders":
                return await program.folders(client)
            if method == "program.folder":
                return await program.folder(client, control, self.peer_id(args), args.get("action"),
                                            folder_id=self.integer(args, "folderId"), folder_name=args.get("folderName"),
                                            create=bool(args.get("create")))
            if method == "program.delete":
                return await program.delete(client, control, self.peer_id(args), args.get("marker"))
            if method == "program.start":
                return await program.start_bot(client, args.get("botUsername"), args.get("botId"))
        raise HelperError("unknown-method", "Неизвестный метод помощника.")

    def integer(self, args: dict, key: str):
        value = args.get(key)
        if value is None:
            return None
        if isinstance(value, bool) or not isinstance(value, int):
            raise self.core.HelperError("invalid", f"{key} — целое число.")
        return value

    def peer_id(self, args: dict) -> int:
        value = self.integer(args, "peerId")
        if value is None:
            raise self.core.HelperError("invalid", "Нужен peerId группы.")
        return value

    async def answer(self, request: dict):
        request_id = request.get("id")
        method = request.get("method")
        try:
            args = request.get("args")
            if not isinstance(method, str) or (args is not None and not isinstance(args, dict)):
                raise self.core.HelperError("invalid", "Запрос: {id, method, args}, args — объект.")
            write_line({"id": request_id, "result": await self.dispatch(method, args or {})})
        except self.core.HelperError as error:
            write_line({"id": request_id, "error": {"code": error.code, "message": error.message, **error.extra}})
        except asyncio.CancelledError:
            write_line({"id": request_id, "error": {"code": "internal", "message": "Помощник завершает работу; исход записи может быть неизвестен.", "unknownOutcome": True}})
            raise
        except Exception as error:
            # The text of an unexpected error can carry anything, so only its type leaves the process.
            note(f"internal {method} {type(error).__name__}")
            write_line({"id": request_id, "error": {"code": "internal", "message": f"Внутренняя ошибка помощника: {type(error).__name__}."}})

    def accept(self, line: bytes):
        if len(line) > MAX_LINE:
            return write_line({"id": None, "error": {"code": "invalid", "message": "Запрос длиннее 1 МиБ."}})
        try:
            request = json.loads(line.decode("utf-8"))
            if not isinstance(request, dict):
                raise ValueError
        except ValueError:
            return write_line({"id": None, "error": {"code": "invalid", "message": "Строка запроса — не JSON-объект."}})
        task = asyncio.create_task(self.answer(request))
        self.running.add(task)
        task.add_done_callback(self.running.discard)

    async def serve(self):
        loop = asyncio.get_running_loop()
        lines = asyncio.Queue()

        def read():
            # A plain thread: Windows gives no asynchronous reading of a pipe on standard input.
            while True:
                line = sys.stdin.buffer.readline(MAX_LINE + 2)
                loop.call_soon_threadsafe(lines.put_nowait, line)
                if not line:
                    return

        threading.Thread(target=read, daemon=True).start()
        write_line({"event": "ready", "protocol": PROTOCOL, "version": VERSION, "accounts": self.accounts()})
        long_line = False
        while True:
            line = await lines.get()
            if not line:
                break
            ended = line.endswith(b"\n")
            if long_line or not ended and len(line) > MAX_LINE:
                # The rest of an oversized line is skipped up to its end; it is answered once.
                if not long_line:
                    write_line({"id": None, "error": {"code": "invalid", "message": "Запрос длиннее 1 МиБ."}})
                long_line = not ended
                continue
            if line.strip():
                self.accept(line)
                await asyncio.sleep(0)               # let the request start before the next line is read
        if self.running:
            # Requests already accepted get a moment to answer; what is still running then is cancelled.
            await asyncio.wait(self.running, timeout=GRACE_SECONDS)
        for task in list(self.running):
            task.cancel()
        await asyncio.gather(*self.running, return_exceptions=True)
        await self.control.close()


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Agents Chat personal Telegram helper")
    parser.add_argument("--root", required=True)
    parser.add_argument("--status", action="store_true")
    options = parser.parse_args(argv)
    root = Path(options.root).resolve()
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")
    if options.status:
        write_line(status(root))
        return 0
    data = root / "data"
    scratch = root / "cache" / "tmp"
    scratch.mkdir(parents=True, exist_ok=True)
    os.environ["TEMP"] = os.environ["TMP"] = os.environ["TMPDIR"] = str(scratch)
    tempfile.tempdir = str(scratch)
    lock = RootLock(data, "helper")
    if not lock.acquire(attempts=5):
        write_line({"event": "fatal", "code": "locked", "holder": holder(data)})
        return 3
    try:
        clear_setup(data)
        asyncio.run(Server(root).serve())
    finally:
        lock.release()
    return 0


if __name__ == "__main__":
    sys.exit(main())
