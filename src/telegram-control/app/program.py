"""Ready-made operations for the chats of the program: a forum group, a dialog folder, the bot.

They are narrow on purpose. Each takes exactly the chat it works on, changes only that and returns
only what the caller needs: no message texts and no lists of the owner's other chats.

    await provision(client, title, bot_username, bot_id, marker)   -> {"peerId", "title", "created"}
    await folders(client)                                          -> {"folders": [{"id", "title", "kind"}]}
    await folder(client, control, peer_id, "add", folder_name="ИИ", create=True)
                                                                   -> {"folderId", "title", "changed", "created"}
    await delete(client, control, peer_id, marker)                 -> {"deleted": True}
    await start_bot(client, bot_username, bot_id)                  -> {"sent": True}
"""
from __future__ import annotations

from telethon import errors, functions, types, utils

from core import HelperError

RANK = "Agents Chat"
CATEGORY_FLAGS = ("contacts", "non_contacts", "groups", "broadcasts", "bots")


async def _bot(client, username, bot_id):
    bot = await client.get_entity(str(username))
    if not getattr(bot, "bot", False) or str(bot.id) != str(bot_id):
        raise HelperError("refused", "Под этим именем найден не тот бот. Проверьте бота программы.")
    return bot


async def provision(client, title, bot_username, bot_id, marker, retry=False) -> dict:
    """Make the forum group of one chat, or find the one made before, and let the bot manage its topics.

    The marker is stored as the group description. A repeat after a lost answer finds the group by
    it, whatever the group has been renamed to, and makes no second one. The search always runs,
    so `retry` changes nothing here; it is accepted because the caller knows whether it is a repeat.
    """
    title = str(title or "").strip()[:120]
    marker = str(marker or "")
    if not title or not marker or len(marker) > 255:
        raise HelperError("invalid", "Нужны название группы и метка длиной до 255 знаков.")
    bot = await _bot(client, bot_username, bot_id)
    group = None
    # Only forum groups owned by this account are looked at, and only their description is read.
    async for dialog in client.iter_dialogs():
        item = dialog.entity
        if not isinstance(item, types.Channel) or not getattr(item, "creator", False) or not getattr(item, "forum", False):
            continue
        full = await client(functions.channels.GetFullChannelRequest(item))
        if full.full_chat.about == marker:
            group = item
            break
    created = group is None
    if created:
        try:
            made = await client(functions.channels.CreateChannelRequest(title=title, about=marker, megagroup=True, forum=True))
        except errors.RPCError as error:
            if _limit(error):
                raise HelperError("limit", "Telegram не даёт создать ещё одну группу: в аккаунте их слишком много.") from None
            raise
        group = next(item for item in made.chats if isinstance(item, types.Channel))
    if not getattr(group, "forum", False):
        raise HelperError("refused", "Группа с этой меткой существует, но темы в ней выключены.")
    try:
        await client(functions.channels.InviteToChannelRequest(group, [bot]))
    except errors.UserAlreadyParticipantError:
        pass
    await client(functions.channels.EditAdminRequest(group, bot, types.ChatAdminRights(manage_topics=True), RANK))
    return {"peerId": utils.get_peer_id(group), "title": group.title, "created": created}


def _key(peer):
    try:
        return utils.get_peer_id(peer)
    except Exception:
        return type(peer).__name__


def _keys(peers) -> set:
    return {_key(peer) for peer in peers or []}


def _title(item) -> str:
    title = getattr(item, "title", "")
    return str(getattr(title, "text", title) or "")


async def _custom_folders(client) -> list:
    result = await client(functions.messages.GetDialogFiltersRequest())
    return [item for item in getattr(result, "filters", result)
            if isinstance(item, (types.DialogFilter, types.DialogFilterChatlist))]


async def folders(client) -> dict:
    """The owner's folders by id and name. kind: custom — an ordinary folder; shared — a shared one."""
    return {"folders": [{"id": item.id, "title": _title(item),
                         "kind": "shared" if isinstance(item, types.DialogFilterChatlist) else "custom"}
                        for item in await _custom_folders(client)]}


def _limit(error) -> bool:
    text = (str(getattr(error, "message", "")) + " " + type(error).__name__).upper()
    return "TOO_MUCH" in text or "TOOMUCH" in text


async def folder(client, control, peer_id, action, folder_id=None, folder_name=None, create=False) -> dict:
    """Put one chat into a folder or take it out, leaving everything else in the folder as it was.

    Telegram stores a folder as one object and replaces it whole on every write. So the current
    object is read, only the target chat is added or removed, the same object is written back and
    then read again to see that the other chats are still there. Our own folder operations of one
    account run one at a time, so two of them never overwrite each other. Somebody editing the
    same folder in another client between the read and the write can still lose that edit:
    Telegram offers no conditional write.
    """
    if action not in ("add", "remove"):
        raise HelperError("invalid", "action — add или remove.")
    peer = await control.peer(client, peer_id)
    async with control.exclusive(client):
        return await _change_folder(client, peer, action, folder_id, folder_name, create)


async def _change_folder(client, peer, action, folder_id, folder_name, create) -> dict:
    target = _key(peer)
    custom = await _custom_folders(client)
    if folder_id is not None:
        matches = [item for item in custom if item.id == folder_id]
    else:
        name = str(folder_name or "").strip()
        if not name:
            raise HelperError("invalid", "Укажите папку: folderId или folderName.")
        matches = [item for item in custom if _title(item).casefold() == name.casefold()]
    if len(matches) > 1:
        raise HelperError("ambiguous", "Папок с таким именем несколько: выберите по идентификатору.",
                          candidates=[{"id": item.id, "title": _title(item)} for item in matches])
    try:
        if not matches:
            if action == "remove" or not create or folder_id is not None:
                raise HelperError("not-found", "Такой папки нет.")
            chosen = types.DialogFilter(id=max([1] + [item.id for item in custom]) + 1,
                                        title=types.TextWithEntities(text=name, entities=[]),
                                        pinned_peers=[], include_peers=[peer], exclude_peers=[])
            if chosen.id > 255:
                raise HelperError("limit", "Достигнут предел числа папок Telegram.")
            others = set()
        else:
            chosen = matches[0]
            if not isinstance(chosen, types.DialogFilter):
                raise HelperError("unsupported", "Это общая папка: её состав программа не меняет.")
            included = target in _keys(chosen.include_peers)
            others = _keys(chosen.include_peers) - {target}
            if action == "add":
                if included and target not in _keys(chosen.exclude_peers):
                    return {"folderId": chosen.id, "title": _title(chosen), "changed": False, "created": False}
                if not included:
                    chosen.include_peers = list(chosen.include_peers) + [peer]
                # Only the target's own exclusion stands in the way; the other exclusions stay.
                chosen.exclude_peers = [item for item in chosen.exclude_peers if _key(item) != target]
            else:
                if not included and target not in _keys(chosen.pinned_peers):
                    return {"folderId": chosen.id, "title": _title(chosen), "changed": False, "created": False}
                remaining = [item for item in chosen.include_peers if _key(item) != target]
                if not remaining and not any(getattr(chosen, flag, None) for flag in CATEGORY_FLAGS):
                    raise HelperError("refused", "Это последний чат папки: Telegram не хранит пустую папку. "
                                      "Удалите папку сами, если она больше не нужна.")
                chosen.include_peers = remaining
                chosen.pinned_peers = [item for item in chosen.pinned_peers if _key(item) != target]
        await client(functions.messages.UpdateDialogFilterRequest(id=chosen.id, filter=chosen))
    except errors.RPCError as error:
        if _limit(error):
            raise HelperError("limit", "Достигнут предел Telegram для папок или чатов в папке.") from None
        raise
    after = next((item for item in await _custom_folders(client) if item.id == chosen.id), None)
    kept = after is not None and others <= _keys(after.include_peers)
    placed = after is not None and (target in _keys(after.include_peers)) == (action == "add")
    if not kept or not placed:
        raise HelperError("internal", "Telegram принял запись, но папка выглядит иначе. Проверьте её в Telegram.",
                          unknownOutcome=True)
    return {"folderId": chosen.id, "title": _title(after), "changed": True, "created": not matches}


async def delete(client, control, peer_id, marker) -> dict:
    """Delete a group this program made: owned by the account and carrying exactly this marker."""
    entity = await client.get_entity(await control.peer(client, peer_id))
    if not isinstance(entity, types.Channel) or not getattr(entity, "creator", False) or not getattr(entity, "megagroup", False):
        raise HelperError("refused", "Это не группа, созданная этим аккаунтом.")
    full = await client(functions.channels.GetFullChannelRequest(entity))
    if not marker or full.full_chat.about != str(marker):
        raise HelperError("refused", "Метка группы не совпадает: группа не удалена.")
    await client(functions.channels.DeleteChannelRequest(entity))
    return {"deleted": True}


async def start_bot(client, bot_username, bot_id) -> dict:
    """Send /start to the program's bot from the owner's account: the bot then knows its owner."""
    await client.send_message(await _bot(client, bot_username, bot_id), "/start")
    return {"sent": True}
