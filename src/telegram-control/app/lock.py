"""One process at a time owns the account data: the helper or the local login window.

The lock is an OS byte-range lock on data/helper.lock. It disappears with its process, so it can
never go stale. The text at the start of the file only says who holds it. data/setup.json exists
while a login or logout window is open; whoever takes the lock next removes a leftover one.

    lock = RootLock(data_dir, "helper")
    if not lock.acquire(): ...          somebody else is working; holder(data_dir) says who
    lock.release()
"""
import json
import os
import time
from pathlib import Path

LOCK_FILE = "helper.lock"
SETUP_FILE = "setup.json"
_FAR = 0x7FFF0000          # the locked byte lies beyond the text, so the text stays readable


def _lock_byte(handle: int, lock: bool):
    os.lseek(handle, _FAR, os.SEEK_SET)
    if os.name == "nt":
        import msvcrt
        msvcrt.locking(handle, msvcrt.LK_NBLCK if lock else msvcrt.LK_UNLCK, 1)
    else:
        import fcntl
        fcntl.lockf(handle, (fcntl.LOCK_EX | fcntl.LOCK_NB) if lock else fcntl.LOCK_UN, 1)


class RootLock:
    def __init__(self, data_dir, role: str):
        self.data_dir = Path(data_dir)
        self.role = role
        self.handle = None

    def acquire(self, attempts: int = 1, label: bool = True) -> bool:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        for attempt in range(attempts):
            handle = os.open(self.data_dir / LOCK_FILE, os.O_RDWR | os.O_CREAT | getattr(os, "O_BINARY", 0))
            try:
                _lock_byte(handle, True)
            except OSError:
                os.close(handle)
                if attempt + 1 < attempts:
                    time.sleep(0.2)
                continue
            self.handle = handle
            if label:
                text = json.dumps({"role": self.role, "pid": os.getpid(), "since": int(time.time())}).encode("ascii")
                os.lseek(handle, 0, os.SEEK_SET)
                os.ftruncate(handle, 0)
                os.write(handle, text)
            return True
        return False

    def release(self):
        if self.handle is None:
            return
        try:
            _lock_byte(self.handle, False)
        except OSError:
            pass
        os.close(self.handle)
        self.handle = None


def holder(data_dir) -> str:
    """'free', or the role written by the process that holds the lock ('helper', 'login', 'install'), or 'unknown'."""
    probe = RootLock(data_dir, "probe")
    if probe.acquire(label=False):
        probe.release()
        return "free"
    try:
        role = json.loads((Path(data_dir) / LOCK_FILE).read_bytes()[:200].decode("ascii")).get("role")
        return role if role in ("helper", "login", "install") else "unknown"
    except Exception:
        return "unknown"


def write_setup(data_dir, state: str):
    path = Path(data_dir) / SETUP_FILE
    path.write_text(json.dumps({"state": state, "pid": os.getpid(), "since": int(time.time())}), encoding="ascii")


def read_setup(data_dir):
    try:
        value = json.loads((Path(data_dir) / SETUP_FILE).read_text(encoding="ascii"))
        return {"state": str(value.get("state")), "since": value.get("since")}
    except Exception:
        return None


def clear_setup(data_dir):
    (Path(data_dir) / SETUP_FILE).unlink(missing_ok=True)
