"""Verify both the original and the exact directory entry removed after commit."""
from __future__ import annotations

import hashlib
import os
import secrets
import stat
from pathlib import Path

from app.conversation_files.paths import identity, regular, same_entry, unchanged
from app.logging import get_logger

log = get_logger('conversation.files')


def _has_original(row, workspace):
    source = Path(row['detail'])
    if not source.is_absolute() or source.is_relative_to(Path.cwd() / 'data/tool_artifacts'):
        return False
    sessions = workspace / 'artifacts/sessions'
    if source.is_relative_to(sessions) and source.relative_to(sessions).parts[1:2] != ('outputs',):
        return False
    info = regular(source)
    if not info or info.st_nlink != 1 or info.st_size != row['size_bytes'] or info.st_size > 20 * 1024 * 1024:
        return False
    if same_entry(source, info, row['identity']):
        return False
    try:
        fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as stream:
            if identity(os.fstat(fd)) != identity(info):
                return False
            if hashlib.file_digest(stream, 'sha256').hexdigest() != row['sha256']:
                return False
            final = regular(source)
            return final is not None and identity(final) == identity(info)
    except OSError:
        return False


def intact(row, workspace, holds):
    path = Path(row['path'])
    if holds.uncertain(row['path']) or holds.guard(row['path']).protected:
        return False
    info = regular(path)
    if not info or info.st_nlink != 1 or not unchanged(info, row['identity']) or not same_entry(path, info, row['identity']):
        return False
    return row['kind'] != 'cache' or _has_original(row, workspace)


def _detach(parent, name, expected):
    # POSIX has no unlink-if-inode. Pin the checked object, rename into a
    # private sibling directory, and only unlink the verified detached entry.
    flags = os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(name, getattr(os, 'O_PATH', os.O_RDONLY) | flags, dir_fd=parent)
    stage = '.ob-clean-' + secrets.token_hex(12)
    try:
        check = os.fstat(fd)
        if not stat.S_ISREG(check.st_mode) or check.st_nlink != 1 or not unchanged(check, expected):
            return 'skipped'
        os.mkdir(stage, 0o700, dir_fd=parent)
        private = os.open(stage, os.O_DIRECTORY | flags, dir_fd=parent)
        try:
            os.rename(name, 'held', src_dir_fd=parent, dst_dir_fd=private)
            moved = os.stat('held', dir_fd=private, follow_symlinks=False)
            # Renaming changes ctime, not mtime. If someone replaced the entry,
            # restore it without ever overwriting a new file at the old name.
            if (not os.path.samestat(check, moved) or moved.st_nlink != 1 or
                    moved.st_size != check.st_size or moved.st_mtime_ns != check.st_mtime_ns):
                os.link('held', name, src_dir_fd=private, dst_dir_fd=parent, follow_symlinks=False)
                result = 'skipped'
            else:
                result = 'deleted'
            os.unlink('held', dir_fd=private)
            return result
        finally:
            os.close(private)
            try:
                os.rmdir(stage, dir_fd=parent)
            except OSError:
                log.warning('文件清理中断，保留隔离项', 隔离目录=stage)
    finally:
        os.close(fd)


def _remove(row, workspace, holds, guard):
    if not intact(row, workspace, holds):
        return 'skipped'
    path = Path(row['path'])
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open('/', flags)
    try:
        for part in path.parts[1:-1]:
            child = os.open(part, flags, dir_fd=parent)
            os.close(parent)
            parent = child
        with guard.lock:
            if guard.protected:
                return 'skipped'
            return _detach(parent, path.name, row['identity'])
    finally:
        os.close(parent)


def apply(rows, count, workspace, holds):
    result = dict(deleted=0, skipped=count-len(rows), failed=0)
    for row, guard in rows:
        try:
            result[_remove(row, workspace, holds, guard)] += 1
        except FileNotFoundError:
            result['skipped'] += 1
        except OSError:
            result['failed'] += 1
    return result
