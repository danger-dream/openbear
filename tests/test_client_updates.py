"""Client release discovery uses an in-memory GitHub transport, never the network."""
import asyncio
import base64
import hashlib
import json
import sys
from types import SimpleNamespace
from urllib.parse import urlencode

import aiohttp
import httpx
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app.instances.contracts import InstanceError
from app.servers import releases
from app.update import client, client_key, service
from tests.test_servers import api, base_env, env, shipped  # noqa: F401

INSTALLED = {'runtime': 1, 'runtimeHash': 'c' * 64, 'version': '0.9.0', 'sha256': 'a' * 64, 'dev': False}


def public(key):
    return key.public_key().public_bytes_raw()


def package(key, version, data=None, **patch):
    core = data or f'core {version}'.encode()
    manifest = dict(schema=1, version=version, runtime=1, runtimeHash=INSTALLED['runtimeHash'], runtimeVersion=version,
                    sha256=hashlib.sha256(core).hexdigest(), bytes=len(core), keyId=hashlib.sha256(public(key)).hexdigest())
    manifest.update(patch)
    raw = (json.dumps(manifest, indent=2) + '\n').encode()
    return manifest, {'core.asar': core, 'manifest.json': raw, 'manifest.sig': base64.b64encode(key.sign(raw)) + b'\n'}


class Repo:
    def __init__(self):
        self.rows, self.assets, self.hits = {}, {}, []
        self.key = Ed25519PrivateKey.generate()
        self.down = False

    def publish(self, version, *, key=None, prerelease=False, **patch):
        tag = f'client-v{version}'
        m, files = package(key or self.key, version, **patch)
        self.assets[tag] = files
        self.rows[tag] = {'tag_name': tag, 'prerelease': prerelease, 'body': '测试说明', 'draft': False,
                          'assets': [{'name': name, 'browser_download_url': f'https://github.com/unit/obd/releases/download/{tag}/{name}'}
                                     for name in files]}
        return m

    def handle(self, req):
        self.hits.append(req.url.path)
        if self.down:
            return httpx.Response(503)
        if req.url.host == 'api.invalid':
            if '/matching-refs/' in req.url.path:
                assert req.url.path.endswith('/tags/client-v')
                return httpx.Response(200, json=[{'ref': 'refs/tags/' + tag} for tag in self.rows])
            row = self.rows.get(req.url.path.split('/')[-1])
            return httpx.Response(200, json=row) if row else httpx.Response(404)
        assert 'Authorization' not in req.headers and req.url.host == 'github.com'
        tag, name = req.url.path.split('/')[-2:]
        return httpx.Response(200, content=self.assets[tag][name])

    def local(self, version='1.1.0-dev.1', key=None, **patch):
        key = key or Ed25519PrivateKey.generate()
        m, files = package(key, version, **patch)
        path = client.BIN / m['sha256']
        path.mkdir(parents=True, exist_ok=True)
        for name, data in files.items():
            (path / name).write_bytes(data)
        (client.BIN / 'development.pub').write_bytes(base64.b64encode(public(key)) + b'\n')
        (client.BIN / 'current.json').write_text(json.dumps({'sha256': m['sha256']}))
        return m


@pytest.fixture
def repo(tmp_path, monkeypatch):
    repo = Repo()
    monkeypatch.setattr(client, 'BIN', tmp_path / 'client' / 'bin')
    monkeypatch.setattr(client_key, 'RELEASE_KEY', base64.b64encode(public(repo.key)).decode())
    monkeypatch.setattr(service, 'GITHUB_REPO', 'unit/obd')
    monkeypatch.setattr(releases, '_api', lambda: 'https://api.invalid/repos/unit/obd')
    monkeypatch.setattr(releases, '_client', lambda n: httpx.AsyncClient(transport=httpx.MockTransport(repo.handle),
                                                                        headers={'Authorization': 'fixture-only'}))
    monkeypatch.setattr(client, '_public', lambda: httpx.AsyncClient(transport=httpx.MockTransport(repo.handle)))
    return repo


async def test_authenticated_without_servers_and_on_demand(env, repo, monkeypatch):
    monkeypatch.setattr(env.servers, 'servers_enabled', lambda: False)
    m = repo.publish('1.0.0')
    check = '/api/client/update?' + urlencode({**INSTALLED, 'check': 1, 'dev': 0})
    path = '/api/client/core/' + m['sha256']
    async with aiohttp.ClientSession() as anonymous:
        for url in (check, path):
            async with anonymous.get(env.app.make_url(url)) as response:
                assert response.status == 401
    assert not repo.hits
    result = await api(env, 'GET', check)
    assert result == {'ok': True, 'state': 'available', 'target': {k: m[k] for k in client.TARGET},
                      'notes': '测试说明', 'prerelease': False}
    assert not any(p.endswith('core.asar') for p in repo.hits)
    assert (await api(env, 'POST', '/api/client/report', {}, 409))['error'] == 'feature_disabled'
    assert (await api(env, 'GET', '/api/client/core/current.json', status=404))['error'] == 'client_core_unavailable'
    assert (await api(env, 'GET', check.replace('dev=0', 'dev=2'), status=400))['error'] == 'invalid_client_build'
    first, second = await asyncio.gather(api(env, 'GET', path), api(env, 'GET', path))
    files = repo.assets['client-v1.0.0']
    assert first == second == {'ok': True, 'manifest': files['manifest.json'].decode(), 'signature': files['manifest.sig'].decode().strip(),
                               'core': base64.b64encode(files['core.asar']).decode()}
    assert sum(p.endswith('core.asar') for p in repo.hits) == 1
    repo.down = True
    assert await api(env, 'GET', path) == first


async def test_first_automatic_check_joins_discovery_and_retries_failed_lookup(tmp_path, repo):
    updates = client.ClientUpdates(tmp_path / 'release', lambda: False)
    query = {**INSTALLED, 'runtime': '1', 'dev': '0', 'check': '0'}
    latest = repo.publish('1.0.0')
    repo.down = True
    assert (await updates.update(query))['state'] == 'unavailable'
    assert updates.state()['error'] == 'github_unreachable'
    assert not updates.stale()
    old = updates.state()
    releases._write(updates.cache / 'state.json', dict(old, checkedAtMs=old['checkedAtMs'] - 301000))
    repo.down = False
    repo.hits.clear()
    async with updates._checking:
        calls = [asyncio.create_task(updates.update(query)) for _ in range(3)]
        await asyncio.sleep(0)
        assert not any(c.done() for c in calls)
    for result in await asyncio.gather(*calls):
        assert result['state'] == 'available' and result['target']['sha256'] == latest['sha256']
    assert sum('/matching-refs/' in p for p in repo.hits) == 1
    assert not any(p.endswith('core.asar') for p in repo.hits)


def installers(repo, version):
    tag = f'client-v{version}'
    files = {suffix: f'https://github.com/unit/obd/releases/download/{tag}/OBd-{version}-{suffix}'
             for suffix in client.INSTALLERS}
    repo.rows[tag]['assets'].extend({'name': url.split('/')[-1], 'browser_download_url': url} for url in files.values())
    return files


async def test_installers_follow_signed_runtime_without_servers_or_development_builds(env, repo, monkeypatch):
    monkeypatch.setattr(env.servers, 'servers_enabled', lambda: False)
    path = '/api/client/installers?check=1'
    async with aiohttp.ClientSession() as anonymous:
        async with anonymous.get(env.app.make_url(path)) as response:
            assert response.status == 401
    repo.local('9.0.0-dev.1')
    assert (await api(env, 'GET', path))['error'] == 'no_client_release'
    repo.publish('1.0.0')
    files = installers(repo, '1.0.0')
    assert (await api(env, 'GET', path))['files'] == files
    repo.publish('1.0.1', runtimeVersion='1.0.0')
    repo.publish('1.0.2', runtimeVersion='1.0.0')
    repo.publish('1.1.0-beta.1', prerelease=True)
    assert await api(env, 'GET', path) == {'ok': True, 'version': '1.0.2', 'runtimeVersion': '1.0.0', 'files': files}
    assert not any(p.endswith(('core.asar', '.exe', '.dmg', '.deb', '.rpm', '.AppImage')) for p in repo.hits)
    repo.rows['client-v1.0.0']['assets'][-1]['browser_download_url'] = 'https://other.invalid/installer'
    del files[client.INSTALLERS[-1]]
    assert (await api(env, 'GET', path))['files'] == files
    repo.rows['client-v1.0.0']['draft'] = True
    assert (await api(env, 'GET', path))['error'] == 'client_installers_unavailable'
    repo.down = True
    assert (await api(env, 'GET', path))['error'] == 'github_unreachable'


async def test_installers_reject_mismatched_runtime_or_untrusted_channel(tmp_path, repo):
    updates = client.ClientUpdates(tmp_path / 'release', lambda: False)
    repo.publish('1.0.0', runtimeHash='d' * 64)
    installers(repo, '1.0.0')
    repo.publish('1.0.1', runtimeVersion='1.0.0')
    assert (await updates.installers(force=True))['error'] == 'client_installers_unavailable'
    repo.publish('1.0.2-rc.1', prerelease=True)
    installers(repo, '1.0.2-rc.1')
    repo.publish('1.0.2', runtimeVersion='1.0.2-rc.1')
    assert (await updates.installers(force=True))['error'] == 'client_installers_unavailable'
    repo.publish('1.1.0')
    installers(repo, '1.1.0')
    repo.publish('1.1.1', runtimeVersion='1.1.0')
    repo.assets['client-v1.1.0']['manifest.json'] += b' '
    assert (await updates.installers(force=True))['error'] == 'client_installers_unavailable'


async def test_order_channel_runtime_and_refresh(tmp_path, repo):
    pre = False
    updates = client.ClientUpdates(tmp_path / 'release', lambda: pre)
    repo.publish('1.0.9')
    stable = repo.publish('1.0.10', runtimeVersion='1.0.9')
    repo.publish('1.0.11-beta.98')
    repo.publish('1.0.11-rc.1')
    repo.publish('1.0.11-dev.1000')
    repo.publish('1.0.12', prerelease=True, runtime=2)
    repo.rows['node-v9.0.0'] = None
    assert updates.stale()
    await updates.check(force=False)
    before = len(repo.hits)
    await updates.check(force=False)
    assert not updates.stale() and len(repo.hits) == before
    assert updates.offer(INSTALLED)['target']['version'] == '1.0.10'
    assert updates.offer(dict(INSTALLED, runtimeHash='d' * 64))['state'] == 'runtime'
    assert updates.offer(dict(INSTALLED, version='1.0.11'))['state'] == 'ahead'
    assert updates.offer(dict(INSTALLED, version='1.0.10'))['state'] == 'mismatch'
    assert updates.offer(dict(stable, dev=False))['state'] == 'current'
    pre = True
    assert updates.stale()
    await updates.check(force=False)
    assert updates.offer(INSTALLED)['state'] == 'runtime'
    repo.rows['client-v1.0.12']['draft'] = True
    await updates.check()
    assert updates.offer(INSTALLED)['target']['version'] == '1.0.11-rc.1'
    pre = False
    assert updates.offer(INSTALLED)['target'] is None  # do not serve yesterday's test channel
    state = await updates.check()
    releases._write(updates.cache / 'state.json', dict(state, checkedAtMs=state['checkedAtMs'] - 86400001))
    assert updates.stale()


async def test_transient_failure_withdrawal_restore_and_changed_bytes(tmp_path, repo):
    updates = client.ClientUpdates(tmp_path, lambda: False)
    old = repo.publish('1.0.0')
    latest = repo.publish('1.1.0')
    await updates.check()
    await updates.envelope(latest['sha256'])
    repo.down = True
    assert (await updates.check())['error'] == 'github_unreachable'
    assert updates.offer(INSTALLED)['target']['version'] == '1.1.0'
    repo.down = False
    del repo.rows['client-v1.1.0']  # both release and tag removed
    state = await updates.check()
    assert state['withdrawn'] == ['1.1.0'] and updates.offer(dict(latest, dev=False))['state'] == 'withdrawn'
    assert updates.offer(INSTALLED)['target']['sha256'] == old['sha256']
    assert not (tmp_path / (latest['sha256'] + '.asar')).exists()
    with pytest.raises(InstanceError, match='unavailable'):
        await updates.envelope(latest['sha256'])
    repo.publish('1.1.0', data=b'replaced')
    assert '1.1.0' in (await updates.check())['withdrawn']
    repo.publish('1.1.0')
    assert not (await updates.check())['withdrawn']
    assert updates.offer(dict(latest, dev=False))['state'] == 'current'


async def test_signed_development_pointer_is_separate(tmp_path, repo):
    updates = client.ClientUpdates(tmp_path / 'official', lambda: False)
    release = repo.publish('1.0.0')
    key = Ed25519PrivateKey.generate()
    local = repo.local(key=key)
    repo.publish('1.5.0', key=key)  # trusted for local dev, never for GitHub
    await updates.check()
    assert updates.offer(INSTALLED)['target']['sha256'] == release['sha256']
    assert updates.offer(dict(INSTALLED, dev=True))['target']['sha256'] == local['sha256']
    assert local['sha256'] not in json.dumps(updates.state())
    assert (await updates.envelope(local['sha256']))['core']
    assert not (updates.cache / (local['sha256'] + '.asar')).exists()
    (client.BIN / local['sha256'] / 'manifest.sig').write_bytes(b'bad')
    assert updates.offer(dict(INSTALLED, dev=True))['target']['sha256'] == release['sha256']
    repo.local('1.2.0', key)
    assert updates.offer(dict(INSTALLED, dev=True))['target']['sha256'] == release['sha256']
    (client.BIN / 'current.json').write_text('{"sha256":"../other"}')
    with pytest.raises(InstanceError, match='unavailable'):
        await updates.envelope(local['sha256'])


async def test_development_publisher_and_pending_receipts(tmp_path, repo):
    updates = client.ClientUpdates(tmp_path / 'official', lambda: False)
    stable = repo.publish('1.0.0')
    local = repo.local('1.1.0-dev.1')
    await updates.check()
    other = dict(INSTALLED, dev=True, devKeyId='2' * 64)
    assert updates.offer(other)['target']['version'] == stable['version']
    own = dict(other, devKeyId=local['keyId'])
    assert updates.offer(own)['target']['version'] == local['version']
    query = dict(own, dev='1', runtime='1', installer='win-x64.exe')
    assert (await updates.update(dict(query, devKeyId=other['devKeyId'])))['target']['version'] == stable['version']
    newer = repo.publish('1.2.0')
    await updates.check()
    assert updates.offer(own)['target']['version'] == newer['version']
    repo.rows['client-v1.2.0']['draft'] = True
    withdrawn = await updates.update(dict(query, check='1', pending='1.2.0'))
    assert withdrawn['pendingWithdrawn'] == '1.2.0'
    assert withdrawn['target']['version'] == local['version']
    again = await updates.update(dict(query, pending='1.0.0'))
    assert 'pendingWithdrawn' not in again
    with pytest.raises(InstanceError, match='invalid_client_build'):
        await updates.update(dict(query, devKeyId='invalid'))


async def test_legacy_development_install_does_not_silently_change_trust(tmp_path, repo):
    updates = client.ClientUpdates(tmp_path, lambda: False)
    factory = repo.publish('1.0.0')
    _publish_catalog(repo, factory)
    await updates.check()
    query = _runtime_query(dev=True)
    old = await updates.update(query)
    assert old['state'] == 'runtime' and 'installer' not in old
    assert 'installer' in await updates.update(dict(query, confirmPackage='1'))
    assert 'installer' in await updates.update(dict(query, dev='0'))


async def test_corrupt_or_oversized_assets_never_served(tmp_path, repo):
    updates = client.ClientUpdates(tmp_path, lambda: False)
    repo.publish('1.0.5', bytes=client.MAX_CORE + 1)
    repo.publish('1.0.4', runtime=True)
    repo.publish('1.0.3', runtimeVersion='1.0.4')
    repo.publish('1.0.2', keyId='a' * 64)
    repo.publish('1.0.1')
    repo.assets['client-v1.0.1']['manifest.json'] += b' '
    m = repo.publish('1.0.0')
    await updates.check()
    assert updates.offer(INSTALLED)['target']['version'] == '1.0.0'
    cache = tmp_path / f"{m['sha256']}.asar"
    cache.write_bytes(b'x' * m['bytes'])
    for delta in (0, 1, -1):
        repo.assets['client-v1.0.0']['core.asar'] = b'y' * (m['bytes'] + delta)
        with pytest.raises(InstanceError, match='download_failed'):
            await updates.envelope(m['sha256'])
    assert not list(tmp_path.glob('*.partial'))
    state = updates.state()
    state['release']['manifest'] += '\n'
    releases._write(tmp_path / 'state.json', state)
    assert updates.offer(INSTALLED)['target'] is None


async def test_installers_revalidate_restored_base_and_cache_only_matching_files(tmp_path, repo):
    updates = client.ClientUpdates(tmp_path, lambda: False)
    repo.publish('1.0.0')
    expected = installers(repo, '1.0.0')
    await updates.check()
    repo.publish('1.0.1', runtimeVersion='1.0.0')
    repo.rows['client-v1.0.0']['draft'] = True
    assert (await updates.installers(force=True))['error'] == 'client_installers_unavailable'
    assert '1.0.0' in updates.state()['withdrawn']
    repo.publish('1.0.0', data=b'changed')
    installers(repo, '1.0.0')
    assert (await updates.installers(force=True))['error'] == 'client_installers_unavailable'
    assert '1.0.0' in updates.state()['withdrawn']
    repo.publish('1.0.0')
    installers(repo, '1.0.0')
    repo.hits.clear()
    assert (await updates.installers(force=True))['files'] == expected
    assert '1.0.0' not in updates.state()['withdrawn']
    assert sum(p.endswith('/tags/client-v1.0.0') for p in repo.hits) == 1
    repo.hits.clear()
    assert (await updates.installers())['files'] == expected
    assert not repo.hits


async def test_installers_ignore_unrelated_history_and_retry_transient_failure(tmp_path, repo):
    updates = client.ClientUpdates(tmp_path, lambda: False)
    for i in range(7):
        repo.publish(f'1.0.{i}')
        await updates.check()
    repo.publish('1.0.7', runtimeVersion='1.0.6')
    files = installers(repo, '1.0.6')
    repo.hits.clear()
    assert (await updates.installers(force=True))['files'] == files
    assert len([p for p in repo.hits if '/releases/tags/' in p]) == 2
    repo.down = True
    query = {**INSTALLED, 'runtime': '1', 'dev': '0', 'check': '1'}
    result = await updates.update(query)
    assert result['target']['version'] == '1.0.7' and result['retryAfterSeconds'] == 300


async def test_retry_hint_only_on_failed_discovery(tmp_path, repo):
    updates = client.ClientUpdates(tmp_path, lambda: False)
    query = {**INSTALLED, 'runtime': '1', 'dev': '0'}
    repo.down = True
    assert (await updates.update(query)).get('retryAfterSeconds') == 300
    repo.down = False
    empty = await updates.update(dict(query, check='1'))
    assert empty['state'] == 'unavailable' and 'retryAfterSeconds' not in empty


def _catalog(key, factory, suffixes=client.INSTALLERS, *, patch=None):
    files = {s: (s.encode() * ((1 << 20) // len(s) + 1)) for s in suffixes}
    data = dict(schema=1, kind='openbear-installers', version=factory['version'], runtime=factory['runtime'],
                runtimeHash=factory['runtimeHash'], coreSha256=factory['sha256'], keyId=hashlib.sha256(public(key)).hexdigest(),
                files={s: {'bytes': len(b), 'sha256': hashlib.sha256(b).hexdigest()} for s, b in files.items()})
    if patch:
        patch(data)
    raw = (json.dumps(data, indent=2) + '\n').encode()
    return files, {'installers.json': raw, 'installers.sig': base64.b64encode(key.sign(raw)) + b'\n'}


def _publish_catalog(repo, factory, **options):
    v = factory['version']
    tag = f'client-v{v}'
    files, index = _catalog(repo.key, factory, **options)
    installers(repo, v)
    repo.rows[tag]['assets'].extend({'name': name, 'browser_download_url': f'https://github.com/unit/obd/releases/download/{tag}/{name}'}
                                    for name in index)
    repo.assets[tag].update(index)
    repo.assets[tag].update({f'OBd-{v}-{suffix}': data for suffix, data in files.items()})
    return files


def _runtime_query(suffix='win-x64.exe', dev=False):
    return dict(INSTALLED, runtime='1', runtimeHash='d' * 64, dev=str(int(dev)), installer=suffix)


def _installer_url(target, body, suffix='win-x64.exe', dev=False):
    return ('/api/client/installer/' + hashlib.sha256(body).hexdigest() + '?' +
            urlencode(dict(target=target['sha256'], installer=suffix, dev=int(dev))))


async def test_signed_installer_owner_stream_and_current_target(env, repo, monkeypatch):
    monkeypatch.setattr(env.servers, 'servers_enabled', lambda: False)
    factory = repo.publish('1.2.0')
    files = _publish_catalog(repo, factory)
    target = repo.publish('1.2.2', runtimeVersion='1.2.0')
    data = files['win-x64.exe']
    path = _installer_url(target, data)
    check = '/api/client/update?' + urlencode(_runtime_query())
    result = await api(env, 'GET', check)
    assets = repo.assets['client-v1.2.0']
    assert result['state'] == 'runtime' and result['target']['version'] == '1.2.2'
    assert result['installer'] == {'manifest': assets['installers.json'].decode(), 'signature': assets['installers.sig'].decode().strip()}
    assert 'installer' not in await api(env, 'GET', check.replace('win-x64.exe', 'none'))
    assert 'installer' not in await api(env, 'GET', check.replace('d' * 64, INSTALLED['runtimeHash']))
    # The factory must be an upgrade too. Never offer an automatic downgrade
    # just because a more recent ASAR references that older runtime.
    assert 'installer' not in await api(env, 'GET', check.replace('0.9.0', '1.2.1'))
    assert 'installer' not in await api(env, 'GET', check.replace('d' * 64, INSTALLED['runtimeHash']).replace('runtime=1', 'runtime=2'))
    with monkeypatch.context() as patch:
        patch.setattr(env.server.config.telegram, 'whitelist_ids', [999])
        assert (await api(env, 'GET', path, status=403))['error'] == 'owner_required'
    async with aiohttp.ClientSession() as anonymous:
        async with anonymous.get(env.app.make_url(path)) as response:
            assert response.status == 401
    for wrong in (_installer_url(factory, data), _installer_url(target, data, 'mac-arm64.dmg'), _installer_url(target, data[:-1])):
        assert (await api(env, 'GET', wrong, status=404))['error'] == 'client_installer_unavailable'
    for extra in ('&url=https://other.invalid/', '&dev=1', '&target=bad'):
        await api(env, 'GET', path + extra, status=400)
    assert not any(p.endswith(client.INSTALLERS) for p in repo.hits)

    async def fetch():
        async with env.app.get(path, cookies=env.cookies, headers={**env.origin, 'Accept-Encoding': 'gzip, br', 'Range': 'bytes=0-9'},
                               allow_redirects=False, auto_decompress=False) as response:
            assert response.status == 200 and response.content_length == len(data)
            assert 'Content-Encoding' not in response.headers and 'no-store' in response.headers['Cache-Control']
            assert await response.read() == data

    await asyncio.gather(fetch(), fetch())
    async with env.app.get(path, cookies=env.cookies, headers={**env.origin, 'Range': 'bytes=128-',
            'If-Range': '"' + hashlib.sha256(data).hexdigest() + '"'}, auto_decompress=False) as response:
        assert response.status == 206
        assert response.headers['Content-Range'] == f'bytes 128-{len(data)-1}/{len(data)}'
        assert await response.read() == data[128:]
    assert sum(p.endswith('win-x64.exe') for p in repo.hits) == 1
    updates = env.servers.client_updates
    cached, = updates.cache.rglob('*.bin')
    cached.write_bytes(b'!' + data[1:])
    await fetch()
    assert sum(p.endswith('win-x64.exe') for p in repo.hits) == 2
    state = updates.state()
    state['installerIndex']['manifest'] += ' '
    releases._write(updates.cache / 'state.json', state)
    assert 'installer' not in await api(env, 'GET', check)
    await api(env, 'GET', path, status=404)
    newer = repo.publish('1.2.3', runtimeVersion='1.2.0')
    await env.servers.client_updates.check()
    await api(env, 'GET', path, status=404)
    repo.rows['client-v1.2.0']['draft'] = True
    await env.servers.client_updates.check()
    assert 'installer' not in await api(env, 'GET', check)
    await api(env, 'GET', _installer_url(newer, data), status=404)
    assert not list(env.servers.client_updates.cache.rglob('*.bin'))


async def test_signed_installer_strict_factory_and_old_manual_download(tmp_path, repo):
    updates = client.ClientUpdates(tmp_path, lambda: False)
    factory = repo.publish('1.0.0')
    files = installers(repo, '1.0.0')
    query = dict(_runtime_query(), check='1')
    old = await updates.update(query)
    assert old['state'] == 'runtime' and 'installer' not in old and 'retryAfterSeconds' not in old
    _publish_catalog(repo, factory)
    assert 'installer' in await updates.update(query)
    tag = 'client-v1.0.0'
    assets = repo.assets[tag]
    # A valid signature on a different base, a partial public set or an invalid
    # platform entry must not authorize *any* auto-install from the index.
    for patch in (lambda m: m.update(version='1.0.1'), lambda m: m.update(runtime=True), lambda m: m.update(extra=0),
                  lambda m: m.update(kind='core'), lambda m: m.update(keyId='0' * 64), lambda m: m.update(runtimeHash='a' * 64),
                  lambda m: m.update(coreSha256='b' * 64), lambda m: m['files'].pop('linux-arm64.deb'),
                  lambda m: m['files'].update({'../setup': m['files']['mac-arm64.dmg']}),
                  lambda m: m['files']['mac-arm64.dmg'].update(bytes=(1 << 20) - 1),
                  lambda m: m['files']['mac-arm64.dmg'].update(bytes=(512 << 20) + 1),
                  lambda m: m['files']['mac-arm64.dmg'].update(sha256='A' * 64),
                  lambda m: m['files']['mac-arm64.dmg'].update(url='https://other.invalid/')):
        assets.update(_catalog(repo.key, factory, patch=patch)[1])
        assert 'installer' not in await updates.update(query)
    dev = Ed25519PrivateKey.generate()
    repo.local(key=dev)
    assets.update(_catalog(dev, factory)[1])
    assert 'installer' not in await updates.update(query)
    assets.update(_catalog(repo.key, factory)[1])
    original = assets['installers.json']
    for raw in (original.replace(b'{', b'{"schema":1,', 1), original + b' ' * 8192):
        assets.update({'installers.json': raw, 'installers.sig': base64.b64encode(repo.key.sign(raw))})
        assert 'installer' not in await updates.update(query)
    assets.update(_catalog(repo.key, factory)[1])
    assets['installers.json'] += b'\n'
    assert 'installer' not in await updates.update(query)
    assert (await updates.installers())['files'] == files
    assets.update(_catalog(repo.key, factory)[1])
    repo.rows[tag]['assets'][-1]['browser_download_url'] = 'https://other.invalid/installers.sig'
    assert 'installer' not in await updates.update(query)
    assert not any(p.endswith(client.INSTALLERS) for p in repo.hits)


async def test_signed_installer_local_partial_and_core_only_pointer(env, repo):
    key = Ed25519PrivateKey.generate()
    factory = repo.local('1.1.0-dev.8', key)
    suffix, platform = 'linux-aarch64.rpm', 'linux-arm64'
    data, index = _catalog(key, factory, [suffix])
    source = client.BIN / factory['sha256']
    for name, content in index.items():
        (source / name).write_bytes(content)
    package_file = client.BIN.parent / 'dist' / platform / f"OBd-{factory['version']}-{suffix}"
    package_file.parent.mkdir(parents=True)
    package_file.write_bytes(data[suffix])
    updates = env.servers.client_updates
    query = _runtime_query(suffix, dev=True)
    full = await updates.update(query)
    assert full['installer']['manifest'] == index['installers.json'].decode()
    assert 'installer' not in await updates.update(dict(query, installer='linux-x86_64.rpm'))
    target = repo.local('1.1.0-dev.10', key, runtimeVersion=factory['version'])
    assert 'installer' not in await updates.update(query)
    pointer = client.BIN / 'runtime' / f"{factory['runtimeHash']}.json"
    pointer.parent.mkdir()
    pointer.write_text(json.dumps({'sha256': factory['sha256']}))
    answer = await updates.update(query)
    assert answer['installer'] == full['installer'] and answer['target']['sha256'] == target['sha256']
    assert not repo.hits
    path = _installer_url(target, data[suffix], suffix, dev=True)
    async with env.app.get(path, cookies=env.cookies, headers=env.origin) as response:
        assert response.status == 200 and await response.read() == data[suffix]
    await api(env, 'GET', path.replace('dev=1', 'dev=0'), status=404)
    assert (await updates.installers())['error'] == 'no_client_release'
    assert factory['sha256'] not in json.dumps(updates.state())
    package_file.write_bytes(b'!' + data[suffix][1:])
    assert 'installer' not in await updates.update(query)
    await api(env, 'GET', path, status=502)
    package_file.write_bytes(data[suffix])
    (source / 'manifest.sig').write_bytes(b'bad')
    assert 'installer' not in await updates.update(query)
    await api(env, 'GET', path, status=404)


async def test_desktop_development_downloads_are_separate_and_pinned(env, repo, monkeypatch):
    monkeypatch.setattr(env.servers, 'servers_enabled', lambda: False)
    key = Ed25519PrivateKey.generate()
    headers = {**env.origin, 'X-OpenBear-Development-Key': hashlib.sha256(public(key)).hexdigest()}
    path = '/api/client/development'

    async def catalog():
        async with env.app.get(path, cookies=env.cookies, headers=headers) as response:
            assert response.status == 200
            return await response.json()

    async with aiohttp.ClientSession() as anonymous:
        async with anonymous.get(env.app.make_url(path), headers=headers) as response:
            assert response.status == 401
    await api(env, 'GET', path, status=403)
    assert (await catalog())['error'] == 'no_development_build'
    factory = repo.local('1.1.0-dev.8', key)
    target = repo.local('1.1.0-dev.9', key, runtimeVersion=factory['version'])
    sha = target['sha256']
    folder = client.BIN / sha
    expected = {'ok': True, 'version': target['version'], 'runtimeVersion': factory['version'], 'sha256': sha, 'files': []}
    assert await catalog() == expected  # ASAR is useful even without a local factory installer.
    pointer = client.BIN / 'runtime' / f"{factory['runtimeHash']}.json"
    pointer.parent.mkdir()
    pointer.write_text(json.dumps({'sha256': factory['sha256']}))
    data, index = _catalog(key, factory)
    for name, content in index.items():
        (client.BIN / factory['sha256'] / name).write_bytes(content)
    packages = {}
    for suffix, content in data.items():
        file = client.BIN.parent / 'dist' / client.PLATFORMS[suffix] / f"OBd-{factory['version']}-{suffix}"
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(content)
        packages[suffix] = file
    assert await catalog() == dict(expected, files=list(data))
    assert not repo.hits
    repo.publish('2.0.0')
    public_files = installers(repo, '2.0.0')
    assert (await api(env, 'GET', '/api/client/installers?check=1'))['files'] == public_files
    assert await catalog() == dict(expected, files=list(data))
    assert sha not in json.dumps(env.servers.client_updates.state())
    base = f'{path}/{sha}/'
    cores = {k: folder / k for k in ('core.asar', 'manifest.json', 'manifest.sig')}
    for name, file in (packages | cores).items():
        async with env.app.get(base + name, cookies=env.cookies, headers=headers) as response:
            assert response.status == 200 and response.content_disposition.filename == file.name
            assert response.content_type == 'application/octet-stream' and 'no-store' in response.headers['Cache-Control']
            assert await response.read() == file.read_bytes()
    await api(env, 'GET', base + 'core.asar', status=403)
    async with aiohttp.ClientSession() as anonymous:
        async with anonymous.get(env.app.make_url(base + 'core.asar'), headers=headers) as response:
            assert response.status == 401
    other = {**headers, 'X-OpenBear-Development-Key': '0' * 64}
    async with env.app.get(path, cookies=env.cookies, headers=other) as response:
        assert (await response.json())['error'] == 'no_development_build'

    async def unavailable(name, request_headers=headers):
        async with env.app.get(base + name, cookies=env.cookies, headers=request_headers) as response:
            assert response.status == 404 and 'Content-Disposition' not in response.headers

    await unavailable('core.asar', other)
    await unavailable('development.pub')
    suffix = 'win-x64.exe'
    packages[suffix].write_bytes(b'?' + data[suffix][1:])
    assert (await catalog())['files'] == list(data)[1:]
    await unavailable(suffix)
    (folder / 'core.asar').write_bytes(b'x' * target['bytes'])
    assert (await catalog())['error'] == 'no_development_build'
    await unavailable('core.asar')
    repo.local(target['version'], key, runtimeVersion=factory['version'])
    repo.local('1.1.0-dev.10', key)
    await unavailable('manifest.json')
    await unavailable('mac-arm64.dmg')


async def test_signed_installer_transient_retry_and_body_integrity(env, repo, monkeypatch):
    factory = repo.publish('1.0.0')
    data = _publish_catalog(repo, factory)['win-x64.exe']
    path = _installer_url(factory, data)
    handle = repo.handle
    failed = 'installers.sig'

    def maybe_down(req):
        return httpx.Response(503) if req.url.path.endswith(failed) else handle(req)

    monkeypatch.setattr(repo, 'handle', maybe_down)
    updates = env.servers.client_updates
    result = await updates.update(_runtime_query())
    assert result['state'] == 'runtime' and 'installer' not in result and result['retryAfterSeconds'] == 300
    async with env.app.get(path, cookies=env.cookies, headers=env.origin) as unavailable:
        assert unavailable.status == 503 and unavailable.headers['Retry-After'] == '300'
    assert 'win-x64.exe' in (await updates.installers())['files']
    failed = 'win-x64.exe'
    state = updates.state()
    releases._write(updates.cache / 'state.json', dict(state, checkedAtMs=state['checkedAtMs'] - 301000))
    assert 'installer' in await updates.update(_runtime_query())
    await api(env, 'GET', path, status=502)
    failed = 'unused'
    assets = repo.assets['client-v1.0.0']
    for invalid in (data[:-1], data + b'!', b'!' + data[1:]):
        assets['OBd-1.0.0-win-x64.exe'] = invalid
        assert (await api(env, 'GET', path, status=502))['error'] == 'client_installer_download_failed'
    assert not list(updates.cache.rglob('*.partial'))
    assert not any(p.stat().st_size >= 1 << 20 for p in updates.cache.rglob('*') if p.is_file())


async def test_signed_installer_redirect_partial_cache_and_withdrawal_during_download(env, repo, monkeypatch):
    factory = repo.publish('1.0.0')
    data = _publish_catalog(repo, factory)['win-x64.exe']
    updates = env.servers.client_updates
    assert 'installer' in await updates.update(_runtime_query())
    path = _installer_url(factory, data)
    origin = repo.handle
    started, resume = asyncio.Event(), asyncio.Event()

    class Chunks(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield data[:300000]
            started.set()
            await resume.wait()
            yield data[300000:]

    def transport(req):
        if req.url.path.endswith('win-x64.exe'):
            return httpx.Response(302, headers={'Location': destination, 'Set-Cookie': 'fixture=1'})
        if req.url.path == '/installer':
            assert req.url.scheme == 'https' and req.url.host == 'release-assets.githubusercontent.com'
            assert not any(h in req.headers for h in ('Authorization', 'Cookie'))
            return httpx.Response(200, stream=Chunks())
        return origin(req)

    monkeypatch.setattr(repo, 'handle', transport)
    for destination in ('http://release-assets.githubusercontent.com/installer', 'https://other.invalid/installer'):
        await api(env, 'GET', path, status=502)
    destination = 'https://release-assets.githubusercontent.com/installer'
    stream = asyncio.create_task(api(env, 'GET', path, status=404))
    try:
        await asyncio.wait_for(started.wait(), 5)
        assert not stream.done()  # wait for verification before sending headers
        repo.rows['client-v1.0.0']['draft'] = True
        await updates.check()
    finally:
        resume.set()
    assert (await stream)['error'] == 'client_installer_unavailable'
    assert not list(updates.cache.rglob('*.partial')) and not list(updates.cache.rglob('*.bin'))


async def test_legacy_bridge_only_when_installer_parameter_absent(tmp_path, repo, monkeypatch):
    key = Ed25519PrivateKey.generate()
    middle = repo.local('1.1.0-dev.3', key)
    bridge = client._local()
    latest = repo.local('1.1.0-dev.4', key, runtimeHash='f' * 64)
    updates = client.ClientUpdates(tmp_path / 'cache', lambda: False)
    calls = []

    def bridge_for(installed, selected):
        calls.append((installed['version'], selected['target']['sha256']))
        return bridge

    def bridge_record(sha, selected):
        if selected['target'] == {k: latest[k] for k in client.TARGET} and sha == middle['sha256']:
            return bridge

    monkeypatch.setitem(sys.modules, 'app.update.client_bridge', SimpleNamespace(bridge_for=bridge_for, bridge_record=bridge_record))
    query = dict(INSTALLED, version='0.9.0-dev.1', runtime='1', dev='1')
    for suffix in ('none', 'win-x64.exe'):
        result = await updates.update(dict(query, installer=suffix))
        assert result['state'] == 'runtime' and result['target']['sha256'] == latest['sha256']
    assert not calls
    result = await updates.update(query)
    assert calls == [(query['version'], latest['sha256'])]
    assert result['state'] == 'available' and result['target']['sha256'] == middle['sha256']
    assert (await updates.envelope(middle['sha256']))['manifest'] == bridge['manifest']
    assert updates.offer(dict(INSTALLED, dev=True))['state'] == 'runtime'


def test_build_rejects_runtime_above_receiver_limit_before_signing(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from scripts import build_client

    source = tmp_path / 'client'
    source.mkdir()
    (source / 'RUNTIME_VERSION').write_text(str(2**31))
    monkeypatch.setattr(build_client, 'ROOT', tmp_path)
    monkeypatch.setattr(build_client, 'read_version', lambda root: '1.0.0-dev.4')
    monkeypatch.setattr(build_client, 'runtime_hash', lambda root: 'c' * 64)
    monkeypatch.setattr(build_client.subprocess, 'run', lambda *args, **kwargs: None)
    monkeypatch.setattr(build_client, 'signing_key', lambda release: pytest.fail('reached signer with invalid runtime'))
    assert client.valid_build(dict(INSTALLED, runtime=2**31 - 1))
    assert not client.valid_build(dict(INSTALLED, runtime=2**31))
    with pytest.raises(ValueError, match='runtime generation'):
        build_client.build(SimpleNamespace(release=False, output=None, runtime_version=None, runtime=True))
