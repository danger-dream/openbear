"""Owner-only preview and grants. Anonymous visits have a separate dispatcher and ledger."""
from __future__ import annotations

import asyncio
import contextlib
import json
import re
import secrets
import sqlite3
import time
from collections import deque

from aiohttp import web

from ..execution.protocol import ACTIVE
from ..store import digest
from .ledger import Ledger, now
from .policy import prepare
from .projection import columns

_ERRORS = {
    'unavailable': (410, '链接已失效或访客会话已结束，请重新打开分享链接。'),
    'forbidden': (403, '此分享未开放该操作或记录。'),
    'invalid_input': (400, '请检查输入内容。'),
    'busy': (429, '访问过于频繁，请稍后再试。'),
    'failed': (503, '操作暂时不可用，已保留现有结果。'),
}
_KEYS = {'open': {'token'}, 'alive': {'session'}}
_HEADERS = {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer'}


def _identifier(value, length=100):
    if not isinstance(value, str) or not 1 <= len(value) <= length or not re.fullmatch(r'[\w.\-]+', value):
        raise ValueError('invalid_input')
    return value


class Shares:
    def __init__(self, service):
        self.service = service
        self.db = Ledger(service.root)
        self._guard = getattr(service, '_guard', asyncio.Lock())
        self._sweeping = asyncio.Lock()
        self._previews = {}
        self._timer = self._worker = None
        self._closed = False
        self._requests = deque()
        self._inflight = 0

    async def _run(self, fn, *args):
        return await asyncio.to_thread(self.db.execute, fn, *args)

    async def start(self):
        self._closed = False
        await self._sweep()

    async def close(self):
        self._closed = True
        if self._timer:
            self._timer.cancel()
        if self._worker:
            await self._worker

    def _schedule(self, seconds):
        if self._timer:
            self._timer.cancel()
        if not self._closed:
            self._timer = asyncio.get_running_loop().call_later(max(0, seconds), self._wake)

    def _wake(self):
        if not self._closed:
            self._worker = asyncio.create_task(self._sweep())

    async def _stop(self, grant):
        runner = self.service.runner
        scope = 'guest:' + grant['id'] + ':'
        await runner.revoke(grant['app'], scope=scope)
        for row in await self._run(self.db.tasks, grant['id']):
            task = await runner.task(row['run'], scope=scope + row['visitor'])
            if task['state'] in ACTIVE:
                return
        await self._run(self.db.stopped, grant['id'])

    async def _sweep(self):
        async with self._sweeping:
            try:
                pending, expires = await self._run(self.db.sweep)
            except (sqlite3.Error, OSError):
                self._schedule(3)
                return
            if pending or expires:
                delay = (expires - now()) / 1000 if expires else 3
                self._schedule(min(delay, 3 if pending else 3600))
            for grant in pending:
                # Access is already closed atomically. Never claim a task is
                # stopped on an executor error; retry verification separately.
                with contextlib.suppress(ValueError, OSError, RuntimeError, sqlite3.Error):
                    await self._stop(grant)

    async def revoke_all(self, app_id):
        await self._run(self.db.close, app_id)
        for key, item in list(self._previews.items()):
            if item[1] == app_id:
                self._previews.pop(key)
        await self._sweep()

    async def _prepare(self, app_id, params):
        doc = await asyncio.to_thread(self.service.store.get, app_id, params['version'])
        return await asyncio.to_thread(prepare, doc, params)

    async def owner(self, action, params):
        app_id = _identifier(params['appId'])
        if action == 'share_list':
            await self._sweep()
            doc = await asyncio.to_thread(self.service.store.get, app_id, params.get('version'))
            return {'interactive': True, 'shares': await self._run(self.db.listing, app_id),
                    'columns': await asyncio.to_thread(columns, doc),
                    'operations': []}
        if action == 'share_preview':
            config, projection, masked = await self._prepare(app_id, params)
            key = secrets.token_urlsafe(24)
            if len(self._previews) >= 32:
                self._previews.pop(next(iter(self._previews)))
            self._previews[key] = (now() + 600_000, app_id, config, digest(projection))
            return {'previewId': key, 'doc': projection, 'maskedPaths': masked}
        # Serialize grant changes with the host's delete/trust transition.
        async with self._guard:
            if action == 'share_revoke':
                await self._run(self.db.close, app_id, _identifier(params['shareId']))
                result = {}
            elif action == 'share_create':
                item = self._previews.pop(params.get('previewId'), None)
                if not item or item[0] <= now() or item[1] != app_id or params.get('confirm') is not True:
                    raise ValueError('preview_expired')
                config, projection, _ = await self._prepare(app_id, dict(item[2], version=params['version']))
                if digest(projection) != item[3]:
                    raise ValueError('version_conflict')
                result = await self._run(self.db.create, app_id, config, projection)
            else:
                raise ValueError('unknown_action')
        await self._sweep()
        result['shares'] = await self._run(self.db.listing, app_id)
        return result

    async def _dispatch(self, payload):
        if not isinstance(payload, dict) or not isinstance(payload.get('action'), str):
            raise ValueError('invalid_input')
        kind = payload['action']
        if kind not in _KEYS or payload.keys() - _KEYS[kind] - {'action'}:
            raise ValueError('forbidden')
        if kind == 'open':
            result = await self._run(self.db.open, _identifier(payload.get('token')))
            # Never advertise old guest actions, including to cached clients.
            result['doc']['operations'] = []
            return result
        grant = await self._run(self.db.session, _identifier(payload.get('session')))
        return {'now': now(), 'expiresAt': grant['expires']}

    async def guest(self, request):
        """No cookies, login, conversation, owner dispatcher, URL bearer or raw errors."""
        try:
            if (request.method != 'POST' or request.content_type != 'application/json'
                    or request.headers.get('Content-Encoding') or not 0 < (request.content_length or 0) <= 8192):
                raise ValueError('invalid_input')
            stamp = time.monotonic()
            while self._requests and self._requests[0] <= stamp - 1:
                self._requests.popleft()
            if len(self._requests) >= 100 or self._inflight >= 24:
                raise ValueError('busy')
            self._requests.append(stamp)
            self._inflight += 1
            try:
                raw = await asyncio.wait_for(request.content.readexactly(request.content_length), 5)
                try:
                    payload = json.loads(raw)
                except (ValueError, RecursionError):
                    raise ValueError('invalid_input') from None
                result = await self._dispatch(payload)
                return web.json_response(result, headers=_HEADERS)
            finally:
                self._inflight -= 1
        except Exception as exc:
            code = str(exc) if isinstance(exc, ValueError) and str(exc) in _ERRORS else 'failed'
            status, message = _ERRORS[code]
            return web.json_response({'code': code, 'message': message}, status=status, headers=_HEADERS)
