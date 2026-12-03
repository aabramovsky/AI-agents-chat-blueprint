"""The ready-made operations: the forum group of a chat, the owner's folder, the bot."""
import asyncio
import unittest
from pathlib import Path

import support
import core
import fake_telegram
import program
from fake_telegram import world
from telethon import errors, types, utils
from vault import Vault

MARKER = "Agents Chat binding: chat-1"
BOT = ("test_agents_bot", 7001)


class ProgramCase(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = support.scratch()
        self.addCleanup(self.tmp.cleanup)
        world.reset()
        saved = core.CLIENT_FACTORY
        core.CLIENT_FACTORY = fake_telegram.FakeClient
        self.addCleanup(setattr, core, "CLIENT_FACTORY", saved)
        vault = Vault(Path(self.tmp.name) / "data")
        vault.save_account("personal", dict(support.FAKE_ACCOUNT))
        self.control = core.Control(vault, Path(self.tmp.name) / "results")
        self.addAsyncCleanup(self.control.close)
        self.client = await self.control._client("personal")

    async def refused(self, awaitable):
        with self.assertRaises(core.HelperError) as caught:
            await awaitable
        return caught.exception

    def peer_id(self, group):
        return utils.get_peer_id(group)


class ProvisionTest(ProgramCase):
    async def test_a_new_forum_group_gets_the_bot_as_topic_manager(self):
        result = await program.provision(self.client, "Project · Chat", *BOT, MARKER)
        record = next(iter(world.groups.values()))
        self.assertEqual(result, {"peerId": self.peer_id(record["channel"]), "title": "Project · Chat", "created": True})
        self.assertEqual(record["about"], MARKER)
        self.assertTrue(record["channel"].forum and record["channel"].megagroup)
        rights, rank = record["admins"][7001]
        self.assertTrue(rights.manage_topics)
        self.assertEqual(rank, "Agents Chat")
        self.assertEqual(record["members"], {7001})

    async def test_a_repeat_finds_the_group_by_its_marker_and_makes_no_second_one(self):
        first = await program.provision(self.client, "Project · Chat", *BOT, MARKER)
        next(iter(world.groups.values()))["channel"].title = "Renamed by the owner"
        again = await program.provision(self.client, "Another title", *BOT, MARKER, retry=True)
        self.assertEqual((again["peerId"], again["created"], again["title"]), (first["peerId"], False, "Renamed by the owner"))
        self.assertEqual(len(world.groups), 1)
        self.assertEqual(world.requests.count("CreateChannelRequest"), 1)

    async def test_only_owned_forums_with_the_exact_marker_are_taken(self):
        world.add_group("Foreign", about=MARKER, creator=False)
        world.add_group("Plain", about=MARKER, forum=False)
        world.add_group("Mine, other chat", about="Agents Chat binding: chat-2")
        result = await program.provision(self.client, "New", *BOT, MARKER)
        self.assertTrue(result["created"])
        self.assertEqual(len(world.groups), 4)

    async def test_a_wrong_bot_stops_everything_before_a_group_is_made(self):
        self.assertEqual((await self.refused(program.provision(self.client, "T", "test_agents_bot", 9999, MARKER))).code, "refused")
        self.assertEqual((await self.refused(program.provision(self.client, "T", "other_user", 7002, MARKER))).code, "refused")
        self.assertEqual((await self.refused(program.provision(self.client, "", *BOT, MARKER))).code, "invalid")
        self.assertEqual((await self.refused(program.provision(self.client, "T", *BOT, ""))).code, "invalid")
        self.assertEqual(world.groups, {})

    async def test_too_many_groups_in_the_account_is_a_limit(self):
        world.raise_on["CreateChannelRequest"] = errors.ChannelsTooMuchError(request=None)
        self.assertEqual((await self.refused(program.provision(self.client, "T", *BOT, MARKER))).code, "limit")


class FolderTest(ProgramCase):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.team = world.add_group("Team")
        self.other = world.add_group("Other work")
        self.third = world.add_group("Third")
        self.target = self.peer_id(self.team)

    def included(self, folder_id):
        return {utils.get_peer_id(peer) for peer in world.folder(folder_id).include_peers}

    async def test_folders_are_listed_without_their_chats(self):
        world.add_folder(2, "ИИ", include=[world.peer(self.other)])
        world.add_folder(3, "Shared", include=[world.peer(self.third)], shared=True)
        self.assertEqual(await program.folders(self.client),
                         {"folders": [{"id": 2, "title": "ИИ", "kind": "custom"}, {"id": 3, "title": "Shared", "kind": "shared"}]})

    async def test_adding_keeps_the_other_chats_and_the_folder_settings(self):
        world.add_folder(2, "ИИ", include=[world.peer(self.other)], pinned=[world.peer(self.other)],
                         exclude=[world.peer(self.third)], bots=True, exclude_muted=True, emoticon="🤖", color=3)
        result = await program.folder(self.client, self.control, self.target, "add", folder_name="ии")
        self.assertEqual(result, {"folderId": 2, "title": "ИИ", "changed": True, "created": False})
        stored = world.folder(2)
        self.assertEqual(self.included(2), {self.peer_id(self.other), self.target})
        self.assertEqual([peer.channel_id for peer in stored.pinned_peers], [self.other.id])
        self.assertEqual([peer.channel_id for peer in stored.exclude_peers], [self.third.id])
        self.assertEqual((stored.bots, stored.exclude_muted, stored.emoticon, stored.color), (True, True, "🤖", 3))
        self.assertNotIn("peers", str(result))

    async def test_adding_twice_changes_nothing_and_writes_nothing(self):
        world.add_folder(2, "ИИ", include=[world.peer(self.team)])
        result = await program.folder(self.client, self.control, self.target, "add", folder_id=2)
        self.assertFalse(result["changed"])
        self.assertNotIn("UpdateDialogFilterRequest", world.requests)

    async def test_adding_lifts_only_the_targets_own_exclusion(self):
        world.add_folder(2, "ИИ", include=[world.peer(self.other)], exclude=[world.peer(self.team), world.peer(self.third)])
        await program.folder(self.client, self.control, self.target, "add", folder_id=2)
        self.assertEqual([peer.channel_id for peer in world.folder(2).exclude_peers], [self.third.id])
        self.assertIn(self.target, self.included(2))

    async def test_a_missing_folder_is_made_only_when_asked(self):
        self.assertEqual((await self.refused(program.folder(self.client, self.control, self.target, "add", folder_name="ИИ"))).code, "not-found")
        world.add_folder(4, "Work", include=[world.peer(self.other)])
        result = await program.folder(self.client, self.control, self.target, "add", folder_name="ИИ", create=True)
        self.assertEqual(result, {"folderId": 5, "title": "ИИ", "changed": True, "created": True})
        self.assertEqual(self.included(5), {self.target})
        self.assertEqual(self.included(4), {self.peer_id(self.other)})
        self.assertEqual((await self.refused(program.folder(self.client, self.control, self.target, "add", folder_id=9, create=True))).code, "not-found")

    async def test_two_folders_with_one_name_are_not_guessed_between(self):
        world.add_folder(2, "ИИ", include=[world.peer(self.other)])
        world.add_folder(3, "ИИ", include=[world.peer(self.third)])
        error = await self.refused(program.folder(self.client, self.control, self.target, "add", folder_name="ИИ"))
        self.assertEqual((error.code, error.extra["candidates"]), ("ambiguous", [{"id": 2, "title": "ИИ"}, {"id": 3, "title": "ИИ"}]))
        self.assertNotIn("UpdateDialogFilterRequest", world.requests)
        await program.folder(self.client, self.control, self.target, "add", folder_id=3)
        self.assertIn(self.target, self.included(3))

    async def test_a_shared_folder_is_left_alone(self):
        world.add_folder(3, "Shared", include=[world.peer(self.third)], shared=True)
        self.assertEqual((await self.refused(program.folder(self.client, self.control, self.target, "add", folder_id=3))).code, "unsupported")
        self.assertNotIn("UpdateDialogFilterRequest", world.requests)

    async def test_removing_takes_out_only_the_target(self):
        world.add_folder(2, "ИИ", include=[world.peer(self.other), world.peer(self.team)], pinned=[world.peer(self.team)])
        result = await program.folder(self.client, self.control, self.target, "remove", folder_id=2)
        self.assertTrue(result["changed"])
        self.assertEqual(self.included(2), {self.peer_id(self.other)})
        self.assertEqual(world.folder(2).pinned_peers, [])
        again = await program.folder(self.client, self.control, self.target, "remove", folder_id=2)
        self.assertFalse(again["changed"])

    async def test_the_last_chat_is_not_removed_unless_the_folder_has_categories(self):
        world.add_folder(2, "ИИ", include=[world.peer(self.team)])
        self.assertEqual((await self.refused(program.folder(self.client, self.control, self.target, "remove", folder_id=2))).code, "refused")
        self.assertEqual(self.included(2), {self.target})
        world.add_folder(3, "Bots too", include=[world.peer(self.team)], bots=True)
        self.assertTrue((await program.folder(self.client, self.control, self.target, "remove", folder_id=3))["changed"])

    async def test_two_changes_of_one_folder_at_once_both_survive(self):
        world.add_folder(2, "ИИ", include=[world.peer(self.other)])
        first, second = self.target, self.peer_id(self.third)
        results = await asyncio.gather(program.folder(self.client, self.control, first, "add", folder_id=2),
                                       program.folder(self.client, self.control, second, "add", folder_id=2))
        self.assertEqual([item["changed"] for item in results], [True, True])
        self.assertEqual(self.included(2), {self.peer_id(self.other), first, second})

    async def test_two_requests_for_a_missing_folder_make_one_folder(self):
        first, second = self.target, self.peer_id(self.third)
        results = await asyncio.gather(program.folder(self.client, self.control, first, "add", folder_name="Новая", create=True),
                                       program.folder(self.client, self.control, second, "add", folder_name="Новая", create=True))
        self.assertEqual(sorted(item["created"] for item in results), [False, True])
        self.assertEqual(len(world.filters), 1)
        self.assertEqual(self.included(world.filters[0].id), {first, second})

    async def test_a_write_that_loses_other_chats_is_reported_not_hidden(self):
        world.add_folder(2, "ИИ", include=[world.peer(self.other)])
        world.lose_other_chats = True
        error = await self.refused(program.folder(self.client, self.control, self.target, "add", folder_id=2))
        self.assertEqual((error.code, error.extra["unknownOutcome"]), ("internal", True))

    async def test_telegram_limits_and_bad_arguments(self):
        world.add_folder(2, "ИИ", include=[world.peer(self.other)])
        world.raise_on["UpdateDialogFilterRequest"] = errors.RPCError(None, "FILTER_INCLUDE_TOO_MUCH", 400)
        self.assertEqual((await self.refused(program.folder(self.client, self.control, self.target, "add", folder_id=2))).code, "limit")
        self.assertEqual((await self.refused(program.folder(self.client, self.control, self.target, "move", folder_id=2))).code, "invalid")
        self.assertEqual((await self.refused(program.folder(self.client, self.control, self.target, "add"))).code, "invalid")
        self.assertEqual((await self.refused(program.folder(self.client, self.control, -100999, "add", folder_id=2))).code, "not-found")


class GroupAndBotTest(ProgramCase):
    async def test_only_our_own_marked_group_can_be_deleted(self):
        ours = world.add_group("Ours", about=MARKER)
        foreign = world.add_group("Foreign", about=MARKER, creator=False)
        unmarked = world.add_group("Unmarked", about="something else")
        self.assertEqual((await self.refused(program.delete(self.client, self.control, self.peer_id(foreign), MARKER))).code, "refused")
        self.assertEqual((await self.refused(program.delete(self.client, self.control, self.peer_id(unmarked), MARKER))).code, "refused")
        self.assertEqual((await self.refused(program.delete(self.client, self.control, self.peer_id(ours), ""))).code, "refused")
        self.assertEqual(len(world.groups), 3)
        self.assertEqual(await program.delete(self.client, self.control, self.peer_id(ours), MARKER), {"deleted": True})
        self.assertNotIn(ours.id, world.groups)

    async def test_start_goes_to_the_right_bot_only(self):
        self.assertEqual(await program.start_bot(self.client, *BOT), {"sent": True})
        self.assertEqual(world.sent, [(7001, "/start")])
        self.assertEqual((await self.refused(program.start_bot(self.client, "other_user", 7002))).code, "refused")
        self.assertEqual(len(world.sent), 1)


if __name__ == "__main__":
    unittest.main()
