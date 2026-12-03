"""The general account tools: their list, argument checks and the guards against wrong targets."""
import contextlib
import json
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import support
import core
import tools
from telethon import types


class FakeControl:
    """Hands every tool the same prepared client; no vault and no network."""
    def __init__(self, client, results):
        self.client = client
        self.results = Path(results)
        self.peer = AsyncMock(return_value=types.InputPeerUser(20, 50))
        self.jobs, self.tasks = {}, {}
        self.vault = SimpleNamespace(accounts=lambda: [])
        self.asked = []

    @contextlib.asynccontextmanager
    async def account(self, account=""):
        self.asked.append(account)
        yield self.client

    def start_job(self, kind, account, work):
        self.jobs["job"] = {"job_id": "job", "kind": kind, "status": "queued", "work": None}
        self.started = work
        return {"job_id": "job", "kind": kind, "status": "queued"}


class ToolsCase(unittest.IsolatedAsyncioTestCase):
    def use(self, client):
        self.tmp = support.scratch()
        self.addCleanup(self.tmp.cleanup)
        self.control = FakeControl(client, Path(self.tmp.name) / "results")
        tools.bind(self.control)
        self.addCleanup(tools.bind, None)
        return self.control

    async def refused(self, name, arguments):
        with self.assertRaises(core.HelperError) as caught:
            await tools.call(name, arguments)
        return caught.exception


def message(number, chat=20, text=None):
    return types.Message(id=number, peer_id=types.PeerUser(chat), message=text or str(number), date=datetime.now(timezone.utc))


class ListTest(ToolsCase):
    def test_every_tool_is_listed_with_its_kind_and_parameters(self):
        listed = {item["name"]: item for item in tools.describe()}
        self.assertEqual(len(listed), 20)
        self.assertEqual(listed["read_messages"]["kind"], "read")
        self.assertEqual(listed["send_message"]["kind"], "write")
        self.assertEqual(listed["export_history"]["kind"], "local")
        self.assertEqual(listed["read_messages"]["parameters"]["chat"], {"type": "str", "required": True})
        self.assertEqual(listed["read_messages"]["parameters"]["account"], {"type": "str", "required": False, "default": ""})
        self.assertNotIn("account", listed["describe_api"]["parameters"])
        self.assertTrue(all(item["description"] for item in listed.values()))
        json.dumps(tools.describe())
        self.assertIn("dry_run", tools.GUIDE)

    async def test_arguments_are_checked_before_anything_runs(self):
        control = self.use(SimpleNamespace())
        self.assertEqual((await self.refused("no_such_tool", {})).code, "invalid")
        self.assertIn("chat", (await self.refused("read_messages", {})).message)
        self.assertIn("extra", (await self.refused("read_messages", {"chat": "me", "extra": 1})).message)
        self.assertIn("limit", (await self.refused("read_messages", {"chat": "me", "limit": "5"})).message)
        self.assertIn("limit", (await self.refused("read_messages", {"chat": "me", "limit": True})).message)
        self.assertEqual((await self.refused("get_messages", {"chat": "me", "message_ids": [1, "2"]})).code, "invalid")
        self.assertEqual((await self.refused("read_messages", [])).code, "invalid")
        self.assertEqual((await self.refused("read_messages", {"chat": "me", "limit": 101})).code, "invalid")
        self.assertEqual(control.asked, [])


class ApiTest(ToolsCase):
    async def test_json_becomes_a_real_request(self):
        control = self.use(SimpleNamespace())
        decoded = await tools.decode(None, {"peer": {"$peer": "friend"}, "msg_id": 9,
                                            "reaction": [{"_": "ReactionEmoji", "emoticon": "👍"}]})
        request = tools.REQUESTS["messages.SendReactionRequest"](**decoded)
        self.assertTrue(bytes(request))
        self.assertEqual((request.peer.user_id, request.reaction[0].emoticon), (20, "👍"))
        self.assertEqual(await tools.decode(None, {"$bytes": "AQID"}), b"\x01\x02\x03")
        self.assertIsNotNone((await tools.decode(None, {"$date": "2026-09-28T00:00:00Z"})).tzinfo)
        with self.assertRaises(core.HelperError):
            await tools.decode(None, {"_": "os.system", "command": "invalid"})
        self.assertEqual(control.peer.await_count, 1)

    async def test_methods_and_types_can_be_looked_up(self):
        self.use(SimpleNamespace())
        found = await tools.call("describe_api", {"query": "messages.GetHistoryRequest"})
        self.assertEqual(found["total"], 1)
        self.assertIn("offset_id", found["items"][0]["signature"])
        self.assertEqual((await tools.call("describe_api", {"limit": 2}))["next_offset"], 2)
        self.assertEqual((await tools.call("describe_api", {"query": "ReactionEmoji", "kind": "type"}))["total"], 1)
        self.assertGreater(len(tools.REQUESTS), 500)

    async def test_a_raw_call_is_a_dry_run_unless_told_and_never_touches_login(self):
        client = AsyncMock(return_value=types.messages.AffectedMessages(pts=1, pts_count=1))
        self.use(client)
        result = await tools.call("invoke_api", {"method": "messages.DeleteMessagesRequest", "arguments": {"id": [1], "revoke": True}})
        self.assertIs(result["dry_run"], True)
        client.assert_not_awaited()
        refused = await self.refused("invoke_api", {"method": "auth.LogOutRequest", "arguments": {}, "dry_run": False})
        self.assertEqual(refused.code, "refused")
        self.assertEqual((await self.refused("invoke_api", {"method": "__import__", "arguments": {}, "dry_run": False})).code, "invalid")
        wrong = await self.refused("invoke_api", {"method": "messages.DeleteMessagesRequest", "arguments": {"nope": 1}})
        self.assertEqual(wrong.code, "invalid")
        client.assert_not_awaited()
        await tools.call("invoke_api", {"method": "messages.DeleteMessagesRequest", "arguments": {"id": [1]}, "dry_run": False})
        client.assert_awaited_once()


class GuardTest(ToolsCase):
    async def test_a_message_of_another_chat_is_not_deleted_edited_or_forwarded(self):
        client = SimpleNamespace(get_entity=AsyncMock(return_value=types.User(20)),
                                 get_messages=AsyncMock(return_value=[message(7, chat=99, text="Other chat")]),
                                 delete_messages=AsyncMock(), edit_message=AsyncMock(), forward_messages=AsyncMock())
        self.use(client)
        for name, arguments in [("delete_messages", {"chat": "20", "message_ids": [7]}),
                                ("edit_message", {"chat": "20", "message_id": 7, "text": "change"}),
                                ("forward_messages", {"source_chat": "20", "target_chat": "30", "message_ids": [7]})]:
            self.assertEqual((await self.refused(name, arguments)).code, "refused", name)
        self.assertEqual((await tools.call("get_messages", {"chat": "20", "message_ids": [7]}))["messages"], [None])
        client.delete_messages.assert_not_awaited()
        client.edit_message.assert_not_awaited()
        client.forward_messages.assert_not_awaited()

    async def test_reading_pages_history_and_does_not_mark_it_read(self):
        client = SimpleNamespace(get_messages=AsyncMock(return_value=[message(9), message(8), message(7)]),
                                 send_read_acknowledge=AsyncMock())
        control = self.use(client)
        result = await tools.call("read_messages", {"chat": "20", "limit": 2, "account": "work"})
        self.assertEqual([item["id"] for item in result["messages"]], [9, 8])
        self.assertEqual(result["next_before_id"], 8)
        self.assertEqual(control.asked, ["work"])
        client.send_read_acknowledge.assert_not_awaited()

    async def test_a_name_the_library_cannot_resolve_is_an_argument_error(self):
        client = SimpleNamespace(send_message=AsyncMock(side_effect=ValueError("No user has \"nobody\" as username")))
        self.use(client)
        error = await self.refused("send_message", {"chat": "nobody", "text": "hi"})
        self.assertEqual(error.code, "invalid")
        self.assertIn("nobody", error.message)

    async def test_a_big_answer_goes_to_a_file_under_results(self):
        many = [message(number, text="x" * 4000) for number in range(100, 0, -1)]
        control = self.use(SimpleNamespace(get_messages=AsyncMock(return_value=many)))
        result = await tools.call("read_messages", {"chat": "20", "limit": 99})
        saved = Path(result["saved_to"])
        self.assertEqual(saved.parent, control.results)
        self.assertEqual(result["tool"], "read_messages")
        self.assertEqual(len(json.loads(saved.read_text(encoding="utf-8"))["messages"]), 99)

    async def test_files_default_to_the_component_folder_and_need_absolute_paths(self):
        control = self.use(SimpleNamespace())
        self.assertEqual((await self.refused("download_media", {"chat": "20", "message_id": 1, "destination_directory": "relative"})).code, "invalid")
        self.assertEqual((await self.refused("send_file", {"chat": "20", "local_path": "relative.txt"})).code, "invalid")
        self.assertEqual((await self.refused("export_history", {"chat": "20", "max_messages": -1})).code, "invalid")
        started = await tools.call("export_history", {"chat": "20"})
        self.assertEqual(started["status"], "queued")

        async def history(peer, **options):
            for item in (message(1), message(2)):
                yield item

        control.client = SimpleNamespace(iter_messages=history)
        state = {"job_id": "abc"}
        result = await control.started(state)
        self.assertEqual(Path(result["path"]).parent, control.results / "exports")
        self.assertEqual((result["messages"], result["last_message_id"]), (2, 2))

    async def test_jobs_can_be_asked_about_and_unknown_ones_are_not_found(self):
        self.use(SimpleNamespace())
        self.assertEqual((await self.refused("get_job", {"job_id": "nope"})).code, "not-found")
        self.assertEqual((await self.refused("cancel_job", {"job_id": "nope"})).code, "not-found")
        self.assertEqual(await tools.call("get_job", {}), {"jobs": []})


if __name__ == "__main__":
    unittest.main()
