from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from PIL import Image

from app.conversation_files.paths import OUTPUT, TEMP, directories
from app.mcp.output import govern_text_output
from app.tools.base import ToolRegistry, ToolRuntimeContext
from app.tools.bash import register_bash_tool
from app.tools.files import register_file_tools
from tests.test_web_admin import _login_cookie
from tests.test_web_admin import web_env as web_env


@pytest.fixture
async def site(web_env, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    env = web_env
    env.cookies = {'openbear_web_session': await _login_cookie(env)}
    env.workspace = tmp_path / 'workspace'
    env.workspace.mkdir()
    env.server.workspace_dir = str(env.workspace)
    env.reg = ToolRegistry()
    env.reg.conversation_files = (env.db, env.workspace)
    register_file_tools(env.reg)
    register_bash_tool(env.reg)
    env.chat = await env.server._create_web_conversation(123, title='files')
    env.conv = env.chat['conversation_uuid']
    env.base = f'/api/conversations/{env.conv}'
    env.dirs = directories(env.workspace, env.conv)
    return env


async def run(site, name, args, *, chat=None, task='', turn='root', call=''):
    row = chat or site.chat
    conv = row['conversation_uuid']
    return await site.reg.dispatch(name, json.dumps(args), context=ToolRuntimeContext(
        chat_id=row['internal_chat_id'], conversation_uuid=conv, session_uuid=conv,
        tool_call_id=call or uuid4().hex, task_uuid=task, turn_uuid=turn))


async def get(site, path='/resources', **params):
    response = await site.client.get(site.base + path, params=params, cookies=site.cookies)
    assert response.status == 200, await response.text()
    return await response.json()


async def preview(site, *convs):
    response = await site.client.post('/api/conversations/resources/cleanup-preview',
                                      json={'conversationIds': list(convs) or [site.conv]}, cookies=site.cookies)
    assert response.status == 200, await response.text()
    return await response.json()


async def delete(site, plan=None):
    params = {'cleanupToken': plan['tokens'][site.conv]} if plan else {}
    response = await site.client.delete(site.base, params=params, cookies=site.cookies)
    assert response.status == 200, await response.text()
    return await response.json()


async def test_bash_agent_scope_declarations_and_authenticated_download(site, tmp_path):
    work = tmp_path / 'project'
    work.mkdir()
    (work / 'keep').write_text('old')
    (work / 'existing').write_text('old')
    result = await run(site, 'Bash', dict(cwd=str(work), command='''
        echo a > a.txt; echo b > existing; echo c > .env; mkdir -p "$OPENBEAR_OUTPUT_DIR/pics"
        echo graph > "$OPENBEAR_OUTPUT_DIR/pics/chart.txt"; echo d > "$OPENBEAR_TEMP_DIR/scratch"
        echo /etc/passwd
    ''', outputFiles=['keep', 'missing', 'a.txt', 'a.txt', '.env', 'existing', '../project', '/etc/passwd']))
    assert 'status: ok' in result and (work / 'a.txt').is_file()
    assert 'graph' in await run(site, 'Bash', {'command': 'cat "$OPENBEAR_OUTPUT_DIR/pics/chart.txt"'}, task='child')
    data = await get(site)
    assert data['counts'] == dict(generated=3, uploaded=0, project=1, tools=3)
    items = {r['fileName']: r for r in data['items']}
    assert 'keep' not in items and 'passwd' not in items and 'missing' not in items
    assert items['chart.txt']['kind'] == 'output' and items['a.txt']['kind'] == 'declared'
    assert any(r['taskUuid'] == 'child' for r in data['items'])
    assert not items['.env']['canOpen']
    first = await get(site, limit=1)
    second = await get(site, limit=1, cursor=first['nextCursor'])
    assert first['items'] != second['items']
    assert (await get(site, group='generated', q='PICS'))['items'] == [items['chart.txt']]
    base = site.base + '/resources/'
    for name, status in [('.env', 404), ('chart.txt', 200)]:
        url = base + items[name]['id'] + '/content'
        assert (await site.client.get(url, cookies=site.cookies)).status == status
    part = await site.client.get(url, cookies=site.cookies, headers={'Range': 'bytes=1-3'})
    assert part.status == 206 and await part.read() == b'rap'
    other = await site.server._create_web_conversation(123, title='other')
    assert (await site.client.get(url.replace(site.conv, other['conversation_uuid']), cookies=site.cookies)).status == 404
    site.client.session.cookie_jar.clear()
    assert (await site.client.get(url)).status == 401
    p = Path(items['chart.txt']['path'])
    p.unlink()
    p.symlink_to(work / 'keep')
    assert (await site.client.get(url, cookies=site.cookies)).status == 404


async def test_edits_history_copy_and_mcp(site, tmp_path):
    script = tmp_path / 'code.py'
    await run(site, 'Write', {'path': str(script), 'content': 'old\n'})
    await run(site, 'EditBatch', {'path': str(script), 'edits': [{'old_string': 'old', 'new_string': 'new'}]})
    data = await get(site)
    [file] = data['items']
    assert file['changes'] == 2 and file['hasDiff']
    resource = '/resources/' + file['id']
    assert '+new' in (await get(site, resource + '/diff'))['diff']
    assert (await get(site, resource))['artifact']['fileState'] == 'same'
    script.write_text('later')
    assert (await get(site, resource))['artifact']['fileState'] == 'changed'
    script.unlink()
    assert (await get(site, resource))['artifact']['missing']
    old_path = tmp_path / 'legacy.md'
    legacy = ToolRegistry()
    register_file_tools(legacy)
    args = json.dumps({'path': str(old_path), 'content': 'previous'})
    result = await legacy.dispatch('Write', args)
    live = site.server._live_for(site.chat)
    await live.publish({'type': 'accepted', 'turnUuid': 'legacy'})
    for event in ('tool_start', 'tool_result'):
        await live.publish(dict(type=event, turnUuid='legacy', toolCallId='written', name='Write', arguments=args, result=result))
    [old] = (await get(site, q='legacy'))['items']
    assert old['operationId'] == 'tool:written' and old['turnUuid'] == 'legacy'
    assert (await get(site, '/resources/' + old['id']))['artifact']['fileState'] == 'same'

    async def mcp(args):
        return govern_text_output('example result', SimpleNamespace(server_key='demo', original_tool_name='demo'),
                                  inline_max_chars=2, output_max_chars=4)
    site.reg.add('test_mcp', 'sample', {}, mcp)
    await run(site, 'test_mcp', {})
    assert any(r['kind'] == 'mcp' for r in (await get(site))['items'])
    assert not (await preview(site))['count']


async def test_chinese_artifact_name_survives_registration_and_download(site):
    from urllib.parse import quote

    for name in ('站点简报.md', '原始明细.md'):
        path = site.workspace / 'artifacts' / name
        path.parent.mkdir(exist_ok=True)
        path.write_text('# 数据')
        await site.server._register_web_artifact_from_path(path, conversation=site.chat, turn_uuid='turn')
    data = await get(site)
    assert sorted(i['fileName'] for i in data['items']) == ['原始明细.md', '站点简报.md']
    async with site.db.write_transaction() as conn:
        await conn.execute("UPDATE web_artifacts SET file_name='md' WHERE file_name='站点简报.md'")
    [entry] = (await get(site, q='站点简报'))['items']
    resource = site.base + '/resources/' + entry['id'] + '/content?download=1'
    result = await site.client.get(resource, cookies=site.cookies)
    assert result.status == 200
    assert quote('站点简报.md') in result.headers['Content-Disposition']
    assert await result.read() == '# 数据'.encode()


async def test_deletion_only_reclaims_planned_unchanged_private_files(site, tmp_path):
    await run(site, 'Bash', {'command': '''
        for i in scratch replaced reused delivered; do echo test > "$OPENBEAR_TEMP_DIR/$i"; done
        echo result > "$OPENBEAR_OUTPUT_DIR/keep.md"; echo original > listed.txt
    ''', 'outputFiles': ['listed.txt']})
    temp = site.dirs[TEMP]
    delivered = temp / 'delivered'
    await site.server._register_web_artifact_from_path(delivered, conversation=site.chat, turn_uuid='root')
    [entry] = (await get(site, q='delivered'))['items']
    assert entry['snapshot']
    delivered.write_text('after')
    url = site.base + '/resources/' + entry['id'] + '/content'
    assert (await (await site.client.get(url, cookies=site.cookies)).read()) == b'test\n'
    plan = await preview(site)
    assert plan['count'] == 4 and sum(i['sizeBytes'] for i in plan['items']) == plan['sizeBytes']
    (temp / 'replaced').unlink()
    (temp / 'replaced').write_text('replacement')
    other = await site.server._create_web_conversation(123, title='other')
    await run(site, 'Read', {'path': str(temp / 'reused')}, chat=other)
    await run(site, 'Write', {'path': str(temp / 'late'), 'content': 'added later'})
    result = await delete(site, plan)
    assert result['cleanup'] == {'deleted': 2, 'skipped': 2, 'failed': 0}
    assert not (temp / 'scratch').exists()
    assert (temp / 'late').exists() and delivered.exists() and (temp / 'reused').exists()
    assert (temp / 'replaced').read_text() == 'replacement'
    assert (site.dirs[OUTPUT] / 'keep.md').exists() and (tmp_path / 'listed.txt').exists()
    assert not list((tmp_path / 'data/tool_artifacts/bash-output').rglob('*.log'))
    assert not (await (await site.db.conn.execute('SELECT 1 FROM conversation_files WHERE conversation_uuid=?', (site.conv,))).fetchall())


async def test_copy_and_unchecked_delete_keep_files(site):
    await run(site, 'Bash', {'command': 'echo data > "$OPENBEAR_TEMP_DIR/keep"'})
    plan = await preview(site)
    assert plan['count'] == 2
    duplicate = await site.server._duplicate_web_conversation_data(site.chat)
    assert not (await preview(site, duplicate['conversation_uuid'], site.conv))['count']
    assert (await delete(site, plan))['cleanup']['skipped'] == 2
    assert (site.dirs[TEMP] / 'keep').exists()
    await run(site, 'Bash', {'command': 'echo data > "$OPENBEAR_TEMP_DIR/other"'}, chat=duplicate)
    assert (await preview(site, duplicate['conversation_uuid']))['count'] == 2
    response = await site.client.delete('/api/conversations/' + duplicate['conversation_uuid'], cookies=site.cookies)
    assert response.status == 200 and 'cleanup' not in await response.json()
    assert (directories(site.workspace, duplicate['conversation_uuid'])[TEMP] / 'other').exists()


async def test_batch_cleanup_regenerable_images_and_foreign_owner(site, tmp_path):
    image = tmp_path / 'data.png'
    Image.new('RGB', (4, 4), 'blue').save(image)
    await run(site, 'Read', {'path': str(image)})
    cache = next((tmp_path / 'data/tool_artifacts/images').rglob('*.png'))
    other = await site.server._create_web_conversation(123, title='other')
    foreign = await site.server._create_web_conversation(789, title='private')
    for chat in (other, foreign):
        await run(site, 'Bash', {'command': 'echo data > "$OPENBEAR_TEMP_DIR/item"'}, chat=chat)
    ids = [chat['conversation_uuid'] for chat in (site.chat, other, foreign)]
    plan = await preview(site, *ids)
    assert plan['count'] == 3 and ids[2] not in plan['tokens']
    image.unlink()
    response = await site.client.post('/api/conversations/batch', cookies=site.cookies, json={
        'action': 'delete', 'conversationIds': ids, 'cleanupTokens': plan['tokens']})
    data = await response.json()
    assert data['succeeded'] == 2 and data['failed'] == 1
    assert data['results'][0]['cleanup']['skipped'] == 1 and cache.exists()
    assert data['results'][1]['cleanup']['deleted'] == 2
    assert (directories(site.workspace, ids[2])[TEMP] / 'item').exists()


async def test_bounded_discovery_and_protected_delivery_alias(site, monkeypatch):
    monkeypatch.setattr('app.conversation_files.paths.MAX_ENTRIES', 4)
    await run(site, 'Bash', {'command': '''
        mkdir -p "$OPENBEAR_TEMP_DIR/node_modules/pkg"
        echo ignore > "$OPENBEAR_TEMP_DIR/node_modules/pkg/ignore"
        for i in 1 2 3 4 5 6; do echo report > "$OPENBEAR_OUTPUT_DIR/$i.md"; done
        echo report > "$OPENBEAR_TEMP_DIR/1.md"
    '''})
    assert (await get(site))['partial'] and not (await get(site, q='ignore'))['items']
    for directory in (OUTPUT, TEMP):
        await site.server._register_web_artifact_from_path(site.dirs[directory] / '1.md', conversation=site.chat, turn_uuid='root')
    await run(site, 'Bash', {'command': 'echo second > "$OPENBEAR_TEMP_DIR/new"'})
    files = (await preview(site))['items']
    assert [r['fileName'] for r in files if r['kind'] == 'temporary'] == ['new']


async def test_cleanup_excludes_link_and_does_not_touch_files_after_failed_delete(site):
    await run(site, 'Bash', {'command': 'echo work > "$OPENBEAR_TEMP_DIR/temp"; echo keep > "$OPENBEAR_OUTPUT_DIR/keep"'})
    temp, keep = site.dirs[TEMP] / 'temp', site.dirs[OUTPUT] / 'keep'
    plan = await preview(site)
    await site.db.conn.execute('''CREATE TRIGGER stop_delete BEFORE DELETE ON web_conversations
        BEGIN SELECT RAISE(ABORT, 'simulate rollback'); END''')
    failed = await site.client.delete(site.base, params={'cleanupToken': plan['tokens'][site.conv]}, cookies=site.cookies)
    assert failed.status >= 400 and temp.read_text() == 'work\n'
    await site.db.conn.execute('DROP TRIGGER stop_delete')
    plan = await preview(site)
    temp.unlink()
    temp.symlink_to(keep)
    response = await delete(site, plan)
    assert response['cleanup'] == {'deleted': 1, 'skipped': 1, 'failed': 0}
    assert keep.read_text() == 'keep\n' and temp.is_symlink()
