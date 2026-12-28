"""Present through the real registry, isolated owner store and file observations."""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import aiosqlite
import pytest

from app.conversation_files.paths import record_identity
from app.inner_apps.present import normalize_view, register_present, validate_doc
from app.inner_apps.store import Store, display_for
from app.tools.base import ToolRegistry, ToolRuntimeContext

SHOW = dict(action='show', title='空间分布', summary='系统盘剩余 70 GiB', view='breakdown',
            fields=dict(label='name', value='used', unit='GiB', total=300),
            data={'json': [{'name': '/data', 'used': 126}, {'name': '/var', 'used': 58},
                           {'name': '/home', 'used': 32}, {'name': '其他', 'used': 14}]})
HTML = dict(action='show', title='预算', summary='月费 75 元', view='html', data={'json': {'fee': 75}},
            html='<output></output><script>const fee = ob.data.fee</script>')


@pytest.fixture
def tool(tmp_path):
    service = SimpleNamespace(store=Store(tmp_path / 'apps'), workspace=tmp_path, queue=AsyncMock())
    reg = ToolRegistry()
    register_present(reg, service)
    assert reg.names(scope='main') == ['Present'] and not reg.names(scope='agent')

    async def invoke(params, call='one', **ctx):
        context = dict(source='web', conversation_uuid='owner', turn_uuid='turn', tool_call_id=call)
        result = await reg.dispatch_outcome('Present', json.dumps(params), context=ToolRuntimeContext(**(context | ctx)))
        assert len(result.content) < 32000
        data = json.loads(result.content)
        assert data['ok'] == (result.status == 'completed') == result.business_success
        if not data['ok']:
            assert {'code', 'hint', 'field', 'retryable'} <= data.keys()
        return data

    return invoke, service, reg


async def test_durable_receipts_same_identity_history_and_reuse(tool):
    call, service, _ = tool
    first = await call(SHOW)
    assert first['delivery'] == 'queued' and first['render'] == 'not_seen' and first['rows'] == 4
    app = first['appId']
    service.store = Store(service.store.root)
    store = service.store
    display = service.queue.await_args.args[1]
    assert display == display_for(store.get(app))
    assert set(display) == {'appId', 'title', 'summary', 'version', 'displayId', 'snapshot', 'intent'}
    assert await call(SHOW) == first
    assert (await call(SHOW | {'title': 'different'}))['code'] == 'request_conflict'
    update = dict(action='update', appId=app, base=1, summary='增加昨天对比',
                  fields={**SHOW['fields'], 'previous': 'then'},
                  data={'json': [r | {'then': r['used'] - 1} for r in SHOW['data']['json']]})
    second = await call(update, 'two')
    assert second['version'] == 2 and first['snapshot'] != second['snapshot']
    assert await call(update, 'two') == second
    assert (await call(update, 'conflict'))['currentVersion'] == 2
    assert [v['version'] for v in store.versions(app)] == [2, 1]
    old = await call(dict(action='read', appId=app, version=1, part='data'))
    assert old['data'] == SHOW['data']['json'] and old['latest'] == 2
    assert (await call(dict(action='read', appId=app)))['version'] == 2
    opened = await call(dict(action='open', appId=app, version=1), 'open', conversation_uuid='other')
    assert opened['snapshot'] == first['snapshot'] and opened['displayId'] != first['displayId']
    assert store.associated('other') == [app] and store.get(app)['version'] == 2
    copied = await call(SHOW | {'data': {'ref': old['dataRef']}}, 'copy')
    assert store.get(copied['appId'])['data'] == old['data']
    assert store.get(copied['appId'])['sampledAt'] == old['sampledAt']
    found = await call(dict(action='find', query='空间'), conversation_uuid='other')
    assert found['total'] == 2 and found['apps'][0]['appId'] == app
    assert 'conversation' not in json.dumps(found)
    store.mark(app, deleted=True)
    assert (await call(SHOW | {'data': {'ref': old['dataRef']}}, 'stale'))['code'] == 'binding_missing'
    assert (await call(SHOW))['code'] == 'not_found'


async def test_rollback_source_state_and_cursor(tool):
    call, service, _ = tool
    first = await call(HTML)
    app = first['appId']
    store = service.store
    read = dict(action='read', appId=app)
    assert (await call(read | {'part': 'source'}))['source'] == HTML['html']
    patch = dict(action='update', appId=app, base=1, summary='放大差额',
                 edits=[dict(old='<output>', new='<output class="big">'), dict(old='fee', new='cost')])
    assert (await call(patch, 'bad'))['code'] == 'edit_not_unique'
    assert store.get(app)['html'] == HTML['html'] and service.queue.await_count == 1
    store.set_state(app, 'view', {'budget': 80})
    store.set_state(app, 'model', {'operations': ['private']})
    patch['edits'].pop()
    new = await call(patch, 'good')
    assert new['snapshot'] == first['snapshot']
    assert (await call(read | {'part': 'state'}))['state'] == {'budget': 80}
    assert (await call(read | {'part': 'source'}))['source'].startswith('<output class="big">')
    assert (await call(read | {'part': 'source', 'version': 1}))['source'] == HTML['html']
    data = [{'n': i} for i in range(123)]
    await call(dict(action='update', appId=app, base=2, summary='123 条', data={'json': data}), 'rows')
    page = await call(read | {'part': 'data'})
    cursor = page['nextCursor']
    assert cursor and (await call(read | {'part': 'source', 'cursor': cursor}))['code'] == 'invalid_cursor'
    rows = page['data']
    while page['nextCursor']:
        page = await call(read | {'part': 'data', 'cursor': page['nextCursor']})
        rows += page['data']
    assert rows == data


async def test_registered_file_must_be_this_turn_unchanged_and_not_a_link(tool, tmp_path):
    call, service, reg = tool
    async with aiosqlite.connect(':memory:') as conn:
        reg.conversation_files = (SimpleNamespace(_path=tmp_path / 'host', conn=conn), tmp_path)
        await conn.execute('''CREATE TABLE conversation_files (id INTEGER PRIMARY KEY, conversation_uuid,
                            turn_uuid, path, kind, identity, sha256)''')
        path = tmp_path / 'sample.json'
        path.write_text(json.dumps(SHOW['data']['json']))
        show = SHOW | {'data': {'path': 'workspace/sample.json'}}
        assert (await call(show))['code'] == 'permission_required'
        await conn.execute("INSERT INTO conversation_files VALUES(1,'owner','turn',?,'declared',?,'')",
                           (str(path), record_identity(path, path.stat())))
        assert not (await call(show, turn_uuid='elsewhere'))['ok']
        assert not (await call(show, conversation_uuid='other'))['ok']
        first = await call(show)
        doc = service.store.get(first['appId'])
        assert doc['data'] == SHOW['data']['json'] and str(path) not in json.dumps(doc)
        assert doc['manifest'] == {'actions': [], 'resources': {}}
        path.write_text('[]')
        assert (await call(show, 'changed'))['code'] == 'permission_required'
        path.unlink()
        assert await call(show) == first
        path.symlink_to(tmp_path / 'apps' / 'inner-apps.sqlite3')
        assert (await call(show, 'link'))['code'] == 'permission_required'


@pytest.mark.parametrize('changes', [
    dict(fields=None), dict(fields={'label': 'missing', 'value': 'used'}), dict(data={'path': 'x', 'json': []}),
    dict(data={'ref': 'sample_compare'}), dict(data={'json': []}), dict(data={'json': {'password': 'private'}}),
    dict(html='<p>wrong view</p>'), dict(libs=['unknown']), dict(command='run'), dict(data={'json': ['x' * 140000]}),
    dict(view='trend', fields=dict(time='at', value='n', series='s'), data={'json': [dict(at='2026-01-01T16:00', n=2, s='a')]}),
    dict(view='compare', fields=dict(label='name', metrics=['used', 'absent'])),
    dict(view='relation', fields={}, data={'json': dict(nodes=[dict(id=1, label='a')], edges=[dict(source=1, target=2)])}),
    dict(fields=dict(label='name', value='used', id='name', parent='name')),
])
async def test_reject_invalid_before_save(tool, changes):
    call, service, _ = tool
    result = await call(SHOW | changes)
    assert not result['ok'] and 'private' not in json.dumps(result)
    assert not service.store.list() and not service.queue.await_count


async def test_scope_and_recovery_from_queue_failure(tool):
    call, service, _ = tool
    for scope in [dict(source='chat'), dict(source='guest'), dict(agent_session_uuid='a'), dict(source='cron')]:
        assert (await call(SHOW, **scope))['code'] == 'permission_required'
    assert not service.store.list()
    service.queue.side_effect = RuntimeError('private')
    result = await call(SHOW)
    assert result['code'] == 'queue_failed' and 'private' not in str(result)
    service.queue.side_effect = None
    assert (await call(SHOW))['appId'] == result['appId'] and len(service.store.list()) == 1


async def test_single_writer_and_import_provenance(tmp_path):
    store = Store(tmp_path)
    doc = dict(title='预算', summary='月费 75', view='html', html='<output>75</output>',
               files={'ui/index.html': 'text'}, trusted=True, starred=True, appId='forged')
    imported = store.save(doc, source='import')
    app = imported['appId']
    assert not imported['trusted'] and not imported['starred'] and app != 'forged'
    assert {'files', 'data', 'html', 'manifest'}.isdisjoint(store.list()[0])
    assert store.get(app)['files'] == doc['files']
    attempts = await asyncio.gather(*(asyncio.to_thread(store.save, doc | {'summary': str(i)}, app_id=app, base=1)
                                      for i in range(6)), return_exceptions=True)
    assert sum(str(r) == 'version_conflict' for r in attempts) == 5
    assert store.get(app)['source'] == 'import' and not store.get(app)['trusted']
    store.mark(app, starred=True, trusted=True)
    store.set_state(app, 'resources:v1', {'account': 'local'})
    store.mark(app, deleted=True)
    assert not store.list() and store.list(deleted=True)[0]['appId'] == app
    store.mark(app, deleted=False)
    assert store.get(app)['starred'] and store.get_state(app, 'resources:v1') is None
    with pytest.raises(ValueError, match='invalid_files'):
        validate_doc(doc | {'files': {'../outside': 'text'}})


async def test_generated_source_is_patchable_not_a_copy_of_raw_data(tool):
    call, service, _ = tool
    first = await call(SHOW)
    app = first['appId']
    req = dict(action='read', appId=app, part='source')
    page = await call(req)
    source = page['source']
    while page['nextCursor']:
        page = await call(req | {'cursor': page['nextCursor']})
        source += page['source']
    assert 'ob.data' in source and '/var' not in source and page['generated']
    patch = dict(action='update', appId=app, base=1, summary='增加图表说明',
                 edits=[{'old': '<div id="plot">', 'new': '<p>系统盘</p><div id="plot">'}])
    result = await call(patch, 'patch')
    assert result['warnings'] and result['version'] == 2 and result['snapshot'] == first['snapshot']
    assert service.store.get(app)['html'].startswith('<p>系统盘</p>')
    assert service.store.get(app, 1)['view'] == 'breakdown'


async def test_relation_links_preserve_shared_targets_cycles_and_isolated_nodes(tool):
    call, service, _ = tool
    links = {'网关': ['登录', '订单'], '登录': ['缓存'], '订单': ['缓存', '网关'], '报表': []}
    args = dict(action='show', title='请求链路', summary='登录与订单都依赖缓存', view='relation',
                fields={}, data={'json': {'links': links}})
    doc = service.store.get((await call(args))['appId'])
    assert [n['label'] for n in doc['data']['nodes']] == ['网关', '登录', '订单', '缓存', '报表']
    assert len(doc['data']['edges']) == 5
    assert doc['data']['edges'][-1] == {'source': '订单', 'target': '网关'}
    links['登录'] = '缓存'
    assert (await call(args, 'invalid'))['code'] == 'invalid_fields'


async def test_finish_requires_built_in_show_and_queued_display(tool):
    call, service, reg = tool
    props = reg.schemas(scope='main')[0]['parameters']['properties']
    assert 'libs' not in props and props['finish']['type'] == 'boolean'
    assert 'table' in props['view']['enum']
    for case in (SHOW | {'finish': 1}, dict(action='open', appId='a', finish=True),
                 dict(action='update', appId='a', base=1, summary='结论', finish=True)):
        invalid = await call(case)
        assert invalid['field'] == 'finish' and 'finish' not in invalid
    assert not service.store.list()
    args = dict(action='show', title='构建产物', summary='镜像占 84 GB，约占 70%。', view='breakdown',
                fields={'unit': 'GB'}, data=[dict(label='镜像', value=84), dict(label='缓存', value=36)], finish=True)
    service.queue.side_effect = RuntimeError('not delivered')
    ctx = dict(publish_presentation=AsyncMock(), run_root_turn_uuid='root')
    result = await call(args, **ctx)
    assert result['code'] == 'queue_failed' and 'finish' not in result
    pending, = service.store.pending_displays()
    assert pending['turn'] == 'root' and pending['conversation'] == 'owner'
    service.queue.side_effect = None
    retry = await call(args, **ctx)
    assert retry['finish'] is True and retry['summary'] == args['summary']
    assert retry['displayId'] == pending['displayId'] and len(service.store.list()) == 1
    display = service.queue.await_args.args[1]
    assert 'finish' not in display and 'data' not in display
    assert service.store.get(retry['appId'])['fields'] == dict(unit='GB', label='label', value='value')
    assert 'finish' not in await call(args | {'finish': False}, 'keep-going')
    assert 'finish' not in await call(SHOW, 'default')
    for finish in (True, False):
        page = await call(HTML | {'finish': finish}, f'html-{finish}')
        assert page['ok'] and page['delivery'] == 'queued' and 'finish' not in page
    assert len(service.store.pending_displays()) == 1


async def test_table_and_metadata_only_updates(tool):
    call, service, _ = tool
    rows = [{'问题': '卡顿', '平台': 'iOS', '次数': 0}, {'问题': '黑屏', '次数': 2, '复现': False}]
    args = dict(action='show', title='反馈', view='table', summary='黑屏出现 2 次。', data={'json': rows}, finish=True)
    shown = await call(args)
    assert shown['finish']
    app = shown['appId']
    doc = service.store.get(app)
    assert doc['view'] == 'compare'
    assert doc['fields'] == {'columns': ['问题', '平台', '次数', '复现'], 'label': '问题', 'metrics': ['次数']}
    assert doc['data'] == [rows[0] | {'复现': None}, rows[1] | {'平台': None}]
    assert normalize_view('table', rows, {}) == (doc['view'], doc['data'], doc['fields'])
    assert (await call(dict(action='read', appId=app, part='data')))['data'] == doc['data']
    update = dict(action='update', appId=app, base=1, title='用户反馈')
    renamed = await call(update, 'rename')
    assert renamed['version'] == 2 and renamed['title'] == update['title'] and renamed['summary'] == shown['summary']
    brief = await call(dict(action='update', appId=app, base=2, summary='共 2 种故障。'), 'brief')
    assert brief['snapshot'] == shown['snapshot'] and brief['version'] == 3 and 'finish' not in brief
    assert service.store.get(app)['data'] == doc['data'] and service.store.get(app, 1) == doc | {'latest': 3}
    assert (await call(update | {'base': 3}, 'same'))['code'] == 'no_changes'


def test_mixed_compare_and_numeric_legacy_are_distinct():
    rows = [dict(label='A', status='正常', count=0, extra='hidden'), dict(label='B', status='复查')]
    view, data, fields = normalize_view('compare', rows, dict(metrics=['status', 'count']))
    assert view == 'compare' and fields['columns'] == ['label', 'status', 'count']
    assert data[0] == dict(label='A', status='正常', count=0) and data[1]['count'] is None
    assert 'count' not in rows[1] and 'extra' in rows[0]
    _, data, fields = normalize_view('compare', rows, dict(metrics=['count']))
    assert fields == dict(metrics=['count'], label='label') and data[1]['count'] is None
    _, data, fields = normalize_view('compare', [dict(name='A', status=False, appId='x', bindings={}, code='x')], {})
    assert fields == dict(columns=['name', 'status'], metrics=[], label='name')
    assert data == [dict(name='A', status=False)]


async def test_calendar_days_single_line_and_explicit_instants(tool):
    call, service, _ = tool
    daily = [dict(time='2026-01-01', value=0), dict(time='2026-01-02')]
    args = dict(action='show', title='趋势', summary='次日无样本。', view='trend', data=daily)
    doc = service.store.get((await call(args))['appId'])
    assert doc['fields'] == dict(value='value', time='time', timeZone='Asia/Shanghai')
    assert doc['data'] == [daily[0], daily[1] | {'value': None}]
    instants = [dict(time='2026-01-01T08:00:00+08:00', value=2, series='a'),
                dict(time='2026-01-01T00:00:00Z', value=1, series='b')]
    args.update(data=instants, fields={'timeZone': 'America/New_York'})
    other = service.store.get((await call(args, 'instants'))['appId'])
    assert other['fields']['series'] == 'series' and other['fields']['timeZone'] == 'America/New_York'
    assert other['data'] == instants
    for patch, field in [({'fields': {'timeZone': 'no/such'}}, 'timeZone'),
                         ({'data': [instants[0], daily[0]]}, 'time'),
                         ({'data': [instants[0], {'time': instants[1]['time']}]}, 'series'),
                         ({'data': [dict(time='2026-02-29', value=1)]}, 'time'),
                         ({'data': [dict(time='2026-01-01T08:00:00', value=3)]}, 'time'),
                         ({'fields': dict(value='missing')}, 'value')]:
        failure = await call(args | patch, 'bad')
        assert failure['field'] == 'fields.' + field
    assert len(service.store.list()) == 2


async def test_html_stays_local_and_inputs_are_declared(tool):
    call, service, _ = tool
    for html in ['<script src="https://example.invalid/lib.js"></script>', '<img src="asset.png">',
                 '<style>@import "a.css";</style>', '<script>fetch("/data")</script>',
                 '<input onchange="localStorage.setItem(1,2)">']:
        assert (await call(HTML | {'html': html}))['field'] == 'html'
    assert not service.store.list()
    fields = dict(inputs={'预算': 'number', '方案': 'string'})
    assert (await call(HTML | dict(fields={'inputs': {'预算': 'int'}})))['field'] == 'fields.inputs'
    reply = await call(HTML | dict(fields=fields, libs=[]))
    assert reply['ok'] and service.store.get(reply['appId'])['fields'] == fields


async def test_reused_provider_id_does_not_merge_separate_executions(tool):
    call, _, _ = tool
    params = SHOW | {'summary': '  已用 230 GiB\n'}
    first = await call(params, 'call_0', execution_id='one')
    assert first['summary'] == '已用 230 GiB'
    assert first == await call(params, 'call_0', execution_id='one')
    second = await call(params | {'title': '另一张图'}, 'call_0', execution_id='two')
    assert first['appId'] != second['appId']


def test_standard_tree_fields_keep_children_out_of_root_total():
    rows = [{'label': '甲', 'id': 'a', 'value': 12, 'previous': 10, 'unit': 'GB', 'total': 30},
            {'label': '子项', 'id': 'b', 'parent': 'a', 'value': 6},
            {'label': '乙', 'id': 'c', 'value': 4, 'previous': 5}]
    _, data, f = normalize_view('breakdown', rows, {})
    assert (f['id'], f['parent'], f['previous'], f['unit'], f['total']) == ('id', 'parent', 'previous', 'GB', 30)
    assert sum(r[f['value']] for r in data if not r.get(f['parent'])) == 16
    assert data[1]['previous'] is None
    with pytest.raises(ValueError):
        normalize_view('breakdown', [*rows, {'label': '丙', 'value': 2, 'unit': 'MB'}], {})
