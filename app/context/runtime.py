"""Shared window lifecycle, separate from Controller/Agent execution policy."""
from __future__ import annotations

import asyncio
import contextlib
import copy
import hashlib
import json
import time
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from app.agent.native_continuation import (
    serialize_messages,
    validate_model_context,
)
from app.context import image_one_turn
from app.context.configuration import normalize_strategy
from app.context.media_recovery import reference_earlier_round_media, reference_historical_media
from app.context.prompts import effective_context_prompt
from app.context.store import (
    ArchivePlan,
    ControllerBoundary,
    RequestTicket,
    SavePlan,
    StaleWindow,
    WindowStore,
)
from app.context.strategies import (
    CompressionRequest,
    ContextCompressionError,
    ContextStrategy,
    SlidingWindowStrategy,
)
from app.context.tool_artifacts import externalize_tool_results
from app.context.window import (
    InputEstimate,
    RequiredContextTooLarge,
    WindowPolicy,
    estimate_request,
    mark_source,
    neutral_context,
    neutral_view,
    sanitize_window_checkpoint,
    source_of,
)
from app.llm.base import Message
from app.llm.events import Usage
from app.llm.image_work import has_images, run_image_work


@dataclass
class CheckpointPlan:
    messages: list[Message]
    archive: ArchivePlan
    safe: list[Message]
    dropped: int
    safe_archive: ArchivePlan | None
    serialized: list[dict[str, Any]]
    save: SavePlan
    loaded: dict[str, Any] | None


class ContextManager:
    def __init__(
        self, store: WindowStore, policy: WindowPolicy, *, backend: Any,
        model: str, on_rotated: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        strategy_resolver: Callable[[], Awaitable[str]] | None = None,
        strategies: dict[str, ContextStrategy] | None = None,
        on_state: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        active_run_root_turn_uuid: str = "",
        model_label: str = "",
        restored_controller_anchor: dict[str, Any] | None = None,
        frozen_system: bool = False,
        image_one_turn_resolver: Callable[[], Awaitable[dict[str, bool]]] | None = None,
        rebuild_system: Callable[[str], Awaitable[str]] | None = None,
        cache_ttl_s: float = 0,
        cache_expired_min_tokens: int = 0,
    ) -> None:
        """cache_ttl_s: how long the provider keeps this owner's prompt cache. A
        request after that, with more than cache_expired_min_tokens of context,
        compacts first: the whole prefix is written again anyway, so it might as
        well be small, and so is every read after it."""
        self.store = store
        self.cache_ttl_s = cache_ttl_s
        self.cache_expired_min_tokens = cache_expired_min_tokens
        self.policy = policy
        self.backend = backend
        self.model = model
        self.model_label = model_label
        self.restored_controller_anchor = copy.deepcopy(restored_controller_anchor)
        self.request_options: dict[str, Any] = {}
        self.replay_identity = ""
        self.on_rotated = on_rotated
        self.ticket: RequestTicket | None = None
        self.route = ""
        self.window_version = 0
        self.state_revision = 0
        self.last_estimate: InputEstimate | None = None
        self.strategy_resolver = strategy_resolver
        self.image_one_turn_resolver = image_one_turn_resolver
        self.rebuild_system = rebuild_system
        self.image_one_turn = image_one_turn.normalize(None)
        self.strategies = {"sliding_window": SlidingWindowStrategy(), **(strategies or {})}
        self.active_strategy = "sliding_window"
        self.system = ""
        self.frozen_system = frozen_system
        self.pending = False
        self.media_overflow = False
        self._lock = asyncio.Lock()
        self.on_state = on_state
        self.active_run_root_turn_uuid = active_run_root_turn_uuid
        self._active_compression: dict[str, Any] | None = None

    async def prepare(self, messages: list[Message], **kwargs: Any) -> list[Message]:
        async with self._lock:
            # Snapshot once at this boundary. An in-flight algorithm never changes
            # because the user switches the next compression's strategy.
            if self.strategy_resolver:
                self.active_strategy = normalize_strategy(await self.strategy_resolver())
            if self.image_one_turn_resolver:
                self.image_one_turn = image_one_turn.normalize(await self.image_one_turn_resolver())
            self._active_compression = None
            try:
                return await self._prepare(messages, **kwargs)
            except BaseException as exc:
                if self._active_compression and self.on_state:
                    with contextlib.suppress(Exception):
                        await self.on_state({**self._active_compression,
                            "status": "cancelled" if isinstance(exc, asyncio.CancelledError) else "failed",
                            "error": str(exc)[:500], "active": False,
                            "instructionsPreserved": not self._active_compression.get("stateCommitted", False)})
                raise
            finally:
                self._active_compression = None

    def bind_sources(self, messages: list[Message], *, origin_task_uuid: str | None = None) -> None:
        """Only call on the owning runner's constructed messages, not tool text."""
        from app.task_memory import is_task_memory_runtime_message
        for message in messages:
            if source_of(message).get("id"):
                continue
            agent_runtime = message.get("_openbear_runtime") or {}
            runtime_kind = agent_runtime.get("kind") if isinstance(agent_runtime, dict) else ""
            if source_of(message).get("kind"):
                kind = str(source_of(message)["kind"])
            elif is_task_memory_runtime_message(message) or runtime_kind in {"rath_agent_plan_runtime", "agent_capabilities", "agent_completion_gate", "work_items_state", "work_items_focus"}:
                kind = "runtime"
            elif runtime_kind == "rath_agent_context_summary":
                kind = "legacy_handoff"
            elif message.get("role") == "user":
                # Caller-created user messages in Agent are task/control inputs;
                # Controller synthetic notifications must be marked at creation.
                kind = "task" if self.store.owner.kind == "agent" else "human"
            else:
                kind = "execution"
            mark_source(message, kind=kind,
                        task_uuid=self.store.owner.task_uuid if origin_task_uuid is None else origin_task_uuid,
                        run_root_turn_uuid=self.active_run_root_turn_uuid)

    async def restore_source_scopes(self, messages: list[Message], *, origin_task_uuid: str = "") -> None:
        """Enrich provenance only, never rewrite archived semantic originals.

        Old Controller checkpoints have turn_uuid but not the same-run root.
        Resolve it from their exact transcript rows. Agent checkpoints use the
        original event's task; only truly unmarked legacy units fall back to the
        checkpoint's owning task, NOT a Continue round's new task.
        CONTEXT_META is excluded from source fingerprints by WindowStore.
        """
        owner = self.store.owner
        pending = [m for m in messages if not source_of(m).get(
            "task_uuid" if owner.kind == "agent" else "run_root_turn_uuid")]
        for offset in range(0, len(pending), 400):
            chunk = pending[offset:offset + 400]
            if owner.kind == "agent":
                ids = [str(source_of(m).get("id") or "") for m in chunk]
                if not ids:
                    continue
                cur = await self.store.db.conn.execute(
                    f"SELECT event_id,task_uuid FROM context_execution_events WHERE owner_key=? AND event_id IN ({','.join('?' for _ in ids)})",
                    (owner.key, *ids),
                )
                owners = {str(row["event_id"]): str(row["task_uuid"] or "") for row in await cur.fetchall()}
                for message in chunk:
                    meta = source_of(message)
                    task = owners.get(str(meta.get("id") or "")) or origin_task_uuid
                    if task:
                        message["openbear_context_source"] = {**meta, "task_uuid": task}
            else:
                ids = [int(source_of(m).get("message_id") or 0) for m in chunk]
                if not ids:
                    continue
                cur = await self.store.db.conn.execute(
                    f"SELECT id,turn_uuid,run_root_turn_uuid FROM messages WHERE chat_id=? AND id IN ({','.join('?' for _ in ids)})",
                    (owner.chat_id, *ids),
                )
                roots = {int(row["id"]): str(row["run_root_turn_uuid"] or row["turn_uuid"] or "") for row in await cur.fetchall()}
                for message in chunk:
                    meta = source_of(message)
                    root = roots.get(int(meta.get("message_id") or 0))
                    if root:
                        message["openbear_context_source"] = {**meta, "run_root_turn_uuid": root}
        if origin_task_uuid:
            self.bind_sources(messages, origin_task_uuid=origin_task_uuid)

    def request_route(self, system: str, tools: list[dict[str, Any]]) -> str:
        payload = {"model": self.model, "protocol": str(getattr(self.backend, "protocol", "")),
                   # Identical model IDs on different providers are not the same
                   # route. Only the resulting digest is persisted or exposed.
                   "endpoint": str(getattr(self.backend, "_base", "")),
                   "maxOutputTokens": self.policy.max_output_tokens,
                   "system": system, "tools": tools, "modelLabel": self.model_label,
                   "requestOptions": self.request_options}
        return hashlib.sha256(json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str).encode()).hexdigest()

    async def plan_checkpoint(self, messages: list[Message]) -> CheckpointPlan:
        """Everything checkpoint() computes without the writer, for callers that hold it."""
        self.bind_sources(messages)
        archive = self.store.plan_archive(messages)
        safe, dropped = sanitize_window_checkpoint(messages)
        serialized = serialize_messages(neutral_view(safe))
        return CheckpointPlan(
            messages, archive, safe, dropped, self.store.plan_archive(safe) if dropped else None,
            serialized, self.store.plan_save(safe, serialized=serialized), await self.store.load(),
        )

    async def checkpoint(
        self, messages: list[Message], *, extra_state: dict[str, Any] | None = None,
        route: str | None = None, plan: CheckpointPlan | None = None,
    ) -> dict[str, Any]:
        if plan is None or plan.messages is not messages:
            self.bind_sources(messages)
            archived = await self.store.archive(messages)
            safe, dropped = sanitize_window_checkpoint(messages)
            if dropped:
                archived = await self.store.archive(safe)
            serialized = serialize_messages(neutral_view(safe))
            save_plan = self.store.plan_save(safe, serialized=serialized)
            saved_state = ((await self.store.load(fresh=True)) or {}).get("state") or {}
        else:
            safe, dropped, serialized, save_plan = plan.safe, plan.dropped, plan.serialized, plan.save
            archived = await self.store.archive(messages, plan=plan.archive)
            if dropped:
                archived = await self.store.archive(safe, plan=plan.safe_archive)
            # The pre-read state is reused only if the writer still sees its
            # revision. Writes that skip the revision (calibration, coverage)
            # never touch the keys read from saved_state below.
            loaded = plan.loaded
            if loaded is None or await self.store.current_revision() != loaded["revision"]:
                loaded = await self.store.load(fresh=True)
            saved_state = (loaded or {}).get("state") or {}
        # Checkpoints do not change the request identity; keep it even when a
        # compatibility caller has not supplied the full label/options yet.
        identity = {key: saved_state[key] for key in ("requestModelLabel", "replayIdentity", "systemReplacement") if key in saved_state}
        if self.model_label:
            identity["requestModelLabel"] = self.model_label
        if self.replay_identity:
            identity["replayIdentity"] = self.replay_identity
        measurement = {}
        if saved_state.get("messages") == serialized:
            measurement = {key: saved_state[key] for key in (
                "rawEstimatedInputTokens", "rawEstimateReasoning", "estimatedNextInputTokens", "mediaTokensUnknown"
            ) if key in saved_state}
        extra = {**measurement, **(extra_state or {}), **identity, "incompleteBatch": bool(dropped)}
        saved_route = route if route is not None else self.route
        if not saved_route:
            saved_route = str(((await self.store.load(fresh=True)) or {}).get("route_fingerprint") or "")
        saved = await self.store.save(
            safe, expected_revision=archived["revision"], expected_source_revision=archived["sourceRevision"],
            route=saved_route, extra_state=extra, plan=save_plan,
        )
        self.window_version = saved["windowVersion"]
        self.state_revision = saved["revision"]
        return saved

    async def _prepare(
        self, messages: list[Message], *, system: str, tools: list[dict[str, Any]],
        force: bool = False, attempt: int = 0, source: str = "",
        refresh_after_rotation: Callable[[list[Message]], Awaitable[list[Message]]] | None = None,
        expected_message_high_water: int | None = None,
        controller_boundary: ControllerBoundary | None = None,
        request_view: Callable[[list[Message]], list[Message]] | None = None,
        request_options: dict[str, Any] | None = None,
    ) -> list[Message]:
        if not validate_model_context(messages):
            raise ValueError("window_prepare_requires_closed_tool_batch")
        messages = copy.deepcopy(messages)
        self.bind_sources(messages)
        archived = await self.store.archive(messages, controller_boundary=controller_boundary)
        saved = await self.store.load(fresh=True)
        if not self.frozen_system:
            system = effective_context_prompt(system, self.active_strategy)
        # A deleted persona is retired only at a rebuild boundary. Its replacement
        # belongs to the committed window, not sessions.system_snapshot. An explicit
        # prompt refresh/editor change has a different source and supersedes it.
        system_source = hashlib.sha256(system.encode()).hexdigest()
        replacement = ((saved or {}).get("state") or {}).get("systemReplacement")
        if self.frozen_system or not replacement or replacement.get("source") != system_source:
            replacement = None
        if replacement:
            system = replacement["system"]
        self.system = system
        self.request_options = copy.deepcopy(request_options or {})
        route = self.request_route(system, tools)
        self.route = route
        # Metering changes (thinking/Fast/tools) invalidate calibration, not a
        # compatible signed/native chain. Only transport identity changes reset it.
        identity = {"model": self.model, "modelLabel": self.model_label,
                    "protocol": str(getattr(self.backend, "protocol", "")),
                    "endpoint": str(getattr(self.backend, "_base", "")),
                    "sessionId": self.request_options.get("session_id", "")}
        self.replay_identity = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
        old_identity = ((saved or {}).get("state") or {}).get("replayIdentity")
        if saved and (old_identity != self.replay_identity if old_identity else (
            saved.get("route_fingerprint") and saved["route_fingerprint"] != route
        )):
            messages = neutral_context(messages)
        calibration = ((saved or {}).get("state") or {}).get("calibration") or {}
        calibrated = (calibration.get("route") == route
                      and calibration.get("windowVersion") == (saved or {}).get("window_version")
                      and bool(calibration.get("tokens") and calibration.get("estimate")))
        # Measured on a request without replayed thinking, e.g. the first one
        # after a rotation: the right conversion for a reduced, thinking-free
        # selection. It survives rotations; the route still has to match.
        neutral = ((saved or {}).get("state") or {}).get("neutralCalibration") or {}
        neutral_ratio = (int(neutral["tokens"]) / int(neutral["estimate"])
                         if neutral.get("route") == route and neutral.get("tokens") and neutral.get("estimate") else 0.0)

        last_raw: list[tuple[list[Message], InputEstimate]] = []

        def raw_estimator(items: list[Message], view: list[Message]) -> InputEstimate:
            raw = estimate_request(view, system=system, tools=tools, backend=self.backend,
                                   model=self.model, max_tokens=self.policy.max_output_tokens,
                                   request_options=self.request_options)
            last_raw[:] = [(items, raw)]
            return raw

        def adjust(raw: InputEstimate) -> InputEstimate:
            tokens = raw.tokens
            if calibrated:
                previous = int(calibration["estimate"])
                actual = int(calibration["tokens"])
                # Anchor growth at the real request, estimate only newly added
                # material. A provider's fixed/native overhead must not multiply
                # a later large tool result. Shrinkage remains only a soft guess.
                if raw.tokens >= previous:
                    tokens = actual + (raw.tokens - previous)
                elif neutral_ratio and not raw.reasoning:
                    tokens = round(raw.tokens * neutral_ratio)
                else:
                    tokens = round(actual * raw.tokens / previous)
            return InputEstimate(max(0, tokens), raw.media_unknown, raw.request_bytes, raw.reasoning)

        def estimator(items: list[Message]) -> InputEstimate:
            return adjust(raw_estimator(items, request_view(items) if request_view else items))

        async def measure(items: list[Message]) -> InputEstimate:
            # Reference overlays may supply images absent from the stored messages.
            view = request_view(items) if request_view else items
            return await run_image_work(has_images(view), raw_estimator, items, view)

        measured = adjust(await measure(messages))
        before_estimate = measured
        retired_media = 0
        retire_source = "media_payload_recovery"
        media_dir = (Path(self.store.db._path).resolve().parent / "tool_artifacts" / "media-recovery"
                     / hashlib.sha256(self.store.owner.key.encode()).hexdigest())
        agent = self.store.owner.kind == "agent"
        if self.media_overflow:
            messages, retired_media = reference_historical_media(messages, artifact_dir=media_dir)
        elif self.image_one_turn["enabled"] and (self.image_one_turn["agents"] or not agent):
            messages, retired_media = reference_earlier_round_media(
                messages, artifact_dir=media_dir, scope_key="task_uuid" if agent else "run_root_turn_uuid",
                active_scope=self.store.owner.task_uuid if agent else self.active_run_root_turn_uuid,
                include_input=self.image_one_turn["includeUser"],
            )
            retire_source = "image_one_turn"
        if retired_media:
            calibrated = False
            measured = adjust(await measure(messages))
        self.last_estimate = measured
        exact = int((saved or {}).get("usage_tokens") or 0) if (saved or {}).get("usage_known") and (saved or {}).get("route_fingerprint") == route else 0
        threshold = self.policy.threshold
        # Transport-size recovery is not token compression. Never fall through
        # into text eviction/summary if there is no older media to replace.
        if retired_media:
            exact = 0
        last_request = int(((saved or {}).get("state") or {}).get("lastRequestAt") or (saved or {}).get("updated_at") or 0)
        expired = bool(not force and self.cache_ttl_s and last_request and time.time() - last_request > self.cache_ttl_s
                       and max(measured.tokens, exact) > self.cache_expired_min_tokens)
        over = bool(threshold and max(measured.tokens, exact) >= threshold)
        needed = not self.media_overflow and (force or expired or self.pending or over)
        # Compacting only for a lapsed cache is worth skipping when it cannot be done, never failing for.
        optional = expired and not (force or self.pending or over)
        selected = None
        artifact_detail = {"externalizedToolResults": 0, "toolResultTokensSaved": 0}
        outgoing = messages
        started = time.monotonic()
        # The input must fall below the same configured trigger before the next
        # request. There is no second, output-derived compression allowance.
        ceiling = max(1, threshold - 1) if threshold else 0
        if needed:
            if self.rebuild_system and not self.frozen_system:
                rebuilt = await self.rebuild_system(system)
                if rebuilt != system:
                    system = self.system = rebuilt
                    replacement = {"source": system_source, "system": system}
                    route = self.route = self.request_route(system, tools)
                    calibrated, neutral_ratio = False, 0.0
                    messages = neutral_context(messages)
                    measured = adjust(await measure(messages))
            self._active_compression = {
                "strategy": self.active_strategy, "scope": "agent" if self.store.owner.kind == "agent" else "root",
                "ownerKind": self.store.owner.kind, "ownerId": self.store.owner.key,
                "compactionId": f"context-compaction:{uuid.uuid4()}", "status": "running", "active": True,
                "source": source or ("overflow" if force else "cache_expired" if expired else "model_return" if self.pending else "pre_model_request"),
                "beforeEstimateTokens": measured.tokens, "estimateOnly": True,
            }
            if self.on_state:
                await self.on_state(dict(self._active_compression))
            # Runtime snapshots remain required until the owner replaces them
            # with a fresh full state; they are not archived as human records.
            working = [dict(message) for message in messages]
            if self.active_strategy == "sliding_window":
                await self.restore_source_scopes(working)
            if refresh_after_rotation:
                working = await refresh_after_rotation(working)
                self.bind_sources(working)
            for message in working:
                if source_of(message).get("kind") == "runtime":
                    message["openbear_context_source"] = {**source_of(message), "kind": "required_runtime"}
            # File references require the owner's actual Read capability. Do not
            # expand an Agent grant or a custom Controller tool allowlist here.
            if any(tool.get("name", tool.get("function", {}).get("name")) == "Read" for tool in tools):
                owner_dir = hashlib.sha256(self.store.owner.key.encode()).hexdigest()
                working, artifact_detail = externalize_tool_results(
                    working, artifact_dir=Path(self.store.db._path).resolve().parent / "tool_artifacts" / "context-results" / owner_dir,
                    threshold_tokens=self.policy.tool_result_artifact_tokens,
                )
                if artifact_detail["externalizedToolResults"]:
                    calibrated = False
            self._active_compression.update(artifact_detail)
            strategy = self.strategies.get(self.active_strategy)
            if strategy is None:
                raise ContextCompressionError(f"context_strategy_unavailable:{self.active_strategy}")
            try:
                selected = await strategy.compress(CompressionRequest(
                    working, estimator, self.policy.target(attempt), ceiling,
                    image_work=has_images(request_view(working) if request_view else working),
                    active_task_uuid=self.store.owner.task_uuid if self.store.owner.kind == "agent" else "",
                    active_run_root_turn_uuid=self.active_run_root_turn_uuid,
                    dialogue_target=self.policy.dialogue_target(attempt),
                ))
            except ContextCompressionError:
                if not optional:
                    raise
                selected = None
                artifact_detail = {"externalizedToolResults": 0, "toolResultTokensSaved": 0}
            if selected is not None:
                outgoing = selected.messages
                for message in outgoing:
                    if source_of(message).get("kind") == "required_runtime":
                        message["openbear_context_source"] = {**source_of(message), "kind": "runtime"}
                measured = adjust(await measure(outgoing))
                self.last_estimate = measured
        if ceiling and measured.tokens > ceiling:
            raise RequiredContextTooLarge(measured.tokens, ceiling)
        compressed = bool(selected and (selected.changed or serialize_messages(outgoing) != serialize_messages(messages)))
        rotated = bool(retired_media or compressed)
        detail = {
            "ownerKind": self.store.owner.kind, "ownerId": self.store.owner.key,
            "source": (self._active_compression or {}).get("source", source or (retire_source if retired_media else "pre_model_request")),
            "beforeEstimateTokens": before_estimate.tokens,
            "beforeRequestBytes": before_estimate.request_bytes,
            "afterRequestBytes": measured.request_bytes,
            "referencedMedia": retired_media,
            **artifact_detail,
            "afterEstimateTokens": measured.tokens, "estimateOnly": True,
            "mediaTokensUnknown": measured.media_unknown,
            "rolloverTriggerTokens": threshold,
            "strategy": self.active_strategy,
            "scope": "agent" if self.store.owner.kind == "agent" else "root",
            "compactionId": (self._active_compression or {}).get("compactionId", ""),
            "status": "completed", "active": False,
            "durationMs": int((time.monotonic() - started) * 1000),
            **(selected.detail if selected else {}),
        }
        # Without rotation nothing touched the last measured list since then.
        outgoing_raw = (last_raw[0][1] if not rotated and last_raw and last_raw[0][0] is outgoing else None) or await measure(outgoing)
        carried: dict[str, Any] = {}
        if rotated and calibrated and saved:
            # The selection was judged with this calibration; the very next
            # prepare of the committed window must meter it the same way, or a
            # window accepted here is rejected there. Real usage replaces it.
            carried = {"calibration": {**calibration, "windowVersion": int(saved["window_version"]) + 1}}
        if rotated:
            # Algorithms may create a new summary source. Archive it only after
            # budget validation; the active state is still swapped atomically.
            with_generated = await self.store.archive(outgoing, controller_boundary=controller_boundary)
            if (with_generated["revision"] != archived["revision"]
                    or with_generated["sourceRevision"] != archived["sourceRevision"] + with_generated["added"]):
                raise StaleWindow("context_changed_during_compression; original_context_preserved")
            archived = with_generated
        result = await self.store.save(
            outgoing, expected_revision=archived["revision"], expected_source_revision=archived["sourceRevision"],
            route=route, rotated=rotated, reason=detail["source"], detail=detail,
            expected_message_high_water=expected_message_high_water, controller_boundary=controller_boundary,
            source_message_high_water=controller_boundary.high_water if controller_boundary else None,
            extra_state={"strategy": self.active_strategy, "compressionPending": False,
                         "replayIdentity": self.replay_identity, "systemReplacement": replacement, **carried,
                         **({"requestModelLabel": self.model_label or saved["state"]["requestModelLabel"]}
                            if self.model_label or ((saved or {}).get("state") or {}).get("requestModelLabel") else {}),
                         "estimatedNextInputTokens": measured.tokens, "rawEstimatedInputTokens": outgoing_raw.tokens,
                         "rawEstimateReasoning": outgoing_raw.reasoning, "mediaTokensUnknown": measured.media_unknown},
        )
        self.window_version = result["windowVersion"]
        self.state_revision = result["revision"]
        self.pending = False
        self.media_overflow = False
        if self._active_compression:
            self._active_compression["stateCommitted"] = True
        # A media-reference rewrite does not clear Read state or masquerade as
        # a context-compaction event. The owning runner reports the one retry.
        if compressed and self.on_rotated:
            await self.on_rotated({**detail, **result})
        elif needed and self.on_state:
            await self.on_state({**detail, **result, "status": "unavailable"})
        return outgoing

    async def begin_request(self) -> RequestTicket:
        self.ticket = await self.store.begin_request(route=self.route)
        return self.ticket

    async def observe_usage(self, usage: Usage | None, *, ticket: RequestTicket | None = None) -> bool:
        target = ticket or self.ticket
        if target is None:
            return False
        tokens = None
        if usage is not None:
            total = int(usage.input_tokens or 0) + int(usage.cache_read_tokens or 0) + int(usage.cache_write_tokens or 0)
            if total > 0:
                tokens = total
        accepted = await self.store.observe_usage(target, tokens=tokens)
        if accepted:
            self.pending = bool(self.policy.threshold and tokens is not None and tokens >= self.policy.threshold)
        return accepted


# Compatibility for callers/tests of the window-only prototype. Both runners now
# use this same manager; the algorithm is selected through the registry above.
WindowRuntime = ContextManager
