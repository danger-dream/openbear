from types import SimpleNamespace
from uuid import uuid4

import aiosqlite
import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from app.inner_apps.http import install
from app.inner_apps.service import InnerApps
from app.inner_apps.store import Store
from app.web_console.core import _WEB_SESSION_KEY


@pytest.fixture
def service(tmp_path):
    config = SimpleNamespace(managed=SimpleNamespace(enabled=False), telegram=SimpleNamespace(whitelist_ids=[101]))
    return InnerApps(SimpleNamespace(workspace_dir=tmp_path, db=SimpleNamespace(path=tmp_path / 'test.db'), config=config))


def save(service, title):
    return service.store.save({'title': title, 'summary': '测试', 'view': 'table', 'data': [{'金额': 1}],
                               'files': {'backend/task.py': 'pass'}})


@pytest.fixture
async def main_db(service):
    async with aiosqlite.connect(':memory:') as db:
        await db.executescript('''
            CREATE TABLE web_conversations(conversation_uuid TEXT PRIMARY KEY, title TEXT, owner_chat_id INTEGER,
                assistant INTEGER DEFAULT 0, archived_at INTEGER DEFAULT 0, created_at INTEGER DEFAULT 1);
            INSERT INTO web_conversations(conversation_uuid,title,owner_chat_id) VALUES
                ('original','原始资料',101),('later','另一个会话',101),('foreign','不可见',202);
            CREATE TABLE web_operations(conversation_uuid TEXT, op_id TEXT, op_type TEXT, turn_uuid TEXT,
                status TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, payload_json TEXT);
        ''')
        service.services.db.conn = db
        yield db


async def sidebar(service):
    data = await service.owner('list', {'includeOrigins': True})
    return {row['appId']: row.get('originConversation') for row in data['apps']}


async def test_source_is_only_creation_not_reopen_or_edit(service, main_db):
    doc = dict(title='项目', summary='成本', view='table')
    key = service.store.save(doc, conversation='original')['appId']
    service.store.open(key, conversation='later')
    service.store.save(doc, app_id=key, base=1, conversation='later')
    assert (await sidebar(service))[key] == {'conversationUuid': 'original', 'title': '原始资料'}
    assert 'originConversation' not in (await service.owner('list', {}))['apps'][0]
    await main_db.execute("UPDATE web_conversations SET title='新名称' WHERE conversation_uuid='original'")
    assert (await sidebar(service))[key]['title'] == '新名称'
    await main_db.execute("DELETE FROM web_conversations WHERE conversation_uuid='original'")
    service.store.save(doc, source='import', conversation='later')
    service.store.save(doc, conversation='foreign')
    service.store.open(service.store.save(doc)['appId'], conversation='later')
    assert not any((await sidebar(service)).values())


async def test_history_requires_first_receipt_and_matching_operation(service, main_db):
    doc = dict(title='旧版', summary='同名应用', view='table')
    turn = str(uuid4())
    first = service.store.save(doc, conversation='original', request_id='present:old')
    script = service.store.save(doc, conversation='original', request_id='custom-' + turn)
    unknown = service.store.save(doc, conversation='later', request_id='other-' + turn)
    with service.store._db(write=True) as db:
        db.execute('DELETE FROM app_origins')  # pre-feature database
    later = service.store.open(first['appId'], conversation='later', request_id='present:opened')
    service.store.open(script['appId'], conversation='later')
    await main_db.executemany('INSERT INTO web_operations VALUES(?,?,?,?,?,?,?,?)', [
        ('later', 'presentation:' + later['displayId'], 'assistant_message', turn, 'completed', 1, 2, '{}'),
        ('original', 'presentation:' + first['displayId'], 'assistant_message', turn, 'completed', 1, 2, '{}'),
        ('original', 'tool:script', 'tool', turn, 'completed', script['createdAt'] - 5, script['createdAt'] + 5,
         '{"result":"' + script['appId'] + '"}'),
        ('later', 'tool:unrelated', 'tool', turn, 'completed', unknown['createdAt'] + 1, unknown['createdAt'] + 5,
         '{"result":"' + unknown['appId'] + '"}'),
    ])
    result = await sidebar(service)
    assert result[first['appId']] == result[script['appId']] == {'conversationUuid': 'original', 'title': '原始资料'}
    assert result[unknown['appId']] is None
    await main_db.execute("DELETE FROM web_operations WHERE conversation_uuid='original'")
    assert not any((await sidebar(service)).values())


async def test_sidebar_without_main_db_has_no_source(service):
    key = service.store.save(dict(title='本地', summary='旧主控', view='table'), conversation='original')['appId']
    assert (await sidebar(service))[key] is None


async def test_only_successful_owner_launch_updates_sidebar(service):
    a = save(service, '发货')['appId']
    b = save(service, '收货')['appId']
    service.store.open(a, conversation='chat')  # Present, not an owner launch
    await service.owner('get', {'appId': a})
    await service.owner('versions', {'appId': a})
    assert all(item['lastOpenedAt'] is None for item in (await service.owner('list', {}))['apps'])
    stamps = [(await service.owner('opened', {'appId': key}))['lastOpenedAt'] for key in (a, b, a)]
    assert 0 < stamps[0] < stamps[1] < stamps[2]
    await service.owner('get', {'appId': b})
    rows = Store(service.root).list()
    assert len(rows) == 2 and {row['appId']: row['lastOpenedAt'] for row in rows} == {a: stamps[2], b: stamps[1]}
    service.store.mark(b, deleted=True)
    with pytest.raises(ValueError, match='not_found'):
        await service.owner('opened', {'appId': b})


async def test_star_order_durable_independent_of_recent_and_pins(service):
    a, b, c = [save(service, name)['appId'] for name in ('甲', '乙', '丙')]
    await service.owner('pin', {'conversationUuid': 'chat', 'appId': c, 'pinned': True})
    stamp = service.store.opened(a)

    def order():
        rows = [row for row in Store(service.root).list() if row['starred']]
        return [row['appId'] for row in sorted(rows, key=lambda row: row['favoriteOrder'])]

    for key in (a, b, a):
        await service.owner('mark', {'appId': key, 'starred': True})
    assert order() == [b, a]
    assert await service.owner('reorder', {'appIds': [a, b]}) == {'ok': True}
    assert order() == [a, b]
    for ids in ([b, b], [b], [c, a], [a, b, c], 'ab', [a, {}]):
        with pytest.raises(ValueError, match='order_conflict|invalid_order'):
            await service.owner('reorder', {'appIds': ids})
    assert order() == [a, b]
    await service.owner('mark', {'appId': a, 'starred': False})
    data = await service.owner('list', {'conversationUuid': 'chat'})
    assert data['pinned'] == [c]
    assert next(row for row in data['apps'] if row['appId'] == a)['lastOpenedAt'] == stamp
    service.store.mark(b, deleted=True)
    with pytest.raises(ValueError, match='order_conflict'):
        await service.owner('reorder', {'appIds': [b]})


async def test_rename_uses_owner_endpoint_preserving_identity_and_history(service):
    doc = save(service, '原始标题')
    other = save(service, ' OpenBear ')
    key = doc['appId']
    service.store.set_state(key, 'view', {'sort': 'desc'})

    @web.middleware
    async def session(request, handler):
        request[_WEB_SESSION_KEY] = SimpleNamespace(chat_id=int(request.headers.get('Test-User', '101')))
        return await handler(request)

    app = web.Application(middlewares=[session])
    install(app, SimpleNamespace(inner_apps=service))
    async with TestClient(TestServer(app)) as client:
        path = '/api/inner-apps'
        payload = {'action': 'rename', 'appId': key, 'title': 'openbear', 'base': 1}
        for action in ('opened', 'rename', 'reorder'):
            response = await client.post(path, json={**payload, 'action': action}, headers={'Test-User': '102'})
            assert response.status == 403
        for bad in (None, ' ', 'x' * 161, 'a\nb'):
            response = await client.post(path, json={**payload, 'title': bad})
            assert response.status == 422
        response = await client.post(path, json=payload)
        assert response.status == 409 and (await response.json())['code'] == 'title_conflict'
        service.store.mark(other['appId'], deleted=True)
        response = await client.post(path, json=payload)
        assert response.status == 200
        latest = (await response.json())['doc']
        assert latest['appId'] == key and latest['title'] == 'openbear' and latest['version'] == 2
        assert latest['snapshot'] == doc['snapshot'] and latest['data'] == doc['data'] and 'files' not in latest
        assert (await client.post(path, json=payload)).status == 409
        assert (await client.post(path, json={**payload, 'base': 2})).status == 200
    assert service.store.get(key, 1)['title'] == '原始标题'
    assert service.store.get(key)['files'] == doc['files']
    assert service.store.get_state(key, 'view') == {'sort': 'desc'}
    assert len(service.store.versions(key)) == 2
    assert service.store.list()[0]['lastOpenedAt'] is None
