"""The encrypted vault and the lock that lets one process at a time use it."""
import subprocess
import sys
import unittest
from pathlib import Path

import support
from lock import RootLock, clear_setup, holder, read_setup, write_setup
from vault import Vault, VaultError, alias_name


class VaultTest(unittest.TestCase):
    def setUp(self):
        self.tmp = support.scratch()
        self.addCleanup(self.tmp.cleanup)
        self.vault = Vault(Path(self.tmp.name))

    def test_stored_values_are_encrypted_and_come_back(self):
        secret = {"session": "FAKE-TEST-SESSION-NEVER-REAL", "name": "Тестовый аккаунт", "api_hash": "fake-hash", "user_id": 12}
        self.vault.save_account("Work", secret)
        blob = self.vault.path("account-work").read_bytes()
        self.assertNotIn(secret["session"].encode(), blob)
        self.assertNotIn(secret["api_hash"].encode(), blob)
        self.assertEqual(self.vault.account("work")["session"], secret["session"])
        self.assertEqual(self.vault.aliases(), ["work"])
        self.assertEqual(self.vault.accounts(), [{"account": "work", "user_id": 12, "name": "Тестовый аккаунт", "username": None}])

    def test_a_damaged_record_is_reported_without_its_contents(self):
        self.vault.save_account("work", {"session": "FAKE", "user_id": 12})
        path = self.vault.path("account-work")
        path.write_bytes(path.read_bytes()[:10] + b"corrupted")
        with self.assertRaises(VaultError) as caught:
            self.vault.account("work")
        self.assertNotIn("FAKE", str(caught.exception))
        self.assertEqual(self.vault.accounts(), [{"account": "work", "user_id": None, "name": None, "username": None, "unreadable": True}])

    def test_a_missing_record_says_to_log_in(self):
        with self.assertRaisesRegex(VaultError, "Connect.cmd"):
            self.vault.read("app")

    def test_an_alias_cannot_leave_the_vault_folder(self):
        for name in ["../secrets", "C:\\tmp", "", "a/b", "тест", "a" * 57, None, 5]:
            with self.assertRaises(VaultError, msg=repr(name)):
                alias_name(name)
        self.assertEqual(alias_name("Personal-1"), "personal-1")

    def test_removing_an_account_forgets_only_it(self):
        self.vault.write("app", {"api_id": 1, "api_hash": "x"})
        self.vault.save_account("one", {"user_id": 1})
        self.vault.remove_account("one")
        self.vault.remove_account("one")
        self.assertEqual(self.vault.aliases(), [])
        self.assertEqual(self.vault.read("app")["api_id"], 1)


HOLD = "import sys, time; sys.path.insert(0, sys.argv[1]); from lock import RootLock; " \
       "lock = RootLock(sys.argv[2], sys.argv[3]); print(lock.acquire(), flush=True); sys.stdin.read()"


class LockTest(unittest.TestCase):
    def setUp(self):
        self.tmp = support.scratch()
        self.addCleanup(self.tmp.cleanup)
        self.data = Path(self.tmp.name) / "data"

    def other_process(self, role):
        process = subprocess.Popen([sys.executable, "-B", "-c", HOLD, str(support.APP), str(self.data), role],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.addCleanup(process.stdout.close)
        self.addCleanup(process.wait)
        self.addCleanup(process.stdin.close)
        return process, process.stdout.readline().strip()

    def test_second_owner_is_refused_and_told_who_holds_it(self):
        process, got = self.other_process("login")
        self.assertEqual(got, "True")
        self.assertEqual(holder(self.data), "login")
        mine = RootLock(self.data, "helper")
        self.assertFalse(mine.acquire())
        process.stdin.close()
        process.wait()
        self.assertEqual(holder(self.data), "free")           # the lock went away with its process
        self.assertTrue(mine.acquire())
        self.assertEqual(holder(self.data), "helper")
        mine.release()
        self.assertEqual(holder(self.data), "free")

    def test_a_killed_owner_leaves_no_lock(self):
        process, _ = self.other_process("helper")
        process.kill()
        process.wait()
        self.assertEqual(holder(self.data), "free")

    def test_probing_does_not_overwrite_the_holder_note(self):
        mine = RootLock(self.data, "install")
        self.assertTrue(mine.acquire())
        self.addCleanup(mine.release)
        self.assertEqual(holder(self.data), "install")
        self.assertEqual(holder(self.data), "install")

    def test_setup_marker(self):
        self.data.mkdir(parents=True)
        self.assertIsNone(read_setup(self.data))
        write_setup(self.data, "login")
        self.assertEqual(read_setup(self.data)["state"], "login")
        clear_setup(self.data)
        clear_setup(self.data)
        self.assertIsNone(read_setup(self.data))


if __name__ == "__main__":
    unittest.main()
