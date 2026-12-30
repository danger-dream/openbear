# ruff: noqa: F401,F403,F405
from __future__ import annotations

import dataclasses
import hashlib
import time

from app.agent.native_continuation import validate_model_context
from app.agents import live_state as agent_live_state
from app.assistant import context as assistant_context
from app.assistant import conversations as assistant_conversations
from app.context import image_one_turn, prompt_template
from app.conversation_files.cleanup import EXPIRED, prepare_cleanup
from app.conversation_files.cleanup import after_commit as cleanup_after_commit
from app.context.configuration import CONTEXT_STRATEGIES, normalize_strategy
from app.interaction_data import canonical_questionnaire_answers as _canonical_questionnaire_answers
from app.interaction_data import redact_result
from app.references import ReferenceError, effective_reference_text
from app.extensions import ExtensionError
from app.task_memory import TaskMemoryDAO, task_memory_changed_public_event
from app.web_console.message_visibility import visibility_snapshot
from app.web_console.activity import clear_deleted_completion
from app.web_console.core import *
from app.web_console.live_stream import *
from app.web_console.websockets import PeerDisconnected, send_text


def _confirmation_answer_audit_result(
    action: str, item: dict[str, Any], result: dict[str, Any],
) -> dict[str, Any]:
    if bool(item.get("sensitive") or item.get("secret")):
        return redact_result(result)
    if action == "questionnaire":
        answers = result.get("answers") if isinstance(result.get("answers"), list) else []
        out = {
            "status": str(result.get("status") or ""),
            "cancelled": bool(result.get("cancelled")),
            "interactionId": str(result.get("interactionId") or ""),
            "answerCount": len(answers),
            "questionIds": [
                str(answer.get("questionId") or "")
                for answer in answers if isinstance(answer, dict)
            ],
            "answerModes": [
                str(answer.get("answerMode") or "")
                for answer in answers if isinstance(answer, dict)
            ],
        }
        if result.get("decision"):
            out["decision"] = str(result.get("decision"))
        return out
    return result


@dataclasses.dataclass
class _TurnSuffix:
    roots: list[str]
    op_ids: list[str]
    first_message_id: int
    version: str


async def _turn_suffix(conn, conv_uuid: str, internal_chat_id: int, turn_uuid: str) -> _TurnSuffix | None:
    """One selection for preview and commit, independent of loaded/hidden UI pages."""
    cur = await conn.execute(
        """
        SELECT op_id, turn_uuid, run_root_turn_uuid, payload_json, display_seq FROM web_operations
        WHERE conversation_uuid=? AND turn_uuid=? AND op_type='user_message' AND internal=0
        ORDER BY display_seq ASC, id ASC
        """,
        (conv_uuid, turn_uuid),
    )
    target = None
    for candidate in await cur.fetchall():
        payload = operation_json_loads_dict(str(candidate["payload_json"] or "{}"))
        if payload.get("queued") or payload.get("interruption") or payload.get("hidden") or payload.get("internal"):
            continue
        target = candidate
        break
    if target is None:
        return None

    target_display_seq = int(target["display_seq"] or 0)
    target_root_turn = str(target["run_root_turn_uuid"] or target["turn_uuid"] or turn_uuid)
    cur = await conn.execute(
        """
        SELECT turn_uuid, run_root_turn_uuid, payload_json, display_seq
        FROM web_operations
        WHERE conversation_uuid=? AND op_type='user_message' AND internal=0 AND display_seq>=?
        ORDER BY display_seq ASC, id ASC
        """,
        (conv_uuid, target_display_seq),
    )
    deleted_roots: list[str] = []
    seen_roots: set[str] = set()
    for candidate in await cur.fetchall():
        payload = operation_json_loads_dict(str(candidate["payload_json"] or "{}"))
        if payload.get("queued") or payload.get("interruption") or payload.get("hidden") or payload.get("internal"):
            continue
        root = str(candidate["run_root_turn_uuid"] or candidate["turn_uuid"] or "").strip()
        if root and root not in seen_roots:
            seen_roots.add(root)
            deleted_roots.append(root)
    if target_root_turn not in seen_roots:
        deleted_roots.insert(0, target_root_turn)
    root_placeholders = ",".join("?" for _ in deleted_roots)

    cur = await conn.execute(
        """
        SELECT MIN(id) AS first_message_id
        FROM messages
        WHERE chat_id=? AND conversation_uuid=? AND run_root_turn_uuid=?
        """,
        (internal_chat_id, conv_uuid, target_root_turn),
    )
    cutoff_row = await cur.fetchone()
    first_message_id = int((cutoff_row["first_message_id"] if cutoff_row else 0) or 0)
    if first_message_id <= 0:
        cur = await conn.execute(
            """
            SELECT MIN(link.message_id) AS first_message_id
            FROM web_operation_messages AS link
            JOIN messages AS message ON message.id=link.message_id
            WHERE link.conversation_uuid=? AND link.op_id=? AND message.chat_id=?
            """,
            (conv_uuid, str(target["op_id"] or ""), internal_chat_id),
        )
        cutoff_row = await cur.fetchone()
        first_message_id = int((cutoff_row["first_message_id"] if cutoff_row else 0) or 0)
    root_params = tuple(deleted_roots)
    cur = await conn.execute(
        f"""
        SELECT id, op_id, revision FROM web_operations
        WHERE conversation_uuid=? AND (
          turn_uuid IN ({root_placeholders}) OR run_root_turn_uuid IN ({root_placeholders})
        ) ORDER BY id
        """,
        (conv_uuid, *root_params, *root_params),
    )
    operations = await cur.fetchall()
    cur = await conn.execute("SELECT COUNT(*), MAX(id) FROM messages WHERE chat_id=? AND id>=?",
                             (internal_chat_id, first_message_id))
    tail = tuple(await cur.fetchone())
    # Bind the exact target and roots, not just a count: another window can
    # restart and append an equally long but different suffix while confirming.
    version = hashlib.sha256(json.dumps([
        conv_uuid, turn_uuid, target["op_id"], deleted_roots, first_message_id, tail,
        [(op["id"], op["revision"]) for op in operations],
    ]).encode()).hexdigest()
    return _TurnSuffix(deleted_roots, [str(op["op_id"]) for op in operations if op["op_id"]], first_message_id, version)


def _suffix_error(scope: _TurnSuffix | None) -> web.Response | None:
    if scope is None:
        return web.json_response({"ok": False, "error": "turn_not_found"}, status=404)
    if scope.first_message_id <= 0:
        return web.json_response({"ok": False, "error": "turn_not_traceable",
                                  "message": "这轮属于旧历史，缺少精确 DB 绑定，已拒绝模糊删除。"}, status=409)
    return None


def _suffix_changed() -> web.Response:
    return web.json_response({"ok": False, "error": "turn_suffix_changed",
                              "message": "待删除的历史已变化，未删除任何内容。请重新确认删除范围。"}, status=409)


class WebAdminChatHandlersMixin:
    _WEB_DEFAULT_FIELDS = {
        "contextStrategy": "context_strategy",
        "mainModel": "main_model",
        "mainThinkingLevel": "main_thinking_level",
        "mainFastMode": "main_fast_mode",
        "agentModel": "agent_model",
        "agentThinkLevel": "agent_think_level",
        "agentFastMode": "agent_fast_mode",
        "imageOneTurn": "image_one_turn",
        "promptTemplate": "prompt_template",
    }
    # Conversation and folder settings that the remembered global defaults never carry.
    _WEB_LOCAL_ONLY_FIELDS = frozenset({"contextStrategy", "imageOneTurn", "promptTemplate"})

    def _web_current_default_model(self) -> str:
        candidates = [
            str(getattr(self.model_selection, "current", "") or ""),
            str(self.config.models.primary or ""),
        ]
        for provider_name, provider in self.config.models.providers.items():
            if not provider.enabled:
                continue
            candidates.extend(f"{provider_name}/{model.id}" for model in provider.models)
        return next((label for label in candidates if label and self.config.models.resolve(label)), "")

    def _web_builtin_run_defaults(self) -> dict[str, Any]:
        model = self._web_current_default_model()
        return {
            "main_model": model,
            "main_thinking_level": self._model_default_thinking_level(model),
            "main_fast_mode": 0,
            "agent_model": "",
            "agent_think_level": "",
            "agent_fast_mode": -1,
        }

    def _normalize_web_run_defaults(self, row: dict[str, Any]) -> dict[str, Any]:
        main_model = str(row.get("main_model") or "").strip()
        if not self.config.models.resolve(main_model):
            main_model = self._web_current_default_model()
        main_levels = self._model_thinking_levels(main_model)
        requested_main_think = normalize_think_level(str(row.get("main_thinking_level") or ""))
        main_think = (
            requested_main_think
            if requested_main_think and requested_main_think in main_levels
            else (self._model_default_thinking_level(main_model) if main_levels else "off")
        )
        main_fast = bool(row.get("main_fast_mode")) and self._model_supports_fast(main_model)

        agent_model = str(row.get("agent_model") or "").strip()
        if agent_model and not self.config.models.resolve(agent_model):
            agent_model = ""
        effective_agent_model = agent_model or main_model
        agent_levels = self._model_thinking_levels(effective_agent_model)
        requested_agent_think = normalize_think_level(str(row.get("agent_think_level") or ""))
        agent_think = requested_agent_think if requested_agent_think and requested_agent_think in agent_levels else ""
        try:
            agent_fast_raw = int(row.get("agent_fast_mode") if row.get("agent_fast_mode") is not None else -1)
        except (TypeError, ValueError):
            agent_fast_raw = -1
        if agent_fast_raw not in {-1, 0, 1}:
            agent_fast_raw = -1
        if agent_fast_raw == 1 and not self._model_supports_fast(effective_agent_model):
            agent_fast_raw = -1

        return {
            "contextStrategy": normalize_strategy(row.get("context_strategy"), self.config.context_management.default_strategy),
            "mainModel": main_model,
            "mainThinkingLevel": main_think or "off",
            "mainFastMode": main_fast,
            "agentModel": agent_model,
            "agentThinkLevel": agent_think,
            "agentFastMode": None if agent_fast_raw < 0 else bool(agent_fast_raw),
            "imageOneTurn": image_one_turn.normalize(row.get("image_one_turn")),
            "promptTemplate": prompt_template.normalize(row.get("prompt_template")),
            "revision": int(row.get("revision") or 0),
            "updatedAt": int(row.get("updated_at") or 0),
        }

    @staticmethod
    def _web_defaults_storage(defaults: dict[str, Any]) -> dict[str, Any]:
        return {
            "context_strategy": normalize_strategy(defaults.get("contextStrategy")),
            "main_model": str(defaults.get("mainModel") or ""),
            "main_thinking_level": str(defaults.get("mainThinkingLevel") or ""),
            "main_fast_mode": 1 if defaults.get("mainFastMode") is True else 0,
            "agent_model": str(defaults.get("agentModel") or ""),
            "agent_think_level": str(defaults.get("agentThinkLevel") or ""),
            "agent_fast_mode": -1 if defaults.get("agentFastMode") is None else (1 if defaults.get("agentFastMode") is True else 0),
            "image_one_turn": image_one_turn.dumps(defaults.get("imageOneTurn")),
            "prompt_template": prompt_template.normalize(defaults.get("promptTemplate")),
        }

    def _apply_folder_run_defaults(self, defaults: dict[str, Any], overrides: dict[str, Any]) -> dict[str, Any]:
        if not overrides:
            return dict(defaults)
        selected = dict(defaults)
        for key, value in overrides.items():
            # A removed/disabled model cannot become an executable default. Fall
            # back to the remembered configuration, while properties still show
            # the stored value so the user can repair it.
            if key in {"mainModel", "agentModel"} and value and not self.config.models.resolve(str(value)):
                continue
            selected[key] = value
        # A model chosen without its own thinking level starts at that model's default.
        if selected.get("mainModel") != defaults.get("mainModel") and "mainThinkingLevel" not in overrides:
            selected["mainThinkingLevel"] = ""
        agent_model = str(selected.get("agentModel") or "")
        if agent_model and agent_model != str(defaults.get("agentModel") or "") and "agentThinkLevel" not in overrides:
            selected["agentThinkLevel"] = self._model_default_thinking_level(agent_model)
        return self._normalize_web_run_defaults({
            **self._web_defaults_storage(selected),
            "revision": defaults.get("revision", 0), "updated_at": defaults.get("updatedAt", 0),
        })

    def _web_system_run_defaults(self) -> dict[str, Any]:
        """New conversations outside any folder default: the primary model at its default level, Agents following it."""
        return self._normalize_web_run_defaults(self._web_builtin_run_defaults())

    def _validate_web_defaults_patch(
        self,
        body: dict[str, Any],
        current: dict[str, Any],
        *,
        require_complete: bool = False,
    ) -> tuple[dict[str, Any] | None, tuple[str, int] | None]:
        unknown = set(body) - set(self._WEB_DEFAULT_FIELDS)
        if unknown:
            return None, ("invalid_defaults_field", 400)
        if require_complete and not (set(self._WEB_DEFAULT_FIELDS) - self._WEB_LOCAL_ONLY_FIELDS).issubset(body):
            return None, ("run_config_incomplete", 400)
        if not body:
            return None, ("nothing_to_update", 400)

        merged = dict(current)
        for key, value in body.items():
            if key == "contextStrategy":
                if not isinstance(value, str) or value not in CONTEXT_STRATEGIES:
                    return None, ("invalid_context_strategy", 400)
                merged[key] = value
            elif key == "imageOneTurn":
                if image_one_turn.patch_error(value):
                    return None, ("invalid_image_one_turn", 400)
                merged[key] = {**image_one_turn.normalize(current.get(key)), **value}
            elif key == "promptTemplate":
                if prompt_template.patch_error(value):
                    return None, ("invalid_prompt_template", 400)
                merged[key] = prompt_template.normalize(value)
            elif key in {"mainModel", "mainThinkingLevel", "agentModel", "agentThinkLevel"}:
                if not isinstance(value, str):
                    return None, ("invalid_defaults_type", 400)
                merged[key] = value.strip()
            elif key in {"mainFastMode"}:
                if not isinstance(value, bool):
                    return None, ("invalid_defaults_type", 400)
                merged[key] = value
            elif key == "agentFastMode":
                if value is not None and not isinstance(value, bool):
                    return None, ("invalid_defaults_type", 400)
                merged[key] = value

        main_model = str(merged.get("mainModel") or "")
        if not main_model:
            return None, ("model_required", 400)
        if self.config.models.resolve(main_model) is None:
            return None, ("model_not_found", 404)
        main_levels = self._model_thinking_levels(main_model)
        main_think = normalize_think_level(str(merged.get("mainThinkingLevel") or ""))
        if "mainThinkingLevel" in body:
            if (main_levels and main_think not in main_levels) or (not main_levels and main_think not in {None, "off"}):
                return None, ("invalid_thinking_level", 400)
        elif "mainModel" in body and main_think not in main_levels:
            main_think = self._model_default_thinking_level(main_model) if main_levels else "off"
        merged["mainThinkingLevel"] = main_think or (self._model_default_thinking_level(main_model) if main_levels else "off")
        if merged.get("mainFastMode") is True and not self._model_supports_fast(main_model):
            if "mainFastMode" in body:
                return None, ("fast_not_supported", 400)
            merged["mainFastMode"] = False

        agent_model = str(merged.get("agentModel") or "")
        if agent_model and self.config.models.resolve(agent_model) is None:
            return None, ("model_not_found", 404)
        effective_agent_model = agent_model or main_model
        agent_levels = self._model_thinking_levels(effective_agent_model)
        agent_think_text = str(merged.get("agentThinkLevel") or "")
        agent_think = normalize_think_level(agent_think_text)
        if "agentThinkLevel" in body:
            if agent_think_text and (not agent_think or agent_think not in agent_levels):
                return None, ("invalid_thinking_level", 400)
        elif ("agentModel" in body or ("mainModel" in body and not agent_model)) and agent_think not in agent_levels:
            agent_think = None
        merged["agentThinkLevel"] = agent_think or ""
        if merged.get("agentFastMode") is True and not self._model_supports_fast(effective_agent_model):
            if "agentFastMode" in body:
                return None, ("fast_not_supported", 400)
            merged["agentFastMode"] = None

        storage = self._web_defaults_storage(merged)
        fields = set(body)
        if "mainModel" in body:
            fields.update({"mainThinkingLevel", "mainFastMode"})
            if not agent_model:
                fields.update({"agentThinkLevel", "agentFastMode"})
        if "agentModel" in body:
            fields.update({"agentThinkLevel", "agentFastMode"})
        validated = {self._WEB_DEFAULT_FIELDS[key]: storage[self._WEB_DEFAULT_FIELDS[key]] for key in fields}
        return validated, None

    def _web_assistant_artifact_rewriter(self, row: dict[str, Any], *, turn_uuid: str = ""):
        async def rewrite(content: str) -> str:
            conv_uuid = str(row.get("conversation_uuid") or "")
            if not conv_uuid or not hasattr(self, "_rewrite_web_artifact_links"):
                return content
            return await self._rewrite_web_artifact_links(
                content,
                conversation=row,
                turn_uuid=turn_uuid,
            )
        return rewrite

    async def _conversation_from_request(self, request: web.Request) -> dict[str, Any]:
        session: WebSession = request[_WEB_SESSION_KEY]
        conv_uuid = str(request.match_info.get("conversation_uuid") or "").strip()
        if not conv_uuid:
            return await self._ensure_default_web_conversation(session.chat_id)
        return await self._conversation_row(session.chat_id, conv_uuid, require=True)  # type: ignore[return-value]

    @staticmethod
    def _timeline_page_query(request: web.Request) -> tuple[int | None, int | None]:
        """Parse the opt-in timeline cursor without changing legacy requests."""
        has_limit = "timelineLimit" in request.query
        has_before = "beforeDisplaySeq" in request.query
        if not has_limit and not has_before:
            return None, None
        try:
            limit = int(request.query.get("timelineLimit") or 200)
            before = int(request.query.get("beforeDisplaySeq") or 0)
        except (TypeError, ValueError) as exc:
            raise ValueError("invalid_timeline_cursor") from exc
        if limit < 1 or limit > 1000 or before < 0:
            raise ValueError("invalid_timeline_cursor")
        return limit, before or None

    async def handle_api_conversations(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        include_archived = str(request.query.get("includeArchived") or "").strip().lower() in {"1", "true", "yes", "on"}
        items = await self._list_web_conversations(session.chat_id, include_archived=include_archived)
        active = next((x for x in items if x.get("kind") != "archive"), None)
        return web.json_response({
            "ok": True,
            "items": items,
            "activeConversationUuid": (active or items[0])["conversationUuid"] if items else "",
        })

    def _legacy_draft_key(self, request: web.Request):
        token = request.cookies.get(_COOKIE, '')
        return (request[_WEB_SESSION_KEY].chat_id, hashlib.sha256(token.encode()).digest()) if token else None

    async def handle_api_conversation_defaults_patch(self, request: web.Request) -> web.Response:
        # Previous clients send one field at a time and submit the complete draft on create.
        body = await self._json_body(request)
        if self._WEB_LOCAL_ONLY_FIELDS.intersection(body):
            return web.json_response({"ok": False, "error": "invalid_defaults_field"}, status=400)
        key = self._legacy_draft_key(request)
        now = time.monotonic()
        if not hasattr(self, '_legacy_drafts'):
            self._legacy_drafts = {}
        drafts = self._legacy_drafts
        expires, current = drafts.get(key, (0, None))
        if expires <= now:
            current = self._web_system_run_defaults()
        updates, error = self._validate_web_defaults_patch(body, current)
        if error:
            code, status = error
            return web.json_response({"ok": False, "error": code}, status=status)
        normalized = self._normalize_web_run_defaults({**self._web_defaults_storage(current), **(updates or {}),
                                                       'revision': int(current.get('revision') or 0) + 1, 'updated_at': 0})
        if key:
            if len(drafts) >= 256:
                drafts.pop(next(iter(drafts)))
            drafts[key] = (now + 1800, normalized)
        return web.json_response({"ok": True, "defaults": normalized})

    async def handle_api_conversation_defaults(self, request: web.Request) -> web.Response:
        getattr(self, "_legacy_drafts", {}).pop(self._legacy_draft_key(request), None)
        session: WebSession = request[_WEB_SESSION_KEY]
        folder_id = str(request.query.get("folderId") or "").strip()
        folder_defaults = await self._tree_folder_run_defaults(session.chat_id, folder_id)
        return web.json_response({
            "ok": True, "defaults": self._apply_folder_run_defaults(self._web_system_run_defaults(), folder_defaults),
            "folderId": folder_id, "folderDefaults": folder_defaults,
        })

    async def handle_api_conversation_create(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        body = await self._json_body(request)
        title_raw = body.get("title", "新对话")
        if not isinstance(title_raw, str):
            return web.json_response({"ok": False, "error": "invalid_title_type"}, status=400)
        title = title_raw.strip() or "新对话"
        folder_uuid = str(body.get("folderId") or "").strip()
        folder_defaults = await self._tree_folder_run_defaults(session.chat_id, folder_uuid)
        current = self._apply_folder_run_defaults(self._web_system_run_defaults(), folder_defaults)

        run_config_raw = body.get("runConfig")
        if run_config_raw is not None:
            if not isinstance(run_config_raw, dict):
                return web.json_response({"ok": False, "error": "invalid_run_config_type"}, status=400)
            updates, error = self._validate_web_defaults_patch(run_config_raw, current, require_complete=True)
            if not error and "promptTemplate" in run_config_raw:
                code = await prompt_template.selectable_error(self.db, prompt_template.normalize(run_config_raw["promptTemplate"]))
                error = (code, 400) if code else None
            if error:
                code, status = error
                return web.json_response({"ok": False, "error": code}, status=status)
            selected = dict(current)
            selected.update(run_config_raw)
            if "imageOneTurn" in run_config_raw:
                selected["imageOneTurn"] = {**image_one_turn.normalize(current.get("imageOneTurn")), **run_config_raw["imageOneTurn"]}
            normalized = self._normalize_web_run_defaults({**self._web_defaults_storage(selected), "revision": 0, "updated_at": 0})
        else:
            selected = dict(current)
            if "model" in body:
                if not isinstance(body.get("model"), str):
                    return web.json_response({"ok": False, "error": "invalid_model_type"}, status=400)
                model = str(body.get("model") or "").strip()
                if not model:
                    return web.json_response({"ok": False, "error": "model_required"}, status=400)
                if self.config.models.resolve(model) is None:
                    return web.json_response({"ok": False, "error": "model_not_found"}, status=404)
                selected["mainModel"] = model
                selected["mainThinkingLevel"] = self._model_default_thinking_level(model)
                selected["mainFastMode"] = False
            normalized = self._normalize_web_run_defaults({**self._web_defaults_storage(selected), "revision": 0, "updated_at": 0})

        storage = self._web_defaults_storage(normalized)
        extensions = await self._extensions_for_new(session.chat_id, folder_uuid)
        if body.get("extensions") is not None and getattr(self, "extensions", None) is not None:
            # Chosen in the composer before the conversation existed.
            try:
                extensions = self.extensions.chosen(body["extensions"])
            except ExtensionError as exc:
                return web.json_response(exc.payload, status=400)
        assistant = folder_uuid == assistant_conversations.FOLDER
        default_sid = '' if 'workDevice' in body else body.get('defaultWorkServerId', '')
        if not isinstance(default_sid, str):
            return web.json_response({'ok': False, 'error': 'invalid_default_work_server_id'}, status=400)
        from app.instances.contracts import InstanceError
        try:
            row = await self._create_web_conversation(
                session.chat_id,
                title=title,
                model=normalized["mainModel"],
                run_config=storage,
                folder_uuid="" if assistant else folder_uuid,
                extensions=extensions,
                assistant=assistant,
                assistant_scope=assistant_conversations.scope_json(body.get("assistantScope")) if assistant else "",
                default_work_server_id=default_sid,
                default_work_enrolled_ms=body.get('defaultWorkEnrolledAtMs'),
                work_device=body.get('workDevice'),
            )
        except InstanceError as exc:
            return web.json_response({'ok': False, 'error': exc.error}, status=exc.status)
        live = self._live_for(row)
        await self.audit("web.conversation.create", actor="web", chat_id=session.chat_id, ip=request.remote or "", detail={"conversationUuid": row["conversation_uuid"], "internalChatId": row["internal_chat_id"]})
        return web.json_response({"ok": True, "conversation": self._web_conversation_json(row, live=live), "state": await self._chat_payload(int(row["internal_chat_id"]), row)})

    async def handle_api_conversation_state(self, request: web.Request) -> web.Response:
        row = await self._conversation_from_request(request)
        try:
            timeline_limit, before_display_seq = self._timeline_page_query(request)
        except ValueError as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)
        return web.json_response(await self._chat_payload(
            int(row["internal_chat_id"]),
            row,
            timeline_limit=timeline_limit,
            before_display_seq=before_display_seq,
        ))

    async def handle_api_conversation_operations(self, request: web.Request) -> web.Response:
        row = await self._conversation_from_request(request)
        await self._reconcile_inactive_web_conversation_operations(row, source="conversation_operations_reconcile")
        conv_uuid = str(row.get("conversation_uuid") or "")
        try:
            timeline_limit, before_display_seq = self._timeline_page_query(request)
        except ValueError as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)
        if timeline_limit is None:
            operations = await self._web_operations(conv_uuid, include_tool_details=False)
            page = {
                "hasMoreBefore": False,
                "nextBeforeDisplaySeq": None,
                "timelineLimit": None,
                "beforeDisplaySeq": None,
            }
        else:
            async with self._web_operation_lock(conv_uuid):
                operations, page = await self._web_operations_page(
                    conv_uuid,
                    limit=timeline_limit,
                    before_display_seq=before_display_seq,
                    include_tool_details=False,
                )
        chat_id = int(row.get("internal_chat_id") or 0)
        operations = await self._project_context_compaction_operations(
            chat_id,
            conv_uuid,
            operations,
            include_tool_details=False,
            timeline_page=page if timeline_limit is not None else None,
        )
        cur = await self.db.conn.execute("SELECT session_uuid FROM sessions WHERE chat_id=?", (chat_id,))
        session_row = await cur.fetchone()
        model_calls, tool_calls = await self._turn_fallback_calls(
            chat_id, str((session_row["session_uuid"] if session_row else "") or ""), operations,
        )
        return web.json_response({
            "ok": True,
            "conversationUuid": conv_uuid,
            "operations": operations,
            "modelCalls": model_calls,
            "toolCalls": tool_calls,
            "hasMoreBefore": bool(page.get("hasMoreBefore")),
            "nextBeforeDisplaySeq": page.get("nextBeforeDisplaySeq"),
            "timelineLimit": page.get("timelineLimit"),
            "beforeDisplaySeq": page.get("beforeDisplaySeq"),
        })

    async def handle_api_conversation_search(self, request: web.Request) -> web.Response:
        """Seek durable user/assistant text only, independent of the timeline page."""
        row = await self._conversation_from_request(request)
        conv_uuid = str(row["conversation_uuid"])
        query = str(request.query.get("q") or "").strip()
        if not query or len(query) > 200:
            return web.json_response({"ok": False, "error": "invalid_search_query"}, status=400)
        include_hidden = request.query.get("includeHidden", "false").lower() in {"1", "true"}
        cursor = str(request.query.get("cursor") or "")
        if len(cursor) > 2048:
            return web.json_response({"ok": False, "error": "invalid_search_cursor"}, status=400)
        if cursor:
            try:
                decoded = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
                if (not isinstance(decoded, list) or len(decoded) != 5
                        or decoded[0] != query or decoded[1] is not include_hidden
                        or any(type(value) is not int or value < 0 for value in decoded[2:])):
                    raise ValueError("cursor does not match query")
                watermark, before_seq, before_id = decoded[2:]
            except (ValueError, TypeError, UnicodeError, base64.binascii.Error):
                return web.json_response({"ok": False, "error": "invalid_search_cursor"}, status=400)
        else:
            cur = await self.db.conn.execute(
                "SELECT COALESCE(MAX(id),0) AS max_id FROM web_operations WHERE conversation_uuid=?", (conv_uuid,),
            )
            watermark = int((await cur.fetchone())["max_id"])
            before_seq = before_id = 0
        # instr is a literal substring search: %, _, and backslashes cannot turn
        # into LIKE wildcards. JSON text alone excludes reasoning, tools and files.
        cur = await self.db.conn.execute(
            """SELECT o.id, o.op_id, o.op_type, o.display_seq, o.created_at_ms,
                      json_extract(o.payload_json,'$.text') AS body,
                      CASE WHEN h.op_id IS NULL THEN 0 ELSE 1 END AS is_hidden
               FROM web_operations o
               LEFT JOIN web_hidden_operations h ON h.conversation_uuid=o.conversation_uuid AND h.op_id=o.op_id
               WHERE o.conversation_uuid=? AND o.id<=?
                 AND o.op_type IN ('user_message','assistant_message')
                 AND COALESCE(o.internal,0)=0
                 AND COALESCE(json_extract(o.payload_json,'$.internal'),0)=0
                 AND COALESCE(json_extract(o.payload_json,'$.hidden'),0)=0
                 AND COALESCE(json_extract(o.payload_json,'$.error'),0)=0
                 AND json_type(o.payload_json,'$.text')='text'
                 AND instr(lower(json_extract(o.payload_json,'$.text')),lower(?))>0
                 AND (? OR h.op_id IS NULL)
                 AND (?=0 OR o.display_seq<? OR (o.display_seq=? AND o.id<?))
               ORDER BY o.display_seq DESC, o.id DESC LIMIT 21""",
            (conv_uuid, watermark, query, int(include_hidden), before_id,
             before_seq, before_seq, before_id),
        )
        found = await cur.fetchall()
        items = []
        for hit in found[:20]:
            text = str(hit["body"] or "")
            position = text.lower().find(query.lower())
            position = max(0, position)
            start = max(0, position - 65)
            excerpt = text[start:position + len(query) + 95].replace("\n", " ")
            items.append({
                "opId": hit["op_id"], "type": hit["op_type"], "displaySeq": hit["display_seq"],
                "createdAtMs": hit["created_at_ms"], "hidden": bool(hit["is_hidden"]),
                "snippet": None if hit["is_hidden"] else (("…" if start else "") + excerpt + ("…" if start + len(excerpt) < len(text) else "")),
            })
        next_cursor = None
        if len(found) > 20:
            last = found[19]
            value = [query, include_hidden, watermark, int(last["display_seq"]), int(last["id"])]
            next_cursor = base64.urlsafe_b64encode(json.dumps(value, ensure_ascii=False).encode()).decode().rstrip("=")
        return web.json_response({"ok": True, "conversationUuid": conv_uuid,
                                  "items": items, "nextCursor": next_cursor})

    async def handle_api_conversation_operation_window(self, request: web.Request) -> web.Response:
        """Materialize a short, complete-turn window around one owned operation."""
        row = await self._conversation_from_request(request)
        conv_uuid = str(row["conversation_uuid"])
        op_id = str(request.match_info.get("operation_id") or "")
        if not op_id or len(op_id) > 512:
            return web.json_response({"ok": False, "error": "invalid_operation_id"}, status=400)
        cur = await self.db.conn.execute(
            """SELECT display_seq FROM web_operations o WHERE conversation_uuid=? AND op_id=? AND (
                 op_type IN ('user_message','assistant_message') OR
                 (op_type IN ('tool','agent','run') AND internal=0 AND NOT EXISTS (
                    SELECT 1 FROM web_hidden_operations h
                    WHERE h.conversation_uuid=o.conversation_uuid AND h.op_id=o.op_id)))""",
            (conv_uuid, op_id),
        )
        target = await cur.fetchone()
        anchor = op_id
        if target is None and op_id.startswith("run:") and request.query.get("sourceTurn") == op_id[4:]:
            # Some imported/branched turns have no run operation. Only the
            # explicit turn-only resource locator can request this fallback.
            cur = await self.db.conn.execute(
                """SELECT op_id, display_seq FROM web_operations o
                   WHERE conversation_uuid=? AND (turn_uuid=? OR run_root_turn_uuid=?) AND internal=0
                     AND op_type IN ('user_message','assistant_message') AND json_valid(payload_json)
                     AND NOT COALESCE(json_extract(payload_json,'$.hidden'),0)
                     AND NOT COALESCE(json_extract(payload_json,'$.internal'),0)
                     AND NOT EXISTS (SELECT 1 FROM web_hidden_operations h
                         WHERE h.conversation_uuid=o.conversation_uuid AND h.op_id=o.op_id)
                   ORDER BY display_seq, id LIMIT 1""", (conv_uuid, op_id[4:], op_id[4:]))
            target = await cur.fetchone()
            if target is not None:
                anchor = str(target["op_id"])
        if target is None:
            return web.json_response({"ok": False, "error": "operation_not_found"}, status=404)
        seq = int(target["display_seq"])
        # Seed 20 operations on either side, then close over their full turns.
        # A single exceptionally long turn can exceed this seed by necessity.
        seed = []
        for ordering, comparison in (("DESC", "<="), ("ASC", ">")):
            cur = await self.db.conn.execute(
                f"""SELECT display_seq FROM web_operations WHERE conversation_uuid=?
                    AND display_seq {comparison} ? ORDER BY display_seq {ordering}, id {ordering} LIMIT 20""",
                (conv_uuid, seq),
            )
            seed.extend(int(item["display_seq"]) for item in await cur.fetchall())
        lower, upper = min(seed), max(seed)
        turn_key = "COALESCE(NULLIF(run_root_turn_uuid,''),NULLIF(turn_uuid,''),CASE WHEN target_type='run' THEN COALESCE(NULLIF(run_id,''),NULLIF(target_id,'')) END,'')"
        cur = await self.db.conn.execute(
            f"SELECT DISTINCT {turn_key} AS turn_key FROM web_operations WHERE conversation_uuid=? AND display_seq BETWEEN ? AND ?",
            (conv_uuid, lower, upper),
        )
        keys = [str(item["turn_key"]) for item in await cur.fetchall() if item["turn_key"]]
        extra = f" OR {turn_key} IN ({','.join('?' for _ in keys)})" if keys else ""
        cur = await self.db.conn.execute(
            f"""SELECT * FROM web_operations WHERE conversation_uuid=?
                 AND (display_seq BETWEEN ? AND ? {extra}) ORDER BY display_seq,id""",
            (conv_uuid, lower, upper, *keys),
        )
        operations = [operation_public(dict(item), include_tool_details=False) for item in await cur.fetchall()]
        # Search windows are timeline snapshots too; apply the same trusted
        # presentation enrichment as regular/paginated history.
        from app.webhooks.presentation import enrich_operations
        from app.cron.presentation import enrich_operations as enrich_cron_operations
        await enrich_operations(self.db.conn, operations)
        await enrich_cron_operations(self.db.conn, operations, conv_uuid)
        from app.instances.presentation import enrich_operations as enrich_instance_operations
        await enrich_instance_operations(self.db.conn, operations, conv_uuid)
        return web.json_response({"ok": True, "conversationUuid": conv_uuid, "operations": operations,
                                  "anchorOpId": anchor, "nextBeforeDisplaySeq": min(op["displaySeq"] for op in operations)})

    async def handle_api_conversation_operation_detail(self, request: web.Request) -> web.Response:
        """Return one full tool snapshot after conversation ownership validation."""
        row = await self._conversation_from_request(request)
        operation_id = str(request.match_info.get("operation_id") or "").strip()
        if not operation_id or len(operation_id) > 512:
            return web.json_response({"ok": False, "error": "invalid_operation_id"}, status=400)
        conv_uuid = str(row.get("conversation_uuid") or "")
        cur = await self.db.conn.execute(
            """
            SELECT operations.*, (
              SELECT MIN(frame.created_at_ms)
              FROM web_event_frames AS frame
              WHERE frame.conversation_uuid=?
                AND frame.op_id=operations.op_id
                AND frame.action IN ('end', 'error', 'cancel', 'stop')
            ) AS terminal_at_ms
            FROM web_operations AS operations
            WHERE operations.conversation_uuid=?
              AND operations.op_id=?
              AND operations.op_type IN ('tool','user_interaction','context_compaction','reasoning')
            LIMIT 1
            """,
            (conv_uuid, conv_uuid, operation_id),
        )
        operation = await cur.fetchone()
        if operation is None:
            return web.json_response({"ok": False, "error": "operation_detail_not_found"}, status=404)
        public = self._live_operation_public(conv_uuid, dict(operation), include_tool_details=True)
        return web.json_response({
            "ok": True,
            "conversationUuid": conv_uuid,
            "operation": public,
        })

    async def handle_api_conversation_compaction(self, request: web.Request) -> web.Response:
        """Return one full root summary after conversation ownership validation."""
        row = await self._conversation_from_request(request)
        try:
            summary_id = int(request.match_info.get("summary_id") or 0)
        except (TypeError, ValueError):
            return web.json_response({"ok": False, "error": "invalid_summary_id"}, status=400)
        chat_id = int(row.get("internal_chat_id") or 0)
        summary = await SummaryDAO(self.db).get(chat_id, summary_id)
        if summary is None:
            return web.json_response({"ok": False, "error": "context_compaction_not_found"}, status=404)
        conv_uuid = str(row.get("conversation_uuid") or "")
        compaction_id = f"context-compaction:{summary_id}"
        source = "legacy_summary"
        before_tokens = 0
        after_tokens = 0
        cur = await self.db.conn.execute(
            "SELECT op_id, op_type, payload_json FROM web_operations "
            "WHERE conversation_uuid=? AND (op_id=? OR op_type='context_compaction') "
            "ORDER BY id DESC",
            (conv_uuid, f"tool:{compaction_id}"),
        )
        operation_payload: dict[str, Any] = {}
        for operation in await cur.fetchall():
            candidate = operation_json_loads_dict(str(operation["payload_json"] or "{}"))
            candidate_summary_id = str(candidate.get("summaryId") or "").strip()
            if str(operation["op_id"] or "") == f"tool:{compaction_id}" or candidate_summary_id == str(summary_id):
                operation_payload = candidate
                break
        if operation_payload:
            source = str(operation_payload.get("source") or source)
            before_tokens = int(operation_payload.get("beforeTokens") or 0)
            after_tokens = int(operation_payload.get("afterTokens") or 0)
        compacted_output = str(summary.get("summary") or "")
        return web.json_response({
            "ok": True,
            "conversationUuid": conv_uuid,
            "compactionId": compaction_id,
            "summaryId": summary_id,
            "scope": "root",
            "source": source,
            "status": "completed",
            "beforeTokens": before_tokens,
            "afterTokens": after_tokens,
            "summaryChars": len(compacted_output),
            "summaryTokens": int(summary.get("tokens") or 0),
            "upToMessageId": int(summary.get("up_to_message_id") or 0),
            "outputAvailable": bool(compacted_output),
            "summaryRef": f"/api/conversations/{conv_uuid}/compactions/{summary_id}",
            "compactedOutput": compacted_output,
            "renderFormat": "markdown",
        })

    async def handle_api_conversation_frames(self, request: web.Request) -> web.Response:
        row = await self._conversation_from_request(request)
        after = int(request.query.get("afterFrameSeq") or 0)
        limit = min(5000, max(1, int(request.query.get("limit") or 1000)))
        frames = await self._web_frames(str(row.get("conversation_uuid") or ""), after_frame_seq=after, limit=limit)
        return web.json_response({"ok": True, "conversationUuid": str(row.get("conversation_uuid") or ""), "frames": frames, "frameSeq": int(frames[-1]["frameSeq"] if frames else after)})

    async def _stop_web_conversation(self, row: dict[str, Any], *, requested_by: str = "web", message: str = "已停止") -> dict[str, Any]:
        internal_chat_id = int(row.get("internal_chat_id") or 0)
        conv_uuid = str(row.get("conversation_uuid") or "")
        stop_at_ms = int(time.time() * 1000)
        if conv_uuid:
            webhooks = getattr(self, 'webhooks', None)
            if webhooks is not None:
                await webhooks.stop_conversation(int(row['owner_chat_id']), conv_uuid, requested_by)
            # Set this before cancellation can enter _run_web_turn's handler;
            # otherwise both paths may publish their own terminal stop frame.
            self._web_stop_markers[conv_uuid] = stop_at_ms
        stopped_run = False
        run_still_running = False
        if self.runs is not None:
            had_running_run = self.runs.is_running(internal_chat_id)
            if had_running_run and self.control_actions is not None:
                # Hard cancellation should be immediate.  Keep a cooperative
                # boundary signal as a fallback in case an upstream await denies
                # cancellation; the current turn clears it when it exits.
                self.control_actions.request_soft_stop(internal_chat_id, message)
            if had_running_run:
                stopped_run = await self.runs.cancel_and_wait(internal_chat_id, timeout_s=5.0)
            run_still_running = self.runs.is_running(internal_chat_id)
            if not run_still_running and self.control_actions is not None:
                self.control_actions.consume_soft_stop(internal_chat_id)
        stopped_tasks = 0
        stopped_task_uuids: set[str] = set()
        if self.agents is not None:
            # Web 多会话用 internal_chat_id 隔离 Rath 任务；不会误停其他 live 会话。
            # 这里必须覆盖 detached Agent：它不拦截新消息，但仍属于当前会话生命周期。
            with contextlib.suppress(Exception):
                stopped_task_uuids = {str(getattr(task, "task_uuid", "") or "") for task in await self.agents.all_controllable_tasks_for_chat(internal_chat_id)}
                stopped_task_uuids.discard("")
            stopped_tasks = await self.agents.stop_all_for_chat(
                internal_chat_id,
                requested_by=requested_by,
                message=message,
                timeout_s=2.0,
            )
        process_task_uuids = {
            str(getattr(proc, "task_uuid", "") or "").strip()
            for proc in processes.active()
            if int(getattr(proc, "chat_id", 0) or 0) == internal_chat_id
        }
        process_task_uuids.discard("")
        killed_processes = processes.kill_for_chat(internal_chat_id)
        stopped_task_uuids.update(process_task_uuids)
        if conv_uuid:
            self._web_stopped_task_uuids[conv_uuid] = stopped_task_uuids
            self._web_task_notification_deferred.pop(conv_uuid, None)
            ts = now_ts()
            await self.db.conn.execute(
                "UPDATE web_task_notifications SET state='suppressed', claim_token='', delivered_at=?, updated_at=? WHERE conversation_uuid=? AND state IN ('pending','processing')",
                (ts, ts, conv_uuid),
            )
            await self.db.conn.commit()
        steering.clear(internal_chat_id)
        collab = getattr(self, "collab", None)
        if collab is not None and conv_uuid and requested_by != "collab":
            with contextlib.suppress(Exception):
                await collab.on_conversation_stopped(conv_uuid)
            groups = getattr(self, "collab_groups", None)
            if groups is not None:
                # Stopping a lead stops its members' work; a member stop stays local.
                for member_uuid in await groups.member_uuids_for_lead(conv_uuid):
                    member = await self._conversation_row(int(row["owner_chat_id"]), member_uuid)
                    if member and not int(member.get("archived_at") or 0):
                        with contextlib.suppress(Exception):
                            await self._stop_web_conversation(member, requested_by="collab", message="主会话已停止")
        live = self._live_for(row)
        await live.publish({"type": "pending_steering", "action": "clear", "items": []})
        if run_still_running:
            if conv_uuid:
                await self._touch_web_conversation(
                    conv_uuid,
                    status="running",
                    current_status="停止中",
                )
            return {
                "ok": False,
                "error": "conversation_stop_timeout",
                "message": "主运行未在 5 秒内退出，仍保留停止信号",
                "stoppedRun": False,
                "stoppedTasks": stopped_tasks,
                "stoppedProcesses": killed_processes,
            }
        # A durable card may outlive every actual runner. Stopping must still
        # close those operations, but a genuinely empty idle stop stays a no-op.
        active_operations = False
        if conv_uuid:
            cur = await self.db.conn.execute(
                "SELECT 1 FROM web_operations WHERE conversation_uuid=? "
                "AND op_type IN ('run','tool','user_interaction','agent','agent_supervision','assistant_message','reasoning','status') "
                "AND COALESCE(lifecycle,'') IN ('active','paused','waiting_control') LIMIT 1",
                (conv_uuid,),
            )
            active_operations = await cur.fetchone() is not None
        published_stop = False
        if stopped_run or stopped_tasks or killed_processes or live.status == "running" or active_operations:
            await live.publish({"type": "stopped", "reason": message, "stopAtMs": stop_at_ms})
            published_stop = True
        if conv_uuid:
            await self._touch_web_conversation(
                conv_uuid,
                status="idle",
                current_status="已停止" if published_stop else "就绪",
            )
        return {"ok": True, "stoppedRun": stopped_run, "stoppedTasks": stopped_tasks, "stoppedProcesses": killed_processes}

    async def handle_api_conversation_context_strategy(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        body = await self._json_body(request)
        value = body.get("strategy")
        if set(body) != {"strategy"} or not isinstance(value, str) or value not in CONTEXT_STRATEGIES:
            return web.json_response({"ok": False, "error": "invalid_context_strategy"}, status=400)
        async with self.db.conn.transaction(label="conversation-context-strategy") as conn:
            await conn.execute("UPDATE web_conversations SET context_strategy=?,updated_at=? WHERE conversation_uuid=? AND owner_chat_id=?",
                               (value, now_ts(), row["conversation_uuid"], session.chat_id))
        config = await self._conversation_run_config_public(session.chat_id, row["conversation_uuid"])
        await self.audit("web.conversation.context_strategy", actor="web", chat_id=session.chat_id,
                         detail={"conversationUuid": row["conversation_uuid"], "strategy": value})
        return web.json_response({"ok": True, "strategy": value, "effectiveAt": "next_safe_boundary", "runConfig": config})

    async def handle_api_conversation_image_one_turn(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        body = await self._json_body(request)
        if image_one_turn.patch_error(body):
            return web.json_response({"ok": False, "error": "invalid_image_one_turn"}, status=400)
        async with self.db.conn.transaction(label="conversation-image-one-turn") as conn:
            cur = await conn.execute("SELECT image_one_turn FROM web_conversations WHERE conversation_uuid=? AND owner_chat_id=?",
                                     (row["conversation_uuid"], session.chat_id))
            current = await cur.fetchone()
            value = {**image_one_turn.normalize(current["image_one_turn"] if current else None), **body}
            await conn.execute("UPDATE web_conversations SET image_one_turn=?,updated_at=? WHERE conversation_uuid=? AND owner_chat_id=?",
                               (image_one_turn.dumps(value), now_ts(), row["conversation_uuid"], session.chat_id))
        config = await self._conversation_run_config_public(session.chat_id, row["conversation_uuid"])
        await self.audit("web.conversation.image_one_turn", actor="web", chat_id=session.chat_id,
                         detail={"conversationUuid": row["conversation_uuid"], **image_one_turn.normalize(value)})
        return web.json_response({"ok": True, "imageOneTurn": image_one_turn.normalize(value), "runConfig": config})

    async def handle_api_conversation_prompt_template(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        body = await self._json_body(request)
        value = body.get("promptTemplate")
        if set(body) != {"promptTemplate"} or prompt_template.patch_error(value):
            return web.json_response({"ok": False, "error": "invalid_prompt_template"}, status=400)
        value = prompt_template.normalize(value)
        if code := await prompt_template.selectable_error(self.db, value):
            return web.json_response({"ok": False, "error": code}, status=400)
        # Serialize selection with the first render/freeze; never hold a DB writer while rendering.
        async with self._conversation_tree_lock:
            async with self.db.conn.transaction(label="conversation-prompt-template") as conn:
                # The template is chosen before the first round; its snapshot then fixes it.
                cur = await conn.execute("SELECT COALESCE(system_snapshot,'')<>'' AS frozen FROM sessions WHERE chat_id=?",
                                         (int(row["internal_chat_id"]),))
                frozen = await cur.fetchone()
                if frozen is not None and frozen["frozen"]:
                    return web.json_response({"ok": False, "error": "prompt_template_locked"}, status=409)
                await conn.execute("UPDATE web_conversations SET prompt_template=?,updated_at=? WHERE conversation_uuid=? AND owner_chat_id=?",
                                   (value, now_ts(), row["conversation_uuid"], session.chat_id))
        config = await self._conversation_run_config_public(session.chat_id, row["conversation_uuid"])
        await self.audit("web.conversation.prompt_template", actor="web", chat_id=session.chat_id,
                         detail={"conversationUuid": row["conversation_uuid"], "promptTemplate": value})
        return web.json_response({"ok": True, "promptTemplate": value, "runConfig": config})

    async def handle_api_conversation_compact(self, request: web.Request) -> web.Response:
        from app.context.builder import build_controller_history
        from app.context.editor import branch_settings
        from app.context.request_view import expanded_request_view
        from app.context.runtime import ContextManager
        from app.context.store import ContextOwner, WindowStore
        from app.context.strategies import ModelSummaryStrategy
        from app.context.window import WindowPolicy
        from app.task_memory import (
            reconcile_task_memory_runtime_state,
            reset_task_memory_runtime_epoch,
        )
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        chat_id, conv_uuid = int(row["internal_chat_id"]), str(row["conversation_uuid"])
        async with self.operation_locks.try_chat(chat_id, "web_manual_compact") as acquired:
            if not acquired:
                return web.json_response({"ok": False, "error": "busy"}, status=409)
            row = await self._conversation_row(session.chat_id, conv_uuid, require=True)
            if row.get("context_strategy") != "model_summary":
                return web.json_response({"ok": False, "error": "manual_compaction_requires_summary_strategy"}, status=409)
            if await self._web_conversation_has_active_runtime(row):
                return web.json_response({"ok": False, "error": "busy"}, status=409)
            messages = MessageDAO(self.db)
            sid = await messages.get_or_create_session_uuid(chat_id)
            label = str(row.get("model") or self.config.models.primary)
            backend, model, max_tokens = self.llm_factory.backend_for(label)
            store = WindowStore(self.db, ContextOwner.controller(chat_id=chat_id, session_uuid=sid, conversation_uuid=conv_uuid))
            tokens = await messages.latest_controller_context_usage(chat_id, session_uuid=sid, expected_model=label)
            trigger = self._model_rollover_trigger_tokens(label)
            minimum = self.config.agent.manual_compact_min_percent
            if tokens is None or trigger <= 0:
                return web.json_response({"ok": False, "error": "context_usage_unknown"}, status=409)
            if tokens * 100 < trigger * minimum:
                return web.json_response({"ok": False, "error": "below_threshold", "requiredPercent": minimum}, status=409)
            # Budget the selected execution model's next request, not the
            # separate summary model or serializer defaults. Freeze the same
            # effective mode fields used by _run_web_turn / Agent.run.
            request_options: dict[str, Any] = {
                "max_tokens": max_tokens,
                "think_level": await self._effective_thinking_level(chat_id, label),
                "session_id": sid, "service_tier": "",
                "fast_request": {"body": {}, "headers": {}},
            }
            if str(getattr(backend, "protocol", "") or "").lower() == "responses":
                request_options["native_continuation"] = True
            model_meta = self.config.models.resolve(label)
            if model_meta and await messages.get_fast_mode(chat_id):
                provider_def, model_def = model_meta
                if model_def.supports_fast:
                    if model_def.fast_request is not None:
                        request_options["fast_request"] = model_def.fast_request.model_dump(mode="json")
                    else:
                        request_options["service_tier"] = fast_request_mode(provider_def, model_def)
            live = self._live_for(row)
            op_id = f"context-compaction:{uuid.uuid4()}"
            async def publish(status: str, detail: dict[str, Any]) -> None:
                await live.publish({"type": "context_compaction_state", "_webOperationSpecs": [{
                    "op_id": op_id, "op_type": "context_compaction", "action": "start" if status == "running" else "end",
                    "payload": {**detail, "strategy": "model_summary", "scope": "root", "source": "manual",
                                "name": "ContextCompaction", "compactionId": op_id, "status": status, "active": status == "running"},
                    "status": status, "lifecycle": "active" if status == "running" else "terminal", "source": "manual", "internal": False,
                }]})
            async def account(call: dict[str, Any]) -> None:
                actual = str(call.get("model") or label)
                resolved = self.config.models.resolve(actual)
                await self._persist_web_model_call_delta(messages, chat_id, session_uuid=sid, call=call,
                    model_cost=resolved[1].cost if resolved else {}, model_label=actual, protocol=call.get("protocol", ""),
                    think_level="off", call_kind="context_compaction")
            outcome: dict[str, Any] = {}
            async def done(detail: dict[str, Any]) -> None:
                outcome.update(detail)
                clear_read_file_state(chat_id, sid, agent_session_uuid="", task_uuid="", store=self.tools.file_state)
                await publish("completed", detail)
            async def strategy() -> str:
                return "model_summary"  # This already-started manual operation keeps its strategy.
            edited_context = await branch_settings(self.db, conv_uuid)
            manager = ContextManager(store, WindowPolicy(self.llm_factory.context_window(label),
                trigger_tokens=trigger, trigger_ratio=self.config.agent.compact_ratio,
                retain_tokens=self.config.context_management.retain_tokens,
                dialogue_tokens=self.config.context_management.dialogue_tokens, max_output_tokens=max_tokens,
                tool_result_artifact_tokens=self.config.context_management.tool_result_artifact_tokens),
                backend=backend, model=model, model_label=label, strategy_resolver=strategy, on_rotated=done,
                frozen_system=bool(edited_context),
                rebuild_system=lambda current: self._rebuild_missing_persona_system(conv_uuid, current),
                strategies={"model_summary": ModelSummaryStrategy(self.config, self.llm_factory, label, on_model_call=account)})
            active_policy = await self._active_prompt_policy(conv_uuid)

            async def refresh_runtime(request_messages: list[Message]) -> list[Message]:
                if active_policy['overrideSystemPrompt']:
                    from app.task_memory import is_task_memory_runtime_message
                    return [m for m in request_messages if not is_task_memory_runtime_message(m)]
                if edited_context:
                    return request_messages
                epoch = reset_task_memory_runtime_epoch(request_messages)
                return await reconcile_task_memory_runtime_state(
                    request_messages, TaskMemoryDAO(self.db), conversation_uuid=conv_uuid, epoch=epoch,
                )
            await publish("running", {"beforeTokens": tokens})
            try:
                history = await build_controller_history(
                    messages, chat_id, reference_store=self._reference_store(),
                )
                manager.bind_sources(history)
                expanded = await self._reference_store().overlay(history, conversation_uuid=conv_uuid)
                request_view = expanded_request_view(expanded)
                system = edited_context['system'] if edited_context else (await messages.get_system_snapshot(chat_id) or await self._build_system_prompt_for_chat(conversation_uuid=conv_uuid))
                cur = await self.db.conn.execute("SELECT COALESCE(MAX(id),0) AS n FROM messages WHERE chat_id=?", (chat_id,))
                high_water = int((await cur.fetchone())["n"])
                if edited_context:
                    compact_tools = edited_context['tools']
                else:
                    system, compact_tools = await self._conversation_request_inputs(conv_uuid, system)
                if active_policy['overrideSystemPrompt']:
                    from app.context.prompt_policy import policy_tool_names
                    allowed = set(policy_tool_names(active_policy))
                    compact_tools = [s for s in compact_tools if s.get('name', s.get('function', {}).get('name')) in allowed]
                await manager.prepare(history, system=system, tools=compact_tools,
                                      force=True, source="manual", expected_message_high_water=high_water,
                                      refresh_after_rotation=refresh_runtime, request_view=request_view,
                                      request_options=request_options)
            except Exception as exc:
                await publish("failed", {"error": str(exc)[:500], "instructionsPreserved": True})
                return web.json_response({"ok": False, "error": "context_compaction_failed", "message": str(exc)[:500]}, status=409)
        return web.json_response({"ok": True, "outcome": outcome, "state": await self._chat_payload(chat_id, row)})

    async def handle_api_conversation_stop(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        result = await self._stop_web_conversation(row)
        await self.audit("web.conversation.stop", actor="web", chat_id=session.chat_id, ip=request.remote or "", detail={"conversationUuid": row.get("conversation_uuid"), **result})
        return web.json_response(result, status=200 if result.get("ok") else 409)

    async def handle_api_conversation_retry_cancel(self, request: web.Request) -> web.Response:
        return await self._handle_api_conversation_retry_action(request, "cancel")

    async def handle_api_conversation_retry_now(self, request: web.Request) -> web.Response:
        return await self._handle_api_conversation_retry_action(request, "retry")

    async def _handle_api_conversation_retry_action(self, request: web.Request, action: str) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        body = await self._json_body(request)
        task_uuid = str(body.get("taskUuid") or "").strip()
        wait_id = str(body.get("waitId") or "").strip()
        if not wait_id and action != "cancel":
            return web.json_response({"ok": False, "error": "retry_wait_id_required"}, status=400)
        internal_chat_id = int(row.get("internal_chat_id") or 0)
        accepted = False
        scope = "main"
        if task_uuid:
            scope = "agent"
            task = await self.agent_dao.get_task(task_uuid) if self.agent_dao is not None else None
            if task is None or int(task.chat_id or 0) != internal_chat_id:
                return web.json_response({"ok": False, "error": "retry_task_not_found"}, status=404)
            retry_state = task.output.get("retry") if isinstance(task.output, dict) else None
            if isinstance(retry_state, dict) and retry_state.get("active"):
                if not wait_id and action == "cancel":
                    wait_id = str(retry_state.get("waitId") or "")
                if retry_state.get("waitId") == wait_id:
                    accepted = bool(self.agents is not None and self.agents.request_retry_action(task_uuid, wait_id, action))
        elif self.control_actions is not None:
            live = self._live_for(row)
            retry_state = getattr(live, "active_retry", {})
            if getattr(live, "status", "") == "running" and isinstance(retry_state, dict) and retry_state.get("active"):
                if not wait_id and action == "cancel":
                    wait_id = str(retry_state.get("waitId") or "")
                if retry_state.get("waitId") == wait_id:
                    accepted = self.control_actions.request_retry_action(internal_chat_id, wait_id, action)
        await self.audit(
            f"web.conversation.retry.{action}",
            actor="web",
            chat_id=session.chat_id,
            ip=request.remote or "",
            detail={"conversationUuid": row.get("conversation_uuid"), "taskUuid": task_uuid, "scope": scope, "accepted": accepted},
        )
        return web.json_response({"ok": accepted, "accepted": accepted, "scope": scope, "taskUuid": task_uuid})

    async def handle_api_conversation_confirmation_answer(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        conv_uuid = str(row.get("conversation_uuid") or "")
        confirmation_id = str(request.match_info.get("confirmation_id") or "").strip()
        body = await self._json_body(request)
        item = await self.interactions.get(confirmation_id, owner_chat_id=session.chat_id)
        if not item or item.get("conversationUuid") != conv_uuid:
            return web.json_response({"ok": False, "error": "confirmation_not_found"}, status=404)
        response = await self.interactions.submit(confirmation_id, session.chat_id, body, source="web")
        status_code = int(response.pop("statusCode", 200))
        if response.get("ok") and not response.get("replayed"):
            await self.audit(
                "web.confirmation.answer", actor="web", chat_id=session.chat_id, ip=request.remote or "",
                detail={"conversationUuid": conv_uuid, "confirmationId": confirmation_id,
                        "action": item["action"], "result": _confirmation_answer_audit_result(item["action"], item, response["result"])},
            )
        return web.json_response({"confirmationId": confirmation_id, "action": item["action"], **response}, status=status_code)

    async def handle_api_conversation_title_generate(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        conv_uuid = str(row.get("conversation_uuid") or "")
        if self._web_starting_turns.get(conv_uuid) or await self._web_conversation_has_active_runtime(row):
            return web.json_response({"ok": False, "error": "run_is_active", "message": "当前轮完成后再生成"}, status=409)
        if not await self._conversation_title_turns(conv_uuid):
            return web.json_response({"ok": False, "error": "conversation_has_no_completed_turns"}, status=409)
        task = self._start_conversation_title_task(row, automatic=False)
        if task is None:
            return web.json_response({"ok": False, "error": "conversation_title_generation_in_progress"}, status=409)
        result = await asyncio.shield(task)
        if not result.get("ok"):
            return web.json_response({
                "ok": False,
                "error": str(result.get("error") or "conversation_title_generation_failed"),
                "message": "名称生成失败，已保留原名称",
            }, status=502)
        await self.audit(
            "web.conversation.title.generate",
            actor="web",
            chat_id=session.chat_id,
            ip=request.remote or "",
            detail={"conversationUuid": conv_uuid, "changed": bool(result.get("changed"))},
        )
        return web.json_response({"ok": True, **result})

    async def handle_api_conversation_patch(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        body = await self._json_body(request)
        has_title = "title" in body
        has_archived = "archived" in body
        if not has_title and not has_archived:
            return web.json_response({"ok": False, "error": "nothing_to_update"}, status=400)

        title = ""
        if has_title:
            title = str(body.get("title")).strip()
            if not title:
                return web.json_response({"ok": False, "error": "title_required"}, status=400)

        archived_at = 0
        if has_archived:
            if not isinstance(body.get("archived"), bool):
                return web.json_response({"ok": False, "error": "invalid_archived_type"}, status=400)
            archived_at = now_ts() if body["archived"] else 0

        assignments: list[str] = []
        params: list[Any] = []
        if has_title:
            ts = now_ts()
            assignments.extend(["title=?", "updated_at=?"])
            params.extend([title, ts])
        if has_archived:
            # Archive is deliberately a visibility field only: it does not touch
            # status, pinning, display order, or a running conversation's runtime.
            assignments.append("archived_at=?")
            params.append(archived_at)
        conv_uuid = str(row.get("conversation_uuid") or "")
        params.extend([conv_uuid, session.chat_id])
        async with self.db.write_transaction(label="web-conversation-patch") as conn:
            await conn.execute(
                f"UPDATE web_conversations SET {', '.join(assignments)} WHERE conversation_uuid=? AND owner_chat_id=?",
                tuple(params),
            )
        if has_archived and getattr(self, "collab_groups", None) is not None:
            await self.collab_groups.follow_lead(conv_uuid, archived_at=archived_at)
        self._invalidate_tree_status(int(session.chat_id))
        if has_archived:
            getattr(self, "_tree_projection_ready", set()).discard(int(session.chat_id))
        if has_title:
            row["title"] = title
            row["updated_at"] = ts
            await self.audit("web.conversation.rename", actor="web", chat_id=session.chat_id, ip=request.remote or "", detail={"conversationUuid": conv_uuid, "title": title})
        if has_archived:
            row["archived_at"] = archived_at
            await self.audit(
                "web.conversation.archive" if archived_at else "web.conversation.unarchive",
                actor="web",
                chat_id=session.chat_id,
                ip=request.remote or "",
                detail={"conversationUuid": conv_uuid},
            )
        response = {"ok": True, "conversation": self._web_conversation_json(row, live=self._web_live_streams.get(conv_uuid))}
        if has_archived and archived_at:
            response["nextConversation"] = await self._tree_archive_successor(int(session.chat_id), conv_uuid)
        return web.json_response(response)

    async def handle_api_conversation_reorder(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        body = await self._json_body(request)

        def optional_uuid(key: str) -> str | None:
            raw = body.get(key, "")
            if raw is None:
                return ""
            return raw.strip() if isinstance(raw, str) else None

        before_uuid = optional_uuid("beforeConversationUuid")
        after_uuid = optional_uuid("afterConversationUuid")
        if before_uuid is None or after_uuid is None:
            return web.json_response({"ok": False, "error": "invalid_reorder_neighbor"}, status=400)
        moving_uuid = str(row.get("conversation_uuid") or "")
        if not before_uuid and not after_uuid:
            return web.json_response({"ok": False, "error": "reorder_neighbor_required"}, status=400)
        if moving_uuid in {before_uuid, after_uuid} or (before_uuid and before_uuid == after_uuid):
            return web.json_response({"ok": False, "error": "invalid_reorder_neighbor"}, status=400)

        lookup_uuids = [moving_uuid, *[value for value in (before_uuid, after_uuid) if value]]
        async with self.db.conn.transaction(label="reorder-web-conversation") as conn:
            placeholders = ",".join("?" for _ in lookup_uuids)
            cur = await conn.execute(
                f"""
                SELECT conversation_uuid, pinned_at, folder_uuid
                FROM web_conversations
                WHERE owner_chat_id=? AND conversation_uuid IN ({placeholders})
                """,
                (session.chat_id, *lookup_uuids),
            )
            lookup = {str(item["conversation_uuid"] or ""): dict(item) for item in await cur.fetchall()}
            moving = lookup.get(moving_uuid)
            if moving is None:
                return web.json_response({"ok": False, "error": "conversation_not_found"}, status=404)
            moving_pinned = int(moving.get("pinned_at") or 0) > 0
            moving_folder = str(moving.get("folder_uuid") or "")
            for neighbor_uuid in (before_uuid, after_uuid):
                if not neighbor_uuid:
                    continue
                neighbor = lookup.get(neighbor_uuid)
                if neighbor is None:
                    return web.json_response({"ok": False, "error": "reorder_neighbor_not_found"}, status=404)
                if ((int(neighbor.get("pinned_at") or 0) > 0) != moving_pinned
                        or str(neighbor.get("folder_uuid") or "") != moving_folder):
                    return web.json_response({"ok": False, "error": "conversation_reorder_group_mismatch"}, status=409)
            display_order = await self._reorder_web_conversation_display_group(
                session.chat_id,
                pinned=moving_pinned,
                folder_uuid=moving_folder,
                moving_uuid=moving_uuid,
                before_uuid=before_uuid,
                after_uuid=after_uuid,
                conn=conn,
            )
            if display_order is None:
                return web.json_response({"ok": False, "error": "conversation_reorder_stale"}, status=409)

        row["display_order"] = display_order
        await self.audit(
            "web.conversation.reorder",
            actor="web",
            chat_id=session.chat_id,
            ip=request.remote or "",
            detail={
                "conversationUuid": moving_uuid,
                "beforeConversationUuid": before_uuid,
                "afterConversationUuid": after_uuid,
                "pinned": moving_pinned,
            },
        )
        return web.json_response({"ok": True, "conversation": self._web_conversation_json(row, live=self._web_live_streams.get(moving_uuid))})

    async def handle_api_conversation_pin(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        ts = now_ts()
        await self.db.conn.execute(
            "UPDATE web_conversations SET pinned_at=?, updated_at=? WHERE conversation_uuid=? AND owner_chat_id=?",
            (ts, ts, str(row.get("conversation_uuid") or ""), session.chat_id),
        )
        await self.db.conn.commit()
        self._invalidate_tree_status(int(session.chat_id))
        row["pinned_at"] = ts
        row["updated_at"] = ts
        await self.audit("web.conversation.pin", actor="web", chat_id=session.chat_id, ip=request.remote or "", detail={"conversationUuid": row.get("conversation_uuid")})
        return web.json_response({"ok": True, "conversation": self._web_conversation_json(row, live=self._web_live_streams.get(str(row.get("conversation_uuid") or "")))})

    async def handle_api_conversation_unpin(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        ts = now_ts()
        await self.db.conn.execute(
            "UPDATE web_conversations SET pinned_at=0, updated_at=? WHERE conversation_uuid=? AND owner_chat_id=?",
            (ts, str(row.get("conversation_uuid") or ""), session.chat_id),
        )
        await self.db.conn.commit()
        self._invalidate_tree_status(int(session.chat_id))
        row["pinned_at"] = 0
        row["updated_at"] = ts
        await self.audit("web.conversation.unpin", actor="web", chat_id=session.chat_id, ip=request.remote or "", detail={"conversationUuid": row.get("conversation_uuid")})
        return web.json_response({"ok": True, "conversation": self._web_conversation_json(row, live=self._web_live_streams.get(str(row.get("conversation_uuid") or "")))})

    async def handle_api_conversation_duplicate(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        await self._reconcile_inactive_web_conversation_operations(row, source="conversation_duplicate_reconcile")
        row = await self._conversation_row(session.chat_id, str(row.get("conversation_uuid") or ""), require=True)  # type: ignore[assignment]
        if await self._web_conversation_has_active_runtime(row):
            return web.json_response({"ok": False, "error": "conversation_is_active"}, status=409)
        body = await self._json_body(request)
        title = str(body.get("title") or "").strip()
        async with self._web_operation_lock(str(row.get("conversation_uuid") or "")):
            new_row = await self._duplicate_web_conversation_data(row, title=title)
        live = self._live_for(new_row)
        await self.audit(
            "web.conversation.duplicate",
            actor="web",
            chat_id=session.chat_id,
            ip=request.remote or "",
            detail={
                "sourceConversationUuid": row.get("conversation_uuid"),
                "conversationUuid": new_row.get("conversation_uuid"),
                "sourceInternalChatId": row.get("internal_chat_id"),
                "internalChatId": new_row.get("internal_chat_id"),
            },
        )
        return web.json_response({"ok": True, "conversation": self._web_conversation_json(new_row, live=live), "state": await self._chat_payload(int(new_row["internal_chat_id"]), new_row)})

    async def handle_api_conversation_turn_suffix_preview(self, request: web.Request) -> web.Response:
        row = await self._conversation_from_request(request)
        conv_uuid = str(row["conversation_uuid"])
        turn_uuid = request.match_info["turn_uuid"].strip()
        async with self._web_operation_lock(conv_uuid):
            scope = await _turn_suffix(self.db.conn, conv_uuid, int(row["internal_chat_id"]), turn_uuid)
        error = _suffix_error(scope)
        if error is not None:
            return error
        assert scope is not None
        return web.json_response({"ok": True, "turnCount": len(scope.roots), "version": scope.version},
                                 headers={"Cache-Control": "no-store"})

    async def handle_api_conversation_turn_suffix_delete(self, request: web.Request) -> web.Response:
        """Delete one visible user turn and every later model/UI fact atomically."""
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        conv_uuid = str(row.get("conversation_uuid") or "")
        internal_chat_id = int(row.get("internal_chat_id") or 0)
        turn_uuid = str(request.match_info.get("turn_uuid") or "").strip()
        if not conv_uuid or not internal_chat_id or not turn_uuid:
            return web.json_response({"ok": False, "error": "turn_not_found"}, status=404)

        await self._reconcile_inactive_web_conversation_operations(row, source="turn_suffix_delete_reconcile")
        async with self.operation_locks.try_chat(internal_chat_id, "web_turn_suffix_delete") as acquired:
            if not acquired:
                return web.json_response(
                    {"ok": False, "error": "conversation_is_active", "message": "会话正在执行其他操作，请稍后重试删除。"},
                    status=409,
                )
            row = await self._conversation_row(session.chat_id, conv_uuid, require=True)  # type: ignore[assignment]
            if await self._web_conversation_has_active_runtime(row) or steering.has_pending(internal_chat_id):
                return web.json_response(
                    {
                        "ok": False,
                        "error": "conversation_is_active",
                        "message": "会话仍在运行或有待处理插话，请先停止并等待收尾后再删除。",
                    },
                    status=409,
                )

            async with self._web_operation_lock(conv_uuid):
                scope = await _turn_suffix(self.db.conn, conv_uuid, internal_chat_id, turn_uuid)
                expected = request.query.get("expectedVersion")  # Absent on legacy clients.
                if expected is not None and (scope is None or expected != scope.version):
                    return _suffix_changed()
                error = _suffix_error(scope)
                if error is not None:
                    return error
                assert scope is not None
                deleted_roots, deleted_op_ids = scope.roots, scope.op_ids
                first_message_id = scope.first_message_id
                root_params = tuple(deleted_roots)
                root_placeholders = ",".join("?" for _ in deleted_roots)
                cur = await self.db.conn.execute(
                    f"""
                    SELECT task_uuid FROM rath_tasks
                    WHERE chat_id=? AND (
                      turn_uuid IN ({root_placeholders}) OR run_root_turn_uuid IN ({root_placeholders})
                    )
                    """,
                    (internal_chat_id, *root_params, *root_params),
                )
                deleted_task_uuids = [str(item["task_uuid"] or "") for item in await cur.fetchall() if item["task_uuid"]]

                from app.context.restart import controller_restart_selection
                from app.context.window import WindowPolicy
                dao = MessageDAO(self.db)
                label = str(row.get("model") or self.config.models.primary)
                resolved = self.config.models.resolve(label)
                threshold = self._model_rollover_trigger_tokens(label)
                try:
                    backend, model, max_output = self.llm_factory.backend_for(label) if self.llm_factory else (None, "", 0)
                    policy = WindowPolicy(
                        context_window=int(resolved[1].context_window or 0) if resolved else 0,
                        trigger_tokens=threshold, trigger_ratio=self.config.agent.compact_ratio,
                        retain_tokens=self.config.context_management.retain_tokens,
                        dialogue_tokens=self.config.context_management.dialogue_tokens, max_output_tokens=max_output,
                    )
                    restart_system, restart_tools = await self._conversation_request_inputs(
                        conv_uuid, await dao.get_system_snapshot(internal_chat_id) or "")
                    restart_messages = await controller_restart_selection(
                        dao, internal_chat_id, first_message_id, policy=policy,
                        system=restart_system,
                        tools=restart_tools,
                        reference_store=self._reference_store(), conversation_uuid=conv_uuid,
                        backend=backend, model=model,
                    )
                except (ValueError, RuntimeError) as exc:
                    return web.json_response({"ok": False, "error": "restart_context_unavailable",
                                              "message": str(exc), "originalContextPreserved": True}, status=409)
                now = now_ts()
                async with self.db.conn.transaction(label="delete-web-turn-suffix") as conn:
                    # Restart preparation above can await external services. Revalidate
                    # inside the transaction, before writing even the first tombstone.
                    if expected is not None:
                        current = await _turn_suffix(conn, conv_uuid, internal_chat_id, turn_uuid)
                        if current is None or current.version != expected:
                            return _suffix_changed()
                    await conn.execute(
                        f"""
                        UPDATE web_artifacts SET deleted_at=?
                        WHERE conversation_uuid=? AND deleted_at=0 AND (
                          message_id>=? OR turn_uuid IN ({root_placeholders})
                        )
                        """,
                        (now, conv_uuid, first_message_id, *root_params),
                    )
                    await conn.execute(
                        f'DELETE FROM conversation_files WHERE conversation_uuid=? AND turn_uuid IN ({root_placeholders})',
                        (conv_uuid, *root_params),
                    )
                    if deleted_task_uuids:
                        task_placeholders = ",".join("?" for _ in deleted_task_uuids)
                        await conn.execute(
                            f"DELETE FROM web_task_notifications WHERE conversation_uuid=? AND task_uuid IN ({task_placeholders})",
                            (conv_uuid, *deleted_task_uuids),
                        )
                    for root in deleted_roots:
                        await conn.execute(
                            "DELETE FROM web_task_notifications WHERE conversation_uuid=? AND instr(payload_json, ?) > 0",
                            (conv_uuid, root),
                        )
                    await conn.execute(
                        f"DELETE FROM web_tg_notification_outbox WHERE root_turn_uuid IN ({root_placeholders})",
                        root_params,
                    )
                    await conn.execute(
                        f"DELETE FROM web_tg_notification_runs WHERE root_turn_uuid IN ({root_placeholders})",
                        root_params,
                    )
                    await conn.execute(
                        f"""
                        DELETE FROM web_event_frames
                        WHERE conversation_uuid=? AND (
                          turn_uuid IN ({root_placeholders}) OR run_root_turn_uuid IN ({root_placeholders})
                        )
                        """,
                        (conv_uuid, *root_params, *root_params),
                    )
                    if deleted_op_ids:
                        op_placeholders = ",".join("?" for _ in deleted_op_ids)
                        await conn.execute(
                            f"DELETE FROM web_operation_messages WHERE conversation_uuid=? AND op_id IN ({op_placeholders})",
                            (conv_uuid, *deleted_op_ids),
                        )
                    await conn.execute(
                        f"""
                        DELETE FROM web_operations
                        WHERE conversation_uuid=? AND (
                          turn_uuid IN ({root_placeholders}) OR run_root_turn_uuid IN ({root_placeholders})
                        )
                        """,
                        (conv_uuid, *root_params, *root_params),
                    )
                    await clear_deleted_completion(conn, conv_uuid)
                    transcript_deleted = await MessageDAO(self.db).delete_from_message_id(
                        internal_chat_id, first_message_id, restart_messages=restart_messages,
                    )
                    rath_deleted = await self.agent_dao.delete_task_suffix_records(
                        deleted_task_uuids, chat_id=internal_chat_id, deleted_roots=deleted_roots,
                    )
                    await conn.execute(
                        """
                        UPDATE sessions SET stat_user_turns=(
                          SELECT COUNT(*) FROM messages WHERE chat_id=? AND role='user'
                        ), updated_at=? WHERE chat_id=?
                        """,
                        (internal_chat_id, now, internal_chat_id),
                    )
                    await conn.execute(
                        """
                        UPDATE web_conversations
                        SET status='idle', current_status='就绪', last_error='', updated_at=?
                        WHERE conversation_uuid=? AND owner_chat_id=?
                        """,
                        (now, conv_uuid, session.chat_id),
                    )

        # Only after the complete DB transaction commits. A rollback must retain
        # its original file-read state; other conversations/instances are untouched.
        cache = self.tools.file_state if self.tools else None
        clear_read_file_state(internal_chat_id, agent_session_uuid="", task_uuid="", store=cache)
        for sid in rath_deleted.get("affectedAgentSessions", []):
            clear_read_file_state(internal_chat_id, agent_session_uuid=sid, store=cache)
        for tid in deleted_task_uuids:
            clear_read_file_state(internal_chat_id, task_uuid=tid, store=cache)
        # A late callback from a deleted Agent must not start a new controller
        # turn. Keep unrelated pending notifications from surviving turns intact.
        self._web_task_notification_deferred.pop(conv_uuid, None)
        self._web_stopped_task_uuids.setdefault(conv_uuid, set()).update(deleted_task_uuids)
        await self.interactions.cancel_conversation(conv_uuid)
        live = self._web_live_streams.get(conv_uuid)
        if live is not None:
            live.status = "idle"
            live.current_status = "就绪"
            live.current_turn_uuid = ""
            live.current_run_uuid = ""
            live._agent_turn_uuid = ""
            live._latest_user_turn_uuid = ""
            live.draft_text = ""
            live.draft_reasoning = ""
            live.live_tools = []
            with contextlib.suppress(Exception):
                await live.publish({
                    "type": "conversation_reset",
                    "reason": "turn_suffix_deleted",
                    "deletedTurnUuid": turn_uuid,
                    "deletedRootTurns": deleted_roots,
                }, persist=False)
        await self.audit(
            "web.conversation.turn_suffix.delete",
            actor="web",
            chat_id=session.chat_id,
            ip=request.remote or "",
            detail={
                "conversationUuid": conv_uuid,
                "internalChatId": internal_chat_id,
                "turnUuid": turn_uuid,
                "deletedRootTurns": deleted_roots,
                "firstMessageId": first_message_id,
                "deletedOperations": len(deleted_op_ids),
                "transcriptDeleted": transcript_deleted,
                "rathDeleted": rath_deleted,
            },
        )
        return web.json_response({
            "ok": True,
            "conversationUuid": conv_uuid,
            "turnUuid": turn_uuid,
            "deletedRootTurns": deleted_roots,
            "deletedOperations": len(deleted_op_ids),
            "transcriptDeleted": transcript_deleted,
            "rathDeleted": rath_deleted,
        })

    async def handle_api_conversation_delete(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        conv_uuid = str(row.get("conversation_uuid") or "")
        internal_chat_id = int(row.get("internal_chat_id") or 0)
        if not conv_uuid or not internal_chat_id:
            return web.json_response({"ok": False, "error": "conversation_not_found"}, status=404)
        async with self.operation_locks.try_chat(
            internal_chat_id,
            "web_conversation_delete",
        ) as acquired:
            if not acquired:
                return web.json_response(
                    {"ok": False, "error": "conversation_delete_busy", "message": "会话正在执行其他操作，请稍后重试删除。"},
                    status=409,
                )
            return await self._handle_api_conversation_delete_locked(
                request,
                session=session,
                row=row,
                conv_uuid=conv_uuid,
                internal_chat_id=internal_chat_id,
            )

    async def _handle_api_conversation_delete_locked(
        self,
        request: web.Request,
        *,
        session: WebSession,
        row: dict[str, Any],
        conv_uuid: str,
        internal_chat_id: int,
    ) -> web.Response:
        approved = {}
        if 'cleanupToken' in request.query:
            approved = self._file_cleanup().resolve(
                int(session.chat_id), [conv_uuid], {conv_uuid: request.query['cleanupToken']}, consume=True)
            if approved is None:
                return web.json_response(EXPIRED, status=409)
        result = await self._delete_web_conversation_locked(
            owner_chat_id=int(session.chat_id),
            conv_uuid=conv_uuid,
            internal_chat_id=internal_chat_id,
            cleanup_files=approved.get(conv_uuid),
        )
        if not result.get("ok"):
            return web.json_response(result, status=409)
        await self.audit(
            "web.conversation.delete",
            actor="web",
            chat_id=session.chat_id,
            ip=request.remote or "",
            detail=result["auditDetail"],
        )
        return web.json_response({
            "ok": True,
            "conversationUuid": conv_uuid,
            "taskMemoriesDeleted": result["taskMemoriesDeleted"],
            **({'cleanup': result['cleanup']} if 'cleanup' in result else {}),
        })

    async def _delete_web_conversation_locked(
        self,
        *,
        owner_chat_id: int,
        conv_uuid: str,
        internal_chat_id: int,
        cleanup_files: dict | None = None,
    ) -> dict[str, Any]:
        """Stop what the conversation owns and delete it with every derived record.

        Shared by the user's delete and automatic cleanups. The caller holds the
        conversation's ``web_conversation_delete`` operation lock. When something is
        still busy nothing is deleted and the returned ``{"ok": False, ...}`` is
        the HTTP 409 body.
        """
        stopped_run = False
        if self.runs is not None:
            had_running_controller = self.runs.is_running(internal_chat_id)
            stopped_run = await self.runs.cancel_and_wait(internal_chat_id, timeout_s=2.0)
            if had_running_controller and (not stopped_run or self.runs.is_running(internal_chat_id)):
                return {"ok": False, "error": "conversation_delete_busy", "message": "会话仍在停止中，请稍后重试删除。"}
        stopped_tasks = 0
        if self.agents is not None:
            try:
                stopped_tasks = await self.agents.stop_all_for_chat(
                    internal_chat_id,
                    requested_by="web",
                    message="会话已删除",
                    timeout_s=2.0,
                    require_terminated=True,
                )
            except TimeoutError:
                return {"ok": False, "error": "conversation_delete_busy", "message": "后台 Agent 仍在停止中，请稍后重试删除。"}
        killed_processes = processes.kill_for_chat(internal_chat_id)
        if processes.active_for_chat(internal_chat_id):
            return {"ok": False, "error": "conversation_delete_busy", "message": "会话子进程仍在停止中，请稍后重试删除。"}
        steering.clear(internal_chat_id)

        live = self._web_live_streams.pop(conv_uuid, None)
        if live is not None:
            with contextlib.suppress(Exception):
                await live.publish({"type": "stopped", "reason": "会话已删除"})

        rath_deleted = {"tasks": 0, "events": 0, "artifacts": 0, "controls": 0, "taskMemories": 0}
        task_memory_deleted = 0
        plan = None
        async with self._web_operation_lock(conv_uuid), self.db.write_transaction(label="web-conversation-delete"):
            if cleanup_files:
                plan = await prepare_cleanup(
                    self.db, owner_chat_id, conv_uuid, cleanup_files, self._files_workspace())
            await self.db.conn.execute("DELETE FROM web_operation_messages WHERE conversation_uuid=?", (conv_uuid,))
            await self.db.conn.execute("DELETE FROM web_event_frames WHERE conversation_uuid=?", (conv_uuid,))
            await self.db.conn.execute("DELETE FROM web_operations WHERE conversation_uuid=?", (conv_uuid,))
            await self.db.conn.execute("DELETE FROM web_task_notifications WHERE conversation_uuid=?", (conv_uuid,))
            await self.db.conn.execute("UPDATE web_artifacts SET deleted_at=? WHERE conversation_uuid=? AND deleted_at=0", (now_ts(), conv_uuid))
            from app.context.lifecycle import delete_controller_windows
            await delete_controller_windows(self.db.conn, internal_chat_id)
            await self.db.conn.execute("DELETE FROM messages WHERE chat_id=?", (internal_chat_id,))
            await self.db.conn.execute("DELETE FROM model_calls WHERE chat_id=?", (internal_chat_id,))
            await self.db.conn.execute("DELETE FROM tool_calls WHERE chat_id=?", (internal_chat_id,))
            await self.db.conn.execute("DELETE FROM operations WHERE chat_id=?", (internal_chat_id,))
            await self.db.conn.execute("DELETE FROM summaries WHERE chat_id=?", (internal_chat_id,))
            await self.db.conn.execute("DELETE FROM controller_model_contexts WHERE chat_id=?", (internal_chat_id,))
            await self.db.conn.execute("DELETE FROM web_controller_context_snapshots WHERE chat_id=?", (internal_chat_id,))
            await self.db.conn.execute("DELETE FROM web_memory_reminders WHERE chat_id=?", (internal_chat_id,))
            rath_deleted = await self.agent_dao.delete_task_records_for_chat(internal_chat_id)
            task_memory_deleted = await TaskMemoryDAO(self.db).hard_delete_conversation(
                conv_uuid,
                conn=self.db.conn,
            )
            from app.work_items import WorkItemsDAO
            await WorkItemsDAO(self.db).hard_delete_conversation(conv_uuid, conn=self.db.conn)
            from app.notes import UserNotesDAO
            await UserNotesDAO(self.db).hard_delete_conversation(conv_uuid, conn=self.db.conn)
            await self.db.conn.execute("DELETE FROM rath_agent_sessions WHERE chat_id=?", (internal_chat_id,))
            await self.db.conn.execute("DELETE FROM sessions WHERE chat_id=?", (internal_chat_id,))
            from app.web_console.work_device import forget_default
            await forget_default(self.db.conn, owner_chat_id, conv_uuid)
            await self.db.conn.execute("DELETE FROM web_conversations WHERE conversation_uuid=?", (conv_uuid,))
            await self.db.conn.commit()

        self._web_stop_markers.pop(conv_uuid, None)
        self._web_stopped_task_uuids.pop(conv_uuid, None)
        self._web_task_notification_deferred.pop(conv_uuid, None)
        cleanup = {'cleanup': await cleanup_after_commit(plan)} if plan is not None else {}
        await self.interactions.cancel_conversation(conv_uuid)
        if getattr(self, "collab", None) is not None:
            with contextlib.suppress(Exception):
                await self.collab.on_conversation_stopped(conv_uuid)
            await self.collab_groups.forget_member(conv_uuid)
            await self.collab_groups.forget_lead(conv_uuid)
        return {
            "ok": True,
            "conversationUuid": conv_uuid,
            "taskMemoriesDeleted": task_memory_deleted,
            **cleanup,
            "auditDetail": {
                **cleanup,
                "conversationUuid": conv_uuid,
                "internalChatId": internal_chat_id,
                "stoppedRun": stopped_run,
                "stoppedTasks": stopped_tasks,
                "killedProcesses": killed_processes,
                "rathDeleted": rath_deleted,
                "taskMemoriesDeleted": task_memory_deleted,
            },
        }

    async def _conversation_run_config_public(
        self, owner_chat_id: int, conversation_uuid: str,
    ) -> dict[str, Any]:
        """Return one coherent, timeline-free snapshot of conversation run settings."""
        cur = await self.db.conn.execute(
            """
            SELECT conversations.*,
                   sessions.thinking_level AS run_thinking_level,
                   sessions.fast_mode AS run_fast_mode,
                   COALESCE(sessions.system_snapshot,'')<>'' AS prompt_frozen
            FROM web_conversations AS conversations
            LEFT JOIN sessions ON sessions.chat_id=conversations.internal_chat_id
            WHERE conversations.owner_chat_id=? AND conversations.conversation_uuid=?
            LIMIT 1
            """,
            (int(owner_chat_id), str(conversation_uuid or "")),
        )
        row = await cur.fetchone()
        if not row:
            raise web.HTTPNotFound(text="conversation_not_found")
        conversation = dict(row)
        model = (
            str(conversation.get("model") or "")
            or str(getattr(self.model_selection, "current", "") or "")
            or self.config.models.primary
        )
        thinking_levels = self._model_thinking_levels(model)
        thinking_level = normalize_think_level(str(conversation.get("run_thinking_level") or "")) or ""
        effective_thinking = (
            thinking_level
            if thinking_level and thinking_level in thinking_levels
            else (self._model_default_thinking_level(model) if thinking_levels else "off")
        )
        fast_requested = bool(int(conversation.get("run_fast_mode") or 0))
        fast_supported = self._model_supports_fast(model)
        model_meta = self.config.models.resolve(model)
        context_window = int(model_meta[1].context_window or 0) if model_meta else 0
        agent_runtime = resolve_agent_runtime_config(
            None,
            config=self.config,
            model_selection_current=str(getattr(self.model_selection, "current", "") or ""),
            conversation=conversation,
            main_model=model,
            main_fast_requested=fast_requested,
            main_think_level=effective_thinking,
        )
        return {
            "conversationUuid": str(conversation.get("conversation_uuid") or ""),
            "contextStrategy": normalize_strategy(conversation.get("context_strategy")),
            "imageOneTurn": image_one_turn.normalize(conversation.get("image_one_turn")),
            "promptTemplate": prompt_template.normalize(conversation.get("prompt_template")),
            "promptTemplateLocked": bool(conversation.get("prompt_frozen")),
            "promptTemplateMissing": await prompt_template.missing(self.db, conversation.get("prompt_template")),
            "manualCompactMinPercent": self.config.agent.manual_compact_min_percent,
            "model": model,
            "thinkingLevel": thinking_level,
            "effectiveThinkingLevel": effective_thinking or "off",
            "thinkingLevels": thinking_levels,
            "defaultThinkingLevel": self._model_default_thinking_level(model) if thinking_levels else "",
            "supportsThinking": bool(thinking_levels),
            "fastMode": bool(fast_requested and fast_supported),
            "fastRequested": fast_requested,
            "fastSupported": bool(fast_supported),
            "effectiveFastMode": bool(fast_requested and fast_supported),
            "agentRunConfig": agent_run_config_public(agent_runtime),
            "contextWindow": context_window,
            "rolloverTriggerTokens": self._model_rollover_trigger_tokens(model),
            "windowTriggerRatio": float(self.config.agent.compact_ratio or 0.7),
        }

    async def handle_api_conversation_model(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        internal_chat_id = int(row["internal_chat_id"])
        body = await self._json_body(request)
        if set(body) != {"model"}:
            return web.json_response({"ok": False, "error": "invalid_model_request"}, status=400)
        if not isinstance(body.get("model"), str):
            return web.json_response({"ok": False, "error": "invalid_model_type"}, status=400)
        model = body["model"].strip()
        if not model:
            return web.json_response({"ok": False, "error": "model_required"}, status=400)
        model_meta = self.config.models.resolve(model)
        if self.model_selection is None or model_meta is None:
            return web.json_response({"ok": False, "error": "model_not_found"}, status=404)
        messages = MessageDAO(self.db)
        # Share the acceptance lock with send/notification/handoff registration.
        # Neither the request's row nor its initial running state owns this decision.
        async with self.operation_locks.chat(internal_chat_id, "web_model"):
            row = await self._conversation_row(session.chat_id, str(row["conversation_uuid"]), require=True)
            current_model = str(row.get("model") or "") or getattr(self.model_selection, "current", "") or self.config.models.primary
            # Switching models starts at the new model's default level; Agents that
            # follow the main model drop their own level along with it.
            stored_thinking = normalize_think_level(await messages.get_thinking_level(internal_chat_id))
            next_thinking = self._model_default_thinking_level(model) if self._model_thinking_levels(model) else ""
            if model == current_model and stored_thinking:
                next_thinking = stored_thinking
            reset_agent_thinking = model != current_model and not str(row.get("agent_model") or "")
            next_fast = bool(await messages.get_fast_mode(internal_chat_id) and self._model_supports_fast(model))
            async with self.db.conn.transaction(label="web-conversation-model") as conn:
                # A previous runner may finish while preferences/the writer were
                # awaited. No new runner can register through the acceptance lock.
                running = bool(self.runs is not None and self.runs.is_running(internal_chat_id))
                if not running and model != current_model:
                    session_id = await messages.current_session_uuid(internal_chat_id)
                    private_state = await messages.load_controller_model_context(
                        internal_chat_id, conversation_uuid=str(row["conversation_uuid"]),
                        session_id=session_id, protocol=model_meta[0].protocol,
                        model=model_meta[1].id, model_label=model,
                    )
                    keep_private = (
                        private_state is not None
                        and all(isinstance(item, dict) for item in private_state["messages"])
                        and validate_model_context(private_state["messages"])
                    )
                    if not keep_private:
                        await conn.execute("DELETE FROM controller_model_contexts WHERE chat_id=?", (internal_chat_id,))
                        cur = await conn.execute(
                            "SELECT state_json FROM context_windows WHERE owner_key=?",
                            (f"controller:{internal_chat_id}:{session_id}",),
                        )
                        window = await cur.fetchone()
                        # A->(next B)->A has not left A. Even without a private
                        # chain, its independent window can still own A's usage.
                        window_model = json.loads(window["state_json"]).get("requestModelLabel") if window else None
                        if window_model != model:
                            await conn.execute("UPDATE context_windows SET usage_known=0,usage_tokens=0,route_fingerprint='',window_version=window_version+1 WHERE owner_kind='controller' AND owner_key LIKE ?", (f"controller:{internal_chat_id}:%",))
                # Active runs retain their native chain and may keep saving it.
                # The next actual model load rejects an incompatible identity.
                await conn.execute(
                    "UPDATE web_conversations SET model=?, updated_at=? WHERE conversation_uuid=? AND owner_chat_id=?",
                    (model, now_ts(), str(row["conversation_uuid"]), session.chat_id),
                )
                if reset_agent_thinking:
                    await conn.execute(
                        "UPDATE web_conversations SET agent_think_level='' WHERE conversation_uuid=? AND owner_chat_id=?",
                        (str(row["conversation_uuid"]), session.chat_id),
                    )
                await conn.execute(
                    "UPDATE sessions SET thinking_level=?, fast_mode=?, updated_at=? WHERE chat_id=?",
                    (next_thinking, 1 if next_fast else 0, now_ts(), internal_chat_id),
                )
        row["model"] = model
        run_config = await self._conversation_run_config_public(session.chat_id, str(row["conversation_uuid"]))
        await self.audit("web.conversation.model", actor="web", chat_id=session.chat_id, ip=request.remote or "", detail={"conversationUuid": row.get("conversation_uuid"), "model": model, "nextRun": running})
        return web.json_response({"ok": True, "model": model, "nextRun": running, "runConfig": run_config})

    async def handle_api_conversation_thinking(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        internal_chat_id = int(row["internal_chat_id"])
        body = await self._json_body(request)
        if set(body) != {"level"} or not isinstance(body.get("level"), str):
            return web.json_response({"ok": False, "error": "invalid_thinking_request"}, status=400)
        level = normalize_think_level(body["level"]) or ""
        running = bool(self.runs is not None and self.runs.is_running(internal_chat_id))
        model = str(row.get("model") or "") or getattr(self.model_selection, "current", "") or self.config.models.primary
        levels = self._model_thinking_levels(model)
        if level and level not in levels:
            return web.json_response({"ok": False, "error": "invalid_thinking_level"}, status=400)
        if not level and levels:
            level = self._model_default_thinking_level(model)
        async with self.db.conn.transaction(label="web-conversation-thinking") as conn:
            await conn.execute(
                "UPDATE sessions SET thinking_level=?, updated_at=? WHERE chat_id=?",
                (level, now_ts(), internal_chat_id),
            )
        run_config = await self._conversation_run_config_public(session.chat_id, str(row["conversation_uuid"]))
        await self.audit("web.conversation.thinking", actor="web", chat_id=session.chat_id, ip=request.remote or "", detail={"conversationUuid": row.get("conversation_uuid"), "level": level, "nextRun": running})
        return web.json_response({"ok": True, "level": level, "nextRun": running, "runConfig": run_config})

    async def handle_api_conversation_fast(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        internal_chat_id = int(row["internal_chat_id"])
        running = bool(self.runs is not None and self.runs.is_running(internal_chat_id))
        body = await self._json_body(request)
        if set(body) != {"enabled"} or not isinstance(body.get("enabled"), bool):
            return web.json_response({"ok": False, "error": "invalid_fast_request"}, status=400)
        enabled = body["enabled"]
        model = str(row.get("model") or "") or getattr(self.model_selection, "current", "") or self.config.models.primary
        if enabled and not self._model_supports_fast(model):
            return web.json_response({"ok": False, "error": "fast_not_supported"}, status=400)
        async with self.db.conn.transaction(label="web-conversation-fast") as conn:
            await conn.execute(
                "UPDATE sessions SET fast_mode=?, updated_at=? WHERE chat_id=?",
                (1 if enabled else 0, now_ts(), internal_chat_id),
            )
        run_config = await self._conversation_run_config_public(session.chat_id, str(row["conversation_uuid"]))
        await self.audit("web.conversation.fast", actor="web", chat_id=session.chat_id, ip=request.remote or "", detail={"conversationUuid": row.get("conversation_uuid"), "enabled": enabled, "nextRun": running})
        return web.json_response({"ok": True, "enabled": enabled, "effectiveFastMode": enabled and self._model_supports_fast(model), "nextRun": running, "runConfig": run_config})

    async def handle_api_conversation_agent_run_config(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        internal_chat_id = int(row["internal_chat_id"])
        running = bool(self.runs is not None and self.runs.is_running(internal_chat_id))
        body = await self._json_body(request)
        allowed = {"model", "thinkLevel", "thinkingLevel", "level", "fastMode", "fast", "enabled"}
        if not body or set(body) - allowed:
            return web.json_response({"ok": False, "error": "invalid_agent_run_config_field"}, status=400)
        think_keys = [key for key in ("thinkLevel", "thinkingLevel", "level") if key in body]
        fast_keys = [key for key in ("fastMode", "fast", "enabled") if key in body]
        if len(think_keys) > 1 or len(fast_keys) > 1:
            return web.json_response({"ok": False, "error": "duplicate_agent_run_config_field"}, status=400)
        if "model" in body and not isinstance(body.get("model"), str):
            return web.json_response({"ok": False, "error": "invalid_model_type"}, status=400)
        model = str(body.get("model") or "").strip()
        if "model" in body and model and self.config.models.resolve(model) is None:
            return web.json_response({"ok": False, "error": "model_not_found"}, status=404)

        think_raw = body.get(think_keys[0]) if think_keys else None
        if think_keys and not isinstance(think_raw, str):
            return web.json_response({"ok": False, "error": "invalid_thinking_type"}, status=400)
        think_level = ""
        if think_raw is not None and str(think_raw).strip():
            think_level = normalize_think_level(str(think_raw)) or ""
            if not think_level:
                return web.json_response({"ok": False, "error": "invalid_thinking_level"}, status=400)
            check_model = model or str(row.get("agent_model") or "") or str(row.get("model") or "") or getattr(self.model_selection, "current", "") or self.config.models.primary
            levels = self._model_thinking_levels(check_model)
            if think_level not in levels:
                return web.json_response({"ok": False, "error": "invalid_thinking_level"}, status=400)

        fast_raw = body.get(fast_keys[0]) if fast_keys else None
        if fast_keys and fast_raw is not None and not isinstance(fast_raw, bool):
            return web.json_response({"ok": False, "error": "invalid_fast_type"}, status=400)
        agent_fast_mode = int(row.get("agent_fast_mode") if row.get("agent_fast_mode") is not None else -1)
        if fast_keys:
            if fast_raw is None:
                agent_fast_mode = -1
            else:
                enabled = fast_raw
                check_model = model or str(row.get("agent_model") or "") or str(row.get("model") or "") or getattr(self.model_selection, "current", "") or self.config.models.primary
                if enabled and not self._model_supports_fast(check_model):
                    return web.json_response({"ok": False, "error": "fast_not_supported"}, status=400)
                agent_fast_mode = 1 if enabled else 0

        next_model = model if "model" in body else str(row.get("agent_model") or "")
        next_think = think_level if think_keys else str(row.get("agent_think_level") or "")
        # Explicit empty string clears conversation override and falls back.
        if "model" in body and not model:
            next_model = ""
        if think_keys and not str(think_raw or "").strip():
            next_think = ""
        main_model = str(row.get("model") or "") or getattr(self.model_selection, "current", "") or self.config.models.primary
        effective_agent_model = next_model or main_model
        if not think_keys and next_model != str(row.get("agent_model") or ""):
            # A newly chosen Agent model starts at its default level; following the main model follows its level too.
            next_think = self._model_default_thinking_level(next_model) if next_model and self._model_thinking_levels(next_model) else ""
        if not think_keys and next_think not in self._model_thinking_levels(effective_agent_model):
            next_think = ""
        if not fast_keys and agent_fast_mode == 1 and not self._model_supports_fast(effective_agent_model):
            agent_fast_mode = -1

        async with self.db.conn.transaction(label="web-conversation-agent-config-and-defaults") as conn:
            await conn.execute(
                """
                UPDATE web_conversations
                SET agent_model=?, agent_think_level=?, agent_fast_mode=?, updated_at=?
                WHERE conversation_uuid=? AND owner_chat_id=?
                """,
                (
                    next_model,
                    next_think,
                    int(agent_fast_mode),
                    now_ts(),
                    str(row["conversation_uuid"]),
                    session.chat_id,
                ),
            )
        row["agent_model"] = next_model
        row["agent_think_level"] = next_think
        row["agent_fast_mode"] = int(agent_fast_mode)

        run_config = await self._conversation_run_config_public(session.chat_id, str(row["conversation_uuid"]))
        payload = run_config["agentRunConfig"]
        await self.audit(
            "web.conversation.agent_run_config",
            actor="web",
            chat_id=session.chat_id,
            ip=request.remote or "",
            detail={"conversationUuid": row.get("conversation_uuid"), "agentRunConfig": payload, "nextRun": running},
        )
        return web.json_response({"ok": True, "agentRunConfig": payload, "nextRun": running, "runConfig": run_config})

    @staticmethod
    def _background_task_display_name(task: Any) -> str:
        snapshot = task.input.get("agentSnapshot") if isinstance(getattr(task, "input", None), dict) else {}
        short_id = str(getattr(task, "task_uuid", "") or "")[:8]
        base_name = str((snapshot or {}).get("name") or getattr(task, "current_agent_key", "") or "Agent").strip() or "Agent"
        return f"{base_name}-{short_id}" if short_id else base_name

    async def _submit_telegram_reply(self, row: dict[str, Any], text: str, *, submission_id: int) -> dict[str, Any]:
        return await self._start_or_steer_web_conversation(
            row, text, [], self._live_for(row), telegram_submission_id=submission_id,
        )

    async def _start_or_steer_web_conversation(self, row: dict[str, Any], text: str, media: list[InboundMedia], live: _WebLiveStream, *, telegram_submission_id: int = 0, reference_order: list[str] | None = None, page_context: dict[str, Any] | None = None,
                                               expected_work_device=...) -> dict[str, Any]:
        internal_chat_id = int(row["internal_chat_id"])
        # Serialize acceptance while preserving the existing steering behavior.
        async with self.operation_locks.chat_unless(internal_chat_id, "web_send", reject_operation="web_manual_compact") as acquired:
            if not acquired:
                return {"ok": False, "error": "busy", "message": "上下文压缩中，请稍后发送。"}
            current = await self._conversation_row(
                int(row["owner_chat_id"]), str(row["conversation_uuid"]), require=not bool(telegram_submission_id),
            )
            if telegram_submission_id:
                if (
                    not self.config.web.enabled
                    or getattr(getattr(self.config, "managed", None), "enabled", False)
                    or int(row["owner_chat_id"]) not in self.config.telegram.whitelist_ids
                    or not current
                    or int(current.get("archived_at") or 0)
                ):
                    return {"ok": False, "error": "conversation_unavailable"}
            # The WebSocket snapshot may predate a queued HTTP model save.
            row = current
            accepted = ...
            if expected_work_device is not ...:
                # Recheck after uploads and any intervening move, before publishing
                # the user bubble. Pass that very snapshot through acceptance.
                from app.web_console.work_device import freeze, matches_expected
                from app.instances.contracts import InstanceError
                try:
                    accepted = await freeze(self, row, internal_chat_id)
                except InstanceError as exc:
                    return {'ok': False, 'error': exc.error}
                if not matches_expected(accepted, expected_work_device):
                    return {'ok': False, 'error': 'work_device_changed'}
            return await self._start_or_steer_web_conversation_locked(
                row, text, media, live, telegram_submission_id=telegram_submission_id, reference_order=reference_order,
                page_context=page_context if int(current.get("assistant") or 0) else None, accepted_work_device=accepted,
            )

    async def _web_media_attachments_public(self, row: dict[str, Any], media: list[InboundMedia], *, turn_uuid: str = "", op_id: str = "") -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        conv_uuid = str(row.get("conversation_uuid") or "")
        for idx, item in enumerate(media or [], 1):
            file_name = item.file_name or f"attachment_{idx}"
            public: dict[str, Any] = {
                "id": str(uuid.uuid4()),
                "kind": item.kind,
                "fileName": file_name,
                "mimeType": item.mime_type or _guess_mime(file_name, ""),
                "sizeBytes": int(item.size or 0),
                "error": item.error or "",
                "skipped": bool(item.skipped),
            }
            if item.path and conv_uuid and not item.skipped:
                try:
                    artifact = None
                    if item.upload_type == "web_upload" and item.artifact_uuid:
                        cur = await self.db.conn.execute(
                            "SELECT * FROM web_artifacts WHERE artifact_uuid=? AND conversation_uuid=? AND owner_chat_id=? AND deleted_at=0",
                            (item.artifact_uuid, conv_uuid, int(row["owner_chat_id"])),
                        )
                        stored = await cur.fetchone()
                        artifact = self._web_artifact_public(dict(stored), conv_uuid) if stored else None
                        if stored and not stored["turn_uuid"]:
                            await self.db.conn.execute(
                                "UPDATE web_artifacts SET turn_uuid=?, op_id=? WHERE artifact_uuid=? AND turn_uuid=''",
                                (turn_uuid, op_id, item.artifact_uuid),
                            )
                            await self.db.conn.commit()
                    if artifact is None:
                        # A previous message may have been deleted after upload;
                        # an explicit resend must still get a live attachment URL.
                        artifact = await self._register_web_artifact_from_path(Path(item.path), conversation=row, turn_uuid=turn_uuid, op_id=op_id)
                except Exception:
                    artifact = None
                    log.exception("Web 上传附件注册 artifact 失败", 会话=conv_uuid, 文件=file_name)
                if artifact:
                    public.update({
                        "artifactUuid": artifact.get("artifactUuid") or "",
                        "contentUrl": artifact.get("contentUrl") or "",
                        "previewUrl": artifact.get("previewUrl") or artifact.get("contentUrl") or "",
                        "downloadUrl": artifact.get("downloadUrl") or "",
                        "inlinePreview": bool(artifact.get("inlinePreview")),
                    })
            out.append(public)
        return out

    async def _start_or_steer_web_conversation_locked(self, row: dict[str, Any], text: str, media: list[InboundMedia], live: _WebLiveStream, *, telegram_submission_id: int = 0, reference_order: list[str] | None = None, page_context: dict[str, Any] | None = None,
                                                      accepted_work_device=...) -> dict[str, Any]:
        if self._web_stopping:
            return {"ok": False, "error": "server_stopping"}
        internal_chat_id = int(row["internal_chat_id"])
        conv_uuid = str(row.get("conversation_uuid") or "")
        turn_uuid = str(uuid.uuid4())
        user_message_uuid = str(uuid.uuid5(uuid.NAMESPACE_URL, f"openbear:tg:{conv_uuid}:{telegram_submission_id}")) if telegram_submission_id else str(uuid.uuid4())
        source = "telegram" if telegram_submission_id else "web"
        input_metadata = {"source": "telegram", "telegramSubmissionId": telegram_submission_id} if telegram_submission_id else {}
        visible_user_text = (text or "").strip() or ("请根据我发送的附件内容回答。" if media else "")
        attachments_public: list[dict[str, Any]] = []
        active_background_tasks = []
        if self.agent_dao is not None:
            with contextlib.suppress(Exception):
                active_background_tasks = await self.agent_dao.active_tasks_for_chat(internal_chat_id, limit=100, controllable=True)
        active_background_tasks = [
            task_row for task_row in active_background_tasks
            if not conv_uuid or str(getattr(task_row, "parent_session_uuid", "") or "") == conv_uuid
        ]
        # Reconcile stale operations only when there is no unfinished Agent;
        # preserve existing task state for the controller's routing context.
        if not active_background_tasks:
            await self._reconcile_inactive_web_conversation_operations(row, source="conversation_send_reconcile")
        active_round = await self._web_active_round_info(conv_uuid, internal_chat_id)
        # Background tasks, notifications and durable operations can keep the
        # round open after its controller exits. Only a live controller can
        # consume steering; otherwise start one below with the existing task
        # context and leave earlier queued messages for it to adopt.
        try:
            reference_bundle_id, reference_manifest = await self._prepare_reference_bundle(row, text, f"msg:{user_message_uuid}", existing_keys=reference_order)
        except ReferenceError as exc:
            return {"ok": False, "error": exc.code, "referenceError": exc.public()}
        if reference_manifest:
            # Only reference destinations change. Publish/persist the effective
            # mode so history, copying and the model agree after source growth.
            text = effective_reference_text(text, reference_manifest)
            visible_user_text = effective_reference_text(visible_user_text, reference_manifest)
            input_metadata.update(referenceBundleId=reference_bundle_id, references=reference_manifest)
        if page_context and page_context.get("label"):
            input_metadata["pageContextLabel"] = page_context["label"]
        # While the main controller is alive (including its event-driven wait),
        # interruptions stay in the original root and wake that controller.
        # A detached/waiting Agent alone must not strand input in this queue.
        # Recheck after reference preparation, which may outlast the old runner.
        if self.runs is not None and self.runs.is_running(internal_chat_id):
            # Keep this runner across publishing/acceptance awaits. A later
            # registry lookup hides completed tasks and would miss the handoff.
            runner = getattr(self.runs, "task", lambda _chat_id: None)(internal_chat_id)
            root_turn_uuid = str(active_round.get("rootTurnUuid") or "").strip() or await self._latest_visible_root_turn_uuid(conv_uuid) or turn_uuid
            attachments_public = await self._web_media_attachments_public(row, media or [], turn_uuid=root_turn_uuid, op_id=f"msg:{user_message_uuid}")
            if telegram_submission_id:
                await self.web_task_telegram.enable_direct_reply(row, root_turn_uuid)
            # Composer interruptions always target the main controller.  The
            # model may then decide to call AgentMessage/AgentStop, but the Web
            # routing layer never interprets or forwards the user's text itself.
            await live.publish({
                "type": "queued",
                **input_metadata,
                "turnUuid": root_turn_uuid,
                "rootTurnUuid": root_turn_uuid,
                "messageUuid": user_message_uuid,
                "text": visible_user_text,
                **({"attachments": attachments_public} if attachments_public else {}),
                "status": "已追加到当前轮",
                "activeReasons": active_round.get("activeReasons") if isinstance(active_round.get("activeReasons"), list) else [],
            })
            from app.runtime.lifecycle import controller_session
            session = controller_session(self.db, internal_chat_id)
            if session:
                await session.accept_control(user_message_uuid, source_ref=f"input:{user_message_uuid}")
            item = steering.enqueue(
                internal_chat_id,
                text if (text or "").strip() else visible_user_text,
                **({"pageContext": page_context} if page_context else {}),
                visibleText=visible_user_text,
                turnUuid=root_turn_uuid,
                rootTurnUuid=root_turn_uuid,
                messageUuid=user_message_uuid,
                source=source,
                referenceBundleId=reference_bundle_id,
                references=reference_manifest,
                # Injected at the loop boundary as this message's model content, as a new turn's attachments are.
                media=[dataclasses.asdict(m) for m in media] if media else None,
                attachments=attachments_public or None,
            )
            # Wake the sleeping controller immediately. The message remains in
            # the steering queue and is consumed by the same Agent.run/root turn
            # at its safe boundary; it is never routed directly to a child Agent.
            wake_event = self._web_controller_wake_events.get(conv_uuid)
            if wake_event is not None:
                wake_event.set()
            if runner is not None:
                # add_done_callback also works if acceptance outlasted the runner.
                runner.add_done_callback(lambda finished: self._schedule_steering_handoff(row, finished))
            pending_items = steering.public_pending_items(internal_chat_id)
            await live.publish({
                "type": "pending_steering",
                "action": "snapshot",
                "items": pending_items,
                "addedItem": steering.public(item) if item else {},
                "rootTurnUuid": root_turn_uuid,
            })
            await self._touch_web_conversation(conv_uuid, current_status="已追加到当前轮")
            return {"ok": True, "queued": True, "pendingSteering": pending_items, "rootTurnUuid": root_turn_uuid, "activeRound": active_round}

        background_control_payload = await self._background_control_payload(active_background_tasks)

        if conv_uuid:
            webhooks = getattr(self, 'webhooks', None)
            if webhooks is not None:
                await webhooks.accept_human_conversation(int(row['owner_chat_id']), conv_uuid)
            self._web_stop_markers.pop(conv_uuid, None)
            self._web_stopped_task_uuids.pop(conv_uuid, None)
        attachments_public = await self._web_media_attachments_public(row, media or [], turn_uuid=turn_uuid, op_id=f"msg:{user_message_uuid}")
        renderer = _WebStreamRenderer(
            live=live,
            artifact_rewriter=self._web_assistant_artifact_rewriter(row, turn_uuid=turn_uuid),
        )
        starting_turns = self._web_starting_turns.setdefault(conv_uuid, set()) if conv_uuid else None
        if starting_turns is not None:
            starting_turns.add(turn_uuid)
        try:
            if telegram_submission_id:
                # Persist the return channel before starting any Agent side effect.
                await self.web_task_telegram.enable_direct_reply(row, turn_uuid)
            await live.publish({"type": "accepted", "chatId": internal_chat_id, "turnUuid": turn_uuid, "runUuid": turn_uuid, **input_metadata})
            await live.publish({
                "type": "user",
                **input_metadata,
                "turnUuid": turn_uuid,
                "messageUuid": user_message_uuid,
                "text": visible_user_text,
                "attachments": attachments_public,
            })
            if self._web_stopping:
                return {"ok": False, "error": "server_stopping"}
            task = asyncio.create_task(self._run_web_turn(
                internal_chat_id,
                text,
                renderer,
                media=media,
                conversation=row,
                background_control_payload=background_control_payload,
                root_turn_uuid=turn_uuid,
                user_op_id=f"msg:{user_message_uuid}",
                user_message_source=source,
                **({"reference_bundle_id": reference_bundle_id} if reference_bundle_id else {}),
                **({"page_context": page_context} if page_context else {}),
                **({"accepted_work_device": accepted_work_device} if accepted_work_device is not ... else {}),
            ))
            if self.runs is not None:
                self.runs.register(internal_chat_id, task)
        finally:
            if starting_turns is not None:
                starting_turns.discard(turn_uuid)
                if not starting_turns:
                    self._web_starting_turns.pop(conv_uuid, None)
        return {"ok": True, "queued": False, **({"rootTurnUuid": turn_uuid} if telegram_submission_id else {})}

    async def _background_control_payload(self, active_background_tasks: list[Any]) -> dict[str, Any] | None:
        background_control_payload: dict[str, Any] | None = None
        if active_background_tasks:
            background_tasks_payload = []
            for task_row in active_background_tasks:
                task_uuid = str(getattr(task_row, "task_uuid", "") or "")
                short_id = task_uuid[:8]
                task_payload = {
                    "taskUuid": task_uuid,
                    "taskShortId": short_id,
                    "displayName": self._background_task_display_name(task_row),
                    "title": getattr(task_row, "title", "") or "",
                    "status": getattr(task_row, "status", "") or "",
                    "currentStatus": agent_live_state.current_status(task_row),
                    "agentSessionUuid": getattr(task_row, "agent_session_uuid", "") or "",
                }
                coordinator = getattr(self.agents, "plan_coordinator", None) if self.agents is not None else None
                if coordinator is not None and task_uuid:
                    with contextlib.suppress(Exception):
                        plan_snapshot = await coordinator.snapshot(task_uuid)
                        plan_state = plan_snapshot.get("state") if isinstance(plan_snapshot.get("state"), dict) else {}
                        active_version = int(plan_state.get("active_plan_version") or 0)
                        pending_version = int(plan_state.get("pending_plan_version") or 0)
                        if active_version or pending_version:
                            task_payload["planRuntime"] = {
                                "phase": str(plan_state.get("phase") or ""),
                                "activePlanVersion": active_version,
                                "pendingPlanVersion": pending_version,
                                "currentStepId": str(plan_state.get("current_step_id") or ""),
                            }
                background_tasks_payload.append(task_payload)
            background_control_payload = {
                "activeBackgroundTasks": background_tasks_payload,
                "routing": (
                    "User interruption belongs to the main OpenBear conversation first. "
                    "Do not forward it blindly. Use Agent(action=message) or Agent(action=stop) only when the user clearly wants "
                    "to control a specific background task; if multiple tasks match ambiguously, ask a brief clarification."
                ),
            }
        return background_control_payload

    def _schedule_steering_handoff(self, row: dict[str, Any], finished: asyncio.Task[Any]) -> None:
        # Stop clears the queue; a failed turn leaves it for the user's next message.
        if finished.cancelled() or finished.exception() is not None or finished.result() is False or self._web_stopping:
            return
        task = asyncio.get_running_loop().create_task(
            self._resume_stranded_steering(row), name=f"web-steering-handoff-{str(row.get('conversation_uuid') or '')[:8]}",
        )
        self._web_steering_handoffs.add(task)
        task.add_done_callback(self._web_steering_handoffs.discard)

    async def _resume_stranded_steering(self, row: dict[str, Any]) -> None:
        """Start a turn for input queued after the finished runner's last steering boundary."""
        internal_chat_id = int(row["internal_chat_id"])
        conv_uuid = str(row.get("conversation_uuid") or "")
        # The send path holds this lock from its running check through enqueue.
        async with self.operation_locks.chat(internal_chat_id, "web_send"):
            items = steering.pending_items(internal_chat_id)
            if self._web_stopping or not items or self.runs is None or self.runs.is_running(internal_chat_id) or self._web_stop_markers.get(conv_uuid):
                return
            current = await self._conversation_row(int(row["owner_chat_id"]), conv_uuid)
            if current is None or str(current.get("status") or "") == "error":
                return
            turn_uuid = str(uuid.uuid4())
            first = items[0]
            rest = [{**item, "turnUuid": turn_uuid, "rootTurnUuid": turn_uuid} for item in items[1:]]
            active_background_tasks = []
            if self.agent_dao is not None:
                with contextlib.suppress(Exception):
                    active_background_tasks = await self.agent_dao.active_tasks_for_chat(internal_chat_id, limit=100, controllable=True)
            background_control_payload = await self._background_control_payload([
                task_row for task_row in active_background_tasks
                if str(getattr(task_row, "parent_session_uuid", "") or "") == conv_uuid
            ])
            message_uuid = str(first.get("messageUuid") or uuid.uuid4())
            source = "telegram" if first.get("source") == "telegram" else "web"
            source_metadata = {"source": "telegram"} if source == "telegram" else {}
            references = first.get("references") or []
            bundle_id = str(first.get("referenceBundleId") or "")
            live = self._live_for(current)
            await live.publish({"type": "pending_steering", "action": "snapshot", "items": [steering.public(item) for item in rest]})
            webhooks = getattr(self, 'webhooks', None)
            if webhooks is not None:
                await webhooks.accept_human_conversation(int(current['owner_chat_id']), conv_uuid)
            renderer = _WebStreamRenderer(
                live=live,
                artifact_rewriter=self._web_assistant_artifact_rewriter(current, turn_uuid=turn_uuid),
            )
            starting_turns = self._web_starting_turns.setdefault(conv_uuid, set())
            starting_turns.add(turn_uuid)
            try:
                if source == "telegram" and getattr(self, "web_task_telegram", None) is not None:
                    await self.web_task_telegram.enable_direct_reply(current, turn_uuid)
                await live.publish({"type": "accepted", "chatId": internal_chat_id, "turnUuid": turn_uuid, "runUuid": turn_uuid, **source_metadata})
                # Same message id: the queued bubble becomes this turn's input instead of a second copy.
                await live.publish({
                    "type": "user",
                    **source_metadata,
                    "turnUuid": turn_uuid,
                    "messageUuid": message_uuid,
                    "text": str(first.get("visibleText") or first.get("text") or ""),
                    **({"attachments": first["attachments"]} if first.get("attachments") else {}),
                    **({"references": references, "referenceBundleId": bundle_id} if references else {}),
                })
                if self._web_stopping:
                    return
                # No await between consuming input and registering its owner.
                # Cancellation during handoff preparation leaves the queue intact.
                steering.drain_items(internal_chat_id)
                for item in rest:
                    steering.enqueue(internal_chat_id, item)
                task = asyncio.create_task(self._run_web_turn(
                    internal_chat_id,
                    str(first.get("text") or ""),
                    renderer,
                    media=[InboundMedia(**m) for m in first.get("media") or []],
                    conversation=current,
                    background_control_payload=background_control_payload,
                    root_turn_uuid=turn_uuid,
                    user_op_id=f"msg:{message_uuid}",
                    user_message_source=source,
                    **({"reference_bundle_id": bundle_id} if bundle_id else {}),
                    **({"page_context": first["pageContext"]} if isinstance(first.get("pageContext"), dict) else {}),
                ))
                self.runs.register(internal_chat_id, task)
            finally:
                starting_turns.discard(turn_uuid)
                if not starting_turns:
                    self._web_starting_turns.pop(conv_uuid, None)

    async def handle_api_conversation_ws(self, request: web.Request) -> web.WebSocketResponse:
        session: WebSession = request[_WEB_SESSION_KEY]
        row = await self._conversation_from_request(request)
        live = self._live_for(row)
        ws = web.WebSocketResponse(heartbeat=25, max_msg_size=128 * 1024 * 1024)
        await ws.prepare(request)
        try:
            after_frame_seq = max(0, int(request.query.get("afterFrameSeq") or 0))
        except (TypeError, ValueError):
            after_frame_seq = 0
        incremental_bootstrap = str(request.query.get("bootstrap") or "").strip().lower() == "incremental"
        # Subscribe before reading the durable frame high-water. Anything already
        # committed is recovered from SQL; anything committed afterwards is in
        # this queue. Queue/SQL overlap is removed by frameSeq below.
        sub = live.subscribe()
        ws_id = str(uuid.uuid4())
        send_index = 0
        last_sent_frame_seq = after_frame_seq
        conv_uuid_for_log = str(row.get("conversation_uuid") or "")
        internal_chat_id_for_log = int(row.get("internal_chat_id") or 0)
        owner_chat_id_for_log = int(session.chat_id or 0)

        _log_web_ws_audit({
            "stage": "ws.open",
            "conversationUuid": conv_uuid_for_log,
            "chatId": internal_chat_id_for_log,
            "ownerChatId": owner_chat_id_for_log,
            "wsId": ws_id,
            "afterFrameSeq": after_frame_seq,
            "remote": str(request.remote or ""),
            "path": str(request.rel_url),
        })

        send_lock = asyncio.Lock()

        async def _send_json_unlocked(payload: dict[str, Any]) -> None:
            nonlocal send_index
            if ws.closed:
                raise PeerDisconnected("socket closed")
            send_index += 1
            frame_text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
            frame_type = str(payload.get("type") or "")
            frame = payload.get("frame") if isinstance(payload.get("frame"), dict) else None
            state = payload.get("state") if isinstance(payload.get("state"), dict) else None
            frame_seq_value = int((frame or {}).get("frameSeq") or ((state or {}).get("frameSeq") if isinstance(state, dict) else 0) or 0)
            turn_uuid = str((frame or {}).get("turnId") or (frame or {}).get("turnUuid") or "")
            op_id = str((frame or {}).get("opId") or "")
            op_type = str((frame or {}).get("opType") or "")
            op_action = str((frame or {}).get("action") or "")
            revision = int((frame or {}).get("revision") or 0)
            display_seq = int((frame or {}).get("displaySeq") or 0)
            audit_base = {
                "conversationUuid": conv_uuid_for_log,
                "chatId": internal_chat_id_for_log,
                "ownerChatId": owner_chat_id_for_log,
                "wsId": ws_id,
                "sendIndex": send_index,
                "frameType": frame_type,
                "eventType": "",
                "frameSeq": frame_seq_value,
                "turnUuid": turn_uuid,
                "eventUuid": "",
                "opId": op_id,
                "opType": op_type,
                "action": op_action,
                "revision": revision,
                "displaySeq": display_seq,
                "byteLength": len(frame_text.encode("utf-8")),
                "sha256": hashlib.sha256(frame_text.encode("utf-8")).hexdigest(),
                "payload": payload,
                "frameText": frame_text,
            }
            _log_web_ws_audit({"stage": "ws.send.attempt", **audit_base})
            try:
                await send_text(ws, frame_text)
            except Exception as exc:
                _log_web_ws_audit({"stage": "ws.send.error", **audit_base, "error": repr(exc)})
                raise
            _log_web_ws_audit({"stage": "ws.send.ok", **audit_base})
            _log_web_frontend_event({
                "stage": "ws.send",
                "conversationUuid": conv_uuid_for_log,
                "chatId": internal_chat_id_for_log,
                "ownerChatId": owner_chat_id_for_log,
                "wsId": ws_id,
                "sendIndex": send_index,
                "frameType": frame_type,
                "eventType": "",
                "frameSeq": frame_seq_value,
                "turnUuid": turn_uuid,
                "eventUuid": "",
                "opId": op_id,
                "opType": op_type,
                "action": op_action,
                "revision": revision,
                "displaySeq": display_seq,
                "payload": payload,
            })

        async def _send_json(payload: dict[str, Any]) -> None:
            async with send_lock:
                await _send_json_unlocked(payload)

        async def _send_frame_once(frame: dict[str, Any]) -> bool:
            nonlocal last_sent_frame_seq
            async with send_lock:
                frame_seq = int(frame.get("frameSeq") or 0)
                if frame_seq > 0 and frame_seq <= last_sent_frame_seq:
                    return False
                await _send_json_unlocked({"type": "frame", "frame": frame})
                if frame_seq > 0:
                    last_sent_frame_seq = frame_seq
                return True

        async def _writer() -> None:
            try:
                while not ws.closed:
                    # The handshake only authenticates once. Recheck an idle
                    # subscription as well as every outgoing frame so a revoked
                    # cookie cannot continue reading the live conversation.
                    try:
                        # wait_for can lose a concurrent cancellation when its
                        # child finishes on Python 3.11. Keep this wait inline.
                        async with asyncio.timeout(20):
                            event = await sub.get()
                    except TimeoutError:
                        event = None
                    if await self.session_from_request(request) is None:
                        await ws.close(code=1008, message=b"session expired")
                        return
                    if event is None:
                        continue
                    if event.get("_webLiveStreamControl") == "overflow":
                        _log_web_ws_audit({
                            "stage": "ws.queue_overflow",
                            "conversationUuid": conv_uuid_for_log,
                            "chatId": internal_chat_id_for_log,
                            "ownerChatId": owner_chat_id_for_log,
                            "wsId": ws_id,
                            "sendCount": send_index,
                        })
                        # 1013 tells the browser this connection cannot keep up.
                        # ConsoleView reconnects with its last applied frameSeq;
                        # the initial state snapshot then restores every skipped op.
                        await ws.close(code=1013, message=b"subscriber queue overflow; reconnect")
                        return
                    event_type = str(event.get("type") or "")
                    if event_type == "task_memory.changed":
                        public_event = task_memory_changed_public_event(event)
                        if public_event is not None:
                            await _send_json(public_event)
                    elif event_type == "work_items.changed":
                        await _send_json({"type": event_type, "conversationUuid": str(event.get("conversationUuid") or ""),
                                          "numbers": [str(n) for n in event.get("numbers") or []][:100],
                                          "action": str(event.get("action") or "")[:40]})
                    elif event_type == "message_visibility.changed":
                        await _send_json({"type": event_type, "visibility": event.get("visibility")})
                    elif event_type == "collab_requests":
                        await _send_json({"type": event_type, "conversationUuid": event.get("conversationUuid") or ""})
                    elif event_type == "web_confirmation":
                        await _send_json({
                            "type": "web_confirmation",
                            "action": event.get("action") or "",
                            "confirmationId": event.get("confirmationId") or "",
                            "confirmations": event.get("confirmation") if isinstance(event.get("confirmation"), list) else [],
                        })
                    elif event_type == "pending_steering":
                        await _send_json({
                            "type": "pending_steering",
                            "action": event.get("action") or "snapshot",
                            "items": event.get("items") if isinstance(event.get("items"), list) else [],
                            "itemIds": event.get("itemIds") if isinstance(event.get("itemIds"), list) else [],
                            "addedItem": event.get("addedItem") if isinstance(event.get("addedItem"), dict) else {},
                        })
                    elif event_type == "prompt_suggestions":
                        await _send_json({
                            "type": "prompt_suggestions",
                            "turnUuid": event.get("turnUuid") or "",
                            "items": event.get("items") if isinstance(event.get("items"), list) else [],
                        })
                    frames = event.get("_webFrames") if isinstance(event.get("_webFrames"), list) else []
                    for frame in frames:
                        if isinstance(frame, dict):
                            await _send_frame_once(frame)
                    live_ops = event.get("_webLive") if isinstance(event.get("_webLive"), list) else []
                    if live_ops:
                        await _send_json({"type": "live", "ops": live_ops})
            except asyncio.CancelledError:
                raise
            except PeerDisconnected:
                await ws.close()
            except Exception:
                log.exception("WebSocket event writer failed", 会话=row.get("conversation_uuid"))
                # An open receiver with a dead writer silently loses every later
                # durable frame. Force cursor-based reconnect instead.
                with contextlib.suppress(Exception):
                    await ws.close(code=1011, message=b"event writer failed; reconnect")

        async def _send_incremental_bootstrap() -> None:
            nonlocal last_sent_frame_seq
            cur = await self.db.conn.execute(
                "SELECT COALESCE(MAX(frame_seq), 0) AS frame_seq FROM web_event_frames WHERE conversation_uuid=?",
                (conv_uuid_for_log,),
            )
            high_row = await cur.fetchone()
            bootstrap_high_water = int(high_row["frame_seq"] or 0) if high_row else 0
            cursor = last_sent_frame_seq
            if cursor > bootstrap_high_water:
                await _send_json({
                    "type": "resync_required",
                    "afterFrameSeq": cursor,
                    "frameSeq": bootstrap_high_water,
                    "resetOperations": True,
                })
                last_sent_frame_seq = bootstrap_high_water
                return
            while cursor < bootstrap_high_water:
                frames = await self._web_frames(
                    conv_uuid_for_log,
                    after_frame_seq=cursor,
                    up_to_frame_seq=bootstrap_high_water,
                    limit=1000,
                )
                if not frames:
                    # A reconnect cursor can outlive the retained frame window.
                    # Ask the new client for a bounded operation snapshot rather
                    # than advancing the cursor across an unobservable gap.
                    await _send_json({
                        "type": "resync_required",
                        "afterFrameSeq": cursor,
                        "frameSeq": bootstrap_high_water,
                    })
                    last_sent_frame_seq = bootstrap_high_water
                    return
                first_seq = int(frames[0].get("frameSeq") or 0)
                if first_seq > cursor + 1:
                    await _send_json({
                        "type": "resync_required",
                        "afterFrameSeq": cursor,
                        "frameSeq": bootstrap_high_water,
                    })
                    last_sent_frame_seq = bootstrap_high_water
                    return
                for frame in frames:
                    await _send_frame_once(frame)
                next_cursor = int(frames[-1].get("frameSeq") or cursor)
                if next_cursor <= cursor:
                    break
                cursor = next_cursor

        async def _send_live_snapshot(*, requested: bool = False) -> None:
            # Taken under the operation lock: no live update is half-applied.
            async with self._web_operation_lock(conv_uuid_for_log):
                ops = [entry.snapshot() for entry in self._live_operation_store().pending(conv_uuid_for_log)]
            if ops or requested:
                await _send_json({"type": "live_snapshot", "ops": ops})

        writer: asyncio.Task[Any] | None = None
        try:
            if incremental_bootstrap:
                # New clients already own the HTTP state snapshot. Send only the
                # durable gap and small non-frame interaction snapshots; never
                # repeat state or the unrelated conversation list.
                await _send_incremental_bootstrap()
                await _send_json({
                    "type": "bootstrap",
                    "messageVisibility": await visibility_snapshot(self.db, conv_uuid_for_log),
                    "frameSeq": last_sent_frame_seq,
                    "pendingConfirmations": self._pending_web_confirmations(conv_uuid_for_log),
                    "pendingSteering": steering.public_pending_items(internal_chat_id_for_log),
                    "promptSuggestions": self._prompt_suggestions_public(
                        await self._conversation_row(owner_chat_id_for_log, conv_uuid_for_log)
                    ),
                })
            else:
                # Legacy clients retain the original full-state bootstrap.
                state_payload = await self._chat_payload(int(row["internal_chat_id"]), row)
                # A suffix delete can legitimately lower this conversation's
                # durable frame high-water. The full state replaces all prior
                # client facts, so its cursor is authoritative even when lower
                # than the reconnect query's stale afterFrameSeq.
                last_sent_frame_seq = int(state_payload.get("frameSeq") or 0)
                await _send_json({"type": "state", "state": state_payload, "conversations": await self._list_web_conversations(session.chat_id, limit=100)})
            # Live updates missed while disconnected are not in the frame log.
            await _send_live_snapshot()
            writer = asyncio.create_task(_writer())
            async for msg in ws:
                if msg.type == web.WSMsgType.TEXT:
                    # A still-open socket is a command channel, not just a
                    # subscriber. Revocation must precede send/stop/refresh.
                    if await self.session_from_request(request) is None:
                        await ws.close(code=1008, message=b"session expired")
                        break
                    try:
                        data = json.loads(msg.data or "{}")
                    except Exception:
                        await _send_json({"type": "error", "error": "bad_json"})
                        continue
                    if not isinstance(data, dict):
                        await _send_json({"type": "error", "error": "bad_json"})
                        continue
                    kind = str(data.get("type") or "")
                    if kind == "ping":
                        await _send_json({"type": "pong", "ts": now_ts()})
                    elif kind == "live_resync":
                        await _send_live_snapshot(requested=True)
                    elif kind == "page_host":
                        # The page assistant panel answers this conversation's Page tool requests.
                        if data.get("on") is False:
                            self.page_bridge.detach(conv_uuid_for_log, ws_id)
                        else:
                            self.page_bridge.attach(conv_uuid_for_log, ws_id, _send_json)
                    elif kind == "page_result":
                        self.page_bridge.resolve(conv_uuid_for_log, str(data.get("requestId") or ""), data.get("result"))
                    elif kind == "refresh":
                        # A refresh replaces the browser's operation snapshot.
                        # Hold the WS send boundary across materialization and
                        # transmission so a newer live frame cannot overtake it.
                        async with send_lock:
                            row = await self._conversation_row(session.chat_id, str(row["conversation_uuid"]), require=True)  # type: ignore[assignment]
                            state = await self._chat_payload(int(row["internal_chat_id"]), row)
                            conversations = await self._list_web_conversations(session.chat_id, limit=100)
                            await _send_json_unlocked({"type": "state", "state": state, "conversations": conversations})
                    elif kind == "stop":
                        result = await self._stop_web_conversation(row, message="已停止")
                        if result.get("ok"):
                            await _send_json({"type": "stopped", **result})
                        else:
                            await _send_json({"type": "error", "error": result.get("error") or "stop_failed"})
                    elif kind == "send":
                        # The WebSocket owns its initial row snapshot for its whole
                        # lifetime. Refresh here so a model/configuration change made
                        # through HTTP before this send is applied to the new run.
                        request_id = str(data.get("requestId") or "").strip()[:128]
                        row = await self._conversation_row(session.chat_id, str(row["conversation_uuid"]), require=True)  # type: ignore[assignment]
                        text = str(data.get("text") or "").strip()
                        files = data.get("files") if isinstance(data.get("files"), list) else []
                        try:
                            media = await self._resolve_http_uploads(files, conversation=row) if files else []
                        except web.HTTPException as exc:
                            await _send_json({"type": "error", "error": json.loads(exc.text)["error"], "requestId": request_id})
                            continue
                        if not text and not media:
                            await _send_json({"type": "error", "error": "empty_text", "requestId": request_id})
                            continue
                        reference_order = data.get("referenceOrder")
                        reference_kwargs = {"reference_order": [key for key in reference_order if isinstance(key, str)]} if isinstance(reference_order, list) else {}
                        snapshot = assistant_context.normalize(data.get("pageContext"), visible_chars=self.config.assistant.context_chars)
                        if snapshot:
                            reference_kwargs["page_context"] = snapshot
                        if 'expectedWorkDevice' in data:
                            reference_kwargs['expected_work_device'] = data['expectedWorkDevice']
                        result = await self._start_or_steer_web_conversation(row, text, media, live, **reference_kwargs)
                        if not result.get("ok"):
                            await _send_json({"type": "error", "error": result.get("error") or "send_failed", "requestId": request_id, **({"referenceError": result["referenceError"]} if result.get("referenceError") else {})})
                        else:
                            await _send_json({"type": "ack", "requestId": request_id, **result})
                    else:
                        await _send_json({"type": "error", "error": "unknown_command"})
                elif msg.type == web.WSMsgType.ERROR:
                    log.warning("WebSocket closed with error", 错误=str(ws.exception()))
                    break
        except PeerDisconnected:
            # Includes disconnects during the initial state/gap, before there
            # is a receiver or writer task. Other bootstrap failures propagate.
            pass
        finally:
            _log_web_ws_audit({
                "stage": "ws.close",
                "conversationUuid": conv_uuid_for_log,
                "chatId": internal_chat_id_for_log,
                "ownerChatId": owner_chat_id_for_log,
                "wsId": ws_id,
                "sendCount": send_index,
                "closed": bool(ws.closed),
                "closeCode": getattr(ws, "close_code", None),
                "exception": repr(ws.exception()) if ws.exception() else "",
            })
            self.page_bridge.detach(conv_uuid_for_log, ws_id)
            live.unsubscribe(sub)
            if writer is not None:
                writer.cancel()
                with contextlib.suppress(Exception, asyncio.CancelledError):
                    await writer
        return ws

__all__ = [name for name in globals() if not name.startswith("__")]
