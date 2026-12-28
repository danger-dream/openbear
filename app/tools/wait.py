"""One interruptible pause inside the current controller turn."""
from __future__ import annotations

import json
import time
from typing import Any

from app.tools.base import ToolOutcome, ToolRegistry, current_tool_context

MAX_WAIT_SECONDS = 12 * 60 * 60


async def wait(args: dict[str, Any]) -> ToolOutcome:
    seconds = args.get("seconds")
    reason = args.get("reason")
    if type(seconds) is not int or not 1 <= seconds <= MAX_WAIT_SECONDS:
        return ToolOutcome(f"error: seconds must be an integer from 1 to {MAX_WAIT_SECONDS}", "failed", "not_started")
    if not isinstance(reason, str) or not reason.strip():
        return ToolOutcome("error: describe what to check after waiting in reason", "failed", "not_started")
    wait_for_input = current_tool_context().wait_for_input
    if wait_for_input is None:
        return ToolOutcome("error: Wait requires an active conversation", "failed", "not_started")
    started = time.monotonic()
    wake = await wait_for_input(seconds)
    return ToolOutcome(json.dumps({
        "ok": True, "wakeReason": wake, "elapsedSeconds": round(time.monotonic() - started, 3),
    }), "completed", "reported")


def register_wait_tool(registry: ToolRegistry) -> None:
    registry.add(
        "Wait",
        "Pause this turn once, then resume. New user input wakes it early. Call alone when a specific "
        "check must wait and no other work is ready. Prefer a task's own wait or completion event; "
        "use Agent(action=wait) for Agents. Not for recurring schedules or waiting for a user reply.",
        {
            "type": "object",
            "properties": {
                "seconds": {"type": "integer", "minimum": 1, "maximum": MAX_WAIT_SECONDS},
                "reason": {"type": "string", "minLength": 1, "description": "Briefly tell the user what you will check when the wait ends."},
            },
            "required": ["seconds", "reason"],
            "additionalProperties": False,
        },
        wait, visibility={"main"}, read_only=True, effect_scope="none",
    )
