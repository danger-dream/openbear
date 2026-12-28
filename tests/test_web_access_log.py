import logging
from types import SimpleNamespace

import aiohttp
from aiohttp import web

from app.web_console import access_log
from tests.test_startup_readiness import listening_url, svc  # noqa: F401


def entries(caplog):
    return [record.getMessage() for record in caplog.records if record.name == 'aiohttp.access']


async def test_access_summary_keeps_errors_and_flushes_each_minute(caplog, monkeypatch):
    caplog.set_level(logging.INFO, logger='aiohttp.access')
    clock = SimpleNamespace(time=lambda: 100, localtime=access_log.time.localtime, strftime=access_log.time.strftime)
    monkeypatch.setattr(access_log, 'time', clock)
    app = web.Application()

    async def respond(request):
        if request.path == '/':
            raise web.HTTPFound('/login')
        return web.Response(status=int(request.headers.get('status', 200)))

    app.router.add_route('*', '/{path:.*}', respond)
    runner = web.AppRunner(app, access_log_class=access_log.access_logger(app))
    await runner.setup()
    await web.TCPSite(runner, '127.0.0.1', 0).start()
    url = 'http://127.0.0.1:' + str(runner.addresses[0][1])
    try:
        async with aiohttp.ClientSession(connector=aiohttp.TCPConnector(force_close=True)) as client:
            await client.post(url + '/api/push/presence')
            await client.get(url + '/', headers={'User-Agent': 'HTTPS-Probe/1'}, allow_redirects=False)
            await client.get(url + '/health')
            await client.post(url + '/api/push/presence', headers={'status': '401'})
            await client.get(url + '/health', headers={'status': '503'})
            await client.get(url + '/', allow_redirects=False)
            lines = entries(caplog)
            assert len(lines) == 3
            assert all(code in line for code, line in zip(('401', '503', '302'), lines))
            clock.time = lambda: 130
            await client.get(url + '/health')
            assert '在线心跳=1 | 健康探测=2' in entries(caplog)[-1]
    finally:
        await runner.cleanup()
    assert '在线心跳=0 | 健康探测=1' in entries(caplog)[-1]


async def test_unknown_node_access_log_on_real_service(svc, caplog):
    caplog.set_level(logging.INFO, logger='aiohttp.access')
    await svc.startup()
    url = listening_url(svc) + '/api/server-nodes/v1/connect'
    node = '52d6f62e-7a9d-4ec7-91df-8020a3775054'
    headers = {'X-Forwarded-For': '192.0.2.10, 203.0.113.5', 'X-OpenBear-Node': node,
               'X-OpenBear-Nonce': 'not-for-logging-1234', 'User-Agent': 'openbear-node/1.4.1-dev.12'}
    async with aiohttp.ClientSession() as client:
        async with client.get(url, headers=headers) as response:
            assert response.status == 401 and (await response.json())['error'] == 'unknown_node'
        headers.update({'X-Forwarded-For': 'not-for-logging', 'X-OpenBear-Node': 'not-for-logging',
                        'User-Agent': 'not-for-logging'})
        assert (await client.get(url, headers=headers)).status == 401
    lines = entries(caplog)
    assert len(lines) == 2
    assert f'来源=203.0.113.5 | 节点={node} | 版本=1.4.1-dev.12' in lines[0]
    assert '来源=- | 节点=- | 版本=-' in lines[1]
    assert 'not-for-logging' not in ''.join(lines)
