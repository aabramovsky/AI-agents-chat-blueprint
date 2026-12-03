"""The shared account connection: one client per account, fixed error codes, jobs."""
import asyncio
import json
import unittest
from datetime import datetime, timezone
from pathlib import Path

import support
import core
import fake_telegram
from fake_telegram import world
from telethon import errors, types
from vault import Vault


class ControlCase(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = support.scratch()
        self.addCleanup(self.tmp.cleanup)
        world.reset()
        self.saved_factory = core.CLIENT_FACTORY
        core.CLIENT_FACTORY = fake_telegram.FakeClient
        self.addCleanup(setattr, core, "CLIENT_FACTORY", self.saved_factory)
        self.vault = Vault(Path(self.tmp.name) / "data")
        self.control = core.Control(self.vault, Path(self.tmp.name) / "data" / "results")
        self.addAsyncCleanup(self.control.close)

    def add_account(self, alias="personal"):
        self.vault.save_account(alias, dict(support.FAKE_ACCOUNT))

    async def code_of(self, awaitable):
        with self.assertRaises(core.HelperError) as caught:
            await awaitable
        return caught.exception


class AccountTest(ControlCase):
    async def test_one_client_per_account_made_once_with_no_silent_retries(self):
        self.add_account("one")
        self.add_account("two")
        async with self.control.account("one") as one:
            pass
        async with self.control.account("two") as two:
            pass
        async with self.control.account("one") as again:
            self.assertIs(again, one)
        self.assertIsNot(one, two)
        self.assertEqual(len(world.clients), 2)
        self.assertEqual(one.options["request_retries"], 0)
        self.assertEqual(one.options["flood_sleep_threshold"], 0)
        self.assertFalse(one.options["receive_updates"])
        self.assertTrue(one.options["device_model"].startswith("Agents Chat"))

    async def test_the_only_account_is_chosen_when_none_is_named(self):
        self.assertEqual((await self.code_of(self.enter(""))).code, "not-authorized")
        self.add_account("personal")
        self.assertEqual(self.control.resolve_alias(""), "personal")
        self.add_account("work")
        error = await self.code_of(self.enter(""))
        self.assertEqual((error.code, error.extra["candidates"]), ("ambiguous", ["personal", "work"]))
        self.assertEqual((await self.code_of(self.enter("../x"))).code, "invalid")

    async def enter(self, account):
        async with self.control.account(account):
            pass

    async def test_flood_wait_is_reported_with_its_seconds_and_not_retried(self):
        self.add_account()

        async def flood():
            async with self.control.account() as client:
                raise errors.FloodWaitError(request=None, capture=37)

        error = await self.code_of(flood())
        self.assertEqual((error.code, error.extra["retryAfter"]), ("flood", 37))
        self.assertEqual(len(world.clients), 1)

    async def test_failures_get_fixed_codes(self):
        self.add_account()

        async def fail(exception):
            async with self.control.account():
                raise exception

        rejected = await self.code_of(fail(errors.ChatAdminRequiredError(request=None)))
        self.assertEqual((rejected.code, rejected.extra["name"]), ("telegram", "ChatAdminRequiredError"))
        lost = await self.code_of(fail(ConnectionResetError()))
        self.assertEqual((lost.code, lost.extra["unknownOutcome"]), ("network", True))
        self.assertEqual((await self.code_of(fail(asyncio.TimeoutError()))).code, "network")
        self.assertEqual((await self.code_of(fail(FileExistsError()))).code, "invalid")

    async def test_a_revoked_session_is_dropped_and_asks_for_a_new_login(self):
        self.add_account()

        async def revoked():
            async with self.control.account():
                raise errors.AuthKeyUnregisteredError(request=None)

        self.assertEqual((await self.code_of(revoked())).code, "not-authorized")
        self.assertEqual(self.control.clients, {})
        world.authorized = False
        self.assertEqual((await self.code_of(self.enter(""))).code, "not-authorized")
        self.assertFalse(world.clients[-1].connected)

    async def test_an_unreadable_record_asks_for_a_new_login(self):
        self.add_account()
        path = self.vault.path("account-personal")
        path.write_bytes(b"not a protected blob")
        self.assertEqual((await self.code_of(self.enter(""))).code, "not-authorized")
        self.vault.save_account("personal", {**support.FAKE_ACCOUNT, "session": "not-a-session"})
        self.saved_factory, core.CLIENT_FACTORY = core.CLIENT_FACTORY, self.saved_factory     # the real session parser
        try:
            self.assertEqual((await self.code_of(self.enter(""))).code, "not-authorized")
        finally:
            self.saved_factory, core.CLIENT_FACTORY = core.CLIENT_FACTORY, self.saved_factory

    async def test_a_new_login_replaces_the_client(self):
        self.add_account()
        async with self.control.account() as first:
            pass
        import os
        path = self.vault.path("account-personal")
        os.utime(path, ns=(path.stat().st_atime_ns, path.stat().st_mtime_ns + 5_000_000_000))
        async with self.control.account() as second:
            self.assertIsNot(second, first)
        self.assertFalse(first.connected)

    async def test_operations_of_one_account_run_side_by_side(self):
        self.add_account()
        inside = asyncio.Event()
        release = asyncio.Event()

        async def slow():
            async with self.control.account():
                inside.set()
                await release.wait()

        task = asyncio.create_task(slow())
        await inside.wait()
        try:
            await asyncio.wait_for(self.enter(""), 5)       # would wait for ever if the first one held the account
        finally:
            release.set()
            await task

    async def test_peer_lookup_falls_back_to_the_dialog_list(self):
        self.add_account()
        group = world.add_group("Team")
        async with self.control.account() as client:
            peer = await self.control.peer(client, str(-1000000000000 - group.id))
            self.assertEqual(peer.channel_id, group.id)
            self.assertEqual((await self.code_of(self.control.peer(client, -100123))).code, "not-found")
            self.assertEqual((await self.code_of(self.control.peer(client, "nobody_here"))).code, "not-found")


class JobTest(ControlCase):
    async def test_jobs_complete_fail_and_cancel_without_false_success(self):
        async def complete(state):
            state["messages"] = 2
            return {"ok": True}

        async def fail(state):
            raise core.HelperError("flood", "wait", retryAfter=5)

        async def crash(state):
            raise RuntimeError("secret text that must not leave")

        async def wait(state):
            await asyncio.Event().wait()

        ids = [self.control.start_job("test", "personal", work)["job_id"] for work in (complete, fail, crash, wait)]
        await asyncio.sleep(0.01)
        jobs = self.control.jobs
        self.assertEqual(jobs[ids[0]]["status"], "completed")
        self.assertEqual((jobs[ids[1]]["status"], jobs[ids[1]]["code"]), ("failed", "flood"))
        self.assertEqual((jobs[ids[2]]["status"], jobs[ids[2]]["error"]), ("failed", "RuntimeError"))
        await self.control.close()
        self.assertEqual(jobs[ids[3]]["status"], "cancelled")
        self.assertEqual(self.control.tasks, {})

    async def test_no_more_than_eight_jobs_at_once(self):
        async def wait(state):
            await asyncio.Event().wait()

        for _ in range(8):
            self.control.start_job("test", "personal", wait)
        with self.assertRaises(core.HelperError) as caught:
            self.control.start_job("test", "personal", wait)
        self.assertEqual(caught.exception.code, "busy")


class ValueTest(unittest.TestCase):
    def test_messages_become_plain_json(self):
        now = datetime.now(timezone.utc)
        message = types.Message(id=5, peer_id=types.PeerUser(20), message="Привет", date=now)
        value = core.message_value(message)
        self.assertEqual((value["text"], value["chat_id"], value["action"]), ("Привет", 20, None))
        service = types.MessageService(id=6, peer_id=types.PeerChat(7), date=now, action=types.MessageActionPinMessage())
        self.assertEqual(core.message_value(service)["action"]["_"], "MessageActionPinMessage")
        self.assertIsNone(core.message_value(None))
        json.dumps(value)
        self.assertEqual(core.json_value({"a": (b"\x01", now)}), {"a": [{"$bytes": "AQ=="}, now.isoformat()]})

    def test_the_device_name_names_the_program(self):
        identity = core.client_identity()
        self.assertTrue(identity["device_model"].startswith("Agents Chat"))
        self.assertTrue(identity["app_version"])


if __name__ == "__main__":
    unittest.main()
