"""Shared by the Python tests of the personal Telegram component.

The tests import the component from the source tree (src/telegram-control/app), whatever copy the
runtime that runs them has installed. All identifiers, names and "sessions" here are made up.
"""
import os
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
APP = Path(os.environ.get("ACHAT_TGC_APP") or HERE.parents[2] / "src" / "telegram-control" / "app")
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(APP))

FAKE_ACCOUNT = {"session": "", "api_id": 1, "api_hash": "0" * 32, "user_id": 1001, "name": "Test Owner", "username": "test_owner"}


def scratch() -> tempfile.TemporaryDirectory:
    """A temporary folder inside the test scratch area, removed with the object."""
    base = os.environ.get("ACHAT_TEST_TMP") or tempfile.gettempdir()
    return tempfile.TemporaryDirectory(prefix="achat-tgc-", dir=base, ignore_cleanup_errors=True)
