"""Owner-scoped notification journal and fan-out to existing channel queues.

source_key is stable at a business boundary (not at each client poll). Only a
short, safe projection crosses into the journal. In particular, neither task
answers nor UserInteraction fields nor provider credentials belong here.
"""
from __future__ import annotations

import json
import time

from app.webhooks.repository import insert, many, one, uid


TYPES = {
    'completed': ('任务完成', '会话'), 'failed': ('任务失败或中断', '会话'),
    'waiting': ('等待确认', '会话'), 'agent': ('Agent 完成', '会话'),
    'cron_completed': ('定时任务完成', '自动化'), 'cron_failed': ('定时任务异常', '自动化'),
    'webhook_completed': ('触发器处理完成', '自动化'), 'webhook_failed': ('触发器异常', '自动化'),
    'server': ('服务器提醒', '运维'), 'ddns': ('动态域名提醒', '运维'),
    'instance': ('实例提醒', '运维'), 'update': ('主控更新', '运维'),
}
# Only first-party routes, never a callback/redirect supplied by an event.
PATHS = {'cron': '/cron', 'webhook': '/webhooks', 'server': '/servers', 'ddns': '/ddns',
         'instance': '/instances', 'update': '/settings'}
SERVICE_BODY = {'server': '有新的服务器提醒，请打开服务器查看。', 'ddns': '有新的动态域名提醒，请打开动态域名查看。',
                'instance': '有新的实例提醒，请打开实例管理查看。', 'update': '有新的版本或更新状态，请打开主控查看。',
                'test': '本设备的通知测试', 'agent': 'Agent 执行结束，请打开会话查看。'}


def now_ms():
    return int(time.time() * 1000)


def browser_id(sub_id):
    return 'browser:' + str(sub_id)


async def enabled(conn, owner, target_id):
    row = await one(conn, 'SELECT enabled,local_off FROM notification_targets WHERE owner=? AND target_id=?',
                    (owner, target_id))
    return not row or bool(row['enabled'] and not row['local_off'])


async def _route(conn, owner, kind, override=''):
    """The device selection and an opt-in to new TG summaries are independent."""
    row = await one(conn, '''SELECT targets_json,inherit_tg FROM notification_rules WHERE owner=? AND rule_key IN (?,?)
                             ORDER BY rule_key=? DESC LIMIT 1''', (owner, kind, override, override))
    return (json.loads(row['targets_json']), not row['inherit_tg']) if row else (None, False)


async def rule(conn, owner, kind, override=''):
    """None means N-1; an explicit empty selection means no external delivery."""
    return (await _route(conn, owner, kind, override))[0]


async def telegram_allowed(conn, owner, kind, override=''):
    if not await enabled(conn, owner, 'tg'):
        return False
    selected = await rule(conn, owner, kind, override)
    return selected is None or 'tg' in selected


def default_route(host, kind, targets, mode='inherit'):
    # Do not opt N-1 browsers into new classes of messages, or enable TG task
    # results merely because the bot is available for authentication.
    result = []
    for target in targets.values():
        if target['kind'] == 'browser':
            include = mode not in ('telegram', 'unavailable') and kind not in SERVICE_BODY
        elif target['kind'] == 'desktop':
            # N-1 Cron's fixed Push channel was Web Push, not every newly
            # registered desktop. Only inherited routing opts desktops in.
            include = mode not in ('telegram', 'push', 'both')
        elif mode != 'inherit':
            include = mode in ('both', 'telegram')
        elif kind == 'waiting':
            include = getattr(getattr(host.config.web, 'interaction_notifications', None), 'enabled', True)
        elif kind in ('server', 'ddns', 'update', 'instance'):
            include = True
        else:
            cfg = host.web_task_telegram.config.web.task_notifications
            events = set(cfg.events)
            include = cfg.enabled and ('agent_finished' in events if kind == 'agent' else
                                       bool({'task_failed', 'task_interrupted'} & events) if kind.endswith('failed') else
                                       'task_completed' in events or cfg.include_result)
        if include:
            result.append(target['id'])
    return result


async def active_targets(conn, host, owner, subscriptions, session_hash=''):
    targets = {}
    notifier = getattr(host, 'web_task_telegram', None)
    config = getattr(notifier, 'config', None) or getattr(host, 'config', None)
    if notifier and owner > 0 and owner in getattr(getattr(config, 'telegram', None), 'whitelist_ids', []):
        targets['tg'] = dict(id='tg', name='Telegram', kind='tg', enabled=True, lastSeenAt=0)
    for sub in subscriptions:
        tid = browser_id(sub['id'])
        targets[tid] = dict(id=tid, name=f'浏览器 {sub["id"]}', kind='browser', enabled=True,
                            lastSeenAt=sub['updated_at'] * 1000, current=sub['session_token_hash'] == session_hash)
    gateway = getattr(getattr(host, 'browser_push', None), 'gateway_sessions', None)
    active = ("SELECT session_hash FROM managed_push_sessions WHERE expires_at>? AND revoked_at=0" if gateway else
              "SELECT session_token_hash FROM web_sessions WHERE expires_at>? AND revoked_at=0 AND chat_id=t.owner")
    prefs = await many(conn, f"""SELECT * FROM notification_targets t WHERE owner=?
        AND (device_hash IS NULL OR session_hash IN ({active}))""", (owner, now_ms() // 1000))
    for pref in prefs:
        tid = pref['target_id']
        if pref['device_hash']:
            targets[tid] = dict(id=tid, name=pref['name'], kind='desktop', lastSeenAt=pref['seen_ms'],
                                current=session_hash == pref['session_hash'])
        if tid in targets:
            targets[tid]['masterEnabled'] = bool(pref['enabled'])
            targets[tid]['localOff'] = bool(pref['local_off'])
            targets[tid]['enabled'] = bool(pref['enabled'] and not pref['local_off'])
            if pref['name']:
                targets[tid]['name'] = pref['name']
    return targets


async def delivery_live(conn, owner, target, transport, ident):
    """Last-mile veto, including outboxes queued before the migration."""
    if not await enabled(conn, owner, target):
        return False
    row = await one(conn, '''SELECT e.read_ms,e.resolved_ms,d.status FROM notification_deliveries d
        JOIN notification_events e ON e.id=d.event_id WHERE d.owner=? AND d.target_id=?
        AND d.transport=? AND d.transport_id=?''', (owner, target, transport, ident))
    return not row or not (row['read_ms'] or row['resolved_ms'] or row['status'] == 'skipped')


async def _telegram(conn, host, owner, event, *, root, explicit, notice, agent_key):
    # Keep N-1 rich replies, thresholds, and actionable forms in their original
    # channels. Link them rather than sending a second summary for the same run.
    channel = 'tg'
    existing = None
    if event['interaction']:
        channel = 'interaction'
        existing = await one(conn, '''SELECT id,state FROM interaction_tg_outbox WHERE owner_chat_id=?
            AND interaction_id=? AND event_type='created' ''', (owner, event['interaction']))
    elif root:
        run = await one(conn, 'SELECT direct_reply FROM web_tg_notification_runs WHERE root_turn_uuid=? AND owner_chat_id=?',
                        (root, owner))
        if run and run['direct_reply'] and not agent_key:
            return channel, None, 'skipped', '已由 Telegram 主动对话回复'
        if run:
            existing = await one(conn, '''SELECT id,state FROM web_tg_notification_outbox WHERE root_turn_uuid=? AND
                ((?='' AND event_type IN ('result','task_completed','task_failed','task_interrupted')) OR delivery_key=?)
                ORDER BY id DESC LIMIT 1''', (root, agent_key, agent_key))
    if not existing and (notice or explicit):
        # Selecting a destination is NOT permission to export an answer or to
        # change approval rights. A new TG route gets just the safe projection.
        channel = 'tg'
        key = event['source_key'] if notice else 'notice:' + event['id']
        fields = notice or dict(title=event['title'], text=event['body'], conversation_uuid=event['conversation'])
        if await host.web_task_telegram.send_notice(key, owner_chat_id=owner, conn=conn, **fields):
            existing = await one(conn, 'SELECT id,state FROM web_tg_notification_outbox WHERE delivery_key=?', (key + ':notice',))
            if not existing:  # A synchronous adapter can acknowledge without a local outbox.
                return channel, None, 'sent', ''
            if event['kind'].startswith('webhook_'):
                await conn.execute('INSERT OR IGNORE INTO webhook_notification_routes VALUES(?,?,?)',
                                   (key, event['source_key'], event['created_ms']))
    if not existing:
        return channel, None, 'skipped', '未达到原有通知门槛或未选择此事件'
    status = {'cancelled': 'skipped', 'processing': 'pending', 'unknown': 'failed'}.get(existing['state'], existing['state'])
    return channel, existing['id'], status, '请先核实 Telegram 回执' if existing['state'] == 'unknown' else ''


async def publish(conn, host, owner, conversation, key, kind, payload, subscriptions, *, title='', body='',
                  override='', mode='inherit', tg_root='', tg_notice=None, agent_key='', only='', suppressed='', merged=0):
    """Freeze one event and its device selections, within the caller's writer transaction."""
    old = await one(conn, 'SELECT id FROM notification_events WHERE owner=? AND source_key=?', (owner, key))
    if old and not suppressed and await one(conn, """SELECT 1 FROM notification_deliveries
            WHERE event_id=? AND transport='policy'""", (old['id'],)):
        # A previously suppressed result can be explicitly requeued by its
        # owner. There are no transport receipts to replay in that case.
        await conn.execute('DELETE FROM notification_events WHERE id=?', (old['id'],))
        old = None
    if old:
        return bool(await one(conn, "SELECT 1 FROM notification_deliveries WHERE event_id=? AND status IN ('pending','sent')", (old['id'],)))
    now = now_ms()
    conv = await one(conn, '''SELECT title,activity_version,activity_read_version,activity_result_json FROM web_conversations
        WHERE conversation_uuid=? AND owner_chat_id=?''', (conversation, owner)) if conversation else None
    version = int(conv['activity_version'] or 0) if conv and kind != 'waiting' else 0
    if version and kind == 'agent':
        # A legacy task notification without an operation has no conversation
        # watermark. Never give it the read receipt of an unrelated result.
        from app.web_console.activity import activity_fields
        if activity_fields(conv)['activityResult'].get('opId') != key:
            version = 0
    read = bool(version and version <= conv['activity_read_version'] and kind in ('completed', 'failed', 'agent'))
    interaction = key.removeprefix('interaction:') if kind == 'waiting' else ''
    label = '测试通知' if kind == 'test' else TYPES[kind][0]
    title = ' '.join((title or (conv['title'] if conv else '') or label).split())[:100] or label
    path = PATHS.get(kind.split('_')[0], '')
    event = dict(id=uid(), source_key=key, owner=owner, kind=kind, title=title, body=body or label,
                 conversation=conversation if conv else '', version=version, interaction=interaction,
                 path=path, created_ms=now, read_ms=now if read else 0)
    await insert(conn, 'notification_events', **event)
    targets = await active_targets(conn, host, owner, subscriptions)
    # Fixed N-1 Cron channels are not an inheritance request, even if a newer
    # global rule or an old per-job override is present.
    selected, explicit = (await _route(conn, owner, kind, override)
                          if mode not in ('push', 'telegram', 'both') else (None, False))
    if only:
        selected, explicit = [only], True
    # A saved rule can select a desktop explicitly while retaining the old TG
    # threshold. Freeze that decision before applying automatic defaults.
    explicit_target = selected is not None
    if selected is None:
        selected = default_route(host, kind, targets, mode)
    if path:
        payload['path'] = path
    # N-1 push presence and pending-form checks still require the original
    # conversation handle when no local conversation projection exists yet.
    foreign = conversation and not conv and await one(conn,
        'SELECT 1 FROM web_conversations WHERE conversation_uuid=? AND owner_chat_id<>?', (conversation, owner))
    payload.update(tag='ob-notice:' + event['id'], conversationUuid='' if foreign else conversation)
    sent = False

    async def record(tid, name, channel, transport_id, state, reason):
        await insert(conn, 'notification_deliveries', id=uid(), owner=owner, event_id=event['id'],
                     target_id=tid, target_name=name, transport=channel, transport_id=transport_id,
                     status=state, reason=reason, created_ms=now,
                     explicit_target=int(channel == 'desktop' and explicit_target))

    if merged:
        await record('digest', '异常汇总', '', None, 'merged', f'已合并 {merged} 项异常')
    if suppressed or not selected:
        await record('', '未推送', 'policy' if suppressed else '', None, 'skipped', suppressed or '未选择接收目标')
        return False
    for tid in selected:
        target = targets.get(tid)
        if not target or not target['enabled'] or read:
            await record(tid, target['name'] if target else '设备', '', None, 'skipped',
                         '会话已读' if read else '目标已停用' if target else '目标已失效')
            continue
        channel = target['kind']
        status, reason, transport_id = 'pending', '', None
        if channel == 'tg':
            channel, transport_id, status, reason = await _telegram(
                conn, host, owner, event, root=tg_root, explicit=explicit, notice=tg_notice, agent_key=agent_key)
        elif channel == 'browser':
            sub_id = int(tid.split(':')[1])
            await conn.execute('''INSERT OR IGNORE INTO web_push_deliveries
                (subscription_id,event_key,payload_json,next_attempt_at,created_at) VALUES(?,?,?,?,?)''',
                (sub_id, key, json.dumps(payload, ensure_ascii=False), now // 1000, now // 1000))
            queued = await one(conn, 'SELECT id,state FROM web_push_deliveries WHERE subscription_id=? AND event_key=?', (sub_id, key))
            transport_id = queued['id']
            status = {'accepted': 'sent', 'suppressed': 'skipped'}.get(queued['state'], queued['state'])
        await record(tid, target['name'], channel, transport_id, status, reason)
        sent |= status in ('pending', 'sent')
    return sent


async def service_notice(host, owner, key, kind, *, title, text, conversation_uuid='', **tg_fields):
    """Route a previously TG-only operational notice without copying its private text."""
    push = host.browser_push
    return await push.enqueue(owner, conversation_uuid, key, kind, host=host,
                              tg_notice=dict(title=title, text=text, text_html=True,
                                             conversation_uuid=conversation_uuid, **tg_fields))
