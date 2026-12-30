from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.agent.loop import Agent
from app.control_actions import (
    ControlActionQueue,
    resolve_restart_completion_chat_id,
    schedule_openbear_restart,
)
from app.restart_notify import restart_notification_path
from app.tools.base import ToolRegistry, ToolRuntimeContext
from app.tools.openbear_control import register_openbear_control_tool
from app.tools.user_interaction import UserInteractionManager
from app.web_console.live_stream import _WebLiveStream, _WebStreamRenderer
from tests.test_inner_app_finish import DONE, Backend, Persister, calls


class FakeBot:
    def __init__(self) -> None:
        self.sent = []
        self.deleted = []
        self.next_message_id = 100

    async def send_message(self, chat_id, text, **kwargs):
        self.sent.append((chat_id, text, kwargs))
        self.next_message_id += 1
        return SimpleNamespace(message_id=self.next_message_id)

    async def edit_message_text(self, text, *, chat_id, message_id, **kwargs):
        return True

    async def delete_message(self, chat_id, message_id):
        self.deleted.append((chat_id, message_id))
        return True


class FakeMessages:
    def __init__(self) -> None:
        self.level = ""

    async def current_session_uuid(self, chat_id: int) -> str:
        return "sess-1"

    async def get_thinking_level(self, chat_id: int) -> str:
        return self.level

    async def set_thinking_level(self, chat_id: int, level: str) -> None:
        self.level = level


class FakeRuns:
    def count(self) -> int:
        return 0

    def is_running(self, chat_id: int) -> bool:
        return False


class FakeRath:
    def count(self) -> int:
        return 0


class FakeSelection:
    current = "openai/gpt"


class FakeModels:
    primary = "openai/gpt"
    compression_models: list[str] = []

    def __init__(self) -> None:
        model = SimpleNamespace(
            id="gpt",
            name="GPT",
            reasoning=True,
            input=["text", "image"],
            context_window=128000,
            max_tokens=8192,
        )
        provider = SimpleNamespace(
            enabled=True,
            protocol="responses",
            base_url="http://127.0.0.1:22122/v1",
            api_key="sk-test-secret",
            models=[model],
        )
        self.providers = {"openai": provider}
        self._provider = provider
        self._model = model

    def resolve(self, fullname: str, *, include_disabled: bool = False):
        if fullname == "openai/gpt":
            return self._provider, self._model
        return None


class FakeSvc:
    def __init__(self, tmp_path: Path | None = None) -> None:
        self.started_at = 123
        self.bot = FakeBot()
        self.interactions = UserInteractionManager(self.bot)  # type: ignore[arg-type]
        self.messages = FakeMessages()
        self.runs = FakeRuns()
        self.agents = FakeRath()
        self.selection = FakeSelection()
        self.config = SimpleNamespace(
            models=FakeModels(),
            storage=SimpleNamespace(db_path=str((tmp_path or Path("/tmp")) / "openbear-test.db")),
            tools=SimpleNamespace(skills_dir="/tmp/openbear-skills", disabled_skills=["disabled-skill"]),
        )
        self.control_actions = ControlActionQueue()
        self.db = None
        self.skills = [
            SimpleNamespace(
                name="weather",
                description="Get current weather and forecasts.",
                location="/tmp/openbear-skills/weather/SKILL.md",
                base_dir="/tmp/openbear-skills/weather",
                enabled=True,
                metadata=SimpleNamespace(
                    always=False,
                    emoji="☁️",
                    homepage="",
                    skill_key="weather",
                    requires=SimpleNamespace(bins=[], env=[]),
                ),
            ),
            SimpleNamespace(
                name="frontend-design",
                description="Create distinctive frontend interfaces.",
                location="/tmp/openbear-skills/frontend-design/SKILL.md",
                base_dir="/tmp/openbear-skills/frontend-design",
                enabled=True,
                metadata=SimpleNamespace(
                    always=True,
                    emoji="",
                    homepage="",
                    skill_key="frontend-design",
                    requires=SimpleNamespace(bins=["node"], env=[]),
                ),
            ),
        ]
        self.skills_reload_called = 0
        self.mcp_reload_called = 0

    def reload_skills_from_disk(self) -> dict:
        self.skills_reload_called += 1
        self.skills.append(
            SimpleNamespace(
                name="new-skill",
                description="Newly loaded skill.",
                location="/tmp/openbear-skills/new-skill/SKILL.md",
                base_dir="/tmp/openbear-skills/new-skill",
                enabled=True,
                metadata=SimpleNamespace(always=False, emoji="", homepage="", skill_key="new-skill", requires=SimpleNamespace(bins=[], env=[])),
            )
        )
        return {
            "ok": True,
            "beforeCount": 2,
            "afterCount": len(self.skills),
            "added": ["new-skill"],
            "removed": [],
            "message": "skills_reloaded",
        }

    async def reload_mcp_from_disk(self) -> dict:
        self.mcp_reload_called += 1
        return {
            "ok": True,
            "message": "reloaded_no_change",
            "summary": {"visibleTools": 0},
            "sensitiveConfigHidden": True,
        }


def _reg(svc: FakeSvc) -> ToolRegistry:
    reg = ToolRegistry()
    register_openbear_control_tool(reg, svc)
    return reg


async def test_openbear_control_status_and_models_mask_key():
    svc = FakeSvc()
    reg = _reg(svc)
    ctx = ToolRuntimeContext(chat_id=123, session_uuid="s1", source="chat")

    status = json.loads(await reg.dispatch("OpenBearControl", json.dumps({"action": "status"}), context=ctx))
    assert status["status"] == "ok"
    assert status["session"]["sessionUuid"] == "sess-1"

    models = json.loads(await reg.dispatch("OpenBearControl", json.dumps({"action": "models"}), context=ctx))
    assert models["status"] == "ok"
    assert models["providers"]["openai"]["apiKey"] == "sk-t…cret"


async def test_openbear_control_status_allows_web_internal_chat_id():
    svc = FakeSvc()
    reg = _reg(svc)
    ctx = ToolRuntimeContext(chat_id=-13, session_uuid="web-session", source="web")

    status = json.loads(await reg.dispatch("OpenBearControl", json.dumps({"action": "status"}), context=ctx))
    assert status["status"] == "ok"
    assert status["session"]["chatId"] == -13


async def test_openbear_control_restart_uses_web_confirmation_for_web_internal_chat_id():
    svc = FakeSvc()
    reg = _reg(svc)

    async def web_confirm(payload: dict) -> dict:
        return {"status": "answered", "confirmed": True, "choice": "confirm", "label": payload.get("confirmText")}

    ctx = ToolRuntimeContext(chat_id=-13, session_uuid="web-session", source="web", web_confirm=web_confirm)
    result = json.loads(await reg.dispatch("OpenBearControl", json.dumps({"action": "restart"}), context=ctx))
    assert result["status"] == "scheduled"
    assert svc.control_actions.pending_count(-13) == 1


RESTART = ('OpenBearControl', {'action': 'restart', 'args': {'reply': '已验证更新，网页稍后会重连。'}})


async def _restart_turn(*scripts, answer=None, prepare=None, steer=None, **options):
    events, prompts, queue = [], [], []
    svc = FakeSvc()
    registry = _reg(svc)
    if prepare:
        prepare(registry)

    async def sink(event):
        events.append(event)
        return event

    async def confirm(payload):
        prompts.append(payload)
        if steer:
            queue.append(steer)
        return answer or {'status': 'answered', 'confirmed': True, 'choice': 'confirm'}

    def drain():
        items = queue[:]
        queue.clear()
        return items

    live = _WebLiveStream('chat', -21, event_sink=sink)
    await live.publish({'type': 'accepted', 'turnUuid': 'root'})
    backend = Backend([*scripts, DONE])
    persister = Persister(live)
    result = await Agent(backend, registry, retry_backoff_s=0).run(
        [{'role': 'user', 'content': '请重启主控'}], _WebStreamRenderer(live), model='m',
        persister=persister, steer_drain=drain, tool_context=ToolRuntimeContext(
            chat_id=-21, source='web', conversation_uuid='chat', turn_uuid='root', web_confirm=confirm, **options))
    return SimpleNamespace(result=result, prompts=prompts, backend=backend, rows=persister.rows,
                           events=events, pending=svc.control_actions.pending_count(-21))


async def test_confirmed_restart_is_the_last_call_with_a_persisted_answer():
    r = await _restart_turn(calls(('OpenBearControl', {'action': 'status'})), calls(RESTART))
    assert r.pending == len(r.prompts) == 1
    assert r.result.model_calls == 2
    assert r.rows[-2].role == 'tool' and json.loads(r.rows[-2].content)['status'] == 'scheduled'
    assert r.rows[-1].content == r.result.text == next(e['text'] for e in r.events if e['type'] == 'final')
    assert '已验证更新' in r.result.text and '已安排' in r.result.text
    assert '已重启' not in r.result.text


async def test_simple_restart_closes_without_requiring_a_report():
    r = await _restart_turn(calls(('OpenBearControl', {'action': 'restart'})))
    assert r.result.model_calls == r.pending == 1
    assert '已安排' in r.result.text


@pytest.mark.parametrize('answer', [
    {'status': 'timeout', 'confirmed': False},
    {'status': 'answered', 'confirmed': False, 'decision': 'feedback', 'text': '先看下情况'},
    {'status': 'answered', 'confirmed': True, 'decision': 'confirm_with_changes', 'authorizationGranted': True,
     'interactionId': 'receipt', 'text': '延后 10 秒'},
])
async def test_restart_without_plain_approval_returns_to_model(answer):
    r = await _restart_turn(calls(RESTART), answer=answer)
    assert r.pending == 0 and r.result.model_calls == 2
    assert r.result.text == '模型自己写的回答'


async def test_restart_waits_for_agent_receipt_before_showing_confirmation():
    def register(reg):
        reg.add('Agent', '', {}, AsyncMock(return_value='{"detached":true}'))
        reg.add('AgentWait', '', {}, AsyncMock(return_value='{"ok":true,"summary":{"terminal":1}}'))

    r = await _restart_turn(calls(('Agent', {})), calls(RESTART), calls(('AgentWait', {})), calls(RESTART), prepare=register)
    assert r.pending == len(r.prompts) == 1
    assert r.result.model_calls == 4
    assert 'Agent' in r.backend.requests[2][-1]['content']


async def test_restart_never_confirms_in_a_mixed_tool_batch():
    r = await _restart_turn(calls(RESTART, ('OpenBearControl', {'action': 'status'})))
    assert not r.prompts and not r.pending
    assert r.result.model_calls == 2


async def test_restart_preflights_the_work_list_and_keeps_the_final_check():
    pending = AsyncMock(side_effect=[[{'number': '5.1'}], []])
    finish = AsyncMock(return_value={'action': 'close'})
    r = await _restart_turn(calls(RESTART), calls(RESTART), unfinished_work_items=pending, finish_policy=finish)
    assert r.pending == len(r.prompts) == 1 and r.result.model_calls == 2
    assert '#5.1' in r.backend.requests[1][-1]['content']
    finish.assert_awaited_once_with(r.result.text)


async def test_restart_after_other_work_requires_the_delivery_before_confirmation():
    def register(reg):
        reg.add('Edit', '', {}, AsyncMock(return_value='done'))

    r = await _restart_turn(calls(('Edit', {})), calls(('OpenBearControl', {'action': 'restart'})),
                            calls(RESTART), prepare=register)
    assert len(r.prompts) == 1 and r.result.model_calls == 3
    assert 'args.reply' in r.backend.requests[2][-1]['content']
    assert '已验证更新' in r.result.text


async def test_restart_does_not_trust_a_text_receipt_or_inherit_a_previous_final():
    def register(reg):
        reg._tools['OpenBearControl'].handler = AsyncMock(return_value='{"status":"scheduled","action":"restart"}')

    r = await _restart_turn(calls(RESTART), prepare=register)
    assert r.pending == 0 and r.result.model_calls == 2
    assert r.result.text == '模型自己写的回答'


async def test_new_input_during_restart_confirmation_still_gets_an_answer():
    r = await _restart_turn(calls(RESTART), steer='还有一条补充')
    assert r.result.model_calls == 2 and r.result.text == '模型自己写的回答'
    assert r.backend.requests[-1][-1]['content'] == '还有一条补充'


async def test_openbear_control_think_sets_level():
    svc = FakeSvc()
    reg = _reg(svc)
    ctx = ToolRuntimeContext(chat_id=123, session_uuid="s1", source="chat")

    result = json.loads(await reg.dispatch(
        "OpenBearControl",
        json.dumps({"action": "think", "args": {"level": "high"}}),
        context=ctx,
    ))
    assert result["status"] == "ok"
    assert svc.messages.level == "high"


async def test_openbear_control_restart_requires_confirm_and_enqueues_after_turn():
    svc = FakeSvc()
    reg = _reg(svc)

    async def web_confirm(payload: dict) -> dict:
        return {"status": "answered", "confirmed": True, "choice": "confirm", "label": payload.get("confirmText")}

    ctx = ToolRuntimeContext(chat_id=123, session_uuid="s1", source="chat", web_confirm=web_confirm)

    result = json.loads(await reg.dispatch(
        "OpenBearControl",
        json.dumps({"action": "restart", "reason": "测试重启"}, ensure_ascii=False),
        context=ctx,
    ))
    assert result["status"] == "scheduled"
    assert svc.control_actions.pending_count(123) == 1
    assert svc.bot.deleted == []


async def test_openbear_control_restart_drain_writes_completion_notice(tmp_path, monkeypatch):
    svc = FakeSvc(tmp_path)
    reg = _reg(svc)

    async def web_confirm(payload: dict) -> dict:
        return {"status": "answered", "confirmed": True, "choice": "confirm", "label": payload.get("confirmText")}

    ctx = ToolRuntimeContext(chat_id=123, session_uuid="s1", source="chat", web_confirm=web_confirm)

    async def fake_restart(*, delay_s: float = 1.0) -> None:
        return None

    monkeypatch.setattr("app.control_actions.schedule_openbear_restart", fake_restart)

    result = json.loads(await reg.dispatch(
        "OpenBearControl",
        json.dumps({"action": "restart", "reason": "测试重启通知"}, ensure_ascii=False),
        context=ctx,
    ))
    assert result["status"] == "scheduled"

    await svc.control_actions.drain_after_turn(svc, 123)
    path = restart_notification_path(svc.config)
    raw = json.loads(path.read_text(encoding="utf-8"))
    assert raw[0]["chatId"] == 123
    assert raw[0]["reason"] == "测试重启通知"


async def test_openbear_control_restart_drain_maps_web_internal_chat_to_owner(tmp_path, monkeypatch):
    svc = FakeSvc(tmp_path)
    reg = _reg(svc)

    class _Cursor:
        async def fetchone(self):
            return {"owner_chat_id": 424242424}

    class _Conn:
        async def execute(self, sql, params=()):
            assert "web_conversations" in sql
            assert params == (-21,)
            return _Cursor()

    svc.db = SimpleNamespace(conn=_Conn())

    async def web_confirm(payload: dict) -> dict:
        return {"status": "answered", "confirmed": True, "choice": "confirm", "label": payload.get("confirmText")}

    async def fake_restart(*, delay_s: float = 1.0) -> None:
        return None

    monkeypatch.setattr("app.control_actions.schedule_openbear_restart", fake_restart)

    result = json.loads(await reg.dispatch(
        "OpenBearControl",
        json.dumps({"action": "restart", "reason": "Web 重启"}, ensure_ascii=False),
        context=ToolRuntimeContext(chat_id=-21, session_uuid="web-conv", source="web", web_confirm=web_confirm),
    ))
    assert result["status"] == "scheduled"

    await svc.control_actions.drain_after_turn(svc, -21)
    raw = json.loads(restart_notification_path(svc.config).read_text(encoding="utf-8"))
    assert raw[0]["chatId"] == 424242424
    assert raw[0]["reason"] == "Web 重启"


async def test_restart_timer_keeps_requested_delay_without_coalescing(monkeypatch):
    commands = []

    async def fake_create(*args, **kwargs):
        commands.append(args)
        return SimpleNamespace(returncode=0, communicate=AsyncMock(return_value=(b'', b'')))

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', fake_create)
    await schedule_openbear_restart()
    await schedule_openbear_restart(delay_s=12.5)
    for command, delay in zip(commands, ('1', '12.5'), strict=True):
        assert '--timer-property=AccuracySec=100ms' in command
        assert f'--on-active={delay}s' in command
        assert command[-3:] == ('/bin/systemctl', 'restart', 'openbear.service')


async def test_schedule_openbear_restart_raises_on_systemd_run_failure(monkeypatch):
    class _Proc:
        returncode = 1

        async def communicate(self):
            return b"", b"failed to schedule"

    async def fake_create_subprocess_exec(*args, **kwargs):
        assert args[:2] == ("systemd-run", "--collect")
        return _Proc()

    monkeypatch.setattr(asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

    with pytest.raises(RuntimeError, match="systemd-run restart failed rc=1"):
        await schedule_openbear_restart(delay_s=1.0)


async def test_resolve_restart_completion_chat_id_maps_internal_chat_to_owner():
    class _Cursor:
        async def fetchone(self):
            return {"owner_chat_id": 424242424}

    class _Conn:
        async def execute(self, sql, params=()):
            assert params == (-13,)
            return _Cursor()

    svc = SimpleNamespace(db=SimpleNamespace(conn=_Conn()))
    assert await resolve_restart_completion_chat_id(svc, -13) == 424242424


async def test_openbear_control_denied_from_agent_context():
    svc = FakeSvc()
    reg = _reg(svc)
    ctx = ToolRuntimeContext(chat_id=123, session_uuid="s1", source="agent:dev")
    result = json.loads(await reg.dispatch("OpenBearControl", json.dumps({"action": "restart"}), context=ctx))
    assert result["status"] == "error"
    assert result["error"] == "openbear_control_not_available_in_this_context"


async def test_openbear_control_schema_includes_reload_and_skills_status_actions():
    svc = FakeSvc()
    reg = _reg(svc)
    schema = reg.schemas(scope="main")[0]
    actions = set(schema["parameters"]["properties"]["action"]["enum"])
    assert {"skills_status", "skills_reload", "mcp_reload"} <= actions
    assert "OpenBearControl" not in reg.names(scope="agent")


async def test_openbear_control_skills_status_filters_loaded_skills():
    svc = FakeSvc()
    reg = _reg(svc)
    ctx = ToolRuntimeContext(chat_id=123, session_uuid="s1", source="chat")

    result = json.loads(await reg.dispatch(
        "OpenBearControl",
        json.dumps({"action": "skills_status", "args": {"query": "weather"}}),
        context=ctx,
    ))

    assert result["status"] == "ok"
    assert result["action"] == "skills_status"
    assert result["loadedCount"] == 2
    assert result["matchedCount"] == 1
    assert result["skills"][0]["name"] == "weather"
    assert result["skills"][0]["location"].endswith("/weather/SKILL.md")
    assert result["disabledSkills"] == ["disabled-skill"]


async def test_openbear_control_skills_reload_denied_from_agent_context():
    svc = FakeSvc()
    reg = _reg(svc)
    ctx = ToolRuntimeContext(chat_id=123, session_uuid="s1", source="agent:dev")

    result = json.loads(await reg.dispatch("OpenBearControl", json.dumps({"action": "skills_reload"}), context=ctx))

    assert result["status"] == "error"
    assert result["error"] == "openbear_control_not_available_in_this_context"
    assert svc.skills_reload_called == 0


async def test_openbear_control_mcp_reload_allowed_from_web_after_confirmation_but_denied_from_agent_context():
    svc = FakeSvc()
    reg = _reg(svc)

    agent_ctx = ToolRuntimeContext(chat_id=123, session_uuid="s1", source="agent:dev")
    denied = json.loads(await reg.dispatch("OpenBearControl", json.dumps({"action": "mcp_reload"}), context=agent_ctx))
    assert denied["status"] == "error"
    assert denied["error"] == "openbear_control_not_available_in_this_context"
    assert denied["action"] == "mcp_reload"
    assert svc.mcp_reload_called == 0

    async def web_confirm(payload: dict) -> dict:
        assert payload["title"] == "确认执行：mcp_reload"
        return {"status": "answered", "confirmed": True, "choice": "confirm", "label": payload.get("confirmText")}

    web_ctx = ToolRuntimeContext(chat_id=-13, session_uuid="web-session", source="web", web_confirm=web_confirm)
    result = json.loads(await reg.dispatch("OpenBearControl", json.dumps({"action": "mcp_reload"}), context=web_ctx))
    assert result["status"] == "ok"
    assert result["action"] == "mcp_reload"
    assert result["sensitiveConfigHidden"] is True
    assert svc.mcp_reload_called == 1


@pytest.mark.parametrize("action", ["restart", "new", "stop", "mcp_reload"])
async def test_openbear_control_feedback_never_executes_even_legacy_confirmed_true(action):
    svc = FakeSvc()
    text = "先别执行；保留我的完整意见。\n" * 40

    async def web_confirm(payload):
        assert payload["_requiresAuthorization"] is True
        return {"status": "answered", "confirmed": True, "text": text}

    result = json.loads(await _reg(svc).dispatch(
        "OpenBearControl", json.dumps({"action": action}), max_chars=64,
        context=ToolRuntimeContext(chat_id=-1, source="web", web_confirm=web_confirm),
    ))
    assert result["status"] == "cancelled"
    assert result["confirmation"]["text"] == text
    assert svc.control_actions.pending_count(-1) == 0
    assert svc.mcp_reload_called == 0
