"""Encrypted storage of the API pair and the account session, bound to the Windows user (DPAPI).

Nothing here prints or logs a stored value. The directory is always given explicitly: there is no
fallback to a per-user system folder. DPAPI protects the files from other Windows users and other
computers; it does not protect them from another program running as the same user.

    vault = Vault(root / "data")
    vault.write("app", {"api_id": 1, "api_hash": "..."})      the API pair of the installation
    vault.save_account("personal", {...})                      session and identity of one account
    vault.accounts()   -> [{"account", "user_id", "name", "username"}]   never the session
"""
import ctypes
import json
import os
import re
import tempfile
from pathlib import Path


class VaultError(ValueError):
    pass


def alias_name(value) -> str:
    """An account alias is also a file name, so it is ASCII and can never leave the vault folder."""
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,55}", value):
        raise VaultError("Имя аккаунта: 1–56 латинских букв, цифр, дефисов или подчёркиваний.")
    return value.lower()


class _Blob(ctypes.Structure):
    _fields_ = [("size", ctypes.c_uint32), ("data", ctypes.POINTER(ctypes.c_ubyte))]


def _dpapi(protect: bool, data: bytes) -> bytes:
    if os.name != "nt":
        raise VaultError("Хранилище входа работает только в Windows.")
    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    pointer = ctypes.POINTER(_Blob)
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p
    buffer = ctypes.create_string_buffer(data, len(data))
    source = _Blob(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_ubyte)))
    result = _Blob()
    forbid_ui = 0x1
    if protect:
        function = crypt32.CryptProtectData
        function.argtypes = [pointer, ctypes.c_wchar_p, pointer, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, pointer]
        arguments = (ctypes.byref(source), "Agents Chat Telegram", None, None, None, forbid_ui, ctypes.byref(result))
    else:
        function = crypt32.CryptUnprotectData
        function.argtypes = [pointer, ctypes.c_void_p, pointer, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, pointer]
        arguments = (ctypes.byref(source), None, None, None, None, forbid_ui, ctypes.byref(result))
    function.restype = ctypes.c_int
    if not function(*arguments):
        raise OSError("DPAPI")
    try:
        return ctypes.string_at(result.data, result.size)
    finally:
        kernel32.LocalFree(ctypes.cast(result.data, ctypes.c_void_p))


class Vault:
    def __init__(self, root):
        self.root = Path(root)

    @property
    def folder(self) -> Path:
        return self.root / "credentials"

    def path(self, name: str) -> Path:
        return self.folder / (alias_name(name) + ".bin")

    def read(self, name: str) -> dict:
        path = self.path(name)
        if not path.exists():
            raise VaultError("Вход не настроен. Откройте окно входа Connect.cmd на этом компьютере.")
        try:
            return json.loads(_dpapi(False, path.read_bytes()).decode("utf-8"))
        except Exception:
            raise VaultError("Сохранённый вход не читается под этим пользователем Windows. Выполните вход заново.") from None

    def write(self, name: str, value: dict):
        path = self.path(name)
        path.parent.mkdir(parents=True, exist_ok=True)
        encrypted = _dpapi(True, json.dumps(value, ensure_ascii=False).encode("utf-8"))
        handle, temporary = tempfile.mkstemp(prefix=".encrypted-", dir=path.parent)
        try:
            with os.fdopen(handle, "wb") as stream:
                stream.write(encrypted)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, path)
        finally:
            Path(temporary).unlink(missing_ok=True)

    def aliases(self) -> list[str]:
        return sorted(path.stem[8:] for path in self.folder.glob("account-*.bin"))

    def accounts(self) -> list[dict]:
        result = []
        for alias in self.aliases():
            try:
                value = self.account(alias)
                result.append({"account": alias, "user_id": value["user_id"], "name": value.get("name"),
                               "username": value.get("username")})
            except (VaultError, KeyError):
                result.append({"account": alias, "user_id": None, "name": None, "username": None, "unreadable": True})
        return result

    def account(self, alias: str) -> dict:
        return self.read("account-" + alias_name(alias))

    def save_account(self, alias: str, value: dict):
        self.write("account-" + alias_name(alias), value)

    def remove_account(self, alias: str):
        self.path("account-" + alias_name(alias)).unlink(missing_ok=True)
