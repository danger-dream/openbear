"""Work target persistence, ordinary controller dispatch and fail-closed enrollment checks."""
from __future__ import annotations

import json
import sys
from dataclasses import replace
from types import SimpleNamespace

import pytest

from app.context.prompt_policy import PromptToolRegistry
from app.instances import InstanceService
from app.runtime.work_device import REMOTE_TOOLS, active_device
from app.servers.schema import migrate
from app.servers.service import ServerService
from app.tools.base import ToolRegistry, ToolRuntimeContext, current_tool_context
from app.web_console.work_device import freeze
from app.webhooks.repository import many, one
from tests.test_extensions import DONE, call, request, run
from tests.test_web_admin import (  # noqa: F401
    FakeRunFactory,
    FakeStreamBackend,
    _login_cookie,
    web_env,
)

URL = '/api/work-device'


@pytest.fixture
async def devices(web_env, tmp_path):  # noqa: F811
    e = web_env
    assert (await e.client.get(URL + '?folderId=root')).status == 401
    await _login_cookie(e)
    host = e.server
    host.workspace_dir = str(tmp_path)
    host.model_selection = SimpleNamespace(current='openai/gpt')
    host.tools = ToolRegistry()
    e.service = host.servers = ServerService(e.db, host, InstanceService(e.db, host))
    await e.service.registry.migrate()
    await migrate(e.db)
    async with e.db.write_transaction() as conn:
        await conn.executemany('''INSERT INTO web_conversation_folders(folder_uuid,owner_chat_id,parent_uuid,name,workspace_dir)
            VALUES(?,?,?,'test',?)''', [('root', 123, '', ''), ('child', 123, 'root', ''),
                                      ('project', 123, '', '/existing'), ('foreign', 456, '', '')])
        for sid, owner in [('a', 123), ('b', 123), ('foreign', 456), ('ssh', 123)]:
            await conn.execute('INSERT INTO instance_servers VALUES(?,?,?,?,1,1)', (sid, owner, '{"name":"Twin"}', ''))
            if sid != 'ssh':
                await conn.execute('INSERT INTO server_nodes VALUES(?,?,?,?,1,0)',
                                   (sid, owner, 'public-' + sid, '{"info":{"platform":"darwin"}}'))
                e.service.hub.sessions[sid] = SimpleNamespace(registration=('public-' + sid, 1), info={})
    return e


async def create(e, **body):
    result = await request(e, 'post', '/api/conversations', body)
    return await e.server._conversation_row(123, result['conversation']['conversationUuid'])


async def put(e, override, **scope):
    return await request(e, 'put', URL, {**scope, 'override': override})


async def state(e, row):
    return await request(e, 'get', URL + '?conversationUuid=' + row['conversation_uuid'])


async def context(e, row):
    chat = row['internal_chat_id']
    return ToolRuntimeContext(chat_id=chat, conversation_uuid=row['conversation_uuid'], source='web',
                              work_device=await freeze(e.server, row, chat))


async def test_defaults_inheritance_and_temporary_promotion(devices):
    e = devices
    ordinary = await create(e)
    assert not (await context(e, ordinary)).work_device
    assert (await state(e, ordinary))['effective']['serverId'] == ''
    project = await create(e, folderId='project', defaultWorkServerId='a', defaultWorkEnrolledAtMs=1)
    assert (await state(e, project))['effective']['cwd'] == '/existing'
    assert (await context(e, project)).work_device.target['cwd'] == '/existing'
    temporary = await create(e, defaultWorkServerId='b', defaultWorkEnrolledAtMs=1)
    await _login_cookie(e)  # A new authenticated client sees the persisted choice.
    assert (await state(e, temporary))['override'] == {'serverId': 'b', 'cwd': '', 'asSystem': False}
    a = {'serverId': 'a', 'cwd': '/project'}
    b = {'serverId': 'b', 'cwd': '/other'}
    await put(e, a, folderId='root')
    await request(e, 'post', '/api/conversation-tree/move', {
        'kind': 'conversation', 'id': temporary['conversation_uuid'], 'targetFolderId': 'child'})
    assert (await state(e, temporary))['effective']['serverId'] == 'a'
    await put(e, b, folderId='__temporary')
    assert (await state(e, ordinary))['effective']['serverId'] == 'b'
    row = await create(e, folderId='child', defaultWorkServerId='b', defaultWorkEnrolledAtMs=1)
    data = await state(e, row)
    assert data['override'] is None and data['effective'] == {**a, 'name': 'Twin', 'online': True, 'platform': 'darwin', 'asSystem': False, 'enrolledAtMs': 1}
    assert [x['serverId'] for x in data['devices']] == ['', 'a', 'b']
    assert all(set(x) == {'serverId', 'name', 'online', 'platform', 'enrolledAtMs'} for x in data['devices'][1:])
    await put(e, b, folderId='child')
    local = {'serverId': '', 'cwd': '/explicit'}
    await put(e, local, conversationUuid=row['conversation_uuid'])
    assert (await state(e, row))['override'] == local
    cleared = await put(e, None, conversationUuid=row['conversation_uuid'])
    assert cleared['override'] is None and cleared['effective']['cwd'] == '/other'
    assert (await put(e, None, folderId='child'))['effective']['cwd'] == '/project'
    assert (await put(e, None, folderId='root'))['effective']['serverId'] == ''


async def test_system_identity_is_explicit_and_inherits_only_with_its_device(devices):
    e = devices
    system = {'serverId': 'a', 'cwd': '/srv', 'asSystem': True}
    saved = await put(e, system, folderId='root')
    assert saved['override'] == system and saved['effective']['asSystem'] is True
    row = await create(e, folderId='child', defaultWorkServerId='b', defaultWorkEnrolledAtMs=1)
    scope = {'conversationUuid': row['conversation_uuid']}
    inherited = await state(e, row)
    assert inherited['override'] is None and inherited['effective']['asSystem'] is True
    assert (await context(e, row)).work_device.target['asSystem'] is True
    for invalid in [1, 0, 'true', None]:
        await request(e, 'put', URL, {**scope, 'override': {**system, 'asSystem': invalid}}, status=400)
    await request(e, 'put', URL, {**scope, 'override': {**system, 'serverId': ''}}, status=400)
    assert (await state(e, row))['override'] is None
    await put(e, system, **scope)
    copied = await e.server._create_web_conversation(123, copy_work_device_from=row['conversation_uuid'])
    assert (await state(e, copied))['override'] == system
    for override in [{'serverId': 'b', 'cwd': ''}, {**system, 'asSystem': False}]:
        result = await put(e, override, **scope)
        assert result['override']['asSystem'] is False and result['effective']['asSystem'] is False
        assert (await context(e, row)).work_device.target['asSystem'] is False
    assert (await put(e, None, **scope))['effective']['asSystem'] is True


async def test_only_owned_ordinary_conversations_and_paired_ids(devices):
    e = devices
    for url in (URL, URL + '?folderId=root&conversationUuid=id', URL + '?folderId=child&folderId=root'):
        await request(e, 'get', url, status=400)
    await request(e, 'get', URL + '?folderId=foreign', status=404)
    await request(e, 'put', URL, {'folderId': 'root'}, status=400)
    await request(e, 'put', URL, {'folderId': 'root', 'override': {'serverId': 'a', 'cwd': 'relative'}}, status=400)
    for sid in ('Twin', 'foreign', 'local', 'ssh', 'missing'):
        await request(e, 'put', URL, {'folderId': 'root', 'override': {'serverId': sid, 'cwd': ''}}, status=404)
        await request(e, 'post', '/api/conversations', {'defaultWorkServerId': sid}, status=404)
    await request(e, 'post', '/api/conversations', {'defaultWorkServerId': None}, status=400)
    assert not await many(e.db.conn, 'SELECT * FROM web_conversations')
    assert not await many(e.db.conn, 'SELECT * FROM web_work_devices')
    for owner, fields in [(456, {}), (123, {'assistant': True}), (123, {'origin_kind': 'cron'})]:
        row = await e.server._create_web_conversation(owner, **fields)
        await request(e, 'put', URL, {'conversationUuid': row['conversation_uuid'], 'override': None}, status=404)
    e.server.config.telegram.whitelist_ids = [456]
    response = await e.client.get(URL + '?folderId=root')
    assert response.status in (401, 403)


async def test_controller_cwd_is_opt_in_and_not_process_global(devices):
    e = devices
    row = await create(e)

    async def echo(args):
        return json.dumps(args)

    for name in ('Read', 'Bash'):
        e.server.tools.add(name, '', {}, echo)
    reg = e.server.tools
    plain = await context(e, row)
    await put(e, {'serverId': '', 'cwd': '/selected'}, conversationUuid=row['conversation_uuid'])
    configured = await context(e, row)
    assert json.loads(await reg.dispatch('Bash', '{}', context=configured))['cwd'] == '/selected'
    reads = {'reads': [{'path': 'relative'}, {'path': '/absolute'}]}
    result = await reg.dispatch('Read', json.dumps(reads), context=configured)
    assert json.loads(result)['reads'] == [{'path': '/selected/relative'}, {'path': '/absolute'}]
    assert json.loads(await reg.dispatch('Read', json.dumps(reads), context=plain)) == reads
    assert await e.server._tree_effective_folder_values(123, 'project') == ('/existing', '')


async def test_real_turn_freezes_selection_after_policy_and_preserves_audit(devices, monkeypatch):
    e = devices
    row = await create(e, defaultWorkServerId='a', defaultWorkEnrolledAtMs=1)
    targets = []

    async def remote(name, args, ctx, target):
        assert target is active_device() and ctx is current_tool_context()
        targets.append(target)
        if len(targets) == 1:
            await put(e, {'serverId': 'b', 'cwd': '/changed', 'asSystem': True}, conversationUuid=row['conversation_uuid'])
        return 'remote-' + name

    async def browser(args):
        targets.append(active_device())
        return 'browser'

    async def unexpected(args):
        pytest.fail('remote target reached local handler')

    monkeypatch.setitem(sys.modules, 'app.tools.device_tools', SimpleNamespace(execute_device_tool=remote))
    for name in REMOTE_TOOLS:
        e.server.tools.add(name, name, {}, unexpected)
    e.server.tools.add('Browser', 'Browser', {}, browser)
    ctx = await context(e, row)
    await PromptToolRegistry(e.server.tools, ['Read']).dispatch('Write', '{}', context=ctx)
    assert ctx.tool_outcome.effect_state == 'not_started' and not targets
    child = replace(ctx, agent_session_uuid='agent', task_uuid='task')
    assert (await e.server.tools.dispatch_outcome('Bash', '{}', context=child)).status == 'denied'
    assert not targets

    async def system():
        return 'test'

    e.server._build_system_prompt_for_chat = system
    names = ['Read', 'Write', 'Browser', 'Edit', 'EditBatch', 'Bash']
    await run(e, row, [*[call(name, {}, 'dispatch-' + name) for name in names], DONE])
    assert len(targets) == len(names) and all(t is targets[0] for t in targets)
    assert targets[0]['serverId'] == 'a' and targets[0]['service'] is e.service
    assert targets[0]['asSystem'] is False
    assert active_device() is None
    rows = await many(e.db.conn, 'SELECT tool_name FROM tool_calls WHERE chat_id=? ORDER BY id', (row['internal_chat_id'],))
    assert [r['tool_name'] for r in rows] == names
    await run(e, row, [call('Bash', {}, 'next-call'), DONE], turn='turn-2')
    assert targets[-1]['serverId'] == 'b' and targets[-1]['cwd'] == '/changed'
    assert targets[-1]['asSystem'] is True


async def test_stale_enrollment_never_retargets_or_blocks_explicit_other_browser(devices):
    e = devices
    row = await create(e, defaultWorkServerId='a', defaultWorkEnrolledAtMs=1)
    ctx = await context(e, row)
    hub = e.service.hub
    hub.sessions['b'].incompatible = 'other-node-reached'

    async def browser(args):
        assert active_device() is ctx.work_device.target
        if args.get('params', {}).get('node') == 'b' or args.get('page'):
            return (await hub.call('b', 'browser.call', {}, 1))['error']
        # Simulate a replacement between dispatch and the actual RPC.
        hub.sessions['a'].registration = ('new-key', 2)
        with pytest.raises(PermissionError, match='work_device_registration_changed'):
            await hub.call('a', 'browser.call', {}, 1)
        return 'blocked replacement'

    async def management(args):
        assert active_device() is None
        return (await hub.call('b', 'desktop', {}, 1))['error']

    async def unexpected(args):
        pytest.fail('unavailable node fell back to controller')

    reg = e.server.tools
    reg.add('Browser', '', {}, browser)
    reg.add('Servers', '', {}, management)
    reg.add('Read', '', {}, unexpected)
    assert await reg.dispatch('Browser', '{"action":"page","params":{"op":"new"}}', context=ctx) == 'blocked replacement'
    hub.sessions.pop('a')
    assert (await reg.dispatch_outcome('Read', '{}', context=ctx)).effect_state == 'not_started'
    assert not (await state(e, row))['effective']['online']
    async with e.db.write_transaction() as conn:
        await conn.execute("UPDATE server_nodes SET public_key='new-key', enrolled_ms=2 WHERE server_id='a'")
    hub.sessions['a'] = SimpleNamespace(registration=('new-key', 2), info={})
    assert (await reg.dispatch_outcome('Read', '{}', context=ctx)).status == 'denied'
    ctx = await context(e, row)
    assert ctx.work_device.target['serverId'] == 'a' and not ctx.work_device.target['online']
    copied = await e.server._create_web_conversation(123, copy_work_device_from=row['conversation_uuid'])
    assert (await state(e, copied))['effective'] == (await state(e, row))['effective']
    await put(e, None, conversationUuid=copied['conversation_uuid'])
    for params in [{'op': 'new'}, {'op': 'new', 'node': 'a'}]:
        raw = json.dumps({'action': 'page', 'params': params})
        assert (await reg.dispatch_outcome('Browser', raw, context=ctx)).status == 'denied'
    for args in [{'action': 'page', 'params': {'op': 'new', 'node': 'b'}}, {'action': 'snapshot', 'page': 'owned'}]:
        assert await reg.dispatch('Browser', json.dumps(args), context=ctx) == 'other-node-reached'
    assert await reg.dispatch('Servers', '{}', context=ctx) == 'other-node-reached'
    async with e.db.write_transaction() as conn:
        await conn.execute("DELETE FROM server_nodes WHERE server_id='a'")
    data = await state(e, row)
    assert not data['effective']['online'] and data['override']['serverId'] == 'a'
    assert (await reg.dispatch_outcome('Read', '{}', context=await context(e, row))).status == 'denied'
    async with e.db.write_transaction() as conn:
        await conn.execute('DELETE FROM web_conversations WHERE conversation_uuid=?', (row['conversation_uuid'],))
    assert not await one(e.db.conn, 'SELECT * FROM web_work_devices')


async def test_folder_properties_stage_one_binding_and_keep_legacy_workspace(devices):
    e = devices
    project = '/api/conversation-folders/project/properties'
    root = '/api/conversation-folders/root/properties'
    child = '/api/conversation-folders/child/properties'
    async with e.db.write_transaction() as conn:
        await conn.execute('INSERT INTO server_profiles VALUES(?,?,?,1)', ('a', 123, '{"region":"JP"}'))
        await conn.execute("UPDATE server_nodes SET info_json=json_set(info_json,'$.geo.country','CA')")
    settings = (await request(e, 'get', project))['workDevice']
    assert [d.get('region') for d in settings['devices']] == [None, 'JP', 'CA']
    assert settings['effective']['cwd'] == '/existing' and settings['override'] is None
    remote = {'serverId': 'a', 'cwd': '/srv/project', 'asSystem': True}
    await request(e, 'post', project + '/impact', {'workDevice': remote})
    assert (await request(e, 'get', project))['workDevice']['override'] is None
    await request(e, 'put', project, {'workDevice': remote})
    await request(e, 'put', project, {'promptMarkdown': 'updated'})
    saved = await request(e, 'get', project)
    assert saved['workspace']['local'] == '/existing' and saved['workDevice']['override'] == remote
    await request(e, 'put', project, {'workDevice': {**remote, 'cwd': 'relative'}, 'promptMarkdown': 'bad'}, status=400)
    await request(e, 'put', project, {'workDevice': {**remote, 'serverId': 'foreign'}}, status=404)
    assert (await request(e, 'get', project))['prompt']['local'] == 'updated'
    await request(e, 'put', root, {'workDevice': remote})
    row = await create(e, folderId='child')
    assert (await request(e, 'get', child))['workDevice']['inherited']['cwd'] == '/srv/project'
    await request(e, 'put', child, {'workDevice': {'serverId': '', 'cwd': '/local/dir/..'}})
    assert (await state(e, row))['effective']['cwd'] == '/local'
    assert (await request(e, 'get', child))['workspace']['local'] == '/local'
    await request(e, 'put', child, {'workDevice': None})
    assert (await state(e, row))['effective']['asSystem'] is True
    e.server._web_starting_turns[row['conversation_uuid']] = {'turn'}
    try:
        await request(e, 'put', root, {'workDevice': None, 'promptMarkdown': 'bad'}, status=409)
        assert (await request(e, 'get', root))['prompt']['local'] == ''
        assert (await state(e, row))['effective']['serverId'] == 'a'
    finally:
        del e.server._web_starting_turns[row['conversation_uuid']]


@pytest.mark.parametrize('device', [{'serverId': ''}, {'serverId': 'a', 'asSystem': True}])
async def test_folder_path_change_keeps_running_turn_frozen(devices, device):
    e = devices
    url = '/api/conversation-folders/root/properties'
    row = await create(e, folderId='child')
    own = await create(e, folderId='child', workDevice={'serverId': '', 'cwd': '/private'})
    await request(e, 'put', url, {'workDevice': {**device, 'cwd': '/old'}})
    frozen = await context(e, row)
    e.server._web_starting_turns[row['conversation_uuid']] = {'turn'}
    try:
        change = {'workDevice': {**device, 'cwd': '/future'}}
        impact = await request(e, 'post', url + '/impact', change)
        assert impact['runningCount'] == impact['deviceChangedCount'] == 1
        assert 'deviceChangeVersion' not in impact
        assert (await state(e, row))['effective']['cwd'] == '/old'
        result = await request(e, 'put', url, {**change, 'updateSnapshots': True})
        assert result['updatedCount'] == 0 and result['skippedRunningCount'] == 1
        assert frozen.work_device.target['cwd'] == '/old'
        assert (await context(e, row)).work_device.target['cwd'] == '/future'
        assert (await state(e, own))['effective']['cwd'] == '/private'
        await request(e, 'put', url, {'workDevice': {'serverId': 'b', 'cwd': '/future'}}, status=409)
        if device['serverId']:
            await request(e, 'put', url, {'workDevice': {'serverId': 'a', 'cwd': '/future'}}, status=409)
        await request(e, 'put', url, {'workDevice': {**device, 'cwd': ''}, 'updateSnapshots': False})
        assert (await state(e, row))['effective']['cwd'] == ''
    finally:
        del e.server._web_starting_turns[row['conversation_uuid']]


@pytest.mark.parametrize('legacy', [False, True])
async def test_folder_path_compares_effective_device_of_each_running_chat(devices, legacy):
    e = devices
    url = '/api/conversation-folders/root/properties'
    row = await create(e, folderId='child', defaultWorkServerId='a', defaultWorkEnrolledAtMs=1)
    pinned = await create(e, folderId='child', workDevice={'serverId': 'b', 'cwd': '/own', 'enrolledAtMs': 1})
    local = {'workspaceDir': '/future'} if legacy else {'workDevice': {'serverId': '', 'cwd': '/future'}}
    active = e.server._web_starting_turns
    active[row['conversation_uuid']] = active[pinned['conversation_uuid']] = {'turn'}
    try:
        impact = await request(e, 'post', url + '/impact', local)
        assert impact['deviceChangedCount'] == 1
        assert impact['deviceChanges'][0]['before']['serverId'] == 'a'
        assert impact['deviceChanges'][0]['after']['serverId'] == ''
        assert impact['runningDeviceChangeCount'] == 1
        assert impact['deviceChanges'][0]['conversations'][0]['conversationUuid'] == row['conversation_uuid']
        missing = await request(e, 'put', url, local, status=409)
        assert '确认' in missing['error'] and '下一轮' in missing['error']
        assert (await state(e, row))['effective']['serverId'] == 'a'
        if not legacy:
            await request(e, 'put', url, {'workDevice': {'serverId': 'a', 'cwd': '/same'}})
            await request(e, 'put', url, {'workDevice': None})
            impact = await request(e, 'post', url + '/impact', local)
        await request(e, 'put', url, {**local, 'confirmedDeviceChange': impact['deviceChangeVersion']})
        assert (await state(e, row))['effective']['cwd'] == '/future'
        assert (await state(e, pinned))['effective']['serverId'] == 'b'
        del active[row['conversation_uuid']]
        # The remaining running chat has a manual override; it must not veto a reset.
        await request(e, 'put', url, {'workspaceDir': ''} if legacy else {'workDevice': None})
        assert (await state(e, row))['effective']['serverId'] == 'a'
    finally:
        active.pop(row['conversation_uuid'], None)
        active.pop(pinned['conversation_uuid'], None)


async def test_running_folder_confirmation_is_bound_to_targets_and_commit_time_membership(devices, monkeypatch):
    e = devices
    url = '/api/conversation-folders/root/properties'
    before = {'serverId': 'a', 'cwd': '/old'}
    await request(e, 'put', url, {'workDevice': before})
    first = await create(e, folderId='child', title='一号')
    second = await create(e, folderId='child', title='二号')
    await create(e, folderId='child', title='独立', workDevice={'serverId': '', 'cwd': '/mine'})
    a, b = first['conversation_uuid'], second['conversation_uuid']
    active = e.server._web_starting_turns
    active[a] = {'turn'}
    frozen = (await context(e, first)).work_device
    body = {'workDevice': {**before, 'asSystem': True}, 'promptMarkdown': '新设置'}
    preview = await request(e, 'post', url + '/impact', body)
    assert preview['runningDeviceChangeCount'] == 1 and preview['deviceChangedCount'] == 2
    group, = preview['deviceChanges']
    assert group['before']['asSystem'] is False and group['after']['asSystem'] is True
    assert {(item['conversationUuid'], item['title'], item['running']) for item in group['conversations']} == {
        (a, '一号', True), (b, '二号', False)}
    assert 'identities' not in json.dumps(preview) and 'registration' not in json.dumps(preview)
    confirmed = {**body, 'confirmedDeviceChange': preview['deviceChangeVersion']}
    await request(e, 'put', url, {**body, 'confirmedDeviceChange': True}, status=409)
    for changed in [{'serverId': 'b'}, {'cwd': '/other'}, {'asSystem': False}]:
        await request(e, 'put', url, {**confirmed, 'workDevice': {**body['workDevice'], **changed}}, status=409)
    # Same number of running conversations, different identity. Ending all runs invalidates a stale confirmation too.
    active[b] = active.pop(a)
    await request(e, 'put', url, confirmed, status=409)
    del active[b]
    await request(e, 'put', url, confirmed, status=409)
    active[a] = {'turn'}
    apply = e.server._tree_apply_snapshot_updates_locked

    async def start_during_save(*args, **kwargs):
        active[b] = {'another'}
        return await apply(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(e.server, '_tree_apply_snapshot_updates_locked', start_during_save)
        stale = await request(e, 'put', url, confirmed, status=409)
        assert '重新' in stale['error']
    assert (await request(e, 'get', url))['prompt']['local'] == ''
    assert not (await state(e, first))['effective']['asSystem']
    current = await request(e, 'post', url + '/impact', body)
    result = await request(e, 'put', url, {**body, 'confirmedDeviceChange': current['deviceChangeVersion'], 'updateSnapshots': True})
    assert result['updatedCount'] == 1 and result['skippedRunningCount'] == 2
    assert not frozen.target['asSystem'] and (await context(e, first)).work_device.target['asSystem']


async def test_folder_reset_rechecks_inherited_enrollment_and_legacy_controller_binding(devices):
    e = devices
    url = '/api/conversation-folders/child/properties'
    remote = {'serverId': 'a', 'cwd': '/inherited'}
    await put(e, remote, folderId='root')
    # Independent PUT did not populate workspace_dir; the legacy editor will
    # delete this controller binding even though its initial text is empty.
    await put(e, {'serverId': '', 'cwd': '/local'}, folderId='child')
    row = await create(e, folderId='child')
    e.server._web_starting_turns[row['conversation_uuid']] = {'turn'}
    legacy = {'workspaceDir': ''}
    impact = await request(e, 'post', url + '/impact', legacy)
    assert impact['runningDeviceChangeCount'] == 1
    assert impact['deviceChanges'][0]['after']['serverId'] == 'a'
    await request(e, 'put', url, legacy, status=409)
    async with e.db.write_transaction() as conn:
        await conn.execute("UPDATE server_nodes SET public_key='replacement',enrolled_ms=2 WHERE server_id='a'")
    e.service.hub.sessions['a'] = SimpleNamespace(registration=('replacement', 2), info={})
    await put(e, remote, folderId='root')  # Child is still shielded by its own controller choice.
    await request(e, 'put', url, {**legacy, 'confirmedDeviceChange': impact['deviceChangeVersion']}, status=409)
    assert (await state(e, row))['effective']['cwd'] == '/local'
    reset = {'workDevice': None}
    latest = await request(e, 'post', url + '/impact', reset)
    assert latest['deviceChanges'][0]['after']['enrolledAtMs'] == 2
    await request(e, 'put', url, {**reset, 'confirmedDeviceChange': latest['deviceChangeVersion']})
    assert (await state(e, row))['effective']['cwd'] == '/inherited'


async def test_confirmed_folder_save_freezes_running_tools_until_next_turn(devices, monkeypatch):
    e = devices
    url = '/api/conversation-folders/root/properties'
    await put(e, {'serverId': 'a', 'cwd': '/old'}, folderId='root')
    row = await create(e, folderId='child', title='运行目标冻结')
    targets = []

    async def remote(name, args, ctx, target):
        targets.append((target['serverId'], target['cwd'], target['asSystem']))
        if len(targets) == 1:
            body = {'workDevice': {'serverId': 'b', 'cwd': '/new', 'asSystem': True}}
            preview = await request(e, 'post', url + '/impact', body)
            await request(e, 'put', url, {**body, 'confirmedDeviceChange': preview['deviceChangeVersion']})
        return 'ok'

    monkeypatch.setitem(sys.modules, 'app.tools.device_tools', SimpleNamespace(execute_device_tool=remote))
    e.server.tools.add('Bash', 'Bash', {}, lambda _: pytest.fail('local dispatch'))
    # Start normally: the live stream and runner must be registered during the save.
    for calls in (['one', 'two'], ['next']):
        backend = FakeStreamBackend([*[call('Bash', {}, key) for key in calls], DONE])
        e.server.llm_factory = FakeRunFactory(backend, context_window=128000)
        result = await e.server._start_or_steer_web_conversation(row, 'go', [], e.server._live_for(row))
        assert result['ok'] and not result['queued']
        await e.server.runs.task(row['internal_chat_id'])
    assert targets == [('a', '/old', False), ('a', '/old', False), ('b', '/new', True)]


@pytest.mark.parametrize('folder', ['root', '__temporary'])
async def test_standalone_folder_device_put_requires_a_matching_running_preview(devices, folder):
    e = devices
    row = await create(e, folderId='child' if folder == 'root' else '')
    e.server._web_starting_turns[row['conversation_uuid']] = {'turn'}
    scope = {'folderId': folder}
    await put(e, {'serverId': '', 'cwd': '/ok'}, **scope)
    body = {**scope, 'override': {'serverId': 'b', 'cwd': '/next'}}
    missing = await request(e, 'put', URL, body, status=409)
    assert missing['code'] == 'work_device_confirmation_required'
    impact = missing['impact']
    assert impact['runningDeviceChangeCount'] == 1
    assert (await state(e, row))['effective']['cwd'] == '/ok'
    confirmed = {**body, 'confirmedDeviceChange': impact['deviceChangeVersion']}
    await request(e, 'put', URL, {**confirmed, 'override': {'serverId': 'a', 'cwd': '/next'}}, status=409)
    await request(e, 'put', URL, {'conversationUuid': row['conversation_uuid'], 'override': body['override'],
                                  'confirmedDeviceChange': impact['deviceChangeVersion']}, status=400)
    await request(e, 'put', URL, confirmed)
    assert (await state(e, row))['effective']['serverId'] == 'b'
    await request(e, 'put', URL, confirmed, status=409)


async def test_directory_picker_only_lists_directories_as_the_chosen_identity(devices, tmp_path, monkeypatch):
    e, url = devices, URL + '/directories'
    folder = {'folderId': 'child', 'serverId': ''}
    ws = tmp_path / 'work'
    ws.mkdir()
    (ws / '项目').mkdir()
    (ws / 'private.txt').write_text('private')
    e.server.workspace_dir = str(ws)
    result = await request(e, 'post', url, folder)
    assert result['directories'] == ['项目'] and 'private' not in str(result)
    for body in ({**folder, 'folderId': 'foreign'}, {**folder, 'serverId': 'ssh'}, {**folder, 'serverId': 'foreign'}):
        await request(e, 'post', url, body, status=404)
    for extra in ({'asSystem': True}, {'asSystem': 1}, {'path': 'relative'}, {'conversationUuid': 'also'}, {'command': 'anything'}):
        await request(e, 'post', url, {**folder, **extra}, status=400)
    calls = []
    session = e.service.hub.sessions['a']
    session.caps, session.features = {'exec': True}, {'desktop.user'}

    async def rpc(sid, method, params, timeout):
        calls.append((method, params))
        assert sid == 'a'
        if method == 'desktop.userInfo':
            if not session.features:
                return {'ok': False, 'error': 'unsupported_method'}
            data = {'session': 'login', 'kind': 'aqua', 'username': 'dev', 'locked': False,
                    'home': '/Users/dev', 'desktop': '/Users/dev/Desktop', 'downloads': '/Users/dev/Downloads'}
        elif method == 'desktop.userExec':
            data = {'exitCode': 0, 'stdout': './project\0./bad/name\0', 'stderr': '', 'timedOut': False,
                    'truncated': False, 'shell': 'bash', 'durationMs': 2}
        else:
            assert method == 'fs.list'
            data = {'entries': [{'name': 'system', 'type': 'dir', 'dir': True}, {'name': 'private.txt', 'type': 'file'},
                                {'name': 'link', 'type': 'link', 'dir': True, 'target': 'private'}]}
        return {'ok': True, 'result': data}

    monkeypatch.setattr(e.service.hub, 'call', rpc)
    node = {**folder, 'serverId': 'a'}
    assert (await request(e, 'post', url, node))['directories'] == ['project']
    literal = "/Users/dev/quotes' and $(literal)"
    await request(e, 'post', url, {**node, 'path': literal})
    assert calls[-1][1]['session'] == 'login' and calls[-1][1]['cwd'] == literal
    assert calls[-1][1]['command'] == calls[-3][1]['command'] and literal not in calls[-1][1]['command']
    assert all(method != 'fs.list' for method, _ in calls)
    session.features.clear()
    await request(e, 'post', url, node, status=409)
    assert calls[-1][0] == 'desktop.userInfo'  # No privileged fallback for an older node.
    result = await request(e, 'post', url, {**node, 'asSystem': True})
    assert result['directories'] == ['system'] and 'private' not in str(result)
    session.caps['exec'] = False
    await request(e, 'post', url, {**node, 'asSystem': True}, status=403)
    monkeypatch.setattr(e.service, 'servers_enabled', lambda: False)
    await request(e, 'post', url, folder, status=403)
    assert 'workDevice' not in (await request(e, 'get', '/api/conversation-folders/child/properties'))


async def test_work_device_move_previews_subtree_and_not_manual_overrides(devices):
    e = devices
    before = {'serverId': 'a', 'cwd': '/project'}
    after = {'serverId': 'b', 'cwd': '/next', 'asSystem': True}
    await put(e, before, folderId='root')
    # A real folder with no legacy path: only the execution target changes.
    dst = (await request(e, 'post', '/api/conversation-folders', {'name': 'dst'}))['folder']['folderId']
    await put(e, after, folderId=dst)
    leaf = (await request(e, 'post', '/api/conversation-folders', {'name': 'nested', 'parentId': 'child'}))['folder']['folderId']
    inherited = await create(e, folderId=leaf)
    pinned = await create(e, folderId='child')
    await put(e, before, conversationUuid=pinned['conversation_uuid'])
    move = {'kind': 'folder', 'id': 'child', 'targetFolderId': dst}
    route = '/api/conversation-tree/move'
    preview = await request(e, 'post', route + '/impact', move)
    assert preview['affectedCount'] == preview['deviceChangedCount'] == 1
    change, = preview['deviceChanges']
    assert change['before']['serverId'] == 'a' and change['before']['asSystem'] is False
    assert change['after']['serverId'] == 'b' and change['after']['asSystem'] is True
    assert change['after']['cwd'] == '/next'
    assert (await context(e, inherited)).work_device.target['serverId'] == 'a'
    committed = await request(e, 'post', route, move)
    assert committed['deviceChanges'] == preview['deviceChanges']
    assert (await context(e, pinned)).work_device.target['serverId'] == 'a'
    assert (await context(e, inherited)).work_device.target['asSystem'] is True
    assert (await state(e, inherited))['effective']['cwd'] == '/next'
    # A change of identity or path alone also requires the warning.
    for changed in ({**after, 'asSystem': False}, {**after, 'cwd': '/changed'}):
        await put(e, changed, folderId='root')
        impact = await request(e, 'post', route + '/impact', {**move, 'targetFolderId': 'root'})
        assert impact['affectedCount'] == impact['deviceChangedCount'] == 1
    body = {'action': 'move', 'conversationIds': [inherited['conversation_uuid']], 'targetFolderId': 'root', 'impactOnly': True}
    assert (await request(e, 'post', '/api/conversations/batch', body))['deviceChangedCount'] == 1
    delete = await request(e, 'post', f'/api/conversation-folders/{dst}/delete', {'targetFolderId': 'root', 'impactOnly': True})
    assert delete['deviceChangedCount'] == 1


async def test_work_device_legacy_nearest_beats_parent_and_default(devices):
    e = devices
    async with e.db.write_transaction() as conn:
        await conn.execute("UPDATE web_conversation_folders SET workspace_dir='/legacy' WHERE folder_uuid='child'")
    row = await create(e, folderId='child')
    remote = {'serverId': 'a', 'cwd': '/remote'}
    for change in [{'serverId': '', 'cwd': '/parent'}, remote]:
        result = await request(e, 'put', '/api/conversation-folders/root/properties', {'workDevice': change})
        assert result['affectedCount'] == 0
        assert (await state(e, row))['effective']['cwd'] == '/legacy'
        assert (await context(e, row)).work_device.target['cwd'] == '/legacy'
    await put(e, remote, conversationUuid=row['conversation_uuid'])
    assert (await context(e, row)).work_device.target['serverId'] == 'a'


async def test_work_device_workspace_only_save_stays_in_sync(devices, monkeypatch):
    e = devices
    path = '/api/conversation-folders/child/properties'
    row = await create(e, folderId='child')
    await request(e, 'put', path, {'workDevice': {'serverId': '', 'cwd': '/old'}})
    monkeypatch.setattr(e.service, 'servers_enabled', lambda: False)
    await request(e, 'put', path, {'workspaceDir': '/new'})
    assert (await context(e, row)).work_device.target['cwd'] == '/new'
    monkeypatch.setattr(e.service, 'servers_enabled', lambda: True)
    info = await request(e, 'get', path)
    assert info['workspace']['local'] == info['workDevice']['effective']['cwd'] == '/new'
    await request(e, 'put', path, {'workDevice': {'serverId': 'a', 'cwd': '/remote'}})
    await request(e, 'put', path, {'workspaceDir': '/other'})
    assert (await context(e, row)).work_device.target['serverId'] == 'a'


async def test_work_device_default_requires_same_enrollment_and_survives_moves(devices):
    e = devices
    create_url = '/api/conversations'
    hint = dict(defaultWorkServerId='a', defaultWorkEnrolledAtMs=1)
    row = await create(e, folderId='project', **hint)
    assert (await state(e, row))['effective']['cwd'] == '/existing'
    await request(e, 'post', '/api/conversation-tree/move', {
        'kind': 'conversation', 'id': row['conversation_uuid'], 'targetFolderId': ''})
    assert (await state(e, row))['effective']['serverId'] == 'a'
    async with e.db.write_transaction() as conn:
        await conn.execute("UPDATE server_nodes SET public_key='replacement',enrolled_ms=2 WHERE server_id='a'")
    e.service.hub.sessions['a'] = SimpleNamespace(registration=('replacement', 2), info={})
    for epoch in (None, 1, True, '2'):
        body = {'defaultWorkServerId': 'a'}
        if epoch is not None:
            body['defaultWorkEnrolledAtMs'] = epoch
        result = await request(e, 'post', create_url, body, status=409)
        assert result['error'] == 'work_device_registration_changed'
    assert len(await many(e.db.conn, 'SELECT * FROM web_conversations')) == 1
    assert not (await state(e, row))['effective']['online']
    new = await create(e, defaultWorkServerId='a', defaultWorkEnrolledAtMs=2)
    assert (await state(e, new))['effective']['enrolledAtMs'] == 2


async def test_work_device_draft_choice_is_atomic_and_ignores_missing_hint(devices):
    e = devices
    hint = dict(defaultWorkServerId='removed')
    await request(e, 'post', '/api/conversations', {'workDevice': {'serverId': '', 'cwd': 'relative'}}, status=400)
    await request(e, 'post', '/api/conversations', {'workDevice': {'serverId': 'b', 'cwd': '/', 'enrolledAtMs': 2}}, status=409)
    assert not await many(e.db.conn, 'SELECT * FROM web_conversations')
    for choice in ({'serverId': '', 'cwd': '/selected'}, {'serverId': 'b', 'cwd': '/chosen', 'asSystem': True, 'enrolledAtMs': 1}):
        row = await create(e, folderId='project', workDevice=choice, **hint)
        frozen = (await context(e, row)).work_device.target
        assert all(frozen[key] == value for key, value in choice.items())


async def test_work_device_send_rejects_changed_target_before_acceptance(devices):
    e = devices
    row = await create(e, folderId='child')
    await put(e, {'serverId': 'a', 'cwd': '/same'}, folderId='root')
    expected = {'serverId': 'a', 'enrolledAtMs': 1, 'cwd': '/same', 'asSystem': False}
    await put(e, {'serverId': 'a', 'cwd': '/same', 'asSystem': True}, folderId='root')
    result = await e.server._start_or_steer_web_conversation(row, 'go', [], e.server._live_for(row), expected_work_device=expected)
    assert result == {'ok': False, 'error': 'work_device_changed'}
    assert not await many(e.db.conn, 'SELECT * FROM messages')


async def test_work_device_live_paths_override_legacy_and_frozen_prompt(devices):
    e = devices
    row = await create(e, folderId='project')
    cid = row['conversation_uuid']
    await put(e, {'serverId': 'a', 'cwd': '/device/project'}, conversationUuid=cid)
    params = await e.server._prompt_template_params_live(cid)
    assert params['workspaceDir'] == str(e.server.workspace_dir)
    assert params['folderWorkspaceDir'] == '/device/project'
    old = 'Shared workspace: /shared\nCurrent working directory: /existing'
    async with e.db.write_transaction() as conn:
        await conn.execute('UPDATE sessions SET system_snapshot=? WHERE chat_id=?', (old, row['internal_chat_id']))
    e.server.config.user_message_template.enabled = True
    e.server.config.user_message_template.template = 'current=[[ folderWorkspaceDir ]]'
    backend = await run(e, row, [DONE])
    request = json.dumps(backend.seen_convos[0], ensure_ascii=False)
    assert 'current=/device/project' in request and 'controllerWorkspace' in request
    assert '本轮工作设备' in backend.seen_systems[0] and '优先' in backend.seen_systems[0]
    assert (await one(e.db.conn, 'SELECT system_snapshot FROM sessions WHERE chat_id=?', (row['internal_chat_id'],)))['system_snapshot'] == old
    await put(e, {'serverId': 'b', 'cwd': ''}, conversationUuid=cid)
    params = await e.server._prompt_template_params_live(cid)
    assert '默认目录' in params['folderWorkspaceDir'] and '/existing' not in params['folderWorkspaceDir']


async def test_work_device_controller_resources_not_rebased_under_project(devices, tmp_path, monkeypatch):
    from app.tools.files import register_file_tools
    from PIL import Image
    e = devices
    monkeypatch.chdir(tmp_path)
    e.server.workspace_dir = tmp_path / 'custom-workspace'
    row = await create(e)
    project = tmp_path / 'project'
    project.mkdir()
    await put(e, {'serverId': '', 'cwd': str(project)}, conversationUuid=row['conversation_uuid'])
    ctx = await context(e, row)
    register_file_tools(e.server.tools)
    shot = e.server.workspace_dir / 'artifacts/browser/capture.png'
    shot.parent.mkdir(parents=True)
    Image.new('RGB', (4, 4)).save(shot)
    result = await e.server.tools.dispatch_outcome('Read', json.dumps({'reads': [{'path': 'workspace/artifacts/browser/capture.png'}]}), context=ctx)
    assert result.images and 'image/png' in result.content
    for path in ['workspace/artifacts/report.txt', 'report.txt']:
        result = await e.server.tools.dispatch('Write', json.dumps({'path': path, 'content': path}), context=ctx)
        assert 'status: success' in result
    assert (project / 'report.txt').read_text() == 'report.txt'
    assert (e.server.workspace_dir / 'artifacts/report.txt').read_text() == 'workspace/artifacts/report.txt'
    assert not (project / 'workspace').exists()


async def test_work_device_offline_attachment_delivery_and_mixed_read(devices, tmp_path, monkeypatch):
    from app.tools.files import register_file_tools
    e = devices
    monkeypatch.chdir(tmp_path)
    e.server.workspace_dir = tmp_path / 'workspace'
    row = await create(e, defaultWorkServerId='a', defaultWorkEnrolledAtMs=1)
    cid = row['conversation_uuid']
    register_file_tools(e.server.tools)
    attachment = tmp_path / 'data/media/inbound/web/uploads' / cid / 'file.txt'
    attachment.parent.mkdir(parents=True)
    attachment.write_text('owned attachment')
    (tmp_path / 'project.txt').write_text('never the controller copy')
    e.service.hub.sessions.clear()
    ctx = await context(e, row)

    async def dispatch(name, **args):
        return await e.server.tools.dispatch_outcome(name, json.dumps(args), context=ctx)

    result = await dispatch('Read', path=str(attachment))
    assert 'owned attachment' in result.content
    mixed = await dispatch('Read', reads=[{'path': 'project.txt'}, {'path': str(attachment), 'force': True},
                                         {'path': str(attachment).replace(cid, 'other')}])
    assert 'owned attachment' in mixed.content and 'work_device_offline' in mixed.content
    assert 'attachment_access_denied' in mixed.content and 'never the controller copy' not in mixed.content
    assert (await dispatch('Write', path='project.txt', content='NOT ALLOWED')).status == 'denied'
    assert (tmp_path / 'project.txt').read_text() == 'never the controller copy'
    assert 'attachment_access_denied' in (await dispatch('Write', path=str(attachment), content='x')).content
    output = await dispatch('Write', path='workspace/artifacts/report.txt', content='output')
    assert 'status: success' in output.content and (e.server.workspace_dir / 'artifacts/report.txt').read_text() == 'output'
    assert 'other_conversation_artifact' in (await dispatch('Write', path='workspace/artifacts/sessions/other/report.txt', content='x')).content
    async with e.db.write_transaction() as conn:
        await conn.execute("DELETE FROM server_nodes WHERE server_id='a'")
    assert 'work_device_registration_changed' in (await dispatch('Read', path='project.txt')).content
    assert 'owned attachment' in (await dispatch('Read', path=str(attachment), force=True)).content
    e.server.config.telegram.whitelist_ids = [456]
    assert 'owned attachment' not in (await dispatch('Read', path=str(attachment), force=True)).content


async def test_work_device_restoring_inheritance_keeps_creation_fallback(devices):
    e = devices
    row = await create(e, folderId='project', defaultWorkServerId='a', defaultWorkEnrolledAtMs=1)
    cid = row['conversation_uuid']
    await put(e, {'serverId': 'b', 'cwd': '/pinned', 'asSystem': True}, conversationUuid=cid)
    copy = await e.server._create_web_conversation(123, copy_work_device_from=cid)
    await request(e, 'post', '/api/conversation-tree/move', {'kind': 'conversation', 'id': cid, 'targetFolderId': ''})
    for item in (row, copy):
        assert (await state(e, item))['effective']['asSystem'] is True
        await put(e, None, conversationUuid=item['conversation_uuid'])
        target = (await state(e, item))['effective']
        assert target['serverId'] == 'a' and target['asSystem'] is False


async def test_work_device_legacy_directory_does_not_require_controller_role_on_managed_instance(devices, monkeypatch):
    e = devices
    row = await create(e, folderId='project')
    monkeypatch.setattr(e.server.config.managed, 'enabled', True)
    monkeypatch.setattr(e.server, 'servers', None)
    assert (await context(e, row)).work_device is None


async def test_work_device_socket_rejects_stale_path_and_keeps_accepted_target(devices, monkeypatch):
    import asyncio
    e = devices
    row = await create(e, folderId='child')
    cid = row['conversation_uuid']
    await put(e, {'serverId': 'a', 'cwd': '/shown'}, folderId='root')
    expected = {'serverId': 'a', 'enrolledAtMs': 1, 'cwd': '/shown', 'asSystem': False}
    accepted = asyncio.get_running_loop().create_future()
    finish = asyncio.Event()

    async def observe(*args, accepted_work_device=None, **kwargs):
        accepted.set_result(accepted_work_device)
        await finish.wait()  # Exercise an actual running turn, not a race with completion.

    monkeypatch.setattr(e.server, '_run_web_turn', observe)
    async with e.client.ws_connect(f'/api/conversations/{cid}/ws?bootstrap=incremental') as ws:
        async def send(frame_id, work):
            await ws.send_json({'requestId': frame_id, 'type': 'send', 'text': 'hello', 'expectedWorkDevice': work})
            while True:
                event = await asyncio.wait_for(ws.receive_json(), timeout=5)
                if event.get('requestId') == frame_id:
                    return event
        rejected = await send('stale', {**expected, 'cwd': '/old'})
        assert rejected['type'] == 'error' and rejected['error'] == 'work_device_changed' and not accepted.done()
        assert (await send('fresh', expected))['type'] == 'ack'
        frozen = await asyncio.wait_for(accepted, timeout=5)
        try:
            change = {'folderId': 'root', 'override': {'serverId': 'b', 'cwd': '/next'}}
            preview = await request(e, 'put', URL, change, status=409)
            assert (await state(e, row))['effective']['serverId'] == 'a'
            await request(e, 'put', URL, {**change, 'confirmedDeviceChange': preview['impact']['deviceChangeVersion']})
            assert frozen.target['serverId'] == 'a'
            assert (await context(e, row)).work_device.target['serverId'] == 'b'
        finally:
            finish.set()
