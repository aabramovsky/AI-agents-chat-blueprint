"""The second half of install.ps1, run by the freshly unpacked pinned Python. Standard library only.

    python install_runtime.py --root <Root> --source <this folder> --cache <downloads> --python <runtime folder name> --locked

`--locked` says that the caller already holds the account's lock, as install.ps1 does from before
its first change; without it this script takes the lock itself. It unpacks the pinned packages, copies the component code, writes the launcher and finally
<Root>/app/component.json. That file is removed first and written last: while it is absent the
component is not installed. Whatever is already in place and byte-identical is kept; anything
missing or changed is rebuilt beside its final place and renamed in. <Root>/data is not touched,
nor is <Root>/language.json, the copy of the program's language that the login window reads.
The component code is app/*.py and the login window's texts app/locales/{ru,en}.json.

Everything is printed to standard output, in ASCII: the caller is Windows PowerShell 5.1.
Exit codes: 0 done, 2 the account is in use by the helper or a login window, 1 anything else.
"""
import argparse
import compileall
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import uuid
import zipfile
from pathlib import Path

CONNECT = """@echo off
setlocal
chcp 65001 >nul
"%~dp0{python}" -X utf8 "%~dp0app\\connect.py" --root "%~dp0." %*
set "STATUS=%ERRORLEVEL%"
echo.
pause
exit /b %STATUS%
"""


LOCALES = ("ru", "en")


class Failed(Exception):
    pass


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def package_files(item: dict, archive: Path) -> dict:
    """Relative path -> bytes of everything one pinned package puts into the packages folder."""
    data = archive.read_bytes()
    if sha256(data) != item["sha256"]:
        raise Failed("Checksum mismatch: " + item["file"])
    files = {}
    if item["kind"] == "wheel":
        with zipfile.ZipFile(io.BytesIO(data)) as wheel:
            for name in wheel.namelist():
                if not name.endswith("/"):
                    files[name] = wheel.read(name)
    else:
        prefix = item["package"].rstrip("/") + "/"
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as source:
            for member in source.getmembers():
                if member.isfile() and member.name.startswith(prefix):
                    files[member.name[len(prefix.rsplit("/", 2)[0]) + 1:]] = source.extractfile(member).read()
    for name in files:
        if name.startswith(("/", "\\")) or ".." in Path(name).parts or ":" in name:
            raise Failed("Unsafe path in " + item["file"])
    return files


def same(folder: Path, files: dict) -> bool:
    """The folder holds exactly these files, compiled caches aside."""
    if not folder.is_dir():
        return False
    present = {path.relative_to(folder).as_posix() for path in folder.rglob("*")
               if path.is_file() and "__pycache__" not in path.parts}
    return present == set(files) and all(sha256((folder / name).read_bytes()) == sha256(data) for name, data in files.items())


def place(folder: Path, files: dict) -> bool:
    """Make the folder hold exactly these files. Returns whether anything had to be rebuilt."""
    if same(folder, files):
        return False
    staging = folder.with_name(".staging-" + uuid.uuid4().hex)
    try:
        for name, data in files.items():
            path = staging / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        if folder.exists():
            shutil.rmtree(folder)
        staging.rename(folder)
    finally:
        shutil.rmtree(staging, ignore_errors=True)
    return True


def install(root: Path, source: Path, cache: Path, python_name: str, locked: bool = False):
    lock_spec = json.loads((source / "runtime-lock.json").read_text(encoding="utf-8"))
    runtime, app, data = root / "runtime", root / "app", root / "data"
    python = runtime / python_name / "python.exe"
    sys.path.insert(0, str(source / "app"))
    from lock import RootLock, holder
    for folder in (data, root / "cache", root / "logs"):
        folder.mkdir(parents=True, exist_ok=True)
    guard = None
    if locked:
        # install.ps1 took the account's lock before it touched the runtime and holds it for us.
        if holder(data) != "install":
            raise Failed("The installer's lock is not held.")
    else:
        guard = RootLock(data, "install")
        if not guard.acquire(attempts=5):
            print("The Telegram account is in use by the program or by a login window. Stop it and repeat.")
            return 2
    try:
        component = app / "component.json"
        component.unlink(missing_ok=True)

        packages = {}
        for item in lock_spec["packages"]:
            packages.update(package_files(item, cache / item["file"]))
        digest = sha256(json.dumps(lock_spec["packages"], sort_keys=True).encode("utf-8"))[:12]
        site = runtime / ("site-" + digest)
        if place(site, packages):
            print("Packages unpacked.")

        code = {path.name: path.read_bytes() for path in sorted((source / "app").glob("*.py"))}
        for language in LOCALES:
            texts = source / "app" / "locales" / (language + ".json")
            if not texts.is_file():
                raise Failed("The login window texts are missing: app/locales/" + language + ".json")
            code["locales/" + language + ".json"] = texts.read_bytes()
        if place(app, code):
            print("Component code copied.")

        # The path file of an embeddable Python is the whole import path: standard library, packages, code.
        pth = next((runtime / python_name).glob("python*._pth"))
        pth.write_text("\n".join([pth.name.replace("._pth", ".zip"), ".", "..\\" + site.name, "..\\..\\app"]) + "\n", encoding="ascii")
        compileall.compile_dir(str(site), quiet=2, workers=1)
        compileall.compile_dir(str(app), quiet=2, workers=1)

        relative_python = f"runtime/{python_name}/python.exe"
        (root / "Connect.cmd").write_text(CONNECT.format(python=relative_python.replace("/", "\\")), encoding="ascii", newline="\r\n")

        # Prove that the installed Python really loads the installed code and packages.
        check = subprocess.run([str(python), "-X", "utf8", "-c",
                                "import telethon, qrcode, pyaes, rsa, core, tools, program, connect, helper, version;"
                                "print(version.VERSION, version.PROTOCOL, telethon.__version__)"],
                               capture_output=True, text=True, timeout=180, cwd=str(root))
        if check.returncode != 0:
            raise Failed("The installed runtime does not start.")
        version, protocol, telethon = check.stdout.split()
        # The login window reads its texts from the installed copy: both catalogs, the same keys.
        texts = subprocess.run([str(python), "-X", "utf8", "-c", "import connect; print(connect.check_catalogs())"],
                               capture_output=True, text=True, timeout=180, cwd=str(root))
        if texts.returncode != 0 or not texts.stdout.strip().isdigit():
            raise Failed("The login window texts are damaged.")

        for old in runtime.iterdir():                # earlier pinned versions are not kept
            if old.is_dir() and old.name not in (python_name, site.name):
                shutil.rmtree(old, ignore_errors=True)

        staged = component.with_name("component.json." + uuid.uuid4().hex)
        staged.write_text(json.dumps({"version": version, "protocol": int(protocol), "python": relative_python,
                                      "helper": "app/helper.py", "connect": "Connect.cmd",
                                      "pythonVersion": lock_spec["python"]["version"], "telethon": telethon}, indent=2) + "\n",
                          encoding="utf-8")
        os.replace(staged, component)
        print(f"Telegram component installed: {version}")
        return 0
    finally:
        if guard:
            guard.release()


def main() -> int:
    parser = argparse.ArgumentParser()
    for name in ("root", "source", "cache", "python"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--locked", action="store_true")
    options = parser.parse_args()
    try:
        return install(Path(options.root), Path(options.source), Path(options.cache), options.python, options.locked)
    except Failed as error:
        print(str(error))
    except Exception as error:
        print("Component setup failed: " + type(error).__name__)
    return 1


if __name__ == "__main__":
    sys.exit(main())
