"""Recover evidence for old answers without changing archived operations."""
from __future__ import annotations

import re
from typing import Any


_ARTIFACT = re.compile(r'\]\((?:workspace/artifacts/|/api/conversations/[^/\s]+/artifacts/)[^\n)]*\)')


def _comparable(text: str) -> str:
    # Older transcripts retained the local target while the UI carried its private URL.
    return _ARTIFACT.sub(']', text).strip()


async def enrich_answer_history(conn: Any, conversation_uuid: str, operations: list[dict]) -> None:
    pending = []
    ids: set[int] = set()
    for op in operations:
        if op['opType'] != 'assistant_message' or op.get('internal') or op.get('status') != 'completed':
            continue
        payload = op['payload']
        if (payload.get('answerType') or payload.get('internal') or payload.get('hidden') or payload.get('error')
                or not payload.get('complete') or not payload.get('text')):
            continue
        if not payload.get('segmentBoundary'):
            if 'segmentBoundary' not in payload and payload.get('footer') and not op.get('transcriptMessageIds'):
                op['payload'] = {**payload, 'answerType': 'candidate', 'answerSource': 'history_footer'}
            continue
        linked = {i for i in op.get('transcriptMessageIds') or [] if type(i) is int and i > 0}
        if linked:
            pending.append((op, linked))
            ids.update(linked)

    matches = {}
    keys = sorted(ids)
    for start in range(0, len(keys), 400):
        batch = keys[start:start + 400]
        placeholders = ','.join('?' for _ in batch)
        cur = await conn.execute(
            f"""SELECT id, content, COALESCE(tool_calls_json, '') IN ('', '[]', 'null') AS standalone
                FROM messages WHERE id IN ({placeholders}) AND conversation_uuid=?
                AND role='assistant' AND COALESCE(task_uuid,'')='' AND length(content)>0""",
            (*batch, conversation_uuid),
        )
        for row in await cur.fetchall():
            matches[row['id']] = (_comparable(row['content']), row['standalone'])
    for op, linked in pending:
        body = _comparable(op['payload']['text'])
        evidence = [matches[i][1] for i in linked if i in matches and matches[i][0] == body]
        if len(evidence) == 1 and evidence[0]:
            op['payload'] = {**op['payload'], 'answerType': 'candidate', 'answerSource': 'history'}
