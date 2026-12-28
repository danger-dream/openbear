"""Result links and visitor sessions. Old task receipts are kept for revocation only."""
from __future__ import annotations

import json
import secrets
import sqlite3
import time
from contextlib import closing

from ..store import digest, encode

_SCHEMA = '''
CREATE TABLE IF NOT EXISTS grants (
    id TEXT PRIMARY KEY, app TEXT NOT NULL, version INTEGER NOT NULL, bearer TEXT UNIQUE,
    config TEXT NOT NULL, doc TEXT, expires INTEGER NOT NULL, created INTEGER NOT NULL,
    status TEXT DEFAULT 'active', stopping INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS visitors (
    id TEXT PRIMARY KEY, share TEXT NOT NULL, bearer TEXT UNIQUE, touched INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audience ON visitors(share,touched);
CREATE TABLE IF NOT EXISTS receipts (
    share TEXT NOT NULL, visitor TEXT NOT NULL, request TEXT NOT NULL, stamp TEXT NOT NULL,
    operation TEXT NOT NULL, created INTEGER NOT NULL, run TEXT, result TEXT,
    PRIMARY KEY(share,visitor,request)
);
CREATE INDEX IF NOT EXISTS visitor_tasks ON receipts(share,visitor,run);
'''


def now():
    return time.time_ns() // 1_000_000


def _summary(row):
    return {'shareId': row['id'], 'version': row['version'], 'createdAt': row['created'], 'expiresAt': row['expires'],
            'status': row['status'] if row['status'] != 'active' or row['expires'] > now() else 'expired',
            'stopping': bool(row['stopping']), 'interactive': False, **json.loads(row['config']),
            'operations': [], 'bindings': {}, 'calls': 0, 'used': 0}


class Ledger:
    def __init__(self, root):
        self.root = root
        self.ready = False

    def execute(self, fn, *args):
        if not self.ready:
            self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.root / 'sharing.sqlite3', timeout=3)) as db:
            db.row_factory = sqlite3.Row
            if not self.ready:
                db.executescript(_SCHEMA)
                self.ready = True
            with db:
                db.execute('BEGIN IMMEDIATE')
                return fn(db, *args)

    @staticmethod
    def listing(db, app):
        return [_summary(r) for r in db.execute('''SELECT id,version,created,expires,status,stopping,config
            FROM grants WHERE app=?
            ORDER BY (status='active') DESC,stopping DESC,created DESC LIMIT 100''', (app,))]

    @staticmethod
    def create(db, app, config, doc):
        stamp = now()
        if previous := config['replaceId']:
            Ledger.close(db, app, previous, replacing=True)
        if db.execute("SELECT count(*) FROM grants WHERE status='active' AND app=?", (app,)).fetchone()[0] >= 20:
            raise ValueError('quota_exceeded')
        # Older readers expect explicit empty grants when they expire a result link.
        config = dict(config, operations=[], bindings={}, calls=0)
        ident, token = secrets.token_hex(16), secrets.token_urlsafe(32)
        expires = stamp + config['hours'] * 3600_000
        db.execute('INSERT INTO grants(id,app,version,bearer,config,doc,expires,created) VALUES(?,?,?,?,?,?,?,?)',
                   (ident, app, doc['version'], digest(token), encode(config), encode(doc), expires, stamp))
        return {'shareId': ident, 'path': '/inner-app-share#' + token, 'expiresAt': expires}

    @staticmethod
    def close(db, app, ident='', *, replacing=False):
        if ident and not db.execute("SELECT 1 FROM grants WHERE app=? AND id=? AND status='active' AND expires>?",
                                    (app, ident, now() if replacing else 0)).fetchone():
            raise ValueError('share_conflict')
        rows = db.execute('''SELECT id,config,expires FROM grants WHERE status='active' AND
            ((? IS NULL AND expires<=?) OR (app=? AND (?='' OR id=?)))''', (app, now(), app, ident, ident)).fetchall()
        for row in rows:
            key = row['id']
            config = json.loads(row['config'])
            config.pop('bindings', None)
            status = 'expired' if row['expires'] <= now() else 'revoked'
            db.execute('''UPDATE grants SET status=?,bearer=NULL,doc=NULL,config=?,stopping=? WHERE id=?''',
                       (status, encode(config), int(bool(config.get('operations'))), key))
            db.execute('DELETE FROM visitors WHERE share=?', (key,))
            db.execute('UPDATE receipts SET result=NULL WHERE share=?', (key,))

    @staticmethod
    def sweep(db):
        Ledger.close(db, None)
        pending = [dict(r) for r in db.execute('SELECT id,app FROM grants WHERE stopping')]
        expires = db.execute("SELECT min(expires) FROM grants WHERE status='active'").fetchone()[0]
        return pending, expires

    @staticmethod
    def tasks(db, ident):
        return db.execute('SELECT visitor,run FROM receipts WHERE share=? AND run IS NOT NULL', (ident,)).fetchall()

    @staticmethod
    def stopped(db, ident):
        db.execute('UPDATE grants SET stopping=0 WHERE id=?', (ident,))

    @staticmethod
    def open(db, token):
        stamp = now()
        row = db.execute("SELECT id,doc,expires FROM grants WHERE bearer=? AND status='active' AND expires>?",
                         (digest(token), stamp)).fetchone()
        if not row:
            raise ValueError('unavailable')
        ident = row['id']
        db.execute('DELETE FROM visitors WHERE share=? AND touched<=?', (ident, stamp - 1800_000))
        if db.execute('SELECT count(*) FROM visitors WHERE share=?', (ident,)).fetchone()[0] >= 100:
            raise ValueError('busy')
        session = secrets.token_urlsafe(32)
        db.execute('INSERT INTO visitors VALUES(?,?,?,?)', (secrets.token_hex(16), ident, digest(session), stamp))
        return {'session': session, 'doc': json.loads(row['doc']), 'expiresAt': row['expires'], 'now': stamp}

    @staticmethod
    def session(db, session):
        stamp = now()
        row = db.execute('''SELECT g.expires,v.touched,v.id AS visitor
            FROM visitors v JOIN grants g ON v.share=g.id WHERE v.bearer=? AND g.status='active'
            AND g.expires>? AND v.touched>?''', (digest(session), stamp, stamp - 1800_000)).fetchone()
        if not row:
            raise ValueError('unavailable')
        if stamp - row['touched'] >= 30_000:
            db.execute('UPDATE visitors SET touched=? WHERE id=?', (stamp, row['visitor']))
        return row
