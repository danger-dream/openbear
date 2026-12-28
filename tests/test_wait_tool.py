"""Exercise Wait through the conversation runner, including user control during the pause."""
from __future__ import annotations

import asyncio
import json

import pytest

from app.agent import steering
from app.llm.events import StreamEvent, ToolCall
from app.stream.tool_progress import format_tool_running_status_line
from app.tools.base import ToolRegistry, ToolRuntimeContext
from app.tools.wait import MAX_WAIT_SECONDS, register_wait_tool
from tests.test_web_admin import FakeStreamBackend, web_env  # noqa: F401
from tests.test_web_steering_handoff import _setup, _wait_idle


def _call(seconds):
    return ToolCall(id="wait-1", name="Wait", arguments=json.dumps({"seconds": seconds, "reason": "查看压测结果"}))


def _backend(*calls):
    return FakeStreamBackend([
        [StreamEvent(kind="tool_call", tool_calls=list(calls)), StreamEvent(kind="finish", finish_reason="tool_calls")],
        [StreamEvent(kind="content", text="done"), StreamEvent(kind="finish", finish_reason="stop")],
    ])


async def test_wait_contract():
    tools = ToolRegistry()
    register_wait_tool(tools)
    assert tools.names(scope="main") == ["Wait"]
    assert tools.names(scope="agent") == []
    assert format_tool_running_status_line("Wait", _call(300).arguments) == "等待 5 分钟 · 查看压测结果"
    delays = []

    async def wake(seconds):
        delays.append(seconds)
        return "user_input"

    ctx = ToolRuntimeContext(wait_for_input=wake)
    for value in [False, True, -1, 0, 1.5, "30", MAX_WAIT_SECONDS + 1]:
        outcome = await tools.dispatch_outcome("Wait", _call(value).arguments, context=ctx)
        assert outcome.status == "failed" and outcome.effect_state == "not_started"
    assert (await tools.dispatch_outcome("Wait", '{"seconds":1,"reason":" "}', context=ctx)).status == "failed"
    assert (await tools.dispatch_outcome("Wait", _call(1).arguments)).status == "failed"
    await tools.dispatch("Wait", _call(MAX_WAIT_SECONDS).arguments, context=ctx)
    assert delays == [MAX_WAIT_SECONDS]


@pytest.mark.parametrize("action", ["elapsed", "steer", "already_queued", "stop", "limit"])
async def test_wait_in_current_conversation(web_env, monkeypatch, action):  # noqa: F811
    server = web_env.server
    backend = _backend(_call(1 if action == "elapsed" else 300))
    _setup(server, monkeypatch, backend)
    register_wait_tool(server.tools)
    if action == "limit":
        server.config.agent.max_run_wall_seconds = 0.25
    row = await server._create_web_conversation(123, title="pause", model="openai/gpt")
    chat = int(row["internal_chat_id"])
    live = server._live_for(row)
    entered = asyncio.Event()
    dispatch = server.tools.dispatch

    async def observe(name, args, **kwargs):
        if name == "Wait":
            if action == "already_queued":
                await server._start_or_steer_web_conversation(row, "改为查看日志", [], live)
            entered.set()
        return await dispatch(name, args, **kwargs)

    monkeypatch.setattr(server.tools, "dispatch", observe)
    try:
        await server._start_or_steer_web_conversation(row, "稍后检查", [], live)
        await asyncio.wait_for(entered.wait(), 3)
        assert backend.calls == 1
        assert any(tool.get("name") == "Wait" for tool in backend.seen_tools[0])
        if action == "limit":
            await _wait_idle(server, chat)
            assert backend.calls == 1
            return
        if action == "stop":
            await server._stop_web_conversation(row)
            await _wait_idle(server, chat)
            assert not server.runs.is_running(chat) and backend.calls == 1
            assert row["conversation_uuid"] not in server._web_controller_wake_events
            return
        if action == "steer":
            result = await server._start_or_steer_web_conversation(row, "改为查看日志", [], live)
            assert result["queued"]
        await _wait_idle(server, chat)
        assert backend.calls == 2 and not steering.has_pending(chat)
        history = backend.seen_convos[-1]
        results = [json.loads(m["content"]) for m in history if m.get("tool_call_id") == "wait-1"]
        assert len(results) == 1
        if action == "elapsed":
            assert results[0]["wakeReason"] == "elapsed" and results[0]["elapsedSeconds"] >= 0.99
        else:
            assert results[0]["wakeReason"] == "user_input"
            assert sum(m["role"] == "user" and "改为查看日志" in str(m["content"]) for m in history) == 1
    finally:
        await server.runs.cancel_all_and_wait()
        steering.clear(chat)


async def test_wait_cannot_batch_future_work(web_env, monkeypatch):  # noqa: F811
    server = web_env.server
    backend = _backend(_call(300), ToolCall(id="other", name="Act", arguments="{}"))
    _setup(server, monkeypatch, backend)
    register_wait_tool(server.tools)
    actions = []

    async def act(args):
        actions.append(args)
        return "ran"

    server.tools.add("Act", "act", {"type": "object"}, act)
    row = await server._create_web_conversation(123, title="mixed", model="openai/gpt")
    await server._start_or_steer_web_conversation(row, "等一会儿再操作", [], server._live_for(row))
    await _wait_idle(server, int(row["internal_chat_id"]))
    assert not actions and backend.calls == 2
    results = [m for m in backend.seen_convos[-1] if m["role"] == "tool"]
    assert [m["tool_call_id"] for m in results] == ["wait-1", "other"]
    assert all("Call Wait alone" in m["content"] for m in results)
