"""Desktop release selection and the ordinary upgrade path, without a developer checkout."""
import asyncio
import gzip
import hashlib
import json
import tarfile
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer

from app.servers import desktop_releases as packages, install, releases
from scripts.release_support import candidate
from tests.test_servers import api, env, shipped  # noqa: F401
from tests.test_servers_removal_browser_update import server_with_node
from tests.test_webhooks_backend import env as base_env  # noqa: F401


NAMES = {target: f'openbear-desktop-{target}.zip' for target in install.DESKTOP_PACKAGES}
ASSETS = (*NAMES.values(), 'manifest.json', 'encoder-source.tar')


def test_only_desktop_sources_and_resources_are_in_the_candidate():
    root = Path(__file__).resolve().parents[1]
    native = root / 'desktop/mac'
    assert all(candidate.valid_path('desktop/mac/' + path) for path in (
        'native/Capture.h', 'tests/run.sh', 'build.sh', 'native/main.m', 'native/OpenBear.icns'))
    assert not any(candidate.valid_path('desktop/' + path) for path in (
        'bin/openbear-desktop-windows-amd64.zip', 'mac/build/app', 'bin/manifest.json', 'mac/identity.p12', 'bin/data.go'))
    resources = root / 'node/desktop'
    vdd = resources / 'windows/vdd'
    assert (vdd / 'LICENSE').is_file() and candidate.valid_path('node/desktop/windows/vdd/LICENSE')
    assert not candidate.valid_path('node/desktop/windows/vdd/other.zip')
    driver = vdd / 'usbmmidd-x64.zip'
    assert candidate.valid_path(driver.relative_to(root).as_posix())
    assert hashlib.sha256(driver.read_bytes()).hexdigest() in (vdd.parent / 'driver_windows.go').read_text()
    with zipfile.ZipFile(driver) as archive:
        assert set(archive.namelist()) == {'usbmmIdd.inf', 'usbmmidd.cat', 'x64/usbmmIdd.dll'}
    for path in resources.glob('*/assets/*'):
        assert candidate.valid_path(path.relative_to(root).as_posix())
    for arch, machine in [('amd64', 62), ('arm64', 183)]:
        data = gzip.decompress((resources / f'linux/assets/ffmpeg-{arch}.gz').read_bytes())
        assert data[:6] == b'\x7fELF\x02\x01' and int.from_bytes(data[18:20], 'little') == machine
    with tarfile.open(resources / 'linux/assets/encoder-source.tar') as archive:
        assert archive.extractfile('build_desktop_encoder.sh').read() == (root / 'scripts/build_desktop_encoder.sh').read_bytes()
        assert len(archive.getnames()) == 3
    with zipfile.ZipFile(resources / 'mac/assets/display.zip') as z:
        assert not z.testzip() and z.read('Contents/MacOS/OpenBearDesktop')[:8] == bytes.fromhex('cffaedfe0c000001')
        assert z.read('Contents/Info.plist') == (native / 'native/Info.plist').read_bytes()
    files = [*sorted(native.glob('native/*.[hm]')), native / 'native/Info.plist', native / 'native/OpenBear.icns']
    hashes = ''.join(f'{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.relative_to(native)}\n' for p in files)
    assert (resources / 'mac/assets/source.sha256').read_text() == hashes


@pytest.fixture
async def source(env, tmp_path, monkeypatch):
    monkeypatch.setattr(install, 'DESKTOP_BIN', tmp_path / 'no-development-files')
    monkeypatch.setattr(packages, '_locks', {})
    monkeypatch.setattr(releases, 'ALLOW_PLAIN_HTTP', True)
    monkeypatch.setattr(releases, '_prerelease', lambda: False)
    tags, assets, hits = {}, {}, []
    app = web.Application()

    async def handle(request):
        hits.append(request.path)
        if '/git/matching-refs/' in request.path:
            assert request.path.endswith('/desktop-v')
            return web.json_response([{'ref': 'refs/tags/' + tag} for tag in tags])
        if request.path.startswith('/releases/tags/'):
            return web.json_response(tags[request.path.split('/')[-1]])
        assert 'Authorization' not in request.headers
        if request.path not in assets:
            raise web.HTTPNotFound
        return web.Response(body=assets[request.path])

    app.router.add_get('/{path:.*}', handle)
    server = TestServer(app)
    await server.start_server()
    base = str(server.make_url('')).rstrip('/')
    monkeypatch.setattr(releases, '_api', lambda: base)

    def publish(version, draft=False):
        tag = 'desktop-v' + version
        targets = {}
        for target, name in NAMES.items():
            data = f'{target}-{version}'.encode()
            assets[f'/{tag}/{name}'] = data
            targets[target] = dict(filename=name, version=version, sha256=hashlib.sha256(data).hexdigest(), size=len(data))
        assets[f'/{tag}/manifest.json'] = json.dumps(dict(schema=1, version=version, targets=targets)).encode()
        tags[tag] = {'tag_name': tag, 'draft': draft, 'assets': [dict(name=n, browser_download_url=f'{base}/{tag}/{n}')
                                                               for n in ASSETS]}

    publish('1.0.1')
    publish('1.0.2-beta.1')
    publish('1.0.3', draft=True)
    try:
        yield SimpleNamespace(assets=assets, hits=hits, tags=tags, publish=publish)
    finally:
        await server.close()


async def test_ordinary_controller_fetches_only_requested_target_and_verifies_cache(env, source, monkeypatch):
    path = '/api/server-nodes/v1/desktop/linux-amd64'
    await api(env, 'GET', path, status=404)
    assert not source.hits
    package = '/desktop-v1.0.1/openbear-desktop-linux-amd64.zip'
    rows = await asyncio.gather(*(packages.prepare('linux-amd64') for _ in range(4)))
    assert source.hits.count(package) == 1
    assert sum(name.endswith('.zip') for name in source.hits) == 1
    row = rows[0]
    assert row['version'] == '1.0.1' and row['source'] == 'github'
    async with env.app.get(path + '?sha256=' + row['sha256']) as response:
        assert response.status == 200 and await response.read() == source.assets[package]
    await api(env, 'GET', path + '?sha256=wrong', status=404)
    row['path'].write_bytes(b'x' * row['size'])
    await api(env, 'GET', path, status=404)
    assert source.hits.count(package) == 1
    await packages.prepare('linux-amd64')
    assert source.hits.count(package) == 2
    for target in install.DESKTOP_PACKAGES:
        assert (await packages.prepare(target))['target'] == target
    monkeypatch.setattr(releases, '_prerelease', lambda: True)
    assert (await packages.prepare('windows-amd64'))['version'] == '1.0.2-beta.1'
    monkeypatch.setattr(releases, '_prerelease', lambda: False)
    assert (await packages.prepare('windows-amd64'))['version'] == '1.0.1'


async def test_bad_download_rejected_no_partial_or_bad_cache_and_no_runtime_fallback(env, source):
    target = 'darwin-arm64'
    key = '/desktop-v1.0.1/' + NAMES[target]
    data = source.assets[key]
    source.assets[key] = b'x' * len(data)
    with pytest.raises(packages.PackageError, match='desktop_checksum_mismatch'):
        await packages.prepare(target)
    assert not (await packages.available(target))
    assert not list(releases.desktop_cache().rglob('*.partial'))
    source.assets[key] = data
    assert (await packages.prepare(target))['path'].read_bytes() == data
    source.tags['desktop-v1.0.1']['draft'] = True
    (releases.desktop_cache() / 'state.json').unlink()
    with pytest.raises(packages.PackageError, match='desktop_package_unavailable'):
        await packages.prepare(target)
    assert not await packages.available(target)


async def test_first_use_requires_consent_maintenance_rechecks_for_an_active_session(env, source, monkeypatch):
    sid, _ = await server_with_node(env)
    node = env.servers.hub.sessions[sid]
    node.features = (node.features - {'desktop.builtin'}) | {'desktop.manage'}
    node.info.update(platform='linux', arch='amd64')
    node.desktop_status = dict(installed=False, running=False, state='not_installed')
    events = []
    async def call(owner, server_id, method, params, timeout):
        events.append((method, params))
        if method == 'desktop.status':
            return {'status': node.desktop_status}
        assert method == 'desktop.install'
        return {'status': {'state': 'updating' if params['update'] else 'installing', 'version': params['version']}}
    monkeypatch.setattr(env.servers, '_node_call', call)
    url = f'/api/servers/{sid}/desktop/install'
    await env.servers.maintain_desktops()
    assert (await api(env, 'POST', url, {}, status=409))['error'] == 'desktop_enable_required'
    assert not source.hits and not events
    assert (await api(env, 'POST', url, {'enable': True}))['desktopStatus']['state'] == 'installing'
    assert events[-1][1]['update'] is False
    events.clear()
    node.desktop_status = dict(installed=True, running=True, state='ready', version='1.0.0')
    node.desktop_users = 1
    await env.servers.maintain_desktops()
    assert not events
    node.desktop_users = 0
    node.desktop_status['busy'] = True
    await env.servers.maintain_desktops()
    assert not events
    node.desktop_status['busy'] = False
    await env.servers.maintain_desktops()
    assert events[-1][0] == 'desktop.install' and events[-1][1]['update'] and events[-1][1]['version'] == '1.0.1'
    events.clear()
    node.desktop_status = dict(installed=True, state='ready', version='1.0.5')
    await env.servers.maintain_desktops()
    assert not events


@pytest.mark.parametrize('remove,failed', [(False, False), (True, False), (True, True)])
async def test_cleanup_is_explicit_and_failures_preserve_management(env, monkeypatch, remove, failed):
    sid, _ = await server_with_node(env)
    node = env.servers.hub.sessions[sid]
    node.features = (node.features - {'desktop.builtin'}) | {'desktop.manage'}
    node.desktop_status = dict(installed=True, running=True, state='no_display')
    calls = []
    real = env.servers._node_call
    async def call(owner, server_id, method, params, **kwargs):
        if method == 'desktop.status':
            return {'status': node.desktop_status}
        if method == 'desktop.uninstall':
            calls.append(method)
            return {'status': dict(installed=failed, running=failed, state='no_display')}
        if method == 'uninstall':
            calls.append(method)
            return {}
        return await real(owner, server_id, method, params, **kwargs)
    monkeypatch.setattr(env.servers, '_node_call', call)
    result = await api(env, 'DELETE', f'/api/servers/{sid}/node?uninstall={int(remove)}', status=409 if failed else 200)
    if failed:
        assert result['error'] == 'desktop_uninstall_failed' and calls == ['desktop.uninstall']
        assert env.servers.hub.sessions[sid] is node
        assert (await api(env, 'GET', f'/api/servers/{sid}'))['item']['node']
    else:
        assert calls == (['desktop.uninstall', 'uninstall'] if remove else [])


async def test_controller_does_not_replace_good_cached_copy_on_source_outage(env, source, monkeypatch):
    before = await packages.prepare('linux-arm64')
    monkeypatch.setattr(releases, 'CHECK_EVERY', 0)

    async def offline(_root):
        raise TimeoutError

    monkeypatch.setattr(packages, '_discover', offline)
    cached = await packages.prepare('linux-arm64')
    assert cached['sha256'] == before['sha256'] and cached['path'].read_bytes() == b'linux-arm64-1.0.1'


async def test_untrusted_missing_platform_or_version_is_not_distributed(env, source):
    url = '/desktop-v1.0.1/manifest.json'
    data = json.loads(source.assets[url])
    data['targets']['darwin-arm64']['version'] = '1.0.0'
    source.assets[url] = json.dumps(data).encode()
    with pytest.raises(packages.PackageError, match='desktop_manifest_invalid'):
        await packages.prepare('darwin-arm64')
    assert not any(h.endswith('.zip') for h in source.hits)


async def test_verified_desktop_download_survives_manifest_switch(env, source, monkeypatch):
    target = 'linux-amd64'
    old = await packages.prepare(target)
    url = '/api/server-nodes/v1/desktop/' + target + '?sha256=' + old['sha256']
    source.publish('1.0.4')
    monkeypatch.setattr(releases, 'CHECK_EVERY', 0)
    await packages.prepare('windows-amd64')
    hits = len(source.hits)
    async with env.app.get(url) as response:
        assert response.status == 200 and await response.read() == old['path'].read_bytes()
    assert not await packages.available('windows-amd64', old['sha256'])
    assert len(source.hits) == hits
    new = await packages.prepare(target)
    assert new['version'] == '1.0.4'
    assert await packages.available(target, old['sha256']) == old['path']
    with monkeypatch.context() as patch:
        patch.setattr(packages, 'CLAIM_SECONDS', -1)
        assert not await packages.available(target, old['sha256'])
        assert await packages.available(target) == new['path']
    source.tags['desktop-v1.0.1']['draft'] = True
    await packages.check()
    assert not await packages.available(target, old['sha256'])
