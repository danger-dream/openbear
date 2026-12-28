"""No live node or real UI: in-memory node envelopes and a synthetic JPEG."""
import asyncio
import base64
import io
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from PIL import Image

from app.instances.contracts import InstanceError
from app.servers import desktop_user as desktop
from app.servers import service as server_module
from app.tools import servers
from app.tools.base import ToolRegistry, ToolRuntimeContext


def fixture_node(workspace):
    info = dict(home='/home/user', username='Ada', desktop='/docs/我的桌面', downloads='/files/收件',
                session='test-node:user:42', kind='x11', locked=False)
    session = SimpleNamespace(caps={'exec': True}, features={desktop.FEATURE}, desktop_users=0, desktop_changing=False, desktop_status=None)
    service = SimpleNamespace(hub=SimpleNamespace(sessions={'pc': session}), db=SimpleNamespace(conn=object()),
                              registry=SimpleNamespace(get=AsyncMock(return_value={'name': 'Fixture'})), auto_dispatch={},
                              host=SimpleNamespace(workspace_dir=workspace), exec=AsyncMock(), _log=AsyncMock(), _node_call=AsyncMock())
    target = dict(owner=76, service=service, serverId='pc', name='Fixture', online=True, platform='linux', cwd='/project')
    return service, target, session, info


async def test_login_pins_exec_to_user_and_log_excludes_env(tmp_path):
    service, target, _, info = fixture_node(tmp_path)
    exec_reply = dict(exitCode=7, shell='/bin/bash', stdout='ordinary output', stderr='', durationMs=11, timedOut=False, truncated=False)
    service._node_call.side_effect = [info, exec_reply, dict(exec_reply, exitCode=0, timedOut=True), dict(info, session='other-login')]
    assert await desktop.user_info(target) == info
    origin = {'conversationUuid': 'conv', 'turnUuid': 'turn'}
    value = await desktop.user_exec(target, 'echo "$MOCK"', timeout=45, env={'MOCK': 'example-value'}, origin=origin)
    assert value == {**exec_reply, 'ok': False, 'outcome': 'failed', 'effectState': 'observed'}
    service._node_call.assert_awaited_with(76, 'pc', 'desktop.userExec', {
        'session': info['session'], 'command': 'echo "$MOCK"', 'cwd': '/project', 'timeout': 45, 'env': {'MOCK': 'example-value'},
    }, timeout=60)
    args = service._log.await_args.args
    assert args[-1] == origin and 'example-value' not in repr(args) and 'ordinary output' not in repr(args)
    timeout = await desktop.user_exec(target, 'test', cwd='/elsewhere')
    assert timeout['effectState'] == 'unknown' and timeout['outcome'] == 'timeout' and not timeout['ok']
    with pytest.raises(InstanceError, match='desktop_session_changed'):
        await desktop.user_info(target)
    service.exec.assert_not_awaited()


async def test_only_legacy_probe_can_fall_back(tmp_path):
    service, target, session, _ = fixture_node(tmp_path)
    service._node_call.side_effect = InstanceError('unsupported_method')
    with pytest.raises(InstanceError, match='unsupported_method'):
        await desktop.user_info(target)
    session.features.clear()
    assert await desktop.user_info(target) is None
    assert await desktop.user_exec(target, 'never send this') is None
    assert all(c.args[2:] == ('desktop.userInfo', {}) for c in service._node_call.await_args_list)
    for reason in ('desktop_no_active_session', 'desktop_permission_denied', 'node_connection_lost', 'node_not_enrolled'):
        service._node_call.side_effect = InstanceError(reason)
        with pytest.raises(InstanceError, match=reason):
            await desktop.user_exec(target, 'test')
    session.caps['exec'] = False
    with pytest.raises(InstanceError, match='capability_disabled'):
        await desktop.user_info(target)
    service.hub.sessions.clear()
    with pytest.raises(InstanceError, match='node_offline'):
        await desktop.user_exec(target, 'test')
    service.exec.assert_not_awaited()


async def test_user_exec_and_auto_update_exclude_each_other_even_at_dispatch(tmp_path, monkeypatch):
    service, target, session, info = fixture_node(tmp_path)
    target['_desktopSession'] = info['session']
    session.terminals = {}
    service.removals = SimpleNamespace(active=set(), check=lambda *_: None)
    service._node_call = server_module.ServerService._node_call.__get__(service)
    service._desktop_busy = server_module.ServerService._desktop_busy.__get__(service)
    row = AsyncMock(return_value={'public_key': 'fixture', 'enrolled_ms': 10})
    monkeypatch.setattr(server_module, 'one', row)
    started, hold = asyncio.Event(), asyncio.Event()

    async def rpc(sid, method, params, timeout):
        assert method == 'desktop.userExec'
        started.set()
        await hold.wait()

    service.hub.call = AsyncMock(side_effect=rpc)
    command = asyncio.create_task(desktop.user_exec(target, 'fixture'))
    try:
        await asyncio.wait_for(started.wait(), 2)
        assert service._desktop_busy('pc', session)
        service.auto_dispatch['pc'] = session
        with pytest.raises(InstanceError, match='desktop_busy'):
            await service._node_call(76, 'pc', 'update', {})
    finally:
        command.cancel()
        await asyncio.gather(command, return_exceptions=True)
    assert not service._desktop_busy('pc', session)
    with pytest.raises(InstanceError, match='desktop_busy'):
        await desktop.user_exec(target, 'second')
    service.hub.call.assert_awaited_once()
    assert not session.desktop_users


async def test_worker_failure_does_not_retry(tmp_path):
    service, target, _, info = fixture_node(tmp_path)
    service._node_call.side_effect = [info, InstanceError('desktop_worker_lost')]
    with pytest.raises(InstanceError) as exc:
        await desktop.user_exec(target, 'test')
    assert exc.value.effect_state == 'unknown' and service._log.await_args.args[-2]['outcome'] == 'unknown'
    assert service._node_call.await_count == 2
    service.exec.assert_not_awaited()


def setup_tool(tmp_path, monkeypatch):
    service, target, session, info = fixture_node(tmp_path)
    monkeypatch.setattr(servers.ServersTool, 'owner', AsyncMock(return_value=target['owner']))
    monkeypatch.setattr(servers.ServersTool, 'origin', AsyncMock(return_value={'conversationUuid': 'fixture'}))
    monkeypatch.setattr(servers.ServersTool, 'server_name', AsyncMock(return_value='Fixture'))
    monkeypatch.setattr(servers, 'automatic_changes_allowed', AsyncMock(return_value=True))
    monkeypatch.setattr(servers, 'automatic_turn', AsyncMock(return_value=False))
    ctx = ToolRuntimeContext(conversation_uuid='fixture', web_confirm=AsyncMock(return_value={'confirmed': True}))
    registry = ToolRegistry()
    servers.register_server_tools(registry, service)

    async def call(op, **extra):
        args = {'action': 'desktop', 'params': {'serverId': 'pc', 'op': op, **extra}}
        out = await registry.dispatch_outcome('Servers', json.dumps(args), context=ctx)
        return json.loads(out.content), out

    return service, info, ctx, call


async def test_server_interaction_is_not_a_model_flag_or_automation(tmp_path, monkeypatch):
    service, info, ctx, call = setup_tool(tmp_path, monkeypatch)
    service._node_call.return_value = info
    assert 'desktop' in servers.MUTATING and 'desktop' in servers.NEEDS_SERVER
    assert 'screenshot' in servers.describe('desktop')['contracts']['desktop']['op']
    for op, extra in [('key', {'key': 'KeyA'}), ('click', {'x': True, 'y': 1}), ('click', {'x': 0.1}),
                      ('screenshot', {'confirmed': True}), ('open_app', {'app': '../program'}), ('clipboard_write', {'text': ''})]:
        assert not (await call(op, **extra))[0]['ok']
    servers.automatic_turn.return_value = True
    assert (await call('screenshot'))[0]['error'] == 'desktop_human_turn_required'
    servers.automatic_turn.return_value = False
    ctx.web_confirm.assert_not_awaited()
    ctx.web_confirm = None
    assert (await call('clipboard_read'))[0]['error'] == 'user_confirmation_unavailable'
    service.registry.get.side_effect = InstanceError('server_not_found')
    assert (await call('info'))[0]['error'] == 'server_not_found'
    service.registry.get.assert_awaited_with(76, 'pc')
    service._node_call.assert_not_awaited()


async def test_desktop_consent_login_change_and_platform_refusals(tmp_path, monkeypatch):
    service, info, ctx, call = setup_tool(tmp_path, monkeypatch)
    service._node_call.return_value = info
    service.hub.sessions['pc'].desktop_users = 1
    assert (await call('screenshot'))[0]['error'] == 'desktop_busy'
    service.hub.sessions['pc'].desktop_users = 0
    info['kind'] = 'wayland'
    assert (await call('click', x=.5, y=.2))[0]['error'] == 'desktop_wayland_unsupported'
    info.update(kind='x11', locked=True)
    assert (await call('screenshot'))[0]['error'] == 'desktop_session_locked'
    ctx.web_confirm.assert_not_awaited()
    info.update(locked=False)
    for answer in ({'confirmed': False}, {'confirmed': True, 'decision': 'feedback'}, {'confirmed': True, 'text': 'change this'}):
        ctx.web_confirm.return_value = answer
        result, out = await call('key', key='Enter')
        assert result['cancelled'] and out.effect_state == 'not_started'
    assert 'Enter' not in repr(service._log.await_args_list)

    async def reconnect(payload):
        assert payload['_requiresAuthorization'] and payload['_sourceTool'] == 'Servers'
        service.hub.sessions['pc'] = SimpleNamespace(caps={'exec': True}, features={desktop.FEATURE})
        return {'confirmed': True}
    ctx.web_confirm.side_effect = reconnect
    assert (await call('clipboard_read'))[0]['error'] == 'node_connection_changed'
    assert all(c.args[2] == 'desktop.userInfo' for c in service._node_call.await_args_list)


async def test_authorized_action_audits_only_action_not_clipboard_or_keys(tmp_path, monkeypatch):
    service, info, ctx, call = setup_tool(tmp_path, monkeypatch)
    service._node_call.side_effect = [info, {'done': True, 'text': 'sample\x1b[31m'}, info, {'done': True}, info, {'done': True}, info, InstanceError('desktop_consent_denied')]
    data, _ = await call('clipboard_read')
    assert data['text'] == 'sample' and 'untrustedData' in data
    assert (await call('clipboard_write', text='mock content'))[0]['ok']
    assert (await call('key', key='Escape'))[0]['ok']
    failed, _ = await call('open_app', app='Calculator')
    assert failed['error'] == 'desktop_consent_denied' and not service.hub.sessions['pc'].desktop_users
    assert ctx.web_confirm.await_count == 4 and service._log.await_count == 4
    assert all(word not in repr(service._log.await_args_list) for word in ('mock content', 'sample', 'Escape'))
    assert service._node_call.await_args_list[5].args[3] == {'op': 'key', 'session': info['session'], 'key': 'Escape'}
    service.exec.assert_not_awaited()


async def test_synthetic_screenshot_is_conversation_scoped(tmp_path, monkeypatch):
    service, info, ctx, call = setup_tool(tmp_path, monkeypatch)
    image = io.BytesIO()
    Image.new('RGB', (18, 16), color='red').save(image, format='JPEG')
    data = base64.b64encode(image.getvalue()).decode()
    service._node_call.side_effect = [info, {'done': True, 'image': data, 'artifact': '../../elsewhere'}]
    result, out = await call('screenshot')
    assert result['imageInput'] and result['width'] == 18 and result['height'] == 16
    assert result['artifact'].startswith('workspace/artifacts/sessions/fixture/outputs/')
    path = tmp_path / result['artifact'].removeprefix('workspace/')
    assert path.read_bytes() == image.getvalue() and out.images[0]['path'] == str(path)
    assert data not in out.content and data not in repr(service._log.await_args_list)
