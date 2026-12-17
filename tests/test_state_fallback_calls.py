from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.db.engine import DB
from app.web_console.chat_state import WebAdminChatStateMixin


@pytest.fixture
async def db(tmp_path):
    database = DB(str(tmp_path / "state-calls.db"))
    await database.connect()
    yield database
    await database.close()


def op(turn: str, run: str, op_type: str, at: int) -> dict:
    return {"turnId": turn, "runId": run, "opType": op_type, "createdAtMs": at * 1000}


async def seed(db: DB, *seconds: int) -> None:
    for at in seconds:
        await db.conn.execute(
            "INSERT INTO model_calls (chat_id, session_uuid, attempt_id, total_time_ms, created_at) VALUES (7, 's', ?, 1000, ?)",
            (f"a{at}", at),
        )
        await db.conn.execute("INSERT INTO tool_calls (chat_id, session_uuid, created_at) VALUES (7, 's', ?)", (at,))
    await db.conn.commit()


async def test_only_runs_without_stats_get_ledger_rows(db: DB):
    host = SimpleNamespace(db=db)
    await seed(db, 1000, 1005, 2000, 2010, 3010, 3020)
    operations = [
        op("t1", "r1", "user_message", 1000), op("t1", "r1", "stats", 1010),
        op("t2", "r2", "user_message", 2000), op("t2", "r2", "assistant_message", 2015),
        op("t3", "r3", "user_message", 3000), op("t3", "r3", "stats", 3030),
    ]
    models, tools = await WebAdminChatStateMixin._turn_fallback_calls(host, 7, "s", operations)
    assert sorted({row["created_at"] for row in models}) == [2000, 2010]
    assert sorted({row["created_at"] for row in tools}) == [2000, 2010]

    # A run still going has no later run to end its span.
    models, _ = await WebAdminChatStateMixin._turn_fallback_calls(host, 7, "s", operations[:4])
    assert sorted(row["created_at"] for row in models) == [2000, 2010, 3010, 3020]

    with_stats = [o for o in operations if o["turnId"] != "t2"]
    assert await WebAdminChatStateMixin._turn_fallback_calls(host, 7, "s", with_stats) == ([], [])


async def test_session_total_keeps_the_first_500_calls(db: DB):
    host = SimpleNamespace(db=db)
    await seed(db, *range(10_000, 10_600))
    assert await WebAdminChatStateMixin._chat_model_calls_ms(host, 7, "s") == 500 * 1000
    assert await WebAdminChatStateMixin._chat_model_calls_ms(host, 7, "") == 0
