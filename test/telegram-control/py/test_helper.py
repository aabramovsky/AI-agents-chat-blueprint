"""The helper as the Manager sees it: a process speaking JSON lines on its standard streams."""
import json
import os
import subprocess
import sys
import time
import unittest
from pathlib import Path

import support
from lock import RootLock, read_setup, write_setup
from vault import Vault

FAKE = str(support.HERE / "fake_helper.py")
REAL = str(support.APP / "helper.py")


class Helper:
    def __init__(self, root, world=None, script=FAKE):
        environment = {**os.environ, "ACHAT_TGC_WORLD": json.dumps(world or {})}
        self.process = subprocess.Popen([sys.executable, "-X", "utf8", "-B", "-u", script, "--root", str(root)],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=environment)
        self.lines = []

    def read(self) -> dict:
        line = self.process.stdout.readline()
        self.lines.append(line)
        return json.loads(line.decode("utf-8"))

    def send(self, request_id, method, args=None):
        self.raw(json.dumps({"id": request_id, "method": method, **({} if args is None else {"args": args})}, ensure_ascii=False).encode("utf-8"))

    def raw(self, data: bytes):
        self.process.stdin.write(data + b"\n")
        self.process.stdin.flush()

    def ask(self, method, args=None) -> dict:
        self.send("q", method, args)
        return self.read()

    def result(self, method, args=None):
        answer = self.ask(method, args)
        assert "result" in answer, answer
        return answer["result"]

    def error(self, method, args=None) -> dict:
        answer = self.ask(method, args)
        assert "error" in answer, answer
        return answer["error"]

    def close(self):
        """Close standard input as a stopping Manager does. Returns (exit code, remaining answers, stderr text)."""
        self.process.stdin.close()
        rest = [json.loads(line.decode("utf-8")) for line in self.process.stdout.read().splitlines() if line.strip()]
        problems = self.process.stderr.read().decode("utf-8", "replace")
        code = self.process.wait(timeout=30)
        self.process.stdout.close()
        self.process.stderr.close()
        return code, rest, problems


class HelperCase(unittest.TestCase):
    def setUp(self):
        self.tmp = support.scratch()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / "Корень с пробелом" / "Telegram"
        self.data = self.root / "data"
        self.started = []

    def account(self, alias="personal"):
        Vault(self.data).save_account(alias, dict(support.FAKE_ACCOUNT))

    def start(self, world=None, script=FAKE) -> Helper:
        helper = Helper(self.root, world, script)
        self.started.append(helper)
        self.addCleanup(self.stop, helper)
        return helper

    def stop(self, helper):
        if helper.process.poll() is None:
            helper.process.kill()
            helper.process.wait()
        for stream in (helper.process.stdin, helper.process.stdout, helper.process.stderr):
            stream.close()

    def status(self) -> dict:
        done = subprocess.run([sys.executable, "-X", "utf8", "-B", REAL, "--root", str(self.root), "--status"],
                              capture_output=True, timeout=60)
        self.assertEqual((done.returncode, done.stderr), (0, b""))
        return json.loads(done.stdout.decode("utf-8"))


class ProtocolTest(HelperCase):
    def test_ready_then_answers_and_a_clean_exit_when_input_closes(self):
        self.account()
        helper = self.start()
        self.assertEqual(helper.read(), {"event": "ready", "protocol": 1, "version": "1.0.0",
                                         "accounts": [{"account": "personal", "ownerId": 1001}]})
        self.assertEqual(helper.result("health"), {"version": "1.0.0", "protocol": 1, "accounts": [{"account": "personal", "ownerId": 1001}]})
        connected = helper.result("health", {"connect": True})
        self.assertEqual({key: connected[key] for key in ("authorized", "account", "ownerId", "name", "username")},
                         {"authorized": True, "account": "personal", "ownerId": 1001, "name": "Test Owner", "username": "test_owner"})
        listed = helper.result("tools")
        self.assertEqual(len(listed["tools"]), 20)
        self.assertTrue(listed["guide"])
        self.assertEqual(helper.result("call", {"tool": "describe_api", "args": {"query": "messages.GetHistoryRequest"}})["total"], 1)
        code, rest, problems = helper.close()
        self.assertEqual((code, rest, problems), (0, [], ""))
        self.assertTrue(all(line.startswith(b"{") and line.endswith(b"}\n") for line in helper.lines))

    def test_bad_requests_are_answered_and_do_not_stop_the_helper(self):
        helper = self.start()
        helper.read()
        self.assertEqual(helper.error("no.such.method")["code"], "unknown-method")
        self.assertEqual(helper.error("program.unknown")["code"], "unknown-method")
        helper.raw(b"this is not json")
        self.assertEqual(helper.read(), {"id": None, "error": {"code": "invalid", "message": "Строка запроса — не JSON-объект."}})
        helper.raw(b"[1, 2]")
        self.assertEqual(helper.read()["error"]["code"], "invalid")
        helper.raw(json.dumps({"id": 7, "method": "health", "args": [1]}).encode())
        self.assertEqual((lambda answer: (answer["id"], answer["error"]["code"]))(helper.read()), (7, "invalid"))
        helper.raw(json.dumps({"id": 8}).encode())
        self.assertEqual(helper.read()["error"]["code"], "invalid")
        self.assertEqual(helper.error("call", {"tool": "read_messages", "args": {"chat": "me", "extra": 1}})["code"], "invalid")
        self.assertEqual(helper.error("call", {"tool": "nope"})["code"], "invalid")
        helper.raw(b"")                                              # an empty line is not a request
        helper.raw(b'{"id": 9, "method": "health", "args": {"pad": "' + b"x" * (1024 * 1024 + 10) + b'"}}')
        self.assertEqual(helper.read(), {"id": None, "error": {"code": "invalid", "message": "Запрос длиннее 1 МиБ."}})
        self.assertEqual(helper.result("health")["protocol"], 1)     # still serving after the oversized line
        self.assertEqual(helper.close()[0], 0)

    def test_without_a_login_the_account_operations_say_so(self):
        helper = self.start()
        helper.read()
        state = helper.result("health", {"connect": True})
        self.assertEqual((state["authorized"], state["account"]), (False, None))
        self.assertIn("Connect.cmd", state["reason"])
        self.assertEqual(helper.error("program.folders")["code"], "not-authorized")
        self.assertEqual(helper.error("call", {"tool": "read_messages", "args": {"chat": "me"}})["code"], "not-authorized")
        self.assertEqual(helper.result("call", {"tool": "list_accounts"}), {"accounts": []})
        helper.close()

    def test_a_revoked_session_is_reported_as_not_authorized_not_as_a_failure(self):
        self.account()
        helper = self.start({"authorized": False})
        helper.read()
        state = helper.result("health", {"connect": True})
        self.assertEqual((state["authorized"], state["account"]), (False, "personal"))
        helper.close()

    def test_two_accounts_need_a_name(self):
        self.account("personal")
        self.account("work")
        helper = self.start()
        helper.read()
        error = helper.error("health", {"connect": True})
        self.assertEqual((error["code"], error["candidates"]), ("ambiguous", ["personal", "work"]))
        self.assertTrue(helper.result("health", {"connect": True, "account": "work"})["authorized"])
        helper.close()

    def test_the_ready_made_operations_work_end_to_end(self):
        self.account()
        helper = self.start({"groups": [{"title": "Other"}], "folders": [{"id": 2, "title": "ИИ", "include": [0]}, {"id": 3, "title": "ИИ"}]})
        helper.read()
        bot = {"botUsername": "test_agents_bot", "botId": 7001}
        made = helper.result("program.provision", {"title": "Проект · Чат", "marker": "Agents Chat binding: c1", **bot})
        self.assertEqual((made["title"], made["created"]), ("Проект · Чат", True))
        again = helper.result("program.provision", {"title": "X", "marker": "Agents Chat binding: c1", "retry": True, **bot})
        self.assertEqual((again["peerId"], again["created"]), (made["peerId"], False))
        self.assertEqual(helper.error("program.provision", {"title": "X", "marker": "m", "botUsername": "test_agents_bot", "botId": 1})["code"], "refused")
        self.assertEqual(helper.result("program.folders")["folders"][0], {"id": 2, "title": "ИИ", "kind": "custom"})
        unclear = helper.error("program.folder", {"peerId": made["peerId"], "action": "add", "folderName": "ИИ"})
        self.assertEqual((unclear["code"], [item["id"] for item in unclear["candidates"]]), ("ambiguous", [2, 3]))
        placed = helper.result("program.folder", {"peerId": made["peerId"], "action": "add", "folderId": 2})
        self.assertEqual(placed, {"folderId": 2, "title": "ИИ", "changed": True, "created": False})
        fresh = helper.result("program.folder", {"peerId": made["peerId"], "action": "add", "folderName": "Новая", "create": True})
        self.assertEqual((fresh["folderId"], fresh["created"]), (4, True))
        self.assertEqual(helper.error("program.folder", {"peerId": "x", "action": "add", "folderId": 2})["code"], "invalid")
        self.assertEqual(helper.error("program.folder", {"action": "add", "folderId": 2})["code"], "invalid")
        self.assertEqual(helper.result("program.start", bot), {"sent": True})
        self.assertEqual(helper.error("program.delete", {"peerId": made["peerId"], "marker": "another"})["code"], "refused")
        self.assertEqual(helper.result("program.delete", {"peerId": made["peerId"], "marker": "Agents Chat binding: c1"}), {"deleted": True})
        self.assertEqual(helper.close()[2], "")

    def test_an_unexpected_failure_shows_its_type_only(self):
        self.account()
        helper = self.start({"crash": "GetDialogFiltersRequest"})
        helper.read()
        error = helper.error("program.folders")
        self.assertEqual(error, {"code": "internal", "message": "Внутренняя ошибка помощника: RuntimeError."})
        code, _, problems = helper.close()
        self.assertEqual(code, 0)
        self.assertIn("internal program.folders RuntimeError", problems)
        self.assertNotIn("secret", problems + b"".join(helper.lines).decode("utf-8"))

    def test_answers_come_as_they_finish_and_closing_input_cancels_what_still_runs(self):
        self.account()
        helper = self.start({"hold": True})
        helper.read()
        helper.send("slow", "health", {"connect": True})             # waits for ever in the fake
        helper.send("fast", "health")
        self.assertEqual(helper.read()["id"], "fast")
        began = time.monotonic()
        code, rest, _ = helper.close()
        self.assertEqual(code, 0)
        self.assertEqual([(item["id"], item["error"]["code"], item["error"]["unknownOutcome"]) for item in rest], [("slow", "internal", True)])
        self.assertLess(time.monotonic() - began, 20)


class OwnershipTest(HelperCase):
    def test_a_second_helper_is_refused_while_the_first_lives(self):
        first = self.start()
        first.read()
        self.assertEqual(self.status()["lock"], "helper")
        second = self.start()
        self.assertEqual(second.read(), {"event": "fatal", "code": "locked", "holder": "helper"})
        self.assertEqual(second.close()[0], 3)
        self.assertEqual(first.result("health")["protocol"], 1)      # the first one is not disturbed
        first.close()
        self.assertEqual(self.status()["lock"], "free")
        third = self.start()
        self.assertEqual(third.read()["event"], "ready")
        third.close()

    def test_a_killed_helper_frees_the_account_for_the_next_one(self):
        first = self.start()
        first.read()
        first.process.kill()
        first.process.wait()
        second = self.start()
        self.assertEqual(second.read()["event"], "ready")
        second.close()

    def test_an_open_login_window_keeps_the_helper_out(self):
        window = RootLock(self.data, "login")
        self.assertTrue(window.acquire())
        write_setup(self.data, "login")
        state = self.status()
        self.assertEqual((state["lock"], state["setup"]["state"]), ("login", "login"))
        helper = self.start()
        self.assertEqual(helper.read(), {"event": "fatal", "code": "locked", "holder": "login"})
        self.assertEqual(helper.close()[0], 3)
        window.release()
        # The window died without tidying up: the marker is a leftover and goes away.
        self.assertEqual(self.status(), {"lock": "free", "setup": None, "version": "1.0.0", "protocol": 1, "accounts": []})
        self.assertIsNone(read_setup(self.data))

    def test_status_lists_accounts_without_connecting(self):
        self.account()
        self.assertEqual(self.status()["accounts"], ["personal"])           # no identifier of the owner here

    def test_temporary_files_and_results_stay_under_the_root(self):
        self.account()
        helper = self.start()
        helper.read()
        job = helper.result("call", {"tool": "export_history", "args": {"chat": "me"}})
        self.assertEqual(job["status"], "queued")
        helper.close()
        self.assertTrue((self.root / "cache" / "tmp").is_dir())


if __name__ == "__main__":
    unittest.main()
