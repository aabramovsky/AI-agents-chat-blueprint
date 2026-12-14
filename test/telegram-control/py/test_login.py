"""The local login window: what it stores, what it never stores, and the QR picture."""
import asyncio
import contextlib
import io
import json
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from unittest.mock import AsyncMock

import support
import connect
import core
import fake_telegram
import qr
from fake_telegram import world
from lock import RootLock, read_setup
from telethon import errors, types
from vault import Vault


class QrTest(unittest.TestCase):
    URL = "tg://login?token=AQID-fake-token-for-tests-only"

    def test_the_plain_picture_is_exactly_the_code(self):
        matrix = qr.modules(self.URL)
        if len(matrix) % 2:
            matrix.append([False] * len(matrix[0]))
        halves = {" ": (True, True), "▄": (True, False), "▀": (False, True), "█": (False, False)}
        rebuilt = []
        for line in qr.render(self.URL, colours=False).split("\n"):
            rebuilt.append([halves[char][0] for char in line])
            rebuilt.append([halves[char][1] for char in line])
        self.assertEqual(rebuilt, matrix)
        self.assertLess(len(matrix[0]), 80)                 # fits an ordinary console window
        self.assertLess(len(matrix) // 2, 30)

    def test_the_coloured_picture_has_a_light_margin_and_dark_modules(self):
        lines = qr.render(self.URL).split("\n")
        self.assertTrue(lines[0].startswith("\x1b[97;107m▀"))        # the margin is light on light
        self.assertTrue(all(line.endswith("\x1b[0m") for line in lines))
        self.assertIn("\x1b[30;40m", "".join(lines))                       # somewhere both halves are dark


def fake_client(**overrides):
    values = dict(connect=AsyncMock(), disconnect=AsyncMock(), is_user_authorized=AsyncMock(return_value=False),
                  get_me=AsyncMock(return_value=types.User(id=42, first_name="Test", bot=False)),
                  session=SimpleNamespace(save=lambda: "fake-test-session"))
    values.update(overrides)
    return SimpleNamespace(**values)


class ConnectTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = support.scratch()
        self.addCleanup(self.tmp.cleanup)
        self.vault = Vault(Path(self.tmp.name) / "data")
        self.vault.write("app", {"api_id": 42, "api_hash": "f" * 32})
        self.shown = io.StringIO()
        connect.use_language("ru")                  # these checks read the Russian texts
        self.addCleanup(connect.use_language, "en")

    def typing(self, prompts, hidden, client):
        answers, secrets = iter(prompts), iter(hidden)
        stack = contextlib.ExitStack()
        stack.enter_context(mock.patch("builtins.input", lambda _: next(answers)))
        stack.enter_context(mock.patch.object(connect.getpass, "getpass", lambda _: next(secrets)))
        stack.enter_context(mock.patch.object(core, "CLIENT_FACTORY", lambda *args, **kwargs: client))
        stack.enter_context(contextlib.redirect_stdout(self.shown))
        self.addCleanup(stack.close)

    async def test_phone_login_saves_the_session_but_not_the_code_or_the_password(self):
        client = fake_client(send_code_request=AsyncMock(return_value=SimpleNamespace(phone_code_hash="fake-code-hash")),
                             sign_in=AsyncMock(side_effect=[errors.SessionPasswordNeededError(request=None), None]))
        self.typing(["2", "+10000000000"], ["12345", "fake-two-step-password"], client)
        await connect.connect(self.vault, "work")
        saved = self.vault.account("work")
        self.assertEqual((saved["session"], saved["user_id"], saved["api_id"]), ("fake-test-session", 42, 42))
        stored = json.dumps(saved)
        for secret in ("12345", "two-step", "fake-code-hash", "+10000000000"):
            self.assertNotIn(secret, stored)
            self.assertNotIn(secret, self.shown.getvalue())
        client.disconnect.assert_awaited_once()

    async def test_qr_login_redraws_an_expired_code_and_asks_the_password_when_needed(self):
        login = SimpleNamespace(url="tg://login?token=fake-one", recreate=AsyncMock(),
                                wait=AsyncMock(side_effect=[asyncio.TimeoutError(), errors.SessionPasswordNeededError(request=None)]))
        client = fake_client(qr_login=AsyncMock(return_value=login), sign_in=AsyncMock())
        self.typing([""], ["fake-two-step-password"], client)
        with mock.patch.object(qr, "enable_colours", lambda: False):
            await connect.connect(self.vault, "personal")
        login.recreate.assert_awaited_once()
        client.sign_in.assert_awaited_once_with(password="fake-two-step-password")
        self.assertEqual(self.vault.account("personal")["session"], "fake-test-session")
        self.assertEqual(self.shown.getvalue().count("█" * 5) > 0, True)       # a code was drawn
        self.assertNotIn("fake-two-step-password", self.shown.getvalue())

    async def test_the_api_pair_is_asked_once_and_checked(self):
        self.vault.path("app").unlink()
        self.typing(["12345"], ["a" * 32], None)
        self.assertEqual(connect.ask_api(self.vault), {"api_id": 12345, "api_hash": "a" * 32})
        self.assertEqual(connect.ask_api(self.vault)["api_id"], 12345)             # no second question
        self.vault.path("app").unlink()
        self.typing(["12345"], ["not-a-hash"], None)
        with self.assertRaises(ValueError):
            connect.ask_api(self.vault)
        self.assertFalse(self.vault.path("app").exists())
        self.assertNotIn("a" * 32, self.shown.getvalue())

    async def test_an_account_that_is_already_connected_is_left_as_it_is(self):
        self.vault.save_account("personal", {"api_id": 42, "api_hash": "f" * 32, "session": "", "user_id": 42, "name": "kept"})
        client = fake_client(is_user_authorized=AsyncMock(return_value=True))
        self.typing([], [], client)
        await connect.connect(self.vault, "personal")
        self.assertEqual(self.vault.account("personal")["name"], "kept")

    async def test_a_damaged_record_is_replaced_by_a_new_login(self):
        self.vault.save_account("personal", {"api_id": 42, "api_hash": "f" * 32, "session": "not-a-session", "user_id": 1})
        client = fake_client(send_code_request=AsyncMock(return_value=SimpleNamespace(phone_code_hash="h")), sign_in=AsyncMock())
        self.typing(["2", "+10000000000"], ["12345"], client)
        await connect.connect(self.vault, "personal")
        self.assertEqual(self.vault.account("personal")["user_id"], 42)

    async def test_a_bot_account_is_not_accepted(self):
        client = fake_client(get_me=AsyncMock(return_value=types.User(id=7, bot=True)),
                             send_code_request=AsyncMock(return_value=SimpleNamespace(phone_code_hash="h")), sign_in=AsyncMock())
        self.typing(["2", "+10000000000"], ["12345"], client)
        with self.assertRaises(ValueError):
            await connect.connect(self.vault, "personal")
        self.assertEqual(self.vault.aliases(), [])

    async def test_logout_revokes_the_session_and_forgets_it(self):
        self.vault.save_account("personal", {"api_id": 42, "api_hash": "f" * 32, "session": "", "user_id": 42})
        client = fake_client(is_user_authorized=AsyncMock(return_value=True), log_out=AsyncMock())
        self.typing([], [], client)
        await connect.logout(self.vault, "personal")
        client.log_out.assert_awaited_once()
        self.assertEqual(self.vault.aliases(), [])
        self.assertTrue(self.vault.path("app").exists())                           # the API pair stays for the next login
        await connect.logout(self.vault, "personal")                               # nothing to revoke is not an error

    async def test_logout_of_a_damaged_record_forgets_it_and_says_what_is_left(self):
        self.vault.save_account("personal", {"api_id": 42, "api_hash": "f" * 32, "session": "not-a-session", "user_id": 42})
        self.typing([], [], None)
        await connect.logout(self.vault, "personal")
        self.assertEqual(self.vault.aliases(), [])
        self.assertIn("Устройства", self.shown.getvalue())


class WindowTest(unittest.TestCase):
    def setUp(self):
        self.tmp = support.scratch()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        world.reset()

    def run_window(self, arguments, **patches):
        output, problems = io.StringIO(), io.StringIO()
        with contextlib.ExitStack() as stack:
            stack.enter_context(contextlib.redirect_stdout(output))
            stack.enter_context(contextlib.redirect_stderr(problems))
            for stream in ("stdin", "stdout", "stderr"):
                stack.enter_context(mock.patch.object(getattr(connect.sys, stream), "reconfigure", lambda **_: None, create=True))
            for name, value in patches.items():
                stack.enter_context(mock.patch.object(connect, name, value))
            code = connect.main(["--root", str(self.root), "--language", "ru", *arguments])
        return code, output.getvalue(), problems.getvalue()

    def test_the_window_does_not_start_while_the_program_holds_the_account(self):
        held = RootLock(self.root / "data", "helper")
        self.assertTrue(held.acquire())
        self.addCleanup(held.release)
        code, _, problems = self.run_window([])
        self.assertEqual(code, 2)
        self.assertIn("программа", problems)
        self.assertIsNone(read_setup(self.root / "data"))

    def test_the_setup_marker_lives_exactly_as_long_as_the_window(self):
        seen = {}

        async def inspect(vault, alias):
            seen["during"] = read_setup(self.root / "data")
            seen["alias"] = alias

        code, _, _ = self.run_window(["--account", "Work"], connect=inspect)
        self.assertEqual((code, seen["during"]["state"], seen["alias"]), (0, "login", "work"))
        self.assertIsNone(read_setup(self.root / "data"))
        free = RootLock(self.root / "data", "helper")
        self.assertTrue(free.acquire())
        free.release()

    def test_a_refused_api_pair_is_forgotten_and_the_reason_is_plain(self):
        Vault(self.root / "data").write("app", {"api_id": 42, "api_hash": "f" * 32})

        async def refuse(vault, alias):
            raise errors.ApiIdInvalidError(request=None)

        code, _, problems = self.run_window([], connect=refuse)
        self.assertEqual(code, 1)
        self.assertIn("пару API", problems)
        self.assertFalse(Vault(self.root / "data").path("app").exists())
        self.assertIsNone(read_setup(self.root / "data"))

    def test_other_failures_show_no_details_and_leave_the_pair(self):
        Vault(self.root / "data").write("app", {"api_id": 42, "api_hash": "f" * 32})

        async def crash(vault, alias):
            raise RuntimeError("details that must stay inside")

        code, output, problems = self.run_window(["--logout"], logout=crash)
        self.assertEqual(code, 1)
        self.assertNotIn("details", output + problems)
        self.assertTrue(Vault(self.root / "data").path("app").exists())

        async def flood(vault, alias):
            raise errors.FloodWaitError(request=None, capture=120)

        self.assertIn("120", self.run_window([], connect=flood)[2])


if __name__ == "__main__":
    unittest.main()
