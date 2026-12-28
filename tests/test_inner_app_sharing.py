"""Local fixture only. Never enumerate real resources or run a real handler."""
from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from app.inner_apps.sharing import Shares, ledger
from app.inner_apps.store import Store, encode

CAPACITY = {'name': 'capacity', 'handler': 'ob:storage.capacity',
            'requires': [{'slot': 'target', 'ability': 'storage.capacity.read'}]}
COMPUTE = {'name': 'square', 'mode': 'task', 'handler': 'python:backend/main.py:run', 'effect': 'compute',
           'input': {'type': 'object', 'properties': {'x': {'type': 'integer', 'minimum': 0}}, 'required': ['x']},
           'output': {'type': 'object', 'properties': {'y': {'type': 'integer'}}, 'required': ['y']}}


@pytest.fixture
async def demo(tmp_path):
    runner = SimpleNamespace(capabilities=lambda: {'restricted': True}, revoke=AsyncMock(),
                             task=AsyncMock(), submit=AsyncMock(), cancel=AsyncMock())
    service = SimpleNamespace(root=tmp_path, store=Store(tmp_path), runner=runner,
                              call_builtin=AsyncMock(return_value={'totalBytes': 120, 'usedBytes': 40, 'debug': 'PRIVATE'}))
    doc = service.store.save({
        'title': 'PRIVATE TITLE', 'summary': 'PRIVATE SUMMARY', 'view': 'breakdown',
        'data': [{'category': '日志', 'size': 11, 'other': 'PRIVATE', 'path': '/private', 'nested': {'name': 'PRIVATE'}},
                 {'category': '缓存', 'size': 21, 'token': 'PRIVATE', 'name': '/home/PRIVATE'}],
        'fields': {'label': 'category', 'value': 'size', 'total': 80, 'scope': 'PRIVATE'},
        'files': {'ui/index.html': 'PRIVATE PAGE', 'backend/main.py': 'def run(args): return {"y":args["x"]**2}'},
        'manifest': {'resources': {'target': {'kind': 'server'}}, 'actions': [CAPACITY, COMPUTE,
            {'name': 'read', 'handler': 'ob:document.read'}, dict(COMPUTE, name='remote', network=['demo'])]},
    })
    service.store.set_state(doc['appId'], 'view', {'private': 'PRIVATE'})
    service.shares = shares = Shares(service)
    await shares.start()
    app = web.Application()
    app.router.add_post('/api/inner-app-guest', shares.guest)
    async with TestClient(TestServer(app)) as client:
        async def post(action, *, status=200, **payload):
            response = await client.post('/api/inner-app-guest', json={'action': action, **payload})
            assert response.status == status
            assert not response.cookies and response.headers['Cache-Control'] == 'no-store'
            body = await response.json()
            assert 'PRIVATE' not in encode(body) and doc['appId'] not in encode(body)
            return body

        async def owner(action, **params):
            return await shares.owner('share_' + action, {'appId': doc['appId'], 'version': 1, **params})

        async def create(**options):
            preview = await owner('preview', **{'title': '分享示例', 'columns': ['category', 'size'], **options})
            assert 'PRIVATE' not in encode(preview)
            item = await owner('create', confirm=True, previewId=preview['previewId'], version=options.get('version', 1))
            assert item['path'].startswith('/inner-app-share#')
            token = item['path'].split('#')[1]
            assert token not in encode(await owner('list'))
            return item['shareId'], token

        try:
            yield SimpleNamespace(service=service, shares=shares, owner=owner, post=post, runner=runner, doc=doc, create=create)
        finally:
            await shares.close()


async def test_pinned_projection_is_opt_in_and_not_a_live_owner_view(demo):
    d = demo
    for key in ('token', 'nested', 'path', 'name'):
        with pytest.raises(ValueError, match='share_fields'):
            await d.owner('preview', title='演示', columns=[key], table=True)
    with pytest.raises(ValueError, match='preview_expired'):
        await d.owner('create', confirm=True)
    ident, token = await d.create()
    v2 = d.service.store.save(dict(d.doc, data=[{'category': '新版', 'size': 3}]), app_id=d.doc['appId'], base=1)
    guest = await d.post('open', token=token)
    doc = guest['doc']
    assert doc['version'] == 1 and doc['operations'] == []
    assert doc['fields'] == {'label': 'category', 'value': 'size'}
    assert doc['data'] == [{'category': '日志', 'size': 11}, {'category': '缓存', 'size': 21}]
    assert not {'manifest', 'bindings', 'files', 'html', 'state', 'summary', 'snapshot'} & doc.keys()
    await d.post('call', session=guest['session'], operation='capacity', args={}, requestId='first', status=403)
    await d.post('share_create', session=guest['session'], status=403)
    _, replacement = await d.create(version=v2['version'], replaceId=ident)
    await d.post('open', token=token, status=410)
    await d.post('alive', session=guest['session'], status=410)
    assert (await d.post('open', token=replacement))['doc']['version'] == 2
    await d.shares.revoke_all(d.doc['appId'])
    await d.post('open', token=replacement, status=410)


async def test_html_is_a_clean_data_view_and_preview_is_version_bound(demo):
    d = demo
    preview = await d.owner('preview', title='演示', columns=['category', 'size'])
    v2 = d.service.store.save(dict(d.doc, view='html', fields={}, html='<p>PRIVATE</p>',
                                   data={'category': '样例', 'details': {'note': 'PRIVATE'}}),
                              app_id=d.doc['appId'], base=1)
    with pytest.raises(ValueError, match='version_conflict'):
        await d.owner('create', previewId=preview['previewId'], confirm=True)
    _, token = await d.create(version=v2['version'], columns=['category'], table=True)
    doc = (await d.post('open', token=token))['doc']
    assert doc['view'] == 'table' and 'html' not in doc and doc['data'] == [{'category': '样例'}]


async def test_result_shares_never_offer_or_accept_operations(demo):
    listed = await demo.owner('list')
    assert listed['operations'] == []
    for extra in [{'operations': ['capacity'], 'calls': 1, 'bindings': {'target': 'local'}},
                  {'operations': ['square'], 'calls': 1}, {'calls': 1}, {'bindings': {'target': 'local'}}]:
        with pytest.raises(ValueError, match='result_only'):
            await demo.owner('preview', title='示例', columns=['category', 'size'], **extra)
    assert not demo.shares._previews


async def test_legacy_grant_only_returns_the_existing_result_and_revokes_old_work(demo):
    config = dict(title='旧版', columns=['category'], table=True, total=False, hours=24,
                  operations=['capacity'], bindings={'target': 'local'}, calls=1, replaceId='')
    doc = {'view': 'table', 'title': '旧版', 'version': 1, 'fields': {}, 'data': [{'category': '示例'}],
           'operations': [{'kind': 'capacity', 'name': 'capacity'}]}
    old = demo.shares.db.execute(ledger.Ledger.create, demo.doc['appId'], config, doc)
    demo.shares.db.execute(lambda db: db.execute('UPDATE grants SET config=? WHERE id=?',
                                                (encode(config), old['shareId'])))
    guest = await demo.post('open', token=old['path'].split('#')[1])
    assert guest['doc'] == dict(doc, operations=[])
    for action, params in [('call', {'operation': 'capacity', 'args': {}, 'requestId': 'x'}),
                           ('task', {'runId': 'x'}), ('cancel', {'runId': 'x'})]:
        await demo.post(action, session=guest['session'], status=403, **params)
    demo.service.call_builtin.assert_not_awaited()
    demo.runner.submit.assert_not_awaited()
    await demo.owner('revoke', shareId=old['shareId'])
    demo.runner.revoke.assert_awaited_once_with(demo.doc['appId'], scope='guest:' + old['shareId'] + ':')
    await demo.post('alive', session=guest['session'], status=410)


_PAGE = '''<main id="plot"></main><script>
  const path = '/data'; const get = row => row.size / 10;
  document.querySelector('#plot').textContent = path + get({size: 20});
</script>'''
_FULL = dict(version=2, title='工作台', interactive=True, columns=[], table=False, total=False,
             operations=[], bindings={}, hours=1, calls=0)


def _revision(d, **changes):
    values = dict(d.doc, view='html', html=_PAGE, fields={'scope': 'PRIVATE'},
                  data={'count': 2, 'rows': [{'path': '/data', 'size': 20}, {'size': 10}]})
    return d.service.store.save({**values, **changes}, app_id=d.doc['appId'], base=1)


async def test_interactive_html_is_pinned_and_separate_from_owner_and_other_visitors(demo):
    d = demo
    app = _revision(d)
    listed = await d.owner('list', version=2)
    assert listed['interactive'] is True and listed['columns'] == ['count']
    preview = await d.owner('preview', **_FULL)
    assert preview['doc'] == {'title': '工作台', 'view': 'html', 'html': _PAGE, 'version': 2, 'fields': {},
                              'interactive': True, 'trusted': True, 'data': app['data'], 'operations': []}
    link = await d.owner('create', version=2, previewId=preview['previewId'], confirm=True,
                         operations=['capacity'], bindings={'target': 'local'}, calls=1)
    assert link['shares'][0]['interactive'] is True and not link['shares'][0]['operations']
    token = link['path'].split('#')[1]
    d.service.store.set_state(app['appId'], 'view', {'private': 'PRIVATE NEW'})
    d.service.store.save(dict(app, html='<p>PRIVATE</p>', data={}), app_id=app['appId'], base=2)
    first, second = [await d.post('open', token=token) for _ in range(2)]
    assert first['doc'] == second['doc'] == preview['doc'] and first['session'] != second['session']
    await d.post('call', session=first['session'], operation='capacity', args={}, requestId='one', status=403)
    await d.post('set_state', session=second['session'], state={}, status=403)
    assert d.service.store.get_state(app['appId'], 'view') == {'private': 'PRIVATE NEW'}
    d.service.call_builtin.assert_not_awaited()
    d.runner.submit.assert_not_awaited()
    revoked = await d.owner('revoke', shareId=link['shareId'])
    assert revoked['shares'][0]['status'] == 'revoked' and revoked['shares'][0]['interactive'] is True
    await d.post('open', token=token, status=410)
    for visitor in (first, second):
        await d.post('alive', session=visitor['session'], status=410)


async def test_only_explicit_interactive_preview_and_trusted_revision_allow_page(demo):
    d = demo
    app = _revision(d)
    for flag in (None, 1, 'true'):
        with pytest.raises(ValueError, match='invalid_input'):
            await d.owner('preview', **dict(_FULL, interactive=flag))
    for changes in ({'table': True}, {'columns': ['count']}, {'total': True}, {'interactive': False}):
        with pytest.raises(ValueError, match='share_fields'):
            await d.owner('preview', **{**_FULL, **changes})
    with pytest.raises(ValueError, match='share_fields'):
        await d.owner('preview', version=2, title='旧客户端', columns=[], table=False)
    legacy = await d.owner('preview', version=2, title='旧客户端', columns=['count'])
    link = await d.owner('create', version=2, interactive=True, previewId=legacy['previewId'], confirm=True)
    guest = await d.post('open', token=link['path'].split('#')[1])
    assert guest['doc'] == legacy['doc'] and guest['doc']['view'] == 'table'
    assert not {'interactive', 'html', 'trusted'} & guest['doc'].keys()
    assert link['shares'][0]['interactive'] is False
    preview = await d.owner('preview', **_FULL)
    d.service.store.mark(app['appId'], trusted=False)
    with pytest.raises(ValueError, match='permission_required'):
        await d.owner('create', version=2, previewId=preview['previewId'], confirm=True)
    with pytest.raises(ValueError, match='permission_required'):
        await d.owner('preview', **_FULL)


async def test_legacy_stored_grant_opens_and_revokes_without_migration(demo):
    d = demo
    config = dict(title='旧版', columns=['category'], table=True, total=False, hours=24,
                  operations=[], bindings={}, calls=0, replaceId='')
    doc = (await d.owner('preview', **config))['doc']
    old = d.shares.db.execute(ledger.Ledger.create, d.doc['appId'], config, doc)
    assert (await d.owner('list'))['shares'][0]['interactive'] is False
    token = old['path'].split('#')[1]
    assert (await d.post('open', token=token))['doc'] == doc
    await d.owner('revoke', shareId=old['shareId'])
    await d.post('open', token=token, status=410)


@pytest.mark.parametrize('view,fields,data', [
    ('breakdown', {'label': 'name', 'value': 'n', 'total': 80, 'unit': 'GB', 'simulated': True},
     [{'name': '/data', 'n': 15, 'more': ['详情']}]),
    ('compare', {'label': 'name', 'metrics': ['n'], 'units': {'n': '次'}}, [{'name': 'A', 'n': 1}]),
    ('compare', {'label': 'name', 'metrics': [], 'columns': ['name', 'detail']}, [{'name': 'A', 'detail': '说明'}]),
    ('trend', {'time': 'day', 'value': 'n', 'series': 'city', 'timeZone': 'Asia/Shanghai', 'units': {'杭州': '次'}},
     [{'day': '2026-01-01', 'city': '杭州', 'n': 1}]),
    ('relation', {'id': 'key', 'label': 'name', 'source': 'from', 'target': 'to'},
     {'nodes': [{'key': 'a', 'name': '甲'}, {'key': 'b', 'name': '乙'}], 'edges': [{'from': 'a', 'to': 'b'}]}),
])
async def test_complete_native_view_keeps_mapping_and_data_not_owner_metadata(demo, view, fields, data):
    d = demo
    mapping = dict(fields, scope='PRIVATE', notes='PRIVATE')
    if 'units' in fields:
        mapping['units'] = dict(fields['units'], unused='PRIVATE')
    _revision(d, view=view, html='', fields=mapping, data=data)
    _, token = await d.create(**_FULL)
    doc = (await d.post('open', token=token))['doc']
    assert doc['interactive'] is True and doc['view'] == view and 'html' not in doc
    assert doc['data'] == data and doc['fields'] == fields


@pytest.mark.parametrize('changes,error', [
    ({'data': {'rows': [{'api_key': 'private'}]}}, 'private_material'),
    ({'data': {'meta': {'bindings': {'target': 42}}}}, 'private_material'),
    ({'data': {'label': '/home/owner/demo'}}, 'private_material'),
    ({'data': {'label': r'C:\Users\owner\demo'}}, 'private_material'),
    ({'html': '<script>const password = "private";</script>'}, 'private_material'),
    ({'html': '<a href="https://example.org">跳转</a>'}, 'dependency_missing'),
    ({'html': 'x' * (512 * 1024 + 1)}, 'too_large'),
    ({'data': {'content': 'x' * (1 << 20)}}, 'too_large'),
], ids=['nested-key', 'bindings', 'private-path', 'windows', 'page-secret', 'external', 'page-size', 'total-size'])
async def test_complete_share_rejects_unsafe_or_oversize_version_instead_of_redacting(demo, changes, error):
    _revision(demo, **changes)
    with pytest.raises(ValueError, match=error):
        await demo.owner('preview', **_FULL)
    assert not demo.shares._previews


async def test_interactive_embedded_owner_identity_is_private_and_old_preview_cannot_upgrade(demo):
    d = demo
    app = _revision(d)
    preview = await d.owner('preview', **_FULL)
    d.service.store.save(dict(app, data={'note': '来自' + app['appId'] + '的记录'}), app_id=app['appId'], base=2)
    with pytest.raises(ValueError, match='version_conflict'):
        await d.owner('create', version=2, previewId=preview['previewId'], confirm=True)
    with pytest.raises(ValueError, match='private_material'):
        await d.owner('preview', **dict(_FULL, version=3))


async def test_result_link_expires_even_for_an_open_visitor(demo, monkeypatch):
    _revision(demo)
    _, token = await demo.create(**_FULL)
    guest = await demo.post('open', token=token)
    stamp = ledger.now()
    monkeypatch.setattr(ledger, 'now', lambda: stamp + 3600_001)
    await demo.post('alive', session=guest['session'], status=410)
    await demo.post('open', token=token, status=410)
    assert (await demo.owner('list'))['shares'][0]['status'] == 'expired'


async def test_numeric_file_counts_and_masked_snapshot_do_not_change_owner_data(demo):
    data = {'events': [{'files': 12}, {'files': 0}], 'paths': [['/root/PRIVATE', '/opt/demo-space/PRIVATE']], 'label': '/data'}
    app = _revision(demo, data=data)
    with pytest.raises(ValueError, match='private_material'):
        await demo.owner('preview', **_FULL)
    preview = await demo.owner('preview', maskPaths=True, **_FULL)
    assert preview['maskedPaths'] == 2 and 'PRIVATE' not in encode(preview)
    assert preview['doc']['data']['events'] == data['events']
    assert preview['doc']['data']['label'] == '/data'
    assert demo.service.store.get(app['appId'])['data'] == data
    _, token = await demo.create(maskPaths=True, **_FULL)
    assert (await demo.post('open', token=token))['doc'] == preview['doc']


@pytest.mark.parametrize('data', [{'files': {'a': 'PRIVATE'}}, {'files': ['PRIVATE']}, {'files': True},
                                  {'apiKey': '/root/PRIVATE'}, {'value': 'Bearer abcdefgh /root/PRIVATE'}])
async def test_mask_paths_does_not_allow_code_or_credentials(demo, data):
    _revision(demo, data=data)
    with pytest.raises(ValueError, match='private_material'):
        await demo.owner('preview', maskPaths=True, **_FULL)
