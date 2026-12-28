"""OpenBear controller-facing task API. Application code only runs in workers."""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import time
import uuid
from copy import deepcopy
from pathlib import Path

from .ledger import Ledger
from .pool import Pool
from .process import encode, now
from .protocol import ACTIVE, check_scope, digest, interrupt, make_job, matches, public


def _disabled(reason):
    return {'local': False, 'restricted': False, 'localReason': reason, 'restrictedReason': reason}


class Runner:
    def __init__(self, root: Path):
        self.root = Path(root).resolve()
        self.endpoint = os.environ.get('OPENBEAR_INNER_EXECUTOR_SOCKET')
        self.route = digest(self.endpoint or 'local')
        self.db = Ledger(self.root)
        self.lock = asyncio.Lock()
        self.pending = {}
        self.submitting = set()
        self._caps = _disabled('executor_not_started')
        self._watcher = self._file = self.pool = None
        self._online = False
        self._retry = 0
        self._pins = {}
        self._renew = 0
        self._wake = asyncio.Event()
        self._closing = False

    def capabilities(self) -> dict:
        return {**deepcopy(self._caps), 'executor': 'companion' if self.endpoint else 'process'}

    async def start(self):
        from .companion import Remote, lock_directory
        async with self.lock:
            if self._watcher:
                return
            self._closing = False
            self._wake.clear()
            try:
                self._file = lock_directory(self.root)
            except ImportError:
                self._caps = _disabled('platform_unsupported')
                await self.db.start()
                for record in await self.db.active():
                    await self._uncertain(record)
                self._watcher = asyncio.create_task(self._watch())
                return
            try:
                await self.db.start()
                if self.endpoint:
                    self.pool = Remote(self.endpoint)
                    await self._connect()
                else:
                    self.pool = Pool(self.root / 'work')
                    self._caps = await self.pool.start()
                    self._online = True
                for record in await self.db.active():
                    self.pending[record['runId']] = record
                    await self._sync(record)
                await self._restore_residents()
                self._watcher = asyncio.create_task(self._watch())
            except BaseException:
                if isinstance(self.pool, Pool):
                    await self.pool.close()
                await self.db.close()
                self._file.close()
                raise

    def _offline(self, exc):
        reason = str(exc) if str(exc) in ('executor_incompatible', 'executor_generation_changed') else 'executor_offline'
        if isinstance(exc, PermissionError):
            reason = 'executor_identity_mismatch'
        self._caps = _disabled(reason)
        self._online = False
        self._retry = time.monotonic() + 2

    async def _connect(self):
        try:
            caps = await self.pool.start()
            if not self._online:
                # Revoke before allowing even an idle resident to serve again.
                for app, scope in await self.db.pending_stops(self.route):
                    await self.pool.revoke(app, scope)
                    await self.db.stopped(self.route, app, scope)
            self._caps = caps
            self._online = True
            self._retry = time.monotonic() + 3
        except (OSError, ValueError, AttributeError, TypeError) as exc:
            self._offline(exc)

    async def _watch(self):
        while not self._closing:
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._wake.wait(), 0.12 if self.pending else 1)
            self._wake.clear()
            async with self.lock:
                if self._closing:
                    break
                if self.endpoint and self.pool and time.monotonic() >= self._retry:
                    reconnecting = not self._online
                    await self._connect()
                    if reconnecting and self._online:
                        await self._restore_residents()
                if self._online and self._pins and time.monotonic() >= self._renew:
                    try:
                        await self.pool.pin(list(self._pins.values()))
                        self._renew = time.monotonic() + 5
                    except (ValueError, OSError) as exc:
                        self._offline(exc)
                for record in list(self.pending.values()):
                    await self._sync(record)

    async def _save(self, record):
        await self.db.save(record)
        if record['state'] in ACTIVE:
            self.pending[record['runId']] = record
        else:
            self.pending.pop(record['runId'], None)

    async def _sync(self, record):
        ticket = record['_ticket']
        if record['_route'] != self.route or not self._online:
            await self._uncertain(record)
            return
        try:
            fresh = await self.pool.read(ticket, record.get('_stop'))
        except (OSError, ValueError) as exc:
            self._offline(exc)
            await self._uncertain(record)
            return
        if fresh is None:
            # A missing receipt is never a license to run again. Even a queued
            # dispatch could have taken effect before the first poll arrived.
            interrupt(record, 'executor_interrupted')
            await self._save(record)
            return
        if fresh.get('_ticket') != ticket or fresh.get('runId') != record['runId']:
            await self._uncertain(record)
            return
        if record.get('_stop') and fresh['state'] in ACTIVE:
            fresh.update(state='cancelling', _stop=record['_stop'])
        if fresh['state'] != record['state'] or fresh['seq'] != record.get('_seen'):
            # Controller-only transitions (verifying/cancelling) consume cursor
            # positions too. Don't hide a later worker step behind an old cursor.
            seen = record['_seen']
            previous = {s.get('_workerSeq', s['seq']): s['seq'] for s in record['steps']}
            for step in fresh['steps']:
                n = step['seq']
                step['_workerSeq'] = n
                step['seq'] = previous.get(n, record['seq'] + n - seen)
            fresh['_seen'] = fresh['seq']
            fresh['seq'] = record['seq'] + max(1, fresh['seq'] - seen)
            await self._save(fresh)
        elif fresh.get('usage'):
            record['usage'] = fresh['usage']
        if fresh['state'] not in ACTIVE:
            with contextlib.suppress(OSError, ValueError):
                await self.pool.ack(ticket)

    async def _uncertain(self, record):
        if record['state'] != 'verifying':
            record.update(state='verifying', error='executor_offline', seq=record['seq'] + 1)
            await self._save(record)

    async def close(self):
        if not self._watcher:
            return
        self._closing = True
        self._wake.set()
        await asyncio.gather(*self.submitting, return_exceptions=True)
        await self._watcher
        async with self.lock:
            try:
                # A companion retains ownership only through its short lease;
                # the next controller can claim it without a second dispatch.
                if isinstance(self.pool, Pool):
                    await self.pool.close()
                for record in list(self.pending.values()):
                    await self._sync(record)
            finally:
                self._watcher = None
                self._online = False
                self._caps = _disabled('executor_not_started')
                self.pending.clear()
                self._pins.clear()
                await self.db.close()
                if self._file:
                    self._file.close()

    async def submit(self, doc, action, args, *, scope: str, request_id: str, bindings: dict,
                     restricted: bool) -> dict:
        return await self._submit(doc, action, args, scope, request_id, bindings, restricted)

    async def resume(self, run_id, doc, action, args, *, scope: str, request_id: str,
                     bindings: dict, restricted: bool) -> dict:
        """Explicit, newly authorized restart from a validated checkpoint, never an implicit retry."""
        return await self._submit(doc, action, args, scope, request_id, bindings, restricted, run_id)

    async def _submit(self, doc, action, args, scope, request_id, bindings, restricted, resume_id=None):
        if not self._watcher or self._closing:
            raise ValueError('executor_not_started')
        # Freeze inputs before yielding; neither bindings nor arguments are persisted.
        record, request = make_job(doc, action, args, scope, request_id, bindings, restricted)
        request = json.loads(encode(request))
        work = asyncio.create_task(self._dispatch(record, request, resume_id))
        self.submitting.add(work)
        work.add_done_callback(self.submitting.discard)
        result = await asyncio.shield(work)
        if result['mode'] in ('call', 'resident', 'service'):
            until = time.monotonic() + 0.6
            while result['state'] in ('queued', 'running') and time.monotonic() < until:
                await asyncio.sleep(0.04)
                result = await self.task(result['runId'], scope=scope)
        return result

    async def _dispatch(self, record, request, resume_id):
        async with self.lock:
            if self._closing:
                raise ValueError('executor_not_started')
            old = await self.db.find(record)
            if old and resume_id is None:
                return public(old)
            if resume_id is not None:
                if (not old or old['runId'] != resume_id or old['state'] not in ('paused', 'waiting')
                        or old.get('_checkpoint') is None or not record['_recoverable']):
                    raise ValueError('resume_unavailable')
                request.update(runId=resume_id, resume=old['_checkpoint'])
                record.update(runId=resume_id, createdAt=old['createdAt'], attempt=old['attempt'] + 1,
                              seq=old['seq'] + 1, steps=public(old)['steps'], progress=old['progress'],
                              outputs=old['outputs'], _checkpoint=old['_checkpoint'], _offset=old['_offset'])
            key = 'restricted' if record['restricted'] else 'local'
            if not self._caps.get(key):
                raise ValueError(self._caps.get(key + 'Reason') or 'executor_unavailable')
            return await self._send(record, request)

    async def _send(self, record, request):
        await self.db.admit(record)
        record['_route'] = self.route
        record['_seen'] = record['seq']
        await self._save(record)
        try:
            await self.pool.dispatch(record, request)
            self._wake.set()
        except (ValueError, OSError) as exc:
            if str(exc) in ('quota_exceeded', 'executor_unavailable', 'restricted_unavailable', 'request_too_large'):
                record.update(state='failed', error=str(exc), seq=record['seq'] + 1, finishedAt=now())
                await self._save(record)
            else:
                self._offline(exc)
                await self._uncertain(record)
        return public(record)

    async def keep_resident(self, doc, action):
        """Trusted host only, AFTER a distinct owner approval to restore at startup."""
        if (doc.get('trusted') is not True or doc.get('deleted') or action.get('requires')
                or action.get('mode') not in ('resident', 'service')):
            raise ValueError('resident_unsupported')
        record, request = make_job(doc, action, {}, 'owner', 'warmup', {}, False)
        request.update(output=None, warmup=True)
        async with self.lock:
            if not self._caps['local'] or self._closing:
                raise ValueError('executor_unavailable')
            app = record['appId']
            if app in self._pins or len(self._pins) >= self._caps['limits']['concurrent']:
                raise ValueError('resident_conflict')
            spec = [record, request]
            await self.db.keep(app, self.route, spec)
            try:
                return await self._warmup(record, request)
            except ValueError:
                self._pins.pop(app, None)
                await self.db.revoke(app, 'owner')
                raise

    async def _restore_residents(self):
        if self._caps['local']:
            for record, request in await self.db.residents(self.route):
                with contextlib.suppress(ValueError):
                    await self._warmup(record, request)

    async def _warmup(self, record, request):
        # Import the approved, immutable version; never replay an old handler or its arguments.
        ticket = uuid.uuid4().hex
        record.update(_ticket=ticket, _request=digest(ticket), runId='run_' + uuid.uuid4().hex,
                      createdAt=now(), warmup=True)
        request.update(runId=record['runId'])
        self._pins[record['appId']] = record['_code']
        self._renew = 0
        return await self._send(record, request)

    async def task(self, run_id, *, scope: str, after=0):
        check_scope(scope)
        if type(after) is not int or after < 0:
            raise ValueError('invalid_cursor')
        async with self.lock:
            record = await self.db.get(run_id, scope)
            if run_id in self.pending:
                record = self.pending[run_id]
            return deepcopy(public(record, after))

    async def list(self, scope: str):
        check_scope(scope)
        async with self.lock:
            return [deepcopy(public(self.pending.get(r['runId'], r), summary=True))
                    async for r in self.db.recent(scope)]

    async def _cancel(self, record, reason):
        if record['state'] in ACTIVE:
            record.update(state='cancelling', _stop=reason, seq=record['seq'] + 1)
            await self._save(record)
            await self._sync(record)
        elif record['state'] in ('paused', 'waiting'):
            record.pop('_checkpoint', None)
            record.update(state='cancelled', error=reason, seq=record['seq'] + 1, finishedAt=now())
            await self._save(record)

    async def cancel(self, run_id, *, scope: str):
        check_scope(scope)
        async with self.lock:
            record = await self.db.get(run_id, scope)
            await self._cancel(record, 'cancelled')
            return public(await self.db.get(run_id, scope))

    async def revoke(self, app_id, *, scope: str):
        check_scope(scope, prefix=True)
        async with self.lock:
            if self.endpoint:
                await self.db.stop(self.route, app_id, scope)
            await self.db.revoke(app_id, scope)
            if scope == 'owner':
                self._pins.pop(app_id, None)
            for record in list(self.pending.values()) + await self.db.suspended(app_id):
                if matches(record, app_id, scope):
                    await self._cancel(record, 'revoked')
            if self._online:
                try:
                    await self.pool.revoke(app_id, scope)
                    if self.endpoint:
                        await self.db.stopped(self.route, app_id, scope)
                except (ValueError, OSError) as exc:
                    self._offline(exc)
            for record in list(self.pending.values()):
                if matches(record, app_id, scope):
                    await self._sync(record)
