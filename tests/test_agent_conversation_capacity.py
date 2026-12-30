"""Conversation capacity at the dispatch and controller wait boundaries."""
import asyncio
from dataclasses import replace

import pytest

from app.llm.base import AgentResult
from tests.test_agent_continuity import call, env  # noqa: F401
from tests.test_agent_wait_oversight import _run_turn, _setup, _tool_results, _wait_calls
from tests.test_web_admin import FakeStreamBackend, web_env  # noqa: F401


@pytest.mark.parametrize('limit', [1, 5])
async def test_each_conversation_can_fill_its_own_slots(env, limit):
    dao, registry, backend, ctx, manager = env
    manager.configure(max_concurrent_tasks=limit)
    gate = asyncio.Event()
    entered = asyncio.Queue()
    notifications = asyncio.Queue()

    async def complete(*args, **kwargs):
        entered.put_nowait(True)
        await gate.wait()
        return AgentResult(text='done')

    backend.complete = complete
    first = replace(ctx, task_notification=notifications.put)
    second = replace(first, session_uuid='conversation-b', conversation_uuid='conversation-b')

    async def launch(context):
        return await call(registry, 'Agent', {'prompt': 'Respond once', 'tools': []}, context)

    async def fill(context):
        for _ in range(limit):
            launched = await launch(context)
            assert launched['ok'] and launched['detached']
            await asyncio.wait_for(entered.get(), 2)

    try:
        await fill(first)
        extra = await launch(replace(first, turn_uuid='next', run_root_turn_uuid='next'))
        await fill(second)
        assert manager.execution_slots_in_use == limit * 2
        assert extra['status'] == extra['task']['status'] == 'queued'
        assert extra['queue']['inUse'] == extra['queue']['limit'] == limit
        assert (await dao.get_task(extra['taskUuid'])).model_call_count == 0
        assert entered.empty()
        gate.set()
        await asyncio.wait_for(entered.get(), 2)
        for _ in range(limit * 2 + 1):
            assert (await asyncio.wait_for(notifications.get(), 3))['status'] == 'completed'
        assert entered.empty() and manager.execution_slots_in_use == 0
    finally:
        gate.set()
        await asyncio.gather(*manager.scheduler.tasks(), return_exceptions=True)


async def test_full_conversation_receipt_is_not_running(env):
    _, registry, backend, ctx, manager = env
    manager.configure(max_concurrent_tasks=1)
    notifications = asyncio.Queue()
    ctx = replace(ctx, task_notification=notifications.put)
    gate = asyncio.Event()

    async def complete(*args, **kwargs):
        await gate.wait()
        return AgentResult(text='done')

    backend.complete = complete
    try:
        await call(registry, 'Agent', {'prompt': 'hold', 'tools': []}, ctx)
        extra = await call(registry, 'Agent', {'prompt': 'wait', 'tools': []}, ctx)
        assert extra['status'] == extra['task']['status'] == 'queued'
        assert extra['queue']['inUse'] == extra['queue']['limit'] == 1
        await manager.stop(extra['taskUuid'])
        assert manager.execution_slots_in_use == 1
    finally:
        gate.set()
        await asyncio.gather(*manager.scheduler.tasks(), return_exceptions=True)
        assert (await asyncio.wait_for(notifications.get(), 3))['status'] == 'completed'
        assert notifications.empty()


async def test_event_only_reports_capacity_once_and_keeps_waiting(web_env, monkeypatch):
    import app.web_console.chat_runtime as runtime

    server, root = web_env.server, 'root-capacity'
    manager, dao = server.agents, server.agent_dao
    manager.configure(max_concurrent_tasks=1)
    monkeypatch.setattr(runtime, 'POLL_SECONDS', 0.01)
    release = asyncio.Event()
    started = asyncio.Event()

    async def hold():
        async with manager.execution_slot('occupied', session_uuid=conv):
            await release.wait()

    async def run(tid):
        started.set()
        await dao.update_task(tid, status='running', expected_statuses=('queued',))
        await dao.update_task(tid, status='completed', output={'summary': 'done'}, finish=True,
                              expected_statuses=('running',))

    async def before_wait(index):
        if index == 3:
            assert not started.is_set()
            release.set()
            await asyncio.wait_for(child, 2)

    row, _ = await _setup(web_env, monkeypatch, before_wait)
    chat_id, conv = int(row['internal_chat_id']), row['conversation_uuid']
    queued = await dao.create_task(chat_id=chat_id, parent_session_uuid=conv, workflow_uuid='wf',
                                   title='waiting', turn_uuid=root, run_root_turn_uuid=root)
    occupied = asyncio.create_task(hold())
    child = manager.start(queued, chat_id, run, session_uuid=conv)
    try:
        await asyncio.sleep(0)
        lease = manager.scheduler.lease(manager.scheduler.key('agent', queued))
        assert not lease.held
        assert manager.queue_notice_in(queued) > 59
        lease.waiting_since -= 61
        ids = [('w1', '{"mode":"event_only"}'), ('w2', '{"mode":"review_after","reviewAfterSeconds":0.05}'),
               ('w3', '{"mode":"event_only"}')]
        backend = FakeStreamBackend(_wait_calls(ids))
        await _run_turn(server, row, backend, root=root, timeout=3)
        first, still, last = _tool_results(backend, ['w1', 'w2', 'w3'])
        assert first['wakeReason'] == 'supervision_alert'
        assert first['summary']['queued'] == 1 and first['summary']['running'] == 0
        assert first['agents'][0]['queue']['inUse'] == first['agents'][0]['queue']['limit'] == 1
        assert [a['kind'] for a in first['alerts']] == ['queue_wait']
        assert 'assessmentsRequired' not in first
        assert still['wakeReason'] == 'review_due' and still['summary']['queued'] == 1 and not still.get('alerts')
        assert started.is_set() and last['summary']['terminal'] == 1 and not last.get('alerts')
        ops = await server._web_operations(conv)
        cards = [op['payload'] for op in ops if op['opType'] == 'agent_supervision']
        assert any(card['taskCounts'].get('queued') == 1 and '排队' in card['statusText'] for card in cards)
    finally:
        release.set()
        await asyncio.gather(occupied, child, return_exceptions=True)


async def test_plan_reentry_and_limit_changes_stay_scoped(env):
    _, _, _, _, manager = env
    manager.configure(max_concurrent_tasks=1)
    async with manager.execution_slot('approval', session_uuid='A'):
        assert await manager.release_execution_slot('approval')
        async with manager.execution_slot('other', session_uuid='A'):
            approval = asyncio.create_task(manager.acquire_execution_slot('approval'))
            await asyncio.sleep(0)
            assert manager.queue_state('approval')['inUse'] == 1
            async with manager.execution_slot('free', session_uuid='B'):
                assert manager.execution_slots_in_use == 2
            assert not approval.done()
            manager.configure(max_concurrent_tasks=2)
            assert await asyncio.wait_for(approval, 1)
            assert manager.queue_state('approval') is None
            manager.configure(max_concurrent_tasks=1)
            assert manager.execution_slots_in_use == 2
        assert manager.execution_slots_in_use == 1
    assert not manager.scheduler._conversations
