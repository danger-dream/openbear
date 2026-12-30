"""Authenticated notification centre; the owner is never a request parameter."""
from __future__ import annotations

import json
import uuid

from aiohttp import web

from app import notifications as notices
from app.web_console.core import _WEB_SESSION_KEY, _sha256
from app.webhooks.repository import many, one, uid


class Invalid(Exception):
    def __init__(self, message='通知参数无效', status=400):
        super().__init__(message)
        self.status = status


def _name(value):
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= 80 or not value.isprintable():
        raise Invalid('名称须为 1 至 80 个可见字符')
    return value.strip()


async def targets(host, owner, session, conn):
    subscriptions = await host.browser_push.subscriptions(owner)
    return await notices.active_targets(conn, host, owner, subscriptions, session)


async def settings(host, owner, session, request):
    conn = host.db.conn
    available = await targets(host, owner, session, conn)
    rules = {kind: notices.default_route(host, kind, available) for kind in notices.TYPES}
    overrides = {}
    for row in await many(conn, 'SELECT * FROM notification_rules WHERE owner=?', (owner,)):
        key = row['rule_key']
        dest = overrides if ':' in key else rules
        dest[key] = [tid for tid in json.loads(row['targets_json']) if tid in available]
    records = await many(conn, '''SELECT d.id,e.title,d.created_ms AS createdAt,d.target_name AS targetName,d.target_id AS targetId,d.status,d.reason
        FROM notification_deliveries d JOIN notification_events e ON e.id=d.event_id
        WHERE d.owner=? ORDER BY d.created_ms DESC,d.rowid DESC LIMIT 100''', (owner,))
    return dict(desktopRebind=True, targets=list(available.values()), rules=rules, overrides=overrides, records=records,
                types=[dict(id=k, name=name, group=group) for k, (name, group) in notices.TYPES.items()])


async def _save_rule(conn, owner, body, available, host):
    override = body['action'] == 'override'
    key = body.get('key' if override else 'type')
    if not isinstance(key, str) or 'targets' not in body:
        raise Invalid()
    if override:
        source, _, ident = key.partition(':')
        if source == 'cron':
            sql = 'SELECT 1 FROM cron_jobs WHERE job_id=? AND owner_chat_id=? AND deleted_at_ms IS NULL'
        elif source == 'webhook':
            sql = 'SELECT 1 FROM webhook_endpoints WHERE endpoint_id=? AND owner_chat_id=? AND deleted_at_ms IS NULL'
        else:
            raise Invalid()
        if not await one(conn, sql, (ident, owner)):
            raise Invalid('找不到任务或触发器', 404)
        if body['targets'] is None:
            await conn.execute('DELETE FROM notification_rules WHERE owner=? AND rule_key=?', (owner, key))
            return
    elif key not in notices.TYPES:
        raise Invalid('通知类型无效')
    ids = body['targets']
    if not isinstance(ids, list) or any(not isinstance(t, str) or t not in available for t in ids):
        raise Invalid('接收目标无效')
    inherit_tg = False
    if not override:
        old = await one(conn, 'SELECT targets_json,inherit_tg FROM notification_rules WHERE owner=? AND rule_key=?', (owner, key))
        previous = json.loads(old['targets_json']) if old else notices.default_route(host, key, available)
        # Even saving the defaults pins these devices. Keeping TG selected is
        # independent: it doesn't opt a long-task user into short summaries.
        inherit_tg = 'tg' in ids and 'tg' in previous and (not old or bool(old['inherit_tg']))
    await conn.execute('''INSERT INTO notification_rules(owner,rule_key,targets_json,inherit_tg) VALUES(?,?,?,?)
        ON CONFLICT(owner,rule_key) DO UPDATE SET targets_json=excluded.targets_json,inherit_tg=excluded.inherit_tg''',
        (owner, key, json.dumps(list(dict.fromkeys(ids))), int(inherit_tg)))


async def _cancel_pending(conn, owner, tid):
    # Turning back on must not resurrect a backlog; includes pre-migration queues.
    if tid == 'tg':
        await conn.execute("""UPDATE web_tg_notification_outbox SET state='cancelled' WHERE state='pending'
            AND root_turn_uuid IN (SELECT root_turn_uuid FROM web_tg_notification_runs WHERE owner_chat_id=? AND direct_reply=0)""", (owner,))
        await conn.execute("UPDATE interaction_tg_outbox SET state='cancelled' WHERE owner_chat_id=? AND state='pending' AND event_type<>'resolved'", (owner,))
    elif tid.startswith('browser:'):
        await conn.execute("UPDATE web_push_deliveries SET state='suppressed',last_error='notice_inactive' WHERE subscription_id=? AND state='pending'",
                           (int(tid.split(':')[1]),))
    await conn.execute("""UPDATE notification_deliveries SET status='skipped',reason='目标已停用或移除'
        WHERE owner=? AND target_id=? AND status='pending'""", (owner, tid))


async def _remove(conn, owner, tid, push):
    if tid == 'tg':
        raise Invalid('Telegram 本人目标只能停用')
    await _cancel_pending(conn, owner, tid)
    if tid.startswith('browser:'):
        sub_id = int(tid.split(':')[1])
        await conn.execute('DELETE FROM web_push_deliveries WHERE subscription_id=?', (sub_id,))
        await conn.execute('DELETE FROM web_push_subscriptions WHERE owner_chat_id=? AND id=?', (owner, sub_id))
        push.presence.pop(sub_id, None)
    await conn.execute('DELETE FROM notification_targets WHERE owner=? AND target_id=?', (owner, tid))
    for row in await many(conn, 'SELECT * FROM notification_rules WHERE owner=?', (owner,)):
        ids = json.loads(row['targets_json'])
        if tid in ids:
            ids.remove(tid)
            await conn.execute('UPDATE notification_rules SET targets_json=? WHERE owner=? AND rule_key=?',
                               (json.dumps(ids), owner, row['rule_key']))


async def _retry(conn, owner, ident, available):
    row = await one(conn, '''SELECT d.*,e.resolved_ms,e.read_ms,e.interaction FROM notification_deliveries d
        JOIN notification_events e ON e.id=d.event_id WHERE d.owner=? AND d.id=?''', (owner, ident))
    if not row:
        raise Invalid('找不到投递记录', 404)
    if row['status'] != 'failed' or row['resolved_ms'] or row['read_ms']:
        raise Invalid('只可重试未失效的失败通知', 409)
    if not available.get(row['target_id'], {}).get('enabled'):
        raise Invalid('接收目标已停用或失效', 409)
    if row['interaction'] and not await one(conn, """SELECT 1 FROM user_interactions
            WHERE interaction_id=? AND owner_chat_id=? AND status='pending' AND expires_at_ms>?""",
            (row['interaction'], owner, notices.now_ms())):
        raise Invalid('交互已结束', 409)
    # Only a definite failure, never a webhook's ambiguous physical send. Keep
    # the durable page checkpoints; this is not a replay of business work.
    now = notices.now_ms() // 1000
    if row['transport'] == 'browser':
        cur = await conn.execute("""UPDATE web_push_deliveries SET state='pending',attempts=0,next_attempt_at=?,created_at=?,last_error='',last_status=0
            WHERE id=? AND state='failed' AND subscription_id=?""", (now, now, row['transport_id'], int(row['target_id'].split(':')[1])))
    else:
        channel = 'interaction_tg_outbox' if row['transport'] == 'interaction' else 'web_tg_notification_outbox'
        cur = await conn.execute(f"""UPDATE {channel} SET state='pending',attempts=0,deliver_after=?,updated_at=?,last_error=''
            WHERE id=? AND state='failed'""", (now, now, row['transport_id']))
    if cur.rowcount != 1:
        raise Invalid('投递已过期或回执未知，不能直接重试', 409)


async def change(host, owner, session, request):
    body = await host._json_body(request)
    action, tid = body.get('action'), body.get('id')
    push = host.browser_push
    async with host.db.write_transaction(label='notification-settings') as conn:
        available = await targets(host, owner, session, conn)
        if action in ('rule', 'override'):
            await _save_rule(conn, owner, body, available, host)
            return {}
        if not isinstance(tid, str):
            raise Invalid()
        if action == 'retry':
            await _retry(conn, owner, tid, available)
        elif tid not in available:
            raise Invalid('找不到接收目标', 404)
        elif action == 'remove':
            await _remove(conn, owner, tid, push)
        elif action == 'target':
            if not {'enabled', 'name'}.intersection(body) or ('enabled' in body and type(body['enabled']) is not bool):
                raise Invalid()
            await conn.execute('INSERT OR IGNORE INTO notification_targets(owner,target_id) VALUES(?,?)', (owner, tid))
            if 'name' in body:
                await conn.execute('UPDATE notification_targets SET name=? WHERE owner=? AND target_id=?', (_name(body['name']), owner, tid))
            if 'enabled' in body:
                await conn.execute('UPDATE notification_targets SET enabled=? WHERE owner=? AND target_id=?', (int(body['enabled']), owner, tid))
                if not body['enabled']:
                    await _cancel_pending(conn, owner, tid)
        elif action == 'test':
            if not available[tid]['enabled']:
                raise Invalid('请先启用接收目标', 409)
            if not await push.enqueue(owner, '', 'test:' + uid(), 'test', conn=conn, only=tid, host=host):
                raise Invalid('接收目标已失效', 409)
        else:
            raise Invalid()
    if action in ('test', 'retry'):
        push.wake.set()
        for attr in ('web_task_telegram', 'interaction_telegram'):
            notifier = getattr(host, attr, None)
            if notifier:
                notifier._wake.set()
    return {}


async def desktop(host, owner, session, request):
    body = await host._json_body(request)
    if type(body.get('enabled')) is not bool or not isinstance(body.get('deviceId'), str):
        raise Invalid()
    try:
        device = _sha256(str(uuid.UUID(body['deviceId'])))
    except ValueError:
        raise Invalid('设备标识无效') from None
    name = _name(body.get('name'))
    async with host.db.write_transaction(label='notification-desktop') as conn:
        old = await one(conn, 'SELECT * FROM notification_targets WHERE owner=? AND device_hash=?', (owner, device))
        # A revoked session disappears from active targets just like a removed device.
        # Automatic re-login can rebind the former but must never recreate the latter.
        if 'resumeTarget' in body and (not old or body['resumeTarget'] != old['target_id']):
            return {'targetId': ''}
        if not old and not body['enabled']:
            return {'targetId': ''}
        tid = old['target_id'] if old else 'desktop:' + uid()
        if old and (not body['enabled'] or old['session_hash'] != session):
            await _cancel_pending(conn, owner, tid)
        # Registration is local opt-in, not a management edit. Preserve a
        # remote rename and the independent administrator master switch.
        await conn.execute('''INSERT INTO notification_targets(owner,target_id,name,device_hash,session_hash,local_off,seen_ms)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner,device_hash) DO UPDATE SET session_hash=excluded.session_hash,
            local_off=excluded.local_off,seen_ms=excluded.seen_ms''',
            (owner, tid, name, device, session, int(not body['enabled']), notices.now_ms()))
    return {'targetId': tid}


async def feed(host, owner, session, request):
    tid = request.query.get('targetId', '')
    now = notices.now_ms()
    conn = host.db.conn
    # The public id alone is not a device credential, even for another session
    # of this same owner. Polling is the desktop transport acknowledgement.
    device = await one(conn, '''SELECT * FROM notification_targets WHERE owner=? AND target_id=?
        AND session_hash=? AND device_hash IS NOT NULL AND enabled=1 AND local_off=0''', (owner, tid, session)) if tid else None
    if not device:
        tid = ''
    # The journal window is not a delivery queue. Include a bounded batch of
    # older outstanding deliveries, even if all recent notices went elsewhere.
    # Keep recent desktop receipts visible as well (a lost GET can be replayed).
    rows = await many(conn, '''WITH recent AS (
            SELECT id FROM notification_events WHERE owner=:owner ORDER BY created_ms DESC,rowid DESC LIMIT 100
        ), unread AS (
            SELECT id FROM notification_events WHERE owner=:owner AND read_ms=0 AND interaction=''
            ORDER BY created_ms DESC,rowid DESC LIMIT 100
        ), desktop AS (
            SELECT event_id AS id FROM notification_deliveries WHERE owner=:owner AND target_id=:tid
            AND transport='desktop' AND status IN ('pending','sent') ORDER BY rowid DESC LIMIT 100
        ), backlog AS (
            SELECT event_id AS id FROM notification_deliveries WHERE owner=:owner AND target_id=:tid
            AND transport='desktop' AND status='pending' AND event_id NOT IN (SELECT id FROM desktop)
            AND EXISTS(SELECT 1 FROM notification_events e WHERE e.id=event_id AND e.interaction='')
            ORDER BY rowid LIMIT 100
        ), visible AS (
            SELECT id FROM recent UNION SELECT id FROM unread UNION SELECT id FROM desktop UNION SELECT id FROM backlog
            UNION SELECT id FROM notification_events WHERE owner=:owner AND interaction<>'' AND resolved_ms=0
        ) SELECT e.*,d.status,d.explicit_target,i.status AS interaction_status,i.expires_at_ms,
            e.id IN (SELECT id FROM desktop) AS recent_device,
            CASE WHEN e.kind='agent' THEN (SELECT o.status FROM web_operations o
                WHERE o.conversation_uuid=e.conversation AND o.op_id=e.source_key AND o.lifecycle='terminal') END AS agent_status,
            (SELECT COUNT(*) FROM notification_events WHERE owner=:owner AND read_ms=0 AND interaction='') AS unread_count,
            (SELECT id FROM notification_events WHERE owner=:owner ORDER BY rowid DESC LIMIT 1) AS read_through
        FROM visible JOIN notification_events e USING(id)
        LEFT JOIN notification_deliveries d ON d.event_id=e.id AND d.target_id=:tid AND d.owner=e.owner
        LEFT JOIN user_interactions i ON i.interaction_id=e.interaction AND i.owner_chat_id=e.owner
        ORDER BY e.created_ms DESC,e.rowid DESC''', dict(owner=owner, tid=tid))
    items, ack = [], []
    for row in rows:
        pending = bool(row['interaction'] and not row['resolved_ms'] and row['interaction_status'] == 'pending'
                       and row['expires_at_ms'] > now)
        resolved = bool(row['interaction'] and not pending)
        seen = bool(row['read_ms'] or resolved)
        notify = bool(tid and not seen and (row['status'] == 'pending' or
                      row['status'] == 'sent' and (row['recent_device'] or pending)))
        item = dict(id=row['id'], type=row['kind'], title=row['title'], body=row['body'], createdAt=row['created_ms'],
                    read=seen, pending=pending, resolved=resolved, version=row['version'], notify=notify)
        for key, col in [('interactionId', 'interaction'), ('conversationUuid', 'conversation'), ('path', 'path')]:
            if row[col]:
                item[key] = row[col]
        if notify and row['explicit_target']:
            item['explicitTarget'] = True
        if row['agent_status'] in ('failed', 'cancelled', 'interrupted'):
            item['taskCategory'] = 'failed'
        items.append(item)
        if notify and row['status'] == 'pending':
            ack.append(row['id'])
    if tid and (ack or now - device['seen_ms'] >= 60000):
        async with host.db.write_transaction(label='notification-desktop-ack') as writer:
            await writer.execute('UPDATE notification_targets SET seen_ms=? WHERE owner=? AND target_id=? AND session_hash=?',
                                 (now, owner, tid, session))
            if ack:
                await writer.executemany("""UPDATE notification_deliveries SET status='sent',reason='桌面已拉取'
                    WHERE event_id=? AND owner=? AND target_id=? AND status='pending'""", [(eid, owner, tid) for eid in ack])
    # The opaque journal ID pins insertion order, even across equal timestamps
    # or clock changes. N-1 clients have no echo field; keep their last poll
    # per authenticated session, never a global or owner-wide high watermark.
    through = rows[0]['read_through'] if rows else ''
    snapshots = host.browser_push.read_snapshots
    snapshots.pop((owner, session), None)
    snapshots[owner, session] = through
    if len(snapshots) > 1024:
        snapshots.pop(next(iter(snapshots)))
    total = rows[0]['unread_count'] if rows else 0
    return dict(items=items, unread=total + sum(i['pending'] and not i['read'] for i in items), readThrough=through)


async def read(host, owner, session, request):
    body = await host._json_body(request)
    now = notices.now_ms()
    async with host.db.write_transaction(label='notification-read') as conn:
        if body.get('all') is True:
            through = body.get('through', host.browser_push.read_snapshots.get((owner, session)))
            if through == '':
                return {}
            anchor = await one(conn, 'SELECT rowid FROM notification_events WHERE owner=? AND id=?',
                               (owner, through)) if isinstance(through, str) else None
            if not anchor:
                raise Invalid('通知列表已变化，请刷新后再试', 409)
            await conn.execute("UPDATE notification_events SET read_ms=? WHERE owner=? AND rowid<=? AND read_ms=0 AND interaction=''",
                               (now, owner, anchor['rowid']))
        elif isinstance(body.get('id'), str):
            cur = await conn.execute('UPDATE notification_events SET read_ms=? WHERE owner=? AND id=?', (now, owner, body['id']))
            if not cur.rowcount:
                raise Invalid('找不到通知', 404)
        else:
            raise Invalid()
    return {}


def install(app, host):
    def route(fn):
        async def handle(request):
            owner = int(request[_WEB_SESSION_KEY].chat_id)
            session, _ = await host._push_identity(request)
            try:
                data = await fn(host, owner, session, request)
            except Invalid as exc:
                return web.json_response(dict(ok=False, error=str(exc)), status=exc.status, headers={'Cache-Control': 'no-store'})
            return web.json_response(dict(ok=True, **data), headers={'Cache-Control': 'no-store'})
        return handle

    app.add_routes([web.get('/api/notifications', route(feed)), web.post('/api/notifications/read', route(read)),
                    web.get('/api/notifications/settings', route(settings)), web.post('/api/notifications/settings', route(change)),
                    web.post('/api/notifications/desktop', route(desktop))])
