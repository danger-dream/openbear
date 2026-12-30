"""From a Web turn through the real confirmation gate to the scheduling boundary."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.control_actions import ControlActionQueue
from app.db.dao import MessageDAO
from app.tools.base import ToolRegistry
from app.tools.openbear_control import register_openbear_control_tool
from app.web_console.live_stream import _WebStreamRenderer
from tests.test_inner_app_finish import DONE, calls
from tests.test_web_admin import FakeRunFactory, FakeStreamBackend, _wait_pending_interaction
from tests.test_web_admin import web_env as shared_web_env

web_env = shared_web_env


@pytest.mark.parametrize('decision', ['confirm', 'reject', 'feedback', 'save_failed'])
async def test_restart_waits_for_durable_web_response(web_env, monkeypatch, decision):
    server = web_env.server
    server.control_actions = ControlActionQueue()
    server.tools = ToolRegistry()
    register_openbear_control_tool(server.tools, server)
    server.model_selection = SimpleNamespace(current='openai/gpt')
    backend = FakeStreamBackend([
        calls(('OpenBearControl', {'action': 'restart', 'args': {'reply': '服务已检查。', 'delayS': 7}})), DONE,
    ])
    server.llm_factory = FakeRunFactory(backend, context_window=128000)
    monkeypatch.setattr(server, '_build_system_prompt_for_chat', AsyncMock(return_value='test'))
    suggestions = []
    monkeypatch.setattr(server, '_start_prompt_suggestion_task', lambda *args: suggestions.append(args))
    row = await server._create_web_conversation(123, title='restart', model='openai/gpt')
    chat = row['internal_chat_id']
    live = server._live_for(row)
    renderer = _WebStreamRenderer(live)
    scheduled = []
    if decision == 'save_failed':
        monkeypatch.setattr(renderer, 'close', AsyncMock(side_effect=OSError('cannot persist done')))

    async def schedule(svc, *, chat_id, delay_s, **kwargs):
        messages = await MessageDAO(web_env.db).recent(chat_id)
        scheduled.append((delay_s, live.status, renderer._closed, messages[-1].content, live.last_stats['modelCalls']))

    monkeypatch.setattr('app.control_actions.schedule_openbear_restart_with_completion_notice', schedule)
    await live.publish({'type': 'accepted', 'turnUuid': 'turn-restart', 'runUuid': 'run-restart'})
    task = asyncio.create_task(server._run_web_turn(chat, '重启', renderer, conversation=row, root_turn_uuid='turn-restart'))
    try:
        pending = await _wait_pending_interaction(server, row['conversation_uuid'])
        assert len(pending) == 1 and not scheduled and not server.control_actions.pending_count()
        answer = {'decision': 'confirm' if decision == 'save_failed' else decision}
        if decision == 'feedback':
            answer['text'] = '先别重启，情况有变'
        response = await server.interactions.submit(pending[0]['confirmationId'], 123, answer)
        assert response['ok']
        if decision == 'save_failed':
            with pytest.raises(OSError, match='cannot persist done'):
                await asyncio.wait_for(task, 5)
            assert not scheduled and not server.control_actions.pending_count()
            return
        assert await asyncio.wait_for(task, 5)
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
    assert not server.control_actions.pending_count()
    if decision == 'confirm':
        assert backend.calls == len(scheduled) == 1 and not suggestions
        delay, state, closed, message, count = scheduled[0]
        assert (delay, state, closed, count) == (7, 'idle', True, 1)
        assert '服务已检查' in message and '7 秒' in message
    else:
        assert backend.calls == 2 and not scheduled
        if decision == 'feedback':
            assert '情况有变' in backend.seen_convos[-1][-1]['content']
