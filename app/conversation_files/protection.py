"""Coordinate live file consumers with the post-commit cleanup worker."""
from __future__ import annotations

import hashlib
import os
import threading
from pathlib import Path
from weakref import WeakValueDictionary

from app.logging import get_logger

log = get_logger('conversation.files')


class Guard:
    def __init__(self):
        self.lock = threading.Lock()
        self.protected = False


class Protection:
    def __init__(self, db):
        self.active = WeakValueDictionary()
        self.lock = threading.Lock()
        self.failed = set()
        self.marker_lock = threading.Lock()
        self.pending = {}
        self.directory = Path(db._path).resolve().parent / 'file-retention-holds'

    def guard(self, path):
        # The reader holds a strong reference through registration, the cleaner
        # from the owning transaction until disk cleanup has finished.
        with self.lock:
            guard = self.active.get(path)
            if guard is None:
                guard = self.active[path] = Guard()
            return guard

    def reserve(self, path):
        guard = self.guard(path)
        with guard.lock:
            guard.protected = True
        return guard

    def _marker(self, path):
        return self.directory / hashlib.sha256(os.fsencode(path)).hexdigest()

    def uncertain(self, path):
        if path in self.failed:
            return True
        try:
            self._marker(path).lstat()
        except FileNotFoundError:
            return False
        except OSError:
            return True
        return True

    def retain(self, paths, *, pending=False):
        # A pending reference must also survive a process restart. Only clear
        # markers created by this coordinator, after *all* its writers commit.
        # A pre-existing marker or any failed writer is a permanent veto.
        for path in paths:
            with self.marker_lock:
                if path in self.pending:
                    if pending:
                        self.pending[path] += 1
                    else:
                        del self.pending[path]
                    continue
                try:
                    self.directory.mkdir(mode=0o700, exist_ok=True)
                    self._marker(path).touch(mode=0o600, exist_ok=False)
                except FileExistsError:
                    continue
                except OSError as exc:
                    self.failed.add(path)
                    log.error('无法持久化文件保留标记，本次运行将保留文件', 错误=type(exc).__name__)
                else:
                    if pending:
                        self.pending[path] = 1

    def release(self, paths):
        for path in paths:
            with self.marker_lock:
                if path not in self.pending:
                    continue
                self.pending[path] -= 1
                if not self.pending[path]:
                    del self.pending[path]
                    try:
                        self._marker(path).unlink(missing_ok=True)
                    except OSError as exc:
                        log.warning('未能移除临时文件保留标记', 错误=type(exc).__name__)


def protection(db) -> Protection:
    if not hasattr(db, '_conversation_file_protection'):
        db._conversation_file_protection = Protection(db)
    return db._conversation_file_protection
