"""Pack a release directory made by scripts/package.mjs into a portable ZIP.

    python scripts/package-zip.py <package-dir> <archive.zip>

The archive holds exactly the files named in release.json and release.json itself, at its root, with
deflate. Entry names always use forward slashes, as the ZIP format requires: an archive packed on Windows
with backslashes unpacks on Windows but not with unzip, bsdtar or Python on Linux and macOS. Everything is
checked against the manifest before the archive is written, and the written archive is read back: its raw
entry names (before any platform normalisation) and the bytes of every entry. An existing archive is never
replaced.
"""
import hashlib
import json
import os
import sys
import time
import zipfile
from pathlib import Path, PurePosixPath


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def fail(message):
    print(f'package-zip: {message}', file=sys.stderr)
    sys.exit(1)


def main(argv):
    if len(argv) != 2:
        fail('usage: package-zip.py <package-dir> <archive.zip>')
    package, archive = Path(argv[0]).resolve(), Path(argv[1]).resolve()
    if archive.exists():
        fail(f'{archive} exists; a packed archive is never replaced')
    manifest_bytes = (package / 'release.json').read_bytes()
    manifest = json.loads(manifest_bytes)
    expected = {item['path']: item['sha256'] for item in manifest['files']}
    if len(expected) != len(manifest['files']) or 'release.json' in expected:
        fail('release.json lists a path twice or lists itself')

    # The package holds exactly the manifest's files, each with its recorded hash.
    on_disk = sorted(PurePosixPath(p.relative_to(package).as_posix()) for p in package.rglob('*') if p.is_file())
    names = sorted(PurePosixPath(name) for name in [*expected, 'release.json'])
    if on_disk != names:
        extra = sorted(set(map(str, on_disk)) - set(map(str, names)))
        missing = sorted(set(map(str, names)) - set(map(str, on_disk)))
        fail(f'the package differs from its manifest: extra {extra[:5]}, missing {missing[:5]}')
    payload = {}
    for name, digest in expected.items():
        data = (package / Path(*PurePosixPath(name).parts)).read_bytes()
        if sha256(data) != digest:
            fail(f'{name} does not match its hash in release.json')
        payload[name] = data
    payload['release.json'] = manifest_bytes

    archive.parent.mkdir(parents=True, exist_ok=True)
    # Exclusive creation: an archive that appeared after the check above is refused like any other, and from
    # here on this call owns the file, so the cleanup below only ever removes a file this call created.
    try:
        handle = open(archive, 'x+b')
    except FileExistsError:
        fail(f'{archive} exists; a packed archive is never replaced')
    try:
        with zipfile.ZipFile(handle, 'w', compression=zipfile.ZIP_DEFLATED) as z:
            for name in sorted(payload):
                stamp = time.localtime(os.stat(package / Path(*PurePosixPath(name).parts)).st_mtime)[:6]
                info = zipfile.ZipInfo(PurePosixPath(name).as_posix(), date_time=max(stamp, (1980, 1, 1, 0, 0, 0)))
                info.compress_type = zipfile.ZIP_DEFLATED
                info.create_system = 0           # as the earlier releases: no Unix modes are carried
                info.external_attr = 0
                z.writestr(info, payload[name])
        # Read back through the same handle. orig_filename is the name as stored: zipfile turns backslashes
        # into slashes on Windows.
        handle.seek(0)
        with zipfile.ZipFile(handle) as z:
            stored = [i.orig_filename for i in z.infolist()]
            bad = [n for n in stored if '\\' in n or n.startswith('/') or ':' in n or '..' in n.split('/')]
            if bad:
                raise ValueError(f'entry names that are not portable: {bad[:5]}')
            if sorted(stored) != sorted(payload):
                raise ValueError('the archive entries differ from the package')
            if z.testzip() is not None:
                raise ValueError('an entry fails its CRC')
            for name in stored:
                if sha256(z.read(name)) != sha256(payload[name]):
                    raise ValueError(f'{name} reads back with other bytes')
        handle.seek(0)
        data = handle.read()
        handle.close()
    except Exception as error:
        handle.close()
        archive.unlink(missing_ok=True)
        fail(str(error))
    print(json.dumps({'archive': str(archive), 'bytes': len(data), 'sha256': sha256(data), 'entries': len(payload),
                      'version': manifest['version']}))


if __name__ == '__main__':
    main(sys.argv[1:])
