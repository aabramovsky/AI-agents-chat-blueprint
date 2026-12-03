"""A Telegram account that exists only in memory: groups, folders, a bot, sent messages.

FakeClient stands in for the library client. It understands exactly the requests the component's
ready-made operations send, and records the rest. `world` is the state every client shares.

    world.reset()
    world.add_group("Old", about="marker")       -> the Channel
    world.add_folder(2, "ИИ", include=[peer])    -> the DialogFilter
    world.sent, world.requests                   what the code under test did
"""
import asyncio
import copy
from datetime import datetime, timezone
from types import SimpleNamespace

from telethon import errors, functions, types, utils


class World:
    def __init__(self):
        self.reset()

    def reset(self):
        self.me = types.User(id=1001, first_name="Test", last_name="Owner", username="test_owner", bot=False, access_hash=11)
        self.bot = types.User(id=7001, first_name="Agents", username="test_agents_bot", bot=True, access_hash=12)
        self.other = types.User(id=7002, first_name="Other", username="other_user", bot=False, access_hash=13)
        self.groups = {}                 # channel id -> {"channel", "about", "members", "admins"}
        self.filters = []
        self.sent = []                   # (peer id, text)
        self.requests = []               # names of every raw request
        self.clients = []
        self.authorized = True
        self.next_id = 500
        self.raise_on = {}               # request class name -> exception to raise once
        self.lose_other_chats = False    # a write that drops the folder's other chats, to test the check
        self.hold = None                 # an asyncio.Event get_me waits for, or True to wait for ever

    def add_group(self, title, about="", creator=True, forum=True, megagroup=True):
        self.next_id += 1
        channel = types.Channel(id=self.next_id, title=title, photo=types.ChatPhotoEmpty(),
                                date=datetime.now(timezone.utc), creator=creator, megagroup=megagroup,
                                forum=forum, access_hash=self.next_id * 7)
        self.groups[channel.id] = {"channel": channel, "about": about, "members": set(), "admins": {}}
        return channel

    def add_folder(self, folder_id, title, include=(), exclude=(), pinned=(), shared=False, **flags):
        text = types.TextWithEntities(text=title, entities=[])
        if shared:
            item = types.DialogFilterChatlist(id=folder_id, title=text, pinned_peers=list(pinned), include_peers=list(include))
        else:
            item = types.DialogFilter(id=folder_id, title=text, pinned_peers=list(pinned), include_peers=list(include),
                                      exclude_peers=list(exclude), **flags)
        self.filters.append(item)
        return item

    def folder(self, folder_id):
        return next(item for item in self.filters if item.id == folder_id)

    def peer(self, channel):
        return types.InputPeerChannel(channel.id, channel.access_hash)


world = World()


class FakeClient:
    def __init__(self, session, api_id, api_hash, **options):
        self.options = options
        self.connected = False
        self.session = SimpleNamespace(save=lambda: "fake-test-session")
        world.clients.append(self)

    async def connect(self):
        self.connected = True

    async def disconnect(self):
        self.connected = False

    def is_connected(self):
        return self.connected

    async def is_user_authorized(self):
        return world.authorized

    async def get_me(self):
        if world.hold is not None:
            await (asyncio.Event() if world.hold is True else world.hold).wait()
        return world.me

    def _entity(self, what):
        if isinstance(what, (types.User, types.Channel)):
            return what
        if isinstance(what, types.InputPeerChannel):
            return world.groups[what.channel_id]["channel"]
        if isinstance(what, types.InputPeerUser):
            return next(user for user in (world.me, world.bot, world.other) if user.id == what.user_id)
        if isinstance(what, str):
            name = what.lstrip("@")
            if name == "me":
                return world.me
            for user in (world.me, world.bot, world.other):
                if user.username == name:
                    return user
        raise ValueError("Cannot find any entity corresponding to the request")

    async def get_entity(self, what):
        return self._entity(what)

    async def get_input_entity(self, what):
        if isinstance(what, int):
            raise ValueError("Could not find the input entity")        # a string session has no cache
        return utils.get_input_peer(self._entity(what))

    async def iter_dialogs(self, archived=None):
        for record in list(world.groups.values()):
            channel = record["channel"]
            yield SimpleNamespace(id=utils.get_peer_id(channel), entity=channel, input_entity=world.peer(channel),
                                  name=channel.title, is_user=False, is_group=True, unread_count=0, archived=False,
                                  pinned=False, message=None)

    async def send_message(self, peer, text, **options):
        world.sent.append((utils.get_peer_id(peer), text))
        return None

    async def log_out(self):
        world.authorized = False
        return True

    async def __call__(self, request):
        await asyncio.sleep(0)               # a real request lets other operations run meanwhile
        name = type(request).__name__
        world.requests.append(name)
        if name in world.raise_on:
            raise world.raise_on.pop(name)
        if isinstance(request, functions.channels.CreateChannelRequest):
            channel = world.add_group(request.title, about=request.about, forum=bool(request.forum), megagroup=bool(request.megagroup))
            return SimpleNamespace(chats=[channel])
        if isinstance(request, functions.channels.GetFullChannelRequest):
            return SimpleNamespace(full_chat=SimpleNamespace(about=world.groups[self._channel_id(request.channel)]["about"]))
        if isinstance(request, functions.channels.InviteToChannelRequest):
            record = world.groups[self._channel_id(request.channel)]
            for user in request.users:
                if user.id in record["members"]:
                    raise errors.UserAlreadyParticipantError(request=None)
                record["members"].add(user.id)
            return None
        if isinstance(request, functions.channels.EditAdminRequest):
            world.groups[self._channel_id(request.channel)]["admins"][request.user_id.id] = (request.admin_rights, request.rank)
            return None
        if isinstance(request, functions.channels.DeleteChannelRequest):
            world.groups.pop(self._channel_id(request.channel))
            return None
        if isinstance(request, functions.messages.GetDialogFiltersRequest):
            return types.messages.DialogFilters(filters=[types.DialogFilterDefault()] + copy.deepcopy(world.filters))
        if isinstance(request, functions.messages.UpdateDialogFilterRequest):
            world.filters = [item for item in world.filters if item.id != request.id]
            if request.filter is not None:
                stored = copy.deepcopy(request.filter)
                if world.lose_other_chats:
                    stored.include_peers = stored.include_peers[-1:]
                world.filters.append(stored)
            return True
        return None

    def _channel_id(self, value):
        return getattr(value, "channel_id", None) or value.id
