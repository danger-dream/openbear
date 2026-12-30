"""Notification routing and recovery against isolated SQLite and captured transports."""
from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace

import pytest

from app import notifications
from app.services import Services
from app.webhooks import notifications as hooks
from app.webhooks.repository import many, one
from tests import test_notifications as fixtures
from tests.test_cron import create as cron_job
from tests.test_cron import run as run_cron
from tests.test_web_push import subscription
from tests.test_web_task_telegram import NotificationBot, _config
from tests.test_webhooks_backend import create

base_env, cron_env, center = fixtures.base_env, fixtures.cron_env, fixtures.center


async def browser(e):
    response = await e.client.post('/api/push/subscription', cookies=e.cookie, json={'subscription': subscription()})
    assert response.status == 200
    return next(t['id'] for t in (await e.api('/settings'))['targets'] if t['kind'] == 'browser')


def telegram(e, *events):
    tg = e.server.web_task_telegram
    tg.apply_config(_config(events=list(events), include_result=False))
    tg.bot = NotificationBot()
    return tg


async def deliver(tg):
    while delivery := await tg._claim_due():
        await tg._deliver(delivery)
    return [m['body'] for m in tg.bot.sent]


@pytest.mark.parametrize('mode,expected', [('telegram', ['result']), ('push', ['browser']),
                                           ('both', ['browser', 'result']), ('inherit', ['desktop'])])
async def test_fixed_cron_channels_do_not_inherit_new_rules(center, mode, expected):
    e = center
    tid = await browser(e)
    job = await cron_job(e, notifications={'mode': mode})
    conflicting = {'telegram': [tid], 'push': ['tg'], 'both': [], 'inherit': []}[mode]
    await e.api('/settings', dict(action='rule', type='cron_completed', targets=conflicting))
    await e.api('/settings', dict(action='override', key='cron:' + job['id'], targets=[e.tid]))
    result = await run_cron(e, job)
    assert result['notificationState'] == 'enqueued'
    tg = e.server.web_task_telegram
    tg.bot = NotificationBot()
    kinds = [r['event_type'] for r in await many(e.db.conn, 'SELECT event_type FROM web_tg_notification_outbox')]
    if (await e.api(e.feed))['items'][0]['notify']:
        kinds.append('desktop')
    if await e.server.browser_push.deliver_one():
        kinds.append('browser')
    assert sorted(kinds) == expected
    assert len(await deliver(tg)) == int('result' in expected)
    assert e.server.browser_push.send.await_count == int('browser' in expected)


@pytest.mark.parametrize('legacy', [False, True])
async def test_all_read_is_bounded_by_the_snapshot_even_with_equal_timestamps(center, monkeypatch, legacy):
    e = center
    now = int(time.time() * 1000)
    monkeypatch.setattr(notifications, 'now_ms', lambda: now)
    send = e.server.browser_push.enqueue
    await e.api('/settings', dict(action='rule', type='server', targets=[e.tid]))
    await send(123, '', 'before', 'server')
    snapshot = await e.api()
    await send(123, '', 'later', 'server')
    await e.api('/read', dict(all=True, through='unknown'), expected=409)
    if legacy:
        await e.api('/read', dict(all=True))
    else:
        # A different tab may already have refreshed the session.
        await e.api()
        await e.api('/read', dict(all=True, through=snapshot['readThrough']))
    result = await e.api(e.feed)
    assert result['unread'] == 1
    assert [(i['read'], i['notify']) for i in result['items']] == [(False, True), (True, False)]
    assert result['items'][0]['id'] == result['readThrough']


async def test_offline_desktop_beyond_history_and_empty_destinations(center):
    e = center
    await e.api('/settings', dict(action='rule', type='server', targets=[e.tid]))
    assert await e.server.browser_push.enqueue(123, '', 'wanted', 'server')
    await e.api('/settings', dict(action='rule', type='server', targets=[]))
    async with e.db.write_transaction() as conn:
        for i in range(100):
            assert not await notifications.publish(conn, e.server, 123, '', f'silent:{i}', 'server', {}, [])
    assert (await e.api())['unread'] == 101
    feed = await e.api(e.feed)
    assert feed['unread'] == 101 and len(feed['items']) == 101
    assert [i['notify'] for i in feed['items']] == [False] * 100 + [True]
    assert not await one(e.db.conn, "SELECT 1 FROM notification_deliveries WHERE status='pending'")
    assert not await one(e.db.conn, 'SELECT 1 FROM web_tg_notification_outbox')
    # Multiple batches, with no older events stranded after the last GET.
    async with e.db.write_transaction() as conn:
        for i in range(215):
            await notifications.publish(conn, e.server, 123, '', f'backlog:{i}', 'server', {}, [], only=e.tid)
    fetched = set()
    for _ in range(2):
        data = await e.api(e.feed)
        assert data['unread'] == 316
        fetched.update(i['id'] for i in data['items'] if i['notify'])
    assert len(fetched) == 215
    assert not await one(e.db.conn, "SELECT 1 FROM notification_deliveries WHERE status='pending'")
    await e.api('/read', dict(all=True, through=feed['readThrough']))
    assert (await e.api())['unread'] == 215


@pytest.mark.parametrize('wait,status', [(False,'completed'), (True,'completed'), (True,'failed')])
async def test_detached_agent_waits_for_committed_completion_version(center, wait, status):
    e = center
    h = e.server
    tid = await browser(e)
    tg = telegram(e, 'agent_finished')
    await e.api('/settings', dict(action='rule', type='agent', targets=['tg', tid, e.tid]))
    conv = await h._create_web_conversation(123, title='Agent', model='openai/gpt')
    live = h._live_for(conv)
    await live.publish(dict(type='accepted', turnUuid='first', runUuid='first'))
    await live.publish(dict(type='done'))
    await e.db.conn.execute('UPDATE web_conversations SET activity_read_version=activity_version')
    await e.db.conn.commit()
    await live.publish(dict(type='accepted', turnUuid='next', runUuid='next'))
    await live.publish(dict(type='tool_start', toolCallId='call', name='Agent', arguments='{}'))
    await live.publish(dict(type='tool_progress', toolCallId='call', name='Agent',
                            payload=dict(taskUuid='A', status='running', detached=True,
                                         task=dict(taskUuid='A', status='running'))))
    if wait:
        waiting = dict(taskUuid='A', status='needs_openbear_control')
        await live.publish(dict(type='task_notification', **waiting))
        await h._publish_agent_notification_completion(live, waiting)
        assert not await one(e.db.conn, "SELECT 1 FROM notification_events WHERE kind='agent'")
        assert not await one(e.db.conn, "SELECT 1 FROM web_tg_notification_outbox WHERE event_type='agent_finished'")
    await live.publish(dict(type='accepted', turnUuid='next', runUuid='follow-up', taskNotification=True,
                            ts=(int(time.time()) - 240) * 1000))
    completed = dict(taskUuid='A', status=status)
    if not wait:
        completed['task'] = dict(completed)
    await live.publish(dict(type='task_notification', taskUuid='A', status=status))
    assert not await one(e.db.conn, "SELECT 1 FROM notification_events WHERE kind='agent'")
    await h._publish_agent_notification_completion(live, completed)
    agent, = [i for i in (await e.api(e.feed))['items'] if i['type'] == 'agent']
    await live.publish(dict(type='task_notification', taskUuid='A', status=status))
    assert [i['id'] for i in (await e.api())['items'] if i['type'] == 'agent'] == [agent['id']]
    assert (agent['version'], agent['read'], agent['notify']) == (2, False, True)
    assert agent.get('taskCategory', 'completed') == status
    assert len(await deliver(tg)) == 1 and 'Agent 执行结束' in tg.bot.sent[0]['body']
    while await h.browser_push.deliver_one():
        pass
    assert h.browser_push.send.await_count == 1
    await e.db.conn.execute('UPDATE web_conversations SET activity_read_version=activity_version')
    await e.db.conn.commit()
    assert (await e.api(e.feed))['unread'] == 0


@pytest.mark.parametrize('outcome,elapsed,expected', [
    ('interrupted', 240, 'task_interrupted'), ('completed', 240, 'task_completed'),
    ('failed', 240, 'task_failed'), ('completed', 10, None), ('direct', 10, 'task_completed'),
])
async def test_recovery_links_one_correct_telegram_terminal(center, monkeypatch, outcome, elapsed, expected):
    e = center
    h = e.server
    tg = telegram(e, 'task_interrupted', 'task_completed', 'task_failed')
    kind = 'failed' if outcome in ('failed', 'interrupted') else 'completed'
    # Remove then select TG so this is explicitly a new TG route, not merely
    # an unchanged projection of the user's long-task thresholds.
    if elapsed > 180 or outcome == 'direct':
        for targets in ([], ['tg']):
            await e.api('/settings', dict(action='rule', type=kind, targets=targets))
    conv = await h._create_web_conversation(123, title='任务', model='openai/gpt')
    live = h._live_for(conv)
    now = int(time.time())
    await live.publish(dict(type='accepted', turnUuid='r', runUuid='r', source='telegram' if outcome == 'direct' else 'user',
                            ts=(now - elapsed) * 1000))
    if outcome == 'interrupted':
        await Services._mark_interrupted_web_runtime_operations(SimpleNamespace(web_admin=h, db=e.db))
    else:
        # Commit the operation, then simulate a crash before either observer.
        with monkeypatch.context() as m:
            m.setattr(h, 'browser_push', None)
            m.setattr(h, 'web_task_telegram', None)
            await live.publish(dict(type='error' if outcome == 'failed' else 'done'))
    # Recovery time must not turn an originally short completion into a long run.
    monkeypatch.setattr('app.web_task_telegram._now', lambda: now + 240)
    await h.browser_push.recover()
    await h.browser_push.recover()
    monkeypatch.setattr(tg, '_worker_loop', asyncio.Event().wait)
    await tg.start()
    await tg.stop()
    assert len(await deliver(tg)) == int(expected is not None)
    rows = await many(e.db.conn, "SELECT event_type FROM web_tg_notification_outbox WHERE state='sent'")
    assert [r['event_type'] for r in rows] == ([expected] if expected else [])
    assert len((await e.api())['items']) == 1


@pytest.mark.parametrize('read,late,retry,progress', [
    ([0], [], False, False), ([1], [], False, False), ([], [], False, False),
    ([0, 1], [], False, False), ([], [0], True, False), ([], [1], False, True), ([0, 1], [], False, True),
    ([], [0], 'manual', False),
])
async def test_telegram_summary_honors_individual_receipts(center, monkeypatch, read, late, retry, progress):
    e = center
    tg = telegram(e, 'agent_finished', *(['task_started'] if progress else []))
    conv = await e.server._create_web_conversation(123, title='会话', model='openai/gpt')
    live = e.server._live_for(conv)
    now = int(time.time())
    await live.publish(dict(type='accepted', turnUuid='r', runUuid='r', ts=now * 1000))
    for i in range(2):
        await live.publish(dict(type='task_notification', taskUuid=f'task{i}', status='completed', title=f'agent{i}'))
    events = await many(e.db.conn, "SELECT id FROM notification_events WHERE kind='agent' ORDER BY rowid")
    assert len(events) == 2
    for i in read:
        await e.api('/read', {'id':events[i]['id']})
    monkeypatch.setattr('app.web_task_telegram._now', lambda: now + 200)
    delivery = await tg._claim_due()
    assert delivery and delivery.event_type == 'threshold_summary'
    if retry == 'manual':
        await tg._mark(delivery, 'failed', 'fixture')
        await e.api('/read', {'id':events[0]['id']})
        record = await one(e.db.conn, "SELECT id FROM notification_deliveries WHERE target_id='tg' AND event_id=?", (events[1]['id'],))
        await e.api('/settings', dict(action='retry', id=record['id']))
        delivery = await tg._claim_due()
    elif retry:
        await tg._retry(delivery, 'fixture', delay=2)
        now += 3
        delivery = await tg._claim_due()
    for i in late:
        await e.api('/read', {'id':events[i]['id']})
    await tg._deliver(delivery)
    assert not await tg._claim_due()
    assert len(tg.bot.sent) == int(progress or len(read + late) < 2)
    text = tg.bot.sent[0]['body'] if tg.bot.sent else ''
    assert ('任务启动' in text) == progress
    for i, event in enumerate(events):
        skipped = i in read + late
        assert (f'agent{i}' in text) != skipped
        row = await one(e.db.conn, "SELECT status FROM notification_deliveries WHERE target_id='tg' AND event_id=?", (event['id'],))
        if skipped and retry == 'manual':
            assert row['status'] == 'failed'  # already failed before read; never retried
        else:
            assert row['status'] == ('skipped' if skipped else 'sent')


async def test_saving_projected_defaults_pins_the_devices_but_not_the_telegram_threshold(center):
    e = center
    tg = telegram(e, 'task_completed')
    route = (await e.api('/settings'))['rules']['completed']
    assert set(route) == {'tg', e.tid}
    await e.api('/settings', dict(action='rule', type='completed', targets=route))
    second = (await e.api('/desktop', dict(e.device, deviceId='48ae3ed4-27ef-4905-a31c-57e27ba9f101')))['targetId']
    rules = (await e.api('/settings'))['rules']
    assert rules['completed'] == route
    assert second in rules['failed']  # no saved rule: defaults still discover devices
    await e.api('/settings', dict(action='rule', type='completed', targets=[second, 'not-a-device']), expected=400)
    live = e.server._live_for(await e.server._create_web_conversation(123, title='短任务', model='openai/gpt'))
    await live.publish(dict(type='accepted', turnUuid='short', runUuid='short'))
    await live.publish(dict(type='done'))
    assert not await deliver(tg)
    first, = (await e.api(e.feed))['items']
    other, = (await e.api('?targetId=' + second))['items']
    assert first['notify'] and first['explicitTarget']
    assert not other['notify'] and not other.get('explicitTarget')


@pytest.mark.parametrize('kind', ['completed', 'cron_failed', 'agent', 'webhook_completed'])
async def test_desktop_rule_priority_is_frozen_per_delivery(center, kind):
    e = center
    rule = dict(action='rule', type=kind)
    override = ''
    if kind == 'webhook_completed':
        hook = await create(e)
        override = 'webhook:' + hook['endpoint']['id']
        rule = dict(action='override', key=override)

    async def send(title):
        return await e.server.browser_push.enqueue(123, '', title, kind.split('_')[-1], notice_type=kind,
                                                   task_title=title, override=override)

    assert await send('default')
    await e.api('/settings', dict(rule, targets=[e.tid]))
    assert await send('chosen')
    await e.api('/settings', dict(rule, targets=[]))
    assert not await send('excluded')
    # Poll after the rule changed; replays must carry the same per-device decision.
    for _ in range(2):
        rows = (await e.api(e.feed))['items']
        assert {r['title']: (r['notify'], r.get('explicitTarget', False)) for r in rows} == {
            'default': (True, False), 'chosen': (True, True), 'excluded': (False, False)}
    assert not any(i.get('explicitTarget') for i in (await e.api())['items'])
    await e.api('/settings', dict(rule, targets=[e.tid]))
    await e.api('/settings', dict(action='target', id=e.tid, enabled=False))
    assert not await send('disabled')
    assert not any(i['notify'] or i.get('explicitTarget') for i in (await e.api(e.feed))['items'])


async def test_saving_unchanged_route_or_editing_other_devices_preserves_threshold(center):
    e = center
    tg = telegram(e, 'task_completed')
    conv = await e.server._create_web_conversation(123, title='短任务', model='openai/gpt')
    live = e.server._live_for(conv)
    route = (await e.api('/settings'))['rules']['completed']
    assert set(route) == {'tg', e.tid}
    for i, targets in enumerate([None, route[::-1], ['tg'], ['tg'], [], ['tg'], ['tg']]):
        if targets is not None:
            await e.api('/settings', dict(action='rule', type='completed', targets=targets))
        await live.publish(dict(type='accepted', turnUuid=f'r{i}', runUuid=f'r{i}'))
        await live.publish(dict(type='done'))
        assert len(await deliver(tg)) == max(0, i - 4)
    await live.publish(dict(type='accepted', turnUuid='long', runUuid='long', ts=(int(time.time()) - 240) * 1000))
    await live.publish(dict(type='done'))
    assert len(await deliver(tg)) == 3 and 'OpenBear 任务已完成' in tg.bot.sent[-1]['body']


@pytest.mark.parametrize('size', [99, 100, 101])
async def test_hook_stage_digest_atomic_window_across_batch_limit(center, monkeypatch, size):
    e = center
    hook = await create(e, notifications={'policy':'errorsDigest', 'digestSeconds':60})
    now = e.s.clock()
    e.s.clock = lambda: now
    async with e.db.webhook_transaction() as conn:
        for i in range(size + 1):
            if i == size:
                now += 61000
            await hooks.stage_result(e.s, conn, dict(stage='pre', endpoint_id=hook['endpoint']['id'], revision=1,
                                                     job_id=str(i), execution_fence=1))
    with monkeypatch.context() as m:
        async def fail(*args, **kwargs):
            raise RuntimeError('retry')
        m.setattr(notifications, 'publish', fail)
        with pytest.raises(RuntimeError, match='retry'):
            await hooks.tick(e.s)
    assert (await one(e.db.conn, 'SELECT COUNT(*) AS n FROM notification_hook_stages'))['n'] == size + 1
    await hooks.tick(e.s)
    await hooks.tick(e.s)
    first, = (await e.api(e.feed))['items']
    assert first['notify'] and first['body'] == f'触发器脚本异常汇总（{size}项）'
    now += 61000
    await hooks.tick(e.s)
    assert [i['body'] for i in (await e.api())['items']] == ['触发器脚本异常汇总（1项）', first['body']]
    assert not await one(e.db.conn, 'SELECT 1 FROM notification_hook_stages')
