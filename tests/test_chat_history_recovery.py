"""History regressions: real HTTP handlers with a disposable SQLite database."""
from __future__ import annotations

import json

from tests.test_conversation_restart import configure_web, seed_turn, sql_rows
from tests.test_web_admin import _login_cookie, web_env as web_env


async def test_turn_suffix_preview_is_bound_to_the_actual_deleted_roots(web_env, monkeypatch):
    env = web_env
    await configure_web(env, monkeypatch)
    row = await env.server._create_web_conversation(123, title='isolated restart', model='openai/gpt')
    conv = row['conversation_uuid']
    cookie = {'openbear_web_session': await _login_cookie(env)}
    path = f'/api/conversations/{conv}/turns/remove/suffix'
    for root in ['keep', 'remove', 'later']:
        await seed_turn(env, row, root, root)
    # UI-hidden roots are still removed; queued/interruption rows are not roots.
    async with env.db.write_transaction() as conn:
        await conn.execute('INSERT INTO web_hidden_operations VALUES(?,?,1)', (conv, 'msg:later'))
        for i, flag in enumerate(('queued', 'interruption', 'hidden', 'internal')):
            await conn.execute('''INSERT INTO web_operations(conversation_uuid,op_id,op_type,turn_uuid,
                display_seq,revision,payload_json,created_at_ms,updated_at_ms)
                VALUES(?,?,'user_message',?,?,1,?,1,1)''', (conv, flag, flag, 5000 + i, json.dumps({flag: True})))

    async def preview(count):
        response = await env.client.get(path, cookies=cookie)
        assert response.status == 200, await response.text()
        assert 'no-store' in response.headers['Cache-Control']
        body = await response.json()
        assert body['turnCount'] == count
        return body['version']

    async def delete(version):
        return await env.client.delete(path, params={'expectedVersion': version}, cookies=cookie)

    version = await preview(2)
    assert await preview(2) == version
    await seed_turn(env, row, 'appended', 'added during confirmation')
    response = await delete(version)
    assert response.status == 409 and (await response.json())['error'] == 'turn_suffix_changed'
    assert len(await sql_rows(env, 'SELECT id FROM messages WHERE chat_id=?', (row['internal_chat_id'],))) == 8
    version = await preview(3)
    async with env.db.write_transaction() as conn:
        await conn.execute('UPDATE web_operations SET revision=revision+1 WHERE conversation_uuid=? AND op_id=?',
                           (conv, 'msg:appended'))
    assert (await delete(version)).status == 409  # Same count, different suffix revision.

    prepare = env.server._conversation_request_inputs

    async def changed_during_preparation(*args, **kwargs):
        result = await prepare(*args, **kwargs)
        async with env.db.write_transaction() as conn:
            await conn.execute('UPDATE web_operations SET revision=revision+1 WHERE conversation_uuid=? AND op_id=?',
                               (conv, 'msg:remove'))
        return result

    with monkeypatch.context() as patch:
        patch.setattr(env.server, '_conversation_request_inputs', changed_during_preparation)
        assert (await delete(await preview(3))).status == 409
    assert len(await sql_rows(env, 'SELECT id FROM messages WHERE chat_id=?', (row['internal_chat_id'],))) == 8
    response = await delete(await preview(3))
    assert response.status == 200, await response.text()
    assert (await response.json())['deletedRootTurns'] == ['remove', 'later', 'appended']
    assert [r['run_root_turn_uuid'] for r in await sql_rows(env, 'SELECT run_root_turn_uuid FROM messages '
        'WHERE chat_id=?', (row['internal_chat_id'],))] == ['keep', 'keep']


async def test_operation_window_resolves_owned_tool_agent_and_turn_only_sources(web_env):
    env = web_env
    cookie = {'openbear_web_session': await _login_cookie(env)}
    row = await env.server._create_web_conversation(123, title='file sources')
    conv = row['conversation_uuid']
    base = f'/api/conversations/{conv}/operations'
    for n, (kind, turn) in enumerate([('user_message', 'root'), ('tool', 'child'), ('agent', 'child')]):
        await env.db.conn.execute('''INSERT INTO web_operations(conversation_uuid,op_id,op_type,turn_uuid,
            run_root_turn_uuid,display_seq,revision,payload_json,created_at_ms,updated_at_ms)
            VALUES(?,?,?,?,'root',?,1,'{}',1,1)''', (conv, kind + ':id', kind, turn, n + 1))
    await env.db.conn.commit()
    for key in ['tool:id', 'agent:id']:
        response = await env.client.get(f'{base}/{key}/window', cookies=cookie)
        assert response.status == 200, await response.text()
        data = await response.json()
        assert data['anchorOpId'] == key
        assert [op['opType'] for op in data['operations']] == ['user_message', 'tool', 'agent']
    response = await env.client.get(f'{base}/run:root/window?sourceTurn=root', cookies=cookie)
    assert response.status == 200 and (await response.json())['anchorOpId'] == 'user_message:id'
    async with env.db.write_transaction() as conn:
        await conn.execute('INSERT INTO web_hidden_operations VALUES(?,?,1)', (conv, 'tool:id'))
        await conn.execute('DELETE FROM web_operations WHERE conversation_uuid=? AND op_id=?', (conv, 'agent:id'))
    for key in ['tool:id', 'agent:id', 'run:missing']:
        assert (await env.client.get(f'{base}/{key}/window?sourceTurn=root', cookies=cookie)).status == 404
