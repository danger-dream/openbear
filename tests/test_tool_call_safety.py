"""Regression tests for corrupted tool-call arguments fallback and abnormal tool-batch tripping."""
from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any

from app.agent.loop import Agent
from app.llm.anthropic import _to_anthropic
from app.llm.base import Message
from app.llm.events import StreamEvent, ToolCall
from app.llm.openai_chat import _to_chat_messages
from app.llm.openai_responses import _to_responses_input
from app.tools.base import ToolRegistry


class _FakeBackend:
    protocol = "responses"

    def __init__(self, scripts: list[list[StreamEvent]]) -> None:
        self._scripts = scripts
        self._round = 0
        self.seen_convos: list[list[Message]] = []

    async def stream(
        self,
        messages,
        *,
        model,
        system="",
        tools=None,
        max_tokens=8192,
        **opts,
    ) -> AsyncIterator[StreamEvent]:
        self.seen_convos.append([dict(m) for m in messages])
        script = self._scripts[min(self._round, len(self._scripts) - 1)]
        self._round += 1
        for ev in script:
            yield ev

    async def complete(self, *a, **k):
        raise NotImplementedError


class _RecordRenderer:
    def __init__(self) -> None:
        self.final = ""
        self.notices: list[str] = []
        self.tool_lines: list[str] = []
        self._tail = ""

    async def on_status(self, status: str) -> None:
        pass

    async def on_tool(self, tool_line: str) -> None:
        self.tool_lines.append(tool_line)

    async def on_tool_update(self, tool_line: str, **_kw) -> None:
        if self.tool_lines:
            self.tool_lines[-1] = tool_line
        else:
            self.tool_lines.append(tool_line)

    async def on_delta(self, full_text: str, reasoning: str = "") -> None:
        self._tail = full_text

    async def finalize(self, full_text: str, reasoning: str = "") -> None:
        self.final = full_text

    async def finalize_notice(self, note: str) -> None:
        self.notices.append(note)
        self.final = f"{self._tail}\n\n{note}".strip() if self._tail.strip() else note

    async def cut(self) -> None:
        pass

    async def fail(self, error_text: str) -> None:
        self.final = error_text


class _RecordPersister:
    def __init__(self) -> None:
        self.assistants: list[dict[str, Any]] = []
        self.tool_results: list[dict[str, Any]] = []
        self.native_checkpoints: list[list[Message]] = []

    async def save_assistant(
        self,
        *,
        content: str,
        reasoning: str,
        signature: str,
        tool_calls: list[ToolCall],
        native_output_items: list[dict[str, Any]] | None = None,
    ) -> None:
        self.assistants.append({
            "content": content,
            "tool_calls": list(tool_calls),
            "native_output_items": list(native_output_items or []),
        })

    async def save_tool_result(
        self,
        *,
        tool_call_id: str,
        name: str,
        content: str,
        duration_ms: int = 0,
    ) -> None:
        self.tool_results.append({
            "tool_call_id": tool_call_id,
            "name": name,
            "content": content,
        })

    async def save_user(self, *, content: str, metadata: dict[str, Any] | None = None) -> None:
        pass

    async def save_native_context(self, *, messages: list[Message]) -> None:
        self.native_checkpoints.append([dict(m) for m in messages])


def test_openai_chat_replay_sanitizes_corrupted_tool_arguments() -> None:
    valid_raw = '{"command": "ls -la"}'
    bad_raw = '{"action":"write_file","params":{"content":"abc<arg_key>broken'
    list_raw = '["not", "an", "object"]'
    messages: list[Message] = [
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "content": "running",
            "tool_calls": [
                ToolCall(id="c1", name="Bash", arguments=valid_raw),
                ToolCall(id="c2", name="Servers", arguments=bad_raw),
                ToolCall(id="c3", name="Servers", arguments=list_raw),
            ],
        },
    ]
    out = _to_chat_messages(messages, system="")
    calls = out[1]["tool_calls"]
    assert calls[0]["function"]["arguments"] == valid_raw
    assert calls[1]["function"]["arguments"] == "{}"
    assert calls[2]["function"]["arguments"] == "{}"


def test_openai_responses_replay_sanitizes_corrupted_tool_and_native_arguments() -> None:
    valid_raw = '{"path": "/tmp/a.py"}'
    bad_raw = '{"action":"write_file","params":{"content":"broken<arg_key><ac7a3bd7>'
    messages: list[Message] = [
        {"role": "user", "content": "run"},
        {
            "role": "assistant",
            "content": "step1",
            "tool_calls": [
                ToolCall(id="c1", name="Read", arguments=valid_raw),
                ToolCall(id="c2", name="Servers", arguments=bad_raw),
            ],
        },
        {
            "role": "assistant",
            "content": "step2",
            "tool_calls": [ToolCall(id="c3", name="Servers", arguments=bad_raw)],
            "native_output_items": [
                {"type": "reasoning", "summary": [{"type": "summary_text", "text": "thinking"}]},
                {"type": "function_call", "call_id": "c3", "name": "Servers", "arguments": bad_raw},
                {"type": "function_call", "call_id": "c4", "name": "Read", "arguments": valid_raw},
            ],
        },
    ]
    out = _to_responses_input(messages)
    fc_by_id = {item["call_id"]: item for item in out if item.get("type") == "function_call"}
    assert fc_by_id["c1"]["arguments"] == valid_raw
    assert fc_by_id["c2"]["arguments"] == "{}"
    assert fc_by_id["c3"]["arguments"] == "{}"
    assert fc_by_id["c4"]["arguments"] == valid_raw


def test_anthropic_replay_sanitizes_non_object_tool_arguments() -> None:
    messages: list[Message] = [
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                ToolCall(id="c1", name="Servers", arguments='{"ok": 1}'),
                ToolCall(id="c2", name="Servers", arguments='{"broken'),
                ToolCall(id="c3", name="Servers", arguments='[1, 2, 3]'),
            ],
        },
    ]
    out = _to_anthropic(messages)
    uses = [b for b in out[1]["content"] if b.get("type") == "tool_use"]
    assert uses[0]["input"] == {"ok": 1}
    assert uses[1]["input"] == {}
    assert uses[2]["input"] == {}


async def test_loop_persists_valid_json_for_corrupted_tool_call_without_running_tool() -> None:
    executed: list[dict] = []
    reg = ToolRegistry()

    async def _servers(args):
        executed.append(dict(args))
        return "SHOULD_NOT_RUN"

    reg.add("Servers", "servers", {"type": "object", "properties": {}}, _servers)

    bad_raw = '{"action":"write_file","params":{"content":"x<arg_key><ac7a3bd7>'
    backend = _FakeBackend([
        [
            StreamEvent(kind="content", text="尝试写文件"),
            StreamEvent(
                kind="tool_call",
                tool_calls=[ToolCall(id="call_bad", name="Servers", arguments=bad_raw)],
            ),
            StreamEvent(
                kind="finish",
                finish_reason="tool_calls",
                native_output_items=[
                    {"type": "function_call", "call_id": "call_bad", "name": "Servers", "arguments": bad_raw},
                ],
            ),
        ],
        [
            StreamEvent(kind="content", text="参数损坏已恢复，继续完成。"),
            StreamEvent(kind="finish", finish_reason="stop"),
        ],
    ])
    renderer = _RecordRenderer()
    persister = _RecordPersister()
    agent = Agent(backend, reg)

    res = await agent.run(
        [{"role": "user", "content": "测试"}],
        renderer,
        model="GLM-5.4",
        persister=persister,
    )

    assert executed == [], "corrupted tool arguments must not be executed with fallback {}"
    assert res.text == "参数损坏已恢复，继续完成。"
    assert persister.assistants[0]["tool_calls"][0].arguments == "{}"
    assert persister.assistants[0]["native_output_items"] == []
    assert "工具参数不是合法 JSON" in persister.tool_results[0]["content"]
    # Second model request must only receive valid JSON arguments for the persisted call.
    second_turn_assistant = [m for m in backend.seen_convos[1] if m.get("role") == "assistant"][0]
    assert json.loads(second_turn_assistant["tool_calls"][0].arguments) == {}
    assert not second_turn_assistant.get("native_output_items")


async def test_loop_trips_abnormal_tool_batch_count_without_executing_or_polluting_context() -> None:
    executed = 0
    reg = ToolRegistry()

    async def _bash(args):
        nonlocal executed
        executed += 1
        return "ok"

    reg.add("Bash", "bash", {"type": "object", "properties": {"command": {"type": "string"}}}, _bash)

    many_calls = [
        ToolCall(id=f"c_{i}", name="Bash", arguments=json.dumps({"command": f"echo {i}"}))
        for i in range(45)
    ]
    backend = _FakeBackend([
        [
            StreamEvent(kind="content", text="准备执行"),
            StreamEvent(kind="tool_call", tool_calls=many_calls),
            StreamEvent(kind="finish", finish_reason="tool_calls"),
        ],
        [
            StreamEvent(kind="content", text="ended"),
            StreamEvent(kind="finish", finish_reason="stop"),
        ],
    ])
    renderer = _RecordRenderer()
    persister = _RecordPersister()
    agent = Agent(backend, reg)

    res = await agent.run(
        [{"role": "user", "content": "跑一下"}],
        renderer,
        model="GLM-5.4",
        persister=persister,
    )

    assert executed == 0
    assert res.halted_reason == "abnormal_tool_batch"
    assert len(persister.tool_results) == 0
    assert len(persister.assistants) == 1
    assert persister.assistants[0]["tool_calls"] == []
    assert "45" in persister.assistants[0]["content"]
    assert renderer.notices


async def test_loop_trips_abnormal_duplicate_tool_calls_in_single_batch() -> None:
    executed = 0
    reg = ToolRegistry()

    async def _bash(args):
        nonlocal executed
        executed += 1
        return "ok"

    reg.add("Bash", "bash", {"type": "object", "properties": {"command": {"type": "string"}}}, _bash)

    dup_calls = [
        ToolCall(id=f"dup_{i}", name="Bash", arguments='{"command":"echo done","description":"placeholder"}')
        for i in range(10)
    ]
    backend = _FakeBackend([
        [
            StreamEvent(kind="tool_call", tool_calls=dup_calls),
            StreamEvent(kind="finish", finish_reason="tool_calls"),
        ],
        [
            StreamEvent(kind="content", text="ended"),
            StreamEvent(kind="finish", finish_reason="stop"),
        ],
    ])
    renderer = _RecordRenderer()
    persister = _RecordPersister()
    agent = Agent(backend, reg)

    res = await agent.run(
        [{"role": "user", "content": "继续"}],
        renderer,
        model="GLM-5.4",
        persister=persister,
    )

    assert executed == 0
    assert res.halted_reason == "abnormal_tool_batch"
    assert len(persister.tool_results) == 0
    assert persister.assistants[0]["tool_calls"] == []
    assert "重复" in res.text or "相同" in res.text
