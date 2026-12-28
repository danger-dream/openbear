"""The native desktop uses the owner's cookie and the enrolled node, not a URL bearer."""
import asyncio
import json
from types import SimpleNamespace

import aiohttp
import pytest

from app.servers import native_desktop as desktop
from app.servers.hub import NodeHub, Session
from tests.test_servers import api, env, node_binary, shipped, start_node, wait_for  # noqa: F401
from tests.test_webhooks_backend import env as base_env  # noqa: F401


def test_desktop_hello_only_allows_the_enrolled_mesh_address():
    addr = '100.96.0.5'
    path = '/desk/' + 'x' * 43
    msg = {'t': 'hello', 'nonce': 'n' * 43, 'ticket': 't' * 43, 'rtc': True,
           'mesh': 'https://' + addr + ':40500' + path, 'pin': 'p' * 43}
    assert desktop._hello(msg, addr) == msg
    assert 'mesh' not in desktop._hello(msg, '')
    assert 'mesh' not in desktop._hello(msg, '100.96.0.50')
    for invalid in ['https://elsewhere.invalid:443', f'https://foo@{addr}:80', f'http://{addr}:4888']:
        assert 'mesh' not in desktop._hello({**msg, 'mesh': invalid + path}, addr)
    with pytest.raises(ValueError):
        desktop._hello({**msg, 'nonce': None}, addr)


def test_direct_paths_limited_to_authenticated_node_lan_and_session_pin():
    addr = '10.5.0.11'
    lan = desktop._lan_hosts([addr + '/24', '10.5.0.11/16', '100.96.0.4/24', '172.16.0.6/24',
                              '127.0.0.1/8', '172.18.3.5/32', '203.0.113.2/24', 'garbage'], '172.16.0.6')
    assert lan == [addr]
    path = '/desk/' + 'x' * 43
    endpoint = {'url': f'https://{addr}:55214{path}', 'pin': 'p' * 43}
    msg = {'t': 'hello', 'nonce': 'n' * 43, 'ticket': 't' * 43, 'handoff': True, 'rtc': True, 'lan': [endpoint]}
    assert desktop._hello(msg, '', lan) == msg
    assert 'lan' not in desktop._hello(msg, '')
    assert 'lan' not in desktop._hello({**msg, 'handoff': False}, '', lan)
    for item in ({**endpoint, 'url': u} for u in [f'https://10.5.0.12:55214{path}', f'https://{addr}:80{path}',
                                                  f'https://{addr}@example.org:443{path}', endpoint['url'] + '?x',
                                                  f'https://{addr}:99999{path}', f'https://[::1]:52001{path}']):
        assert 'lan' not in desktop._hello({**msg, 'lan': [None, item, {**endpoint, 'pin': 'bad'}]}, '', lan)


def _offer(*candidates):
    return 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' + ''.join(f'a=candidate:{c}\r\n' for c in candidates) + 'a=end-of-candidates\r\n'


HOST = '1 1 udp 2122260223 4f3b1c2e-host.local 52413 typ host generation 0'
REAL = '2 1 udp 1686052607 93.184.216.10 51110 typ srflx raddr 10.10.10.253 rport 52413 generation 0'
REAL_CN = '3 1 udp 1686052607 93.184.216.10 52413 typ srflx raddr 10.10.10.253 rport 52413 generation 0'
PROXY = '4 1 udp 1686052607 93.184.216.50 48264 typ srflx raddr 10.10.10.253 rport 52413 generation 0'
V6 = '5 1 udp 1686052351 2408:8000::1 52413 typ srflx raddr :: rport 52413'


def test_proxied_stun_candidates_dropped_only_beside_a_known_address():
    known = desktop._public('93.184.216.10')
    sdp, dropped = desktop._drop_proxied(_offer(HOST, REAL, REAL_CN, PROXY, V6), known)
    assert dropped == ['93.184.216.50']
    assert sdp == _offer(HOST, REAL, REAL_CN, V6)
    # Nothing matches: which one is true is unknown, all stay.
    assert desktop._drop_proxied(_offer(HOST, PROXY), known) == (_offer(HOST, PROXY), [])
    assert desktop._drop_proxied(_offer(REAL, PROXY), frozenset()) == (_offer(REAL, PROXY), [])
    # IPv6 ones stay: temporary addresses rotate, a known one says nothing of the others.
    other = '6 1 udp 1686052351 2408:8000::2 40000 typ srflx raddr :: rport 52413'
    assert desktop._drop_proxied(_offer(REAL, PROXY, V6, other), desktop._public('2408:8000::1')) == (_offer(REAL, PROXY, V6, other), [])
    assert desktop._drop_proxied(_offer(V6, other), known | desktop._public('2408:8000::1')) == (_offer(V6, other), [])
    assert desktop._public('10.0.0.1', '100.96.0.3', '', None, 'x', '[2408:8000::1]') == desktop._public('2408:8000::1')


async def test_relay_drops_proxied_candidates_and_tells_the_browser(monkeypatch):
    monkeypatch.setattr(desktop, 'REVALIDATE_SECONDS', 60)
    sink, to_node, to_browser, from_browser = desktop._StreamSink(), asyncio.Queue(), asyncio.Queue(), asyncio.Queue()

    async def emit(msg):
        data = json.dumps(msg).encode()
        await sink.send_bytes(desktop.HEADER.pack(1, len(data)) + data)

    class Terminal:
        async def input(self, data):
            to_node.put_nowait(json.loads(data[desktop.HEADER.size:]))

    class Socket:
        async def send_json(self, msg):
            to_browser.put_nowait(msg)

        def __aiter__(self):
            return self

        async def __anext__(self):
            msg = await from_browser.get()
            if msg is None:
                raise StopAsyncIteration
            return SimpleNamespace(type=aiohttp.WSMsgType.TEXT, data=json.dumps(msg))

    async def authorized():
        return True
    known = (desktop._public('93.184.216.10'), desktop._public('93.184.216.20'))
    bridge = asyncio.create_task(desktop._bridge(Socket(), Terminal(), sink, '', authorized, known=known))
    await emit({'t': 'hello', 'nonce': 'n' * 43, 'ticket': 't' * 43, 'rtc': True, 'trickle': True, 'split': True})
    hello = await asyncio.wait_for(to_browser.get(), 2)
    assert hello['t'] == 'hello' and hello['trickle'] and hello['split']
    from_browser.put_nowait({'t': 'offer', 'sdp': _offer(HOST, REAL, PROXY), 'attempt': 3})
    offer = await asyncio.wait_for(to_node.get(), 2)
    assert offer == {'t': 'offer', 'sdp': _offer(HOST, REAL), 'attempt': 3}
    company = '7 1 udp 1686052607 93.184.216.20 28912 typ srflx raddr 10.20.20.4 rport 62882'
    exit_ = '8 1 udp 1686052607 93.184.216.60 30000 typ srflx raddr 10.20.20.4 rport 62882'
    await emit({'t': 'answer', 'sdp': _offer(company, exit_), 'attempt': 3})
    answer = await asyncio.wait_for(to_browser.get(), 2)
    assert answer == {'t': 'answer', 'sdp': _offer(company), 'attempt': 3,
                      'ignored': {'local': ['93.184.216.50'], 'remote': ['93.184.216.60']}}
    from_browser.put_nowait({'t': 'offer', 'sdp': _offer(HOST, REAL), 'attempt': 4})
    assert (await asyncio.wait_for(to_node.get(), 2))['sdp'] == _offer(HOST, REAL)
    await emit({'t': 'answer', 'sdp': _offer(company), 'attempt': 4})
    assert 'ignored' not in await asyncio.wait_for(to_browser.get(), 2)
    offer = {'t': 'offer', 'sdp': _offer(), 'attempt': 5, 'trickle': True, 'split': True}
    from_browser.put_nowait({**offer, 'turn': 'not allowed'})
    assert await asyncio.wait_for(to_node.get(), 2) == offer
    item = {'t': 'candidate', 'candidate': 'candidate:' + HOST, 'attempt': 5}
    from_browser.put_nowait({**item, 'attempt': 4})
    from_browser.put_nowait({**item, 'endpoint': 'ignored'})
    assert await asyncio.wait_for(to_node.get(), 2) == item
    await emit({**item, 'attempt': 4})
    await emit({**item, 'extra': True})
    assert await asyncio.wait_for(to_browser.get(), 2) == item
    from_browser.put_nowait(None)
    assert await asyncio.wait_for(bridge, 2) == 'closed'


async def test_desktop_status_follows_latest_report_and_does_not_grant_access():
    hub = NodeHub(SimpleNamespace(metrics=SimpleNamespace(observe=lambda *_: None)))
    node = Session('x11', None, None, '')
    hub.sessions[node.server_id] = node
    node.caps = {'exec': True}
    node.info = {'platform': 'linux'}

    async def report(**data):
        await hub._message(node, {'t': 'report', **data})
        return hub.live(node.server_id)

    ready = await report(desktopCapable=True, desktopReady=True, desktopStatus={'state': 'ready', 'lan': ['192.168.2.4/24']})
    assert node.desktop_lan == ('192.168.2.4/24',) and 'lan' not in ready['desktopStatus']
    first = await report(desktopCapable=True, desktopStatus={'state': 'unavailable', 'running': False})
    assert not node.desktop_lan
    assert first['desktopCapable'] and not first['desktopReady']
    assert first['desktopStatus']['state'] == 'unavailable'
    busy = await report(desktopCapable=True, desktopReady=True, desktopStatus={
        'state': 'updating', 'progress': 25, 'version': 'a' * 300, 'detail': 'x' * 999, 'unknown': 'ignore'})
    assert not busy['desktopReady']
    status = busy['desktopStatus']
    assert status['progress'] == 25 and len(status['version']) <= 64 and len(status['detail']) <= 256
    assert 'unknown' not in status
    assert not (await report(desktopCapable=1, desktopStatus={'state': []}))['desktopCapable']
    malformed = await report(desktopStatus={'state': 'installing', 'progress': True, 'running': 'true', 'detail': {}})
    assert malformed['desktopStatus'] == {'state': 'installing'}
    old = await report(desktopReady=True)
    assert old['desktopReady'] and old['desktopCapable'] and not old.get('desktopStatus')
    assert not (await report())['desktopReady']
    node.caps = {'exec': False}
    denied = await report(desktopReady=True, desktopCapable=True, desktopStatus={'state': 'ready'})
    assert not denied['desktopReady'] and not denied['desktopCapable'] and not denied.get('desktopStatus')


async def test_native_desktop_login_consent_relay_and_revocation(env, node_binary, monkeypatch):
    e = env
    sid = (await api(e, 'POST', '/api/servers', {'name': 'Sharing'}))['item']['id']
    await start_node(e, node_binary, sid)

    async def ready():
        return desktop.available(e.servers.hub.sessions.get(sid))

    await wait_for(ready)
    route = f'/api/servers/{sid}/desktop/native'
    headers = {**e.origin, 'Cookie': 'openbear_web_session=' + e.cookies['openbear_web_session']}
    async with aiohttp.ClientSession() as anon:
        with pytest.raises(aiohttp.WSServerHandshakeError) as exc:
            await anon.ws_connect(e.url + route, headers=e.origin)
        assert exc.value.status in (401, 403)
    for bad_route, extra in [(route, {'Origin': 'https://foreign.invalid'}), (route.replace(sid, 'missing'), {})]:
        with pytest.raises(aiohttp.WSServerHandshakeError) as exc:
            await e.app.ws_connect(bad_route, headers={**headers, **extra})
        assert exc.value.status in (403, 404)

    received = asyncio.Queue()
    closed = asyncio.Event()
    large = b'F' * 360000
    approvals = iter([False, True])

    async def handle(reader, writer):
        async def receive():
            kind, n = desktop.HEADER.unpack(await reader.readexactly(5))
            return kind, await reader.readexactly(n)

        def emit(kind, data):
            writer.write(desktop.HEADER.pack(kind, len(data)) + data)

        try:
            writer.write(desktop.PREFACE)
            kind, request = await receive()
            received.put_nowait((kind, json.loads(request)))
            if not next(approvals):
                emit(1, b'{"t":"error","code":"denied"}')
                await writer.drain()
                return
            hello = {'t': 'hello', 'nonce': 'a' * 43, 'ticket': 'b' * 43, 'rtc': True}
            emit(1, json.dumps(hello).encode())
            emit(2, large)
            await writer.drain()
            while True:
                kind, body = await receive()
                if kind == 1 and json.loads(body)['t'] == 'ping':
                    emit(1, b'{"t":"pong"}')
                else:
                    received.put_nowait((kind, body))
        except asyncio.IncompleteReadError:
            closed.set()
        finally:
            writer.close()
            await writer.wait_closed()

    async with await asyncio.start_server(handle, '127.0.0.1', 0) as server:
        port = server.sockets[0].getsockname()[1]
        monkeypatch.setattr(desktop, 'LOCAL_ENDPOINT', f'127.0.0.1:{port}')
        monkeypatch.setattr(desktop, 'REVALIDATE_SECONDS', 0.2)
        node = e.servers.hub.sessions[sid]
        with monkeypatch.context() as pending:
            pending.delitem(e.servers.hub.sessions, sid)
            async with e.app.ws_connect(route, headers=headers) as ws:
                await ws.send_json({'t': 'open', 'control': True})
                assert (await ws.receive_json(timeout=4))['code'] == 'recovering'
        with monkeypatch.context() as changing:
            changing.setattr(node, 'desktop_changing', True)
            changing.setattr(node, 'desktop_status', {'state': 'uninstalling'})
            async with e.app.ws_connect(route, headers=headers) as ws:
                await ws.send_json({'t': 'open', 'control': True})
                error = await ws.receive_json(timeout=4)
                assert error['code'] == 'not_ready' and error['retryable'] is False
        node.caps['exec'] = False
        async with e.app.ws_connect(route, headers=headers) as ws:
            await ws.send_json({'t': 'open', 'control': True})
            error = await ws.receive_json(timeout=4)
            assert error['code'] == 'not_ready' and error['retryable'] is False
        assert received.empty()
        node.caps['exec'] = True
        async with e.app.ws_connect(route + '?port=1', headers=headers) as ws:
            await ws.send_json({'t': 'open', 'control': True, 'mesh': 'ignored'})
            assert (await ws.receive_json(timeout=4))['t'] == 'waiting'
            assert (await ws.receive_json(timeout=4))['code'] == 'denied'
        assert await received.get() == (1, {'t': 'open', 'control': True, 'origin': e.url, 'mesh': '', 'stun': ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302']})
        node.front = True
        async with e.app.ws_connect(route, headers=headers) as ws:
            await ws.send_json({'t': 'open', 'control': False})
            assert (await ws.receive_json(timeout=4))['t'] == 'waiting'
            hello = await ws.receive_json(timeout=4)
            assert hello['ticket'] == 'b' * 43 and hello['stun'] == ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302']
            opened = (await received.get())[1]
            assert opened['control'] is False and opened['stun'] == [], 'a front asks no STUN server; the browser still does'
            assert await ws.receive_bytes(timeout=5) == large
            assert node.desktop_shares == node.desktop_users == 1
            await ws.send_bytes(b'c' * 75000)
            assert await asyncio.wait_for(received.get(), 4) == (2, b'c' * 75000)
            await e.server.revoke_session(e.cookies['openbear_web_session'])
            assert (await ws.receive_json(timeout=5))['code'] == 'expired'
        await asyncio.wait_for(closed.wait(), 5)
        assert not node.terminals
        assert not node.desktop_shares


async def test_desktop_packages_only_ship_available_targets_to_owner(env, monkeypatch, tmp_path):
    from app.servers import install
    monkeypatch.setattr(install, 'DESKTOP_BIN', tmp_path)
    path = '/api/servers/desktop/packages/'
    (tmp_path / 'openbear-desktop-linux-amd64.zip').write_bytes(b'zip')
    (tmp_path / 'openbear-desktop-debug.zip').write_bytes(b'not-for-download')
    assert (await api(env, 'GET', '/api/servers'))['node']['desktopPackages'] == [{'target': 'linux-amd64', 'name': 'Linux x64'}]
    async with aiohttp.ClientSession() as client:
        async with client.get(env.url + path + 'linux-amd64') as response:
            assert response.status == 401
    async with env.app.get(path + 'linux-amd64', cookies=env.cookies) as response:
        assert response.status == 200 and await response.read() == b'zip'
    for target in ('debug', 'darwin-arm64'):
        await api(env, 'GET', path + target, status=404)


async def test_desktop_manifest_node_download_and_manage_endpoints(env, monkeypatch, tmp_path):
    import hashlib
    from app.servers import install
    monkeypatch.setattr(install, 'DESKTOP_BIN', tmp_path)
    payload = b'PK\x03\x04fake-desktop-zip'
    sha = hashlib.sha256(payload).hexdigest()
    (tmp_path / 'openbear-desktop-linux-amd64.zip').write_bytes(payload)
    (tmp_path / 'manifest.json').write_text(json.dumps({
        'version': '1.0.0-test',
        'targets': {
            'linux-amd64': {'filename': 'openbear-desktop-linux-amd64.zip', 'sha256': sha, 'size': len(payload), 'version': '1.0.0-test'},
        },
    }), encoding='utf-8')

    # Public node download route serves only valid desktop package targets
    async with aiohttp.ClientSession() as client:
        async with client.get(env.url + '/api/server-nodes/v1/desktop/linux-amd64') as resp:
            assert resp.status == 200 and await resp.read() == payload
        async with client.get(env.url + '/api/server-nodes/v1/desktop/unknown-target') as resp:
            assert resp.status == 404

    sid = (await api(env, 'POST', '/api/servers', {'name': 'ManagedLinux'}))['item']['id']
    sess = Session(sid, None, None, '')
    sess.caps = {'exec': True, 'terminal': True}
    sess.features = frozenset({'desktop.manage'})
    sess.info = {'platform': 'linux', 'arch': 'amd64'}
    sess.desktop_status = {'state': 'not_installed', 'installed': False, 'running': False}
    env.servers.hub.sessions[sid] = sess

    calls = []

    async def fake_call(owner, server_id, method, params, timeout=30):
        calls.append((method, params))
        if method == 'desktop.status':
            return {'status': {'state': 'missing_permissions', 'installed': True, 'running': True,
                               'permissions': {'screen': False, 'control': True}}}
        if method == 'desktop.install':
            return {'ok': True, 'status': {'state': 'installing', 'progress': 5, 'version': params['version']}}
        if method == 'desktop.uninstall':
            return {'ok': True, 'status': {'state': 'not_installed', 'installed': False, 'running': False}}
        raise AssertionError(method)

    monkeypatch.setattr(env.servers, '_node_call', fake_call)

    st = await api(env, 'GET', f'/api/servers/{sid}/desktop/status')
    assert st['ok'] and st['latestVersion'] == '1.0.0-test' and st['canManage'] is True
    assert st['desktopStatus']['permissions'] == {'screen': False, 'control': True}

    inst = await api(env, 'POST', f'/api/servers/{sid}/desktop/install')
    assert inst['ok'] and inst['desktopStatus']['state'] == 'installing'
    assert calls[-1] == ('desktop.install', {
        'target': 'linux-amd64', 'version': '1.0.0-test', 'sha256': sha, 'size': len(payload), 'update': True,
    })

    uninst = await api(env, 'POST', f'/api/servers/{sid}/desktop/uninstall')
    assert uninst['ok'] and uninst['desktopStatus']['state'] == 'not_installed'
    assert env.servers.hub.sessions[sid].desktop_ready is False


async def test_mac_file_guide_uses_the_unlocked_login_even_during_a_remote_session(env, monkeypatch):
    sid = (await api(env, 'POST', '/api/servers', {'name': 'Mac'}))['item']['id']
    url = f'/api/servers/{sid}/files/access-guide'
    node = Session(sid, None, None, '')
    node.info = {'platform': 'darwin', 'arch': 'arm64'}
    node.caps = {'exec': True}
    node.features = {'desktop.user'}
    node.desktop_users = 1
    env.servers.hub.sessions[sid] = node
    calls = []
    login = dict(kind='aqua', session='current-login', locked=True, username='tester', home='/Users/tester',
                 downloads='/Users/tester/Downloads', desktop='/Users/tester/Desktop')

    async def call(owner, server_id, method, params, timeout):
        assert server_id == sid and owner == 123
        calls.append((method, params))
        if method == 'desktop.userInfo':
            return login
        assert method == 'fs.accessGuide' and params == {'session': 'current-login'}
        return {'opened': True}

    monkeypatch.setattr(env.servers, '_node_call', call)
    assert (await api(env, 'POST', url, {}, status=409))['error'] == 'node_update_required'
    node.features.add('fs.accessGuide')
    await api(env, 'POST', url, {'path': '/tmp'}, status=400)
    node.caps['exec'] = False
    await api(env, 'POST', url, {}, status=403)
    node.caps['exec'] = True
    node.info['platform'] = 'windows'
    await api(env, 'POST', url, {}, status=409)
    node.info['platform'] = 'darwin'
    assert not calls
    assert (await api(env, 'POST', url, {}, status=409))['error'] == 'desktop_session_locked'
    login['locked'] = False
    assert await api(env, 'POST', url, {}) == {'ok': True, 'opened': True}
    assert calls == [('desktop.userInfo', {}), ('desktop.userInfo', {}), ('fs.accessGuide', {'session': 'current-login'})]


async def test_desktop_guide_only_on_explicit_open_for_an_idle_builtin_mac(env, monkeypatch):
    sid = (await api(env, 'POST', '/api/servers', {'name': 'Mac'}))['item']['id']
    node = Session(sid, None, None, '')
    node.info = {'platform': 'darwin', 'arch': 'arm64'}
    node.caps = {'exec': True}
    node.features = {'desktop.builtin'}
    env.servers.hub.sessions[sid] = node
    url = f'/api/servers/{sid}/desktop/'
    calls = []

    async def call(owner, server_id, method, params, timeout):
        assert server_id == sid and params == {}
        calls.append(method)
        return {'sent': method == 'desktop.guide', 'status': {'state': 'missing_permissions',
                'permissions': {'screen': True, 'control': False, 'unlocked': True}}}

    monkeypatch.setattr(env.servers, '_node_call', call)
    await api(env, 'POST', url + 'guide', status=409)
    node.features.add('desktop.guide')
    await api(env, 'GET', url + 'status?guide=true')
    assert calls == ['desktop.status']
    result = await api(env, 'POST', url + 'guide', {'pid': 42, 'uid': 0})
    assert result == {'ok': True, 'sent': True}
    assert node.desktop_status['permissions']['screen'] and not node.desktop_ready
    assert not node.desktop_users
    node.desktop_users = 1
    assert not (await api(env, 'POST', url + 'guide'))['sent']
    node.desktop_users = 0
    node.info['platform'] = 'linux'
    await api(env, 'POST', url + 'guide', status=409)
    node.info['platform'] = 'darwin'
    node.caps['exec'] = False
    await api(env, 'POST', url + 'guide', status=403)
    assert calls == ['desktop.status', 'desktop.guide']


@pytest.mark.parametrize('dual', [True, False])
async def test_builtin_desktop_never_fetches_or_installs_a_separate_package(env, monkeypatch, dual):
    from app.servers import desktop_releases
    sid = (await api(env, 'POST', '/api/servers', {'name': 'Builtin'}))['item']['id']
    node = Session(sid, None, None, '')
    node.info = {'platform': 'linux', 'arch': 'amd64'}
    node.caps = {'exec': True}
    node.features = {'desktop.builtin'} | ({'desktop.manage'} if dual else set())
    node.desktop_status = dict(state='ready', installed=True, running=True, version='1.0.0')
    env.servers.hub.sessions[sid] = node
    calls = []

    async def call(owner, server_id, method, params, timeout):
        calls.append(method)
        assert method == 'desktop.status'
        return {'status': node.desktop_status}

    def unexpected(*args):
        pytest.fail('built-in node should not use the legacy package repository')

    monkeypatch.setattr(env.servers, '_node_call', call)
    for op in ('selected', 'prepare', 'resolve'):
        monkeypatch.setattr(desktop_releases, op, unexpected)
    url = f'/api/servers/{sid}/desktop/'
    status = await api(env, 'GET', url + 'status')
    assert status['builtin'] and status['desktopReady'] and not status['canManage']
    await env.servers.maintain_desktops([sid])
    await env.servers.components.before_node_removal(None, node)
    for action in ('install', 'uninstall'):
        await api(env, 'POST', url + action, {'enable': True}, status=409)
    assert calls == ['desktop.status']
    node.caps['exec'] = False
    await api(env, 'GET', url + 'status', status=403)
    assert len(calls) == 1


def test_trickle_rejects_unsafe_candidates_and_preserves_proxy_filter():
    stream = desktop._Candidates(desktop._public('93.184.216.10'))
    assert not stream.take({'candidate': 'candidate:' + REAL + '\r\na=bad'})
    assert not stream.take({'candidate': 'candidate:' + 'z' * 1024})
    assert not stream.take({'candidate': 'candidate:' + PROXY})
    assert stream.take({'candidate': 'candidate:' + REAL}) == ['candidate:' + REAL]
    assert stream.take({'candidate': ''}) == ['']
    assert not stream.take({'candidate': 'candidate:' + HOST})
    stream = desktop._Candidates(desktop._public('93.184.216.10'))
    assert not stream.take({'candidate': 'candidate:' + PROXY})
    assert stream.take({'candidate': ''}) == ['candidate:' + PROXY, '']


@pytest.mark.parametrize('code,want', [('recovering', 'recovering'), ('denied', 'denied'), ('busy', 'busy'), ('unexpected', 'denied')])
async def test_desktop_startup_recovery_is_explicit(code, want):
    sink = desktop._StreamSink()
    data = json.dumps({'t': 'error', 'code': code}).encode()
    await sink.send_bytes(desktop.HEADER.pack(1, len(data)) + data)

    class Waiting:
        async def __aiter__(self):
            await asyncio.Future()
            yield None

    assert await asyncio.wait_for(desktop._bridge(Waiting(), None, sink, '', None), 1) == want
