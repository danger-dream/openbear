"""Draft worktrees and the bounded, UTF-8-only .obapp container. Never extract a ZIP."""
from __future__ import annotations

import io
import json
import os
import re
import stat
import struct
import zipfile
import zlib
from contextlib import contextmanager
from pathlib import Path

from ..store import encode

ENTRY = 'ui/index.html'
MANIFEST = 'manifest.json'
DATA = 'data.json'  # Only in local worktrees. Never a program file.
SAMPLE = 'samples/data.json'
CASES = 'samples/actions.json'
_MAX_FILES = 128
_MAX_TOTAL = 8 << 20
_BACKEND = re.compile(r'backend/(?:[A-Za-z_]\w*/){0,4}[A-Za-z_]\w*\.py', re.ASCII)


def decode(text):
    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError
        return obj

    try:
        obj = json.loads(text, object_pairs_hook=unique)
        encode(obj)  # No NaNs, infinities or unpaired surrogates.
        return obj
    except (ValueError, RecursionError):
        raise ValueError('invalid_json') from None


def limit(name, *, local=False):
    if name == MANIFEST:
        return 256 << 10
    if name in (ENTRY, 'index.html'):
        return 512 << 10
    if name in (SAMPLE, CASES) or (local and name == DATA):
        return 2 << 20
    if len(name) <= 240 and _BACKEND.fullmatch(name):
        return 512 << 10
    raise ValueError('invalid_files')


def _text(data):
    try:
        if b'\0' not in data:
            return data.decode('utf-8')
    except UnicodeError:
        pass
    raise ValueError('invalid_files')


@contextmanager
def _directory(name, parent=None):
    fd = os.open(name, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def workspace_dir(workspace: Path, name: str):
    workspace.mkdir(parents=True, exist_ok=True)
    path = workspace / name
    path.mkdir(mode=0o700, exist_ok=True)
    if path.is_symlink():
        raise ValueError('invalid_files')
    return path


def write_tree(path, files):
    path.mkdir(mode=0o700)
    for name, text in files.items():
        limit(name, local=True)
        target = path / name
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open('x', encoding='utf-8') as stream:
            stream.write(text)


def read_tree(path):
    files, seen = {}, set()
    total = 0

    def visit(parent, prefix):
        nonlocal total
        with os.scandir(parent) as entries:
            for entry in entries:
                name = prefix + entry.name
                if name.casefold() in seen or len(seen) >= 2 * _MAX_FILES:
                    raise ValueError('invalid_files')
                seen.add(name.casefold())
                if entry.is_dir(follow_symlinks=False):
                    if name not in ('ui', 'samples', 'backend') and not _BACKEND.fullmatch(name + '/_.py'):
                        raise ValueError('invalid_files')
                    with _directory(entry.name, parent) as sub:
                        visit(sub, name + '/')
                    continue
                max_size = limit(name, local=True)
                flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                with os.fdopen(os.open(entry.name, flags, dir_fd=parent), 'rb') as src:
                    info = os.fstat(src.fileno())
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                        raise ValueError('invalid_files')
                    data = src.read(max_size + 1)
                total += len(data)
                if len(data) > max_size or total > _MAX_TOTAL or len(files) >= _MAX_FILES:
                    raise ValueError('too_large')
                files[name] = _text(data)

    try:
        with _directory(path.parent) as drafts, _directory(path.name, drafts) as root:
            visit(root, '')
    except OSError:
        raise ValueError('invalid_files') from None
    return files


def pack(files):
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        for name, text in files.items():
            limit(name)
            archive.writestr(name, text.encode())
    return out.getvalue()


def unpack(blob):
    if not isinstance(blob, bytes) or not blob.startswith(b'PK\x03\x04'):
        raise ValueError('invalid_package')
    if len(blob) > 16 << 20:
        raise ValueError('too_large')
    # Bound the directory *before* ZipFile allocates a ZipInfo per member.
    # Version 1 has no archive comment, multi-volume support or ZIP64.
    if len(blob) < 22 or blob[-22:-18] != b'PK\x05\x06' or blob[-42:-38] == b'PK\x06\x07':
        raise ValueError('invalid_package')
    disk, start, n, count, size, offset, comment = struct.unpack('<HHHHIIH', blob[-18:])
    if disk or start or comment or n != count or offset + size != len(blob) - 22:
        raise ValueError('invalid_package')
    if count > _MAX_FILES or size > 128 << 10:
        raise ValueError('too_large')
    files, seen = {}, set()
    total = 0
    try:
        with zipfile.ZipFile(io.BytesIO(blob)) as archive:
            if len(archive.filelist) != count or archive.start_dir != offset:
                raise ValueError('invalid_package')
            for info in archive.infolist():
                name = info.filename
                kind = stat.S_IFMT(info.external_attr >> 16)
                if (info.orig_filename != name or name.casefold() in seen or info.is_dir()
                        or kind not in (0, stat.S_IFREG) or info.external_attr & 0x10
                        or info.flag_bits & ~(0x800 | 0x08 | 0x06)
                        or info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
                    raise ValueError('invalid_package')
                seen.add(name.casefold())
                total += info.file_size
                maximum = limit(name)
                if info.file_size > maximum or total > _MAX_TOTAL:
                    raise ValueError('too_large')
                # Do not use read() without a bound: the directory size is untrusted.
                with archive.open(info) as stream:
                    data = stream.read(maximum + 1)
                if len(data) != info.file_size:
                    raise ValueError('invalid_package')
                files[name] = _text(data)
    except (zipfile.BadZipFile, NotImplementedError, UnicodeError, OSError, EOFError, zlib.error, struct.error):
        raise ValueError('invalid_package') from None
    return files
