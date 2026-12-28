from __future__ import annotations

import ctypes
import os
import re
import stat
import struct
import sys
from pathlib import Path

OUTPUT = 'OPENBEAR_OUTPUT_DIR'
TEMP = 'OPENBEAR_TEMP_DIR'
MAX_DECLARED = 32
MAX_ENTRIES = 512
_SKIP = frozenset({'.git', 'node_modules', '__pycache__', '.venv', 'venv', '.cache', '.pytest_cache'})


def directories(workspace: Path, conversation: str, *, create: bool = False) -> dict[str, Path]:
    if not re.fullmatch(r'[a-zA-Z0-9_-]{1,100}', conversation):
        return {}
    root = workspace / 'artifacts' / 'sessions' / conversation
    result = {OUTPUT: root / 'outputs', TEMP: root / 'temp'}
    if create:
        for path in (root.parent.parent, root.parent, root, *result.values()):
            path.mkdir(mode=0o700, exist_ok=True)
            if path.is_symlink() or not path.is_dir():
                raise OSError('invalid conversation output directory')
    return result


def identity(info: os.stat_result) -> str:
    return f'{info.st_dev}:{info.st_ino}:{info.st_ctime_ns}:{info.st_mtime_ns}:{info.st_size}'


_statx = getattr(ctypes.CDLL(None), 'statx', None) if sys.platform == 'linux' else None


def _birth_ns(path: Path, info: os.stat_result) -> int:
    if _statx is None:
        return getattr(info, 'st_birthtime_ns', 0)
    # Linux statx has a fixed ABI. Python 3.11 stat_result omits creation time;
    # a newly created file can immediately reuse the old inode on ext4.
    data = ctypes.create_string_buffer(256)
    if _statx(-100, os.fsencode(path), 0x100, 0x900, data) != 0:  # nofollow, INO | BTIME
        return 0
    if struct.unpack_from('=I', data)[0] & 0x900 != 0x900 or struct.unpack_from('=Q', data, 32)[0] != info.st_ino:
        return 0
    seconds, ns = struct.unpack_from('=qI', data, 80)
    return seconds * 1_000_000_000 + ns


def record_identity(path: Path, info: os.stat_result) -> str:
    return f'{identity(info)}:{_birth_ns(path, info)}'


def same_entry(path: Path, info: os.stat_result, recorded: str) -> bool:
    parts = recorded.split(':')
    if parts[:2] != [str(info.st_dev), str(info.st_ino)]:
        return False
    return len(parts) == 5 or (len(parts) == 6 and (parts[5] == '0' or parts[5] == str(_birth_ns(path, info))))


def unchanged(info: os.stat_result, recorded: str) -> bool:
    return recorded.split(':')[:5] == identity(info).split(':')


def regular(path: Path) -> os.stat_result | None:
    try:
        info = path.lstat()
        if stat.S_ISREG(info.st_mode) and path.resolve(strict=True) == path:
            return info
    except (OSError, ValueError, RuntimeError):
        pass
    return None


def declared_paths(values, cwd: Path, dirs: dict[str, Path]) -> dict[Path, str | None]:
    before = {}
    if not isinstance(values, list):
        return before
    for value in values[:MAX_DECLARED]:
        if not isinstance(value, str) or not value.strip() or len(value) > 4096 or '\x00' in value:
            continue
        for key, path in dirs.items():
            value = value.replace('${' + key + '}', str(path)).replace('$' + key + '/', str(path) + '/')
        try:
            path = Path(os.path.abspath(cwd / os.path.expanduser(value)))
            if path.resolve() != path:
                continue
            info = path.lstat()
        except FileNotFoundError:
            before[path] = None
        except (OSError, RuntimeError, ValueError):
            continue
        else:
            if stat.S_ISREG(info.st_mode):
                before[path] = identity(info)
    return before
