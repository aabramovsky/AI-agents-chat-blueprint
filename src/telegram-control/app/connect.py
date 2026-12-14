"""The local login window. The owner runs it on this computer; nothing typed here goes to a model.

    Connect.cmd                      log the personal account in (QR code, or phone number and code)
    Connect.cmd --logout             revoke this installation's session in Telegram and forget it
    Connect.cmd --account work       another alias; the default is "personal"
    Connect.cmd --language en        the window's language: ru or en

It holds the same lock as the helper, so it does not start while the program is using the account,
and it keeps data/setup.json for as long as the window is open. The API pair, the login code and
the two-step password are read here and are never printed or passed on a command line.

The window's texts are in app/locales/{ru,en}.json. Its language is --language, else the copy of the
Agents Chat setting in <root>/language.json, else the Windows display and format languages, else English.
"""
from __future__ import annotations

import argparse
import asyncio
import ctypes
import getpass
import json
import locale
import math
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from lock import RootLock, clear_setup, holder, write_setup         # noqa: E402
from vault import Vault, VaultError, alias_name                     # noqa: E402

QR_ROUNDS = 8            # a QR code lives about half a minute; this is about four minutes of waiting
REASONS = {
    "ApiIdInvalidError": "connect.error.apiIdInvalid",
    "PhoneNumberInvalidError": "connect.error.phoneInvalid",
    "PhoneCodeInvalidError": "connect.error.codeInvalid",
    "PhoneCodeExpiredError": "connect.error.codeExpired",
    "PasswordHashInvalidError": "connect.error.passwordInvalid",
}

LANGUAGES = ("ru", "en")
LOCALES = Path(__file__).resolve().parent / "locales"
PLACEHOLDER = re.compile(r"\{\{([A-Za-z][A-Za-z0-9_]*)\}\}")
_catalogs = None
_language = "en"


def render(template: str, params: dict):
    """One pass over {{name}}, as the program's own runtime does: a value is never read as a template.
    None when a placeholder has no text or number to show."""
    complete = True

    def value(match):
        nonlocal complete
        name = match.group(1)
        item = params.get(name) if isinstance(params, dict) else None
        if isinstance(item, str):
            return item
        if isinstance(item, int) and not isinstance(item, bool):
            return str(item)
        if isinstance(item, float) and math.isfinite(item):
            # Whole numbers and ordinary decimals read as in the program; this window shows only whole seconds.
            return str(int(item)) if item.is_integer() and abs(item) < 1e21 else repr(item)
        complete = False
        return match.group(0)

    result = PLACEHOLDER.sub(value, template)
    return result if complete else None


def translate(catalogs: dict, language: str, key: str, params: dict = None) -> str:
    """The text in this language, else the English one, else the key itself."""
    for candidate in (("en",) if language == "en" else (language, "en")):
        entry = (catalogs.get(candidate) or {}).get(key)
        if isinstance(entry, str):
            result = render(entry, params or {})
            if result is not None:
                return result
    return key


def check_catalogs() -> int:
    """Both catalogs are flat objects of plain strings with the same keys and placeholders. Returns their size."""
    catalogs = {language: json.loads((LOCALES / f"{language}.json").read_text(encoding="utf-8")) for language in LANGUAGES}
    keys = None
    for language, catalog in catalogs.items():
        if not isinstance(catalog, dict) or not catalog or not all(isinstance(value, str) and value for value in catalog.values()):
            raise ValueError(f"locales/{language}.json: plain texts expected")
        keys = keys or set(catalog)
        if set(catalog) != keys:
            raise ValueError(f"locales/{language}.json: other keys")
    for key in keys:
        if len({tuple(sorted(PLACEHOLDER.findall(catalogs[language][key]))) for language in LANGUAGES}) != 1:
            raise ValueError("placeholders differ: " + key)
    return len(keys)


def catalogs() -> dict:
    global _catalogs
    if _catalogs is None:
        loaded = {}
        for language in LANGUAGES:
            try:
                loaded[language] = json.loads((LOCALES / f"{language}.json").read_text(encoding="utf-8"))
            except (OSError, ValueError):
                loaded[language] = {}       # a damaged catalog shows keys; the installer checks both
        _catalogs = loaded
    return _catalogs


def use_language(language: str):
    global _language
    _language = language if language in LANGUAGES else "en"


def text(key: str, **params) -> str:
    return translate(catalogs(), _language, key, params)


def russian(value) -> bool:
    return isinstance(value, str) and re.match(r"ru(?:-|\Z)", value, re.IGNORECASE) is not None


def windows_cultures() -> list:
    """The display language and the format language of this Windows user, as names like ru-RU."""
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetUserDefaultUILanguage.restype = ctypes.c_ushort
    kernel32.LCIDToLocaleName.argtypes = [ctypes.c_uint32, ctypes.c_wchar_p, ctypes.c_int, ctypes.c_uint32]
    kernel32.GetUserDefaultLocaleName.argtypes = [ctypes.c_wchar_p, ctypes.c_int]
    names = []
    buffer = ctypes.create_unicode_buffer(85)
    if not kernel32.LCIDToLocaleName(kernel32.GetUserDefaultUILanguage(), buffer, len(buffer), 0):
        raise OSError("display language unavailable")
    names.append(buffer.value)
    if not kernel32.GetUserDefaultLocaleName(buffer, len(buffer)):
        raise OSError("format language unavailable")
    names.append(buffer.value)
    return names


def regional_locale() -> str:
    for name in ("LC_ALL", "LC_MESSAGES", "LANG"):
        value = os.environ.get(name)
        if value:
            return value.split(".")[0].replace("_", "-")
    value = locale.getlocale()[0]
    if not value:
        raise LookupError("no regional locale")
    return value.replace("_", "-")


def detect_language(platform: str = sys.platform, read_windows_cultures=windows_cultures, read_regional=regional_locale) -> str:
    """The same rule as the program's first start: Russian when either Windows language is Russian."""
    if platform == "win32":
        try:
            cultures = read_windows_cultures()
            if isinstance(cultures, (list, tuple)) and len(cultures) == 2 and all(isinstance(value, str) and value for value in cultures):
                return "ru" if any(russian(value) for value in cultures) else "en"
        except Exception:
            pass                                  # the regional locale is the fallback
    try:
        return "ru" if russian(read_regional()) else "en"
    except Exception:
        return "en"


def choose_language(explicit, root: Path, detect=None) -> str:
    """--language, else the copy of the program's setting beside the component, else the system's."""
    if explicit in LANGUAGES:
        return explicit
    try:
        saved = json.loads((root / "language.json").read_text(encoding="utf-8-sig"))
        if isinstance(saved, dict) and saved.get("language") in LANGUAGES:
            return saved["language"]
    except (OSError, ValueError):
        pass
    return (detect or detect_language)()


def ask_api(vault: Vault) -> dict:
    """The API pair of the owner's application: stored once, then reused for every later login."""
    if vault.path("app").exists():
        return vault.read("app")
    print(text("connect.api.needed"))
    print(text("connect.api.open"))
    print(text("connect.api.existing"))
    print(text("connect.api.create") + "\n")
    raw_id = input(text("connect.api.id")).strip()
    api_hash = getpass.getpass(text("connect.api.hash")).strip()
    if not raw_id.isdigit() or int(raw_id) <= 0 or not re.fullmatch(r"[0-9a-fA-F]{32}", api_hash):
        raise ValueError(text("connect.error.apiPair"))
    api = {"api_id": int(raw_id), "api_hash": api_hash}
    vault.write("app", api)
    return api


async def qr_sign_in(client):
    import qr
    colours = qr.enable_colours()
    login = await client.qr_login()
    for _ in range(QR_ROUNDS):
        print("\n" + text("connect.qr.steps"))
        print(text("connect.qr.cancel") + "\n")
        print(qr.render(login.url, colours))
        try:
            return await login.wait()
        except asyncio.TimeoutError:
            await login.recreate()
    raise ValueError(text("connect.error.timeout"))


async def connect(vault: Vault, alias: str):
    from telethon import errors, utils
    import core
    api = ask_api(vault)
    options = {"request_retries": 0, "connection_retries": 1}
    if vault.path("account-" + alias).exists():
        try:
            saved = vault.account(alias)
            client = core.new_client(saved["session"], saved["api_id"], saved["api_hash"], **options)
            await client.connect()
            try:
                if await client.is_user_authorized():
                    print(text("connect.account.kept", alias=alias))
                    return
            finally:
                await client.disconnect()
        except (VaultError, KeyError, ValueError):
            pass                                  # an unreadable record is simply replaced by a new login
    client = core.new_client("", api["api_id"], api["api_hash"], **options)
    await client.connect()
    try:
        mode = input(text("connect.prompt.mode")).strip() or "1"
        try:
            if mode == "1":
                await qr_sign_in(client)
            elif mode == "2":
                phone = input(text("connect.prompt.phone")).strip()
                sent = await client.send_code_request(phone)
                code = getpass.getpass(text("connect.prompt.code")).strip()
                await client.sign_in(phone=phone, code=code, phone_code_hash=sent.phone_code_hash)
            else:
                raise ValueError(text("connect.error.chooseMode"))
        except errors.SessionPasswordNeededError:
            await client.sign_in(password=getpass.getpass(text("connect.prompt.password")))
        me = await client.get_me()
        if me is None or me.bot:
            raise ValueError(text("connect.error.personalOnly"))
        vault.save_account(alias, {**api, "session": client.session.save(), "user_id": me.id,
                                   "name": utils.get_display_name(me), "username": me.username})
        print("\n" + text("connect.account.connected", name=utils.get_display_name(me)))
        print(text("connect.account.device", device=core.client_identity()["device_model"]))
    finally:
        await client.disconnect()


async def logout(vault: Vault, alias: str):
    import core
    if not vault.path("account-" + alias).exists():
        print(text("connect.logout.nothing", alias=alias))
        return
    try:
        saved = vault.account(alias)
        client = core.new_client(saved["session"], saved["api_id"], saved["api_hash"], request_retries=0, connection_retries=1)
    except (VaultError, KeyError, ValueError):
        # Nothing readable to revoke with. Say so: the device may still be listed in Telegram.
        vault.remove_account(alias)
        print(text("connect.logout.damaged", alias=alias))
        print(text("connect.logout.devices"))
        return
    await client.connect()
    try:
        if await client.is_user_authorized():
            await client.log_out()
        vault.remove_account(alias)
        print(text("connect.logout.done", alias=alias))
    finally:
        await client.disconnect()


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Agents Chat: local Telegram account login")
    parser.add_argument("--root", required=True)
    parser.add_argument("--account", default="personal")
    parser.add_argument("--logout", action="store_true")
    parser.add_argument("--language", choices=LANGUAGES)
    options = parser.parse_args(argv)
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")
    root = Path(options.root).resolve()
    data = root / "data"
    use_language(choose_language(options.language, root))
    print(text("connect.window.title"))
    print(text("connect.window.secrets") + "\n")
    lock = RootLock(data, "login")
    if not lock.acquire(attempts=5):
        print(text("connect.busy.login" if holder(data) == "login" else "connect.busy.program"), file=sys.stderr)
        return 2
    try:
        write_setup(data, "logout" if options.logout else "login")
        try:
            alias = alias_name(options.account)
        except VaultError:
            raise ValueError(text("connect.error.alias")) from None
        asyncio.run((logout if options.logout else connect)(Vault(data), alias))
        return 0
    except KeyboardInterrupt:
        print("\n" + text("connect.cancelled"), file=sys.stderr)
        return 1
    except Exception as error:
        name = type(error).__name__
        if name == "ApiIdInvalidError":
            Vault(data).path("app").unlink(missing_ok=True)       # a wrong pair must not be offered again
        flood = getattr(error, "seconds", None)
        reason = REASONS.get(name)
        message = (text("connect.error.flood", seconds=flood) if flood else text(reason) if reason
                   else str(error) if isinstance(error, ValueError) else text("connect.error.failed", name=name))
        print(message, file=sys.stderr)
        return 1
    finally:
        clear_setup(data)
        lock.release()


if __name__ == "__main__":
    sys.exit(main())
