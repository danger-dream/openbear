from __future__ import annotations

import copy
import json

import pytest

from app.db.dao import MessageDAO
from app.web_admin import _WebLiveStream, _WebStreamRenderer
from tests.test_context_editor import setup
from tests.test_context_editor import web_env as web_env


async def test_save_original_preserves_transcript_and_continues_after_reload(web_env):
    env = web_env
    row, url, body, backend, executed = await setup(env)
    chat, conv = row['internal_chat_id'], row['conversation_uuid']
    original_rows = [dict(r) for r in await (await env.db.conn.execute('SELECT * FROM messages WHERE chat_id=? ORDER BY id', (chat,))).fetchall()]
    body['working']['system'] = ''
    body['working']['tools'][0]['description'] = 'edited tool'
    body['working']['entries'] = body['working']['entries'][:1]
    body['working']['entries'][0]['message']['content'] = 'edited question'
    result = await env.client.put(url, json=body)
    assert result.status == 200, await result.text()
    saved = await result.json()
    assert saved['conversation']['conversationUuid'] == conv
    assert saved['draft']['revision'] == 1
    assert saved['snapshotToken'] != body['snapshotToken']
    assert saved['baseline']['system'] == ''
    assert [e['message']['content'] for e in saved['baseline']['entries']] == ['edited question']
    assert executed == [] and backend.calls == 0
    assert [dict(r) for r in await (await env.db.conn.execute('SELECT * FROM messages WHERE chat_id=? ORDER BY id', (chat,))).fetchall()] == original_rows
    assert (await (await env.db.conn.execute('SELECT COUNT(*) FROM web_conversations')).fetchone())[0] == 1
    assert (await env.client.put(url, json=body)).status == 409
    from app.db.engine import DB
    reloaded = DB(env.db.path)
    await reloaded.connect()
    try:
        dao = MessageDAO(reloaded)
        state = await dao.load_controller_model_context(chat, conversation_uuid=conv,
            session_id=await dao.current_session_uuid(chat), protocol='chat', model='gpt', model_label='openai/gpt')
        assert state['messages'][0]['content'] == 'edited question'
    finally:
        await reloaded.close()
    for index in range(2):
        if index:
            await env.db.conn.execute('UPDATE web_conversations SET model=? WHERE conversation_uuid=?', ('openai/cheap', conv))
            await env.db.conn.commit()
        current = await env.server._conversation_row(123, conv)
        live = _WebLiveStream(conv, chat)
        await live.publish({'type': 'accepted', 'turnUuid': f'edited-{index}'})
        assert await env.server._run_web_turn(chat, 'continue', _WebStreamRenderer(live), conversation=current, root_turn_uuid=f'edited-{index}'), live.snapshot()
        sent = str(backend.seen_convos[-1])
        assert 'edited question' in sent
        assert 'original question' not in sent and 'long response' not in sent
        assert backend.seen_systems[-1] == ''
        assert backend.seen_tools[-1][0]['description'] == 'edited tool'


@pytest.mark.parametrize('mode', ['empty', 'repeated'])
async def test_save_original_empty_or_repeated_edits_do_not_resurrect_removed_messages(web_env, mode):
    row, url, body, backend, _ = await setup(web_env)
    body['working']['entries'] = []
    result = await web_env.client.put(url, json=body)
    assert result.status == 200, await result.text()
    if mode == 'repeated':
        data = await result.json()
        body = {k: data['draft'][k] for k in ('baseline', 'working', 'snapshotToken', 'mode', 'targetModel', 'revision')}
        body['working']['entries'] = [{'entryId': 'new', 'message': {'role': 'user', 'content': 'replacement'}}]
        result = await web_env.client.put(url, json=body)
        assert result.status == 200, await result.text()
    reopened = await (await web_env.client.get(url)).json()
    assert reopened['draft']['snapshotToken'] == reopened['snapshotToken']
    current = await web_env.server._conversation_row(123, row['conversation_uuid'])
    live = _WebLiveStream(row['conversation_uuid'], row['internal_chat_id'])
    await live.publish({'type': 'accepted', 'turnUuid': mode})
    assert await web_env.server._run_web_turn(row['internal_chat_id'], 'continue', _WebStreamRenderer(live), conversation=current, root_turn_uuid=mode), live.snapshot()
    assert 'original question' not in str(backend.seen_convos[-1])
    assert 'long response' not in str(backend.seen_convos[-1])
    if mode == 'repeated':
        assert 'replacement' in str(backend.seen_convos[-1])


async def test_save_original_conflicts_validation_authorization_and_rollback(web_env, monkeypatch):
    env = web_env
    row, url, body, _, _ = await setup(env)
    assert (await env.client.put(url, json={**body, 'mode': 'raw'})).status == 400
    invalid = copy.deepcopy(body)
    invalid['working']['entries'].append({'entryId': 'orphan', 'message': {'role': 'tool', 'tool_call_id': 'missing', 'content': 'bad'}})
    assert (await env.client.put(url, json=invalid)).status == 400
    env.server._web_starting_turns[row['conversation_uuid']] = True
    assert (await env.client.put(url, json=body)).status == 409
    env.server._web_starting_turns.clear()
    async with env.server.operation_locks.try_chat(row['internal_chat_id'], 'test') as acquired:
        assert acquired
        assert (await env.client.put(url, json=body)).status == 409
    foreign = await env.server._create_web_conversation(456)
    assert (await env.client.put(f"/api/conversations/{foreign['conversation_uuid']}/context-editor", json=body)).status == 404
    assert (await env.client.put(url + '/draft', json=body)).status == 200
    assert (await env.client.put(url, json=body)).status == 409
    body['revision'] = 1
    from app.context.store import WindowStore
    real_save = WindowStore.save
    async def fail(self, *args, **kwargs):
        await real_save(self, *args, **kwargs)
        raise ValueError('injected_failure')
    monkeypatch.setattr(WindowStore, 'save', fail)
    result = await env.client.put(url, json=body)
    assert result.status == 400, await result.text()
    assert (await (await env.client.get(url)).json())['snapshotToken'] == body['snapshotToken']
    assert (await (await env.db.conn.execute('SELECT COUNT(*) FROM context_editor_branches')).fetchone())[0] == 0
    assert (await (await env.db.conn.execute('SELECT COUNT(*) FROM context_windows')).fetchone())[0] == 0
    assert json.loads((await (await env.db.conn.execute('SELECT document_json FROM context_editor_drafts')).fetchone())[0])['working'] == body['working']


async def test_save_original_hides_removed_operations_clears_error_and_tracks_second_edit(web_env):
    env = web_env
    row, url, _, _, _ = await setup(env)
    chat, conv = row['internal_chat_id'], row['conversation_uuid']
    dao = MessageDAO(env.db)

    # Clear setup's 2 default messages and build a realistic two-turn conversation with web_operations + links.
    await env.db.conn.execute('DELETE FROM messages WHERE chat_id=?', (chat,))
    await env.db.conn.execute('DELETE FROM controller_model_contexts WHERE chat_id=?', (chat,))
    await env.db.conn.commit()

    m_u1 = await dao.add(chat, 'user', 'keep turn1 user', conversation_uuid=conv, turn_uuid='t1', run_root_turn_uuid='t1')
    m_a1 = await dao.add(chat, 'assistant', 'keep turn1 ok reply', conversation_uuid=conv, turn_uuid='t1', run_root_turn_uuid='t1')
    from app.llm.events import ToolCall
    m_bad_a = await dao.add(
        chat, 'assistant', 'bad tail reply',
        tool_calls=[ToolCall(id='c_bad', name='Bash', arguments='{"command":"echo done"}')],
        conversation_uuid=conv, turn_uuid='t1', run_root_turn_uuid='t1',
    )
    m_bad_t = await dao.add(
        chat, 'tool', 'done', name='Bash', tool_call_id='c_bad',
        conversation_uuid=conv, turn_uuid='t1', run_root_turn_uuid='t1',
    )
    m_u2 = await dao.add(chat, 'user', 'you hit a bug', conversation_uuid=conv, turn_uuid='t2', run_root_turn_uuid='t2')

    async def insert_op(op_id: str, op_type: str, turn_uuid: str, seq: int, *, status: str = 'completed', internal: int = 0, payload: dict | None = None):
        await env.db.conn.execute(
            '''INSERT INTO web_operations(
                   conversation_uuid, internal_chat_id, op_id, op_type, turn_uuid, parent_turn_uuid,
                   run_root_turn_uuid, display_seq, status, lifecycle, internal, source,
                   transcript_message_ids_json, revision, payload_json, created_at_ms, updated_at_ms,
                   target_type, target_id, task_uuid, run_id
               ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
            (conv, chat, op_id, op_type, turn_uuid, '', turn_uuid, seq, status, 'terminal', internal, 'controller',
             '[]', 1, json.dumps(payload or {}, ensure_ascii=False), 1000 + seq, 1000 + seq, '', '', '', ''),
        )

    async def link_op(op_id: str, mid: int):
        await env.db.conn.execute(
            'INSERT INTO web_operation_messages(conversation_uuid, op_id, message_id, relation_kind, created_at_ms) VALUES(?,?,?,?,?)',
            (conv, op_id, mid, 'transcript', 1000),
        )

    await insert_op('run:t1', 'run', 't1', 10, status='failed')
    await insert_op('msg:u1', 'user_message', 't1', 20, payload={'text': 'keep turn1 user'})
    await insert_op('asst:a1', 'assistant_message', 't1', 30, payload={'text': 'keep turn1 ok reply'})
    await insert_op('asst:bad', 'assistant_message', 't1', 40, payload={'text': 'bad tail reply'})
    await insert_op('tool:c_bad', 'tool', 't1', 50, payload={'name': 'Bash'})
    await insert_op('assistant-error:t1', 'assistant_message', 't1', 60, status='failed', payload={'text': 'Invalid tool arguments'})
    await insert_op('run:t2', 'run', 't2', 70, status='failed')
    await insert_op('msg:u2', 'user_message', 't2', 80, payload={'text': 'you hit a bug'})
    await insert_op('assistant-error:t2', 'assistant_message', 't2', 90, status='failed', payload={'text': 'Invalid tool arguments'})

    for mid in (m_u1, m_a1, m_bad_a, m_bad_t):
        await link_op('run:t1', mid)
    await link_op('msg:u1', m_u1)
    await link_op('asst:a1', m_a1)
    await link_op('asst:bad', m_bad_a)
    await link_op('tool:c_bad', m_bad_a)
    await link_op('tool:c_bad', m_bad_t)
    await link_op('run:t2', m_u2)
    await link_op('msg:u2', m_u2)

    sid = await dao.get_or_create_session_uuid(chat)
    await env.db.conn.execute(
        "UPDATE web_conversations SET status='error', current_status='出错', last_error='Invalid tool arguments' WHERE conversation_uuid=?",
        (conv,),
    )
    await env.db.conn.execute(
        'INSERT INTO web_controller_context_snapshots(chat_id, session_uuid, summary_id, known, tokens, updated_at) VALUES(?,?,?,?,?,?)',
        (chat, sid, 0, 1, 99999, 1000),
    )
    await env.db.conn.commit()

    snap = await (await env.client.get(url)).json()
    assert len(snap['baseline']['entries']) == 5
    from app.web_console.context_editor import _resolve_removed_operation_ids
    projected = snap['baseline']['entries'][:2]
    hidden = await _resolve_removed_operation_ids(env.db.conn, conv=conv, chat=chat,
        baseline_entries=projected, working_entries=[])
    assert set(hidden) == {'msg:u1', 'asst:a1'}
    working = copy.deepcopy(snap['baseline'])
    # Edit text of u1 (should NOT mutate web_operations) and delete bad tail of t1 + entire t2.
    working['entries'] = working['entries'][:2]
    working['entries'][0]['message']['content'] = 'edited turn1 user text'
    put_body = {
        'baseline': snap['baseline'],
        'working': working,
        'snapshotToken': snap['snapshotToken'],
        'mode': 'compatible',
        'targetModel': snap['targetModel'],
        'revision': 0,
    }
    res = await env.client.put(url, json=put_body)
    assert res.status == 200, await res.text()
    saved = await res.json()

    hidden_ids = set(saved['visibility']['hiddenIds'])
    assert hidden_ids == {'asst:bad', 'tool:c_bad', 'assistant-error:t1', 'msg:u2', 'assistant-error:t2'}
    assert saved['hiddenCount'] == 5
    # Kept messages and shared container stay visible, and edited text does not mutate original web_operations.
    assert 'msg:u1' not in hidden_ids and 'asst:a1' not in hidden_ids and 'run:t1' not in hidden_ids
    op_u1 = await (await env.db.conn.execute('SELECT payload_json FROM web_operations WHERE conversation_uuid=? AND op_id=?', (conv, 'msg:u1'))).fetchone()
    assert json.loads(op_u1['payload_json'])['text'] == 'keep turn1 user'
    # Conversation error state and stale context snapshot are cleared.
    conv_row = await (await env.db.conn.execute('SELECT status, current_status, last_error FROM web_conversations WHERE conversation_uuid=?', (conv,))).fetchone()
    assert (conv_row['status'], conv_row['current_status'], conv_row['last_error']) == ('idle', '就绪', '')
    assert saved['conversation']['status'] == 'idle'
    assert saved['conversation']['lastError'] == ''
    assert (await (await env.db.conn.execute('SELECT COUNT(*) FROM web_controller_context_snapshots WHERE chat_id=?', (chat,))).fetchone())[0] == 0

    # Second consecutive edit: delete a1 and verify origin_message_id still hides asst:a1 cleanly.
    working2 = copy.deepcopy(saved['baseline'])
    working2['entries'] = working2['entries'][:1]
    res2 = await env.client.put(url, json={
        'baseline': saved['baseline'],
        'working': working2,
        'snapshotToken': saved['snapshotToken'],
        'mode': 'compatible',
        'targetModel': saved['targetModel'],
        'revision': saved['draft']['revision'],
    })
    assert res2.status == 200, await res2.text()
    saved2 = await res2.json()
    assert 'asst:a1' in set(saved2['visibility']['hiddenIds'])
    assert 'msg:u1' not in set(saved2['visibility']['hiddenIds'])
    assert saved2['hiddenCount'] == 1
