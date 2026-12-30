"""Terminal Cron notifications reuse TG/Push channel outboxes and stable keys."""
from app.cron.contracts import JobConfig
from app import notifications
from app.webhooks.repository import one


async def deliver(s, row):
    from app.cron.executor import patch
    if row['notification_state'] != 'pending': return
    policy = JobConfig.model_validate_json(row['config_json']).notifications
    quiet = policy.mode == 'silent' or policy.errors_only and row['status'] == 'completed'
    owner = row['owner_chat_id']
    conversation = await one(s.db.conn, 'SELECT * FROM web_conversations WHERE conversation_uuid=? AND owner_chat_id=?', (row['conversation_uuid'], owner))
    notice_type = 'cron_completed' if row['status'] == 'completed' else 'cron_failed'
    override_key = 'cron:' + row['job_id']
    root = 'cron-result:'+row['run_id']
    status = 'completed' if row['status'] == 'completed' else 'interrupted' if row['status'] in ('cancelled', 'interrupted') else 'failed'
    event = {'source': 'cron', 'conversationUuid': row['conversation_uuid'], 'runUuid': root, 'rootTurnUuid': root,
             'turnUuid': root, 'ts': row['started_at_ms']}
    text = f'定时任务「{row["job_name"]}」：{row["status"]}\n'+row['final_text']
    if row['error']: text += '\n'+row['error']
    channels = 0
    try:
        tg = getattr(s.host, 'web_task_telegram', None)
        if (tg and conversation and not quiet and policy.mode in ('inherit', 'telegram', 'both')
                and (await notifications.telegram_allowed(s.db.conn, owner, notice_type, override_key)
                     if policy.mode == 'inherit' else await notifications.enabled(s.db.conn, owner, 'tg'))):
            override = tg._direct_reply_config() if policy.mode != 'inherit' else None
            await tg.register(event, owner_chat_id=row['owner_chat_id'], internal_chat_id=conversation['internal_chat_id'],
                              title=conversation['title'], model=conversation['model'], config_override=override)
            await tg.observe({**event, 'type': 'final', 'text': text}, owner_chat_id=row['owner_chat_id'], internal_chat_id=conversation['internal_chat_id'])
            await tg.finish(root, status)
            # A terminal channel run does not imply a selected notification.
            # Include an earlier enqueue on replay, but not threshold-cancelled rows.
            if await one(s.db.conn, "SELECT 1 FROM web_tg_notification_outbox WHERE root_turn_uuid=? AND state!='cancelled' LIMIT 1", (root,)):
                channels += 1
        push = getattr(s.host, 'browser_push', None)
        if push:
            elapsed = ((row['finished_at_ms'] - row['started_at_ms']) // 1000
                       if row.get('finished_at_ms') and row.get('started_at_ms') else None)
            queued = await push.enqueue(owner, row['conversation_uuid'] if conversation else '', root,
                'completed' if status == 'completed' else 'failed', host=s.host, notice_type=notice_type,
                task_title=f'定时任务：{row["job_name"]}', elapsed_seconds=elapsed, tg_root=root,
                mode=policy.mode if conversation else 'unavailable', override=override_key,
                suppressed=('静默' if policy.mode == 'silent' else '仅通知异常') if quiet else
                           '原会话不可用' if not conversation and policy.mode != 'inherit' else '')
            channels += int(bool(queued))
        await patch(s, row['run_id'], notification_state='enqueued' if channels else 'suppressed' if conversation or quiet else 'unavailable')
    except Exception:
        # Channels keep their own durable delivery state. Never re-run business.
        await patch(s, row['run_id'], notification_state='failed')
