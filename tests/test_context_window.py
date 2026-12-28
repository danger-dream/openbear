"""Window selection and durable history tests. No network or live database."""
from __future__ import annotations

import copy

import pytest

from app.context.store import ContextHistoryUnavailable, ContextOwner, StaleWindow, WindowStore
from app.context.window import (
    CONTEXT_META,
    InputEstimate,
    RequiredContextTooLarge,
    UnsafeWindowBoundary,
    WindowPolicy,
    capped_trigger_tokens,
    estimate_payload,
    estimate_request,
    mark_source,
    select_window,
    protocol_groups,
    required_context_groups,
    source_of,
)
from app.db.engine import DB
from app.llm.events import ToolCall


def human(text="task", source_id="u1"):
    return mark_source({"role": "user", "content": text}, kind="human", source_id=source_id)


def batch(index, *, name="Read", text="result"):
    return [
        mark_source({"role": "assistant", "content": None,
                     "tool_calls": [ToolCall(id=f"t{index}", name=name, arguments="{}")]}),
        mark_source({"role": "tool", "tool_call_id": f"t{index}", "name": name, "content": text}),
    ]


def units(messages):
    return InputEstimate(10 + len(messages) * 10)


def test_cron_original_input_is_pinned_without_becoming_human_or_pinning_old_runs():
    old = mark_source({'role': 'user', 'content': 'old scheduled task'}, kind='cron', source_id='old', run_root_turn_uuid='prior')
    original = mark_source({'role': 'user', 'content': 'only execute the authorized schedule'}, kind='cron', source_id='cron-input', run_root_turn_uuid='active')
    messages = [old, original]
    for i in range(5):
        messages += [mark_source(message, run_root_turn_uuid='active') for message in batch(i)]
    before = copy.deepcopy(messages)
    selected = select_window(messages, estimate=units, target=50, latest_batches=2, active_run_root_turn_uuid='active')
    assert original in selected.messages and old not in selected.messages
    assert selected.messages[0] == original
    assert source_of(selected.messages[0])['kind'] == 'cron'
    assert messages == before
    # Switching to model-summary mode must not weaken original-input retention.
    assert 1 in required_context_groups(messages, protocol_groups(messages))


def test_cron_input_can_anchor_unscoped_tool_batches_and_human_corrections():
    original = mark_source({'role': 'user', 'content': 'scheduled scope'}, kind='cron', source_id='cron-input', run_root_turn_uuid='active')
    correction = mark_source(human('stop at the agreed boundary', 'correction'), kind='human', run_root_turn_uuid='active')
    messages = [original, *batch(0), *batch(1), correction, *batch(2), *batch(3)]
    selected = select_window(messages, estimate=units, target=50, latest_batches=1, active_run_root_turn_uuid='active')
    assert original in selected.messages and correction in selected.messages
    assert any(message.get('tool_call_id') == 't3' for message in selected.messages)
    assert not any(message.get('tool_call_id') == 't0' for message in selected.messages)


def test_preserves_current_run_originals_and_antecedent_not_latest_n():
    messages = [mark_source(human("do not deploy"), kind="human", run_root_turn_uuid="active")]
    for i in range(12):
        messages += batch(i)
    proposal = mark_source({"role": "assistant", "content": "Only edit source; no deployment."})
    messages += [proposal, mark_source(human("yes", "u2"), kind="human", run_root_turn_uuid="active"), *batch(99)]
    before = copy.deepcopy(messages)
    picked = select_window(messages, estimate=units, target=90, latest_batches=1, active_run_root_turn_uuid="active")
    assert [m["content"] for m in picked.messages if m.get("role") == "user"] == ["do not deploy", "yes"]
    assert proposal in picked.messages
    assert picked.changed
    assert messages == before


def test_two_recent_batches_keep_contiguous_middle():
    middle = mark_source({"role": "assistant", "content": "checking both facts"})
    messages = [human(), *batch(0), *batch(1), middle, *batch(2)]
    selected = select_window(messages, estimate=units, target=20, latest_batches=2)
    assert selected.messages == [messages[0], *messages[3:]]
    assert selected.soft_target_exceeded


def test_decision_question_and_free_text_feedback_kept_as_complete_batch():
    messages = [human(), *batch(1, name="UserInteraction", text='{"status":"feedback","confirmed":false,"text":"stop deployment"}'), *batch(2), *batch(3)]
    selected = select_window(messages, estimate=units, target=50, latest_batches=1)
    assert messages[1:3] == selected.messages[1:3]
    assert '"confirmed":false' in selected.messages[2]["content"]


def test_provider_user_role_without_provenance_is_not_a_pin():
    synthetic = {"role": "user", "content": "runtime old message"}
    messages = [human(), synthetic, *batch(1), *batch(2)]
    picked = select_window(messages, estimate=units, target=40, latest_batches=1)
    assert synthetic not in picked.messages


def test_over_capacity_does_not_truncate_or_mutate_requirements():
    messages = [human(), *batch(1)]
    before = copy.deepcopy(messages)
    with pytest.raises(RequiredContextTooLarge):
        select_window(messages, estimate=units, target=20, input_ceiling=30)
    assert messages == before


def test_incomplete_multi_tool_batch_is_rejected():
    messages = [human(), {"role": "assistant", "tool_calls": [ToolCall("a", "Read", "{}"), ToolCall("b", "Read", "{}")], "content": None}, {"role": "tool", "tool_call_id": "a", "content": "ok"}]
    with pytest.raises(UnsafeWindowBoundary):
        select_window(messages, estimate=units, target=100)


def test_opaque_turns_are_dropped_whole_when_opening_new_prefix():
    messages = [human(), *batch(1), *batch(2)]
    messages[1]["native_output_items"] = [{"type": "reasoning", "encrypted_content": "opaque"}]
    messages[1]["reasoning"] = "old provider thought"
    picked = select_window(messages, estimate=units, target=40, latest_batches=1)
    assert all("native_output_items" not in m and "reasoning" not in m for m in picked.messages)
    assert messages[1]["native_output_items"][0]["encrypted_content"] == "opaque"


def test_media_base64_is_not_tokenized_as_text():
    small = estimate_payload({"content": [{"type": "input_image", "image_url": "data:image/png;base64,123"}]})
    large = estimate_payload({"content": [{"type": "input_image", "image_url": "data:image/png;base64," + "a" * 1_000_000}]})
    assert large.tokens == small.tokens
    assert large.request_bytes > small.request_bytes + 900_000
    assert large.media_unknown


def test_image_estimate_follows_pixel_size_for_inline_and_path_images(tmp_path):
    import base64
    import io

    from PIL import Image

    def png(size):
        buffer = io.BytesIO()
        Image.new("RGB", size).save(buffer, format="PNG")
        return base64.b64encode(buffer.getvalue()).decode()

    def anthropic(size):
        return {"content": [{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": png(size)}}]}

    def responses(size):
        return {"content": [{"type": "input_image", "image_url": "data:image/png;base64," + png(size)}]}

    def neutral(size):
        path = tmp_path / f"{size[0]}x{size[1]}.png"
        Image.new("RGB", size).save(path)
        return {"content": [{"type": "image", "path": str(path), "mime_type": "image/png"}]}

    for shape in (anthropic, responses, neutral):
        icon, screen = estimate_payload(shape((100, 100))), estimate_payload(shape((1440, 900)))
        # 100x100 is 13 tokens; 1440x900 is capped at ~1.15MP, 1533 tokens.
        assert screen.tokens - icon.tokens == 1520
        assert screen.media_unknown and icon.media_unknown


def test_estimate_marks_requests_that_replay_thinking():
    plain = {"messages": [{"role": "user", "content": [{"type": "text", "text": "hi"}]},
                          {"role": "assistant", "content": [{"type": "text", "text": "answer"}]}]}
    anthropic = {"messages": [{"role": "assistant", "content": [
        {"type": "thinking", "thinking": "private", "signature": "sig"}, {"type": "text", "text": "answer"}]}]}
    responses = {"input": [{"type": "reasoning", "encrypted_content": "opaque"}]}
    neutral_view = {"messages": [{"role": "assistant", "content": "answer", "reasoning": "private", "signature": "sig"}]}
    assert not estimate_payload(plain).reasoning
    assert all(estimate_payload(p).reasoning for p in (anthropic, responses, neutral_view))


def test_system_and_tools_count_inside_total_budget():
    messages = [human()]
    small = estimate_request(messages, system="s", tools=[])
    large = estimate_request(messages, system="s" * 1000, tools=[{"name": "Read", "description": "d" * 1000}])
    assert large.tokens > small.tokens + 400


@pytest.mark.parametrize("protocol", ["chat", "responses", "anthropic"])
def test_actual_production_serializers_accept_selected_batches(protocol):
    from app.llm.anthropic import AnthropicBackend
    from app.llm.openai_chat import OpenAIChatBackend
    from app.llm.openai_responses import OpenAIResponsesBackend
    cls = {"chat": OpenAIChatBackend, "responses": OpenAIResponsesBackend, "anthropic": AnthropicBackend}[protocol]
    backend = cls(None, "https://isolated.invalid", "")
    def estimator(messages):
        return estimate_request(messages, system="system", tools=[], backend=backend, model="test", max_tokens=1024)

    picked = select_window([human(), *batch(1), *batch(2)], estimate=estimator, target=150, latest_batches=1)
    assert picked.estimate.tokens > 0
    assert CONTEXT_META not in str(backend.build_payload(picked.messages, model="test", system="s", tools=[], max_tokens=100, stream=False))


def test_estimation_accepts_union_type_tool_schemas_without_misreading_them_as_media():
    estimate = estimate_request([human()], system="system", tools=[{
        "name": "Progress", "parameters": {"type": "object", "properties": {
            "evidence": {"type": ["array", "object"], "description": "Preserve every Plan criterion"},
        }},
    }])
    assert estimate.tokens > 0
    assert not estimate.media_unknown


def test_policy_uses_explicit_trigger_without_output_or_metadata_cap():
    policy = WindowPolicy(100_000, trigger_tokens=300_000, max_output_tokens=10_000)
    assert policy.threshold == 300_000
    # Retention is an absolute message budget, independent of the trigger.
    assert policy.target() == 40_000 == WindowPolicy(1_000_000, trigger_tokens=850_000).target()
    assert policy.dialogue_target() == 10_000
    assert policy.target(attempt=1) < policy.target()


@pytest.fixture
async def db(tmp_path):
    instance = DB(str(tmp_path / "isolated.db"))
    await instance.connect()
    yield instance
    await instance.close()


def agent_store(db, identity="agent-one", task="task-one"):
    return WindowStore(db, ContextOwner.agent(task_uuid=task, agent_session_uuid=identity, conversation_uuid="conversation"))


async def save(store, messages, **kwargs):
    version = await store.archive(messages)
    return await store.save(messages, expected_revision=version["revision"], expected_source_revision=version["sourceRevision"], route="test-route", **kwargs)


@pytest.mark.asyncio
async def test_agent_history_outlives_window_and_task_checkpoint(db):
    store = agent_store(db)
    messages = [human(), *batch(1, text="x" * 70_000), *batch(2)]
    version = await store.archive(messages)
    event_id = messages[2][CONTEXT_META]["id"]
    picked = select_window(messages, estimate=units, target=40, latest_batches=1)
    await store.save(picked.messages, expected_revision=version["revision"], expected_source_revision=version["sourceRevision"], route="route", rotated=True)
    assert len((await store.event_payload(event_id))["payload"]["content"]) == 70_000
    continued = agent_store(db, task="task-two")
    assert await continued.restore_messages() == picked.messages
    assert len((await continued.event_payload(event_id))["payload"]["content"]) == 70_000


@pytest.mark.asyncio
async def test_private_history_rejects_another_instance(db):
    one, two = agent_store(db), agent_store(db, "agent-two")
    messages = [human()]
    await save(one, messages)
    with pytest.raises(ContextHistoryUnavailable):
        await two.event_payload("u1")
    assert (await two.index())["events"] == []


@pytest.mark.asyncio
async def test_repeated_checkpoints_do_not_duplicate_agent_history(db):
    store = agent_store(db)
    messages = [human(), *batch(1)]
    await save(store, messages)
    await save(store, messages)
    assert len((await store.index())["events"]) == 3


@pytest.mark.asyncio
async def test_late_usage_cannot_repopulate_a_rotated_window(db):
    store = agent_store(db)
    messages = [human(), *batch(1)]
    await save(store, messages)
    ticket = await store.begin_request(route="test-route")
    await save(store, messages, rotated=True)
    assert not await store.observe_usage(ticket, tokens=300_000)
    assert not (await store.load())["usage_known"]
    fresh = await store.begin_request(route="test-route")
    assert await store.observe_usage(fresh, tokens=30_000)
    assert (await store.load())["usage_tokens"] == 30_000


def test_agent_trigger_cap_only_lowers_the_model_threshold():
    assert capped_trigger_tokens(850_000, 1_000_000, 0.7, 300_000) == 300_000
    assert capped_trigger_tokens(200_000, 1_000_000, 0.7, 300_000) == 200_000
    assert capped_trigger_tokens(0, 1_000_000, 0.7, 300_000) == 300_000, "the ratio threshold is capped too"
    assert capped_trigger_tokens(850_000, 1_000_000, 0.7, 0) == 850_000
    assert capped_trigger_tokens(0, 0, 0.7, 300_000) == 300_000


@pytest.mark.asyncio
async def test_last_request_time_is_recorded_and_survives_saves_and_rotation(db):
    store = agent_store(db)
    messages = [human(), *batch(1)]
    await save(store, messages)
    await store.begin_request(route="test-route")
    recorded = (await store.load())["state"]["lastRequestAt"]
    assert recorded > 0
    await save(store, [*messages, *batch(2)])
    assert (await store.load())["state"]["lastRequestAt"] == recorded
    await save(store, messages, rotated=True)
    assert (await store.load())["state"]["lastRequestAt"] == recorded


@pytest.mark.asyncio
async def test_request_without_reported_usage_keeps_last_measurement(db):
    store = agent_store(db)
    await save(store, [human()])
    measured = await store.begin_request(route="test-route")
    assert await store.observe_usage(measured, tokens=20_000)
    calibration = (await store.load())["state"]["calibration"]
    rejected = await store.begin_request(route="test-route")
    assert not await store.observe_usage(rejected, tokens=None)
    saved = await store.load()
    assert (saved["usage_known"], saved["usage_tokens"]) == (1, 20_000)
    assert saved["state"]["calibration"] == calibration
    later = await store.begin_request(route="test-route")
    assert await store.observe_usage(later, tokens=21_000)
    assert (await store.load())["usage_tokens"] == 21_000


@pytest.mark.asyncio
async def test_same_window_older_request_cannot_override_later_request(db):
    store = agent_store(db)
    await save(store, [human()])
    old = await store.begin_request(route="test-route")
    new = await store.begin_request(route="test-route")
    assert await store.observe_usage(new, tokens=20_000)
    assert not await store.observe_usage(old, tokens=100)
    assert (await store.load())["usage_tokens"] == 20_000


@pytest.mark.asyncio
async def test_control_arriving_after_selection_rejects_window_commit(db):
    store = agent_store(db)
    messages = [human(), *batch(1)]
    selected_at = await store.archive(messages)
    control = mark_source({"role": "user", "content": "stop"}, kind="control")
    await store.archive([control])
    with pytest.raises(StaleWindow):
        await store.save(messages, expected_revision=selected_at["revision"], expected_source_revision=selected_at["sourceRevision"], route="route", rotated=True)
    assert (await store.load())["window_version"] == 0


@pytest.mark.asyncio
async def test_failed_save_transaction_does_not_publish_rotation(db):
    store = agent_store(db)
    messages = [human()]
    at = await store.archive(messages)
    never_archived = mark_source({"role": "assistant", "content": "missing"})
    with pytest.raises(ContextHistoryUnavailable):
        await store.save([*messages, never_archived], expected_revision=at["revision"], expected_source_revision=at["sourceRevision"], route="route", rotated=True)
    assert (await store.load())["window_version"] == 0
    cur = await db.conn.execute("SELECT COUNT(*) AS n FROM context_window_rotations")
    assert (await cur.fetchone())["n"] == 0


@pytest.mark.asyncio
async def test_history_snapshot_pagination_does_not_skip_new_appends(db):
    store = agent_store(db)
    messages = [human(), *batch(1), *batch(2)]
    await store.archive(messages)
    first = await store.index(limit=2)
    await store.archive(batch(3))
    next_page = await store.index(after=first["nextAfter"], high_water=first["highWater"], limit=10)
    assert len(next_page["events"]) == 3
    assert not next_page["hasMore"]
    assert len((await store.index())["events"]) == 7


@pytest.mark.asyncio
async def test_archive_source_mutation_is_rejected_without_partial_append(db):
    store = agent_store(db)
    messages = [human(), *batch(1)]
    await store.archive(messages)
    messages[0]["content"] = "silently changed user instruction"
    with pytest.raises(StaleWindow):
        await store.archive([mark_source({"role": "assistant", "content": "new"}), *messages])
    assert len((await store.index())["events"]) == 3


@pytest.mark.asyncio
async def test_history_index_distinguishes_calls_results_and_searches_unescaped_text(db):
    store = agent_store(db)
    records = batch(1, text='{"part": 1, "tag": "exact\\quoted"}')
    records[0]['tool_calls'][0].arguments = '{"part":1}'
    await store.archive(records)
    found = await store.index(query='"part"')
    assert [(item['role'], item['toolName']) for item in found['events']] == [
        ('assistant', 'Read'), ('tool', 'Read')]
    assert found['events'][0]['toolCallId'] == found['events'][1]['toolCallId'] == 't1'
    assert 'text' not in found['events'][0]


@pytest.mark.asyncio
async def test_same_model_id_on_another_provider_invalidates_usage_not_selection(db):
    from types import SimpleNamespace

    from app.context.runtime import WindowRuntime
    from app.llm.events import Usage

    store = agent_store(db)
    backend = SimpleNamespace(protocol='responses', _base='https://one.invalid')
    runtime = WindowRuntime(store, WindowPolicy(100000, trigger_tokens=90000), backend=backend, model='same-id')
    messages = await runtime.prepare([human(), *batch(1)], system='same system', tools=[])
    await runtime.begin_request()
    await runtime.observe_usage(Usage(input_tokens=4000))
    old_version = runtime.window_version
    old_route = runtime.route
    backend._base = 'https://two.invalid'
    changed = await runtime.prepare(messages, system='same system', tools=[])
    assert changed == messages
    assert runtime.route != old_route
    assert runtime.window_version > old_version
    assert not (await store.load())['usage_known']
    assert await store.restore_messages() == messages


@pytest.mark.asyncio
@pytest.mark.parametrize("idle_s,min_tokens,compacted", [
    (4000, 1000, True),     # the cache lapsed on a large context: compact before writing it again
    (60, 1000, False),      # the cache is still warm
    (4000, 50_000, False),  # too small to be worth it
])
async def test_a_request_after_the_cache_lapsed_compacts_first(db, idle_s, min_tokens, compacted):
    from types import SimpleNamespace

    from app.context.runtime import WindowRuntime
    from app.db.engine import now_ts

    store = agent_store(db)
    rotations = []

    async def rotated(detail):
        rotations.append(detail)
    runtime = WindowRuntime(store, WindowPolicy(100000, trigger_tokens=90000, retain_tokens=300, dialogue_tokens=0),
                            backend=SimpleNamespace(protocol="responses", _base="https://one.invalid"), model="m",
                            on_rotated=rotated, cache_ttl_s=3600, cache_expired_min_tokens=min_tokens)
    messages = [human(), *[item for index in range(1, 7) for item in batch(index, text="x" * 2000)]]
    messages = await runtime.prepare(messages, system="system", tools=[])
    await runtime.begin_request()
    assert await runtime.prepare(messages, system="system", tools=[]) == messages and not rotations
    await db.conn.execute("UPDATE context_windows SET state_json=json_set(state_json,'$.lastRequestAt',?) WHERE owner_key=?",
                          (now_ts() - idle_s, store.owner.key))
    await db.conn.commit()
    after = await runtime.prepare(messages, system="system", tools=[])
    assert bool(rotations) == compacted
    if compacted:
        assert rotations[0]["source"] == "cache_expired" and len(after) < len(messages)


@pytest.mark.asyncio
async def test_compaction_only_for_a_lapsed_cache_is_skipped_when_it_fails(db):
    from types import SimpleNamespace

    from app.context.runtime import WindowRuntime
    from app.context.strategies import ContextCompressionError
    from app.db.engine import now_ts

    class Failing:
        async def compress(self, request):
            raise ContextCompressionError("summary_models_failed; original_context_preserved")

    async def strategy():
        return "model_summary"

    def runtime(trigger):
        return WindowRuntime(agent_store(db), WindowPolicy(100000, trigger_tokens=trigger, retain_tokens=300, dialogue_tokens=0),
                             backend=SimpleNamespace(protocol="responses", _base="https://one.invalid"), model="m",
                             strategy_resolver=strategy, strategies={"model_summary": Failing()},
                             cache_ttl_s=3600, cache_expired_min_tokens=1000)
    messages = [human(), *[item for index in range(1, 7) for item in batch(index, text="x" * 2000)]]
    first = runtime(90000)
    messages = await first.prepare(messages, system="system", tools=[])
    await first.begin_request()
    await db.conn.execute("UPDATE context_windows SET state_json=json_set(state_json,'$.lastRequestAt',?)", (now_ts() - 4000,))
    await db.conn.commit()
    assert await first.prepare(messages, system="system", tools=[]) == messages
    # Over the threshold the compaction is required, and its failure still stops the request.
    with pytest.raises(ContextCompressionError):
        await runtime(1000).prepare(messages, system="system", tools=[])
