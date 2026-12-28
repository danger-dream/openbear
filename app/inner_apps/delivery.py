"""Redeliver immutable references after interruption, never application actions."""
from __future__ import annotations

import asyncio
import sqlite3

from app.logging import get_logger

log = get_logger('inner_apps.delivery')


async def committed(db, conversation, display_id):
    rows = await db.conn.execute_fetchall(
        "SELECT 1 FROM web_operations WHERE conversation_uuid=? AND op_id=? AND op_type='assistant_message'",
        (conversation, 'presentation:' + display_id),
    )
    return bool(rows)


async def recover(service, host):
    try:
        pending = await asyncio.to_thread(lambda: service.store.pending_displays())
    except (ValueError, OSError):
        log.warning('无法读取内应用待展示记录')
        return
    for display in pending:
        conversation, turn = display.pop('conversation'), display.pop('turn')
        key = display['displayId']
        try:
            rows = await host.db.conn.execute_fetchall(
                """SELECT 1 FROM web_conversations c JOIN web_operations o USING(conversation_uuid)
                   WHERE c.conversation_uuid=? AND c.owner_chat_id=? AND c.assistant=0
                   AND o.turn_uuid=? AND o.op_type='user_message' AND o.internal=0 LIMIT 1""",
                (conversation, service.resources.owner, turn),
            )
            if rows and not await committed(host.db, conversation, key):
                await host._publish_web_operation_event({'type': 'presentation', 'conversationUuid': conversation,
                                                         'turnUuid': turn, 'display': display})
                if not await committed(host.db, conversation, key):
                    continue
            await asyncio.to_thread(service.store.acknowledge, key)
        except (sqlite3.Error, RuntimeError, ValueError, OSError):
            log.warning('内应用展示待重新投递', display=key)
