"""The local login window. The owner runs it on this computer; nothing typed here goes to a model.

    Connect.cmd                      log the personal account in (QR code, or phone number and code)
    Connect.cmd --logout             revoke this installation's session in Telegram and forget it
    Connect.cmd --account work       another alias; the default is "personal"

It holds the same lock as the helper, so it does not start while the program is using the account,
and it keeps data/setup.json for as long as the window is open. The API pair, the login code and
the two-step password are read here and are never printed or passed on a command line.
"""
from __future__ import annotations

import argparse
import asyncio
import getpass
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from lock import RootLock, clear_setup, holder, write_setup         # noqa: E402
from vault import Vault, VaultError, alias_name                     # noqa: E402

QR_ROUNDS = 8            # a QR code lives about half a minute; this is about four minutes of waiting
REASONS = {
    "ApiIdInvalidError": "Telegram не принял пару API. Она удалена; запустите вход снова и введите её заново.",
    "PhoneNumberInvalidError": "Telegram не принял номер телефона.",
    "PhoneCodeInvalidError": "Неверный код.",
    "PhoneCodeExpiredError": "Код устарел. Запустите вход ещё раз.",
    "PasswordHashInvalidError": "Неверный пароль двухэтапной проверки.",
}


def ask_api(vault: Vault) -> dict:
    """The API pair of the owner's application: stored once, then reused for every later login."""
    if vault.path("app").exists():
        return vault.read("app")
    print("Нужна пара API вашего приложения Telegram. Она выдаётся один раз на номер.")
    print("Откройте https://my.telegram.org → API development tools.")
    print("Если приложение уже создано, там показаны его api_id и api_hash — введите их.")
    print("Если нет — создайте: название любое, platform Desktop.\n")
    raw_id = input("API ID: ").strip()
    api_hash = getpass.getpass("API hash (ввод скрыт): ").strip()
    if not raw_id.isdigit() or int(raw_id) <= 0 or not re.fullmatch(r"[0-9a-fA-F]{32}", api_hash):
        raise ValueError("Некорректный API ID или API hash.")
    api = {"api_id": int(raw_id), "api_hash": api_hash}
    vault.write("app", api)
    return api


async def qr_sign_in(client):
    import qr
    colours = qr.enable_colours()
    login = await client.qr_login()
    for _ in range(QR_ROUNDS):
        print("\nTelegram на телефоне → Настройки → Устройства → Подключить устройство.")
        print("Наведите камеру на код. Он обновляется сам; Ctrl+C — отмена.\n")
        print(qr.render(login.url, colours))
        try:
            return await login.wait()
        except asyncio.TimeoutError:
            await login.recreate()
    raise ValueError("Время ожидания истекло. Запустите вход ещё раз.")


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
                    print(f"Аккаунт «{alias}» уже подключён. Повторный вход не нужен.")
                    return
            finally:
                await client.disconnect()
        except (VaultError, KeyError, ValueError):
            pass                                  # an unreadable record is simply replaced by a new login
    client = core.new_client("", api["api_id"], api["api_hash"], **options)
    await client.connect()
    try:
        mode = input("Способ входа: 1 — QR-код, 2 — номер телефона [1]: ").strip() or "1"
        try:
            if mode == "1":
                await qr_sign_in(client)
            elif mode == "2":
                phone = input("Номер телефона с кодом страны: ").strip()
                sent = await client.send_code_request(phone)
                code = getpass.getpass("Код из Telegram (ввод скрыт): ").strip()
                await client.sign_in(phone=phone, code=code, phone_code_hash=sent.phone_code_hash)
            else:
                raise ValueError("Выберите 1 или 2.")
        except errors.SessionPasswordNeededError:
            await client.sign_in(password=getpass.getpass("Пароль двухэтапной проверки (ввод скрыт): "))
        me = await client.get_me()
        if me is None or me.bot:
            raise ValueError("Нужен вход в личный аккаунт Telegram.")
        vault.save_account(alias, {**api, "session": client.session.save(), "user_id": me.id,
                                   "name": utils.get_display_name(me), "username": me.username})
        print(f"\nПодключён: {utils.get_display_name(me)}. Вход сохранён зашифрованным для вашего пользователя Windows.")
        print("В списке устройств Telegram он называется «" + core.client_identity()["device_model"] + "».")
    finally:
        await client.disconnect()


async def logout(vault: Vault, alias: str):
    import core
    if not vault.path("account-" + alias).exists():
        print(f"Аккаунт «{alias}» не подключён: отзывать нечего.")
        return
    try:
        saved = vault.account(alias)
        client = core.new_client(saved["session"], saved["api_id"], saved["api_hash"], request_retries=0, connection_retries=1)
    except (VaultError, KeyError, ValueError):
        # Nothing readable to revoke with. Say so: the device may still be listed in Telegram.
        vault.remove_account(alias)
        print(f"Сохранённый вход «{alias}» не читался и удалён с этого компьютера.")
        print("Если устройство осталось в Telegram → Настройки → Устройства, завершите его там.")
        return
    await client.connect()
    try:
        if await client.is_user_authorized():
            await client.log_out()
        vault.remove_account(alias)
        print(f"Сеанс «{alias}» отозван в Telegram и удалён с этого компьютера.")
    finally:
        await client.disconnect()


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Agents Chat: local Telegram account login")
    parser.add_argument("--root", required=True)
    parser.add_argument("--account", default="personal")
    parser.add_argument("--logout", action="store_true")
    options = parser.parse_args(argv)
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")
    root = Path(options.root).resolve()
    data = root / "data"
    print("Agents Chat — вход в личный аккаунт Telegram на этом компьютере")
    print("API hash, коды и пароль вводятся только здесь. Не отправляйте их в чат с ИИ.\n")
    lock = RootLock(data, "login")
    if not lock.acquire(attempts=5):
        busy = "идёт другой вход" if holder(data) == "login" else "подключение сейчас использует программа"
        print(f"Сейчас войти нельзя: {busy}. Запустите вход кнопкой в окне Agents Chat.", file=sys.stderr)
        return 2
    try:
        write_setup(data, "logout" if options.logout else "login")
        alias = alias_name(options.account)
        asyncio.run((logout if options.logout else connect)(Vault(data), alias))
        return 0
    except KeyboardInterrupt:
        print("\nОтменено.", file=sys.stderr)
        return 1
    except Exception as error:
        name = type(error).__name__
        if name == "ApiIdInvalidError":
            Vault(data).path("app").unlink(missing_ok=True)       # a wrong pair must not be offered again
        flood = getattr(error, "seconds", None)
        text = (f"Telegram просит подождать {flood} с." if flood else REASONS.get(name)
                or (str(error) if isinstance(error, ValueError) else f"Не получилось: {name}."))
        print(text, file=sys.stderr)
        return 1
    finally:
        clear_setup(data)
        lock.release()


if __name__ == "__main__":
    sys.exit(main())
