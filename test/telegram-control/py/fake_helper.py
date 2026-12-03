"""The real helper process with the in-memory Telegram in place of the library client. Tests only.

    python fake_helper.py --root <folder>        the same arguments as helper.py

ACHAT_TGC_WORLD may hold JSON that prepares the fake account:
    {"authorized": false, "hold": true, "groups": [{"title": "Other"}],
     "folders": [{"id": 2, "title": "ИИ", "include": [0]}], "crash": "GetDialogFiltersRequest"}
`include` lists indexes into `groups`; `hold` makes the authorization check wait for ever;
`crash` makes that request fail with an unexpected error whose text must never leave the process.
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import support          # noqa: E402,F401  puts the component source on the import path
import core             # noqa: E402
import fake_telegram    # noqa: E402
import helper           # noqa: E402

world = fake_telegram.world
setup = json.loads(os.environ.get("ACHAT_TGC_WORLD") or "{}")
world.authorized = setup.get("authorized", True)
world.hold = True if setup.get("hold") else None
groups = [world.add_group(item["title"], about=item.get("about", "")) for item in setup.get("groups", [])]
for item in setup.get("folders", []):
    world.add_folder(item["id"], item["title"], include=[world.peer(groups[index]) for index in item.get("include", [])])
if setup.get("crash"):
    world.raise_on[setup["crash"]] = RuntimeError("secret-detail-that-must-stay-inside")
core.CLIENT_FACTORY = fake_telegram.FakeClient
sys.exit(helper.main())
