"""One ordered, bounded spool of immutable file events per DB/event loop."""
from __future__ import annotations

import asyncio
import sqlite3
from collections import OrderedDict, deque
from contextvars import Context

from app.db.connection_router import SQLiteWriterTimeout, drain_cleanup
from app.logging import get_logger

log = get_logger('conversation.files')
_MAX_CALLS = 256
_MAX_ROWS = 8192
_MAX_CHARS = 8 * 1024 * 1024  # Includes inline diffs, not just paths.
_BATCH_ROWS = 256  # Never split the outputs of one tool across commits.
_RETRY_SECONDS = 10
_CLOSE_SECONDS = 2

# Read on the query-only connection, in parallel with file observation. Some
# producers (e.g. transfers) have no task or persisted turn. If one *does*
# exist, a suffix deletion while we wait must not resurrect its file records.
_SCOPE = '''SELECT c.id,
    (SELECT id FROM rath_tasks WHERE :task<>'' AND task_uuid=:task
        AND parent_session_uuid=:conv AND chat_id=c.internal_chat_id),
    (SELECT id FROM web_operations WHERE :turn<>'' AND conversation_uuid=:conv AND turn_uuid=:turn LIMIT 1),
    (SELECT id FROM messages WHERE :turn<>'' AND chat_id=c.internal_chat_id AND turn_uuid=:turn LIMIT 1),
    (SELECT coalesce(max(id),0) FROM conversation_files)
    FROM web_conversations c WHERE c.conversation_uuid=:conv'''
_INSERT = '''INSERT INTO conversation_files
    (conversation_uuid,turn_uuid,task_uuid,call_id,kind,path,identity,size_bytes,sha256,detail,created_at)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11
    WHERE EXISTS (SELECT 1 FROM web_conversations WHERE id=?12 AND conversation_uuid=?1)
    AND (?13 IS NULL OR EXISTS (SELECT 1 FROM rath_tasks WHERE id=?13 AND parent_session_uuid=?1))
    AND (?14 IS NULL OR EXISTS (SELECT 1 FROM web_operations WHERE id=?14 AND conversation_uuid=?1))
    AND (?15 IS NULL OR EXISTS (SELECT 1 FROM messages WHERE id=?15))
    AND (?16>=?17 OR ?5 IN ('reference','delivered') OR NOT EXISTS (
        SELECT 1 FROM conversation_files WHERE conversation_uuid=?1 AND path=?6
        AND id>?16 AND id<=?17 AND kind NOT IN ('reference','delivered')))'''


async def _scope(db, owner):
    conv, turn, task, _ = owner
    return await db.conn.execute_fetchall(_SCOPE, dict(conv=conv, turn=turn, task=task))


class _Call:
    def __init__(self, db, owner):
        self.scope = asyncio.create_task(_scope(db, owner), context=Context())
        self.deadline = asyncio.get_running_loop().time() + _RETRY_SECONDS
        self.ready = asyncio.Event()
        self.done = asyncio.get_running_loop().create_future()
        self.rows = ()
        self.chars = 0
        self.guards = {}
        self.holds = None


def _finish_holds(batch, saved):
    for call in batch:
        if call.guards:
            if saved:
                call.holds.release(call.guards)
            else:
                call.holds.retain(call.guards)


class Registrations:
    def __init__(self, db):
        self.db = db
        self.pending = deque()
        self.worker = None
        self.closing = False
        self.rows = self.chars = 0
        self._written = OrderedDict()

    def reserve(self, owner):
        # Reserve BEFORE awaiting stat/hash. Neither a faster observation nor
        # a new foreground write may overtake a deferred older version.
        if self.closing or len(self.pending) >= _MAX_CALLS:
            return None
        call = _Call(self.db, owner)
        self.pending.append(call)
        if self.worker is None:
            # Do not inherit tool, secret or request ContextVars into the drain.
            self.worker = asyncio.create_task(self._run(), name='conversation-files', context=Context())
        return call

    def submit(self, call, rows, guards, holds):
        chars = sum(len(row[5]) + len(row[9]) for row in rows)
        if call.done.done() or self.rows + len(rows) > _MAX_ROWS or self.chars + chars > _MAX_CHARS:
            return False
        self.rows += len(rows)
        self.chars += chars
        call.rows, call.chars = tuple(rows), chars
        call.guards, call.holds = guards.copy(), holds
        call.ready.set()
        return True

    async def _insert(self, conn, values):
        # The queue owns FIFO order, not the entire database. Reject a version
        # overtaken by an independent writer during observation/lock wait. The
        # upper bound exempts earlier rows of *this* batch; _written exempts
        # earlier batches in the same drain. No reliance on second timestamps.
        [(before,)] = await conn.execute_fetchall('SELECT coalesce(max(id),0) FROM conversation_files')
        await conn.executemany(_INSERT, [(*row, before) for row in values])
        return await conn.execute_fetchall('''SELECT id,conversation_uuid,path FROM conversation_files
            WHERE id>? AND kind NOT IN ('reference','delivered') ORDER BY id''', (before,))

    async def _write(self, batch):
        values = []
        scopes = await asyncio.gather(*(call.scope for call in batch))
        for call, scope in zip(batch, scopes, strict=True):
            if scope:
                *anchors, floor = scope[0]
                for row in call.rows:
                    seen = max(floor, self._written.get((row[0], row[5]), 0))
                    values.append((*row, *anchors, seen))
        if not values:
            return
        delay = .025
        while True:
            try:
                async with self.db.write_transaction(label='conversation-files', wait_timeout_s=.25,
                                                     sqlite_busy_timeout_ms=25) as conn:
                    inserted = await self._insert(conn, values)
                for number, conv, path in inserted:
                    self._written[conv, path] = number
                    self._written.move_to_end((conv, path))
                    if len(self._written) > _MAX_ROWS:
                        self._written.popitem(last=False)
                return
            except SQLiteWriterTimeout:
                pass  # App lock: nothing was queued on the native writer.
            except sqlite3.OperationalError as exc:
                if (getattr(exc, 'sqlite_errorcode', 0) & 255) not in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                    raise
            await asyncio.sleep(delay)
            delay = min(delay * 2, .25)

    async def _finish(self, batch, saved):
        if any(call.guards for call in batch):
            await drain_cleanup(asyncio.to_thread(_finish_holds, batch, saved))
        for call in batch:
            self.pending.popleft()
            self.rows -= len(call.rows)
            self.chars -= call.chars
            call.guards = {}
            call.done.set_result(saved)

    async def _run(self):
        try:
            while self.pending:
                first = self.pending[0]
                batch = []
                saved = False
                try:
                    async with asyncio.timeout_at(first.deadline):
                        await first.ready.wait()
                        n = 0
                        for call in self.pending:
                            # Do not make fresh calls inherit an almost-expired retry budget.
                            if not call.ready.is_set() or call.deadline - first.deadline > .25:
                                break
                            if batch and n + len(call.rows) > _BATCH_ROWS:
                                break
                            batch.append(call)
                            n += len(call.rows)
                        await self._write(batch)
                    saved = True
                except Exception as exc:
                    if not batch:
                        batch = [first]
                    for call in batch:
                        call.scope.cancel()
                    await asyncio.gather(*(call.scope for call in batch), return_exceptions=True)
                    log.warning('会话文件补登记失败', 调用数=len(batch), 错误=type(exc).__name__)
                await self._finish(batch, saved)
        finally:
            if self.pending:
                self.closing = True
                remaining = list(self.pending)
                for call in remaining:
                    call.scope.cancel()
                await asyncio.gather(*(call.scope for call in remaining), return_exceptions=True)
                await self._finish(remaining, False)
                log.warning('停止会话文件登记，已保留未确认的引用', 调用数=len(remaining))
            self._written.clear()
            self.worker = None

    async def close(self):
        self.closing = True
        worker = self.worker
        if worker is not None:
            _, pending = await asyncio.wait([worker], timeout=_CLOSE_SECONDS)
            if pending and not worker.cancelling():
                worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)
