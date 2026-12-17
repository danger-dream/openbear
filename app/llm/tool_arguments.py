"""Safe JSON-object normalization for persisted and replayed tool call arguments."""
from __future__ import annotations

import json
from typing import Any

from app.llm.events import ToolCall
from app.tools.json_repair import extract_balanced_json


def is_valid_tool_arguments_json(raw: Any) -> bool:
    """Return True when raw is empty or already a JSON object string."""
    if raw is None:
        return True
    if not isinstance(raw, str):
        return False
    text = raw.strip()
    if not text:
        return True
    try:
        return isinstance(json.loads(text), dict)
    except (ValueError, TypeError):
        return False


def safe_tool_arguments_json(raw: Any) -> str:
    """Preserve valid JSON-object argument strings verbatim; fallback to '{}' otherwise."""
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return "{}"
        try:
            if isinstance(json.loads(text), dict):
                return raw
        except (ValueError, TypeError):
            pass
    return "{}"


def safe_tool_arguments_dict(raw: Any) -> dict[str, Any]:
    """Decode tool call arguments as a dict, falling back to {} for corrupted JSON."""
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
        except (ValueError, TypeError):
            pass
    return {}


def sanitize_tool_call_for_storage(call: ToolCall) -> tuple[ToolCall, bool]:
    """Return a storage/replay-safe ToolCall and whether arguments were changed."""
    raw = call.arguments
    if is_valid_tool_arguments_json(raw):
        return call, False
    if isinstance(raw, str):
        repaired = extract_balanced_json(raw)
        if isinstance(repaired, dict):
            return ToolCall(
                id=call.id,
                name=call.name,
                arguments=json.dumps(repaired, ensure_ascii=False),
            ), True
    return ToolCall(id=call.id, name=call.name, arguments="{}"), True
