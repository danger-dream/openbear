"""The minimap is an owned, display-only index, not a history/reference read."""
from __future__ import annotations

import json

from tests.test_builtin_template_import import _login_cookie, web_env  # noqa: F401
from tests.test_reference_mentions import insert_op


async def test_turn_navigation_is_complete_ordered_and_private(web_env, monkeypatch):  # noqa: F811
    e = web_env
    row = await e.server._create_web_conversation(123, title="Navigation", model="openai/gpt")
    conv = row["conversation_uuid"]
    cookies = await _login_cookie(e)
    endpoint = f"/api/reference-history/{conv}?view=navigation&offset=all"
    for i in reversed(range(1, 104)):
        await insert_op(e, conv, f"q:{i}", f"t:{i}", i * 10, text=f"question {i}")
    await insert_op(e, conv, "first", "first", 1, text="[链接](openbear://ref/doc/12)\n" + "长" * 5000 + "PRIVATE")
    await insert_op(e, conv, "upload", "upload", 1, payload={"attachments": [{"fileName": "PRIVATE"}]})
    for flag in ("internal", "hidden", "queued", "interruption"):
        await insert_op(e, conv, flag, flag, 2, payload={flag: True, "text": "PRIVATE"})
    for kind in ("assistant_message", "reasoning", "tool"):
        await insert_op(e, conv, kind, kind, 3, op_type=kind, text="PRIVATE")
    await insert_op(e, conv, "internal-op", "internal-op", 4, internal=1, text="PRIVATE")
    await insert_op(e, conv, "masked", "masked", 5, text="PRIVATE")
    await e.db.conn.execute("INSERT INTO web_hidden_operations VALUES (?, 'masked', 1)", (conv,))
    await e.db.conn.commit()

    def no_transcript(*args, **kwargs):
        raise AssertionError("turn navigation materialized the transcript")

    monkeypatch.setattr("app.web_console.reference_api._visible_history_items", no_transcript)
    response = await e.client.get(endpoint, cookies=cookies)
    assert response.status == 200
    assert response.headers["Cache-Control"] == "no-store"
    data = await response.json()
    assert data["view"] == "navigation" and data["conversationUuid"] == conv
    assert "PRIVATE" not in json.dumps(data)
    items = data["items"]
    assert [i["opId"] for i in items] == ["first", "upload", *[f"q:{i}" for i in range(1, 104)]]
    assert items[0]["label"].startswith("链接") and len(items[0]["label"]) <= 100
    assert items[1]["label"] == ""
    assert items[-1] == {"opId": "q:103", "displaySeq": 1030, "label": "question 103"}

    await e.db.conn.execute("UPDATE web_conversations SET assistant=1 WHERE conversation_uuid=?", (conv,))
    await e.db.conn.commit()
    assert (await e.client.get(endpoint, cookies=cookies)).status == 404
    await e.db.conn.execute("UPDATE web_conversations SET assistant=0, owner_chat_id=456 WHERE conversation_uuid=?", (conv,))
    await e.db.conn.commit()
    assert (await e.client.get(endpoint, cookies=cookies)).status == 404
