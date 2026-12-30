"""Isolated console/SQLite with synthetic client reports and a mocked node channel."""
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app.instances.contracts import InstanceError
from app.servers.client_management import ClientManagement
from app.servers.hub import Session
from app.tools.base import ToolRuntimeContext
from app.tools.servers import ServersTool
from app.webhooks.repository import one
from tests.test_client_updates import INSTALLED, repo  # noqa: F401
from tests.test_obd_pair import proof
from tests.test_servers import api, base_env, env, shipped, wait_for  # noqa: F401
from tests.test_servers_jobs import _caller

PREPARE = '/api/servers/client-update'
REPORT = '/api/client/report'
USER = dict(session='login:desk:42', username='Fixture', kind='x11', locked=False,
            home='/home/test', desktop='/home/test/Desktop', downloads='/home/test/Downloads')


async def pair(e, name='desk'):
    data = await proof(e, Ed25519PrivateKey.generate())
    data['info']['hostname'] = name
    paired = await api(e, 'POST', '/api/servers/obd-pair/finish', data)
    sid = paired['serverId']
    await e.servers._merge_node_info(sid, {'features': ['desktop.user', 'client.core'], 'caps': {'exec': True}})
    node = await one(e.db.conn, 'SELECT * FROM server_nodes WHERE server_id=?', (sid,))
    session = Session(sid, SimpleNamespace(close=AsyncMock()), None, '127.0.0.1')
    session.greeted = True
    session.caps, session.features = {'exec': True}, frozenset({'desktop.user', 'client.core'})
    session.registration = node['public_key'], node['enrolled_ms']
    report = dict(INSTALLED, serverId=sid, enrolledAtMs=node['enrolled_ms'], installId='b' * 32, pending='')
    return report, session


async def view(e, report):
    result = await api(e, 'GET', '/api/servers/' + report['serverId'])
    return result['item']['node'].get('client')


async def request(e, report):
    return {'serverId': report['serverId'], 'ticket': (await view(e, report))['ticket']}


@pytest.fixture
async def desk(env, repo, monkeypatch):
    target = repo.publish('1.1.0')
    await env.servers.client_updates.check()
    data, session = await pair(env)
    calls = []

    async def call(sid, method, params, timeout):
        calls.append((sid, method, params))
        if method == 'desktop.userInfo':
            return {'ok': True, 'result': USER}
        assert method == 'desktop.clientCore'
        return {'ok': True, 'result': {'prepared': True, 'version': target['version'], 'sha256': target['sha256']}}

    monkeypatch.setattr(env.servers.hub, 'call', call)
    return SimpleNamespace(data=data, session=session, sid=data['serverId'], target=target, calls=calls)


async def test_report_needs_owner_enrollment_and_complete_identity(env, desk):
    assert await view(env, desk.data) is None
    for patch in ({'installId': '../bad'}, {'sha256': 'a'}, {'dev': 'true'}, {'runtime': True},
                  {'version': '1.2.3-dev.0'}, {'pending': 'not a version'}, {'path': '/tmp'},
                  {'blockedSha256': 'z' * 64}, {'blockedSha256': True}, {'blockedSha256': ''}):
        assert (await api(env, 'POST', REPORT, dict(desk.data, **patch), 400))['error'] == 'invalid_client_report'
    assert (await api(env, 'POST', REPORT, dict(desk.data, enrolledAtMs=42), 409))['error'] == 'client_association_changed'
    with pytest.raises(InstanceError, match='owner_required'):
        await env.servers.clients.report(999, desk.data)
    not_owned = dict(desk.data, serverId='missing')
    assert (await api(env, 'POST', REPORT, not_owned, 404))['error'] == 'server_not_found'
    clone, _ = await pair(env)
    assert (await api(env, 'POST', REPORT, clone, 409))['error'] == 'client_association_changed'
    await api(env, 'POST', REPORT, desk.data)
    snapshot = await view(env, desk.data)
    assert snapshot['canPrepare'] and snapshot['version'] == desk.data['version']
    assert 'installId' not in snapshot and 'registration' not in snapshot
    await api(env, 'POST', PREPARE, {'devices': [await request(env, desk.data)]})
    await api(env, 'POST', f"/api/servers/{clone['serverId']}/join", {'action': 'takeover'})
    assert await view(env, desk.data) is None  # the replacement does not inherit this installation
    assert not desk.calls


async def test_online_prepares_only_then_client_confirms_activation(env, desk):
    env.servers.hub.sessions[desk.sid] = desk.session
    await api(env, 'POST', REPORT, desk.data)
    req = await request(env, desk.data)
    result = (await api(env, 'POST', PREPARE, {'devices': [req]}))['items'][0]
    assert result['ok'] and result['phase'] == 'staged' and result['version'] == '0.9.0'
    assert [method for _, method, _ in desk.calls] == ['desktop.userInfo', 'desktop.clientCore']
    params = desk.calls[-1][2]
    envelope = await api(env, 'GET', '/api/client/core/' + desk.target['sha256'])
    assert params == {k: v for k, v in envelope.items() if k != 'ok'} | {
        'session': USER['session'], **{k: desk.data[k] for k in ('serverId', 'installId', 'enrolledAtMs')}}
    await api(env, 'POST', REPORT, desk.data)  # heartbeat alone does not prove activation
    staged = await view(env, desk.data)
    assert staged['version'] == '0.9.0' and staged['pending'] == '1.1.0' and not staged['canPrepare']
    assert not (await api(env, 'POST', PREPARE, {'devices': [req]}))['items'][0]['ok']
    await api(env, 'POST', REPORT, dict(desk.data, pending='1.1.0'))
    assert (await view(env, desk.data))['phase'] == 'pending'
    await api(env, 'POST', REPORT, dict(desk.data, version='1.1.0', sha256=desk.target['sha256']))
    current = await view(env, desk.data)
    assert current['version'] == '1.1.0' and current['state'] == 'current' and not current['phase']


@pytest.mark.parametrize('online', [True, False])
async def test_blocked_core_clears_only_matching_intent_and_cannot_be_resent(env, desk, online):  # noqa: F811
    if online:
        env.servers.hub.sessions[desk.sid] = desk.session
    await api(env, 'POST', REPORT, desk.data)
    req = await request(env, desk.data)
    await api(env, 'POST', PREPARE, {'devices': [req]})
    row = (await env.servers._nodes(123))[desk.sid]
    intent = json.loads(row['info_json'])['client']['intent']
    phase = 'staged' if online else 'queued'
    for data in (desk.data, dict(desk.data, blockedSha256='e' * 64)):
        await api(env, 'POST', REPORT, data)
        assert (await view(env, data))['phase'] == phase
    failed = dict(desk.data, blockedSha256=desk.target['sha256'])
    await api(env, 'POST', REPORT, failed)
    view_now = await view(env, failed)
    assert not view_now['pending'] and not view_now['canPrepare'] and 'ticket' not in view_now
    assert view_now['error'] == 'client_core_blocked'
    env.servers.hub.sessions[desk.sid] = desk.session
    assert not (await env.servers.clients._dispatch(123, desk.sid, intent))['ok']
    assert not (await api(env, 'POST', PREPARE, {'devices': [req]}))['items'][0]['ok']
    assert len(desk.calls) == (2 if online else 0)
    # User has since rejected a different build of that version.
    await api(env, 'POST', REPORT, dict(failed, version='1.1.0', blockedSha256='e' * 64))
    assert (await view(env, failed))['canPrepare']


async def test_late_rollback_of_staged_build_does_not_block_newer_release(env, desk, repo):  # noqa: F811
    env.servers.hub.sessions[desk.sid] = desk.session
    await api(env, 'POST', REPORT, desk.data)
    await api(env, 'POST', PREPARE, {'devices': [await request(env, desk.data)]})
    repo.publish('1.2.0')
    await env.servers.client_updates.check()
    await api(env, 'POST', REPORT, desk.data)
    assert (await view(env, desk.data))['pending'] == '1.1.0'
    failed = dict(desk.data, blockedSha256=desk.target['sha256'])
    await api(env, 'POST', REPORT, failed)
    ready = await view(env, failed)
    assert ready['canPrepare'] and ready['target'] == '1.2.0' and not ready['pending']
    await api(env, 'POST', REPORT, dict(failed, pending='1.2.0'))
    assert (await view(env, failed))['phase'] == 'pending'


async def test_batch_offline_persists_with_install_identity_and_rechecks_permissions(env, desk):
    other, session = await pair(env, 'other')
    env.servers.hub.sessions[other['serverId']] = session
    for data in (desk.data, other):
        await api(env, 'POST', REPORT, data)
    devices = [await request(env, data) for data in (desk.data, other)]
    result = await api(env, 'POST', PREPARE, {'devices': devices})
    assert [item['phase'] for item in result['items']] == ['queued', 'staged']
    assert [sid for sid, _, _ in desk.calls] == [other['serverId']] * 2
    # A new process learns the intent from the same node row, not an in-memory task.
    env.servers.clients = ClientManagement(env.servers)
    env.servers.hub.sessions[desk.sid] = desk.session
    node = (await env.servers._nodes(123))[desk.sid]
    stored = json.loads(node['info_json'])
    env.servers.clients.resume(123, desk.sid, stored['client'])

    async def staged():
        return (await view(env, desk.data))['phase'] == 'staged'

    await wait_for(staged)
    assert len(desk.calls) == 4 and desk.calls[-1][2]['installId'] == desk.data['installId']
    # A new installation cannot reuse a ticket, even at the same version and enrollment.
    await api(env, 'POST', REPORT, dict(desk.data, installId='c' * 32))
    assert not (await api(env, 'POST', PREPARE, {'devices': devices[:1]}))['items'][0]['ok']
    next_req = await request(env, desk.data)
    desk.session.caps['exec'] = False
    refused = (await api(env, 'POST', PREPARE, {'devices': [next_req]}))['items'][0]
    assert refused['error'] == 'capability_disabled' and len(desk.calls) == 4
    desk.session.caps['exec'] = True
    desk.session.features = frozenset({'desktop.user'})
    assert (await view(env, desk.data))['error'] == 'node_update_required'


async def test_no_retarget_after_install_change_withdrawal_or_reenrollment(env, desk, repo):
    await api(env, 'POST', REPORT, desk.data)
    await api(env, 'POST', PREPARE, {'devices': [await request(env, desk.data)]})
    row = (await env.servers._nodes(123))[desk.sid]
    intent = json.loads(row['info_json'])['client']['intent']
    await api(env, 'POST', REPORT, dict(desk.data, installId='c' * 32))
    env.servers.hub.sessions[desk.sid] = desk.session
    result = await env.servers.clients._dispatch(123, desk.sid, intent)
    assert not result['ok'] and not desk.calls
    del env.servers.hub.sessions[desk.sid]
    await api(env, 'POST', PREPARE, {'devices': [await request(env, desk.data)]})
    row = (await env.servers._nodes(123))[desk.sid]
    intent = json.loads(row['info_json'])['client']['intent']
    repo.rows['client-v1.1.0'] = None
    repo.publish('1.2.0')
    await api(env, 'POST', PREPARE + '/check', {})
    env.servers.hub.sessions[desk.sid] = desk.session
    result = await env.servers.clients._dispatch(123, desk.sid, intent)
    assert result['error'] == 'client_target_changed' and not desk.calls
    assert (await view(env, desk.data))['phase'] == 'failed'
    async with env.db.write_transaction(label='test-reenroll') as conn:
        await conn.execute("UPDATE server_nodes SET public_key='replacement' WHERE server_id=?", (desk.sid,))
    assert await view(env, desk.data) is None


async def test_final_guard_and_receipt_fail_closed(env, desk, monkeypatch):
    env.servers.hub.sessions[desk.sid] = desk.session
    await api(env, 'POST', REPORT, desk.data)
    original = env.servers.hub.call

    async def changed(*args):
        result = await original(*args)
        await env.servers.clients.report(123, dict(desk.data, installId='c' * 32))
        return result

    monkeypatch.setattr(env.servers.hub, 'call', changed)
    result = await api(env, 'POST', PREPARE, {'devices': [await request(env, desk.data)]})
    assert not result['items'][0]['ok'] and len(desk.calls) == 1 and desk.calls[0][1] == 'desktop.userInfo'
    assert not (await view(env, desk.data))['phase']
    bad = AsyncMock(side_effect=[{'ok': True, 'result': USER}, {'ok': True, 'result': {'prepared': True, 'sha256': 'd' * 64}}])
    monkeypatch.setattr(env.servers.hub, 'call', bad)
    result = await api(env, 'POST', PREPARE, {'devices': [await request(env, desk.data)]})
    assert result['items'][0]['error'] == 'invalid_client_receipt'
    assert (await view(env, desk.data))['phase'] == 'failed'


async def test_servers_tool_scope_and_actual_state(env, desk):
    await api(env, 'POST', REPORT, desk.data)
    call = await _caller(env, 867, 'fixture-client', '客户端更新')
    read = await call('update_client', serverId='desk', check=True)
    assert read['items'][0]['version'] == '0.9.0' and read['items'][0]['canPrepare']
    assert read['untrustedData'] and 'ticket' not in read['items'][0]
    assert (await call('update_client', all=True))['items'][0]['phase'] == 'queued'
    item = (await call('get', serverId=desk.sid))['item']
    assert item['client']['phase'] == 'queued' and item['client']['version'] == '0.9.0'
    assert 'ticket' not in item['client'] and not desk.calls
    ctx = ToolRuntimeContext(source='cron', chat_id=867, conversation_uuid='fixture-client')
    with pytest.raises(InstanceError, match='automatic_mutation_forbidden'):
        await ServersTool(env.servers).act('update_client', {'all': True}, ctx)


async def test_client_trial_incompatible_and_development_publisher(env, desk, repo):  # noqa: F811
    incompatible = dict(desk.data, runtimeHash='d' * 64)
    await api(env, 'POST', REPORT, incompatible)
    result = (await env.servers.clients.tool(123, {'all': True}))['items'][0]
    assert result['phase'] == 'skipped' and result['error'] == 'client_runtime_mismatch' and not result['ok']
    await api(env, 'POST', REPORT, dict(desk.data, trial=True))
    trial = await view(env, desk.data)
    assert trial['phase'] == 'trial' and not trial['canPrepare']
    local = repo.local('1.2.0-dev.1')
    await api(env, 'POST', REPORT, dict(desk.data, dev=True, devKeyId='2' * 64))
    assert (await view(env, desk.data))['target'] == desk.target['version']
    await api(env, 'POST', REPORT, dict(desk.data, dev=True, devKeyId=local['keyId']))
    assert (await view(env, desk.data))['target'] == local['version']
    assert not desk.calls


async def test_prepare_new_build_of_same_version_requires_fresh_receipt(env, desk):
    env.servers.hub.sessions[desk.sid] = desk.session
    data = dict(desk.data, version=desk.target['version'])
    await api(env, 'POST', REPORT, data)
    before = await view(env, data)
    assert before['state'] == 'mismatch' and before['canPrepare']
    items = (await api(env, 'POST', PREPARE, {'devices': [await request(env, data)]}))['items']
    assert items[0]['phase'] == 'staged'
    assert (await view(env, data))['build'] == data['sha256'][:12]
    await api(env, 'POST', REPORT, dict(data, sha256=desk.target['sha256']))
    after = await view(env, data)
    assert after['state'] == 'current' and not after['canPrepare'] and not after['phase']
