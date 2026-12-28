"""Bounded notifications for the two output folders, only while Bash is running."""
from __future__ import annotations

import ctypes
import os
import struct
import sys
import threading
from collections import OrderedDict
from pathlib import Path

from app.conversation_files import paths

_libc = ctypes.CDLL(None) if sys.platform == 'linux' else None
_EVENT = struct.Struct('iIII')
_CLOSE_WRITE, _MOVED_TO, _CREATE = 0x8, 0x80, 0x100
_OVERFLOW, _DIRECTORY, _NO_FOLLOW, _IS_DIR = 0x4000, 0x1000000, 0x2000000, 0x40000000
_MASK = _CLOSE_WRITE | _MOVED_TO | _CREATE | _DIRECTORY | _NO_FOLLOW


def _walk(root, directories, files, budget):
    pending = [root]
    while pending:
        directory = pending.pop()
        if directory.resolve() != directory:
            continue
        directories.add(directory)
        with os.scandir(directory) as entries:
            for entry in entries:
                if not budget:
                    return 0
                budget -= 1
                if entry.name.startswith('.') or entry.name in paths._SKIP:
                    continue
                if entry.is_dir(follow_symlinks=False):
                    pending.append(Path(entry.path))
                elif files is not None and entry.is_file(follow_symlinks=False):
                    files.add(Path(entry.path))
    return budget


class Observers:
    def __init__(self):
        self.lock = threading.Lock()
        self.nested = OrderedDict()
        self.active = {}

    def direct_write(self, conversation, path, roots):
        with self.lock:
            for window in self.active.get(conversation, ()):
                window.direct.add(path)
            # A built-in tool may have created parents while no shell was active.
            folders = self.nested.get(conversation)
            if folders is not None:
                for root in roots:
                    if path.is_relative_to(root):
                        directory = root
                        for name in path.relative_to(root).parts[:-1]:
                            if name.startswith('.') or name in paths._SKIP or len(folders) >= paths.MAX_ENTRIES:
                                break
                            directory /= name
                            folders.add(directory)

    def start(self, window):
        with self.lock:
            conv = window.conversation
            active = self.active.setdefault(conv, set())
            for sibling in active:
                sibling.overlap = window.overlap = True
                window.observed = sibling.observed
                common = sibling.declared.keys() & window.declared.keys()
                sibling.contested.update(common)
                window.contested.update(common)
                sibling.excluded.update(window.declared.keys() - common)
                window.excluded.update(sibling.declared.keys() - common)
            active.add(window)
            nested = self.nested.pop(conv, None)
            self.nested[conv] = nested or set()
            while len(self.nested) > 128:
                self.nested.popitem(last=False)
            return nested.copy() if nested is not None else None

    def end(self, window, changed):
        with self.lock:
            active = self.active[window.conversation]
            active.remove(window)
            if not active:
                del self.active[window.conversation]
            changed.difference_update(window.excluded, window.direct)
            group = self.nested.get(window.conversation)
            if group is not None:
                group.update(window.watched)
                if len(group) > paths.MAX_ENTRIES:
                    window.partial = True
                    while len(group) > paths.MAX_ENTRIES:
                        group.pop()


class Changes:
    def __init__(self, observers, conversation, dirs, declared):
        self.observers = observers
        self.conversation = conversation
        self.roots = tuple(dirs.values())
        self.declared = declared
        self.overlap = self.partial = False
        self.direct, self.excluded, self.watched = set(), set(), set()
        self.contested, self.observed = set(), set()
        self.fd = -1
        self.targets = {}
        self.fallback = {}

    def first_observation(self, path, mark):
        # Share only across overlapping shells. A second, distinct version of
        # the same path is a new event, not a duplicate.
        with self.observers.lock:
            key = path, mark
            if key in self.observed:
                return False
            self.observed.add(key)
            return True

    def begin(self):
        nested = self.observers.start(self)
        try:
            if hasattr(_libc, 'inotify_init1'):
                self.fd = _libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
            if self.fd < 0:
                self.fallback = {p: p.stat().st_mtime_ns for p in self.roots}
                return
            if nested is None:
                nested = set()
                for root in self.roots:
                    _walk(root, nested, None, paths.MAX_ENTRIES)
            for path in set(self.roots).union(nested):
                wd = _libc.inotify_add_watch(self.fd, os.fsencode(path), _MASK)
                if wd >= 0:
                    self.watched.add(path)
                    self.targets[wd] = path
                elif path in self.roots:
                    self.partial = True
        except (OSError, RuntimeError):
            self.partial = True

    def _drain(self, files):
        budgets = dict.fromkeys(self.roots, paths.MAX_ENTRIES)
        seen = set()
        # Never follow the workload or wait for descendants. Bound both
        # notification bytes and walks into newly created subdirectories.
        for _ in range(16):
            try:
                data = os.read(self.fd, 65536)
            except BlockingIOError:
                return
            pos = 0
            while pos < len(data):
                wd, mask, _, length = _EVENT.unpack_from(data, pos)
                pos += _EVENT.size
                name = os.fsdecode(data[pos:pos+length].rstrip(b'\0'))
                pos += length
                if mask & _OVERFLOW:
                    self.partial = True
                if wd not in self.targets or not name or name.startswith('.') or name in paths._SKIP:
                    continue
                path = self.targets[wd] / name
                if path in seen:
                    continue
                root = self.roots[0] if path.is_relative_to(self.roots[0]) else self.roots[1]
                if budgets[root] <= 0:
                    self.partial = True
                    continue
                seen.add(path)
                budgets[root] -= 1
                if mask & _IS_DIR:
                    try:
                        budgets[root] = _walk(path, self.watched, files, budgets[root])
                        if not budgets[root]:
                            self.partial = True
                    except FileNotFoundError:
                        pass
                else:
                    files.add(path)
        self.partial = True

    def finish(self):
        files = set()
        try:
            if self.fd >= 0:
                self._drain(files)
            elif any(root.stat().st_mtime_ns != stamp for root, stamp in self.fallback.items()):
                # No reliable notifications on this host. Keep explicit paths
                # rather than claiming pre-existing files in a changed folder.
                self.partial = True
        except (OSError, RuntimeError):
            self.partial = True
        finally:
            if self.fd >= 0:
                os.close(self.fd)
                self.fd = -1
            self.observers.end(self, files)
        return files
