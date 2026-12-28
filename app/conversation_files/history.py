"""Project typed Web operations and scoped Agent log events into a private TEMP index."""
from __future__ import annotations

import json
import os
import re
import sqlite3
import threading
from functools import lru_cache
from pathlib import Path

from app.conversation_files.paths import regular

_LOG = re.compile(r'^status: (?:ok|failed|timeout)\nexit_code: -?[0-9]+\noutput_path: ([^\n]+)\noutput_bytes: ([0-9]{1,18})\n')
_WRITE = re.compile(r'^status: success\noperation: (create|update|edit|edit_batch)\n')


def _object(value):
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except (ValueError, TypeError, RecursionError):
            return {}
    return value if isinstance(value, dict) else {}


def _bash_log(result, conversation):
    match = _LOG.match(result)
    if not match or not re.fullmatch(r'[a-zA-Z0-9_-]{1,100}', conversation):
        return None
    path = Path(match[1])
    if (str(path) == match[1] and path.parent == Path.cwd() / 'data/tool_artifacts/bash-output' / conversation
            and re.fullmatch(r'[0-9]{8}-[0-9]{6}-[a-f0-9]{8}\.log', path.name)):
        return dict(path=str(path), kind='log', size_bytes=int(match[2]))
    return None


def _decode(raw, conversation, workspace):
    payload = _object(raw)
    if payload.get('contextEdited'):
        return None
    name = payload.get('toolName') or payload.get('name')
    result = payload.get('resultText') or payload.get('result')
    if not isinstance(result, str):
        return None
    if name in ('Write', 'Edit', 'EditBatch') and (match := _WRITE.match(result)):
        args = _object(payload.get('arguments') or payload.get('args'))
        target = args.get('path')
        if not isinstance(target, str) or not target or any(c in target for c in '\x00\r\n'):
            return None
        header, _, diff = result.partition('\ndiff:\n')
        head = dict(line.split(': ', 1) for line in header.splitlines() if ': ' in line)
        path = os.path.abspath(os.path.expanduser(target))
        if path.encode('utf-8', 'ignore').decode() != path or head.get('resolved_path') != path or not re.fullmatch('[a-f0-9]{64}', head.get('new_sha256', '')):
            return None
        size = head.get('new_size', '')
        return dict(path=path, kind='write' if match[1] == 'create' else 'edit', sha256=head['new_sha256'],
                    size_bytes=int(size) if re.fullmatch('[0-9]{1,18}', size) else 0,
                    detail=head.get('diff_path') or ('diff:' + diff if diff else ''))
    if name == 'Bash':
        return _bash_log(result, conversation)
    if name == 'Browser':
        data = _object(result)
        ref = data.get('artifact')
        if data.get('status') == 'ok' and isinstance(ref, str) and re.fullmatch(
                r'workspace/artifacts/browser/\d{8}/[a-f0-9]{32}\.(?:png|json|bin)', ref):
            path = workspace / ref.removeprefix('workspace/')
            info = regular(path)
            return dict(path=str(path), kind='browser', size_bytes=info.st_size if info else 0)
    return None


# This predicate matches the partial index. Ignore already captured calls *before*
# selecting the result; a history with only modern calls need not read any bodies.
_ELIGIBLE = """
    o.conversation_uuid=:conv AND ((o.op_type='tool' AND o.status='completed') OR o.op_type='assistant_message')
    AND ((o.op_type='assistant_message' AND :links) OR (o.op_type='tool' AND (
      o.op_id GLOB 'edit-tool:*' OR (o.op_id GLOB 'tool:*' AND NOT EXISTS (
        SELECT 1 FROM conversation_files c WHERE c.conversation_uuid=:conv AND c.call_id=substr(o.op_id,6)
        AND c.kind NOT IN ('reference','delivered'))))))
"""

_SCHEMA = '''
    PRAGMA temp_store=MEMORY;
    PRAGMA foreign_keys=ON;
    CREATE TEMP TABLE known(id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);
    CREATE TEMP TABLE recovered(
        id INTEGER PRIMARY KEY REFERENCES known ON DELETE CASCADE, revision INTEGER, op_id TEXT,
        turn_uuid TEXT, task_uuid TEXT, created_at INTEGER, display_seq INTEGER,
        path TEXT, kind TEXT, size_bytes INTEGER, sha256 TEXT, detail TEXT);
    CREATE INDEX temp.recovered_path ON recovered(path,display_seq DESC,id DESC);
    CREATE TEMP TABLE links(id INTEGER REFERENCES known ON DELETE CASCADE,
        artifact TEXT, op_id TEXT, turn_uuid TEXT, display_seq INTEGER);
    CREATE INDEX temp.by_artifact ON links(artifact,display_seq);
    CREATE TEMP TABLE branches(id INTEGER PRIMARY KEY REFERENCES known ON DELETE CASCADE,
        call_id TEXT, turn_uuid TEXT, op_id TEXT);
    CREATE INDEX temp.by_call ON branches(call_id,turn_uuid);
    CREATE TEMP TABLE agent_history(id INTEGER PRIMARY KEY, task_uuid TEXT, turn_uuid TEXT,
        created_at INTEGER, path TEXT, size_bytes INTEGER);
    CREATE INDEX temp.agent_log_path ON agent_history(path,id DESC) WHERE path IS NOT NULL;
'''


# Agent tool results aren't Web tool operations, and don't carry a tool call id.
# Use the task and event indexes, not a global scan by kind or a text search.
_AGENT_SCOPE = '''t.parent_session_uuid=:conv AND t.chat_id=:chat AND t.task_uuid<>''
    AND e.task_uuid=t.task_uuid AND e.kind='tool_call_finished'
    AND EXISTS (SELECT 1 FROM web_conversations WHERE conversation_uuid=:conv
                AND internal_chat_id=:chat AND owner_chat_id=:owner)'''
_AGENT_EVENTS = f'''FROM rath_tasks t INDEXED BY idx_rath_tasks_session
    CROSS JOIN rath_task_events e INDEXED BY idx_rath_task_events_task_kind_seq WHERE {_AGENT_SCOPE}'''
_AGENT_KEYS = "e.id,t.task_uuid,coalesce(nullif(t.run_root_turn_uuid,''),t.turn_uuid,'') AS turn_uuid"


def _agent_log(raw, conv):
    # Only Bash's own anchored spool header in the producer's resultPreview.
    # Never use summaries, arguments, stdout, or another tool's preview as authority.
    event = _object(raw)
    preview = event.get('resultPreview')
    if event.get('name') == 'Bash' and not event.get('contextEdited') and isinstance(preview, str):
        return _bash_log(preview, conv)
    return None


def refresh_agents(conn, params):
    before = conn.total_changes
    # Events are append-only apart from deletion. Cache negative results too;
    # unrelated commits only compare scoped keys, without re-reading previews.
    if conn.execute('SELECT 1 FROM agent_history LIMIT 1').fetchone():
        conn.execute(f'''DELETE FROM agent_history WHERE (id,task_uuid,turn_uuid) IN (
            SELECT id,task_uuid,turn_uuid FROM agent_history EXCEPT SELECT {_AGENT_KEYS} {_AGENT_EVENTS})''', params)
    changed = conn.total_changes != before
    missing = conn.execute(f'''SELECT {_AGENT_KEYS},e.ts,e.detail_json {_AGENT_EVENTS}
        AND NOT EXISTS (SELECT 1 FROM agent_history h WHERE h.id=e.id)''', params)
    for event in missing:
        data = _agent_log(event['detail_json'], params['conv']) or {}
        changed = changed or bool(data)
        conn.execute('INSERT INTO agent_history VALUES(?,?,?,?,?,?)',
                     (event['id'], event['task_uuid'], event['turn_uuid'], event['ts'] or 0,
                      data.get('path'), data.get('size_bytes')))
    return changed


def agent_record(conn, params, number):
    # A cold deep link needs just one PK lookup. Even a warm link must still
    # prove task ownership and the exact header against the live database.
    event = conn.execute(f'''SELECT {_AGENT_KEYS},e.ts,e.detail_json FROM rath_task_events e
        JOIN rath_tasks t ON t.task_uuid=e.task_uuid WHERE e.id=:number AND {_AGENT_SCOPE}''',
        dict(params, number=number)).fetchone()
    if event and (data := _agent_log(event['detail_json'], params['conv'])):
        return dict(data, id=number, task_uuid=event['task_uuid'], turn_uuid=event['turn_uuid'],
                    created_at=event['ts'] or 0, revision=event['task_uuid'])
    return None


def _recover(conn, op, conv, workspace, pattern):
    op_id = op['op_id']
    turn = op['turn_uuid'] or ''
    if op['op_type'] == 'assistant_message':
        for artifact in pattern.findall(op['body']):
            conn.execute('INSERT INTO links VALUES(?,?,?,?,?)',
                         (op['id'], artifact, op_id, turn, op['display_seq']))
    elif match := re.fullmatch(r'edit-tool:\d+:(.+)', op_id):
        # Context editor input is not evidence of a file. Only use the card's
        # id to locate an independently verified, inherited file event.
        conn.execute('INSERT INTO branches VALUES(?,?,?,?)', (op['id'], match[1], turn, op_id))
    elif data := _decode(op['body'], conv, workspace):
        detail = data.get('detail', '')
        conn.execute('INSERT INTO recovered VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', (
            op['id'], op['revision'], op_id, turn, op['task_uuid'] or '', op['created_at_ms']//1000,
            op['display_seq'], data['path'], data['kind'], data['size_bytes'], data.get('sha256', ''),
            'diff:' if detail.startswith('diff:') else detail[:4096]))


def refresh(conn, conv, workspace, links):
    params = {'conv': conv, 'links': links}
    before = conn.total_changes
    if conn.execute('SELECT 1 FROM known LIMIT 1').fetchone():
        conn.execute(f'''DELETE FROM known WHERE (id,revision) IN (
            SELECT id,revision FROM known EXCEPT SELECT o.id,o.revision FROM web_operations o
            INDEXED BY idx_web_operations_resource_versions WHERE {_ELIGIBLE})''', params)
    # Cache misses (including negative results) only. Avoid materializing a
    # conversation's worth of payload_json/diffs even on the first request.
    missing = conn.execute(f'''SELECT o.id,o.revision,o.op_id,o.op_type,o.turn_uuid,o.task_uuid,
        o.display_seq,o.created_at_ms,CASE WHEN o.op_type='assistant_message' OR
        (o.op_id GLOB 'tool:*' AND o.source='tool') THEN o.payload_json END AS body
        FROM web_operations o INDEXED BY idx_web_operations_resource_versions
        WHERE {_ELIGIBLE} AND NOT EXISTS (SELECT 1 FROM known k WHERE k.id=o.id)''', params)
    pattern = re.compile(r'/api/conversations/' + re.escape(conv) + r'/artifacts/([a-f0-9-]{36})/content')
    for op in missing:
        conn.execute('INSERT INTO known VALUES(?,?)', (op['id'], op['revision']))
        _recover(conn, op, conv, workspace, pattern)
    return conn.total_changes != before


def history_record(conn, conv, workspace, number, diff):
    """An independent deep link needs only this operation, not a history build."""
    op = conn.execute(f'''SELECT o.id,o.revision,o.op_id,o.turn_uuid,o.task_uuid,o.created_at_ms,
        CASE WHEN :diff OR h.id IS NULL THEN o.payload_json END AS body
        FROM web_operations o LEFT JOIN recovered h ON h.id=o.id AND h.revision=o.revision
        WHERE o.id=:number AND o.source='tool' AND o.op_id GLOB 'tool:*' AND {_ELIGIBLE}''',
        {'number': number, 'conv': conv, 'links': False, 'diff': diff}).fetchone()
    if not op:
        return None
    if op['body'] is None:
        return dict(conn.execute('SELECT * FROM recovered WHERE id=?', (number,)).fetchone())
    data = _decode(op['body'], conv, workspace)
    if data:
        return dict(data, id=number, revision=op['revision'], op_id=op['op_id'], turn_uuid=op['turn_uuid'],
                    task_uuid=op['task_uuid'], created_at=op['created_at_ms']//1000)
    return None


class _Reader:
    """A private TEMP index; no writes or migrations on the application database."""
    def __init__(self, path, conv, workspace, owner, chat):
        self.lock = threading.Lock()
        self.conn = sqlite3.connect(Path(path).resolve().as_uri() + '?mode=ro', uri=True, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(_SCHEMA)
        self.version = None
        self.scope = None

    def __del__(self):
        if hasattr(self, 'conn'):
            self.conn.close()


class HistoryIndex:
    def __init__(self):
        # Per-server, per-conversation readers. Keep their WAL snapshots only
        # for the duration of one request, never across awaits or file IO.
        self.reader = lru_cache(maxsize=8)(_Reader)
