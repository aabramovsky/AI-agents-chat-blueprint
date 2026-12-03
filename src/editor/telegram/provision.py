"""Narrow optional helper; uses the owner's existing Telegram Control installation.

Input on stdin contains no credentials. The connected session stays in its vault.
The stable marker permits recovery after a lost create/admin response.
"""
import argparse
import asyncio
import json
import sys
from pathlib import Path


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--connector', required=True)
    args = parser.parse_args()
    sys.path.insert(0, str(Path(args.connector).resolve() / 'scripts'))
    from telegram_control import Control
    from telethon import functions, types, utils

    request = json.load(sys.stdin)
    title = str(request['title'])[:120]
    marker = 'Agents Chat binding: ' + str(request['chatId'])
    control = Control()
    try:
        async with control.account(request['account']) as client:
            bot = await client.get_entity(request['botUsername'])
            if not getattr(bot, 'bot', False) or str(bot.id) != str(request['botId']):
                raise ValueError('Bot identity mismatch')
            group = None
            # On recovery the stable marker survives renaming of a project, chat or group.
            # Read only owned forum metadata, never the messages of other dialogs.
            # Also search on a fresh binding: an earlier unmap can leave a created group behind.
            async for dialog in client.iter_dialogs():
                item = dialog.entity
                if not isinstance(item, types.Channel) or not getattr(item, 'creator', False) or not getattr(item, 'forum', False):
                    continue
                full = await client(functions.channels.GetFullChannelRequest(item))
                if full.full_chat.about == marker:
                    group = item
                    break
            if group is None:
                created = await client(functions.channels.CreateChannelRequest(title=title, about=marker, megagroup=True, forum=True))
                group = next(item for item in created.chats if isinstance(item, types.Channel))
            if not getattr(group, 'forum', False):
                raise ValueError('Existing binding is not a forum')
            try:
                await client(functions.channels.InviteToChannelRequest(group, [bot]))
            except Exception as error:
                if type(error).__name__ != 'UserAlreadyParticipantError':
                    raise
            await client(functions.channels.EditAdminRequest(group, bot, types.ChatAdminRights(manage_topics=True), 'Agents Chat'))
            return {'telegramChatId': utils.get_peer_id(group), 'title': group.title}
    finally:
        await control.close()


if __name__ == '__main__':
    try:
        print(json.dumps(asyncio.run(main()), ensure_ascii=False))
    except Exception as error:
        # The connector's known errors are scrubbed. Avoid arbitrary exception text.
        name = type(error).__name__
        print(json.dumps({'error': 'Telegram helper: ' + name + '. Проверьте вход аккаунта, права и существование группы; создание могло завершиться.'}, ensure_ascii=False))
        sys.exit(1)
