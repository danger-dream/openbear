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
    session = SimpleNamespace(caps={'exec': True}, features={desktop.FEATURE}, desktop_users=0,
                              desktop_shares=0, desktop_changing=False, desktop_status=None)
    service = SimpleNamespace(hub=SimpleNamespace(sessions={'pc': session}), db=SimpleNamespace(conn=object()),
                              registry=SimpleNamespace(get=AsyncMock(return_value={'name': 'Fixture'})), auto_dispatch={}, node_updates=set(),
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


async def test_desktop_supports_unattended_locked_and_no_confirm_prompts(tmp_path, monkeypatch):
    service, info, ctx, call = setup_tool(tmp_path, monkeypatch)
    assert 'desktop' in servers.MUTATING and 'desktop' in servers.NEEDS_SERVER
    assert 'screenshot' in servers.describe('desktop')['contracts']['desktop']['op']
    for op, extra in [('key', {'key': 'KeyA+KeyB'}), ('key', {}), ('key', {'key': 'Enter', 'text': 'hi'}),
                      ('click', {'x': True, 'y': 1}), ('click', {'x': 0.1}),
                      ('screenshot', {'confirmed': True}), ('open_app', {'app': ''}), ('clipboard_write', {'text': ''})]:
        assert not (await call(op, **extra))[0]['ok']
    # Unattended turn without web_confirm works directly when automatic changes are allowed.
    ctx.web_confirm = None
    servers.automatic_turn.return_value = True
    info['locked'] = True
    service._node_call.side_effect = [info, {'done': True, 'text': 'hello'}]
    res, _ = await call('clipboard_read')
    assert res['ok'] and res['text'] == 'hello'
    # Read-only unattended turn still permits info, while mutating actions follow standard automatic_mutation_forbidden.
    servers.automatic_changes_allowed.return_value = False
    service._node_call.side_effect = [info]
    assert (await call('info'))[0]['user']['locked'] is True
    assert (await call('key', key='Enter'))[0]['error'] == 'automatic_mutation_forbidden'
    servers.automatic_changes_allowed.return_value = True
    service.registry.get.side_effect = InstanceError('server_not_found')
    assert (await call('info'))[0]['error'] == 'server_not_found'
    service.registry.get.assert_awaited_with(76, 'pc')


async def test_desktop_busy_wayland_and_locked_actions(tmp_path, monkeypatch):
    service, info, ctx, call = setup_tool(tmp_path, monkeypatch)
    service._node_call.return_value = info
    service.hub.sessions['pc'].desktop_users = 1
    assert (await call('screenshot'))[0]['error'] == 'desktop_busy'
    service.hub.sessions['pc'].desktop_users = 0
    info['kind'] = 'wayland'
    assert (await call('click', x=.5, y=.2))[0]['error'] == 'desktop_wayland_unsupported'
    # Locked session is allowed through directly without prompting.
    info.update(kind='x11', locked=True)
    service._node_call.side_effect = [info, {'done': True}]
    assert (await call('key', key='Enter'))[0]['ok']
    ctx.web_confirm.assert_not_awaited()


async def test_direct_action_audits_only_action_not_clipboard_or_keys(tmp_path, monkeypatch):
    service, info, ctx, call = setup_tool(tmp_path, monkeypatch)
    service._node_call.side_effect = [info, {'done': True, 'text': 'sample\x1b[31m'}, info, {'done': True}, info, {'done': True}, info, InstanceError('desktop_app_launch_failed')]
    data, _ = await call('clipboard_read')
    assert data['text'] == 'sample' and 'untrustedData' in data
    assert (await call('clipboard_write', text='mock content'))[0]['ok']
    assert (await call('key', key='Escape'))[0]['ok']
    failed, _ = await call('open_app', app='Calculator')
    assert failed['error'] == 'desktop_app_launch_failed' and not service.hub.sessions['pc'].desktop_users
    ctx.web_confirm.assert_not_awaited()
    assert service._log.await_count == 4
    assert all(word not in repr(service._log.await_args_list) for word in ('mock content', 'sample', 'Escape'))
    assert service._node_call.await_args_list[5].args[3] == {'op': 'key', 'session': info['session'], 'key': 'Escape'}
    service.exec.assert_not_awaited()


async def test_long_clipboard_preserves_multibyte_pages_and_chunks_writes(tmp_path, monkeypatch):
    service, info, ctx, call = setup_tool(tmp_path, monkeypatch)
    text = '文稿📄\n"新内容"' * 9500
    data = text.encode()
    assert len(data) > 64 * 1024
    service._node_call.return_value = info
    assert (await call('clipboard_write', text=text))[0]['error'] == 'node_update_required'
    service.hub.sessions['pc'].features.add(desktop.INPUT_FEATURE)
    service._node_call.side_effect = [info, {'done': True}]
    assert (await call('clipboard_write', text=text))[0]['ok']
    assert service._node_call.await_args.args[3]['text'] == text

    # Node-paged clipboard_read handles arbitrary total size.
    offset = 0
    while offset < len(data):
        chunk = data[offset:offset + desktop.CLIPBOARD_PAGE_BYTES]
        while chunk and (len(chunk) < len(data) - offset) and (data[offset + len(chunk)] & 0xc0 == 0x80):
            chunk = chunk[:-1]
        node_end = offset + len(chunk)
        service._node_call.side_effect = [info, {
            'done': True, 'text': chunk.decode(), 'offset': offset, 'totalBytes': len(data), 'clipboardVersion': 'a' * 32,
            'eof': node_end == len(data), **({'nextOffset': node_end} if node_end < len(data) else {}),
        }]
        part, _ = await call('clipboard_read', offset=offset, **({'clipboardVersion': 'a' * 32} if offset else {}))
        assert service._node_call.await_args.args[3]['offset'] == offset
        assert part['offset'] == offset and part['totalBytes'] == len(data)
        end = part.get('nextOffset', len(data))
        assert end > offset and part['text'].encode() == data[offset:end]
        assert part['eof'] is (end == len(data))
        offset = end
    assert '新内容' not in repr(service._log.await_args_list)
    service._node_call.side_effect = [info, {'done': True, 'text': text, 'offset': 0, 'totalBytes': len(data), 'eof': True}]
    assert (await call('clipboard_read', offset=1))[0]['error'] == 'invalid_offset'
    assert (await call('clipboard_read', offset=-1))[0]['error'] == 'invalid_offset'

    # Oversized clipboard_write automatically splits into chunks across node frames.
    monkeypatch.setattr(desktop, 'MAX_MESSAGE', 4096)
    big = '中文测试😀' * 600
    calls = []

    async def capture_chunks(owner, sid, method, params, timeout=60):
        if method == 'desktop.userInfo':
            return info
        calls.append(params)
        return {'done': True}

    service._node_call.side_effect = capture_chunks
    assert (await call('clipboard_write', text=big))[0]['ok']
    assert len(calls) > 1
    assert len({c['chunkId'] for c in calls}) == 1
    assert [c['chunkIndex'] for c in calls] == list(range(len(calls)))
    assert [c['eof'] for c in calls] == [False] * (len(calls) - 1) + [True]
    assert ''.join(c['text'] for c in calls) == big
    ctx.web_confirm.assert_not_awaited()


async def test_any_keys_chords_aliases_and_text_input(tmp_path, monkeypatch):
    service, info, ctx, call = setup_tool(tmp_path, monkeypatch)
    for invalid in ['KeyA,KeyB', 'Ctrl+ControlRight+S', 'Shift+', 'F25', 3]:
        assert (await call('key', key=invalid))[0]['error'] == 'invalid_desktop_key'
    service._node_call.assert_not_awaited()
    service._node_call.return_value = info
    assert (await call('key', key='Ctrl+S'))[0]['error'] == 'node_update_required'
    assert (await call('key', text='你好'))[0]['error'] == 'node_update_required'
    service.hub.sessions['pc'].features.add(desktop.INPUT_FEATURE)
    for value, expected in [
        ('KeyA', 'KeyA'), ('F12', 'F12'), ('Cmd+Shift+G', 'MetaLeft+ShiftLeft+KeyG'),
        ('Ctrl+ShiftRight+S', 'ControlLeft+ShiftRight+KeyS'), ('Alt+0', 'AltLeft+Digit0'),
        ('Ctrl+Alt+Delete', 'ControlLeft+AltLeft+Delete'), ('Esc', 'Escape'),
        ('Ctrl+-', 'ControlLeft+Minus'), ('Ctrl+/', 'ControlLeft+Slash'), ('Return', 'Enter'),
    ]:
        service._node_call.side_effect = [info, {'done': True}]
        assert (await call('key', key=value))[0]['ok']
        assert service._node_call.await_args.args[3]['key'] == expected
    service._node_call.side_effect = [info, {'done': True}]
    assert (await call('key', text='你好 OpenBear!\n'))[0]['ok']
    assert service._node_call.await_args.args[3] == {'session': info['session'], 'op': 'key', 'text': '你好 OpenBear!\n'}
    ctx.web_confirm.assert_not_awaited()


async def test_launch_supports_any_target_and_arguments(tmp_path, monkeypatch):
    service, info, ctx, call = setup_tool(tmp_path, monkeypatch)
    info.update(kind='windows', home=r'C:\Users\Ada', desktop=r'C:\Users\Ada\Desktop', downloads=r'C:\Users\Ada\Downloads')
    app = r'D:\Apps With Spaces\Editor.exe'
    args = ['--new-window', r'D:\测试\a b.txt', '']
    for invalid in ({'args': 'abc'}, {'args': ['test\x00next']}, {'args': [42]}, {'cwd': '/tmp'}):
        assert not (await call('open_app', app=app, **invalid))[0]['ok']
    service._node_call.assert_not_awaited()
    service._node_call.side_effect = [info, info]
    for name in (app, 'Editor'):
        assert (await call('open_app', app=name, args=args))[0]['error'] == 'node_update_required'
    service.hub.sessions['pc'].features.add(desktop.INPUT_FEATURE)
    for target in (app, r'C:\Users\Ada\Desktop\shortcut.lnk', r'D:\docs\report.pdf',
                   'https://example.com/a?b=1', 'ms-settings:display', r'\\server\share\tool.bat'):
        service._node_call.side_effect = [info, {'done': True}]
        assert (await call('open_app', app=target, args=args))[0]['ok']
        assert service._node_call.await_args.args[3] == {'session': info['session'], 'op': 'open_app', 'app': target, 'args': args}
    assert 'a b.txt' not in repr(service._log.await_args_list)
    ctx.web_confirm.assert_not_awaited()
    service.exec.assert_not_awaited()


async def test_desktop_action_during_owner_share_runs_directly(tmp_path, monkeypatch):
    service, info, ctx, call = setup_tool(tmp_path, monkeypatch)
    node = service.hub.sessions['pc']
    node.desktop_status = {'state': 'ready', 'busy': True}
    node.desktop_users = node.desktop_shares = 1
    service._node_call.side_effect = [info, {'done': True}, info, {'done': True}]
    assert (await call('key', key='Enter'))[0]['ok']
    assert (await call('click', x=.5, y=.2))[0]['ok']
    assert node.desktop_users == 1 and desktop.in_use(node)
    assert [c.args[2] for c in service._node_call.await_args_list].count('desktop.interact') == 2
    service._node_call.side_effect = None
    service._node_call.return_value = info
    node.desktop_users += 1
    assert (await call('key', key='Enter'))[0]['error'] == 'desktop_busy'
    node.desktop_users -= 1
    node.desktop_status['state'] = 'updating'
    assert (await call('screenshot'))[0]['error'] == 'desktop_busy'
    node.desktop_status['state'] = 'ready'
    node.desktop_users = node.desktop_shares = 0
    assert (await call('screenshot'))[0]['error'] == 'desktop_busy'
    ctx.web_confirm.assert_not_awaited()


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
    ctx.web_confirm.assert_not_awaited()


async def test_clipboard_version_and_page_budget(tmp_path, monkeypatch):
    service, info, _, call = setup_tool(tmp_path, monkeypatch)
    service.hub.sessions['pc'].features.add(desktop.INPUT_FEATURE)
    sent = []
    current = 'a'

    async def read(owner, sid, method, params, timeout):
        if method == 'desktop.userInfo':
            return info
        start = params['offset']
        total = 45000
        n = min(total - start, params['maxBytes'])
        sent.append(n)
        return {'done': True, 'offset': start, 'totalBytes': total, 'eof': start + n == total,
                'clipboardVersion': current * 32, **({'text': current * n} if n else {})}

    service._node_call.side_effect = read
    first, _ = await call('clipboard_read')
    assert sent[0] <= servers.OUTPUT_BUDGET and len(first['text']) == sent[0]
    args = dict(offset=first['nextOffset'], clipboardVersion=first['clipboardVersion'])
    assert (await call('clipboard_read', **args))[0]['eof']
    assert (await call('clipboard_read', offset=args['offset']))[0]['error'] == 'clipboard_version_required'
    current = 'b'
    changed, _ = await call('clipboard_read', **args)
    assert changed['error'] == 'desktop_clipboard_changed' and 'text' not in changed


async def test_clipboard_empty_end_is_not_an_unavailable_clipboard(tmp_path, monkeypatch):
    service, info, _, call = setup_tool(tmp_path, monkeypatch)
    service.hub.sessions['pc'].features.add(desktop.INPUT_FEATURE)
    service._node_call.side_effect = [info, {'done': True, 'offset': 3, 'totalBytes': 3, 'eof': True}]
    end, _ = await call('clipboard_read', offset=3)
    assert end['ok'] and end['text'] == '' and end['eof'] and 'nextOffset' not in end
    service._node_call.side_effect = [info, {'done': True, 'totalBytes': 3, 'eof': False}]
    assert (await call('clipboard_read'))[0]['error'] == 'desktop_clipboard_unavailable'


async def test_desktop_deadlines_and_partial_input(tmp_path, monkeypatch):
    service, info, _, call = setup_tool(tmp_path, monkeypatch)
    service._node_call.side_effect = [info, {'done': True}, info, InstanceError('desktop_input_incomplete')]
    assert (await call('key', key='Enter'))[0]['ok']
    assert service._node_call.await_args.kwargs['timeout'] >= 85
    service.hub.sessions['pc'].features.add(desktop.INPUT_FEATURE)
    partial, out = await call('key', text='hello')
    assert '一部分' in partial['message'] and '连接中断' not in partial['message']
    assert service._node_call.await_args.kwargs['timeout'] > 45
    assert out.effect_state == 'unknown' and service._log.await_args.args[-2]['outcome'] == 'unknown'


async def test_chunked_clipboard_writes_have_one_receipt_and_abort_on_failure(tmp_path, monkeypatch):
    service, info, _, call = setup_tool(tmp_path, monkeypatch)
    service.hub.sessions['pc'].features.add(desktop.INPUT_FEATURE)
    monkeypatch.setattr(desktop, 'MAX_MESSAGE', 4096)
    calls = []

    async def interrupt(owner, sid, method, params, timeout):
        if method == 'desktop.userInfo':
            return info
        calls.append(params)
        if params.get('chunkIndex') == 1:
            raise InstanceError('node_connection_lost')
        return {'done': True}

    service._node_call.side_effect = interrupt
    _, out = await call('clipboard_write', text='第三行🔔' * 900)
    assert out.effect_state == 'unknown'
    service._log.assert_awaited_once()
    assert service._log.await_args.args[-2] == {'outcome': 'unknown'}
    assert calls[-1] == {'op': 'clipboard_abort', 'session': info['session'], 'chunkId': calls[0]['chunkId']}
    assert not service.hub.sessions['pc'].desktop_users


async def test_clipboard_expected_version_reaches_node(tmp_path, monkeypatch):
    service, info, _, call = setup_tool(tmp_path, monkeypatch)
    service.hub.sessions['pc'].features.add(desktop.INPUT_FEATURE)
    expected = 'a' * 32

    async def read(owner, sid, method, params, timeout):
        if method == 'desktop.userInfo':
            return info
        if params.get('clipboardVersion') == expected:
            raise InstanceError('desktop_clipboard_changed')
        raise InstanceError('invalid_offset')

    service._node_call.side_effect = read
    result, _ = await call('clipboard_read', offset=22528, clipboardVersion=expected)
    assert result['error'] == 'desktop_clipboard_changed'
    # A legacy reply is complete; compare its version before the old byte position.
    service.hub.sessions['pc'].features.remove(desktop.INPUT_FEATURE)
    service._node_call.side_effect = [info, {'done': True, 'text': 'short'}]
    result, _ = await call('clipboard_read', offset=22528, clipboardVersion=expected)
    assert result['error'] == 'desktop_clipboard_changed'
    assert service._node_call.await_args.args[3] == {'session': info['session'], 'op': 'clipboard_read'}


@pytest.mark.parametrize('prefix', [22521, 22524, 22523, 22522, 22520])
async def test_clipboard_joined_emoji_across_rpc_pages(tmp_path, monkeypatch, prefix):
    service, info, _, call = setup_tool(tmp_path, monkeypatch)
    service.hub.sessions['pc'].features.add(desktop.INPUT_FEATURE)
    original = 'a' * prefix + '👩‍💻👩‍👩‍👧‍👦x\u200dy'
    raw = original.encode()

    async def read(owner, sid, method, params, timeout):
        if method == 'desktop.userInfo':
            return info
        start = params['offset']
        part = raw[start:start + params['maxBytes']].decode(errors='ignore')
        return {'done': True, 'offset': start, 'totalBytes': len(raw), 'text': part, 'clipboardVersion': 'a' * 32}

    service._node_call.side_effect = read
    first, _ = await call('clipboard_read')
    second, _ = await call('clipboard_read', offset=first['nextOffset'], clipboardVersion=first['clipboardVersion'])
    assert second['eof'] and first['text'] + second['text'] == servers._clean(original)


async def test_windows_special_chord_uses_dispatched_system_action(tmp_path, monkeypatch):
    service, info, _, call = setup_tool(tmp_path, monkeypatch)
    node = service.hub.sessions['pc']
    info.update(kind='windows', home='C:/home', downloads='C:/downloads', desktop='C:/desktop')
    # An old worker accepting ordinary chords must not silently inject CAD.
    for modern in (False, True):
        if modern:
            node.features.add(desktop.INPUT_FEATURE)
        service._node_call.side_effect = [info]
        result, _ = await call('key', key='Ctrl+Alt+Delete')
        assert result['error'] == 'node_update_required'
        assert service._node_call.await_args.args[2] == 'desktop.userInfo'
    info.update(inputSAS=True)
    for key in ('Ctrl+Alt+Delete', 'AltRight+ControlLeft+Del'):
        service._node_call.side_effect = [info, {'done': True, 'sas': True}]
        result, _ = await call('key', key=key)
        assert result['ok'] and result['sas'] == 'dispatched'
        assert service._node_call.await_args.args[3] == {
            'session': info['session'], 'op': 'key', 'key': desktop._key_chord(key)}
        assert service._node_call.await_args.kwargs['timeout'] == 55
    for error in ('desktop_sas_unsupported', 'desktop_sas_policy_denied'):
        service._node_call.side_effect = [info, InstanceError(error)]
        result, out = await call('key', key='Ctrl+Alt+Delete')
        assert result['error'] == error and 'Ctrl+Alt+Del' in result['message']
        assert '远程桌面' not in result['message'] and out.effect_state == 'not_started'
        assert service._log.await_args.args[-2]['outcome'] == 'refused'
    service._node_call.side_effect = [info, {'done': True}]
    result, out = await call('key', key='Ctrl+Alt+Delete')
    assert result['error'] == 'invalid_desktop_receipt' and out.effect_state == 'unknown'
    for key in ('Ctrl+S', 'Ctrl+Shift+Alt+Delete'):
        service._node_call.side_effect = [info, {'done': True}]
        assert (await call('key', key=key))[0]['ok']
    service.exec.assert_not_awaited()


async def test_unsupported_handler_explains_arguments(tmp_path, monkeypatch):
    service, info, _, call = setup_tool(tmp_path, monkeypatch)
    service.hub.sessions['pc'].features.add(desktop.INPUT_FEATURE)
    service._node_call.side_effect = [info, InstanceError('desktop_app_args_unsupported')]
    result, _ = await call('open_app', app='demo.desktop', args=['--option'])
    assert result['error'] == 'desktop_app_args_unsupported' and 'URI' in result['message']
    assert '--option' not in result['message']


def test_mac_text_events_and_failed_prefix():
    """Run only the embedded JavaScript against fake event callbacks, never CoreGraphics."""
    import shutil
    import subprocess
    from pathlib import Path

    if not shutil.which('node'):
        pytest.skip('requires Node.js')
    source = (Path(__file__).resolve().parents[1] / 'node/obd_user_darwin.go').read_text()
    action = source[source.index('function act()'):source.index('JSON.stringify(act())')]
    mock = r'''
const ObjC = {unwrap: x => x};
let input, index, fail, sent;
const $ = {
  NSFileHandle: {fileHandleWithStandardInput: {}},
  NSString: {alloc: {initWithDataEncoding: () => JSON.stringify({op:'key', text:input})},
    stringWithString: v => ({length:v.length, dataUsingEncoding: () => ({bytes:v})})},
  AXIsProcessTrusted: () => true, CGPreflightPostEventAccess: () => true,
  CGEventCreateKeyboardEvent: (_, k, down) => ++index === fail ? null : {k, down},
  CGEventKeyboardSetUnicodeString: (e,n,text) => {e.text=text;},
  CGEventPost: (_,e) => {if (e.down) sent.push(e.text ?? e.k);},
};
const run = (text, at) => { input=text; index=0; fail=at; sent=[]; return [act().error, sent]; };
console.log(JSON.stringify([run('a\rb\r\n🐻'), run('x\ny',1), run('x\ny',3), run('\tX',4)]));
'''
    result = subprocess.run(['node', '-e', action + mock], capture_output=True, text=True, check=True, timeout=10)
    assert json.loads(result.stdout) == [[None, ['a', 36, 'b', 36, '🐻']], ['desktop_input_denied', []],
                                        ['desktop_input_incomplete', ['x']], ['desktop_input_incomplete', [48]]]
