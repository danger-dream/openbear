from __future__ import annotations

from pathlib import Path

import pytest

from app.db.engine import DB
from app.memory.builtin import BuiltinMemoryClient
from app.tools.base import ToolRegistry
from app.tools.openbear_control import register_openbear_control_tool
from app.tools.user_interaction import UserInteractionManager, register_user_interaction_tools
from tests.test_openbear_control_tool import FakeSvc


@pytest.mark.parametrize("template", ["prompts/openbear-system.tpl", "prompts/openbear-assistant.tpl"])
@pytest.mark.parametrize("tools", [[], ["UserInteraction", "OpenBearControl", "TaskMemory", "History", "Read", "Bash"]])
async def test_default_policy_renders_continuity_without_relaxing_execution_gates(tmp_path, tools, template):
    db = DB(str(tmp_path / "policy.db"))
    await db.connect()
    try:
        content = Path(template).read_text()
        output = await BuiltinMemoryClient(db).render_system_prompt({
            "toolNames": tools, "builtinToolNames": tools,
            "workspaceDir": "/shared", "folderWorkspaceDir": "/project",
            "folderPrompt": "preserve directory instructions", "availableAgents": [],
        }, template_content=content, source="policy-test")
        assert "[[ERROR:" not in output
        for phrase in [
            "A request for explanation, assessment, or inspection without a request to change the object calls for an answer, not a modification",
            "During an authorized implementation and acceptance cycle, defect feedback asks for correction within that scope",
            "Source-code authorization alone does not cover deployment",
            "a different tool, file, or routine stage is not a new boundary",
            "call that tool directly without a preliminary confirmation",
            "Never bypass the gate, fabricate authorization",
            "An uncertain outcome is not permission to repeat a side-effecting action",
            "`decision=feedback` grants no authority",
            "`decision=confirm_with_changes` authorizes the proposal as amended by the user's full text",
            "apply every condition before acting",
            "Cancellation and timeout grant nothing",
            "continue unaffected work",
            "preserve automatic or unattended operation",
            "product behavior and runtime tool approval are distinct",
            "verify the user's normal workflow",
            "request only the missing authorization",
            "the same operation in this turn only",
        ]:
            assert phrase in output
        assert "主动查办法和提建议，不等于擅自实施" in output
        assert "临时恢复和机制修好要分开说" in output
        assert "最终答复也要把关键做法和验证办法交给用户" in output
        assert "用以前真实的失败案例和正常案例" in output
        assert "纯问答、闲聊或明确只要结论时自然收住" in output
        assert "ask with UserInteraction whether to implement" not in output
        assert "Respect stop, pause, cancel, and correction immediately" not in output
        assert "preserve directory instructions" in output
        assert "workspace/artifacts/" in output
        if tools:
            assert "Do not ask a design question and then a separate execution confirmation for the same decision" in output
            assert "an assistant's confirmation habit is not a user constraint" in output
    finally:
        await db.close()


async def test_agent_policy_keeps_automation_and_runtime_approval_distinct(tmp_path):
    db = DB(str(tmp_path / "agent-policy.db"))
    await db.connect()
    try:
        output = await BuiltinMemoryClient(db).render_agent_system_prompt({"workspaceDir": "/shared"})
        assert "[[ERROR:" not in output
        assert "preserve automatic or unattended operation" in output
        assert "product behavior and runtime tool approval are distinct" in output
        assert "hand back the best supported remedy" in output
        assert "Honor all required approval gates" in output
        assert "continue unaffected work" in output
        assert "Read-only investigation must not modify the system being inspected" in output
    finally:
        await db.close()


def test_tool_descriptions_remove_preconfirmation_but_keep_feedback_safety():
    reg = ToolRegistry()
    register_user_interaction_tools(reg, UserInteractionManager())
    register_openbear_control_tool(reg, FakeSvc())
    descriptions = reg.summaries(scope="main")
    assert "not to repeat a clear instruction or existing authorization within its scope" in descriptions["UserInteraction"]
    assert "decision=feedback grants no authority" in descriptions["UserInteraction"]
    assert "decision=confirm_with_changes explicitly authorizes" in descriptions["UserInteraction"]
    assert "without a redundant UserInteraction pre-confirmation" in descriptions["OpenBearControl"]
    assert "Cancellation or timeout never authorizes execution" in descriptions["OpenBearControl"]
    assert "do not restart/stop openbear.service via Bash" in descriptions["OpenBearControl"]
