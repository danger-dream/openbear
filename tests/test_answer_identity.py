from __future__ import annotations

import json

import pytest

from app.agent.loop import Agent
from app.llm.events import StreamEvent, ToolCall
from app.llm.openai_responses import OpenAIResponsesBackend
from app.tools.base import ToolRuntimeContext
from app.tools.work_items import register_work_item_tool
from app.web_operations import web_event_operation_specs
from app.work_items import WorkItemsRuntime, bind_work_items_finish
from tests.test_agent_loop import FakeBackend, _echo_registry
from tests.test_tool_input_lifecycle import presentation
from tests.test_tool_input_progress import EventClient
from tests.test_web_operations_schema import _OperationStore
from tests.test_work_items import CONV, TURN, controller, seeded


async def answers(db):
    ops, _ = await _OperationStore(db)._web_operations_page('conv', limit=50, include_tool_details=False)
    return [op['payload'] for op in ops if op['opType'] == 'assistant_message']


@pytest.mark.parametrize('phase,kind,source', [('', 'candidate', 'runtime'), ('final_answer', 'final', 'provider'),
                                              ('commentary', 'progress', 'provider')])
async def test_answer_before_finish_check_survives_real_loop(presentation, phase, kind, source):
    renderer, db, events = presentation
    dao = await seeded(db)
    await dao.set_focus(CONV, TURN, ['1.2'], basis={'type': 'message', 'human': True}, actor=controller())
    ctx = ToolRuntimeContext(conversation_uuid=CONV, turn_uuid=TURN, run_root_turn_uuid=TURN, source='web')
    bind_work_items_finish(ctx, WorkItemsRuntime(dao, CONV, TURN))
    registry = _echo_registry()
    register_work_item_tool(registry, dao)
    block = ToolCall(id='c', name='WorkItem', arguments=json.dumps({'action': 'block', 'number': '1.2', 'reason': '先暂停'}))
    backend = FakeBackend([
        [StreamEvent('content', text='独立报告'), StreamEvent('finish', finish_reason='stop', details={'answerPhase': phase})],
        [StreamEvent('content', text='更新中'), StreamEvent('tool_call', tool_calls=[block]),
         StreamEvent('finish', finish_reason='tool_calls')],
        [StreamEvent('content', text='已更新'), StreamEvent('finish', finish_reason='stop')],
    ])
    result = await Agent(backend, registry).run([{'role': 'user', 'content': '调查'}], renderer, model='m', tool_context=ctx)
    assert result.model_calls == 3 and (await dao.get_row(CONV, '1.2'))['status'] == 'blocked'
    report, progress, final = await answers(db)
    assert [p['text'] for p in (report, progress, final)] == ['独立报告', '更新中', '已更新']
    assert (report['answerType'], report['answerSource'], report['continuationReason']) == (kind, source, 'work_items')
    assert progress['answerType'] == 'progress'
    assert final['answerType'] == 'final' and 'continuationReason' not in final
    cut = next(event for event in events if event['type'] == 'cut' and event.get('text') == '独立报告')
    assert web_event_operation_specs(cut)[0]['payload']['answerType'] == kind


async def test_provider_phases_follow_their_own_message(presentation):
    renderer, db, _ = presentation
    stream = []
    for i, (phase, text) in enumerate([('commentary', '正在查。'), ('final_answer', '查完了。')]):
        item = {'type': 'message', 'id': f'm{i}', 'phase': phase, 'content': []}
        stream.extend([
            {'type': 'response.output_item.added', 'item': item, 'output_index': i},
            {'type': 'response.output_text.delta', 'item_id': item['id'], 'output_index': i, 'delta': text},
            {'type': 'response.output_item.done', 'output_index': i,
             'item': {**item, 'content': [{'type': 'output_text', 'text': text}]}},
        ])
    stream.append({'type': 'response.completed', 'response': {'status': 'completed'}})
    backend = OpenAIResponsesBackend(EventClient(stream), 'https://x/v1', 'k')
    result = await Agent(backend, _echo_registry()).run([{'role': 'user', 'content': '查'}], renderer, model='m')
    assert result.text == '正在查。查完了。'
    items = await answers(db)
    assert [(p['text'], p['answerType'], p['answerSource']) for p in items] == [
        ('正在查。', 'progress', 'provider'), ('查完了。', 'final', 'provider')]
    assert 'native_output_items' not in json.dumps(items)


async def test_history_recovery_matches_only_one_standalone_message_and_never_rewrites(presentation):
    renderer, db, _ = presentation
    linked = []
    for conv, content, tools in [('conv', '表格\n\n[报告](workspace/artifacts/doc.md)', None),
                                 ('conv', '工具前说明', '[{}]'), ('different', '跨会话', None)]:
        cur = await db.conn.execute('INSERT INTO messages(chat_id,conversation_uuid,role,content,tool_calls_json) '
                                    'VALUES(-1,?,\'assistant\',?,?)', (conv, content, tools))
        linked.append(cur.lastrowid)
    for index, text in enumerate(['表格\n\n[报告](/api/conversations/conv/artifacts/file/content)', '工具前说明', '跨会话', '错误关联']):
        await renderer.live.publish({'type': 'delta', 'text': text})
        await renderer.live.publish({'type': 'cut', 'text': text})
        await db.conn.execute('UPDATE web_operations SET transcript_message_ids_json=? WHERE op_id=?',
                              (json.dumps([linked[index % 3]]), f'assistant:turn:{index}'))
    await renderer.finalize('确认')
    await db.conn.commit()
    store = _OperationStore(db)
    for ops in (await store._web_operations('conv'), (await store._web_operations_page('conv', limit=1))[0]):
        rows = [op['payload'] for op in ops if op['opType'] == 'assistant_message']
        assert [p.get('answerSource') for p in rows] == ['history', None, None, None, 'runtime']
    cur = await db.conn.execute("SELECT payload_json FROM web_operations WHERE op_id='assistant:turn:0'")
    assert 'answerSource' not in json.loads((await cur.fetchone())[0])


async def test_message_phase_arriving_on_item_done_is_not_lost_before_tools(presentation):
    renderer, db, _ = presentation
    client = EventClient([
        {'type': 'response.output_text.delta', 'output_index': 0, 'item_id': 'm', 'delta': '独立结论'},
        {'type': 'response.output_item.done', 'output_index': 0,
         'item': {'id': 'm', 'type': 'message', 'phase': 'final_answer',
                  'content': [{'type': 'output_text', 'text': '独立结论'}]}},
        {'type': 'response.output_item.done', 'output_index': 1,
         'item': {'type': 'function_call', 'id': 'fc', 'call_id': 'c', 'name': 'echo', 'arguments': '{}'}},
        {'type': 'response.completed', 'response': {'status': 'completed'}},
    ])
    backend = OpenAIResponsesBackend(client, 'https://x/v1', 'k')
    script = [e async for e in backend.stream([], model='m')]
    fake = FakeBackend([script, [StreamEvent('content', text='补充'), StreamEvent('finish', finish_reason='stop')]])
    await Agent(fake, _echo_registry()).run([{'role': 'user', 'content': '查'}], renderer, model='m')
    first, second = await answers(db)
    assert (first['answerType'], first['answerSource']) == ('final', 'provider')
    assert (second['answerType'], second['answerSource']) == ('final', 'runtime')
