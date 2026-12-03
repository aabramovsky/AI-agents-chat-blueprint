"""The personal-account helper's identity and recovery contract, without Telegram."""
import asyncio
import importlib.util
import io
import json
from pathlib import Path
import sys
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('provision', Path(__file__).parents[2] / 'src/editor/telegram/provision.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class Channel:
    def __init__(self, title, creator=True, forum=True):
        self.title, self.creator, self.forum = title, creator, forum

def request(name):
    return lambda *args, **kwargs: NS(kind=name, args=args, kwargs=kwargs)

class HelperTest(unittest.IsolatedAsyncioTestCase):
    async def run_helper(self, existing, retry):
        calls = []
        class Client:
            async def __aenter__(self): return self
            async def __aexit__(self, *args): pass
            async def get_entity(self, username): return NS(bot=True, id=123)
            async def iter_dialogs(self):
                yield NS(entity=Channel('Чужая группа', creator=False))
                yield NS(entity=Channel('Обычный канал', forum=False))
                if existing: yield NS(entity=Channel('Переименовано вручную'))
            async def __call__(self, operation):
                calls.append(operation)
                if operation.kind == 'GetFullChannelRequest': return NS(full_chat=NS(about='Agents Chat binding: chat-test'))
                if operation.kind == 'CreateChannelRequest': return NS(chats=[Channel(operation.kwargs['title'])])
        class Control:
            def account(self, alias): return Client()
            async def close(self): pass
        channels = NS(**{name: request(name) for name in ['GetFullChannelRequest', 'CreateChannelRequest', 'InviteToChannelRequest', 'EditAdminRequest']})
        telegram = NS(functions=NS(channels=channels), types=NS(Channel=Channel, ChatAdminRights=lambda **kw: kw), utils=NS(get_peer_id=lambda group: -100123))
        data = {'account': 'test', 'title': 'Новое имя чата', 'chatId': 'chat-test', 'botUsername': 'test_bot', 'botId': 123, 'retry': retry}
        with patch.dict(sys.modules, {'telegram_control': NS(Control=Control), 'telethon': telegram}), patch.object(sys, 'argv', ['helper', '--connector', str(Path(__file__).parent)]), patch.object(sys, 'stdin', io.StringIO(json.dumps(data))):
            result = await module.main()
        self.assertEqual(result['telegramChatId'], -100123)
        return calls

    async def test_renamed_group_is_reused_even_after_unmap_forgot_the_attempt(self):
        for retry in [False, True]:
            calls = await self.run_helper(True, retry)
            self.assertNotIn('CreateChannelRequest', [c.kind for c in calls])
            self.assertEqual(sum(c.kind == 'GetFullChannelRequest' for c in calls), 1)

    async def test_first_group_is_created_with_stable_marker_and_only_topic_permission(self):
        calls = await self.run_helper(False, False)
        made = next(c for c in calls if c.kind == 'CreateChannelRequest')
        self.assertEqual(made.kwargs['about'], 'Agents Chat binding: chat-test')
        self.assertTrue(made.kwargs['forum'])
        rights = next(c for c in calls if c.kind == 'EditAdminRequest').args[2]
        self.assertEqual(rights, {'manage_topics': True})

if __name__ == '__main__': unittest.main()
