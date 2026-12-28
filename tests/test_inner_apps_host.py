import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.extensions import hidden_tools
from app.inner_apps.service import InnerApps
from app.inner_apps.tools import dispatch
from app.tools.base import ToolRuntimeContext
from app.web_console.live_stream import _WebLiveStream, _WebStreamRenderer
from tests.test_extensions import DONE, call, created, env, request  # noqa: F401
from tests.test_web_admin import FakeRunFactory, FakeStreamBackend, web_env  # noqa: F401


@pytest.fixture
async def host(env, tmp_path):  # noqa: F811
    app = InnerApps(SimpleNamespace(db=env.db, servers=None, config=env.server.config, workspace_dir=tmp_path))
    app.register(env.server.tools)
    env.server.inner_apps = app
    await app.start()
    try:
        yield env
    finally:
        await app.close()


async def test_app_delivery_is_discoverable_before_enabling_studio(host):
    from app.memory.builtin import BuiltinMemoryClient

    extensions = host.server.extensions
    schemas = host.server.tools.schemas(scope='main')
    visible = {t['name']: t for t in await extensions.filter_schemas('new', schemas)}
    assert 'Apps' not in visible and 'RequestExtension' in visible
    assert 'Apps' in visible['Present']['description'] and 'HTML/CSS/JS' in visible['Present']['description']
    template = Path('prompts/openbear-system.tpl').read_text(encoding='utf-8')
    memory = BuiltinMemoryClient(host.db)
    params = {'toolNames': list(visible), 'extensionCatalog': [vars(e) for e in extensions.catalog()]}
    prompt = await memory.render_system_prompt(params, template_content=template)
    assert '[[ERROR:' not in prompt and 'with or without a backend' in prompt
    assert '不代表让你现在做出目标应用' in prompt and '沿用已谈定的交付对象' in prompt
    assert '第一版就是可操作的原型' in prompt and '原应用上迭代' in prompt
    assert 'Present.open' in prompt and '附件不能替代内应用' in prompt
    without = await memory.render_system_prompt({'toolNames': ['Read']}, template_content=template)
    assert 'Present.show' not in without and 'Present.open' not in without
    description = next(t['description'] for t in schemas if t['name'] == 'Apps')
    assert 'draft(title,appId,base)' in description and 'Present.open' in description


async def test_present_prototype_can_be_revised_in_studio_and_reopened_in_place(host, monkeypatch):
    monkeypatch.setattr('app.inner_apps.studio.render', lambda *_: {'status': 'unavailable'})
    store = host.server.inner_apps.store
    displays = {}

    async def invoke(tool, action, **params):
        ctx = ToolRuntimeContext(source='web', conversation_uuid='owner', turn_uuid=action,
                                 tool_call_id=action, presentations=displays)
        out = await host.server.tools.dispatch_outcome(tool, json.dumps(dict(action=action, **params)), context=ctx)
        assert out.status == 'completed', out.content
        return json.loads(out.content)

    title = '任务中心'
    original = '<button>模拟重试</button>'
    first = await invoke('Present', 'show', title=title, summary='模拟任务', view='html', html=original)
    app = first['appId']
    store.mark(app, starred=True)
    displays.clear()
    draft = await invoke('Apps', 'draft', title=title, appId=app, base=first['version'])
    entry = Path(draft['workdir']) / 'ui/index.html'
    assert entry.read_text() == original
    entry.write_text(original + '<button>只看失败</button>')
    report = await invoke('Apps', 'check', draftId=draft['draftId'])
    assert report['passed'] and not report['businessExecuted']
    saved = await invoke('Apps', 'commit', draftId=draft['draftId'], checkId=report['checkId'], summary='增加过滤')
    assert (saved['appId'], saved['version']) == (app, 2) and not displays
    await invoke('Present', 'open', appId=app, version=2)
    assert displays[app]['version'] == 2 and store.get(app)['html'] == entry.read_text()
    item, = store.list()
    assert item['appId'] == app and item['starred'] and store.get(app, 1)['html'] == original


async def test_web_turn_publishes_before_final_and_keeps_pins(host):
    e = host
    names = e.server.tools.names(scope='main')
    assert 'Present' in names and 'Present' not in hidden_tools(names, None)
    assert 'Apps' in hidden_tools(names, None)
    assert 'Present' not in e.server.tools.names(scope='agent')
    row = await created(e, '磁盘占用')
    cid = row['conversation_uuid']
    args = dict(action='show', title='磁盘占用', summary='数据占 126 GiB', view='breakdown',
                data={'json': [{'name': '/data', 'size': 126}, {'name': '/var', 'size': 58}]},
                fields={'label': 'name', 'value': 'size', 'unit': 'GiB'})
    backend = FakeStreamBackend([call('Present', args), DONE])
    backend.protocol = 'chat'
    e.server.llm_factory = FakeRunFactory(backend, context_window=128000)
    live = _WebLiveStream(cid, row['internal_chat_id'], event_sink=e.server._publish_web_operation_event)
    await live.publish({'type': 'accepted', 'turnUuid': 'root-app'})
    await live.publish({'type': 'user', 'turnUuid': 'root-app', 'text': '空间都被什么占了？'})
    assert await e.server._run_web_turn(row['internal_chat_id'], '空间都被什么占了？', _WebStreamRenderer(live),
                                        conversation=row, root_turn_uuid='root-app')
    rows = await e.db.conn.execute_fetchall("SELECT payload_json FROM web_operations WHERE op_type='assistant_message'")
    displays = [item for r in rows for item in json.loads(r[0]).get('presentations', [])]
    assert len(displays) == 1
    display = displays[0]
    assert any(json.loads(r[0]).get('presentationOnly') for r in rows)
    assert not e.server.inner_apps.store.pending_displays()
    assert display['title'] == args['title'] and 'data' not in display
    api = '/api/inner-apps'
    key = {'appId': display['appId']}
    current = await request(e, 'post', api, {'action': 'get', **key})
    assert current['doc']['data'] == args['data']['json']
    assert 'files' not in current['doc']
    await request(e, 'post', api, {'action': 'pin', **key, 'conversationUuid': cid, 'pinned': True})
    data = await request(e, 'post', api, {'action': 'list', 'conversationUuid': cid})
    assert data['pinned'] == [display['appId']]
    state = await e.server._chat_payload(row['internal_chat_id'], row)
    assert state['pinnedApps'] == [{**key, 'version': 1, 'title': args['title']}]
    assert (await request(e, 'post', api, {'action': 'list', 'conversationUuid': 'other'}))['pinned'] == []
    ref = await request(e, 'post', api, {'action': 'selection', **key, 'version': 1,
                                        'snapshot': display['snapshot'], 'indices': [1]})
    assert ref['kind'] == 'app_selection' and '/var' in ref['label']
    from tests.test_inner_app_selection import token
    preview = await request(e, 'post', '/api/references/preview', {'conversationUuid': cid, 'text': token(ref)})
    assert preview['bindings'][0]['kind'] == 'app_selection'
    await live.publish({'type': 'accepted', 'turnUuid': 'pinned'})
    assert await e.server._run_web_turn(row['internal_chat_id'], '继续看这张图', _WebStreamRenderer(live),
                                        conversation=row, root_turn_uuid='pinned')
    latest = str(backend.seen_convos[-1][-1]['content'])
    assert latest.count('本会话固定的内应用') == 1 and display['appId'] in latest and '/data' not in latest
    await request(e, 'post', api, {'action': 'restore', **key, 'version': 1, 'base': 2}, status=409)


async def test_model_grant_and_resource_binding_are_independent(host):
    service = host.server.inner_apps
    manifest = {'resources': {'target': {'kind': 'server'}}, 'actions': [{
        'name': 'capacity', 'handler': 'ob:storage.capacity', 'requires': [{'slot': 'target'}]}]}
    doc = service.store.save(dict(title='容量', summary='展示可用容量', view='html', html='<p>容量</p>', manifest=manifest))
    ref = dict(appId=doc['appId'], version=1)
    ctx = ToolRuntimeContext(source='web', conversation_uuid='private')
    command = dict(action='call', **ref, operation='capacity', args={}, requestId='test')
    await service.owner('bind', {**ref, 'bindings': {'target': 'local'}})
    with pytest.raises(ValueError, match='permission_required'):
        await dispatch(service, command, ctx)
    await service.owner('model', {**ref, 'operations': ['capacity']})
    assert (await dispatch(service, command, ctx))['result']['totalBytes'] > 0
    with pytest.raises(ValueError, match='invalid_input'):
        await dispatch(service, dict(command, args={'target': 'other'}), ctx)
    await service.owner('bind', {**ref, 'bindings': {}})
    assert not (await dispatch(service, {'action': 'search', 'query': '容量'}, ctx))['items']


async def test_progress_does_not_consume_queued_view():
    events = []

    async def sink(event):
        events.append(event)
        return event

    renderer = _WebStreamRenderer(_WebLiveStream('chat', 1, event_sink=sink))
    renderer.presentations['one'] = {'summary': '剩余 70 GiB', 'version': 2}
    await renderer.on_answer_phase('commentary', new_message=True)
    await renderer.finalize('处理中')
    assert 'presentations' not in events[-1]
    await renderer.on_answer_phase('final_answer', new_message=True)
    await renderer.finalize('')
    assert events[-1]['text'] == '剩余 70 GiB' and len(events[-1]['presentations']) == 1
    assert not renderer.presentations


async def test_selection_edit_chain_keeps_binding_and_worker_receipt(host):
    from app.memory.builtin import BuiltinMemoryClient
    from tests.test_inner_app_execution import needs, wait

    service = host.server.inner_apps
    needs(service.runner)
    mem = service.services.mem = BuiltinMemoryClient(host.db)
    marker = 'owner-example-777'
    await mem.tool_call('secret', {'action': 'set', 'name': '示例账号',
                                   'kvJson': json.dumps([{'key': 'label', 'value': marker}])})
    account, = (await service.owner('choices', {'kind': 'secret'}))['items']
    assert marker not in str(account)
    action = {'name': 'size', 'handler': 'python:backend/main.py:run', 'mode': 'task', 'effect': 'compute',
              'requires': [{'slot': 'account', 'ability': 'secret.read'}]}
    page = '<b>v0</b>'
    doc = service.store.save(dict(title='样例', summary='长度', view='html', html=page,
        files={'backend/main.py': "def run(args, ctx):\n    return len(ctx.bindings['account']['label'])"},
        manifest={'resources': {'account': {'kind': 'secret'}}, 'actions': [action]}))
    app = doc['appId']
    await service.owner('bind', dict(appId=app, version=1, bindings={'account': account['id']}))
    for n in range(20):
        ctx = ToolRuntimeContext(source='web', conversation_uuid='test', turn_uuid=f'edit{n}', tool_call_id=str(n))
        update = dict(action='update', appId=app, base=n+1, summary='样式调整',
                      edits=[{'old': f'v{n}', 'new': f'v{n+1}'}])
        out = await host.server.tools.dispatch_outcome('Present', json.dumps(update), context=ctx)
        data = json.loads(out.content)
        assert data['ok'] and data['appId'] == app and data['version'] == n+2
        assert data['snapshot'] == doc['snapshot']
    assert len(service.store.list()) == 1 and service.store.get(app, 1)['html'] == page
    params = dict(appId=app, version=21, operation='size', args={}, requestId='measure')
    receipt = await service.owner('call', params)
    record = await wait(service.runner, receipt)
    assert record['result'] == len(marker) and marker not in str(record)
    assert (await service.owner('call', params))['runId'] == receipt['runId']


@pytest.mark.parametrize('interruption', ['saved', 'published', 'error', 'stopped'])
async def test_early_display_survives_interruption_without_running_again(host, interruption):
    from app.inner_apps.store import display_for

    service = host.server.inner_apps
    row = await created(host, '未结束的回答')
    cid = row['conversation_uuid']
    live = _WebLiveStream(cid, row['internal_chat_id'], event_sink=host.server._publish_web_operation_event)
    await live.publish({'type': 'accepted', 'turnUuid': 'review'})
    await live.publish({'type': 'user', 'turnUuid': 'review', 'text': '哪些需要处理？'})
    doc = service.store.save({'title': '审查', 'summary': '先处理两项', 'view': 'compare',
                              'data': [{'项目': '通信', '等级': '高'}], 'fields': {'columns': ['项目', '等级']}},
                             conversation=cid, delivery_turn='review')
    display = display_for(doc)
    if interruption != 'saved':
        renderer = _WebStreamRenderer(live)
        assert await renderer.publish_presentation(display, 'review')
        assert await renderer.publish_presentation(display, 'review')
    if interruption in ('error', 'stopped'):
        await live.publish({'type': interruption, 'error': '已中断'})
    assert len(service.store.pending_displays()) == 1
    await service.recover_displays(host.server)
    await service.recover_displays(host.server)
    assert not service.store.pending_displays()
    rows = await host.db.conn.execute_fetchall("SELECT revision,turn_uuid,payload_json FROM web_operations WHERE op_id=?",
                                               ('presentation:' + doc['displayId'],))
    assert len(rows) == 1 and tuple(rows[0])[:2] == (1, 'review')
    assert json.loads(rows[0][2])['presentations'] == [display]
    assert len(service.store.versions(doc['appId'])) == 1


async def test_table_save_keeps_text_and_order_without_importing_code(host):
    service = host.server.inner_apps
    source = {'headers': ['编号', '状态'], 'rows': [['02', '已复现'], ['01', '<b>待核实</b>']],
              'html': '<script>void 0</script>'}
    first = await service.owner('save_table', source)
    assert first == await service.owner('save_table', source)
    app_id = first['display']['appId']
    doc = service.store.get(app_id)
    assert doc['view'] == 'compare' and not doc['html'] and not doc['manifest']['actions']
    assert doc['data'] == [{'编号': '02', '状态': '已复现'}, {'编号': '01', '状态': '<b>待核实</b>'}]
    assert not service.store.pending_displays()
    for headers in [['重复', '重复'], ['编号', '密码']]:
        with pytest.raises(ValueError):
            await service.owner('save_table', {**source, 'headers': headers})
    service.store.mark(app_id, deleted=True)
    assert (await service.owner('save_table', source))['display']['appId'] != app_id


async def test_delivery_rejection_and_lost_ack_are_distinct(host):
    from app.inner_apps.store import display_for
    service = host.server.inner_apps
    row = await created(host, '重复编号')
    cid = row['conversation_uuid']
    live = host.server._live_for(row)
    renderer = _WebStreamRenderer(live)
    await live.publish({'type': 'accepted', 'turnUuid': 't'})
    await live.publish({'type': 'user', 'turnUuid': 't', 'text': '比较'})

    async def rejected(display, turn):
        return False

    ctx = ToolRuntimeContext(source='web', conversation_uuid=cid, turn_uuid='t', publish_presentation=rejected)
    for sent in (False, True):
        doc = service.store.save({'title': '审查', 'summary': '两项', 'view': 'compare'},
                                 conversation=cid, delivery_turn='t')
        display = display_for(doc)
        if sent:
            assert await renderer.publish_presentation(display, 't')
            await service.queue(ctx, display)
            assert ctx.presentations[doc['appId']] == display
        else:
            with pytest.raises(ValueError, match='delivery_failed'):
                await service.queue(ctx, display)
        assert not service.store.pending_displays()


async def test_owner_confirmation_is_versioned_revocable_and_not_model_access(host, monkeypatch):
    service = host.server.inner_apps
    ops = [{'name': name, 'handler': 'python:backend/main.py:run', **({'effect': effect} if effect else {})}
           for name, effect in [('list', 'read'), ('find', 'read'), ('put', 'write'), ('run', 'external'), ('old', None)]]
    body = dict(title='目录', summary='测试', view='html', html='<main></main>', manifest={'actions': ops})
    app = service.store.save(body)['appId']
    ref = dict(appId=app, version=1)
    access = (await service.owner('get', ref))['doc']['ownerAccess']
    assert access['mode'] == 'ask' and access['queries'] == ['list', 'find']
    params = dict(**ref, scope=access['scope'])
    calls = []

    async def submit(doc, op, args, **kwargs):
        calls.append(op['name'])
        return {'runId': 'simulated'}

    monkeypatch.setattr(service.runner, 'submit', submit)

    async def invoke(op):
        return await service.owner('call_saved', dict(**params, operation=op, requestId='test'))

    with pytest.raises(ValueError, match='permission_changed'):
        await invoke('list')
    await service.owner('owner_access', dict(**params, mode='read'))
    assert (await service.owner('settings', ref))['ownerAccess']['mode'] == 'read'
    await invoke('list')
    await invoke('find')
    for op in ('put', 'old', 'run'):
        with pytest.raises(ValueError, match='permission_changed'):
            await invoke(op)
    await service.owner('owner_access', dict(**params, mode='all'))
    await invoke('put')
    with pytest.raises(ValueError, match='permission_required'):
        await service.call(dict(**params, operation='put'), context=ToolRuntimeContext(source='web'))
    for change in ('revoke', 'bind', 'untrust', 'delete'):
        if change == 'revoke':
            await service.owner('owner_access', dict(**params, mode='ask'))
        elif change == 'bind':
            await service.owner('bind', dict(**ref, bindings={}))
        else:
            flag = 'trusted' if change == 'untrust' else 'deleted'
            service.store.mark(app, **{flag: flag == 'deleted'})
            service.store.mark(app, **{flag: flag != 'deleted'})
        with pytest.raises(ValueError, match='permission_changed'):
            await invoke('find')
        await service.owner('owner_access', dict(**params, mode='all'))
    service.store.save(dict(body, summary='新版'), app_id=app, base=1)
    assert (await service.owner('settings', ref))['ownerAccess']['mode'] == 'ask'
    with pytest.raises(ValueError, match='version_conflict'):
        await invoke('list')
    with pytest.raises(ValueError, match='permission_changed'):
        await service.owner('owner_access', dict(params, version=2, mode='all'))
    imported = service.store.save(body, source='import')
    with pytest.raises(ValueError, match='permission_required'):
        await service.owner('owner_access', dict(params, appId=imported['appId'], mode='all'))
    assert calls == ['list', 'find', 'put']
