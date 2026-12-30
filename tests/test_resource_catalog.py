from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import Mock

from app.conversation_files import capture, catalog, history
from app.conversation_files.paths import OUTPUT
from app.tools.base import ToolRegistry
from app.tools.files import register_file_tools
from app.web_console import artifacts_api
from tests.test_conversation_files import get, run
from tests.test_conversation_files import site as site
from tests.test_conversation_files import web_env as web_env


async def content(site, entry, status=200):
    url = f"{site.base}/resources/{entry['id']}/content"
    async with site.client.get(url, cookies=site.cookies) as response:
        assert response.status == status
        return await response.read()


async def test_same_second_delivery_requires_content_proof(site, monkeypatch):
    monkeypatch.setattr(artifacts_api, 'now_ts', lambda: 1700000000)
    monkeypatch.setattr(capture, 'time', SimpleNamespace(time=lambda: 1700000000))
    path = site.dirs[OUTPUT] / 'report.md'
    await run(site, 'Bash', {'command': 'echo v1 > "$OPENBEAR_OUTPUT_DIR/report.md"'}, call='one')
    await site.server._register_web_artifact_from_path(path, conversation=site.chat, turn_uuid='root')
    [snapshot] = (await get(site, q='report.md'))['items']
    assert snapshot['snapshot'] and snapshot['operationId'] == 'tool:one'
    url = '/resources/' + snapshot['id']
    assert (await get(site, url))['artifact']['fileState'] == 'same'
    # Even if size and timestamp match, an old capture without a digest is not proof.
    async with site.db.write_transaction() as conn:
        await conn.execute("UPDATE conversation_files SET sha256='' WHERE path=?", (str(path),))
    assert len((await get(site, q='report.md'))['items']) == 2
    await run(site, 'Bash', {'command': 'echo v2 > "$OPENBEAR_OUTPUT_DIR/report.md"'}, call='two')
    rows = (await get(site, q='report.md'))['items']
    [current] = [row for row in rows if not row['snapshot']]
    assert len(rows) == 2 and current['operationId'] == 'tool:two' and current['changes'] == 2
    assert await content(site, current) == b'v2\n'
    assert (await get(site, url))['artifact']['fileState'] == 'changed'
    assert await content(site, snapshot) == b'v1\n'
    path.unlink()
    assert (await get(site, '/resources/' + current['id']))['artifact']['missing']
    assert await content(site, snapshot) == b'v1\n'


async def test_in_place_change_not_replacement_or_link(site, tmp_path):
    await run(site, 'Bash', {'command': 'echo v1 > "$OPENBEAR_OUTPUT_DIR/draft.md"'})
    [item] = (await get(site, q='draft.md'))['items']
    path = site.dirs[OUTPUT] / 'draft.md'
    path.write_text('v2\n')
    meta = (await get(site, '/resources/' + item['id']))['artifact']
    assert not meta['missing'] and meta['fileState'] == 'changed'
    assert await content(site, item) == b'v2\n'
    other = tmp_path / 'other'
    other.hardlink_to(path)
    await content(site, item, 404)
    other.unlink()
    other.write_text('replacement')
    other.replace(path)
    await content(site, item, 404)
    path.rename(other)
    path.symlink_to(other)
    await content(site, item, 404)


async def test_keyset_counts_literal_search_and_direct_lookup(site, tmp_path, monkeypatch):
    paths = [tmp_path / f'Straße%_{i}.txt' for i in range(30)]
    async with site.db.write_transaction() as conn:
        await conn.executemany('''INSERT INTO conversation_files(conversation_uuid,kind,path,detail,created_at)
            VALUES(?,?,?,?,1700000000)''', [(site.conv, 'output' if i < 20 else 'temporary', str(p), 'diff:+ok')
                                            for i, p in enumerate(paths)])
    query = dict(group='generated', q='STRASSE%_', limit=7)
    first = await get(site, **query)
    assert first['counts'] == dict(generated=20, uploaded=0, project=0, tools=10)
    with monkeypatch.context() as patch:
        patch.setattr(catalog, '_index', Mock(side_effect=AssertionError('unexpected full index rebuild')))
        other = await site.server._create_web_conversation(123, title='unrelated')
        await run(site, 'Write', {'path': str(tmp_path / 'elsewhere'), 'content': 'other'}, chat=other)
        second = await get(site, cursor=first['nextCursor'], **query)
        last = await get(site, cursor=second['nextCursor'], **query)
        items = first['items'] + second['items'] + last['items']
        assert not last['nextCursor'] and len({item['id'] for item in items}) == len(items) == 20
        assert not (await get(site, q='STRASSE__'))['items']
        # Cold deep links must not even start a history build.
        site.server._conversation_file_history = history.HistoryIndex()
        entry = first['items'][-1]
        path = next(p for p in paths if p.name == entry['fileName'])
        path.write_text('v1')
        assert await content(site, entry) == b'v1'
        assert (await get(site, '/resources/' + entry['id'] + '/diff'))['diff'] == '+ok'
    await run(site, 'Write', {'path': str(path), 'content': 'v2'})
    await content(site, entry, 404)
    result = await site.client.get(site.base + '/resources', params=dict(query, cursor=first['nextCursor']),
                                   cookies=site.cookies)
    assert result.status == 409 and await result.text() == 'resource_page_changed'


async def test_history_incremental_revision_and_context_editor_provenance(site, tmp_path, monkeypatch):
    legacy = ToolRegistry()
    register_file_tools(legacy)
    decode = Mock(wraps=history._decode)
    monkeypatch.setattr(history, '_decode', decode)
    live = site.server._live_for(site.chat)
    await live.publish({'type': 'accepted', 'turnUuid': 'old'})
    for call in ('a', 'b'):
        args = json.dumps({'path': str(tmp_path / f'legacy-{call}.txt'), 'content': 'legacy'})
        result = await legacy.dispatch('Write', args)
        for event in ('tool_start', 'tool_result'):
            await live.publish(dict(type=event, turnUuid='old', toolCallId=call, name='Write', arguments=args, result=result))
        [item] = (await get(site, q=f'legacy-{call}'))['items']
        assert await content(site, item) == b'legacy'
        await get(site, limit=1)
    assert decode.call_count == 2
    async with site.db.write_transaction() as conn:
        await conn.execute("DELETE FROM web_operations WHERE conversation_uuid=? AND op_id='tool:a'", (site.conv,))
        await conn.execute('''UPDATE web_operations SET revision=revision+1,
            payload_json=json_set(payload_json,'$.contextEdited',1) WHERE conversation_uuid=? AND op_id='tool:b' ''',
            (site.conv,))
    await content(site, item, 404)
    assert not (await get(site))['items']
    # Branch cards only locate independently verified events. Their hand-edited
    # bodies cannot grant read access to the other path in the result.
    await site.server._publish_operation(site.conv, internal_chat_id=site.chat['internal_chat_id'],
        op_id='edit-tool:13:fork:1', op_type='tool', action='end', turn_uuid='branch', status='completed',
        lifecycle='terminal', payload={'name': 'Write', 'arguments': args, 'resultText': result, 'contextEdited': True})
    assert not (await get(site))['items']
    await run(site, 'Write', {'path': str(tmp_path / 'verified.md'), 'content': 'verified'}, turn='branch', call='fork:1')
    [inherited] = (await get(site))['items']
    assert inherited['operationId'] == 'edit-tool:13:fork:1'
    assert await content(site, inherited) == b'verified'


async def test_overview_reads_only_visible_conversation_displays_and_sources(site, monkeypatch):
    # A library association can survive a failed delivery, hiding or deleting the source.
    store = SimpleNamespace(associated=Mock(return_value=['map', 'early', 'unpublished', 'private']))
    apps = SimpleNamespace(resources=SimpleNamespace(owner=site.chat['owner_chat_id']), store=store)
    monkeypatch.setattr(site.server, 'inner_apps', apps, raising=False)
    other = await site.server._create_web_conversation(123, title='elsewhere')

    async def answer(op, app, *, chat=site.chat, internal=False, **payload):
        display = dict(intent='inline', appId=app, title=op, displayId=op, version=1, snapshot='digest')
        complete = payload.get('complete', True)
        await site.server._publish_operation(chat['conversation_uuid'], internal_chat_id=chat['internal_chat_id'],
            op_id=op, op_type='assistant_message', action='end' if complete else 'append', turn_uuid='before-window',
            status='completed' if complete else 'running', lifecycle='terminal' if complete else 'active',
            source='assistant', internal=internal,
            payload={'text': '正文不会返回', 'complete': True, 'presentations': [display], **payload})

    await answer('first', 'early')
    await answer('older', 'map')
    await answer('presentation:newer', 'map', presentationOnly=True)
    await answer('internal', 'private', internal=True)
    await answer('hidden', 'private', hidden=True)
    await answer('edited', 'private', contextEdited=True)
    await answer('failed', 'private', error=True)
    await answer('partial', 'private', complete=False)
    await answer('unassociated', 'not-here')
    await answer('other', 'private', chat=other)
    await answer('invalid', 'private', presentations=[{'appId': 'private', 'intent': 'inline'}])
    await answer('concealed', 'private')
    async with site.db.write_transaction() as conn:
        await conn.execute('INSERT INTO web_hidden_operations VALUES(?,?,1)', (site.conv, 'concealed'))
    assert 'apps' not in await get(site, view='files')
    assert not store.associated.called
    query = dict(view='files', overview=1, limit=1)
    result = await get(site, **query)
    store.associated.assert_called_once_with(site.conv)
    assert result['items'] == [] and result['total'] == 0  # File counts and cursors stay file-only.
    assert [(a['appId'], a['title'], a['operationId'], a['turnUuid']) for a in result['apps']] == [
        ('map', 'presentation:newer', 'presentation:newer', 'before-window'),
        ('early', 'first', 'first', 'before-window')]
    assert all(set(a) == {'appId', 'title', 'operationId', 'turnUuid', 'createdAt'} for a in result['apps'])
    async with site.db.write_transaction() as conn:
        await conn.execute('DELETE FROM web_operations WHERE conversation_uuid=? AND op_id=?',
                           (site.conv, 'presentation:newer'))
        await conn.execute('DELETE FROM web_hidden_operations WHERE conversation_uuid=?', (site.conv,))
    assert [a['title'] for a in (await get(site, **query))['apps']] == ['concealed', 'older', 'first']
    apps.resources.owner += 1
    assert not (await get(site, **query)).get('apps')


async def test_snapshot_visibility_and_reply_binding(site):
    path = site.workspace / 'artifacts' / 'published.txt'
    path.parent.mkdir(exist_ok=True)
    path.write_text('published')
    stored = await site.server._register_web_artifact_from_path(path, conversation=site.chat, turn_uuid='reply')
    await site.server._publish_operation(site.conv, internal_chat_id=site.chat['internal_chat_id'],
        op_id='answer', op_type='assistant_message', action='end', turn_uuid='reply', status='completed',
        lifecycle='terminal', payload={'text': stored['contentUrl']})
    [entry] = (await get(site))['items']
    assert entry['operationId'] == 'answer'
    assert (await get(site, view='files', overview=1))['items'][0]['id'] == entry['id']
    async with site.db.write_transaction() as conn:
        await conn.execute('INSERT INTO web_hidden_operations VALUES(?,?,1)', (site.conv, 'answer'))
    assert not (await get(site, view='files', overview=1))['items']
    assert (await get(site, view='files'))['items'][0]['id'] == entry['id']
    async with site.db.write_transaction() as conn:
        await conn.execute('DELETE FROM web_hidden_operations WHERE conversation_uuid=?', (site.conv,))
        await conn.execute("UPDATE web_operations SET internal=1 WHERE conversation_uuid=?", (site.conv,))
    assert not (await get(site, view='files', overview=1))['items']
    async with site.db.write_transaction() as conn:
        await conn.execute("UPDATE web_artifacts SET source_path='/tmp/uploads/draft',turn_uuid='',op_id='' WHERE artifact_uuid=?",
                           (entry['id'],))
    assert not (await get(site))['items']
    await content(site, entry, 404)
    async with site.db.write_transaction() as conn:
        await conn.execute("UPDATE web_artifacts SET turn_uuid='sent',op_id='sent-op' WHERE artifact_uuid=?", (entry['id'],))
    [upload] = (await get(site))['items']
    assert upload['group'] == 'uploaded' and upload['path'] == '' and upload['operationId'] == 'sent-op'
    async with site.db.write_transaction() as conn:
        await conn.execute('UPDATE web_artifacts SET owner_chat_id=789 WHERE artifact_uuid=?', (entry['id'],))
    assert not (await get(site))['items']
    await content(site, entry, 404)


async def test_overview_repeat_delivery_falls_back_to_visible_source_only(site):
    path = site.workspace / 'artifacts' / 'day.txt'
    path.parent.mkdir(exist_ok=True)
    path.write_text('same bytes')
    register = site.server._register_web_artifact_from_path
    stored = await register(path, conversation=site.chat, turn_uuid='turn-first')
    assert (await register(path, conversation=site.chat, turn_uuid='turn-second'))['artifactUuid'] == stored['artifactUuid']
    for key in ['first', 'second', 'upload', 'internal', 'hidden']:
        upload = key == 'upload'
        payload = {'attachments': [stored]} if upload else {'text': stored['contentUrl'], 'hidden': key == 'hidden'}
        await site.server._publish_operation(site.conv, internal_chat_id=site.chat['internal_chat_id'],
            op_id=key, op_type='user_message' if upload else 'assistant_message', action='end', turn_uuid='turn-' + key,
            status='completed', lifecycle='terminal', internal=key == 'internal', payload=payload)
    query = dict(view='files', overview=1)
    for key, source in [('first', 'upload'), ('upload', 'second'), ('second', None)]:
        async with site.db.write_transaction() as conn:
            await conn.execute('INSERT INTO web_hidden_operations VALUES(?,?,1)', (site.conv, key))
        result = await get(site, **query)
        assert [(item['operationId'], item['turnUuid']) for item in result['items']] == (
            [(source, 'turn-' + source)] if source else [])
        assert result['total'] == len(result['items'])
        assert (await get(site, view='files'))['items'][0]['operationId'] == 'first'
    async with site.db.write_transaction() as conn:
        await conn.execute('DELETE FROM web_hidden_operations WHERE conversation_uuid=? AND op_id=?', (site.conv, 'second'))
    assert (await get(site, **query))['items'][0]['operationId'] == 'second'
