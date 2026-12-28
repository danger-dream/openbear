"""Conversation-reference character policy; no model-dependent token gate.

Only visible user/assistant body Unicode code points count. Catalog readers
project sizes, not transcripts; authoritative send resolution never uses caches.
"""
from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path

from app.tools.history import (
    _group_turns,
    _history_text,
    _json_dict,
    _repeats_presentation,
    _render_turns,
    _resolve_conversation,
    _visible_history_items,
)

CONVERSATION_CONTENT_LIMIT = 20_000
CONVERSATION_KINDS = {"chat", "turn", "message"}
CONVERSATION_MODE_REASONS = {"conversation_too_long", "conversation_total_limit"}


def _visible_chars(payload_json, internal):
    payload = json.loads(payload_json or "{}")
    if internal or not isinstance(payload, dict) or payload.get("hidden") or payload.get("internal"):
        return 0
    text = _history_text(payload)
    return len(text) if text.strip() else 0


def _same_summary(previous, current):
    return _repeats_presentation(_history_text(_json_dict(previous)), _json_dict(current))


def history_sizes(conn, conversation_uuid):
    """SQLite returns only IDs/lengths. Match History visibility and text choice."""
    conn.create_function("reference_body_chars", 2, _visible_chars)
    conn.create_function("reference_repeated_summary", 2, _same_summary)
    rows = conn.execute(
        """SELECT id,op_id,op_type,turn_uuid,COALESCE(NULLIF(turn_uuid,''),'seq:' || display_seq) AS turn_id,
                  reference_body_chars(CASE WHEN json_valid(payload_json) THEN payload_json ELSE '{}' END,internal) AS chars
           FROM web_operations WHERE conversation_uuid=?
             AND op_type IN ('user_message','assistant_message') ORDER BY display_seq,id""",
        (conversation_uuid,),
    )
    turns, messages = {}, {}
    previous = None
    for row in rows:
        if not row["chars"]:
            continue
        # A direct result is still addressable by ID. Only group totals drop the
        # adjacent copy, using the same exact comparison as visible History.
        messages[row["op_id"]] = row["chars"]
        if (previous is not None and previous["op_id"].startswith("presentation:")
                and row["op_type"] == "assistant_message" and row["chars"] == previous["chars"]
                and (row["turn_uuid"] or "") == (previous["turn_uuid"] or "")
                and conn.execute("""SELECT reference_repeated_summary(a.payload_json, b.payload_json)
                                    FROM web_operations a, web_operations b WHERE a.id=? AND b.id=?""",
                                 (previous["id"], row["id"])).fetchone()[0]):
            turns[previous["turn_id"]] -= previous["chars"]
            if not turns[previous["turn_id"]]:
                del turns[previous["turn_id"]]
        turns[row["turn_id"]] = turns.get(row["turn_id"], 0) + row["chars"]
        previous = row
    return {"bodyChars": sum(turns.values()), "recentTurnChars": list(reversed(list(turns.values())))[:50],
            "turns": turns, "messages": messages}


def catalog_history_sizes(conn, conversation_uuid, cache=None, *, revision=0):
    # The operation writer maintains a monotonic per-conversation content
    # revision. A stream may advance it every frame; materialize at most once per
    # two seconds, then scan only that changed conversation—not every history.
    now = time.monotonic()
    previous = (cache or {}).get(conversation_uuid)
    if previous and now - previous[0] < 2:
        return previous[2]
    signature = int(revision or 0)
    if previous and previous[1] == signature:
        value = previous[2]
    else:
        # The catalog never resolves individual turns or messages. Only the
        # authoritative send path needs those potentially unbounded maps.
        sizes = history_sizes(conn, conversation_uuid)
        value = {"bodyChars": sizes["bodyChars"], "recentTurnChars": sizes["recentTurnChars"]}
    if cache is not None:
        cache[conversation_uuid] = (now, signature, value)
    return value


def selected_chars(sizes, ref):
    if ref["kind"] == "turn":
        return sizes["turns"].get(ref["itemId"])
    if ref["kind"] == "message":
        return sizes["messages"].get(ref["itemId"])
    if ref.get("scope") == "recent":
        return sum(sizes["recentTurnChars"][:ref.get("turns", 20)])
    return sizes["bodyChars"]


def conversation_material(db_path, ref, *, owner, remaining, metadata_only=False):
    """Check and freeze within one SQLite snapshot; over-limit bodies never leave it."""
    with sqlite3.connect(Path(db_path).resolve().as_uri() + "?mode=ro", uri=True) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("BEGIN")
        info = _resolve_conversation(conn, ref["id"])
        if info is None or info.owner_chat_id != owner:
            return None
        sizes = history_sizes(conn, ref["id"])
        chars = selected_chars(sizes, ref)
        if chars is None:
            return None
        result = {"bodyChars": chars, "contentLimit": CONVERSATION_CONTENT_LIMIT, "sourceLabel": info.title or ref["label"]}
        if metadata_only or chars > remaining:
            return result
        items = _visible_history_items(conn, ref["id"], op_id=ref.get("itemId") if ref["kind"] == "message" else None)
        if ref["kind"] == "message":
            result["content"] = items[0].text
        else:
            turns = _group_turns(items)
            if ref["kind"] == "turn":
                turns = [turn for turn in turns if turn.turn_uuid == ref["itemId"]]
            elif ref.get("scope") == "recent":
                turns = turns[-ref.get("turns", 20):]
            # Body policy excludes History headers. Do not truncate a permitted
            # selection merely because the readable envelope adds characters.
            result["content"] = _render_turns(info, turns, total_turns=len(turns), max_chars=chars + len(items) * 2000 + 10000)
        return result
