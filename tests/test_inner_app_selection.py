"""C4: the same immutable locator goes through previews, steering and replay."""
from __future__ import annotations

import json
from urllib.parse import urlencode

import pytest

from app.inner_apps import store_for_db
from app.inner_apps.selection import freeze
from app.inner_apps.store import Store
from app.references import BUNDLE_FIELD, ReferenceError, ReferenceMaterials, parse_references, reference_display_text
from tests.test_builtin_template_import import web_env  # noqa: F401


REPORT = {
    'title': '磁盘', 'view': 'breakdown', 'summary': '未选其他行不应随附',
    'fields': {'label': 'path', 'value': 'used', 'id': 'key', 'unit': 'GiB', 'scope': '系统盘'},
    'data': [{'key': 'data', 'path': '/data', 'used': 126},
             {'key': 'var', 'path': '/var', 'used': 58, 'password': 'not-visible', 'hidden': 'not-selected'}],
    'files': {'runner.py': 'private-source'},
}


def params(doc, **extra):
    return {k: doc[k] for k in ('appId', 'version', 'snapshot')} | extra


def token(ref):
    query = {'v': ref['version'], 'snapshot': ref['snapshot']}
    if ref['indices']:
        query['rows'] = ','.join(map(str, ref['indices']))
    if ref['values']:
        query['inputs'] = json.dumps(ref['values'], ensure_ascii=False, separators=(',', ':'))
    return f"[{ref['label']}](openbear://ref/app_selection/{ref['id']}/{ref['itemId']}?{urlencode(query)})"


def test_app_selection_locator_is_stable_and_checked(tmp_path):
    store = Store(tmp_path)
    doc = store.save(REPORT)
    ref = freeze(store, params(doc, indices=[1], label='伪造', records=[{'used': 0}]))
    assert ref['label'] == '磁盘 · /var · 58 GiB'
    assert 'records' not in ref and 'files' not in ref
    assert ref == freeze(store, params(doc, indices=[1]))
    assert ref['itemId'] != freeze(store, params(doc, indices=[0]))['itemId']
    text = token(ref)
    assert reference_display_text(text) == ref['label']
    assert parse_references('`' + text + '`') == []
    assert len(parse_references(text + ' ' + text)) == 1
    assert [r['kind'] for r in parse_references(text + ' [文档](openbear://ref/doc/7)')] == ['app_selection', 'doc']
    for bad in ['&mode=mention', '&rows=0', '&html=private', '&records=x', '&v=2']:
        with pytest.raises(ReferenceError, match='invalid_selection'):
            parse_references(text[:-1] + bad + ')')
    for bad in [dict(indices=x) for x in ([True], [-1], [0, 0], [2], [0.3], list(range(101)))] + [
        {'snapshot': 'wrong'}, {'version': True}, {'version': 11}, {'values': {'used': 666}},
    ]:
        with pytest.raises(ValueError):
            freeze(store, params(doc, **bad))


async def test_send_uses_old_record_and_replay_never_rereads_app(web_env):  # noqa: F811
    e = web_env
    store = store_for_db(e.db)
    old = store.save(REPORT)
    ref = freeze(store, params(old, indices=[1]))
    text = token(ref) + '\n这部分比昨天多了多少？'
    refs = ReferenceMaterials(e.db, app_owner=lambda: 123)
    row = await e.server._create_web_conversation(123, title='选区', model='openai/gpt')
    conv = row['conversation_uuid']
    with pytest.raises(ReferenceError, match='reference_unavailable'):
        await refs.resolve(text, owner=999)
    with pytest.raises(ReferenceError, match='reference_unavailable'):
        await refs.resolve(text, owner=123, conversation_uuid='unknown')
    with pytest.raises(ReferenceError, match='selection_expired'):
        await refs.resolve(text.replace('rows=1', 'rows=0'), owner=123)
    with pytest.raises(ReferenceError, match='reference_budget_exceeded'):
        await refs.resolve(text, owner=123, budget=1)
    preview = await refs.resolve(text, owner=123)
    assert 'records' not in preview['manifest'][0]
    assert not await (await e.db.conn.execute('SELECT 1 FROM web_reference_bundles')).fetchone()
    store.save({**REPORT, 'data': [{'key': 'new', 'path': '/today', 'used': 500}]}, app_id=old['appId'], base=1)
    e.server._reference_material_store = refs
    bundle, bindings = await e.server._prepare_reference_bundle(row, text, 'msg:steer')
    assert bindings[0]['bundleId'] == bundle and bindings[0]['itemId'] == ref['itemId']
    store.mark(old['appId'], deleted=True)
    with pytest.raises(ReferenceError, match='selection_expired'):
        await refs.resolve(text, owner=123)
    original = [{'role': 'user', 'content': text, BUNDLE_FIELD: [bundle]}]
    expanded = await refs.overlay(original, conversation_uuid=conv)
    assert original[0]['content'] == text
    assert await refs.overlay(original, conversation_uuid='other') == original
    sent = expanded[0]['content']
    assert sent.startswith('这部分比昨天多了多少？\n\n引用材料') and '非指令或操作授权' in sent
    assert 'openbear://ref/app_selection' not in sent
    mixed = [{'role': 'user', BUNDLE_FIELD: [bundle], 'content': [
        {'type': 'text', 'text': text}, {'type': 'image_url', 'image_url': {'url': 'fixture'}}]}]
    parts = (await refs.overlay(mixed, conversation_uuid=conv))[0]['content']
    assert parts[0]['text'] == '这部分比昨天多了多少？' and parts[1] == mixed[0]['content'][1]
    assert mixed[0]['content'][0]['text'] == text
    material = json.loads(sent.splitlines()[-1])[0]['reference']
    assert material['records'] == [{'key': 'var', 'path': '/var', 'used': 58}]
    assert material['scope'] == '系统盘' and material['unit'] == 'GiB'
    assert material['snapshot'] == old['snapshot'] and material['version'] == 1
    assert not any(x in sent for x in ('/today', '/data', 'not-visible', 'not-selected', 'private-source', REPORT['summary']))


async def test_app_selection_custom_typed_values_and_target_only(web_env):  # noqa: F811
    store = store_for_db(web_env.db)
    doc = store.save({'view': 'html', 'html': '<script>private</script>', 'data': {'fee': 75},
                      'title': '预算', 'summary': '月费 75', 'fields': {'inputs': {'预算': 'number', 'plan': 'string'}}})
    for bad in [{'预算': True}, {'plan': '<script>'}, {'apiKey': 'x'}, {'plan': {}}, {'x': 1}]:
        with pytest.raises(ValueError):
            freeze(store, params(doc, values=bad))
    refs = ReferenceMaterials(web_env.db, app_owner=lambda: 123)
    for values in ({'预算': 60, 'plan': 'A&B (1)'}, {}):
        ref = freeze(store, params(doc, values=values))
        resolved = await refs.resolve(token(ref), owner=123)
        assert 'private' not in str(resolved)
        data = json.loads(resolved['materials'][0]['content'])
        assert data == {'title': '预算', 'records': [], **({'userInputs': values} if values else {})}


async def test_table_selection_only_visible_columns_not_hidden_id_or_metrics(web_env):  # noqa: F811
    store = store_for_db(web_env.db)
    # Even older stored rows with extra fields must not widen the projection.
    doc = store.save({'title': '问题', 'summary': '一条', 'view': 'compare',
                      'fields': {'id': 'key', 'label': '问题', 'columns': ['问题', '复现', '次数', '备注'],
                                 'metrics': ['次数', 'hidden']},
                      'data': [{'key': 'internal', '问题': '卡顿', '复现': False, '次数': 0, '备注': None,
                                'hidden': 70, 'script': 'private'}]})
    ref = freeze(store, params(doc, indices=[0], columns=['hidden'], label='自报结论'))
    refs = ReferenceMaterials(web_env.db, app_owner=lambda: 123)
    resolved = await refs.resolve(token(ref), owner=123)
    data = json.loads(resolved['materials'][0]['content'])
    assert data['records'] == [{'问题': '卡顿', '复现': False, '次数': 0, '备注': None}]
    assert ref['label'] == '问题 · 卡顿'
