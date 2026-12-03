"""The account connection, shared by every operation of the helper process.

One Control lives in the helper. It keeps one Telegram client per account alias, turns Telegram and
network failures into HelperError with a fixed code, and runs long transfers as jobs.

    control = Control(Vault(root / "data"), root / "data" / "results")
    async with control.account("personal") as client:      # connects on first use
        ...
    control.start_job("export", "personal", work)          # -> {"job_id", "status": "queued", ...}
    await control.close()

Errors leave as HelperError(code, message, **extra). The message is for a person: no secrets,
no message contents. Codes: invalid, not-authorized, flood (retryAfter), telegram (name),
network (unknownOutcome), not-found, refused, ambiguous, unsupported, limit, busy, internal.
"""
from __future__ import annotations

import asyncio
import base64
import contextlib
import os
import re
import socket
import uuid
import weakref
from datetime import datetime
from pathlib import Path
from typing import Any

from telethon import TelegramClient, errors, utils
from telethon.sessions import StringSession

from vault import Vault, VaultError, alias_name
from version import VERSION

CLIENT_FACTORY = TelegramClient          # tests put a fake here; nothing else replaces it


class HelperError(Exception):
    def __init__(self, code: str, message: str, **extra):
        super().__init__(message)
        self.code = code
        self.message = message
        self.extra = extra


def client_identity() -> dict:
    """How this installation is named in the account's list of devices; the same at login and at work."""
    name = (os.environ.get("COMPUTERNAME") or socket.gethostname() or "").strip()[:40]
    return {"device_model": f"Agents Chat · {name}" if name else "Agents Chat", "app_version": VERSION}


def new_client(session: str, api_id: int, api_hash: str, **options):
    return CLIENT_FACTORY(StringSession(session), api_id, api_hash, flood_sleep_threshold=0,
                          **client_identity(), **options)


def json_value(value: Any) -> Any:
    if hasattr(value, "to_dict"):
        return json_value(value.to_dict())
    if isinstance(value, dict):
        return {str(key): json_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_value(item) for item in value]
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, bytes):
        return {"$bytes": base64.b64encode(value).decode("ascii")}
    return value


def message_value(message) -> dict | None:
    if message is None:
        return None
    file = getattr(message, "file", None)
    return {"id": message.id, "chat_id": message.chat_id, "sender_id": message.sender_id,
            "date": json_value(message.date), "text": message.raw_text, "outgoing": message.out,
            "reply_to_message_id": message.reply_to_msg_id,
            "grouped_id": message.grouped_id, "edit_date": json_value(message.edit_date),
            "media_type": type(message.media).__name__ if message.media else None,
            "file": {"name": file.name, "size": file.size, "mime_type": file.mime_type,
                     "extension": file.ext} if file else None,
            "entities": json_value(message.entities), "reactions": json_value(message.reactions),
            "buttons": json_value(message.reply_markup), "action": json_value(message.action)}


# A revoked or expired authorization: the stored session is useless until the owner logs in again.
_UNAUTHORIZED = tuple(cls for cls in (getattr(errors, name, None) for name in (
    "AuthKeyUnregisteredError", "AuthKeyDuplicatedError", "SessionRevokedError", "SessionExpiredError",
    "UserDeactivatedError", "UserDeactivatedBanError", "AuthKeyInvalidError")) if cls)


class Control:
    def __init__(self, vault: Vault, results):
        self.vault = vault
        self.results = Path(results)
        self.clients = {}
        self.locks = {}
        self.guards = weakref.WeakKeyDictionary()
        self.jobs = {}
        self.tasks = {}

    def exclusive(self, client) -> asyncio.Lock:
        """One at a time per account, for an operation that reads an account object and writes it back.

        Requests of one account otherwise run side by side; two of them changing the same folder
        would each write its own copy and one change would be lost.
        """
        return self.guards.setdefault(client, asyncio.Lock())

    async def close(self):
        for task in list(self.tasks.values()):
            task.cancel()
        await asyncio.gather(*self.tasks.values(), return_exceptions=True)
        await asyncio.gather(*(item[1].disconnect() for item in self.clients.values()), return_exceptions=True)
        self.clients.clear()

    def resolve_alias(self, account: str = "") -> str:
        """An explicit alias, or the only connected account when none is named."""
        if account:
            try:
                return alias_name(account)
            except VaultError as error:
                raise HelperError("invalid", str(error)) from None
        aliases = self.vault.aliases()
        if len(aliases) == 1:
            return aliases[0]
        if not aliases:
            raise HelperError("not-authorized", "Личный аккаунт не подключён. Выполните вход в окне Connect.cmd.")
        raise HelperError("ambiguous", "Подключено несколько аккаунтов: укажите account.", candidates=aliases)

    async def _client(self, alias: str):
        # The lock covers only making the client. Operations of one account then run side by side:
        # a long export must not hold up the creation of a group.
        async with self.locks.setdefault(alias, asyncio.Lock()):
            path = self.vault.path("account-" + alias)
            if not path.exists():
                raise HelperError("not-authorized", "Личный аккаунт не подключён. Выполните вход в окне Connect.cmd.")
            stamp = path.stat().st_mtime_ns
            cached = self.clients.get(alias)
            if cached and cached[0] != stamp:
                await cached[1].disconnect()
                self.clients.pop(alias)
                cached = None
            if cached:
                if not cached[1].is_connected():
                    await cached[1].connect()
                return cached[1]
            try:
                saved = self.vault.account(alias)
                client = new_client(saved["session"], saved["api_id"], saved["api_hash"],
                                    receive_updates=False, request_retries=0, connection_retries=1)
            except (VaultError, KeyError, ValueError):       # unreadable file, missing field, damaged session text
                raise HelperError("not-authorized", "Сохранённый вход не читается. Выполните вход заново.") from None
            try:
                await client.connect()
                if not await client.is_user_authorized():
                    raise HelperError("not-authorized", "Сеанс Telegram недействителен. Выполните вход заново.")
            except BaseException:
                await client.disconnect()
                raise
            self.clients[alias] = (stamp, client)
            return client

    async def _forget(self, alias: str):
        cached = self.clients.pop(alias, None)
        if cached:
            with contextlib.suppress(Exception):
                await cached[1].disconnect()

    @contextlib.asynccontextmanager
    async def account(self, account: str = ""):
        alias = self.resolve_alias(account)
        try:
            yield await self._client(alias)
        except HelperError:
            raise
        except errors.FloodWaitError as error:
            raise HelperError("flood", f"Telegram просит подождать {error.seconds} с. Раньше не повторяйте.",
                              retryAfter=error.seconds) from None
        except _UNAUTHORIZED:
            await self._forget(alias)
            raise HelperError("not-authorized", "Сеанс Telegram отозван или истёк. Выполните вход заново.") from None
        except errors.RPCError as error:
            name = type(error).__name__
            raise HelperError("telegram", f"Telegram отклонил операцию: {name}.", name=name) from None
        except (FileNotFoundError, FileExistsError, PermissionError, IsADirectoryError, NotADirectoryError) as error:
            raise HelperError("invalid", f"Локальный файл или папка недоступны: {type(error).__name__}.") from None
        except (OSError, asyncio.TimeoutError):
            raise HelperError("network", "Связь с Telegram прервалась. Запись могла выполниться: "
                              "проверьте состояние перед повтором.", unknownOutcome=True) from None

    async def peer(self, client, value: str | int):
        target = int(value) if re.fullmatch(r"-?\d+", str(value)) else value
        try:
            return await client.get_input_entity(target)
        except ValueError:
            if not isinstance(target, int):
                raise HelperError("not-found", "Чат не найден по этому имени.") from None
            # A string session keeps no entity cache between runs: look the chat up in the dialog list.
            async for dialog in client.iter_dialogs():
                if dialog.id == target:
                    return dialog.input_entity
            raise HelperError("not-found", "В этом аккаунте нет чата с таким идентификатором.") from None

    def start_job(self, kind: str, account: str, work):
        for key in list(self.jobs):                      # keep the list of finished jobs bounded
            if len(self.jobs) < 100:
                break
            if self.jobs[key]["status"] in ("completed", "failed", "cancelled"):
                self.jobs.pop(key)
        if len(self.tasks) >= 8:
            raise HelperError("busy", "Уже идёт восемь заданий: дождитесь завершения или отмените одно.")
        job_id = uuid.uuid4().hex
        state = {"job_id": job_id, "kind": kind, "account": account, "status": "queued"}
        self.jobs[job_id] = state

        async def run():
            state["status"] = "running"
            try:
                state["result"] = await work(state)
                state["status"] = "completed"
            except asyncio.CancelledError:
                state["status"] = "cancelled"
            except HelperError as error:
                state.update(status="failed", error=error.message, code=error.code)
            except Exception as error:
                state.update(status="failed", error=type(error).__name__, code="internal")
            finally:
                self.tasks.pop(job_id, None)

        task = asyncio.create_task(run())
        self.tasks[job_id] = task

        def finished(done):
            if done.cancelled():
                state["status"] = "cancelled"
            self.tasks.pop(job_id, None)

        task.add_done_callback(finished)
        return dict(state)
