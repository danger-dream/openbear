"""Controller-only durable receipts. All writers are serialized by Runner."""
from __future__ import annotations

import json
import shutil

import aiosqlite

from .process import encode, now
from .protocol import ACTIVE


class Ledger:
    def __init__(self, root):
        self.root = root
        self.db = None

    async def start(self):
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.db = await aiosqlite.connect(self.root / 'runs.db', isolation_level=None)
        await self.db.executescript('''
            CREATE TABLE IF NOT EXISTS runs(
              id TEXT PRIMARY KEY, scope TEXT, app TEXT, operation TEXT, request TEXT,
              created INTEGER, active INTEGER, record BLOB,
              UNIQUE(scope,app,operation,request));
            CREATE INDEX IF NOT EXISTS by_time ON runs(created);
            CREATE INDEX IF NOT EXISTS by_scope ON runs(scope,created);
            CREATE INDEX IF NOT EXISTS running ON runs(active) WHERE active=1;
            CREATE TABLE IF NOT EXISTS revoked(app TEXT,scope TEXT, PRIMARY KEY(app,scope));
            CREATE TABLE IF NOT EXISTS residents(app TEXT PRIMARY KEY, route TEXT, spec BLOB);
            CREATE TABLE IF NOT EXISTS stops(route TEXT, app TEXT, scope TEXT, PRIMARY KEY(route,app,scope));
        ''')

    async def close(self):
        if self.db:
            await self.db.close()

    async def save(self, r):
        await self.db.execute('''INSERT INTO runs VALUES (?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET active=excluded.active,record=excluded.record''',
            (r['runId'], r['_scope'], r['appId'], r['operation'], r['_request'], r['createdAt'],
             int(r['state'] in ACTIVE), encode(r)))

    async def find(self, r):
        rows = await self.db.execute_fetchall('''SELECT record FROM runs
            WHERE scope=? AND app=? AND operation=? AND request=?''',
            (r['_scope'], r['appId'], r['operation'], r['_request']))
        if rows:
            old = json.loads(rows[0][0])
            if old['_digest'] != r['_digest'] or old['_slots'] != r['_slots']:
                raise ValueError('request_conflict')
            return old

    async def get(self, run_id, scope):
        if not isinstance(run_id, str):
            raise ValueError('task_not_found')
        rows = await self.db.execute_fetchall('SELECT record FROM runs WHERE id=? AND scope=?', (run_id, scope))
        if not rows:
            raise ValueError('task_not_found')
        return json.loads(rows[0][0])

    async def active(self):
        return [json.loads(row[0]) for row in await self.db.execute_fetchall('SELECT record FROM runs WHERE active=1')]

    async def recent(self, scope):
        async with self.db.execute('''SELECT record FROM runs WHERE scope=?
                ORDER BY active DESC, created DESC LIMIT 100''', (scope,)) as cur:
            async for row in cur:
                yield json.loads(row[0])

    async def suspended(self, app_id):
        rows = await self.db.execute_fetchall('''SELECT record FROM runs WHERE app=? AND active=0
                AND json_extract(CAST(record AS TEXT),'$.state') IN ('paused','waiting')''', (app_id,))
        return [json.loads(row[0]) for row in rows]

    async def residents(self, route):
        rows = await self.db.execute_fetchall('SELECT spec FROM residents WHERE route=?', (route,))
        return [json.loads(row[0]) for row in rows]

    async def keep(self, app, route, spec):
        await self.db.execute('INSERT OR REPLACE INTO residents VALUES (?,?,?)', (app, route, encode(spec)))

    async def stop(self, route, app, scope):
        await self.db.execute('INSERT OR IGNORE INTO stops VALUES (?,?,?)', (route, app, scope))

    async def pending_stops(self, route):
        return await self.db.execute_fetchall('SELECT app,scope FROM stops WHERE route=?', (route,))

    async def stopped(self, route, app, scope):
        await self.db.execute('DELETE FROM stops WHERE route=? AND app=? AND scope=?', (route, app, scope))

    async def revoke(self, app_id, scope):
        if scope == 'owner':
            await self.db.execute('DELETE FROM residents WHERE app=?', (app_id,))
        if scope.startswith('guest:'):
            await self.db.execute('INSERT OR IGNORE INTO revoked VALUES (?,?)', (app_id, scope))

    async def admit(self, record):
        scope = record['_scope']
        app = record['appId']
        guest = scope.startswith('guest:')
        share = scope.rsplit(':', 1)[0] + ':' if guest else ''
        if guest and await self.db.execute_fetchall('SELECT 1 FROM revoked WHERE app=? AND scope IN (?,?)',
                                                    (app, scope, share)):
            raise ValueError('permission_required')
        if shutil.disk_usage(self.root).free < 64 << 20:
            raise ValueError('quota_exceeded')
        rows = await self.db.execute_fetchall('SELECT scope,app,active FROM runs WHERE active=1 OR created>?',
                                              (now() - 60_000,))
        if (len(rows) >= 180 or sum(r[2] for r in rows) >= 16 or
                sum(r[1] == app for r in rows) >= 60 or sum(r[2] for r in rows if r[1] == app) >= 6):
            raise ValueError('quota_exceeded')
        # Stop admitting work before receipt history crowds out the host. Do not
        # erase previous receipts (including idempotency keys) to make room.
        disk = await self.db.execute_fetchall('''SELECT SUM(length(record)),
            SUM(CASE WHEN app=? THEN length(record) END),
            SUM(CASE WHEN substr(scope,1,length(?))=? THEN length(record) END) FROM runs''', (app, share, share))
        total, app_size, shared = (v or 0 for v in disk[0])
        if total >= 2 << 30 or app_size >= 512 << 20 or (guest and shared >= 128 << 20):
            raise ValueError('quota_exceeded')
        if guest:
            group = [r for r in rows if r[0].startswith(share)]
            if len(group) >= 30 or sum(r[2] for r in group) >= 3 or any(r[2] and r[0] == scope for r in group):
                raise ValueError('quota_exceeded')
