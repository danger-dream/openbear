"""Deletion is opt-in and bound to a short-lived, server-side preview."""
from __future__ import annotations

import asyncio
import re
import secrets
import time
from collections import OrderedDict
from pathlib import Path

from app.conversation_files.paths import TEMP, directories
from app.conversation_files.protection import protection
from app.conversation_files.removal import apply, intact
from app.logging import get_logger

log = get_logger('conversation.files')
_PREVIEW_LIMIT = 200
_LIFETIME = 900
EXPIRED = {'ok': False, 'error': 'cleanup_preview_expired', 'message': '清理清单已失效，请重新确认删除范围。'}


def _eligible(row, workspace):
    path = Path(row['path'])
    conv = row['conversation_uuid']
    if not path.is_absolute() or '..' in path.parts or not row['identity']:
        return False
    if row['kind'] == 'temporary':
        if not row['call_id'] and not row['turn_uuid']:
            return False  # Visible at conversation scope, but no confirmed writer.
        temp = directories(workspace, conv).get(TEMP)
        return bool(temp and path.is_relative_to(temp) and path != temp)
    base = Path.cwd() / 'data/tool_artifacts'
    if row['kind'] == 'log':
        return path.parent == base / 'bash-output' / conv and bool(re.fullmatch(r'\d{8}-\d{6}-[a-f0-9]{8}\.log', path.name))
    if row['kind'] == 'cache':
        return (path.parent in (base / 'images' / conv, base / 'audio' / conv)
                and path.stem == row['sha256'] and len(path.stem) == 64)
    return False


async def candidates(conn, owner, ids, workspace):
    marks = ','.join('?' * len(ids))
    cur = await conn.execute(f'''SELECT f.* FROM conversation_files f JOIN web_conversations c
        ON c.conversation_uuid=f.conversation_uuid WHERE c.owner_chat_id=? AND f.conversation_uuid IN ({marks})
        AND f.kind IN ('log','temporary','cache')
        AND NOT EXISTS (SELECT 1 FROM conversation_files n WHERE n.conversation_uuid=f.conversation_uuid
            AND n.path=f.path AND n.id>f.id AND n.kind<>'reference')
        AND NOT EXISTS (SELECT 1 FROM conversation_files other WHERE other.path=f.path AND
            (other.conversation_uuid<>f.conversation_uuid OR other.kind='delivered'))
        AND NOT EXISTS (SELECT 1 FROM web_artifacts a WHERE a.source_path=f.path)
        ORDER BY f.id DESC''', (owner, *ids))
    return [dict(row) for row in await cur.fetchall() if _eligible(row, workspace)]


def _details(rows, workspace, holds):
    grouped = {}
    for row in rows:
        if not intact(row, workspace, holds):
            continue
        conv = row['conversation_uuid']
        path = Path(row['path'])
        item = dict(conversationUuid=conv, fileName=path.name, kind=row['kind'], sizeBytes=row['size_bytes'])
        if row['kind'] == 'temporary':
            item['relativePath'] = str(path.relative_to(directories(workspace, conv)[TEMP]))
        grouped.setdefault(conv, {})[row['id']] = item
    return grouped


def _page(grouped, tokens, offset):
    items = []
    count = size = 0
    for records in grouped.values():
        for item in records.values():
            if offset <= count < offset + _PREVIEW_LIMIT:
                items.append(item)
            size += item['sizeBytes']
            count += 1
    return dict(ok=True, items=items, count=count, sizeBytes=size, tokens=tokens,
                truncated=offset+len(items) < count)


class CleanupPreviews:
    def __init__(self):
        self.pending = OrderedDict()

    async def preview(self, db, owner, ids, workspace):
        rows = await candidates(db.conn, owner, ids, workspace)
        selected = await asyncio.to_thread(_details, rows, workspace, protection(db))
        grouped = {conv: selected[conv] for conv in sorted(selected)}
        tokens = {}
        now = time.monotonic()
        for conv, approved in grouped.items():
            token = secrets.token_urlsafe(24)
            self.pending[token] = (now, owner, conv, approved)
            tokens[conv] = token
        while self.pending and (len(self.pending) > 1500 or next(iter(self.pending.values()))[0] < now - _LIFETIME):
            self.pending.popitem(last=False)
        return _page(grouped, tokens, 0)

    def resolve(self, owner, ids, tokens, *, consume=False):
        if not isinstance(tokens, dict) or not tokens or not tokens.keys() <= set(ids):
            return None
        now = time.monotonic()
        grouped = {}
        # JSON object order is not a paging cursor. Always use the same order
        # even if the dialog rebuilt the map from the tree selection.
        for conv in sorted(tokens):
            token = tokens[conv]
            entry = self.pending.get(token) if isinstance(token, str) else None
            if not entry or entry[1:3] != (owner, conv) or entry[0] < now - _LIFETIME:
                return None
            grouped[conv] = entry[3]
        # Validate the whole batch before consuming a single token or stopping a run.
        if consume:
            for token in tokens.values():
                del self.pending[token]
        return grouped

    def page(self, owner, ids, tokens, offset):
        grouped = self.resolve(owner, ids, tokens)
        if grouped is None:
            return EXPIRED
        return _page(grouped, tokens, offset)


async def prepare_cleanup(db, owner, conv, approved, workspace):
    # Called inside the deletion transaction: an earlier reference is visible in
    # SQL; a later one vetoes its path through the shared guard until unlink.
    rows = await candidates(db.conn, owner, [conv], workspace)
    holds = protection(db)
    selected = [(r, holds.guard(r['path'])) for r in rows if r['id'] in approved]
    return db, selected, len(approved), workspace, holds


async def after_commit(plan):
    db, rows, count, workspace, holds = plan
    try:
        remaining = []
        for pos in range(0, len(rows), 250):
            chunk = rows[pos:pos + 250]
            keys = [row['path'] for row, _ in chunk]
            marks = ','.join('?' * len(keys))
            cur = await db.conn.execute(f'''SELECT path FROM conversation_files WHERE path IN ({marks})
                UNION SELECT source_path FROM web_artifacts WHERE source_path IN ({marks})''', (*keys, *keys))
            shared = {r[0] for r in await cur.fetchall()}
            remaining.extend((r, guard) for r, guard in chunk if r['path'] not in shared)
        return await asyncio.to_thread(apply, remaining, count, workspace, holds)
    except Exception as exc:
        log.warning('会话删除后清理未完成', 错误=type(exc).__name__)
        return dict(deleted=0, skipped=0, failed=count)
