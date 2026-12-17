"""Collect trusted local file events, not paths scraped from tool output."""
from __future__ import annotations

import asyncio
import hashlib
import os
import time
from contextvars import ContextVar
from pathlib import Path

from app.conversation_files.changes import Changes, Observers
from app.conversation_files.paths import (
    OUTPUT,
    TEMP,
    declared_paths,
    directories,
    identity,
    record_identity,
    regular,
)
from app.conversation_files.protection import protection
from app.conversation_files.registration import Registrations
from app.db.connection_router import drain_cleanup
from app.logging import get_logger

log = get_logger('conversation.files')
_active: ContextVar[Capture | None] = ContextVar('conversation_file_capture', default=None)
_HASH_BUDGET = 32 * 1024 * 1024


def record(path, kind, *, sha='', detail=''):
    capture = _active.get()
    if capture is not None and path:
        capture.add(Path(path), kind, sha=sha, detail=detail)


def before_read(path):
    capture = _active.get()
    if capture is not None:
        capture.reserve(Path(path).expanduser().resolve())


def protect_evidence(items):
    capture = _active.get()
    if capture is None:
        return
    for item in items:
        path = item.get('path', '')
        if item.get('server') or not path or item['kind'] not in ('file', 'report'):
            continue
        if path.startswith('workspace/'):
            path = str(capture.workspace / path.removeprefix('workspace/'))
        if '/artifacts/sessions/' in path or '/tool_artifacts/' in path:
            record(os.path.abspath(path), 'delivered')


def start(ctx, store):
    capture = Capture(*store, ctx.conversation_uuid, ctx.run_root_turn_uuid or ctx.turn_uuid,
                      ctx.task_uuid, ctx.tool_call_id) if store and ctx.conversation_uuid else None
    return _active.set(capture)


async def finish(token):
    capture = _active.get()
    _active.reset(token)
    if capture is not None:
        await capture.flush()


async def prepare_bash(cwd, values):
    capture = _active.get()
    if capture is None:
        return {}
    task = asyncio.create_task(asyncio.to_thread(capture.prepare, cwd, values))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        # Do not finish the observation before its descriptor has been installed.
        await asyncio.gather(task, return_exceptions=True)
        raise
    except Exception as exc:
        log.warning('无法准备会话输出目录', 错误=type(exc).__name__)
        return {}


def _digest(path, info):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as stream:
            if identity(os.fstat(fd)) != identity(info):
                return ''
            digest = hashlib.sha256()
            remaining = info.st_size
            while remaining:
                data = stream.read(min(remaining, 256 * 1024))
                if not data:
                    return ''
                digest.update(data)
                remaining -= len(data)
            return digest.hexdigest() if identity(os.fstat(fd)) == identity(info) else ''
    except OSError:
        return ''


class Capture:
    def __init__(self, db, workspace, conversation, turn='', task='', call=''):
        self.db = db
        if getattr(db, '_file_registrations', None) is None:
            db._file_registrations = Registrations(db)
        self.registrations = db._file_registrations
        if not hasattr(db, '_file_observers'):
            db._file_observers = Observers()
        self.observers = db._file_observers
        self.protection = protection(db)
        self.workspace = Path(workspace)
        self.owner = (conversation, turn or '', task or '', call or '')
        self.paths = {}
        self.guards = {}
        self.dirs = directories(self.workspace, conversation)
        self.window = None
        self.declared = {}

    def prepare(self, cwd, values):
        dirs = directories(self.workspace, self.owner[0], create=True)
        self.declared = declared_paths(values, Path(cwd or os.getcwd()), dirs)
        for path in self.declared:
            self.reserve(path)
        self.window = Changes(self.observers, self.owner[0], dirs, self.declared)
        self.window.begin()
        return {k: str(v) for k, v in dirs.items()}

    def reserve(self, path, *, delivered=False):
        if '/artifacts/sessions/' not in str(path) and '/tool_artifacts/' not in str(path):
            return False
        key = str(path)
        own = any(path.is_relative_to(root) for root in self.dirs.values())
        if key not in self.guards and (delivered or not own):
            self.guards[key] = self.protection.reserve(key)
        return True

    def add(self, path: Path, kind: str, *, sha='', detail=''):
        if kind == 'reference' and (path in self.paths or not self.reserve(path)):
            return
        if kind in ('write', 'edit', 'download', 'delivered'):
            self.reserve(path, delivered=kind == 'delivered')
            self.observers.direct_write(self.owner[0], path, self.dirs.values())
        if kind in ('write', 'edit') and self.dirs:
            if path.is_relative_to(self.dirs[TEMP]):
                kind = 'temporary'
            elif path.is_relative_to(self.dirs[OUTPUT]):
                kind = 'output'
        self.paths[path] = kind, sha, detail

    def _observed(self):
        changed = self.window.finish()
        ambiguous = self.window.contested.copy()
        if self.window.partial:
            for path, (kind, sha, _) in self.paths.items():
                if kind == 'log':
                    self.paths[path] = (kind, sha, 'partial')
        for path in changed - self.declared.keys():
            self.add(path, 'temporary' if path.is_relative_to(self.dirs[TEMP]) else 'output')
            if self.window.overlap:
                ambiguous.add(path)
        for path, previous in self.declared.items():
            if path in self.window.direct or path in self.window.excluded:
                continue
            info = regular(path)
            if not info or identity(info) == previous:
                self.add(path, 'reference')
            elif path.is_relative_to(self.dirs[TEMP]):
                self.add(path, 'temporary')
            elif path.is_relative_to(self.dirs[OUTPUT]):
                self.add(path, 'output')
            else:
                self.add(path, 'declared', detail='create' if previous is None else 'update')
        return ambiguous

    def _rows(self):
        ambiguous = self._observed() if self.window else set()
        budget = _HASH_BUDGET
        now = int(time.time())
        rows = []
        for path, (kind, sha, detail) in self.paths.items():
            info = regular(path)
            if info is None or os.fsencode(path).decode('utf-8', 'ignore') != str(path):
                continue
            if path in ambiguous and not self.window.first_observation(path, identity(info)):
                continue
            if not sha and kind in ('temporary', 'output', 'declared', 'browser') and info.st_nlink == 1 and info.st_size <= budget:
                budget -= info.st_size
                sha = _digest(path, info)
            owner = (self.owner[0], '', '', '') if path in ambiguous else self.owner
            rows.append((*owner, kind, str(path), record_identity(path, info), info.st_size, sha, detail, now))
        return rows

    def _collect(self):
        rows = self._rows()
        if self.guards:
            self.protection.retain(self.guards, pending=True)
        return rows

    async def flush(self):
        if self.window is None and not self.paths:
            return
        # Cancellation of a tool must not strand an observation or discard its
        # reference. Only the short hand-off is shielded, not writer retries.
        call = self.registrations.reserve(self.owner)
        await drain_cleanup(self._flush(call))

    async def _flush(self, call):
        submitted = False
        try:
            # Even at capacity, finish the Bash observation and close its fd.
            rows = await asyncio.to_thread(self._collect)
            if not rows:
                return
            submitted = call is not None and self.registrations.submit(call, rows, self.guards, self.protection)
            if not submitted:
                log.warning('会话文件登记队列已满或已关闭', 数量=len(rows))
                return
            # Preserve read-after-write on an idle DB. Neither a timeout nor
            # cancellation of this tool cancels the shared writer or its guards.
            await asyncio.wait([call.done], timeout=.035)
        except Exception as exc:
            log.warning('会话文件未能登记', 错误=type(exc).__name__)
        finally:
            if not submitted:
                if call is not None:
                    call.ready.set()
                if self.guards:
                    await asyncio.to_thread(self.protection.retain, tuple(self.guards))
