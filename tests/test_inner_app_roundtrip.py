"""In-process inner-app round trips. No server, executor or external resources."""
import asyncio
from types import SimpleNamespace

import pytest

from app.inner_apps.service import InnerApps


def service(tmp_path):
    return InnerApps(SimpleNamespace(db=SimpleNamespace(path=tmp_path / 'fake.db'), workspace_dir=tmp_path))


async def test_view_state_is_conditional_on_revision_and_app_version(tmp_path):
    apps = service(tmp_path)
    doc = apps.store.save(dict(view='html', title='试算', summary='示例', html='<p>试算</p>'))
    app = doc['appId']
    # Older stores have a plain state value, not a revision.
    apps.store.set_state(app, 'view', {'value': 4})
    opening = await apps.owner('get', dict(appId=app))
    assert opening['state'] == {'value': 4}
    params = dict(appId=app, version=1, stateRevision=opening['stateRevision'])
    results = await asyncio.gather(*(apps.owner('state', dict(params, state={'value': n}))
                                     for n in (11, 17)), return_exceptions=True)
    assert [str(item) for item in results if isinstance(item, ValueError)] == ['state_conflict']
    saved = await apps.owner('get', dict(appId=app))
    winner = next(i for i, result in enumerate(results) if isinstance(result, dict))
    assert saved['state'] == {'value': (11, 17)[winner]}
    assert saved['stateRevision'] == results[winner]['stateRevision'] != opening['stateRevision']
    apps.store.save(doc, app_id=app, base=1)
    with pytest.raises(ValueError, match='version_conflict'):
        await apps.owner('state', dict(params, stateRevision=saved['stateRevision'], state={}))
    for bad in ({}, {'version': 2}, {'version': 2, 'stateRevision': True}):
        with pytest.raises(ValueError):
            await apps.owner('state', dict(bad, appId=app, state={}))
    assert (await apps.owner('get', dict(appId=app)))['state'] == saved['state']


async def test_exact_view_state_limit_and_readback(tmp_path):
    apps = service(tmp_path)
    app = apps.store.save(dict(view='html', title='试算', summary='示例'))['appId']
    params = dict(appId=app, version=1, stateRevision=0)
    # {"x":""} occupies eight UTF-16 code units in the wire JSON.
    text = '文' * 18000 + '🔍' * 23764
    receipt = await apps.owner('state', dict(params, state={'x': text}))
    with pytest.raises(ValueError, match='too_large'):
        await apps.owner('state', dict(params, stateRevision=receipt.get('stateRevision'), state={'x': text + '!'}))
    assert (await apps.owner('get', dict(appId=app)))['state'] == {'x': text}


def test_continuous_guest_activity_past_thirty_minutes_and_hard_expiry(tmp_path):
    from unittest.mock import patch

    from app.inner_apps.sharing import ledger

    db = ledger.Ledger(tmp_path)
    stamp = 1_800_000_000_000
    with patch.object(ledger, 'now', lambda: stamp):
        created = db.execute(db.create, 'demo', dict(hours=1, replaceId=''), {'version': 1})
        token = created['path'].split('#')[-1]
        active, idle = [db.execute(db.open, token)['session'] for _ in range(2)]
        for _ in range(239):
            stamp += 15_000
            assert db.execute(db.session, active)['expires'] == created['expiresAt']
        with pytest.raises(ValueError, match='unavailable'):
            db.execute(db.session, idle)
        stamp += 15_000
        with pytest.raises(ValueError, match='unavailable'):
            db.execute(db.session, active)


def test_table_edit_preserves_only_the_original_visible_columns(tmp_path):
    import json

    from app.inner_apps.present import _check_args, _save
    from app.inner_apps.selection import freeze, resolve_selection

    apps = service(tmp_path)
    visible = {'物品': '纸', '价格': 80, '数量': 3}
    doc = apps.store.save(dict(title='物品', summary='详情', view='compare',
                               fields={'columns': list(visible), 'metrics': ['数量'], 'label': '物品', 'id': 'key'},
                               data=[dict(visible, key='hidden', extra='not selected')]))

    def read(d):
        ref = freeze(apps.store, dict(d, indices=[0]))
        return json.loads(resolve_selection(apps.services.db, ref)[1])['records']

    for old, new in [('<div id="plot">', '<div id="plot" style="color:red">'), ('color:red', 'color:blue')]:
        args = _check_args(dict(action='update', appId=doc['appId'], base=doc['version'], summary='调整颜色',
                                edits=[dict(old=old, new=new)]))
        doc = _save(apps.store, args, {}, None)
        assert read(doc) == [visible]
    # Unrelated HTML cannot opt in by declaring a similar-looking map.
    unrelated = apps.store.save(dict(doc, fields={'columns': ['物品', 'extra'], 'label': '物品'}))
    assert read(unrelated) == [{'物品': '纸'}]


def test_masked_paths_preserve_references_without_mutating_the_owner(tmp_path):
    from app.inner_apps.sharing.policy import prepare

    items = [{'id': '/home/demo/a', 'label': 'A', 'value': 20},
             {'id': '/home/demo/b', 'parent': '/home/demo/a', 'label': 'B', 'value': 20}]
    doc = service(tmp_path).store.save(dict(view='breakdown', data=items, title='示例', summary='合成',
                                            fields={k: k for k in ('id', 'parent', 'label', 'value')}))
    _, projection, count = prepare(doc, dict(version=1, interactive=True, title='分享', maskPaths=True))
    a, b = projection['data']
    assert count and a['id'] == b['parent'] and a['id'] != b['id']
    assert '/home' not in str(projection) and doc['data'] == items and not projection['operations']


def test_trend_projection_preserves_mapping_without_disclosing_unselected_series(tmp_path):
    from app.inner_apps.sharing.policy import prepare

    time = '2026-01-01T00:00:00Z'
    rows = [{'time': time, 'value': 2, 'group': '计划'}, {'time': time, 'value': 8, 'group': '实际'}]
    fields = dict(time='time', value='value', series='group', timeZone='America/New_York',
                  units={'计划': 'kg', '实际': 'kg', 'hidden': 'ignored'})
    doc = service(tmp_path).store.save(dict(view='trend', data=rows, fields=fields, title='示例', summary='合成'))
    partial = dict(version=1, title='分享', columns=['time', 'value'], table=False)
    config, table, _ = prepare(doc, partial)
    assert config['table'] and prepare(doc, dict(config, version=1))[1] == table
    assert table['view'] == 'table' and table['fields']['timeZone'] == fields['timeZone']
    assert table['fields']['unit'] == 'kg' and table['fields']['seriesOmitted']
    assert '计划' not in str(table) and '实际' not in str(table) and not table['operations']
    assert table['data'] == [{'time': time, 'value': 2}, {'time': time, 'value': 8}]
    _, trend, _ = prepare(doc, dict(partial, columns=['time', 'group', 'value']))
    assert trend['view'] == 'trend' and trend['fields'] == dict(fields, units={'计划': 'kg', '实际': 'kg'})
    assert trend['data'] == rows and not trend['operations']
    mixed = dict(doc, fields=dict(fields, units={'计划': 'kg', '实际': 'g'}))
    without_group = prepare(mixed, partial)[1]
    assert without_group['rowUnits'] == ['kg', 'g'] and '计划' not in str(without_group)
    explicit = prepare(mixed, dict(partial, table=True, columns=['time', 'group', 'value']))[1]
    assert explicit['fields']['timeZone'] == fields['timeZone'] and explicit['rowUnits'] == ['kg', 'g']
    single = dict(doc, data=table['data'], fields=dict(value='value', time='time', units={'value': 'kg'}))
    assert prepare(single, partial)[1]['fields']['units'] == {'value': 'kg'}


async def test_settings_shortcut_has_its_own_replayable_publication(tmp_path):
    from app.inner_apps.store import display_for
    from app.inner_apps.tools import dispatch
    from app.tools.base import ToolRuntimeContext
    from app.web_console.live_stream import _WebLiveStream, _WebStreamRenderer
    from app.web_operations import web_event_operation_specs

    apps = service(tmp_path)
    original = apps.store.save(dict(view='html', title='示例', summary='测试'))
    seen = {}

    async def publish(event):
        if event.get('type') != 'presentation':
            return event
        spec, = web_event_operation_specs(event)
        seen.setdefault(spec['op_id'], spec['payload']['presentations'][0])
        return dict(event, opId=spec['op_id'])

    args = dict(action='configure', appId=original['appId'], section='share')
    for turn in ('first', 'next'):
        live = _WebLiveStream('demo', 1, event_sink=publish)
        await live.publish(dict(type='accepted', turnUuid=turn))
        renderer = _WebStreamRenderer(live)
        ctx = ToolRuntimeContext(source='web', conversation_uuid='demo', turn_uuid=turn,
                                 tool_call_id='configure', publish_presentation=renderer.publish_presentation)
        if turn == 'first':
            await apps.queue(ctx, display_for(original))
        result = await dispatch(apps, args, ctx)
        assert result == await dispatch(apps, args, ctx)
    assert [d.get('section') for d in seen.values()] == [None, 'share', 'share']


async def test_batch_read_failure_or_skip_never_directly_finishes(tmp_path):
    from app.agent.direct_finish import DirectFinish
    from app.inner_apps.store import encode
    from app.runtime.tool_result import ToolOutcome
    from app.tools.base import ToolRegistry, ToolRuntimeContext
    from app.tools.files import register_file_tools

    registry = ToolRegistry()
    register_file_tools(registry, output_limit_bytes=2048)
    existing = tmp_path / 'example.txt'
    existing.write_text('ok')
    large = tmp_path / 'large.txt'
    large.write_text('sample\n' * 1000)
    missing = tmp_path / 'missing.txt'
    receipt = dict(ok=True, finish=True, delivery='queued', summary='示例', appId='a', version=1, displayId='d')
    context = ToolRuntimeContext(publish_presentation=lambda *_: None, presentations={'a': receipt})
    for files, success in [([missing, missing], False), ([existing, missing], False),
                           ([large, existing], False), ([existing, existing], True)]:
        args = encode({'reads': [{'path': str(path), 'force': True} for path in files]})
        result = await registry.dispatch_outcome('Read', args, context=context)
        finish = DirectFinish()
        finish.observe('Read', args, result)
        finish.observe('Present', '{"action":"show"}', ToolOutcome(encode(receipt), 'completed'))
        assert bool(finish.conclusion(context)) is success
    # A legacy reader can return the envelope but cannot attest to every part.
    finish = DirectFinish()
    finish.observe('Read', args, ToolOutcome(result.content, 'completed'))
    finish.observe('Present', '{"action":"show"}', ToolOutcome(encode(receipt), 'completed'))
    assert not finish.conclusion(context)


def test_studio_browser_uses_owner_receipts_and_terminal_watch():
    from app.inner_apps.studio.page import render

    source = '''<output>检查中</output><script>
      (async()=>{
        const {result}=await ob.call('read');
        if (result.content !== '演示') throw Error();
        const short=await ob.call('short');
        if (short.state !== 'completed' || !short.runId || short.result !== null) throw Error();
        const run=await ob.call('work');
        if (!run.runId || run.result !== null || run.state !== 'queued') throw Error();
        let done=false;
        ob.watch(run.runId,run.seq,t=>{done=t.runId===run.runId && t.state==='completed' && t.seq>run.seq && t.result===0});
        const stop=ob.watch(run.runId,()=>{throw Error()});stop();
        setTimeout(()=>{if(!done)throw Error()},30);
      })();
    </script>'''
    actions = [dict(name='read', handler='ob:document.read'),
               dict(name='short', handler='python:backend/main.py:run'),
               dict(name='work', handler='python:backend/main.py:run', mode='task')]
    cases = {'read': {'result': {'content': '演示'}}, 'short': {'result': None}, 'work': {'result': 0}}
    result = render(source, {}, cases, actions)
    if result['status'] == 'unavailable':
        pytest.skip('Requires local Chrome and Playwright')
    assert result['status'] == 'passed' and result['mockCalls'] == 9, result
