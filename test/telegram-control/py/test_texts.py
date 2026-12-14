"""The login window's languages: its own catalogs, the examples shared with the program's runtime,
the choice of language and an English window from start to end."""
import contextlib
import io
import json
import re
import unittest
from pathlib import Path
from unittest import mock

import support
import connect
from lock import RootLock
from vault import Vault

VECTORS = json.loads((support.HERE.parents[1] / "i18n" / "fixtures" / "shared-vectors.json").read_text(encoding="utf-8"))
RUSSIAN = re.compile("[А-Яа-яЁё]")


class SharedExamplesTest(unittest.TestCase):
    def test_substitution_is_one_pass_and_shows_only_text_and_numbers(self):
        for case in VECTORS["interpolation"]:
            with self.subTest(template=case["template"]):
                catalogs = {"ru": {"k": case["template"]}, "en": {}}
                self.assertEqual(connect.translate(catalogs, "ru", "k", case["params"]), case["expected"] or "k")

    def test_the_language_then_english_then_the_key(self):
        for case in VECTORS["fallback"]:
            with self.subTest(case=case):
                self.assertEqual(connect.translate(case["catalogs"], case["language"], "k", case["params"]), case["expected"])

    def test_the_first_run_rule_of_the_program(self):
        for case in VECTORS["culture"]:
            def cultures():
                if case["cultures"] is None:
                    raise OSError("unavailable")
                return case["cultures"]

            def regional():
                if case.get("regional") is None:
                    raise LookupError("unavailable")
                return case["regional"]

            with self.subTest(case=case):
                self.assertEqual(connect.detect_language("win32", cultures, regional), case["expected"])


class CatalogTest(unittest.TestCase):
    def test_both_catalogs_are_plain_texts_with_the_same_keys(self):
        self.assertGreater(connect.check_catalogs(), 30)
        catalogs = {language: json.loads((connect.LOCALES / f"{language}.json").read_text(encoding="utf-8")) for language in connect.LANGUAGES}
        self.assertTrue(all(key.startswith("connect.") for key in catalogs["ru"]))
        self.assertFalse([key for key, value in catalogs["en"].items() if RUSSIAN.search(value)])

    def test_every_key_the_window_names_exists_and_none_is_unused(self):
        source = (Path(connect.__file__)).read_text(encoding="utf-8")
        named = set(re.findall(r'"(connect\.[A-Za-z0-9_.]+)"', source))
        catalog = json.loads((connect.LOCALES / "ru.json").read_text(encoding="utf-8"))
        self.assertEqual(named - set(catalog), set())
        self.assertEqual(set(catalog) - named, set())
        self.assertIsNone(RUSSIAN.search(source), "the window's texts live only in its catalogs")

    def test_a_damaged_catalog_is_refused_by_the_check(self):
        tmp = support.scratch()
        self.addCleanup(tmp.cleanup)
        folder = Path(tmp.name)
        (folder / "ru.json").write_text(json.dumps({"connect.a": "{{x}}", "connect.b": "b"}), encoding="utf-8")
        for broken in ({"connect.a": "{{y}}", "connect.b": "b"}, {"connect.a": "{{x}}"}, {"connect.a": "{{x}}", "connect.b": 1}):
            (folder / "en.json").write_text(json.dumps(broken), encoding="utf-8")
            with self.subTest(broken=broken), mock.patch.object(connect, "LOCALES", folder), self.assertRaises(ValueError):
                connect.check_catalogs()
        (folder / "en.json").write_text("{", encoding="utf-8")
        with mock.patch.object(connect, "LOCALES", folder), self.assertRaises(ValueError):
            connect.check_catalogs()


class ChoiceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = support.scratch()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def choose(self, explicit=None, saved=None, system="ru"):
        if saved is not None:
            (self.root / "language.json").write_bytes(saved.encode("utf-8") if isinstance(saved, str) else saved)
        return connect.choose_language(explicit, self.root, detect=lambda: system)

    def test_explicit_then_the_program_setting_then_the_system(self):
        self.assertEqual(self.choose(system="ru"), "ru")
        self.assertEqual(self.choose(system="en"), "en")
        self.assertEqual(self.choose(saved='{"language": "en"}\n', system="ru"), "en")
        self.assertEqual(self.choose(explicit="ru", saved='{"language": "en"}', system="en"), "ru")
        self.assertEqual(self.choose(saved=b'\xef\xbb\xbf{"language": "ru"}', system="en"), "ru")

    def test_an_unusable_copy_of_the_setting_is_ignored(self):
        for saved in ('{"language": "de"}', '{"language": "EN"}', '"en"', "[]", "{", "", b"\xff\xfe"):
            with self.subTest(saved=saved):
                self.assertEqual(self.choose(explicit="xx", saved=saved, system="ru"), "ru")


class EnglishWindowTest(unittest.TestCase):
    def setUp(self):
        self.tmp = support.scratch()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.addCleanup(connect.use_language, "en")

    def run_window(self, arguments, **patches):
        output, problems = io.StringIO(), io.StringIO()
        with contextlib.ExitStack() as stack:
            stack.enter_context(contextlib.redirect_stdout(output))
            stack.enter_context(contextlib.redirect_stderr(problems))
            for stream in ("stdin", "stdout", "stderr"):
                stack.enter_context(mock.patch.object(getattr(connect.sys, stream), "reconfigure", lambda **_: None, create=True))
            stack.enter_context(mock.patch.object(connect, "detect_language", lambda: "ru"))
            for name, value in patches.items():
                stack.enter_context(mock.patch.object(connect, name, value))
            code = connect.main(["--root", str(self.root), *arguments])
        return code, output.getvalue(), problems.getvalue()

    def test_the_copy_of_the_program_setting_makes_the_window_english(self):
        (self.root / "language.json").write_text('{"language": "en"}\n', encoding="utf-8")
        Vault(self.root / "data").save_account("personal", {"api_id": 42, "api_hash": "f" * 32, "session": "not-a-session", "user_id": 42})
        code, output, problems = self.run_window(["--logout"])
        self.assertEqual(code, 0, problems)
        self.assertIn("login to a personal Telegram account", output)
        self.assertIn('The saved login "personal" could not be read', output)
        self.assertIn("Settings → Devices", output)
        self.assertIsNone(RUSSIAN.search(output + problems))

    def test_english_refusals_and_failures(self):
        held = RootLock(self.root / "data", "helper")
        self.assertTrue(held.acquire())
        code, _, problems = self.run_window(["--language", "en"])
        held.release()
        self.assertEqual(code, 2)
        self.assertIn("the program is using the connection", problems)

        async def crash(vault, alias):
            raise RuntimeError("details that must stay inside")

        code, output, problems = self.run_window(["--language", "en"], connect=crash)
        self.assertEqual(code, 1)
        self.assertIn("It did not work: RuntimeError.", problems)
        self.assertNotIn("details", output + problems)
        code, _, problems = self.run_window(["--language", "en", "--account", "no spaces"])
        self.assertEqual(code, 1)
        self.assertIn("Account name: 1–56 Latin letters", problems)
        self.assertIsNone(RUSSIAN.search(problems))

    def test_without_a_setting_the_system_language_is_used(self):
        code, output, _ = self.run_window(["--logout"])
        self.assertEqual(code, 0)
        self.assertIn("вход в личный аккаунт", output)
        self.assertIn("«personal» не подключён", output)


if __name__ == "__main__":
    unittest.main()
