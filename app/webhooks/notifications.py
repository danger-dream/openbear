"""Webhook final delivery uses the existing notification outbox and channel workers.

This adapter never starts a controller to summarize an already completed webhook.
Channel enqueue ACK and actual external delivery remain separately queryable facts.
"""
from __future__ import annotations

import json

from app import notifications
from app.webhooks.contracts import WebhookError, dumps
from app.webhooks.repository import insert, many, one, uid


async def owns_event(s,conversation,root):
    if not root: return False
    return bool(await one(s.db.conn,"SELECT assignment_id FROM webhook_assignments WHERE conversation_uuid=? AND root_turn_uuid=? AND origin_kind='webhook'",(conversation,root)))


async def stage_result(s, conn, job, *, failed=True):
    """No model assignment to notify, or an indeterminate post awaiting review.

    Commit only the transition with the job, not script input, errors or output.
    Retrying and continueModel are not terminal and do not call this function.
    """
    await conn.execute('''INSERT OR IGNORE INTO notification_hook_stages
        (source_key,endpoint_id,revision,stage,failed,due_ms) VALUES(?,?,?,?,?,?)''',
        (f"webhook:stage:{job['job_id']}:{job['execution_fence']}", job['endpoint_id'], job['revision'],
         job['stage'], int(failed), s.clock()))


async def _deliver_stages(s, conn):
    now = s.clock()
    rows = await many(conn, '''SELECT endpoint_id,revision,failed,MIN(due_ms) AS first_ms FROM notification_hook_stages
        WHERE due_ms<=? GROUP BY endpoint_id,revision,failed ORDER BY first_ms LIMIT 100''', (now,))
    for group in rows:
        endpoint, rev, failed = group['endpoint_id'], group['revision'], group['failed']
        revision, config = await s.revision(conn, endpoint, rev)
        policy = config.notifications.policy
        digest = failed and policy == 'errorsDigest'
        end = group['first_ms'] + (config.notifications.digest_seconds or s.config.notifications.digest_seconds) * 1000 if digest else now
        if end > now:
            continue
        owner = (await s.endpoint_row(conn, endpoint, deleted=True))['owner_chat_id']
        quiet = '静默' if policy == 'silent' else '仅通知异常' if policy == 'errorsDigest' and not failed else ''
        kind = 'webhook_failed' if failed else 'webhook_completed'
        name = json.loads(revision['config_json']).get('name') or '触发器'
        push = getattr(s.host, 'browser_push', None)
        subs = await push.subscriptions(owner) if hasattr(push, 'subscriptions') else []
        window = 'FROM notification_hook_stages WHERE endpoint_id=? AND revision=? AND failed=? AND due_ms<=?'
        params = (endpoint, rev, failed, end)
        if digest:
            # The batch bound applies to individual dispatches, not to the
            # members of one digest. Count and consume the same window inside
            # the webhook transaction without materializing all stage rows.
            events = await many(conn, 'SELECT MIN(source_key) AS source_key,COUNT(*) AS total ' + window, params)
        else:
            events = await many(conn, 'SELECT * ' + window + ' ORDER BY due_ms LIMIT 100', params)
        for row in events:
            if digest:
                body = f'触发器脚本异常汇总（{row["total"]}项）'
            else:
                stage = '后置' if row['stage'] == 'post' else '前置'
                body = f'{stage}脚本异常，处理结果需核实' if failed else '前置脚本已处理'
            payload = dict(title='OpenBear', body=f'{name[:80]}\n{body}', kind='failed' if failed else 'completed',
                           createdAt=notifications.now_ms() // 1000)
            await notifications.publish(conn, s.host, owner, '', row['source_key'], kind, payload, subs,
                title=name, body=body, override='webhook:' + endpoint, suppressed=quiet, merged=row['total'] if digest else 0)
        if digest:
            await conn.execute('DELETE ' + window, params)
        else:
            await conn.executemany('DELETE FROM notification_hook_stages WHERE source_key=?', [(r['source_key'],) for r in events])
        if subs:
            push.wake.set()


async def tick(s):
    if s.host is None: return
    async with s.db.webhook_transaction() as conn:
        await _deliver_stages(s, conn)
        # A run whose events went back for another run has no result of its own to announce.
        assignments=await many(conn,"""SELECT a.* FROM webhook_assignments a WHERE a.state='finalized' AND a.origin_kind='webhook' AND a.notification_key IS NULL AND a.terminal_reason IS NOT 'retried'
            AND NOT EXISTS(SELECT 1 FROM webhook_stage_jobs j WHERE j.assignment_id=a.assignment_id AND j.state IN ('pending','running','held','unknown')) LIMIT 100""")
        for a in assignments:
            e=await s.endpoint_row(conn,a['origin_endpoint_id'],deleted=True); revision,config=await s.revision(conn,a['origin_endpoint_id'],a['origin_revision'])
            # A run left for review holds the endpoint's model runs: say so whatever the policy.
            review='review:'+a['assignment_id'] in json.loads(e['model_blockers_json'])
            post=await one(conn,"SELECT state FROM webhook_stage_jobs WHERE assignment_id=? AND stage='post'",(a['assignment_id'],))
            status='failed' if post and post['state']=='failed' else 'completed' if a['terminal_reason']=='normal' else 'interrupted' if a['terminal_reason'] in ('cancelled','interrupted') else 'failed'
            silent=not review and (config.notifications.policy=='silent' or config.notifications.policy=='errorsDigest' and status=='completed')
            key='webhook:assignment:'+a['assignment_id']+':final'; now=s.clock()//1000
            payload={'endpointId':a['origin_endpoint_id'],'assignmentId':a['assignment_id'],'rootTurnId':a['root_turn_uuid'],'status':status,'modelOutcome':a['terminal_reason'],'postState':post['state'] if post else 'notConfigured','summary':'Webhook '+status,'finalText':json.loads(a['final_snapshot_json']).get('finalText',''),'startedAtMs':a['created_at_ms']}
            if review:
                name=json.loads(revision['config_json']).get('name') or a['origin_endpoint_id']
                payload['summary']='Webhook needs review'
                payload['finalText']=f'Webhook 入口「{name}」有事件处理结果未知，已暂停自动模型处理。请在 Webhook 页面核实这些事件，核实后自动恢复。\n\n'+payload['finalText']
            digest_policy=config.notifications.policy=='errorsDigest' and not silent and not review
            group=None
            if digest_policy:
                group=await one(conn,"SELECT * FROM web_task_notifications WHERE kind='webhook-result' AND state='pending' AND next_attempt_at>? AND json_extract(payload_json,'$.digestEndpoint')=? AND json_extract(payload_json,'$.digestRevision')=? ORDER BY id LIMIT 1",(now,a['origin_endpoint_id'],a['origin_revision']))
                item={'assignmentId':a['assignment_id'],'status':status,'modelOutcome':a['terminal_reason'],'postState':payload['postState'],'finalText':payload['finalText']}
                if group:
                    payload=json.loads(group['payload_json']); key=group['notification_key']
                    payload['assignments'].append(item)
                else:
                    payload.update(digestEndpoint=a['origin_endpoint_id'],digestRevision=a['origin_revision'],assignments=[item])
                    payload['rootTurnId']='webhook-digest:'+a['assignment_id']
                payload['summary']=f"Webhook errors digest: {len(payload['assignments'])} assignments"
                payload['finalText']=payload['summary']+'\n'+'\n'.join(x['assignmentId']+' ['+x['status']+'] '+x['finalText'] for x in payload['assignments'])
            if group:
                await conn.execute('UPDATE web_task_notifications SET payload_json=?,updated_at=? WHERE notification_uuid=?',(dumps(payload),now,group['notification_uuid']))
            else:
                await insert(conn,'web_task_notifications',notification_uuid=uid(),notification_key=key,conversation_uuid=a['conversation_uuid'],internal_chat_id=a['internal_chat_id'],owner_chat_id=e['owner_chat_id'],
                             kind='webhook-result',task_status=status,payload_json=dumps(payload),state='suppressed' if silent else 'pending',next_attempt_at=now+(config.notifications.digest_seconds or s.config.notifications.digest_seconds) if digest_policy else now,created_at=now,updated_at=now)
            if silent:
                kind = 'webhook_completed' if status == 'completed' else 'webhook_failed'
                await notifications.publish(conn, s.host, e['owner_chat_id'], a['conversation_uuid'], key, kind,
                    {}, [], suppressed='静默' if config.notifications.policy == 'silent' else '仅通知异常')
            await conn.execute('UPDATE webhook_assignments SET notification_key=? WHERE assignment_id=?',(key,a['assignment_id']))
    for n in await many(s.db.conn,"SELECT * FROM web_task_notifications WHERE kind='webhook-result' AND state='pending' AND next_attempt_at<=? ORDER BY id LIMIT 100",(s.clock()//1000,)):
        await deliver(s,n)


async def deliver(s,n):
    now=s.clock()//1000
    async with s.db.webhook_transaction() as conn:
        cur=await conn.execute("UPDATE web_task_notifications SET state='processing',attempts=attempts+1,claimed_at=?,claim_token=? WHERE notification_uuid=? AND state='pending'",(now,n['notification_uuid'],n['notification_uuid']))
        if cur.rowcount!=1: return
    try:
        payload=json.loads(n['payload_json']); h=s.host
        conv=await one(s.db.conn,'SELECT * FROM web_conversations WHERE conversation_uuid=? AND owner_chat_id=?',(n['conversation_uuid'],n['owner_chat_id']))
        if not conv and n['conversation_uuid']: raise WebhookError('notification_target_deleted',status=409)
        kind = 'webhook_completed' if payload['status'] == 'completed' else 'webhook_failed'
        endpoint = payload.get('endpointId') or payload.get('digestEndpoint')
        if not endpoint:  # A pending N-1 assignment lacks the new projection.
            assignment = await one(s.db.conn, 'SELECT origin_endpoint_id FROM webhook_assignments WHERE assignment_id=?', (payload['assignmentId'],))
            endpoint = assignment['origin_endpoint_id'] if assignment else ''
        override = 'webhook:' + endpoint
        event={'conversationUuid':n['conversation_uuid'],'rootTurnUuid':payload['rootTurnId'],'turnUuid':payload['rootTurnId'],'runUuid':payload['rootTurnId'],'source':'webhook'}
        # Reuse stable root/event keys; a crash can repeat enqueue but never business work.
        notifier=getattr(h,'web_task_telegram',None)
        if notifier and conv and await notifications.telegram_allowed(s.db.conn, n['owner_chat_id'], kind, override):
            async with s.db.webhook_transaction() as conn:
                await conn.execute('INSERT OR IGNORE INTO webhook_notification_routes(root_turn_uuid,notification_key,created_at_ms) VALUES(?,?,?)',(payload['rootTurnId'],n['notification_key'],s.clock()))
            await notifier.observe({**event,'type':'accepted','ts':payload['startedAtMs']},owner_chat_id=n['owner_chat_id'],internal_chat_id=n['internal_chat_id'])
            await notifier.observe({**event,'type':'final','text':payload['finalText']},owner_chat_id=n['owner_chat_id'],internal_chat_id=n['internal_chat_id'])
            await notifier.observe({**event,'type':'done' if payload['status']=='completed' else 'error' if payload['status']=='failed' else 'stopped'},owner_chat_id=n['owner_chat_id'],internal_chat_id=n['internal_chat_id'])
        push=getattr(h,'browser_push',None)
        if push:
            # Outbox creation follows the completed processing chain. Do not
            # count delivery retries/digest waiting as task execution time.
            digest = bool(payload.get('digestEndpoint'))
            started = int(payload.get('startedAtMs') or 0)
            elapsed = int(n['created_at']) - started // 1000 if started > 0 and not digest else None
            title = f'触发器异常汇总（{len(payload.get("assignments") or [])}项）' if digest else ''
            await push.enqueue(n['owner_chat_id'],n['conversation_uuid'],n['notification_key'],payload['status'],
                               task_title=title,elapsed_seconds=elapsed,host=h,notice_type=kind,override=override,
                               tg_root=payload['rootTurnId'],merged=len(payload.get('assignments') or []))
        if conv:
            await h._live_for(conv).publish({'type':'webhook_result','turnUuid':payload['rootTurnId'],'eventUuid':n['notification_uuid'],'assignmentId':payload['assignmentId'],'notificationKey':n['notification_key'],'status':payload['status'],'postState':payload['postState']})
    except Exception as exc:
        async with s.db.webhook_transaction() as conn:
            await conn.execute("UPDATE web_task_notifications SET state='paused',last_error=?,claim_token='',updated_at=? WHERE notification_uuid=?",(type(exc).__name__,now,n['notification_uuid']))
        return
    async with s.db.webhook_transaction() as conn:
        await conn.execute("UPDATE web_task_notifications SET state='delivered',delivered_at=?,updated_at=?,claim_token='',last_error='' WHERE notification_uuid=?",(now,now,n['notification_uuid']))
    if hasattr(s.host,'_schedule_conversation_retention'): s.host._schedule_conversation_retention()


async def channel_delivery_states(s,notification_key):
    """Channel observations, not the adapter's durable enqueue acknowledgement."""
    rows=await many(s.db.conn,"SELECT o.state,o.last_error FROM web_tg_notification_outbox o JOIN webhook_notification_routes r USING(root_turn_uuid) WHERE r.notification_key=? ORDER BY o.id",(notification_key,))
    states = [{'channel':'telegram','state':r['state'],'error':r['last_error'],'verificationRequired':r['state']=='unknown'} for r in rows]
    push_rows = await many(s.db.conn, "SELECT state,last_status,last_error FROM web_push_deliveries WHERE event_key=? ORDER BY id", (notification_key,))
    states.extend({'channel':'browser_push','state':r['state'],'error':r['last_error'],
                   'providerStatus':r['last_status'],'verificationRequired':r['state']=='sent',
                   'deviceReceipt':'unavailable'} for r in push_rows)
    return states


async def retry(s,owner,aid,request):
    from app.webhooks.recovery import operation_start, operation_done, check_version
    async with s.db.webhook_transaction() as conn:
        a=await one(conn,'SELECT a.* FROM webhook_assignments a JOIN webhook_endpoints e ON e.endpoint_id=a.origin_endpoint_id WHERE a.assignment_id=? AND e.owner_chat_id=?',(aid,owner))
        if not a: raise WebhookError('not_found',status=404)
        old,op=await operation_start(s,conn,owner,request,'retry',a['origin_endpoint_id'])
        if old: return json.loads(old['result_json'])
        check_version(a,request,'row_version')
        n=await one(conn,'SELECT * FROM web_task_notifications WHERE notification_key=?',(a['notification_key'],))
        if not n or n['state'] not in ('paused','processing'): raise WebhookError('notification_not_retryable',status=409)
        # The adapter only enqueues idempotent durable channel IDs. External channel
        # unknowns are not reset here; their worker's verification policy remains authoritative.
        await conn.execute("UPDATE web_task_notifications SET state='pending',claim_token='',next_attempt_at=?,updated_at=? WHERE notification_key=?",(s.clock()//1000,s.clock()//1000,a['notification_key']))
        result={'notificationKey':a['notification_key'],'state':'pending'}; await operation_done(conn,op,result)
    s.wake.set(); return result
