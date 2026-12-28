"""Node builds from GitHub Releases when this checkout has none of its own."""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import subprocess
import threading
from types import SimpleNamespace
from urllib.parse import urlsplit

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer

from app.instances.contracts import InstanceError
from app.instances.servers import LOCAL
from app.servers import install as installer
from app.servers import releases
from tests.test_servers import api, env, shipped  # noqa: F401
from tests.test_webhooks_backend import env as base_env  # noqa: F401

NAME = 'openbear-node-linux-amd64'


FEATURES = list(releases.REQUIRED_FEATURES)


def _build(version, protocol=1, data=None, *, features=FEATURES, protocol_min=None):
    data = data or f'node {version}'.encode()
    manifest = {'schema': 1, 'version': version, 'protocol': protocol, 'toolchain': 'go version go1.25 linux/amd64',
                'binaries': {NAME: {'sha256': hashlib.sha256(data).hexdigest(), 'bytes': len(data)}}}
    if features is not None:
        manifest['features'] = features
    if protocol_min is not None:
        manifest['protocolMin'] = protocol_min
    return manifest, data


@pytest.fixture
async def github(tmp_path, monkeypatch):
    """A stand-in for the repository's tag list, releases by tag and asset downloads."""
    files, rows, hits, overrides, pages = {}, {}, [], {}, []

    def release(tag, manifest, data, **flags):
        prefix = f'/assets/{tag}'
        files[f'{prefix}/manifest.json'] = json.dumps(manifest).encode()
        files[f'{prefix}/{NAME}'] = data
        rows[tag] = {'tag_name': tag, 'draft': flags.get('draft', False), 'prerelease': flags.get('prerelease', False),
                     'assets': [{'name': n, 'browser_download_url': f'{base}{prefix}/{n}'} for n in ('manifest.json', NAME)]}

    def tag(name):
        """A tag with no release behind it (never made, or deleted: withdrawn)."""
        rows[name] = None

    def withdraw(name):
        rows[name] = None

    async def refs(request):
        if 'refs' in overrides:
            return web.json_response(overrides['refs'])
        page, per = int(request.query.get('page', 1)), int(request.query.get('per_page', 30))
        pages.append(page)
        names = [n for n in rows if n.startswith(request.match_info['prefix'])]
        return web.json_response([{'ref': f'refs/tags/{n}'} for n in names[(page - 1) * per:page * per]])

    async def by_tag(request):
        row = rows.get(request.match_info['tag'])
        # GitHub answers 404 for a draft too.
        return web.json_response(row) if row and not row['draft'] else web.json_response({'message': 'Not Found'}, status=404)

    async def asset(request):
        hits.append(request.path)
        if request.path in files and overrides.get('trickle') and request.path.endswith(NAME):
            response = web.StreamResponse()
            await response.prepare(request)
            for byte in files[request.path]:
                await response.write(bytes([byte]))
                await asyncio.sleep(0.2)
            return response
        return web.Response(body=files[request.path]) if request.path in files else web.Response(status=404)

    app = web.Application()
    app.router.add_get('/repos/o/r/git/matching-refs/tags/{prefix}', refs)
    app.router.add_get('/repos/o/r/releases/tags/{tag}', by_tag)
    app.router.add_get('/assets/{tag}/{name}', asset)
    server = TestServer(app)
    await server.start_server()
    base = str(server.make_url('')).rstrip('/')
    monkeypatch.setattr(releases, 'ALLOW_PLAIN_HTTP', True)
    monkeypatch.setattr(releases, '_api', lambda: f'{base}/repos/o/r')
    monkeypatch.setattr(installer, 'BIN', tmp_path / 'no-local-build')
    releases.configure(tmp_path / 'node-bin')
    try:
        yield type('GitHub', (), {'release': staticmethod(release), 'tag': staticmethod(tag), 'withdraw': staticmethod(withdraw), 'hits': hits,
                                  'files': files, 'overrides': overrides, 'pages': pages, 'rows': rows})
    finally:
        await server.close()
        releases.configure(None)


def test_versions_compare_numerically_and_development_builds_are_oldest():
    assert releases.newer('1.0.0', '0.13.1') and releases.newer('1.0.10', '1.0.9') and releases.newer('1.0.0', 'dev')
    assert not releases.newer('1.0.0', '1.0.0') and not releases.newer('0.9.0', '1.0.0') and not releases.newer('', '1.0.0')
    # One ordering for every comparison: release > rc > beta > dev of the same X.Y.Z.
    assert releases.newer('1.1.0', '1.1.0-rc.2') and releases.newer('1.1.0-rc.1', '1.1.0-beta.9') and releases.newer('1.1.0-beta.1', '1.1.0-dev.30')


async def test_check_takes_the_newest_release_for_this_protocol(github):
    github.release('v0.13.1', *_build('0.13.1'))  # a controller release: not a node tag
    github.release('node-v1.0.0', *_build('1.0.0'))
    github.release('node-v1.0.1', *_build('1.0.1'))
    github.release('node-v1.1.0', *_build('1.1.0', protocol=2, protocol_min=2))  # needs a newer controller
    github.release('node-v1.2.0', *_build('1.2.0'), draft=True)
    github.release('node-v1.3.0', *_build('1.3.0'), prerelease=True)  # marked pre-release on GitHub
    github.release('node-v1.4.0-rc.1', *_build('1.4.0-rc.1'))  # a test version
    result = await releases.check()
    assert result['ok'] and result['latest'] == '1.0.1' and result['incompatible'] == '1.1.0', result
    assert result['prerelease'] is False and '1.2.0' in result['withdrawn']
    built = installer.manifest()
    assert built['source'] == 'github' and built['version'] == '1.0.1' and NAME in built['binaries']
    # Only the manifest is fetched; binaries wait until a node needs one.
    assert not any(hit.endswith(NAME) for hit in github.hits)
    assert installer.binary(NAME) is None


async def test_a_release_speaking_a_wider_protocol_range_is_taken(github):
    github.release('node-v2.0.0', *_build('2.0.0', protocol=2, protocol_min=1))
    result = await releases.check()
    assert result['latest'] == '2.0.0' and not result['incompatible']


async def test_a_release_without_a_needed_feature_is_passed_over(github):
    github.release('node-v1.0.0', *_build('1.0.0'))
    github.release('node-v1.1.0', *_build('1.1.0', features=[f for f in FEATURES if f != 'net']))
    github.release('node-v1.2.0', *_build('1.2.0', features=None))  # does not say: not taken from GitHub
    result = await releases.check()
    assert result['latest'] == '1.0.0' and result['lacking'] == '1.2.0', result
    assert releases.problem(_build('1.1.0', features=['jobs'])[0]) == 'features'
    assert releases.problem(_build('1.2.0', features=None)[0], local=True) == ''


async def test_test_versions_only_with_prereleases_on(github):
    github.release('node-v1.0.0', *_build('1.0.0'))
    github.release('node-v1.1.0-beta.1', *_build('1.1.0-beta.1'))
    github.release('node-v1.1.0-rc.1', *_build('1.1.0-rc.1'), prerelease=True)
    assert (await releases.check())['latest'] == '1.0.0'
    taking = [True]
    releases.configure(releases._cache, prerelease=lambda: taking[0])
    assert releases.stale()  # the setting changed since the last check
    result = await releases.check()
    assert result['latest'] == '1.1.0-rc.1' and result['prerelease'] is True and installer.manifest()['version'] == '1.1.0-rc.1'
    assert not releases.stale()
    # Turning it off stops using the test version at once, before the next check picks a release.
    taking[0] = False
    assert installer.manifest() == {} and releases.stale()
    assert (await releases.check())['latest'] == '1.0.0' and installer.manifest()['version'] == '1.0.0'


async def test_switching_test_versions_checks_again_at_once_with_one_shared_check(github):
    """Turning 接收测试版 off drops a cached test version; the check that follows the switch
    picks the release right away, and every caller that notices the switch shares it."""
    github.release('node-v1.0.0', *_build('1.0.0'))
    github.release('node-v1.1.0-rc.1', *_build('1.1.0-rc.1'))
    taking = [True]
    releases.configure(releases._cache, prerelease=lambda: taking[0])
    assert not releases.switched() and await releases.follow_switch()  # never checked: not a switch, nothing to do
    assert (await releases.check())['latest'] == '1.1.0-rc.1'
    assert not releases.switched()
    taking[0] = False
    assert releases.switched() and installer.manifest() == {}
    before = len(github.pages)
    done = await asyncio.gather(*(releases.follow_switch() for _ in range(3)))
    assert done == [True, True, True] and len(github.pages) == before + 1  # one check for all three
    assert installer.manifest()['version'] == '1.0.0' and releases.state()['prerelease'] is False
    # And back on: the test version again, without waiting for the daily check.
    taking[0] = True
    assert await releases.follow_switch() and installer.manifest()['version'] == '1.1.0-rc.1'


async def test_a_caller_waits_only_so_long_and_the_check_goes_on(github, monkeypatch):
    github.release('node-v1.0.0', *_build('1.0.0'))
    taking = [False]
    releases.configure(releases._cache, prerelease=lambda: taking[0])
    await releases.check()
    real, gate = releases._tags, asyncio.Event()

    async def slow(http, base):
        await gate.wait()
        return await real(http, base)
    monkeypatch.setattr(releases, '_tags', slow)
    taking[0] = True
    assert await releases.follow_switch(0.05) is False  # still checking: the caller goes on with what it has
    gate.set()
    assert await releases.follow_switch() is True and releases.state()['prerelease'] is True


async def test_the_loop_follows_a_switch_within_seconds(github, monkeypatch):
    github.release('node-v1.0.0', *_build('1.0.0'))
    github.release('node-v1.1.0-beta.1', *_build('1.1.0-beta.1'))
    taking = [False]
    releases.configure(releases._cache, prerelease=lambda: taking[0])
    monkeypatch.setattr(releases, 'SWITCH_POLL', 0.05)
    task = asyncio.create_task(releases.loop())
    try:
        for _ in range(100):
            if releases.state():
                break
            await asyncio.sleep(0.05)
        assert releases.state()['latest'] == '1.0.0'
        taking[0] = True  # well inside the loop's 60 s pause
        for _ in range(100):
            if releases.state().get('latest') == '1.1.0-beta.1':
                break
            await asyncio.sleep(0.05)
        assert releases.state()['latest'] == '1.1.0-beta.1' and installer.manifest()['version'] == '1.1.0-beta.1'
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task


async def test_the_tag_list_is_paged_through(github):
    """Node releases are found by their tags, never pushed out by a long list of controller releases."""
    for n in range(1, 131):
        github.tag(f'node-v0.0.{n}')  # tags without releases
    github.release('node-v0.1.0', *_build('0.1.0'))  # the 131st tag: on the second page
    result = await releases.check()
    assert result['latest'] == '0.1.0' and github.pages == [1, 2], result


async def test_a_withdrawn_release_is_no_longer_used(github, monkeypatch):
    github.release('node-v1.0.0', *_build('1.0.0'))
    github.release('node-v1.0.1', *_build('1.0.1'))
    assert (await releases.check())['latest'] == '1.0.1'
    github.withdraw('node-v1.0.1')  # the release is deleted; its tag stays
    result = await releases.check()
    assert result['latest'] == '1.0.0' and result['withdrawn'] == ['1.0.1']
    assert installer.manifest()['version'] == '1.0.0' and releases.withdrawn() == {'1.0.1'}
    assert not releases.cache_dir('1.0.1').exists()
    # A check that cannot reach GitHub keeps what the last one found.
    monkeypatch.setattr(releases, '_api', lambda: 'http://127.0.0.1:9/repos/o/r')
    failed = await releases.check()
    assert failed['error'] == 'github_unreachable' and failed['latest'] == '1.0.0' and failed['withdrawn'] == ['1.0.1']


async def test_a_binary_is_downloaded_once_and_checked(github):
    manifest, data = _build('1.0.0')
    github.release('node-v1.0.0', manifest, data)
    await releases.check()
    path = await installer.fetch_binary(NAME)
    assert path and path.read_bytes() == data and installer.binary(NAME) == path
    assert await installer.fetch_binary(NAME) == path
    assert sum(hit.endswith(NAME) for hit in github.hits) == 1
    assert await installer.fetch_binary('openbear-node-darwin-arm64') is None  # not in this release


async def test_a_binary_that_fails_its_checksum_is_not_kept(github):
    manifest, data = _build('1.0.0')
    github.release('node-v1.0.0', manifest, data)
    github.files[f'/assets/node-v1.0.0/{NAME}'] = data[:-1] + b'!'
    await releases.check()
    assert await installer.fetch_binary(NAME) is None
    assert not any(releases.cache_dir('1.0.0').glob(NAME + '*'))


async def test_a_download_that_trickles_is_cut_off(github, monkeypatch):
    manifest, data = _build('1.0.0')
    github.release('node-v1.0.0', manifest, data)
    await releases.check()
    github.overrides['trickle'] = True
    monkeypatch.setattr(releases, 'DOWNLOAD_DEADLINE', 0.5)
    assert await installer.fetch_binary(NAME) is None
    assert not any(releases.cache_dir('1.0.0').glob(NAME + '*'))


async def test_an_unexpected_listing_is_reported_not_raised(github):
    for listing in ({'message': 'API rate limit exceeded'}, ['x', {'ref': 'refs/tags/node-v1.0.0'}, {'ref': 5}]):
        github.overrides['refs'] = listing
        result = await releases.check()
        assert not result['ok'] and result['error'] == 'no_compatible_node_release', result


async def test_the_daily_check_survives_a_failing_check(github, monkeypatch):
    calls, sleeps = [], []

    async def failing():
        calls.append(1)
        raise OSError('disk full')

    async def sleep(seconds):
        sleeps.append(seconds)
        if len(sleeps) == 2:
            raise asyncio.CancelledError
    monkeypatch.setattr(releases, 'check', failing)
    monkeypatch.setattr(releases, 'asyncio', SimpleNamespace(sleep=sleep))
    with pytest.raises(asyncio.CancelledError):
        await releases.loop()
    assert len(calls) == 2 and sleeps == [3600, 3600]


async def test_a_local_build_wins_over_releases_unless_it_is_older(github, tmp_path, monkeypatch):
    github.release('node-v2.0.0', *_build('2.0.0'))
    await releases.check()
    local = tmp_path / 'local-build'
    local.mkdir()
    manifest, data = _build('2.1.0-dev.1')
    (local / 'manifest.json').write_text(json.dumps(manifest))
    (local / NAME).write_bytes(data)
    monkeypatch.setattr(installer, 'BIN', local)
    assert installer.manifest()['source'] == 'local' and installer.binary(NAME) == local / NAME
    # The same version as the release still counts as the development checkout's own.
    (local / 'manifest.json').write_text(json.dumps(_build('2.0.0')[0]))
    assert installer.manifest()['source'] == 'local' and installer.local_problem() == ''
    # A development build without a features list still counts: older build scripts did not write one.
    (local / 'manifest.json').write_text(json.dumps(_build('2.1.0-dev.3', features=None)[0]))
    assert installer.manifest()['version'] == '2.1.0-dev.3' and installer.local_problem() == ''
    # A build left from before the release gives way to it: 1.1.0-dev.23 is older than 2.0.0.
    (local / 'manifest.json').write_text(json.dumps(_build('1.1.0-dev.23')[0]))
    assert installer.local_problem() == 'older'
    assert installer.manifest()['source'] == 'github' and installer.manifest()['version'] == '2.0.0'
    assert installer.binary(NAME) is None  # the release binary is fetched on first use, never the stale local one


@pytest.mark.parametrize('local_build, reason', [
    (dict(protocol=2, protocol_min=2), 'protocol'),
    (dict(features=['fs.edit', 'jobs']), 'features'),
])
async def test_a_local_build_this_controller_cannot_use_gives_way_to_the_release(github, tmp_path, monkeypatch, local_build, reason):
    github.release('node-v2.0.0', *_build('2.0.0'))
    await releases.check()
    local = tmp_path / 'local-build'
    local.mkdir()
    (local / 'manifest.json').write_text(json.dumps(_build('9.0.0', **local_build)[0]))
    monkeypatch.setattr(installer, 'BIN', local)
    assert installer.local_problem() == reason
    assert installer.manifest()['source'] == 'github' and installer.manifest()['version'] == '2.0.0'


async def test_only_the_two_newest_releases_stay_cached(github):
    for version in ('1.0.0', '1.0.1', '1.0.2'):
        github.release(f'node-v{version}', *_build(version))
        await releases.check()
    assert sorted(p.name for p in releases.cache_dir('x').parent.iterdir() if p.is_dir()) == ['1.0.1', '1.0.2']


async def test_unreachable_github_is_reported_without_losing_the_cache(github, monkeypatch):
    github.release('node-v1.0.0', *_build('1.0.0'))
    await releases.check()
    monkeypatch.setattr(releases, '_api', lambda: 'http://127.0.0.1:9/repos/o/r')
    result = await releases.check()
    assert not result['ok'] and result['error'] == 'github_unreachable'
    assert installer.manifest()['version'] == '1.0.0'


async def test_servers_page_fetches_the_release_when_nothing_is_built(env, github):  # noqa: F811
    e = env
    manifest, data = _build('1.0.0')
    github.release('node-v1.0.0', manifest, data)
    node = (await api(e, 'GET', '/api/servers'))['node']
    assert node['available'] is False and node['version'] == ''
    checked = (await api(e, 'POST', '/api/servers/node-release/check'))['release']
    assert checked['available'] and checked['version'] == '1.0.0' and checked['source'] == 'github' and checked['checkedAtMs']
    assert (await api(e, 'GET', '/api/servers/node-release'))['release'] == checked
    script = (await e.app.get('/api/server-nodes/v1/install.sh'))
    assert manifest['binaries'][NAME]['sha256'] in await script.text()
    download = await e.app.get(f'/api/server-nodes/v1/download/{NAME}')
    assert download.status == 200 and await download.read() == data
    assert (await e.app.get('/api/server-nodes/v1/download/openbear-node-linux-arm64')).status == 404


async def test_installing_asks_github_first_when_nothing_is_built(env, github):  # noqa: F811
    e = env
    github.release('node-v1.0.0', *_build('1.0.0'))
    sid = (await api(e, 'POST', '/api/servers', {'name': 'fresh'}))['item']['id']
    enrollment = await api(e, 'POST', f'/api/servers/{sid}/enrollment', {})
    assert enrollment['ok'] and installer.manifest()['version'] == '1.0.0'


async def test_no_install_command_without_a_node_build(env, github):  # noqa: F811
    e = env
    sid = (await api(e, 'POST', '/api/servers', {'name': 'nothing-yet'}))['item']['id']
    refused = await api(e, 'POST', f'/api/servers/{sid}/enrollment', {}, status=503)
    assert refused['error'] == 'node_binary_missing'


async def test_the_local_server_keeps_the_default_browser(env):  # noqa: F811
    e = env
    refused = await api(e, 'PUT', f'/api/servers/{LOCAL}/browser', {'enabled': True}, status=409)
    assert refused['error'] == 'browser_local_default'
    refused = await api(e, 'POST', f'/api/servers/{LOCAL}/enrollment', {'browser': True}, status=409)
    assert refused['error'] == 'browser_local_default'


async def test_offline_preparation_repairs_even_same_length_corruption(github):
    manifest, data = _build('2.1.0')
    github.release('node-v2.1.0', manifest, data)
    await releases.check()
    await releases.prefetch()
    path = releases.cache_dir('2.1.0') / NAME
    assert path.read_bytes() == data
    for bad in [b'bad', data[:-1] + b'!']:
        path.write_bytes(bad)
        assert installer.binary(NAME) is None
        assert await installer.fetch_binary(NAME) == path
        assert path.read_bytes() == data
    assert not await installer.fetch_binary(NAME, 'a' * 64)


async def test_offline_fallback_is_bound_to_script_and_respects_withdrawal(github):
    first, data = _build('2.0.0')
    github.release('node-v2.0.0', first, data)
    await releases.check()
    await releases.prefetch()
    for v in ['2.0.1', '2.0.2']:
        github.release('node-v' + v, *_build(v))
        await releases.check()
    digest = first['binaries'][NAME]['sha256']
    assert digest in installer.script()
    assert (await installer.fetch_binary(NAME, digest)).read_bytes() == data
    github.withdraw('node-v2.0.0')
    await releases.check()
    assert digest not in installer.script() and not await installer.fetch_binary(NAME, digest)


@pytest.mark.parametrize('change', ['deleted-tag', 'prerelease'])
async def test_old_github_packages_obey_withdrawal_and_actual_release_channel(github, change):
    taking = [True]
    releases.configure(releases._cache, prerelease=lambda: taking[0])
    old, data = _build('2.0.0')
    digest = old['binaries'][NAME]['sha256']
    tag = 'node-v2.0.0'
    github.release(tag, old, data, prerelease=change == 'prerelease')
    await releases.check()
    await releases.prefetch()
    assert (await installer.fetch_binary(NAME, digest)).read_bytes() == data
    if change == 'deleted-tag':
        del github.rows[tag]  # no longer in matching-refs either
    else:
        taking[0] = False
        assert not installer.manifest()  # channel change takes effect before a network refresh
    github.release('node-v2.1.0', *_build('2.1.0'))
    await releases.check()
    assert digest not in installer.script()
    assert not await installer.fetch_binary(NAME, digest)
    assert ('2.0.0' in releases.withdrawn()) == (change == 'deleted-tag')
    if change == 'prerelease':
        taking[0] = True
        assert (await installer.fetch_binary(NAME, digest)).read_bytes() == data


async def test_owner_offline_import_hash_and_download(env, github):  # noqa: F811
    import aiohttp
    from app.servers import node_packages
    e = env
    manifest, data = _build('1.9.0', features=FEATURES + [node_packages.HEADLESS, 'desktop.builtin'])
    name = node_packages.WINDOWS
    manifest['binaries'][name] = manifest['binaries'].pop(NAME)
    raw = json.dumps(manifest).encode()
    digest = hashlib.sha256(raw).hexdigest()

    async def send(pin, blob=data):
        form = aiohttp.FormData()
        form.add_field('manifest', raw, filename='manifest.json')
        form.add_field('binary', blob, filename=name)
        return await (await e.app.post('/api/servers/node-release/import', cookies=e.cookies,
                                       headers={**e.origin, 'X-Manifest-SHA256': pin}, data=form)).json()

    assert (await send(''))['error'] == 'node_manifest_untrusted'
    assert (await send('a' * 64))['error'] == 'node_manifest_mismatch'
    assert (await send(digest, b'broken'))['error'] == 'node_package_mismatch'
    assert installer.manifest() == {}
    assert (await send(digest))['ok']
    assert (await send(''))['ok']
    await releases.check()  # a manual offline-only import was never published on GitHub
    assert installer.manifest()['version'] == '1.9.0' and not releases.withdrawn()
    packages = (await api(e, 'GET', '/api/servers/node-release/packages'))['packages']
    assert [p['name'] for p in packages if p['ready'] and p['headless']] == [name]
    url = '/api/server-nodes/v1/download/' + name
    assert (await e.app.get(url + '?sha256=' + 'f' * 64)).status == 404
    assert await (await e.app.get(url)).read() == data
    assert manifest['binaries'][name]['sha256'] in await (await e.app.get('/api/server-nodes/v1/install.ps1')).text()
    assert not github.hits
    path = releases.cache_dir('1.9.0') / name
    path.write_bytes(b'?' * len(data))
    assert (await e.app.get(url)).status == 404
    assert (await send(''))['ok'] and path.read_bytes() == data


async def test_windows_fallback_must_have_headless_support(github):
    from app.servers import node_packages
    w = node_packages.WINDOWS
    old, data = _build('2.0.0')
    current, _ = _build('2.1.0', features=FEATURES + [node_packages.HEADLESS])
    for build in (old, current):
        build['binaries'][w] = build['binaries'].pop(NAME)
        releases._write(releases.cache_dir(build['version']) / 'manifest.json', build)
    (releases.cache_dir('2.0.0') / w).write_bytes(data)
    releases._write(releases._cache / 'state.json', {'latest': '2.1.0'})
    assert not await installer.fetch_binary(w)
    old['features'] = FEATURES + [node_packages.HEADLESS]
    releases._write(releases.cache_dir('2.0.0') / 'manifest.json', old)
    assert (await installer.fetch_binary(w)).read_bytes() == data


@pytest.mark.parametrize('legacy', ['node-agent', 'agent-stripped', 'unchanged', 'withdrawn'])
async def test_node_update_pins_legacy_download_during_prefetch(env, github, monkeypatch, legacy):  # noqa: F811
    from tests.test_node_versions import add_node
    old, data = _build('1.7.1')
    new, fresh = _build('1.7.2')
    github.release('node-v1.7.1', old, data)
    await releases.check()
    await releases.prefetch()
    github.release('node-v1.7.2', new, fresh)
    await releases.check()
    sid = await add_node(env, 'legacy', version='1.7.0')
    calls = []
    url = '/api/server-nodes/v1/download/' + NAME
    headers = {} if legacy == 'agent-stripped' else {'User-Agent': 'openbear-node/1.7.0'}

    async def called(owner, server, method, params, timeout):
        calls.append(params['version'])
        if legacy == 'unchanged':
            raise InstanceError('checksum_mismatch', 409)
        await releases.prefetch()
        exact = await env.app.get(url + '?sha256=' + new['binaries'][NAME]['sha256'], headers=headers)
        assert await exact.read() == fresh  # modern requests are never rewritten
        if legacy == 'withdrawn':
            del github.rows['node-v1.7.1']
            await releases.check()
            assert (await env.app.get(url, headers=headers)).status == 404
            raise InstanceError('download_failed', 409)
        downloaded = await (await env.app.get(url, headers=headers)).read()
        if hashlib.sha256(downloaded).hexdigest() != params['sha256']:
            raise InstanceError('checksum_mismatch', 409)
        return {'changed': False, 'to': params['version']}

    monkeypatch.setattr(env.servers, '_node_call', called)
    if legacy in ('unchanged', 'withdrawn'):
        with pytest.raises(InstanceError, match='checksum_mismatch' if legacy == 'unchanged' else 'download_failed'):
            await env.servers.update_node(123, sid)
    else:
        updated = await env.servers.update_node(123, sid)
        assert updated['to'] == calls[-1]
    assert calls == (['1.7.1', '1.7.2'] if legacy == 'agent-stripped' else ['1.7.1'])
    if legacy != 'unchanged':
        assert await (await env.app.get(url, headers=headers)).read() == fresh  # temporary pin released


def _prefetch_fixture():
    """Ready fallback for every platform, newer manifest with no files yet."""
    def prepare(version):
        for name in releases.NAMES:
            (releases.cache_dir(version) / name).write_bytes(f'{name}-{version}'.encode())

    builds = []
    for version in ('1.7.1', '1.7.2'):
        manifest, _ = _build(version, features=FEATURES + ['desktop.windows.headless'])
        for name in releases.NAMES:
            data = f'{name}-{version}'.encode()
            manifest['binaries'][name] = {'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()}
        releases._write(releases.cache_dir(version) / 'manifest.json', manifest)
        builds.append(manifest)
    releases._write(releases._cache / 'state.json', {'latest': '1.7.2'})
    prepare('1.7.1')
    return builds[0], lambda: prepare('1.7.2')


@pytest.mark.parametrize('front', [True, False])
async def test_issued_install_commands_keep_their_platform_picks(env, github, monkeypatch, front):  # noqa: F811
    old, prefetch = _prefetch_fixture()
    sid = (await api(env, 'POST', '/api/servers', {'name': 'fixture'}))['item']['id']

    async def access(*_):
        return {'url': 'https://controller.invalid', 'backup': '', 'front': front, 'pins': ['a' * 64], 'backupPins': []}

    monkeypatch.setattr(env.servers.onboarding, 'access', access)
    commands = await env.servers.onboarding.enrollment(123, sid)
    scripts = [installer.script(), installer.windows_script()]
    if not front:
        # A withdrawn pick returns 404; curl -f must not look like an OK empty sh.
        failed = subprocess.run(['sh', '-c', 'curl() { return 22; }; ' + commands['command']], timeout=5)
        assert failed.returncode == 22
        success = subprocess.run(['sh', '-c', 'curl() { echo \'echo "$1 $2"\'; }; ' + commands['command']],
                                 capture_output=True, text=True, timeout=5)
        assert success.returncode == 0 and success.stdout.strip() == '--url https://controller.invalid'
    prefetch()
    for key, script in zip(('command', 'windowsCommand'), scripts):
        url = urlsplit(re.search(r"https://controller.invalid/api/server-nodes/v1/install\.[^'\s)]+", commands[key])[0])
        if front:
            assert hashlib.sha256(script.encode()).hexdigest() in commands[key]
        request = url.path + '?' + url.query
        assert await (await env.app.get(request)).text() == script
        assert (await env.app.get(request + 'invalid')).status == 404
        releases._write(releases._cache / 'state.json', {'latest': '1.7.2', 'withdrawn': [old['version']]})
        assert (await env.app.get(request)).status == 404
        releases._write(releases._cache / 'state.json', {'latest': '1.7.2'})


@pytest.mark.parametrize('platform,sudo,front', [
    ('linux', False, False), ('linux', True, True), ('windows', False, True), ('linux', True, False), ('darwin', False, False),
])
async def test_ssh_stages_reuse_one_off_loop_script_and_matching_file(env, github, monkeypatch, platform, sudo, front):  # noqa: F811
    from app.servers.onboarding import STEPS
    old, prefetch = _prefetch_fixture()
    registry, steps = env.servers.registry, []
    install = env.servers.onboarding
    state = {'state': 'running', 'output': '', 'steps': [{'key': key} for key, _ in STEPS]}
    monkeypatch.setattr(registry, 'platform', lambda _: asyncio.sleep(0, result=platform))
    target = {'username': 'fixture' if sudo else 'root', 'auth': 'password'}
    access = {'front': front, 'url': 'https://controller.invalid', 'backup': '', 'pins': [], 'backupPins': []}
    arch = 'arm64' if platform == 'darwin' else 'amd64'
    name = installer.binary_name(platform, arch)
    script = (installer.windows_script() if platform == 'windows' else installer.script()).encode()
    sent, pushed, checked = [], [], []
    matches = releases.matches

    def verify(path, meta):
        if path.exists():
            checked.append((path.name, threading.get_ident()))
        return matches(path, meta)

    def result(stdout=''):
        return dict(ok=True, stdout=stdout, stderr='', timedOut=False)

    async def put(target, path, remote, **kwargs):
        (pushed if remote.endswith('.exe') else sent).append(path.read_bytes())
        return result()

    async def run(target, command, *, stdin=b'', **kwargs):
        if command.startswith('umask'):
            (sent if command.endswith('.sh') else pushed).append(stdin)
        elif not command.startswith('rm'):
            if stdin:
                sent.append(stdin)
            if 'curl -fsSL' in command:
                url = urlsplit(re.search(r"https://controller.invalid/api/server-nodes/v1/install\.[^'\s)]+", command)[0])
                sent.append(await (await env.app.get(url.path + '?' + url.query)).read())
            steps.append(command)
            if len(steps) == 1 and platform != 'darwin':
                prefetch()
        return result('arch=' + arch)

    monkeypatch.setattr(releases, 'matches', verify)
    monkeypatch.setattr(registry, 'put', put)
    monkeypatch.setattr(registry, 'run', run)
    env.servers.hub.sessions['fixture'] = SimpleNamespace()
    try:
        await install._install(state, 123, 'fixture', target, access, 'synthetic')
    finally:
        env.servers.hub.sessions.pop('fixture')
    assert state['state'] == 'done' and len(steps) == 4
    assert sent == [script] * (1 if sudo and front else 4)
    if front:
        assert len(pushed) == 1 and hashlib.sha256(pushed[0]).hexdigest() == old['binaries'][name]['sha256']
    assert len(checked) == (1 if platform == 'windows' else 3) + int(front)
    assert all(tid != threading.get_ident() for _, tid in checked)


async def test_offline_fallback_does_not_downgrade_the_connected_node(env, github, monkeypatch):  # noqa: F811
    from tests.test_node_versions import add_node
    e = env
    github.release('node-v2.0.0', *_build('2.0.0'))
    await releases.check()
    await releases.prefetch()
    github.release('node-v2.2.0', *_build('2.2.0'))
    await releases.check()
    github.files.pop('/assets/node-v2.2.0/' + NAME)
    sid = await add_node(e, 'offline', version='2.1.0')
    sent = []

    async def called(owner, server, method, params, timeout):
        sent.append(params['version'])
        return {'changed': False}
    monkeypatch.setattr(e.servers, '_node_call', called)
    refused = await api(e, 'POST', f'/api/servers/{sid}/node/update', {}, status=503)
    assert refused['error'] == 'node_backup_too_old' and not sent
    e.servers.hub.sessions[sid].version = '1.8.0'
    await api(e, 'POST', f'/api/servers/{sid}/node/update', {})
    assert sent == ['2.0.0']
