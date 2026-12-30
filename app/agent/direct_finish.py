"""When a displayed answer or an authorized restart may close without another model request.

``finish`` in a Present receipt is the model's request, never an instruction. It is
granted only when every call before that display was a successful structured read:
changes, failures and anything still open belong in an answer the model writes itself.
A restart carries its prewritten answer only in the native gate's successful outcome.
A model-visible receipt alone never grants this shortcut.
"""
from __future__ import annotations

import json
from typing import Any

from app.agents.supervision import failure_code
from app.runtime.tool_result import ToolOutcome

_READ_TOOLS = frozenset({"Read", "History"})
_READ_ACTIONS = {
    "Present": frozenset({"find", "read"}),
    "Memory": frozenset({"list", "get"}),
    "TaskMemory": frozenset({"list", "search", "get"}),
    "Notes": frozenset({"list", "search", "get"}),
    "Apps": frozenset({"search", "describe"}),
    "Servers": frozenset({
        "describe", "list", "get", "metrics", "list_dir", "read_file", "processes", "host_details",
        "addresses", "traffic_history", "disk_history", "route_result", "unlock_result",
    }),
}


def _object(text: Any) -> dict[str, Any]:
    try:
        value = json.loads(text or "{}")
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


class DirectFinish:
    """Follows one controller run; ``conclusion`` is the answer it may close with, or ""."""

    def __init__(self) -> None:
        self._only_read = True  # every call before the latest one
        self._latest_read = True
        self._receipt: dict[str, Any] = {}
        self.restart_reply = ''

    def observe(self, name: str, arguments: str, outcome: ToolOutcome) -> None:
        args = _object(arguments)
        action = args.get("action")
        # Never infer batch success from the outer <reads> envelope or file
        # contents. Missing per-batch evidence keeps the ordinary answer step.
        batch = name == "Read" and "reads" in args
        succeeded = (outcome.status == "completed" and outcome.business_success is not False
                     and (not batch or outcome.business_success is True) and not failure_code(outcome.content))
        self._only_read = self._only_read and self._latest_read
        self._latest_read = succeeded and (name in _READ_TOOLS or action in _READ_ACTIONS.get(name, ()))
        self._receipt = _object(outcome.content) if succeeded and name == "Present" and action == "show" else {}
        self.restart_reply = ''
        if (name == 'OpenBearControl' and str(action).strip().lower() == 'restart' and succeeded
                and outcome.business_success is True and outcome.effect_state == 'reported'):
            reply = outcome.metadata.get('restart_reply')
            if isinstance(reply, str):
                self.restart_reply = reply.strip()

    def conclusion(self, context: Any, *, spoken: str = "") -> str:
        receipt = self._receipt
        if (not self._only_read or receipt.get("ok") is not True or receipt.get("finish") is not True
                or receipt.get("delivery") != "queued"):
            return ""
        # Only a turn the user started can publish. One woken by an Agent's result may owe an account of its changes.
        if context is None or context.publish_presentation is None:
            return ""
        shown = context.presentations.get(receipt.get("appId"))
        summary = receipt.get("summary")
        if (not isinstance(shown, dict) or not isinstance(summary, str) or not summary.strip()
                or not receipt.get("displayId")
                or any(shown.get(key) != receipt.get(key) for key in ("displayId", "version"))):
            return ""
        # Text longer than the conclusion is more than a lead-in. The turn would fold it
        # into the work trail, so the model gets to write the answer after all.
        return "" if len(spoken.strip()) > len(summary.strip()) else summary.strip()
