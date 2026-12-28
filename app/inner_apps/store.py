"""Single-owner inner apps. UI revisions and samples are immutable; state is not.

The host, not the submitted document, owns identity, trust and delivery IDs.
Only the owner service may access this store; shares require a separate projection.
"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

_SCHEMA = """
CREATE TABLE IF NOT EXISTS apps (
    id TEXT PRIMARY KEY, latest INTEGER NOT NULL, created INTEGER NOT NULL,
    source TEXT NOT NULL, trusted INTEGER NOT NULL, starred INTEGER DEFAULT 0 NOT NULL,
    deleted INTEGER DEFAULT 0 NOT NULL, touched INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sidebar (
    app TEXT PRIMARY KEY REFERENCES apps(id), opened INTEGER, position INTEGER
);
CREATE TABLE IF NOT EXISTS samples (
    app TEXT REFERENCES apps(id), snapshot TEXT NOT NULL, data TEXT NOT NULL,
    kind TEXT NOT NULL, sampled INTEGER NOT NULL, PRIMARY KEY(app,snapshot)
);
CREATE TABLE IF NOT EXISTS revisions (
    app TEXT NOT NULL, version INTEGER NOT NULL, snapshot TEXT NOT NULL,
    display TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, view TEXT NOT NULL,
    updated INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY(app,version),
    FOREIGN KEY(app,snapshot) REFERENCES samples(app,snapshot)
);
CREATE TABLE IF NOT EXISTS receipts (
    request TEXT PRIMARY KEY, fingerprint TEXT NOT NULL,
    app TEXT NOT NULL, version INTEGER NOT NULL, display TEXT NOT NULL,
    FOREIGN KEY(app,version) REFERENCES revisions(app,version)
);
CREATE TABLE IF NOT EXISTS app_state (
    app TEXT REFERENCES apps(id), key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(app,key)
);
CREATE TABLE IF NOT EXISTS presentation_outbox (
    display TEXT PRIMARY KEY, conversation TEXT NOT NULL, turn TEXT NOT NULL,
    app TEXT NOT NULL, version INTEGER NOT NULL,
    FOREIGN KEY(app,version) REFERENCES revisions(app,version)
);
CREATE TABLE IF NOT EXISTS app_origins (
    app TEXT PRIMARY KEY REFERENCES apps(id), conversation TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
    conversation TEXT NOT NULL, app TEXT REFERENCES apps(id), touched INTEGER NOT NULL,
    PRIMARY KEY(conversation,app)
);
"""
_METADATA = """a.id AS appId, a.latest, a.created AS createdAt, a.source, a.trusted,
    a.starred, a.deleted, r.version, r.snapshot, r.display AS displayId,
    r.title, r.summary, r.view, r.updated AS updatedAt"""
_DISPLAY = ('appId', 'version', 'snapshot', 'title', 'summary', 'displayId')
_DEFAULTS = {'fields': {}, 'html': '', 'libs': [], 'manifest': {'actions': [], 'resources': {}}}


def display_for(doc):
    return {key: doc[key] for key in _DISPLAY} | {'intent': 'inline'}


def encode(value, *, sort_keys=False):
    try:
        text = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':'), sort_keys=sort_keys)
        text.encode('utf-8')
        return text
    except (ValueError, TypeError, RecursionError):
        raise ValueError('invalid_json') from None


def digest(value):
    return hashlib.sha256(encode(value, sort_keys=True).encode()).hexdigest()


def _now():
    return time.time_ns() // 1_000_000


def _meta(row):
    data = dict(row)
    for key in ('trusted', 'starred', 'deleted'):
        data[key] = bool(data[key])
    data['intent'] = 'inline'
    return data


def _version(value):
    if type(value) is not int or not 1 <= value < 2**63:
        raise ValueError('invalid_version')
    return value


def _app(db, app_id, deleted=False):
    if not isinstance(app_id, str) or not app_id:
        raise ValueError('invalid_app_id')
    row = db.execute('SELECT * FROM apps WHERE id=?', (app_id,)).fetchone()
    if row is None or (row['deleted'] and not deleted):
        raise ValueError('not_found')
    return row


def _get(db, app_id, version=None, *, deleted=False):
    app = _app(db, app_id, deleted)
    row = db.execute(f'''SELECT {_METADATA}, r.content, s.data, s.kind AS snapshotSource,
        s.sampled AS sampledAt FROM apps a JOIN revisions r ON r.app=a.id
        JOIN samples s ON s.app=r.app AND s.snapshot=r.snapshot
        WHERE a.id=? AND r.version=?''',
        (app_id, app['latest'] if version is None else _version(version))).fetchone()
    if row is None:
        raise ValueError('version_not_found')
    doc = _meta(row)
    doc.update(json.loads(doc.pop('content')))
    doc['data'] = json.loads(doc['data'])
    return doc


def _replay(db, request_id, fingerprint):
    if not request_id:
        return None
    row = db.execute('SELECT * FROM receipts WHERE request=?', (request_id,)).fetchone()
    if row is None:
        return None
    if row['fingerprint'] != fingerprint:
        raise ValueError('request_conflict')
    return _get(db, row['app'], row['version']) | {'displayId': row['display']}


def _record(db, doc, request_id, fingerprint, conversation, delivery_turn):
    if delivery_turn and conversation:
        db.execute('INSERT INTO presentation_outbox VALUES(?,?,?,?,?)',
                   (doc['displayId'], conversation, delivery_turn, doc['appId'], doc['version']))
    if request_id:
        db.execute('INSERT INTO receipts VALUES(?,?,?,?,?)',
                   (request_id, fingerprint, doc['appId'], doc['version'], doc['displayId']))
    if conversation:
        db.execute('INSERT OR REPLACE INTO conversations VALUES(?,?,?)',
                   (conversation, doc['appId'], _now()))
    return doc


class Store:
    def __init__(self, root: Path):
        self.root = Path(root)
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.path = self.root / 'inner-apps.sqlite3'
        with self._db() as db:
            db.executescript(_SCHEMA)

    @contextmanager
    def _db(self, *, write=False):
        db = None
        try:
            db = sqlite3.connect(self.path, timeout=10)
            db.row_factory = sqlite3.Row
            db.execute('PRAGMA foreign_keys=ON')
            with db:
                db.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
                yield db
        except sqlite3.Error:
            raise ValueError('store_unavailable') from None
        finally:
            if db is not None:
                db.close()

    def get(self, app_id, version=None, *, deleted=False):
        with self._db() as db:
            return _get(db, app_id, version, deleted=deleted)

    def list(self, query='', *, deleted=False):
        if not isinstance(query, str):
            raise ValueError('invalid_query')
        with self._db() as db:
            db.create_function('fold', 1, str.casefold)
            rows = db.execute(f'''SELECT {_METADATA}, b.opened AS lastOpenedAt, b.position AS favoriteOrder
                FROM apps a JOIN revisions r ON a.id=r.app AND a.latest=r.version
                LEFT JOIN sidebar b ON b.app=a.id WHERE a.deleted=?
                AND (?='' OR instr(fold(r.title),?) OR instr(fold(r.summary),?))
                ORDER BY a.touched DESC, a.rowid DESC''', (deleted, query, query.casefold(), query.casefold()))
            return [_meta(row) for row in rows]

    def creation_evidence(self, ids):
        """Creation is immutable. A conversation association alone only proves use."""
        origins, historical = {}, []
        with self._db() as db:
            rows = db.execute('''SELECT a.id, a.created, o.conversation AS origin,
                    c.conversation, r.display, q.request
                FROM apps a JOIN revisions r ON r.app=a.id AND r.version=1
                LEFT JOIN app_origins o ON o.app=a.id
                LEFT JOIN receipts q ON o.app IS NULL AND q.app=a.id AND q.display=r.display AND q.version=1
                LEFT JOIN conversations c ON q.app=c.app
                WHERE NOT a.deleted AND a.source='local' ''')
            for row in rows:
                app_id, created, origin, conversation, display, request = row
                if app_id not in ids:
                    continue
                if origin:
                    origins[app_id] = origin
                elif conversation and request:
                    if request.startswith('present:'):
                        historical.append((app_id, conversation, display, created, ''))
                    elif match := re.search(r'\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b', request):
                        # Older host scripts used the creating turn UUID in their
                        # receipt. Verify the actual tool execution in the host DB.
                        historical.append((app_id, conversation, '', created, match[0]))
        return origins, historical

    def opened(self, app_id):
        # Neither tool presentations (open) nor document reads are owner launches.
        with self._db(write=True) as db:
            _app(db, app_id)
            stamp = max(_now(), db.execute('SELECT coalesce(max(opened),0)+1 FROM sidebar').fetchone()[0])
            db.execute('''INSERT INTO sidebar(app,opened) VALUES(?,?)
                ON CONFLICT(app) DO UPDATE SET opened=excluded.opened''', (app_id, stamp))
            return stamp

    def reorder(self, ids):
        if not isinstance(ids, list) or not all(isinstance(key, str) and key for key in ids):
            raise ValueError('invalid_order')
        with self._db(write=True) as db:
            current = {r[0] for r in db.execute('SELECT id FROM apps WHERE starred AND NOT deleted')}
            if len(ids) != len(current) or set(ids) != current:
                raise ValueError('order_conflict')
            db.executemany('''INSERT INTO sidebar(position,app) VALUES(?,?)
                ON CONFLICT(app) DO UPDATE SET position=excluded.position''', enumerate(ids))

    def rename(self, app_id, title, base):
        title = title.strip() if isinstance(title, str) else ''
        if not 1 <= len(title) <= 160 or any(ord(c) < 32 or 0xd800 <= ord(c) <= 0xdfff for c in title):
            raise ValueError('invalid_title')
        with self._db(write=True) as db:
            app = _app(db, app_id)
            if _version(base) != app['latest']:
                raise ValueError('version_conflict')
            current = db.execute('SELECT title FROM revisions WHERE app=? AND version=?', (app_id, base)).fetchone()
            if current['title'] == title:
                return _get(db, app_id)
            db.create_function('fold', 1, lambda name: name.strip().casefold())
            if db.execute('''SELECT 1 FROM apps a JOIN revisions r ON a.id=r.app AND a.latest=r.version
                    WHERE NOT a.deleted AND a.id<>? AND fold(r.title)=? LIMIT 1''', (app_id, title.casefold())).fetchone():
                raise ValueError('title_conflict')
            # Keep prior receipts, samples and executable content byte-for-byte.
            now = _now()
            db.execute('''INSERT INTO revisions(app,version,snapshot,display,title,summary,view,updated,content)
                SELECT app,version+1,snapshot,?,?,summary,view,?,content FROM revisions
                WHERE app=? AND version=?''', ('d_' + uuid4().hex, title, now, app_id, base))
            db.execute('UPDATE apps SET latest=?,touched=? WHERE id=?', (base + 1, now, app_id))
            return _get(db, app_id)

    def versions(self, app_id):
        with self._db() as db:
            _app(db, app_id)
            return [display_for(row) for row in db.execute(f'''SELECT {_METADATA}
                FROM apps a JOIN revisions r ON r.app=a.id WHERE a.id=? ORDER BY r.version DESC''', (app_id,))]

    def pinned(self, conversation, *, limit=6):
        with self._db() as db:
            rows = db.execute('''SELECT a.id AS appId,r.title,r.version FROM app_state s
                JOIN apps a ON a.id=s.app JOIN revisions r ON r.app=a.id AND r.version=a.latest
                WHERE s.key=? AND s.value='true' AND NOT a.deleted ORDER BY a.touched DESC LIMIT ?''',
                ('pin:' + conversation, limit))
            return [dict(row) for row in rows]

    def associated(self, conversation):
        with self._db() as db:
            return [row[0] for row in db.execute('''SELECT app FROM conversations c JOIN apps a
                ON a.id=c.app WHERE conversation=? AND NOT a.deleted ORDER BY c.touched DESC''', (conversation,))]

    def replay(self, request_id, fingerprint):
        # Check before dereferencing ephemeral inputs; re-check in the writer transaction.
        with self._db() as db:
            return _replay(db, request_id, fingerprint)

    def pending_displays(self):
        with self._db() as db:
            return [dict(row) for row in db.execute('''SELECT o.conversation,o.turn,o.display AS displayId,
                o.app AS appId,o.version,r.title,r.summary,r.snapshot,'inline' AS intent
                FROM presentation_outbox o JOIN revisions r ON o.app=r.app AND o.version=r.version
                JOIN apps a ON o.app=a.id WHERE NOT a.deleted ORDER BY o.rowid''')]

    def acknowledge(self, display_id):
        with self._db(write=True) as db:
            db.execute('DELETE FROM presentation_outbox WHERE display=?', (display_id,))

    def open(self, app_id, version=None, *, request_id='', fingerprint='', conversation='', delivery_turn='', touch=True):
        fingerprint = fingerprint or digest(['open', app_id, version, conversation])
        with self._db(write=True) as db:
            if previous := _replay(db, request_id, fingerprint):
                return previous
            doc = _get(db, app_id, version)
            doc['displayId'] = 'd_' + uuid4().hex
            if touch:
                db.execute('UPDATE apps SET touched=? WHERE id=?', (_now(), app_id))
            return _record(db, doc, request_id, fingerprint, conversation, delivery_turn)

    def save(self, doc, *, app_id=None, base=None, source='local', request_id='',
             fingerprint='', conversation='', data_source='', sample_ref=None, delivery_turn=''):
        if source not in ('local', 'import') or data_source not in ('', 'json', 'path', 'ref'):
            raise ValueError('invalid_source')
        if not isinstance(doc, dict) or not all(isinstance(doc.get(k), str) and doc[k].strip()
                                                for k in ('title', 'summary', 'view')):
            raise ValueError('invalid_doc')
        if (app_id is None) != (base is None):
            raise ValueError('invalid_base')
        if not isinstance(doc.get('data', {}), (dict, list)):
            raise ValueError('invalid_data')
        data = encode(doc.get('data', {}))
        content = {k: doc.get(k, default) for k, default in _DEFAULTS.items()}
        if 'files' in doc:
            content['files'] = doc['files']
        body = encode(content)
        if request_id and not fingerprint:
            fingerprint = digest(['save', app_id, base, source, doc, conversation])
        with self._db(write=True) as db:
            if previous := _replay(db, request_id, fingerprint):
                return previous
            now = _now()
            if app_id is None:
                app_id = 'app_' + uuid4().hex
                db.execute('''INSERT INTO apps(id,latest,created,source,trusted,touched)
                              VALUES(?,0,?,?,?,?)''', (app_id, now, source, source == 'local', now))
                version = 1
                if source == 'local':
                    creator = conversation
                    if not creator and request_id.startswith('studio:'):
                        # Apps.commit runs via asyncio.to_thread, which carries the host's
                        # tool context. Never take a conversation ID from a draft file.
                        from app.tools.base import current_tool_context
                        context = current_tool_context()
                        if context.source == 'web' and not context.agent_session_uuid:
                            creator = context.conversation_uuid
                    db.execute('INSERT INTO app_origins VALUES(?,?)', (app_id, creator or ''))
            else:
                app = _app(db, app_id)
                if _version(base) != app['latest']:
                    raise ValueError('version_conflict')
                version = base + 1
                # Local edits cannot launder imports. Explicit replacement by an
                # external package requires a new trust decision.
                if source == 'import':
                    db.execute("UPDATE apps SET source='import',trusted=0 WHERE id=?", (app_id,))

            # A copied sample is not a fresh measurement. Recheck access under
            # the same lock as the destination write; do not persist file paths.
            sampled, sample = now, None
            if data_source == 'ref':
                origin = _get(db, sample_ref[0], sample_ref[1])
                if origin['snapshot'] != sample_ref[2] or encode(origin['data']) != data:
                    raise ValueError('binding_missing')
                sampled = origin['sampledAt']
            if version > 1 and not data_source and source != 'import':
                sample = db.execute('''SELECT snapshot FROM samples WHERE app=? AND data=? AND
                    (snapshot=? OR snapshot=(SELECT snapshot FROM revisions WHERE app=? AND version=?))
                    ORDER BY snapshot=? DESC LIMIT 1''',
                    (app_id, data, doc.get('snapshot'), app_id, base, doc.get('snapshot'))).fetchone()
            if sample:
                snapshot = sample[0]
            else:
                snapshot = 's_' + uuid4().hex
                db.execute('INSERT INTO samples VALUES(?,?,?,?,?)',
                           (app_id, snapshot, data, data_source or source, sampled))
            db.execute('INSERT INTO revisions VALUES(?,?,?,?,?,?,?,?,?)',
                       (app_id, version, snapshot, 'd_' + uuid4().hex, doc['title'], doc['summary'],
                        doc['view'], now, body))
            db.execute('UPDATE apps SET latest=?,touched=? WHERE id=?', (version, now, app_id))
            return _record(db, _get(db, app_id), request_id, fingerprint, conversation, delivery_turn)

    def mark(self, app_id, **changes):
        if (not changes or changes.keys() - {'starred', 'trusted', 'deleted'}
                or any(type(v) is not bool for v in changes.values())):
            raise ValueError('invalid_mark')
        with self._db(write=True) as db:
            app = _app(db, app_id, deleted=True)
            if 'starred' in changes and changes['starred'] != app['starred']:
                position = None
                if changes['starred']:
                    position = db.execute('SELECT coalesce(min(position),0)-1 FROM sidebar').fetchone()[0]
                db.execute('''INSERT INTO sidebar(app,position) VALUES(?,?)
                    ON CONFLICT(app) DO UPDATE SET position=excluded.position''', (app_id, position))
            # Revoke *all* binding generations, not only the current manifest.
            # Restoring an old UI revision must not reactivate old grants.
            if changes.get('deleted') or changes.get('trusted') is False:
                db.execute("DELETE FROM app_state WHERE app=? AND (key IN ('model','resident','owner_access') OR key GLOB 'resources:*' OR key GLOB 'resume:*')", (app_id,))
            if changes.get('deleted'):
                db.execute('DELETE FROM presentation_outbox WHERE app=?', (app_id,))
                db.execute("DELETE FROM receipts WHERE app=? AND request GLOB 'table:*'", (app_id,))
                db.execute("DELETE FROM app_state WHERE app=? AND key GLOB 'pin:*'", (app_id,))
            columns = ','.join(f'{key}=?' for key in changes)
            db.execute(f'UPDATE apps SET {columns} WHERE id=?', (*changes.values(), app_id))
            return _get(db, app_id, deleted=True)

    def from_table(self, doc):
        """Verify the original host-owned columns, including for existing HTML edits."""
        with self._db() as db:
            row = db.execute('''SELECT view,snapshot,content FROM revisions
                WHERE app=? AND version<? AND view!='html' ORDER BY version DESC LIMIT 1''',
                (doc['appId'], doc['version'])).fetchone()
            return (row is not None and row['view'] == 'compare' and row['snapshot'] == doc['snapshot']
                    and json.loads(row['content'])['fields'] == doc['fields'])

    def get_view(self, app_id, version=None):
        # One snapshot: never pair stale inputs with a newer write token. Existing
        # stores keep their plain 'view' value and start at revision zero.
        with self._db() as db:
            doc = _get(db, app_id, version)
            state = dict(db.execute("SELECT key,value FROM app_state WHERE app=? AND key IN ('view','view_revision')",
                                    (app_id,)))
            return doc, json.loads(state.get('view', '{}')), int(state.get('view_revision', 0))

    def save_view(self, app_id, version, revision, value):
        if not isinstance(value, dict):
            raise ValueError('invalid_input')
        encoded = encode(value)
        # Same units as JSON.stringify(...).length, including surrogate pairs.
        if len(encoded.encode('utf-16-le')) > 2 * 65536:
            raise ValueError('too_large')
        with self._db(write=True) as db:
            app = _app(db, app_id)
            if not app['trusted']:
                raise ValueError('permission_required')
            if _version(version) != app['latest']:
                raise ValueError('version_conflict')
            row = db.execute("SELECT value FROM app_state WHERE app=? AND key='view_revision'", (app_id,)).fetchone()
            if type(revision) is not int or revision != (int(row[0]) if row else 0):
                raise ValueError('state_conflict')
            db.executemany('INSERT OR REPLACE INTO app_state VALUES(?,?,?)',
                           [(app_id, 'view', encoded), (app_id, 'view_revision', str(revision + 1))])
            return revision + 1

    def get_state(self, app_id, key, default=None):
        with self._db() as db:
            _app(db, app_id)
            row = db.execute('SELECT value FROM app_state WHERE app=? AND key=?', (app_id, key)).fetchone()
            return default if row is None else json.loads(row[0])

    def set_state(self, app_id, key, value):
        encoded = encode(value)
        with self._db(write=True) as db:
            _app(db, app_id)
            db.execute('INSERT OR REPLACE INTO app_state VALUES(?,?,?)', (app_id, key, encoded))
