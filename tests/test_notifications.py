"""Real owner login, isolated controller, fake models and captured transports."""
from __future__ import annotations

import asyncio
import time
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.instances.notifications import deliver as deliver_instance
from app.servers.reminders import Reminders
from app.update.service import UpdateService
from app.web_console.core import _COOKIE, _sha256
from app.webhooks.repository import many, one
from tests.test_cron import create as cron_job, cron_env, run as run_cron  # noqa: F401
from tests.test_web_admin import FakeRunFactory, _login_cookie
from tests.test_web_push import subscription
from tests.test_web_task_telegram import NotificationBot
from tests.test_webhooks_backend import accept, create, drain_scripts, env as base_env  # noqa: F401
from tests.test_webhooks_controls_matrix import reporting_backend


@pytest.fixture
async def center(cron_env):
    e = cron_env
    e.server.config.storage.db_path = e.db.path
    # Only the tests below drain these queues, never the live network.
    await e.server.browser_push.stop()
    e.server.browser_push.send = AsyncMock(return_value=201)
    e.cookie = {_COOKIE: await _login_cookie(e)}

    async def api(path='', body=None, *, cookies=None, expected=200):
        response = await e.client.request('POST' if body is not None else 'GET', '/api/notifications' + path,
                                          json=body, cookies=cookies or e.cookie)
        assert response.status == expected, await response.text()
        data = await response.json()
        assert data['ok'] == (expected == 200), data
        return data

    e.api = api
    e.device = dict(deviceId=str(uuid.uuid4()), name='台式机', enabled=True)
    e.tid = (await api('/desktop', e.device))['targetId']
    e.feed = '?targetId=' + e.tid
    yield e


async def test_unattended_schedule_and_webhook_notify_once(center):
    e = center
    job = await cron_job(e, notifications={'mode': 'inherit'})
    hook = await create(e, batching={'enabled': False})
    for group, key in [('cron', job['id']), ('webhook', hook['endpoint']['id'])]:
        await e.api('/settings', dict(action='rule', type=group + '_completed', targets=[]))
        await e.api('/settings', dict(action='override', key=group + ':' + key, targets=[e.tid, 'tg']))
    # No user posts to either conversation. Run the scheduler rather than the
    # manual 'run now' command, and accept real Webhook ingress.
    await e.db.conn.execute('UPDATE cron_jobs SET next_run_at_ms=?', (e.cron.clock() - 1,))
    await e.db.conn.commit()
    await e.cron.tick()
    await asyncio.gather(*list(e.cron.tasks.values()))
    run = await one(e.db.conn, 'SELECT * FROM cron_runs')
    assert (run['trigger_kind'], run['status'], run['notification_state']) == ('scheduled', 'completed', 'enqueued'), run
    e.server.llm_factory = FakeRunFactory(reporting_backend(e), context_window=128000)
    await accept(e, hook, '{"private":"private-hook-input"}')
    await e.worker.tick()
    await asyncio.gather(*e.server.runs.scheduler.tasks(kind='controller'))
    await e.worker.tick()
    await e.worker.tick()
    assignment = await one(e.db.conn, 'SELECT * FROM webhook_assignments')
    assert assignment['terminal_reason'] == 'normal'
    origins = await many(e.db.conn, 'SELECT origin_kind,last_interaction_at_ms FROM web_conversations')
    assert {(c['origin_kind'], c['last_interaction_at_ms']) for c in origins} == {('cron', 0), ('webhook', 0)}
    assert not await many(e.db.conn, 'SELECT root_uuid FROM web_push_runs')
    feed = await e.api(e.feed)
    assert {i['type'] for i in feed['items']} == {'cron_completed', 'webhook_completed'}, feed
    assert all(i['notify'] and not i['pending'] for i in feed['items']) and feed['unread'] == 2
    assert {i['conversationUuid'] for i in feed['items']} == {run['conversation_uuid'], assignment['conversation_uuid']}
    assert 'private-hook-input' not in str(feed)
    assert len(await many(e.db.conn, 'SELECT * FROM web_tg_notification_outbox')) == 2
    assert not any(i['notify'] for i in (await e.api())['items'])
    await e.api('/read', {'id': feed['items'][0]['id']})
    assert (await e.api(e.feed))['unread'] == 1
    await e.api('/read', {'all': True})
    assert not any(i['notify'] for i in (await e.api(e.feed))['items'])


async def test_owner_session_device_and_master_precedence(center):
    e = center
    settings = '/settings'
    await e.api(settings, dict(action='target', id=e.tid, enabled=False, name='已改名'))
    assert (await e.api('/desktop', e.device))['targetId'] == e.tid
    device = next(t for t in (await e.api(settings))['targets'] if t['id'] == e.tid)
    assert not device['enabled'] and device['name'] == '已改名' and device['current']
    await e.api(settings, dict(action='test', id=e.tid), expected=409)
    await e.api(settings, dict(action='target', id='tg', enabled=False))
    job = await cron_job(e, notifications={'mode': 'both'})
    key = 'cron:' + job['id']
    await e.api(settings, dict(action='override', key=key, targets=['tg', e.tid]))
    await run_cron(e, job)
    assert not (await e.api(e.feed))['items'][0]['notify']
    assert not await many(e.db.conn, 'SELECT * FROM web_tg_notification_outbox')
    await e.api(settings, dict(action='target', id=e.tid, enabled=True))
    await e.api(settings, dict(action='test', id=e.tid))
    assert (await e.api(e.feed))['items'][0]['notify']
    other = {_COOKIE: await _login_cookie(e)}  # TG login still succeeds.
    assert not any(i['notify'] for i in (await e.api(e.feed, cookies=other))['items'])
    outsider = {_COOKIE: 'other-owner'}
    await e.db.conn.execute('INSERT INTO web_sessions(session_token_hash,chat_id,expires_at) VALUES(?,?,?)',
                            (_sha256(outsider[_COOKIE]), 456, int(time.time()) + 60))
    await e.db.conn.commit()
    assert (await e.api(e.feed, cookies=outsider))['items'] == []
    await e.api(settings, dict(action='override', key=key, targets=[]), cookies=outsider, expected=404)
    await e.api(settings, dict(action='target', id=e.tid, enabled=False), cookies=outsider, expected=404)
    await e.api(settings, dict(action='rule', type='server', targets=[e.tid]), cookies=outsider, expected=400)
    await e.api(settings, dict(action='remove', id=e.tid))
    assert (await e.api(settings))['overrides'][key] == ['tg']
    assert not any(i['notify'] for i in (await e.api(e.feed))['items'])
    await e.api(settings, dict(action='override', key=key, targets=None))
    assert key not in (await e.api(settings))['overrides']
    await e.api(cookies={_COOKIE: 'invalid'}, expected=401)


@pytest.mark.parametrize('compact', [True, False])
async def test_agent_control_waits_for_a_real_user_question_then_reports_completion(center, compact):
    e = center
    h = e.server
    conv = await h._create_web_conversation(123, title='待裁决', model='openai/gpt')
    cid = conv['conversation_uuid']
    for kind in ('agent', 'waiting'):
        await e.api('/settings', dict(action='rule', type=kind, targets=[e.tid]))
    live = h._live_for(conv)
    await live.publish(dict(type='accepted', turnUuid='turn', runUuid='turn'))
    await live.publish(dict(type='tool_start', toolCallId='spawn', name='Agent', arguments='{}'))
    await live.publish(dict(type='tool_progress', toolCallId='spawn', name='Agent',
                            payload=dict(taskUuid='A', status='running', detached=True,
                                         task=dict(taskUuid='A', status='running'))))
    wait = dict(taskUuid='A', task=dict(taskUuid='A', status='needs_openbear_control'))
    if not compact:
        wait['status'] = 'needs_openbear_control'
    assert h._is_waiting_control_notification(wait)
    await h._publish_agent_notification_completion(live, wait)
    assert not (await e.api(e.feed))['items']
    question = asyncio.create_task(h.interactions.request(
        dict(action='confirm', title='核对选择', body='是否继续？'), owner_chat_id=123, conversation_uuid=cid,
        turn_uuid='turn', tool_call_id='decide'))
    try:
        async with asyncio.timeout(4):
            while not (items := (await e.api(e.feed))['items']):
                await asyncio.sleep(0.01)
        item, = items
        assert item['type'] == 'waiting' and item['pending'] and item['notify']
        await h._publish_agent_notification_completion(live, wait)
        assert (await h.interactions.submit(item['interactionId'], 123, {'confirmed':True}))['ok']
        assert (await question)['confirmed']
    finally:
        if not question.done():
            question.cancel()
            await asyncio.gather(question, return_exceptions=True)
    for _ in range(2):
        await h._publish_agent_notification_completion(live, dict(taskUuid='A', status='completed'))
    completed, answered = (await e.api(e.feed))['items']
    assert completed['type'] == 'agent' and completed['notify'] and not completed['pending']
    assert answered['type'] == 'waiting' and answered['resolved'] and not answered['notify']


async def test_interaction_receipts_and_activity_read(center):
    e = center
    h = e.server
    conv = await h._create_web_conversation(123, title='测试会话', model='openai/gpt')
    cid = conv['conversation_uuid']
    for terminal in ('answered', 'cancelled', 'timeout'):
        task = asyncio.create_task(h.interactions.request(dict(action='confirm', title='private-question', body='private-text', sensitive=True),
                                                         owner_chat_id=123, conversation_uuid=cid))
        try:
            async with asyncio.timeout(4):
                while True:
                    data = await e.api(e.feed)
                    if data['items'] and data['items'][0]['pending']:
                        break
            item = data['items'][0]
            assert item['notify'] and 'private-' not in str(data)
            await e.api('/read', {'id': item['id']})
            seen = (await e.api(e.feed))['items'][0]
            assert seen['read'] and seen['pending'] and not seen['resolved'] and not seen['notify']
            if terminal == 'answered':
                assert (await h.interactions.submit(item['interactionId'], 123, {'confirmed': True}))['ok']
            else:
                await h.interactions.terminate(item['interactionId'], terminal)
            assert (await task)['status'] == terminal
            resolved = (await e.api(e.feed))['items'][0]
            assert resolved['resolved'] and not resolved['pending'] and not resolved['notify']
        finally:
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
    live = h._live_for(conv)
    for root, terminal in [('first', 'done'), ('second', 'error')]:
        await live.publish(dict(type='accepted', turnUuid=root, runUuid=root))
        await live.publish(dict(type=terminal, error='private-error'))
    data = await e.api(e.feed)
    assert 'private-' not in str(data)
    recent, first = data['items'][:2]
    assert (first['type'], recent['type']) == ('completed', 'failed')
    assert first['notify'] and recent['notify'] and first['version'] < recent['version']
    response = await e.client.post('/api/conversation-tree/read', cookies=e.cookie,
        json={'items': [dict(conversationUuid=cid, version=first['version'])]})
    assert response.status == 200
    recent, first = (await e.api(e.feed))['items'][:2]
    assert first['read'] and not first['notify'] and recent['notify']


async def test_transport_capture_retry_and_business_switch(center):
    e = center
    push = e.server.browser_push
    info = subscription()
    response = await e.client.post('/api/push/subscription', cookies=e.cookie, json={'subscription': info})
    assert response.status == 200
    settings = await e.api('/settings')
    assert info['endpoint'] not in str(settings)
    tid = next(t['id'] for t in settings['targets'] if t['kind'] == 'browser')
    await e.api('/settings', dict(action='target', id='tg', enabled=False))
    for kind in ('server', 'ddns', 'instance', 'update'):
        await e.api('/settings', dict(action='rule', type=kind, targets=[tid, 'tg']))
    service = SimpleNamespace(db=e.db, host=e.server, web_admin=e.server, config=e.server.config, bot=e.server.bot,
                              row=AsyncMock(return_value={'status': 'active'}))
    row = dict(owner=123, text='private-operational-text', conversation_uuid='')
    for kind in ('traffic', 'ddns_fail'):
        assert await Reminders(service)._send(dict(row, id=kind, kind=kind)) == 'enqueued'
    assert await deliver_instance(service, dict(row, id='notice', instance_id='isolated')) == 'enqueued'
    await UpdateService(service)._notify_admins(row['text'])
    assert {i['type'] for i in (await e.api())['items']} == {'server', 'ddns', 'instance', 'update'}
    assert not await many(e.db.conn, 'SELECT * FROM web_tg_notification_outbox')
    assert not any(i['notify'] for i in (await e.api(e.feed))['items'])
    push.send.return_value = 403
    assert await push.deliver_one()
    failed = next(r for r in (await e.api('/settings'))['records'] if r['status'] == 'failed')
    await e.api('/settings', dict(action='retry', id=failed['id']))
    await e.api('/settings', dict(action='retry', id=failed['id']), expected=409)
    push.send.return_value = 201
    assert await push.deliver_one()
    assert push.send.await_count == 2
    payload = push.send.call_args.args[1]
    assert payload['tag'] == 'ob-notice:' + (await e.api())['items'][-1]['id']
    assert 'private-operational-text' not in str(payload)
    assert next(r for r in (await e.api('/settings'))['records'] if r['id'] == failed['id'])['status'] == 'sent'
    await e.api('/settings', dict(action='target', id=tid, enabled=False))
    assert not await push.deliver_one()
    await e.api('/settings', dict(action='remove', id=tid))
    assert not await push.subscriptions(123)
    # A direct Telegram turn is not a business notification.
    conv = await e.server._create_web_conversation(123, title='对话', model='openai/gpt')
    notifier = e.server.web_task_telegram
    await notifier.enable_direct_reply(conv, 'reply')
    await notifier.finish('reply', 'completed')
    notifier.bot = NotificationBot()
    await notifier._deliver(await notifier._claim_due())
    assert len(notifier.bot.sent) == 1 and notifier.bot.sent[0]['chat_id'] == 123


async def test_no_model_script_only_and_digest(center):
    e = center
    script = ('import sys,json\nbody=json.load(sys.stdin)["body"]\n'
              'if body.get("fail"): raise RuntimeError("private-failure")\n'
              'print(json.dumps({"decision":"skip_model","outcome":"handled","result":"private-answer"}))')
    hook = await create(e, pre={'enabled': True, 'code': script}, batching={'enabled': False})
    await accept(e, hook, key='first')
    await drain_scripts(e)
    data = await e.api(e.feed)
    assert not await many(e.db.conn, 'SELECT 1 FROM web_conversations')
    assert len(data['items']) == 1 and data['items'][0]['type'] == 'webhook_completed'
    assert data['items'][0]['notify'] and data['items'][0]['path'] == '/webhooks'
    assert 'private-' not in str(data)
    endpoint = hook['endpoint']
    config = endpoint['config']
    config['notifications'] = {'policy': 'errorsDigest', 'digestSeconds': 30}
    await e.s.update(123, endpoint['id'], dict(requestId='digest', expectedRevision=1, expectedControlRevision=0,
                                              enabled=True, config=config))
    now = e.s.clock()
    e.s.clock = lambda: now
    for i in range(2):
        await accept(e, hook, '{"fail":true}', key='bad-' + str(i))
        await drain_scripts(e)
    assert (await e.api())['unread'] == 1
    now += 31000
    await e.worker.tick()
    data = await e.api(e.feed)
    assert data['unread'] == 2 and data['items'][0]['type'] == 'webhook_failed', data
    assert data['items'][0]['notify'] and '2项' in data['items'][0]['body']
    assert any(r['status'] == 'merged' for r in (await e.api('/settings'))['records'])
    assert 'private-' not in str(data)


async def test_cron_quiet_and_error_only(center):
    e = center
    for mode in ('silent', 'both'):
        job = await cron_job(e, notifications={'mode': mode, 'errorsOnly': True})
        await e.api('/settings', dict(action='override', key='cron:' + job['id'], targets=[e.tid, 'tg']))
        await run_cron(e, job)
        assert not (await e.api(e.feed))['items'][0]['notify']
    job = await cron_job(e, notifications={'mode': 'inherit', 'errorsOnly': True},
                         pre={'enabled': True, 'code': 'raise SystemExit(1)'})
    await run_cron(e, job)
    result = (await e.api(e.feed))['items'][0]
    assert result['type'] == 'cron_failed' and result['notify']
    assert not await many(e.db.conn, 'SELECT * FROM web_tg_notification_outbox')

async def test_desktop_rebind_never_recreates_a_removed_device(center):
    e = center
    other = {_COOKIE: await _login_cookie(e)}
    await e.server.revoke_session(e.cookie[_COOKIE])
    settings = await e.api('/settings', cookies=other)
    assert not any(row['id'] == e.tid for row in settings['targets'])
    resume = {**e.device, 'resumeTarget': e.tid}
    assert (await e.api('/desktop', resume, cookies=other))['targetId'] == e.tid
    await e.api('/desktop', {**e.device, 'enabled': False}, cookies=other)
    row = next(t for t in (await e.api('/settings', cookies=other))['targets'] if t['id'] == e.tid)
    assert row['masterEnabled'] and row['localOff'] and not row['enabled']
    await e.api('/settings', {'action': 'remove', 'id': e.tid}, cookies=other)
    assert (await e.api('/desktop', resume, cookies=other))['targetId'] == ''
    assert not any(t['kind'] == 'desktop' for t in (await e.api('/settings', cookies=other))['targets'])
