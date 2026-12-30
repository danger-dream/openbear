"""Lazy, arbitrarily-deep Web conversation organization tree.

The tree is intentionally separate from runtime chat ids and timeline payloads.  Its
list/status endpoints only return organization metadata; folder property bodies are
read only by the dedicated properties endpoint.
"""
from __future__ import annotations

import asyncio
import json
import time
import uuid
from collections.abc import Awaitable, Callable
from contextlib import AsyncExitStack
from typing import Any

from aiohttp import web

from app.assistant import conversations as assistant_conversations
from app.db.engine import now_ts
from app.context import prompt_template
from app.context.prompt_policy import folder_policy, policy, read_json, snapshot_key, write_json
from app.web_console.prompt_policy import folder_policy_key
from app.tools import processes
from app.web_console.activity import activity_fields
from app.web_console.core import _WEB_SESSION_KEY, WebSession

_TREE_PAGE_SIZE = 50
_TREE_ORDER_STEP = 1024.0
_TEMPORARY_PROPERTIES_ID = "__temporary"
_FOLDER_RUN_FIELDS = frozenset({
    "mainModel", "mainThinkingLevel", "mainFastMode",
    "agentModel", "agentThinkLevel", "agentFastMode", "contextStrategy", "imageOneTurn", "promptTemplate",
})


class WebAdminConversationTreeMixin:
    async def _tree_folder_owned(self, owner_chat_id: int, folder_uuid: str) -> bool:
        folder_id = str(folder_uuid or "").strip()
        if not folder_id:
            return True
        cur = await self.db.conn.execute(
            "SELECT 1 FROM web_conversation_folders WHERE owner_chat_id=? AND folder_uuid=? LIMIT 1",
            (int(owner_chat_id), folder_id),
        )
        return await cur.fetchone() is not None

    async def _tree_folders(
        self,
        owner_chat_id: int,
        *,
        include_properties: bool = False,
    ) -> dict[str, dict[str, Any]]:
        columns = "*" if include_properties else """
            id, folder_uuid, owner_chat_id, parent_uuid, name, pinned_at,
            display_order, created_at, updated_at, hide_from_recent,
            CASE WHEN TRIM(COALESCE(workspace_dir,''))<>'' THEN 1 ELSE 0 END AS has_local_workspace,
            CASE WHEN TRIM(COALESCE(prompt_markdown,''))<>'' THEN 1 ELSE 0 END AS has_local_prompt
        """
        cur = await self.db.conn.execute(
            f"""SELECT {columns}
                FROM web_conversation_folders WHERE owner_chat_id=?""",
            (int(owner_chat_id),),
        )
        return {str(row["folder_uuid"]): dict(row) for row in await cur.fetchall()}

    async def _tree_temporary_properties(self, owner_chat_id: int) -> dict[str, Any]:
        cur = await self.db.conn.execute(
            "SELECT * FROM web_temporary_conversation_properties WHERE owner_chat_id=?",
            (int(owner_chat_id),),
        )
        row = await cur.fetchone()
        return {
            "folder_uuid": _TEMPORARY_PROPERTIES_ID, "parent_uuid": "", "name": "临时会话",
            "workspace_dir": "", "prompt_markdown": "", "run_defaults_json": "{}",
            **(dict(row) if row else {}),
        }

    async def _tree_context_folders(self, owner_chat_id: int) -> dict[str, dict[str, Any]]:
        # Only context/property resolution sees this virtual node. Organization
        # APIs must never expose it as a real folder or a move/create target.
        folders = await self._tree_folders(owner_chat_id, include_properties=True)
        folders[_TEMPORARY_PROPERTIES_ID] = await self._tree_temporary_properties(owner_chat_id)
        prefix = f'folder_prompt_policy:{int(owner_chat_id)}:'
        cur = await self.db.conn.execute('SELECT key,value FROM app_state WHERE key LIKE ?', (prefix + '%',))
        for item in await cur.fetchall():
            folder_id = item['key'][len(prefix):]
            if folder_id in folders:
                folders[folder_id]['prompt_policy'] = json.loads(item['value'])
        return folders

    @staticmethod
    def _tree_folder_path(folder_uuid: str, folders: dict[str, dict[str, Any]]) -> list[str]:
        path: list[str] = []
        current = str(folder_uuid or "")
        seen: set[str] = set()
        while current:
            if current in seen or current not in folders:
                break
            seen.add(current)
            path.append(current)
            current = str(folders[current].get("parent_uuid") or "")
        path.reverse()
        return path

    @classmethod
    def _tree_folder_path_text(cls, folder_uuid: str, folders: dict[str, dict[str, Any]]) -> str:
        return " / ".join(str(folders[item].get("name") or "") for item in cls._tree_folder_path(folder_uuid, folders))

    @classmethod
    def _tree_effective_from_map(
        cls,
        folder_uuid: str,
        folders: dict[str, dict[str, Any]],
        default_workspace: str,
    ) -> tuple[str, str, str, str]:
        workspace = ""
        prompt = ""
        workspace_source = ""
        prompt_source = ""
        # An unfiled conversation uses the temporary group's context, but a
        # real root folder stops at its empty parent and never inherits it.
        current = str(folder_uuid or _TEMPORARY_PROPERTIES_ID)
        seen: set[str] = set()
        while current:
            if current in seen or current not in folders:
                break
            seen.add(current)
            row = folders[current]
            if not workspace and str(row.get("workspace_dir") or "").strip():
                workspace = str(row.get("workspace_dir") or "").strip()
                workspace_source = current
            if not prompt and str(row.get("prompt_markdown") or "").strip():
                prompt = str(row.get("prompt_markdown") or "")
                prompt_source = current
            if workspace and prompt:
                break
            current = str(row.get("parent_uuid") or "")
        return workspace or str(default_workspace or ""), prompt, workspace_source, prompt_source

    async def _tree_effective_folder_values(self, owner_chat_id: int, folder_uuid: str) -> tuple[str, str]:
        folders = await self._tree_context_folders(owner_chat_id)
        workspace, prompt, _workspace_source, _prompt_source = self._tree_effective_from_map(
            folder_uuid,
            folders,
            str(getattr(self, "workspace_dir", "") or ""),
        )
        return workspace, prompt

    @staticmethod
    def _tree_local_run_defaults(row: dict[str, Any]) -> dict[str, Any]:
        try:
            values = json.loads(str(row.get("run_defaults_json") or "{}"))
        except (TypeError, ValueError):
            return {}
        return {key: value for key, value in values.items() if key in _FOLDER_RUN_FIELDS} if isinstance(values, dict) else {}

    @classmethod
    def _tree_effective_run_defaults_from_map(
        cls, folder_uuid: str, folders: dict[str, dict[str, Any]],
    ) -> tuple[dict[str, Any], dict[str, dict[str, str]]]:
        values: dict[str, Any] = {}
        sources: dict[str, dict[str, str]] = {}
        # Walk from the nearest node. Presence, not truthiness, determines an
        # override: False disables Fast; empty strings/null can mean Agent follow.
        for folder_id in reversed(cls._tree_folder_path(folder_uuid, folders)):
            for key, value in cls._tree_local_run_defaults(folders[folder_id]).items():
                if key not in values:
                    values[key] = value
                    sources[key] = {"folderId": folder_id, "path": cls._tree_folder_path_text(folder_id, folders)}
        return values, sources

    async def _tree_run_default_folders(self, owner_chat_id: int) -> dict[str, dict[str, Any]]:
        # New-conversation defaults must not fetch all folder prompt bodies.
        cur = await self.db.conn.execute(
            "SELECT folder_uuid,parent_uuid,name,run_defaults_json FROM web_conversation_folders WHERE owner_chat_id=?",
            (int(owner_chat_id),),
        )
        return {str(row["folder_uuid"]): dict(row) for row in await cur.fetchall()}

    async def _tree_folder_run_defaults(self, owner_chat_id: int, folder_uuid: str) -> dict[str, Any]:
        if folder_uuid == assistant_conversations.FOLDER:
            return assistant_conversations.run_defaults(self.config)
        if not folder_uuid:
            return self._tree_local_run_defaults(await self._tree_temporary_properties(owner_chat_id))
        folders = await self._tree_run_default_folders(owner_chat_id)
        if folder_uuid not in folders:
            raise web.HTTPNotFound(text="folder_not_found")
        effective, _sources = self._tree_effective_run_defaults_from_map(folder_uuid, folders)
        return effective

    async def _tree_run_property_payload(self, owner: int, folder_id: str, body: dict[str, Any]) -> tuple[str, str, dict[str, Any] | None, Any]:
        temporary = folder_id == _TEMPORARY_PROPERTIES_ID
        binding = ...  # Omitted differs from an explicit reset to inherited.
        if temporary and "workspaceDir" in body:
            raise web.HTTPBadRequest(text="temporary_workspace_not_supported")
        if 'workDevice' in body:
            from app.web_console.work_device import folder_binding
            if 'workspaceDir' in body:
                raise web.HTTPBadRequest(text='conflicting_work_directories')
            binding = await folder_binding(self, owner, folder_id, body['workDevice'])
            # Keep the legacy controller workspace (including prompt/snapshot impact)
            # in sync for controller paths only. A remote path is never a local path.
            if not binding or not binding.server_id:
                body['workspaceDir'] = binding.cwd if binding else ''
        if "runDefaults" not in body and "workspaceDir" in body and "workDevice" not in body and not temporary:
            workspace, prompt = self._tree_property_values(body)
            return workspace, prompt, None, binding  # Preserve new settings for legacy clients.
        folders = await self._tree_context_folders(owner)
        row = folders.get(folder_id)
        if row is None:
            raise web.HTTPNotFound(text="folder_not_found")
        workspace, prompt = self._tree_property_values({
            "workspaceDir": row.get("workspace_dir", ""), "promptMarkdown": row.get("prompt_markdown", ""), **body,
        })
        if "runDefaults" not in body:
            return workspace, prompt, None, binding
        raw = body["runDefaults"]
        if not isinstance(raw, dict) or set(raw) - _FOLDER_RUN_FIELDS:
            raise web.HTTPBadRequest(text="invalid_folder_run_defaults")
        if not raw:
            return workspace, prompt, {}, binding
        inherited, _sources = self._tree_effective_run_defaults_from_map(str(row.get("parent_uuid") or ""), folders)
        base = self._apply_folder_run_defaults(self._web_system_run_defaults(), inherited)
        updates, error = self._validate_web_defaults_patch(raw, base)
        if not error and "promptTemplate" in raw:
            code = await prompt_template.selectable_error(self.db, prompt_template.normalize(raw["promptTemplate"]))
            error = (code, 400) if code else None
        if error:
            code, status = error
            raise (web.HTTPNotFound if status == 404 else web.HTTPBadRequest)(
                text=json.dumps({"ok": False, "error": code}), content_type="application/json",
            )
        normalized = self._normalize_web_run_defaults({**self._web_defaults_storage(base), **(updates or {})})
        # Validation may adjust dependent fields, but only explicit local keys
        # belong in storage. Do not accidentally freeze inherited defaults.
        return workspace, prompt, {key: normalized[key] for key in raw}, binding

    @staticmethod
    def _tree_descendants(folder_uuid: str, folders: dict[str, dict[str, Any]]) -> set[str]:
        wanted = {str(folder_uuid or "")}
        changed = True
        while changed:
            changed = False
            for item, row in folders.items():
                if item not in wanted and str(row.get("parent_uuid") or "") in wanted:
                    wanted.add(item)
                    changed = True
        wanted.discard("")
        return wanted

    def _invalidate_tree_status(self, owner_chat_id: int = 0) -> None:
        """Detach in-flight reuse after an authoritative local mutation."""
        tasks = getattr(self, "_tree_status_tasks", None)
        if tasks is None:
            return
        owner = int(owner_chat_id or 0)
        if owner:
            tasks.pop(owner, None)
        else:
            tasks.clear()

    async def _tree_ensure_interaction_projection(self, owner_chat_id: int) -> None:
        """Backfill legacy recency and reconcile Cron-owned rows once per owner."""
        owner = int(owner_chat_id)
        ready = getattr(self, "_tree_projection_ready", None)
        if ready is None:
            self._tree_projection_ready = ready = set()
        if owner in ready:
            return
        tasks = getattr(self, "_tree_projection_tasks", None)
        if tasks is None:
            self._tree_projection_tasks = tasks = {}
        task = tasks.get(owner)
        if task is None:
            async def backfill() -> None:
                async with self.db.conn.transaction(label="conversation-tree-interaction-projection") as conn:
                    # Older Cron messages were stored as ordinary
                    # user/reply rows. Recompute only this derived timestamp; keep
                    # message originals and any genuine later human interaction intact.
                    # Archived rows are included: every restore path must surface
                    # an already corrected value.
                    await conn.execute(
                        """UPDATE web_conversations SET last_interaction_at_ms=NULL
                           WHERE owner_chat_id=?
                             AND last_interaction_at_ms>0 AND (EXISTS (
                                 SELECT 1 FROM cron_runs cr
                                 WHERE cr.conversation_uuid=web_conversations.conversation_uuid
                             ) OR origin_kind IN ('deployment','maintenance'))""", (owner,),
                    )
                    # Controller-started deployment/maintenance turns; the table
                    # exists only on a controller with instance management.
                    has_instances = await (await conn.execute(
                        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='instance_operations'")).fetchone()
                    instance_filter = """
                          AND NOT EXISTS (
                              SELECT 1 FROM instance_operations io WHERE io.conversation_uuid=o.conversation_uuid
                                AND io.root=COALESCE(NULLIF(o.run_root_turn_uuid,''),o.turn_uuid)
                                AND (o.op_type='assistant_message' OR o.op_id='msg:'||io.id)
                          )
""" if has_instances else ""
                    cur = await conn.execute(
                        """
                        SELECT o.conversation_uuid,
                               MAX(CASE WHEN o.op_type='user_message' THEN o.created_at_ms ELSE
                                   COALESCE(NULLIF(CAST(json_extract(o.payload_json,'$.terminalAtMs') AS INTEGER),0),
                                            o.created_at_ms)
                               END) AS value
                        FROM web_conversations c JOIN web_operations o ON o.conversation_uuid=c.conversation_uuid
                        WHERE c.owner_chat_id=?
                          AND c.last_interaction_at_ms IS NULL
                          AND o.op_type IN ('user_message','assistant_message')
                          AND COALESCE(o.internal,0)=0
                          AND COALESCE(json_extract(o.payload_json,'$.internal'),0)=0
                          AND COALESCE(json_extract(o.payload_json,'$.hidden'),0)=0
                          AND COALESCE(json_extract(o.payload_json,'$.eventTriggered'),0)=0
                          AND NOT EXISTS (
                              SELECT 1 FROM cron_runs cr WHERE cr.conversation_uuid=o.conversation_uuid
                                AND cr.root_turn_uuid=COALESCE(NULLIF(o.run_root_turn_uuid,''),o.turn_uuid)
                                AND (o.op_type='assistant_message' OR o.op_id='msg:'||cr.run_id)
                          )
{instance_filter}                          AND ((o.op_type='user_message' AND
                                (LENGTH(TRIM(COALESCE(json_extract(o.payload_json,'$.text'),'')))>0
                                 OR COALESCE(json_array_length(o.payload_json,'$.attachments'),0)>0))
                               OR (o.op_type='assistant_message' AND o.lifecycle='terminal' AND o.status='completed'
                                   AND COALESCE(json_extract(o.payload_json,'$.error'),0)=0
                                   AND LENGTH(TRIM(COALESCE(json_extract(o.payload_json,'$.text'),'')))>0))
                        GROUP BY o.conversation_uuid
                        """.replace("{instance_filter}", instance_filter),
                        (owner,),
                    )
                    interaction_values = [(int(row["value"] or 0), str(row["conversation_uuid"])) for row in await cur.fetchall()]
                    cur = await conn.execute(
                        """
                        SELECT c.conversation_uuid,MAX(m.created_at) AS value
                        FROM web_conversations c LEFT JOIN messages m
                          ON m.chat_id=c.internal_chat_id AND COALESCE(m.task_uuid,'')=''
                         AND (m.role='user' OR (m.role='assistant' AND TRIM(COALESCE(m.content,''))<>''))
                        WHERE c.owner_chat_id=? AND COALESCE(c.archived_at,0)=0
                          AND c.last_conversation_at IS NULL
                        GROUP BY c.conversation_uuid
                        """,
                        (owner,),
                    )
                    message_values = [(int(row["value"] or 0), str(row["conversation_uuid"])) for row in await cur.fetchall()]
                    await conn.execute(
                        """UPDATE web_conversations SET last_interaction_at_ms=0
                           WHERE owner_chat_id=? AND last_interaction_at_ms IS NULL""",
                        (owner,),
                    )
                    if interaction_values:
                        await conn.executemany(
                            "UPDATE web_conversations SET last_interaction_at_ms=? WHERE conversation_uuid=?",
                            interaction_values,
                        )
                    if message_values:
                        await conn.executemany(
                            "UPDATE web_conversations SET last_conversation_at=? WHERE conversation_uuid=? AND last_conversation_at IS NULL",
                            message_values,
                        )
                ready.add(owner)

            task = asyncio.create_task(backfill(), name=f"tree-interaction-projection:{owner}")
            tasks[owner] = task
        try:
            await asyncio.shield(task)
        finally:
            if task.done() and tasks.get(owner) is task:
                tasks.pop(owner, None)

    async def _tree_active_operation_facts(self, conversation_uuids: list[str]) -> dict[str, dict[str, int]]:
        ids = [str(value) for value in conversation_uuids if str(value)]
        if not ids:
            return {}
        cur = await self.db.conn.execute(
            f"""
            SELECT conversation_uuid,COUNT(*) AS active_count,
                   SUM(CASE WHEN lifecycle='paused' THEN 1 ELSE 0 END) AS paused_count,
                   SUM(CASE WHEN op_type='user_interaction' AND lifecycle='active' THEN 1 ELSE 0 END) AS pending_interaction_count,
                   MAX(CASE WHEN op_type IN ('run','agent','user_interaction') THEN created_at_ms ELSE 0 END) AS active_started_at_ms
            FROM web_operations
            WHERE conversation_uuid IN ({','.join('?' for _ in ids)})
              AND op_type!='notice' AND lifecycle IN ('active','paused','waiting_control')
            GROUP BY conversation_uuid
            """,
            tuple(ids),
        )
        return {
            str(row["conversation_uuid"]): {
                "activeCount": int(row["active_count"] or 0),
                "pausedCount": int(row["paused_count"] or 0),
                "pendingInteractionCount": int(row["pending_interaction_count"] or 0),
                "activeStartedAtMs": int(row["active_started_at_ms"] or 0),
            }
            for row in await cur.fetchall()
        }

    async def _tree_running_state(self, owner_chat_id: int) -> dict[str, Any]:
        """Single-flight concurrent bootstrap/WS work without retaining stale state."""
        owner = int(owner_chat_id)
        tasks = getattr(self, "_tree_status_tasks", None)
        if tasks is None:
            self._tree_status_tasks = tasks = {}
        task = tasks.get(owner)
        if task is None:
            task = asyncio.create_task(self._tree_running_state_uncached(owner), name=f"tree-status:{owner}")
            tasks[owner] = task
        try:
            return await asyncio.shield(task)
        finally:
            if task.done() and tasks.get(owner) is task:
                tasks.pop(owner, None)

    async def _tree_running_state_uncached(self, owner_chat_id: int) -> dict[str, Any]:
        """Return runtime truth and recent interaction metadata, never message bodies."""
        await self._tree_ensure_interaction_projection(owner_chat_id)
        cur = await self.db.conn.execute(
            """
            SELECT conversation_uuid, internal_chat_id, folder_uuid, title, pinned_at,
                   display_order, created_at, updated_at, status, current_status, last_error,
                   activity_version, activity_read_version, activity_result_json, origin_kind,
                   last_interaction_at_ms, assistant, assistant_scope
            FROM web_conversations
            WHERE owner_chat_id=? AND COALESCE(archived_at,0)=0
            """,
            (int(owner_chat_id),),
        )
        rows = [dict(row) for row in await cur.fetchall()]
        # Recency counts only human interaction, whatever created the
        # conversation; automatic run turns never set last_interaction_at_ms.
        # The one-time legacy backfill above preserves the exact historical
        # definition; steady-state selection is now an indexed fifteen-row lookup.
        cur = await self.db.conn.execute(
            """
            WITH RECURSIVE hidden(folder_uuid) AS (
                SELECT folder_uuid FROM web_conversation_folders
                WHERE owner_chat_id=? AND hide_from_recent=1
                UNION
                SELECT f.folder_uuid FROM web_conversation_folders f
                JOIN hidden h ON f.parent_uuid=h.folder_uuid WHERE f.owner_chat_id=?
            )
            SELECT conversation_uuid,last_interaction_at_ms
            FROM web_conversations
            WHERE owner_chat_id=? AND COALESCE(archived_at,0)=0 AND COALESCE(assistant,0)=0
              AND COALESCE(folder_uuid,'') NOT IN (SELECT folder_uuid FROM hidden)
              AND last_interaction_at_ms>0
            ORDER BY last_interaction_at_ms DESC,conversation_uuid ASC
            LIMIT 15
            """,
            (int(owner_chat_id), int(owner_chat_id), int(owner_chat_id)),
        )
        recent_times = {
            str(row["conversation_uuid"]): int(row["last_interaction_at_ms"])
            for row in await cur.fetchall()
        }
        uuids = [str(row.get("conversation_uuid") or "") for row in rows]
        operation_facts = await self._tree_active_operation_facts(uuids)
        repaired = False
        for row in rows:
            conv_uuid = str(row.get("conversation_uuid") or "")
            if str(row.get("status") or "idle") in {"running", "stopping", "error"} or conv_uuid in operation_facts:
                reconciled = await self._reconcile_inactive_web_conversation_operations(
                    row, source="conversation_tree_status_reconcile"
                )
                if reconciled:
                    repaired = True
                    cur = await self.db.conn.execute(
                        "SELECT activity_version,activity_read_version,activity_result_json,status,current_status,last_error FROM web_conversations WHERE conversation_uuid=?",
                        (conv_uuid,),
                    )
                    fresh = await cur.fetchone()
                    if fresh is not None:
                        row.update(dict(fresh))
        if repaired:
            operation_facts = await self._tree_active_operation_facts(uuids)
        # Use canonical live requests, not tool names or browser-local cards.
        # Only navigation metadata is exposed here, never titles/questions/answers.
        pending_interactions: dict[str, list[dict[str, Any]]] = {}
        if uuids:
            cur = await self.db.conn.execute(
                f"""SELECT conversation_uuid, interaction_id, expires_at_ms,
                           json_extract(payload_json, '$.action') AS action,
                           json_extract(payload_json, '$.sourceTool') AS source_tool
                    FROM user_interactions
                    WHERE owner_chat_id=? AND status='pending' AND expires_at_ms>?
                      AND conversation_uuid IN ({','.join('?' for _ in uuids)})
                    ORDER BY expires_at_ms, created_at_ms, interaction_id""",
                (int(owner_chat_id), int(time.time() * 1000), *uuids),
            )
            for pending in await cur.fetchall():
                pending_interactions.setdefault(str(pending["conversation_uuid"]), []).append({
                    "interactionId": str(pending["interaction_id"]),
                    "action": str(pending["action"] or "confirm"),
                    "sourceTool": str(pending["source_tool"] or "UserInteraction"),
                    "expiresAtMs": int(pending["expires_at_ms"]),
                })

        rath_counts: dict[int, int] = {}
        rath_waiting: dict[int, int] = {}
        rath_started: dict[int, int] = {}
        if rows:
            chat_ids = [int(row.get("internal_chat_id") or 0) for row in rows]
            placeholders = ",".join("?" for _ in chat_ids)
            cur = await self.db.conn.execute(
                f"""
                SELECT chat_id, COUNT(*) AS active_count,
                       SUM(CASE WHEN status='paused' THEN 1 ELSE 0 END) AS waiting_count,
                       MAX(started_at) AS started_at
                FROM rath_tasks
                WHERE chat_id IN ({placeholders})
                  AND COALESCE(status,'') IN ('queued','running','pausing','paused','resuming','stopping','needs_openbear_control')
                GROUP BY chat_id
                """,
                tuple(chat_ids),
            )
            task_rows = await cur.fetchall()
            rath_counts = {int(row["chat_id"]): int(row["active_count"] or 0) for row in task_rows}
            rath_waiting = {int(row["chat_id"]): int(row["waiting_count"] or 0) for row in task_rows}
            rath_started = {int(row["chat_id"]): int(row["started_at"] or 0) * 1000 for row in task_rows}
        process_chat_ids = {
            int(getattr(proc, "chat_id", 0) or 0)
            for proc in processes.active()
        }
        running_items: list[dict[str, Any]] = []
        activity_items: list[dict[str, Any]] = []
        recent_items: dict[str, dict[str, Any]] = {}
        folder_counts: dict[str, int] = {}
        direct_conversation_counts: dict[str, int] = {}
        folders = await self._tree_folders(owner_chat_id)
        hidden_folders = {folder_id for folder_id in folders if any(
            folders[parent].get("hide_from_recent") for parent in self._tree_folder_path(folder_id, folders)
        )}
        hidden_conversation_ids = [str(row["conversation_uuid"]) for row in rows if str(row.get("folder_uuid") or "") in hidden_folders]
        member_uuids = {str(r["conversation_uuid"]) for r in await (await self.db.conn.execute("SELECT conversation_uuid FROM collab_members")).fetchall()}
        for row in rows:
            folder_id = str(row.get("folder_uuid") or "")
            if str(row.get("conversation_uuid") or "") not in member_uuids and not int(row.get("assistant") or 0):
                direct_conversation_counts[folder_id] = direct_conversation_counts.get(folder_id, 0) + 1
            conv_uuid = str(row.get("conversation_uuid") or "")
            chat_id = int(row.get("internal_chat_id") or 0)
            facts = operation_facts.get(conv_uuid) or {}
            pending = pending_interactions.get(conv_uuid, [])
            live = self._web_live_streams.get(conv_uuid)
            live_snapshot = live.snapshot() if live is not None else {}
            running = bool(
                self._web_starting_turns.get(conv_uuid)
                or live_snapshot.get("running")
                or (self.runs is not None and self.runs.is_running(chat_id))
                or chat_id in process_chat_ids
                or int(facts.get("activeCount") or 0) > 0
                or rath_counts.get(chat_id, 0) > 0
                or bool(pending)
            )
            activity = activity_fields(row)
            if not running and not activity["activityUnread"] and conv_uuid not in recent_times:
                continue
            # An Agent waiting for controller adjudication belongs to the
            # controller, not the user; it stays running, never waiting.
            needs_attention = bool(
                pending or int(facts.get("pendingInteractionCount") or 0)
                or int(facts.get("pausedCount") or 0) or rath_waiting.get(chat_id, 0)
            )
            folder_path = self._tree_folder_path(str(row.get("folder_uuid") or ""), folders)
            current = str(live_snapshot.get("currentStatus") or row.get("current_status") or ("运行中" if running or activity["activityUnread"] else "就绪"))
            if rath_counts.get(chat_id, 0) and not live_snapshot.get("running"):
                current = "Agent 后台执行中"
            item = {
                **activity,
                "activityPending": pending,
                "activityState": ("waiting" if needs_attention else "running") if running else str(activity["activityResult"].get("status") or ("completed" if activity["activityUnread"] else "idle")),
                "activityAtMs": (int(facts.get("activeStartedAtMs") or 0) or rath_started.get(chat_id, 0) or int(row.get("created_at") or 0) * 1000) if running else int(activity["activityResult"].get("atMs") or 0),
                "path": assistant_conversations.GROUP_LABEL if int(row.get("assistant") or 0) else (
                    self._tree_folder_path_text(str(row.get("folder_uuid") or ""), folders) or "临时会话"),
                "assistant": bool(int(row.get("assistant") or 0)),
                **({"assistantScope": assistant_conversations.scope_of(row)} if int(row.get("assistant") or 0) else {}),
                "kind": "conversation",
                "id": conv_uuid,
                "conversationUuid": conv_uuid,
                "folderId": str(row.get("folder_uuid") or ""),
                "parentId": str(row.get("folder_uuid") or ""),
                # Root-to-leaf folder IDs, so the tree can summarize collapsed, unloaded ancestors.
                "folderPath": folder_path,
                "hiddenFromRecent": folder_id in hidden_folders,
                "title": str(row.get("title") or "新会话"),
                "origin": str(row.get("origin_kind") or "user"),
                "pinned": int(row.get("pinned_at") or 0) > 0,
                "pinnedAt": int(row.get("pinned_at") or 0),
                "displayOrder": float(row["display_order"]) if row.get("display_order") is not None else None,
                "createdAt": int(row.get("created_at") or 0),
                "archived": False,
                "running": running,
                "currentStatus": current,
            }
            if conv_uuid in recent_times:
                recent_items[conv_uuid] = {**item, "lastInteractionAtMs": recent_times[conv_uuid]}
            # Automatic conversations stay out of recent navigation until the
            # user participates; runtime and pending-action views still keep them.
            background_run = str(row.get("origin_kind") or "user") != "user" and not int(row.get("last_interaction_at_ms") or 0)
            if (running or activity["activityUnread"]) and not background_run:
                activity_items.append(item)
            if not running:
                continue
            running_items.append(item)
            for ancestor in folder_path:
                folder_counts[ancestor] = folder_counts.get(ancestor, 0) + 1
        collab_groups = await self.collab_groups.tree_for_owner(int(owner_chat_id)) if getattr(self, "collab_groups", None) is not None else {}
        running_ids = {item["conversationUuid"] for item in running_items}
        for groups in collab_groups.values():
            for group in groups:
                group["runningCount"] = sum(1 for m in group["members"] if not m["removed"] and m["conversationUuid"] in running_ids)
                group["memberCount"] = sum(1 for m in group["members"] if not m["removed"])
        return {
            "items": running_items,
            "activityItems": activity_items,
            "hiddenConversationIds": hidden_conversation_ids,
            "recentItems": [recent_items[key] for key in recent_times if key in recent_items],
            "folderRunningCounts": folder_counts,
            "folderConversationCounts": self._tree_subtree_counts(direct_conversation_counts, folders),
            "collabGroups": collab_groups,
            "revision": int(time.time() * 1000),
        }

    async def handle_api_assistant_conversations(self, request: web.Request) -> web.Response:
        """The page assistant's tasks, newest first, with run and unread state; with scope, also that scope's latest."""
        owner = int(request[_WEB_SESSION_KEY].chat_id)
        scope = str(request.query.get("scope") or "")
        cur = await self.db.conn.execute(
            """SELECT conversation_uuid, title, created_at, last_interaction_at_ms, activity_version,
                      activity_read_version, activity_result_json, assistant_scope
               FROM web_conversations WHERE owner_chat_id=? AND assistant=1 AND COALESCE(archived_at,0)=0
               ORDER BY MAX(COALESCE(last_interaction_at_ms,0), COALESCE(created_at,0)*1000) DESC, id DESC LIMIT 40""",
            (owner,),
        )
        rows = [dict(row) for row in await cur.fetchall()]
        running = {item["conversationUuid"]: item for item in (await self._tree_running_state(owner)).get("items", [])}
        items = [{
            **activity_fields(row),
            "conversationUuid": row["conversation_uuid"],
            "title": str(row.get("title") or "新对话"),
            "assistantScope": assistant_conversations.scope_of(row),
            "running": row["conversation_uuid"] in running,
            "activityState": str((running.get(row["conversation_uuid"]) or {}).get("activityState") or ""),
            "atMs": max(int(row.get("last_interaction_at_ms") or 0), int(row.get("created_at") or 0) * 1000),
        } for row in rows]
        latest = await assistant_conversations.latest_in_scope(self.db, owner, scope) if scope else ""
        return web.json_response({"ok": True, "items": items, "latest": latest})

    async def handle_api_conversation_activity_read(self, request: web.Request) -> web.Response:
        owner = int(request[_WEB_SESSION_KEY].chat_id)
        body = await self._json_body(request)
        items = body.get("items")
        if not isinstance(items, list) or not items or len(items) > 5000:
            return web.json_response({"ok": False, "error": "invalid_read_items"}, status=400)
        wanted: dict[str, int] = {}
        for item in items:
            if not isinstance(item, dict):
                return web.json_response({"ok": False, "error": "invalid_read_items"}, status=400)
            uuid_value, version = item.get("conversationUuid"), item.get("version")
            if not isinstance(uuid_value, str) or not uuid_value.strip() or type(version) is not int or version < 1:
                return web.json_response({"ok": False, "error": "invalid_read_version"}, status=400)
            wanted[uuid_value] = max(wanted.get(uuid_value, 0), version)
        receipts = []
        # Validate the whole batch before updating anything. A stale view may read
        # version N, never the newer N+1 that finished during its HTTP request.
        async with self.db.web_operation_transaction() as conn:
            for conv_uuid, version in wanted.items():
                cur = await conn.execute(
                    "SELECT activity_version FROM web_conversations WHERE owner_chat_id=? AND conversation_uuid=?",
                    (owner, conv_uuid),
                )
                row = await cur.fetchone()
                if row is None:
                    return web.json_response({"ok": False, "error": "conversation_not_found"}, status=404)
                if version > int(row["activity_version"] or 0):
                    return web.json_response({"ok": False, "error": "unseen_activity_version"}, status=409)
            for conv_uuid, version in wanted.items():
                await conn.execute(
                    "UPDATE web_conversations SET activity_read_version=MAX(activity_read_version,?) WHERE owner_chat_id=? AND conversation_uuid=?",
                    (version, owner, conv_uuid),
                )
                cur = await conn.execute(
                    "SELECT activity_read_version FROM web_conversations WHERE conversation_uuid=?", (conv_uuid,),
                )
                row = await cur.fetchone()
                receipts.append({"conversationUuid": conv_uuid, "activityReadVersion": int(row["activity_read_version"])})
        self._invalidate_tree_status(owner)
        return web.json_response({"ok": True, "items": receipts})

    @classmethod
    def _tree_subtree_counts(cls, direct_counts: dict[str, int], folders: dict[str, dict[str, Any]]) -> dict[str, int]:
        """Count each conversation once in its folder and every ancestor, including unloaded folders."""
        totals = {folder_id: int(direct_counts.get(folder_id, 0)) for folder_id in folders}
        # The empty key remains the temporary node, never the sum of all roots.
        totals[""] = int(direct_counts.get("", 0))
        for folder_id, count in direct_counts.items():
            if not count:
                continue
            for ancestor in cls._tree_folder_path(folder_id, folders)[:-1]:
                totals[ancestor] += count
        return totals

    async def _tree_counts(self, owner_chat_id: int, folders: dict[str, dict[str, Any]]) -> tuple[dict[str, int], dict[str, int], dict[str, int]]:
        direct_folders: dict[str, int] = {}
        for row in folders.values():
            parent = str(row.get("parent_uuid") or "")
            direct_folders[parent] = direct_folders.get(parent, 0) + 1
        cur = await self.db.conn.execute(
            """
            SELECT folder_uuid,
                   SUM(CASE WHEN COALESCE(archived_at,0)=0 THEN 1 ELSE 0 END) AS active_count,
                   SUM(CASE WHEN COALESCE(archived_at,0)>0 THEN 1 ELSE 0 END) AS archived_count
            FROM web_conversations WHERE owner_chat_id=? AND COALESCE(assistant,0)=0
              AND conversation_uuid NOT IN (SELECT conversation_uuid FROM collab_members WHERE status='active')
            GROUP BY folder_uuid
            """,
            (int(owner_chat_id),),
        )
        active: dict[str, int] = {}
        archived: dict[str, int] = {}
        for row in await cur.fetchall():
            folder_id = str(row["folder_uuid"] or "")
            active[folder_id] = int(row["active_count"] or 0)
            archived[folder_id] = int(row["archived_count"] or 0)
        return direct_folders, self._tree_subtree_counts(active, folders), archived

    def _tree_folder_json(
        self,
        row: dict[str, Any],
        folders: dict[str, dict[str, Any]],
        direct_folders: dict[str, int],
        active_counts: dict[str, int],
        archived_counts: dict[str, int],
        running_counts: dict[str, int],
    ) -> dict[str, Any]:
        folder_id = str(row.get("folder_uuid") or "")
        return {
            "kind": "folder",
            "id": folder_id,
            "folderId": folder_id,
            "parentId": str(row.get("parent_uuid") or ""),
            "name": str(row.get("name") or "未命名目录"),
            "path": self._tree_folder_path_text(folder_id, folders),
            "pinned": int(row.get("pinned_at") or 0) > 0,
            "pinnedAt": int(row.get("pinned_at") or 0),
            "displayOrder": float(row["display_order"]) if row.get("display_order") is not None else None,
            "createdAt": int(row.get("created_at") or 0),
            "updatedAt": int(row.get("updated_at") or 0),
            "childFolderCount": int(direct_folders.get(folder_id, 0)),
            "conversationCount": int(active_counts.get(folder_id, 0)),
            "archivedConversationCount": int(archived_counts.get(folder_id, 0)),
            "runningDescendantCount": int(running_counts.get(folder_id, 0)),
            "hasLocalWorkspace": bool(int(row.get("has_local_workspace") or 0)) if "has_local_workspace" in row else bool(str(row.get("workspace_dir") or "").strip()),
            "hasLocalPrompt": bool(int(row.get("has_local_prompt") or 0)) if "has_local_prompt" in row else bool(str(row.get("prompt_markdown") or "").strip()),
        }

    def _tree_conversation_json(
        self,
        row: dict[str, Any],
        folders: dict[str, dict[str, Any]],
        running_lookup: dict[str, dict[str, Any]],
    ) -> dict[str, Any]:
        conv_uuid = str(row.get("conversation_uuid") or "")
        running = running_lookup.get(conv_uuid) or {}
        assistant = bool(int(row.get("assistant") or 0))
        return {
            **activity_fields(row),
            "assistant": assistant,
            **({"assistantScope": assistant_conversations.scope_of(row)} if assistant else {}),
            "activityState": str(running.get("activityState") or ""),
            "activityPending": list(running.get("activityPending") or []),
            "kind": "conversation",
            "id": conv_uuid,
            "conversationUuid": conv_uuid,
            "folderId": str(row.get("folder_uuid") or ""),
            "parentId": str(row.get("folder_uuid") or ""),
            "title": str(row.get("title") or "新会话"),
            "origin": str(row.get("origin_kind") or "user"),
            "pinned": int(row.get("pinned_at") or 0) > 0,
            "pinnedAt": int(row.get("pinned_at") or 0),
            "displayOrder": float(row["display_order"]) if row.get("display_order") is not None else None,
            "archived": int(row.get("archived_at") or 0) > 0,
            "archivedAt": int(row.get("archived_at") or 0),
            "createdAt": int(row.get("created_at") or 0),
            "lastConversationAt": int(row.get("last_conversation_at") or 0),
            "running": bool(running),
            "status": "running" if running else "idle",
            "currentStatus": str(running.get("currentStatus") or row.get("current_status") or "就绪"),
            "path": assistant_conversations.GROUP_LABEL if assistant else (
                self._tree_folder_path_text(str(row.get("folder_uuid") or ""), folders) or "临时会话"),
        }

    async def _tree_direct_folder_nodes(
        self,
        owner_chat_id: int,
        parent_uuid: str = "",
        *,
        folders: dict[str, dict[str, Any]] | None = None,
        status: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        folder_map = folders if folders is not None else await self._tree_folders(owner_chat_id)
        direct, active, archived = await self._tree_counts(owner_chat_id, folder_map)
        running_state = status if status is not None else await self._tree_running_state(owner_chat_id)
        running_counts = dict(running_state.get("folderRunningCounts") or {})
        rows = [row for row in folder_map.values() if str(row.get("parent_uuid") or "") == str(parent_uuid or "")]
        rows.sort(key=lambda row: (
            0 if int(row.get("pinned_at") or 0) > 0 else 1,
            1 if row.get("display_order") is None else 0,
            float(row.get("display_order") or 0),
            -int(row.get("created_at") or 0),
            -int(row.get("id") or 0),
        ))
        return [self._tree_folder_json(row, folder_map, direct, active, archived, running_counts) for row in rows]

    async def _tree_folder_items_for_path(
        self,
        owner_chat_id: int,
        folder_path: list[str],
        *,
        folders: dict[str, dict[str, Any]] | None = None,
        status: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        if not folder_path:
            return []
        folder_map = folders if folders is not None else await self._tree_folders(owner_chat_id)
        running_state = status if status is not None else await self._tree_running_state(owner_chat_id)
        direct, active, archived = await self._tree_counts(owner_chat_id, folder_map)
        running_counts = dict(running_state.get("folderRunningCounts") or {})
        return [
            self._tree_folder_json(folder_map[folder_id], folder_map, direct, active, archived, running_counts)
            for folder_id in folder_path
            if folder_id in folder_map
        ]

    async def _tree_locate_conversation(
        self,
        owner_chat_id: int,
        conversation_uuid: str,
        *,
        folders: dict[str, dict[str, Any]] | None = None,
        status: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        conv_uuid = str(conversation_uuid or "").strip()
        if not conv_uuid:
            return None
        cur = await self.db.conn.execute(
            """
            SELECT wc.*,COALESCE(wc.last_conversation_at,0) AS last_conversation_at
            FROM web_conversations wc
            WHERE wc.owner_chat_id=? AND wc.conversation_uuid=? LIMIT 1
            """,
            (int(owner_chat_id), conv_uuid),
        )
        row = await cur.fetchone()
        if row is None:
            return None
        folder_map = folders if folders is not None else await self._tree_folders(owner_chat_id)
        # Locate is an organization endpoint. Runtime truth is overlaid by the
        # global status channel; bootstrap explicitly passes its shared snapshot.
        running_state = status if status is not None else {"items": [], "folderRunningCounts": {}}
        lookup = {str(item["conversationUuid"]): item for item in running_state.get("items") or []}
        item = self._tree_conversation_json(dict(row), folder_map, lookup)
        folder_path = self._tree_folder_path(str(row["folder_uuid"] or ""), folder_map)
        folder_items = await self._tree_folder_items_for_path(
            owner_chat_id, folder_path, folders=folder_map, status=running_state
        )
        return {"item": item, "folderPath": folder_path, "folderItems": folder_items}

    async def handle_api_conversation_tree_bootstrap(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        owner = int(session.chat_id)
        explicit_uuid = str(request.query.get("conversationUuid") or "").strip()
        folders = await self._tree_folders(owner)
        status = await self._tree_running_state(owner)
        roots = await self._tree_direct_folder_nodes(owner, "", folders=folders, status=status)
        selected = await self._tree_locate_conversation(
            owner, explicit_uuid, folders=folders, status=status
        ) if explicit_uuid else None
        if selected is None and not explicit_uuid:
            # Never land the user in a system-created run by default.
            cur = await self.db.conn.execute(
                """
                SELECT wc.conversation_uuid
                FROM web_conversations wc
                WHERE wc.owner_chat_id=? AND COALESCE(wc.archived_at,0)=0
                  AND wc.origin_kind IN ('','user') AND COALESCE(wc.assistant,0)=0
                ORDER BY wc.last_conversation_at DESC,
                         COALESCE(wc.created_at,0) DESC, wc.id DESC
                LIMIT 1
                """,
                (owner,),
            )
            row = await cur.fetchone()
            if row is not None:
                selected = await self._tree_locate_conversation(
                    owner, str(row["conversation_uuid"] or ""), folders=folders, status=status
                )
        cur = await self.db.conn.execute(
            """SELECT
                 SUM(CASE WHEN COALESCE(archived_at,0)=0 AND COALESCE(assistant,0)=0 THEN 1 ELSE 0 END) AS active_count,
                 SUM(CASE WHEN COALESCE(archived_at,0)>0 THEN 1 ELSE 0 END) AS archived_count
               FROM web_conversations WHERE owner_chat_id=?""",
            (owner,),
        )
        raw_count_row = await cur.fetchone()
        count_row = dict(raw_count_row) if raw_count_row is not None else {}
        running_paths: list[list[str]] = []
        for item in status["items"]:
            running_paths.append(self._tree_folder_path(str(item.get("folderId") or ""), folders))
        selected_path = list((selected or {}).get("folderPath") or [])
        initial_paths = running_paths + ([selected_path] if selected is not None else []) if status["items"] else ([selected_path] if selected is not None else [])
        located_folder_ids: list[str] = []
        seen_folder_ids: set[str] = set()
        for path in initial_paths:
            for folder_id in path:
                if folder_id not in seen_folder_ids:
                    seen_folder_ids.add(folder_id)
                    located_folder_ids.append(folder_id)
        located_folders = await self._tree_folder_items_for_path(
            owner, located_folder_ids, folders=folders, status=status
        )
        return web.json_response({
            "ok": True,
            "rootFolders": roots,
            "selected": selected,
            "running": status,
            "initialExpandedPaths": initial_paths,
            "locatedFolders": located_folders,
            "activeCount": int((count_row or {}).get("active_count") or 0),
            "archivedCount": int((count_row or {}).get("archived_count") or 0),
            "temporaryCount": int(await self._tree_scalar(
                "SELECT COUNT(*) FROM web_conversations WHERE owner_chat_id=? AND COALESCE(archived_at,0)=0 AND COALESCE(folder_uuid,'')=''"
                " AND COALESCE(assistant,0)=0 AND conversation_uuid NOT IN (SELECT conversation_uuid FROM collab_members)",
                (owner,),
            )),
            "assistantCount": int(await self._tree_scalar(
                "SELECT COUNT(*) FROM web_conversations WHERE owner_chat_id=? AND COALESCE(archived_at,0)=0 AND COALESCE(assistant,0)=1",
                (owner,),
            )),
        })

    async def _tree_scalar(self, sql: str, params: tuple[Any, ...]) -> int:
        cur = await self.db.conn.execute(sql, params)
        row = await cur.fetchone()
        return int(row[0] or 0) if row else 0

    async def handle_api_conversation_tree_children(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        owner = int(session.chat_id)
        parent = str(request.query.get("parentId") or "").strip()
        system_node = str(request.query.get("systemNode") or "").strip()
        include_folder_id = str(request.query.get("includeFolderId") or "").strip()
        tracked_folder_ids = [
            item.strip()
            for item in str(request.query.get("includeFolderIds") or "").split(",")
            if item.strip()
        ][:100]
        if include_folder_id and include_folder_id not in tracked_folder_ids:
            tracked_folder_ids.insert(0, include_folder_id)
        if parent and not await self._tree_folder_owned(owner, parent):
            return web.json_response({"ok": False, "error": "folder_not_found"}, status=404)
        if system_node not in {"", "temporary", "archive", "assistant"}:
            return web.json_response({"ok": False, "error": "invalid_system_node"}, status=400)
        try:
            limit = max(1, min(100, int(request.query.get("limit") or _TREE_PAGE_SIZE)))
            offset = max(0, int(request.query.get("cursor") or 0))
        except (TypeError, ValueError):
            return web.json_response({"ok": False, "error": "invalid_cursor"}, status=400)

        await self._tree_ensure_interaction_projection(owner)
        folders = await self._tree_folders(owner)
        # Bootstrap/status already supplies the complete runtime snapshot and the
        # client applies it to every lazily loaded row. Folder expansion only needs
        # organization metadata; recalculating global runtime state here used to
        # scan all historical operations twice for an ordinary folder.
        status: dict[str, Any] = {"items": [], "folderRunningCounts": {}}
        running_lookup: dict[str, dict[str, Any]] = {}
        folder_nodes: list[dict[str, Any]] = []
        if system_node == "":
            folder_nodes.extend(await self._tree_direct_folder_nodes(
                owner, parent, folders=folders, status=status
            ))
        archive_clause = "COALESCE(wc.archived_at,0)>0" if system_node == "archive" else "COALESCE(wc.archived_at,0)=0"
        if system_node == "archive":
            folder_clause = ""
        elif system_node == "assistant":
            folder_clause = "AND COALESCE(wc.assistant,0)=1"
        else:
            folder_clause = "AND COALESCE(wc.folder_uuid,'')=? AND COALESCE(wc.assistant,0)=0"
        params: tuple[Any, ...] = (owner,) if system_node in {"archive", "assistant"} else (owner, parent)
        # Group members are listed under their lead's group, not as siblings.
        member_clause = "" if system_node == "archive" else "AND wc.conversation_uuid NOT IN (SELECT conversation_uuid FROM collab_members)"
        conv_where = f"wc.owner_chat_id=? AND {archive_clause} {folder_clause} {member_clause}"
        conv_order = """
                     ORDER BY CASE WHEN COALESCE(wc.pinned_at,0)>0 THEN 0 ELSE 1 END,
                              CASE WHEN wc.display_order IS NULL THEN 1 ELSE 0 END,
                              wc.display_order ASC, COALESCE(wc.created_at,0) DESC, wc.id DESC
                     """
        # Folders lead the page window and are never paginated, so a page
        # boundary can fall inside the conversation group. Fetch ONLY the
        # conversations that can land in this window: the per-row
        # last_conversation_at subquery then runs at most `limit` times instead
        # of once per conversation in the branch.
        folder_count = len(folder_nodes)
        cur = await self.db.conn.execute(
            f"SELECT COUNT(*) FROM web_conversations wc WHERE {conv_where}", params
        )
        total_conversations = int((await cur.fetchone())[0] or 0)
        total_nodes = folder_count + total_conversations
        start = max(offset, folder_count)
        end = min(offset + limit, total_nodes)
        conv_offset = start - folder_count
        conv_limit = max(0, end - start)
        conversation_nodes: list[dict[str, Any]] = []
        if conv_limit > 0:
            cur = await self.db.conn.execute(
                f"""
                SELECT w.*,COALESCE(w.last_conversation_at,0) AS last_conversation_at
                FROM (SELECT wc.* FROM web_conversations wc WHERE {conv_where} {conv_order} LIMIT ? OFFSET ?) w
                """,
                (*params, conv_limit, conv_offset),
            )
            conversation_nodes.extend(self._tree_conversation_json(dict(row), folders, running_lookup) for row in await cur.fetchall())
        # `conversation_nodes` already starts at global index `start`, so the
        # page is assembled by segment: any leading folders in range, then the
        # conversations that follow them.
        if offset < folder_count:
            page = folder_nodes[offset:offset + limit]
            remaining = limit - len(page)
            if remaining > 0:
                page = page + conversation_nodes[:remaining]
        else:
            page = list(conversation_nodes[:limit])
        included_folder_ids: list[str] = []
        if tracked_folder_ids and system_node == "":
            folder_nodes_by_id = {
                str(item.get("folderId") or ""): item
                for item in folder_nodes
                if item.get("kind") == "folder"
            }
            if include_folder_id and include_folder_id not in folder_nodes_by_id:
                return web.json_response({"ok": False, "error": "included_folder_not_direct_child"}, status=400)
            page_folder_ids = {
                str(item.get("folderId") or "") for item in page if item.get("kind") == "folder"
            }
            for folder_id in tracked_folder_ids:
                included_folder = folder_nodes_by_id.get(folder_id)
                if included_folder is None:
                    continue
                included_folder_ids.append(folder_id)
                if folder_id not in page_folder_ids:
                    page.append(included_folder)
                    page_folder_ids.add(folder_id)
        next_cursor = str(offset + limit) if offset + limit < total_nodes else ""
        return web.json_response({
            "ok": True,
            "parentId": parent,
            "systemNode": system_node,
            "items": page,
            "includedFolderId": include_folder_id if include_folder_id in included_folder_ids else "",
            "includedFolderIds": included_folder_ids,
            "nextCursor": next_cursor,
            "hasMore": bool(next_cursor),
        })

    async def handle_api_conversation_tree_search(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        owner = int(session.chat_id)
        query = str(request.query.get("q") or "").strip()
        archive_unlocked = str(request.query.get("archiveUnlocked") or "").lower() in {"1", "true", "yes"}
        try:
            limit = max(1, min(100, int(request.query.get("limit") or _TREE_PAGE_SIZE)))
            offset = max(0, int(request.query.get("cursor") or 0))
        except (TypeError, ValueError):
            return web.json_response({"ok": False, "error": "invalid_cursor"}, status=400)
        if not query:
            return web.json_response({"ok": True, "items": [], "nextCursor": "", "hasMore": False})
        escaped = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        pattern = f"%{escaped}%"
        await self._tree_ensure_interaction_projection(owner)
        folders = await self._tree_folders(owner)
        _direct, active_counts, _archived = await self._tree_counts(owner, folders)
        running_lookup: dict[str, dict[str, Any]] = {}
        results: list[dict[str, Any]] = []
        for row in folders.values():
            if query.casefold() in str(row.get("name") or "").casefold():
                result = {
                    "kind": "folder",
                    "id": str(row.get("folder_uuid") or ""),
                    "folderId": str(row.get("folder_uuid") or ""),
                    "parentId": str(row.get("parent_uuid") or ""),
                    "name": str(row.get("name") or ""),
                    "path": self._tree_folder_path_text(str(row.get("folder_uuid") or ""), folders),
                    "pinned": int(row.get("pinned_at") or 0) > 0,
                    "conversationCount": int(active_counts.get(str(row.get("folder_uuid") or ""), 0)),
                    "runningDescendantCount": 0,
                }
                results.append(result)
        archive_clause = "" if archive_unlocked else "AND COALESCE(wc.archived_at,0)=0"
        cur = await self.db.conn.execute(
            f"""
            SELECT wc.*,COALESCE(wc.last_conversation_at,0) AS last_conversation_at
            FROM web_conversations wc
            WHERE wc.owner_chat_id=? {archive_clause} AND wc.title LIKE ? ESCAPE '\\'
            ORDER BY wc.last_conversation_at DESC,wc.id DESC
            """,
            (owner, pattern),
        )
        results.extend(self._tree_conversation_json(dict(row), folders, running_lookup) for row in await cur.fetchall())
        results.sort(key=lambda item: (0 if item.get("kind") == "folder" else 1, str(item.get("path") or ""), str(item.get("name") or item.get("title") or "")))
        page = results[offset:offset + limit]
        next_cursor = str(offset + limit) if offset + limit < len(results) else ""
        return web.json_response({"ok": True, "items": page, "nextCursor": next_cursor, "hasMore": bool(next_cursor)})

    async def handle_api_conversation_tree_status(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        return web.json_response({"ok": True, **await self._tree_running_state(int(session.chat_id))})

    async def handle_api_conversation_tree_locate(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        owner = int(session.chat_id)
        await self._tree_ensure_interaction_projection(owner)
        located = await self._tree_locate_conversation(
            owner, str(request.match_info.get("conversation_uuid") or ""),
            status={"items": [], "folderRunningCounts": {}},
        )
        if located is None:
            return web.json_response({"ok": False, "error": "conversation_not_found"}, status=404)
        return web.json_response({"ok": True, **located})

    async def handle_api_conversation_tree_folder_locate(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        owner = int(session.chat_id)
        folder_id = str(request.match_info.get("folder_uuid") or "").strip()
        folders = await self._tree_folders(owner)
        if folder_id not in folders:
            return web.json_response({"ok": False, "error": "folder_not_found"}, status=404)
        folder_path = self._tree_folder_path(folder_id, folders)
        return web.json_response({
            "ok": True,
            "folderPath": folder_path,
            "folderItems": await self._tree_folder_items_for_path(
                owner, folder_path, folders=folders,
                status={"items": [], "folderRunningCounts": {}},
            ),
        })

    async def handle_api_conversation_tree_folders(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        query = str(request.query.get("q") or "").strip().casefold()
        folders = await self._tree_folders(int(session.chat_id))
        items = []
        for folder_id, row in folders.items():
            path = self._tree_folder_path_text(folder_id, folders)
            if query and query not in path.casefold():
                continue
            items.append({
                "folderId": folder_id,
                "parentId": str(row.get("parent_uuid") or ""),
                "name": str(row.get("name") or ""),
                "path": path,
            })
        items.sort(key=lambda item: (item["path"].casefold(), item["folderId"]))
        return web.json_response({"ok": True, "items": items})

    async def handle_api_conversation_folder_create(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        owner = int(session.chat_id)
        body = await self._json_body(request)
        name = str(body.get("name") or "").strip()[:120]
        parent = str(body.get("parentId") or "").strip()
        if not name:
            return web.json_response({"ok": False, "error": "folder_name_required"}, status=400)
        if parent and not await self._tree_folder_owned(owner, parent):
            return web.json_response({"ok": False, "error": "folder_not_found"}, status=404)
        async with self._conversation_tree_lock:
            cur = await self.db.conn.execute(
                "SELECT MIN(display_order) FROM web_conversation_folders WHERE owner_chat_id=? AND parent_uuid=? AND COALESCE(pinned_at,0)=0",
                (owner, parent),
            )
            row = await cur.fetchone()
            minimum = row[0] if row else None
            order = _TREE_ORDER_STEP if minimum is None else float(minimum) - _TREE_ORDER_STEP
            folder_id = str(uuid.uuid4())
            ts = now_ts()
            await self.db.conn.execute(
                """INSERT INTO web_conversation_folders
                   (folder_uuid,owner_chat_id,parent_uuid,name,display_order,created_at,updated_at)
                   VALUES (?,?,?,?,?,?,?)""",
                (folder_id, owner, parent, name, order, ts, ts),
            )
            await self.db.conn.commit()
        folders = await self._tree_folders(owner)
        direct, active, archived = await self._tree_counts(owner, folders)
        data = self._tree_folder_json(folders[folder_id], folders, direct, active, archived, {})
        self._invalidate_tree_status(owner)
        await self.audit("web.conversation_folder.create", actor="web", chat_id=owner, ip=request.remote or "", detail={"folderId": folder_id, "parentId": parent})
        return web.json_response({"ok": True, "folder": data})

    async def handle_api_conversation_folder_patch(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        owner = int(session.chat_id)
        folder_id = str(request.match_info.get("folder_uuid") or "").strip()
        if not await self._tree_folder_owned(owner, folder_id):
            return web.json_response({"ok": False, "error": "folder_not_found"}, status=404)
        body = await self._json_body(request)
        assignments: list[str] = []
        params: list[Any] = []
        if "name" in body:
            name = str(body.get("name") or "").strip()[:120]
            if not name:
                return web.json_response({"ok": False, "error": "folder_name_required"}, status=400)
            assignments.append("name=?")
            params.append(name)
        if "pinned" in body:
            if not isinstance(body.get("pinned"), bool):
                return web.json_response({"ok": False, "error": "invalid_pinned_type"}, status=400)
            assignments.append("pinned_at=?")
            params.append(now_ts() if body["pinned"] else 0)
        if not assignments:
            return web.json_response({"ok": False, "error": "nothing_to_update"}, status=400)
        assignments.append("updated_at=?")
        params.append(now_ts())
        params.extend([owner, folder_id])
        async with self._conversation_tree_lock:
            await self.db.conn.execute(
                f"UPDATE web_conversation_folders SET {', '.join(assignments)} WHERE owner_chat_id=? AND folder_uuid=?",
                tuple(params),
            )
            await self.db.conn.commit()
        folders = await self._tree_folders(owner)
        nodes = await self._tree_direct_folder_nodes(
            owner, str(folders[folder_id].get("parent_uuid") or ""), folders=folders,
            status={"items": [], "folderRunningCounts": {}},
        )
        self._invalidate_tree_status(owner)
        return web.json_response({"ok": True, "folder": next(item for item in nodes if item["folderId"] == folder_id)})

    async def handle_api_conversation_folder_properties(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        owner = int(session.chat_id)
        folder_id = str(request.match_info.get("folder_uuid") or "").strip()
        folders = await self._tree_context_folders(owner)
        row = folders.get(folder_id)
        if row is None:
            return web.json_response({"ok": False, "error": "folder_not_found"}, status=404)
        workspace, prompt, workspace_source, prompt_source = self._tree_effective_from_map(
            folder_id, folders, str(getattr(self, "workspace_dir", "") or "")
        )
        fallback = self._web_system_run_defaults()
        effective_run, sources = self._tree_effective_run_defaults_from_map(folder_id, folders)
        inherited_run, _inherited_sources = self._tree_effective_run_defaults_from_map(str(row.get("parent_uuid") or ""), folders)
        from app.web_console.work_device import folder_settings
        return web.json_response({
            "ok": True,
            **await folder_settings(self, owner, folder_id, row.get('parent_uuid')),
            "folderId": folder_id,
            "systemNode": "temporary" if folder_id == _TEMPORARY_PROPERTIES_ID else "",
            "hideFromRecent": bool(row.get("hide_from_recent")),
            "hiddenFromRecentByAncestor": any(folders[parent].get("hide_from_recent") for parent in self._tree_folder_path(folder_id, folders)[:-1]),
            "name": str(row.get("name") or ""),
            "path": self._tree_folder_path_text(folder_id, folders),
            "runDefaults": {
                "local": self._tree_local_run_defaults(row), "inherited": inherited_run,
                "effective": effective_run, "sources": sources, "fallback": fallback,
                "resolved": self._apply_folder_run_defaults(fallback, effective_run),
            },
            "workspace": {
                "local": str(row.get("workspace_dir") or ""),
                "effective": workspace,
                "sourceFolderId": workspace_source,
                "sourcePath": self._tree_folder_path_text(workspace_source, folders) if workspace_source else "默认 workspace",
            },
            "promptPolicy": self._folder_prompt_policy_public(folder_id, folders),
            "prompt": {
                "local": str(row.get("prompt_markdown") or ""),
                "effective": prompt,
                "sourceFolderId": prompt_source,
                "sourcePath": self._tree_folder_path_text(prompt_source, folders) if prompt_source else "未设置",
            },
        }, headers={'Cache-Control': 'no-store'})

    async def _tree_conversation_rows(
        self,
        owner_chat_id: int,
        *,
        conversation_uuid: str = "",
        folder_ids: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        where = ["owner_chat_id=?"]
        params: list[Any] = [int(owner_chat_id)]
        if conversation_uuid:
            where.append("conversation_uuid=?")
            params.append(str(conversation_uuid))
        elif folder_ids is not None:
            # One JSON parameter keeps arbitrary-depth trees below SQLite's bind
            # limit while still restricting rows before any Python processing.
            where.append("COALESCE(folder_uuid,'') IN (SELECT value FROM json_each(?))")
            params.append(json.dumps(sorted(folder_ids)))
        cur = await self.db.conn.execute(
            f"""SELECT conversation_uuid,owner_chat_id,internal_chat_id,folder_uuid,assistant,origin_kind,title,
                       archived_at,status,current_status,last_error
                FROM web_conversations WHERE {' AND '.join(where)}""",
            tuple(params),
        )
        return [dict(row) for row in await cur.fetchall()]

    async def _tree_change_impact(
        self,
        owner_chat_id: int,
        *,
        kind: str,
        item_id: str,
        target_folder_id: str = "",
        workspace_dir: str | None = None,
        prompt_markdown: str | None = None,
        prompt_policy: dict | None = None,
        force_snapshot: bool = False,
        device_binding=...,
        legacy_workspace: bool = False,
    ) -> dict[str, Any]:
        folders_before = await self._tree_context_folders(owner_chat_id)
        folders_after = {key: dict(value) for key, value in folders_before.items()}
        candidates: set[str] = set()
        if kind == "properties":
            if item_id not in folders_after:
                raise web.HTTPNotFound(text="folder_not_found")
            if workspace_dir is not None:
                folders_after[item_id]["workspace_dir"] = workspace_dir
            if prompt_markdown is not None:
                folders_after[item_id]["prompt_markdown"] = prompt_markdown
            if prompt_policy is not None:
                folders_after[item_id]['prompt_policy'] = prompt_policy
            candidates = {""} if item_id == _TEMPORARY_PROPERTIES_ID else self._tree_descendants(item_id, folders_before)
        elif kind in {"folder", "delete"}:
            if item_id not in folders_after:
                raise web.HTTPNotFound(text="folder_not_found")
            if kind == "delete":
                for folder in folders_after.values():
                    if folder['parent_uuid'] == item_id:
                        folder['parent_uuid'] = target_folder_id
                del folders_after[item_id]
            else:
                folders_after[item_id]["parent_uuid"] = target_folder_id
            candidates = self._tree_descendants(item_id, folders_before)
        elif kind != "conversation":
            raise web.HTTPBadRequest(text="invalid_tree_item_kind")

        changed: list[dict[str, Any]] = []
        archived = 0
        running = 0
        candidate_rows = await self._tree_conversation_rows(
            owner_chat_id,
            conversation_uuid=item_id if kind == "conversation" else "",
            folder_ids=candidates if kind != 'conversation' else None,
        )
        from app.web_console.work_device import (
            folder_device_impact,
            summarize_changes,
            tree_device_changes,
        )
        destinations = {}
        for row in candidate_rows:
            old = str(row.get('folder_uuid') or '')
            direct = kind == 'conversation' or (kind == 'delete' and old == item_id)
            destinations[row['conversation_uuid']] = (old, target_folder_id if direct else old)
        changes, workspaces = await tree_device_changes(self, owner_chat_id, candidate_rows, folders_before, folders_after,
            destinations, edited_folder=item_id if kind == 'properties' else '', binding=device_binding,
            legacy_workspace=legacy_workspace)
        for row in candidate_rows:
            folder_id, new_folder = destinations[row['conversation_uuid']]
            old_values = self._tree_effective_from_map(folder_id, folders_before, str(getattr(self, "workspace_dir", "") or ""))[:2]
            new_values = self._tree_effective_from_map(new_folder, folders_after, str(getattr(self, "workspace_dir", "") or ""))[:2]
            # A requested snapshot refresh is rendered before the move commits.
            # Use the projected tool cwd, even when an explicit chat masks a folder.
            old_cwd, new_cwd = workspaces.get(row['conversation_uuid'], (None, None))
            old_values = (old_cwd or old_values[0], old_values[1])
            new_values = (new_cwd or new_values[0], new_values[1])
            local = await self._local_conversation_prompt_policy(row['conversation_uuid'])
            old_policy = local if local['text'].strip() else folder_policy(folder_id, folders_before)[0]
            new_policy = local if local['text'].strip() else folder_policy(new_folder, folders_after)[0]
            if (row['conversation_uuid'] not in changes and old_values[0] == new_values[0]
                    and old_policy == new_policy and not (force_snapshot and kind == "conversation")):
                owns_prompt = kind == 'properties' and not local['text'].strip() and folder_policy(new_folder, folders_after)[1] == item_id
                frozen = await read_json(self.db.conn, snapshot_key(row['conversation_uuid'])) if owns_prompt else None
                if frozen is None or policy(frozen) == new_policy:
                    continue
            item = {**row, "old_values": old_values, "new_values": new_values, 'new_policy': new_policy,
                'new_folder_path': self._tree_folder_path_text(new_folder or _TEMPORARY_PROPERTIES_ID, folders_after)}
            is_running = bool(self._web_starting_turns.get(row['conversation_uuid'])) or await self._web_conversation_has_active_runtime(row)
            item["running_now"] = is_running
            changed.append(item)
            archived += 1 if int(row.get("archived_at") or 0) > 0 else 0
            running += 1 if is_running else 0
        return {
            "rows": changed,
            "affectedCount": len(changed),
            **(folder_device_impact(owner_chat_id, item_id, changes, changed) if kind == 'properties'
               else summarize_changes(changes.values())),
            "archivedCount": archived,
            "runningCount": running,
            "updatableCount": max(0, len(changed) - running),
            "cacheInvalidated": bool(changed),
        }

    @staticmethod
    def _tree_public_impact(impact: dict[str, Any]) -> dict[str, Any]:
        return {key: value for key, value in impact.items() if key != "rows"}

    @staticmethod
    def _tree_property_values(body: dict[str, Any]) -> tuple[str, str]:
        workspace = str(body.get("workspaceDir") or "").strip()
        prompt = str(body.get("promptMarkdown") or "")
        if len(workspace) > 4096:
            raise web.HTTPBadRequest(text="workspace_dir_too_long")
        if len(prompt) > 200_000:
            raise web.HTTPBadRequest(text="folder_prompt_too_long")
        return workspace, prompt

    async def handle_api_conversation_folder_properties_impact(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        body = await self._json_body(request)
        workspace, prompt, _run_defaults, binding = await self._tree_run_property_payload(
            int(session.chat_id), str(request.match_info.get("folder_uuid") or ""), body,
        )
        value = await self._folder_policy_from_body(int(session.chat_id), str(request.match_info.get('folder_uuid') or ''), body, prompt)
        impact = await self._tree_change_impact(
            int(session.chat_id), kind="properties",
            item_id=str(request.match_info.get("folder_uuid") or ""),
            workspace_dir=workspace, prompt_markdown=prompt, prompt_policy=value, device_binding=binding,
            legacy_workspace='workspaceDir' in body,
        )
        return web.json_response({"ok": True, **self._tree_public_impact(impact)})

    async def _tree_apply_snapshot_updates_locked(
        self,
        impact: dict[str, Any],
        *,
        update_snapshots: bool,
        mutate: Callable[[Any], Awaitable[None]],
    ) -> dict[str, Any]:
        if not update_snapshots or not impact["rows"]:
            async with self.db.conn.transaction(label="conversation-tree-change") as conn:
                await mutate(conn)
            return {"updatedCount": 0, "skippedRunningCount": 0}

        update_rows: list[dict[str, Any]] = []
        rendered: dict[str, str] = {}
        skipped = 0
        async with AsyncExitStack() as stack:
            for row in sorted(impact["rows"], key=lambda item: int(item.get("internal_chat_id") or 0)):
                chat_id = int(row.get("internal_chat_id") or 0)
                acquired = await stack.enter_async_context(
                    self.operation_locks.try_chat(chat_id, "conversation_tree_snapshot_update")
                )
                if not acquired:
                    skipped += 1
                    continue
                fresh = await self._conversation_row(
                    int(row.get("owner_chat_id") or 0), str(row.get("conversation_uuid") or ""), require=True
                )
                if self._web_starting_turns.get(str(row.get('conversation_uuid') or '')) or await self._web_conversation_has_active_runtime(fresh):
                    skipped += 1
                    continue
                conv_uuid = str(row.get("conversation_uuid") or "")
                selected = row.get('new_policy') or await self._resolved_prompt_policy(conv_uuid)
                row['new_policy'] = selected
                rendered[conv_uuid] = await self._build_policy_prompt(conv_uuid, selected, tuple(row['new_values']), row.get('new_folder_path'))
                update_rows.append(row)
            async with self.db.conn.transaction(label="conversation-tree-change-and-snapshots") as conn:
                await mutate(conn)
                ts = now_ts()
                for row in update_rows:
                    await conn.execute(
                        "UPDATE sessions SET system_snapshot=?, updated_at=? WHERE chat_id=?",
                        (rendered[str(row.get("conversation_uuid") or "")], ts, int(row.get("internal_chat_id") or 0)),
                    )
                    await self._write_prompt_snapshot_policy(conn, row, row['new_policy'], rendered[row['conversation_uuid']])
                    # Provider continuation caches contain the previous system input.
                    # Removing only this sidecar forces a clean next request; transcript,
                    # summaries, files and TaskMemory remain untouched.
                    await conn.execute(
                        "DELETE FROM controller_model_contexts WHERE chat_id=?",
                        (int(row.get("internal_chat_id") or 0),),
                    )
        return {"updatedCount": len(update_rows), "skippedRunningCount": skipped}

    async def handle_api_conversation_folder_properties_update(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        owner = int(session.chat_id)
        folder_id = str(request.match_info.get("folder_uuid") or "").strip()
        body = await self._json_body(request)
        update_snapshots = body.get("updateSnapshots") is True
        if "hideFromRecent" in body and (not isinstance(body["hideFromRecent"], bool) or folder_id == _TEMPORARY_PROPERTIES_ID):
            raise web.HTTPBadRequest(text="invalid_hide_from_recent")
        async with self._conversation_tree_lock:
            workspace, prompt, run_defaults, binding = await self._tree_run_property_payload(owner, folder_id, body)
            value = await self._folder_policy_from_body(owner, folder_id, body, prompt)
            impact = await self._tree_change_impact(
                owner, kind="properties", item_id=folder_id,
                workspace_dir=workspace, prompt_markdown=prompt, prompt_policy=value, device_binding=binding,
                legacy_workspace='workspaceDir' in body,
            )
            from app.web_console.work_device import (
                check_folder_targets,
                folder_binding,
                folder_targets,
                require_device_confirmation,
            )
            confirmed = body.get('confirmedDeviceChange')
            require_device_confirmation(self._tree_public_impact(impact), confirmed)

            async def mutate(conn: Any) -> None:
                targets = None
                if 'workDevice' in body or 'workspaceDir' in body:
                    targets = await folder_targets(self, conn, owner, folder_id)
                if 'workDevice' in body:
                    await folder_binding(self, owner, folder_id, body['workDevice'], conn=conn)
                elif 'workspaceDir' in body:
                    # A legacy editor updates only the controller path. Never
                    # replace a remote selection just because hosts are disabled.
                    await conn.execute("""DELETE FROM web_work_devices WHERE owner_chat_id=? AND scope='folder'
                        AND scope_uuid=? AND server_id='' AND cwd<>?""", (owner, folder_id, workspace))
                await write_json(conn, folder_policy_key(owner, folder_id), {k: v for k, v in value.items() if k != 'text'})
                if folder_id == _TEMPORARY_PROPERTIES_ID:
                    await conn.execute(
                        """INSERT INTO web_temporary_conversation_properties
                           (owner_chat_id, prompt_markdown, run_defaults_json, updated_at)
                           VALUES (?, ?, COALESCE(?, '{}'), ?)
                           ON CONFLICT(owner_chat_id) DO UPDATE SET
                             prompt_markdown=excluded.prompt_markdown,
                             run_defaults_json=COALESCE(?, web_temporary_conversation_properties.run_defaults_json),
                             updated_at=excluded.updated_at""",
                        (owner, prompt, json.dumps(run_defaults) if run_defaults is not None else None,
                         now_ts(), json.dumps(run_defaults) if run_defaults is not None else None),
                    )
                    return
                await conn.execute(
                    """UPDATE web_conversation_folders
                       SET workspace_dir=?, prompt_markdown=?, run_defaults_json=COALESCE(?, run_defaults_json), hide_from_recent=COALESCE(?, hide_from_recent), updated_at=?
                       WHERE owner_chat_id=? AND folder_uuid=?""",
                    (workspace, prompt, json.dumps(run_defaults) if run_defaults is not None else None, int(body["hideFromRecent"]) if "hideFromRecent" in body else None, now_ts(), owner, folder_id),
                )
                if targets is not None:
                    await check_folder_targets(self, conn, owner, folder_id, targets, confirmed)

            result = await self._tree_apply_snapshot_updates_locked(
                impact, update_snapshots=update_snapshots, mutate=mutate
            )
        folder_item = None
        if folder_id != _TEMPORARY_PROPERTIES_ID:
            folders = await self._tree_folders(owner)
            path_items = await self._tree_folder_items_for_path(
                owner, [folder_id], folders=folders,
                status={"items": [], "folderRunningCounts": {}},
            )
            folder_item = path_items[0] if path_items else None
        self._invalidate_tree_status(owner)
        detail = {"folderId": folder_id, **result}
        if 'workDevice' in body:
            device = body['workDevice'] or {}
            detail.update(serverId=device.get('serverId'), asSystem=device.get('asSystem', False))
        await self.audit("web.conversation_folder.properties", actor="web", chat_id=owner, ip=request.remote or "", detail=detail)
        return web.json_response({"ok": True, **self._tree_public_impact(impact), **result, "folder": folder_item})

    async def _tree_validate_move_target(
        self,
        owner: int,
        kind: str,
        item_id: str,
        target_folder: str,
    ) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
        folders = await self._tree_folders(owner)
        if target_folder and target_folder not in folders:
            raise web.HTTPNotFound(text="folder_not_found")
        if kind == "folder":
            row = folders.get(item_id)
            if row is None:
                raise web.HTTPNotFound(text="folder_not_found")
            if target_folder == item_id or target_folder in self._tree_descendants(item_id, folders):
                raise web.HTTPConflict(text="folder_cycle")
            return row, folders
        if kind == "conversation":
            row = await self._conversation_row(owner, item_id, require=True)
            if int(row.get("assistant") or 0) and target_folder:
                raise web.HTTPBadRequest(text="assistant_conversation_cannot_move_to_folder")
            return row, folders  # type: ignore[return-value]
        raise web.HTTPBadRequest(text="invalid_tree_item_kind")

    async def handle_api_conversation_tree_move_impact(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        owner = int(session.chat_id)
        body = await self._json_body(request)
        kind = str(body.get("kind") or "")
        item_id = str(body.get("id") or "").strip()
        target = str(body.get("targetFolderId") or "").strip()
        await self._tree_validate_move_target(owner, kind, item_id, target)
        impact = await self._tree_change_impact(owner, kind=kind, item_id=item_id, target_folder_id=target)
        return web.json_response({"ok": True, **self._tree_public_impact(impact)})

    async def _tree_move_organization(
        self,
        owner: int,
        *,
        kind: str,
        item_id: str,
        target_folder: str,
        old_folder_path: list[str],
    ) -> dict[str, Any]:
        """Return only the organization rows/order affected by one committed move."""
        folders = await self._tree_folders(owner)
        if kind == "folder":
            new_folder_path = self._tree_folder_path(item_id, folders)
            item_path = new_folder_path
        else:
            new_folder_path = self._tree_folder_path(target_folder, folders)
            item_path = new_folder_path
        folder_ids = list(dict.fromkeys([*old_folder_path, *new_folder_path]))
        folder_items = await self._tree_folder_items_for_path(
            owner, folder_ids, folders=folders,
            status={"items": [], "folderRunningCounts": {}},
        )
        item: dict[str, Any] | None
        if kind == "folder":
            item = next((row for row in folder_items if row.get("folderId") == item_id), None)
        else:
            located = await self._tree_locate_conversation(
                owner, item_id, folders=folders,
                status={"items": [], "folderRunningCounts": {}},
            )
            item = dict((located or {}).get("item") or {}) or None
        table = "web_conversation_folders" if kind == "folder" else "web_conversations"
        id_column = "folder_uuid" if kind == "folder" else "conversation_uuid"
        parent_column = "parent_uuid" if kind == "folder" else "folder_uuid"
        archived_projection = "archived_at" if kind == "conversation" else "0 AS archived_at"
        cur = await self.db.conn.execute(
            f"SELECT pinned_at,{archived_projection} FROM {table} WHERE owner_chat_id=? AND {id_column}=?",
            (owner, item_id),
        )
        moved = await cur.fetchone()
        target_order: list[str] = []
        if moved is not None:
            pin_clause = "COALESCE(pinned_at,0)>0" if int(moved["pinned_at"] or 0) > 0 else "COALESCE(pinned_at,0)=0"
            archive_clause = ""
            if kind == "conversation":
                archive_clause = "AND COALESCE(archived_at,0)>0" if int(moved["archived_at"] or 0) > 0 else "AND COALESCE(archived_at,0)=0"
            cur = await self.db.conn.execute(
                f"""SELECT {id_column} AS item_id FROM {table}
                    WHERE owner_chat_id=? AND COALESCE({parent_column},'')=? AND {pin_clause} {archive_clause}
                    ORDER BY CASE WHEN display_order IS NULL THEN 1 ELSE 0 END,
                             display_order ASC,COALESCE(created_at,0) DESC,id DESC""",
                (owner, target_folder),
            )
            target_order = [str(row["item_id"]) for row in await cur.fetchall()]
        return {
            "item": item,
            "folderPath": item_path,
            "folderItems": folder_items,
            "targetOrder": target_order,
        }

    async def _tree_archive_successor(self, owner: int, item_id: str) -> dict[str, Any] | None:
        """Find the next visible sibling (or previous at the end), across pages."""
        current = await self._conversation_row(owner, item_id, require=True)
        parent = str(current.get("folder_uuid") or "")
        is_assistant = int(current.get("assistant") or 0)
        cur = await self.db.conn.execute(
            """SELECT conversation_uuid, title, folder_uuid
               FROM web_conversations
               WHERE owner_chat_id=? AND COALESCE(folder_uuid,'')=? AND COALESCE(assistant,0)=?
                 AND ((COALESCE(archived_at,0)=0
                       AND conversation_uuid NOT IN (SELECT conversation_uuid FROM collab_members))
                      OR conversation_uuid=?)
               ORDER BY CASE WHEN COALESCE(pinned_at,0)>0 THEN 0 ELSE 1 END,
                        CASE WHEN display_order IS NULL THEN 1 ELSE 0 END,
                        display_order ASC, COALESCE(created_at,0) DESC, id DESC""",
            (owner, parent, is_assistant, item_id),
        )
        rows = [dict(row) for row in await cur.fetchall()]
        index = next((i for i, row in enumerate(rows) if row["conversation_uuid"] == item_id), -1)
        if index < 0 or len(rows) <= 1:
            return None
        sibling = rows[index + 1] if index + 1 < len(rows) else rows[index - 1]
        return {"conversationUuid": sibling["conversation_uuid"], "title": sibling["title"], "folderId": parent}

    async def _tree_reorder_entity(
        self,
        conn: Any,
        *,
        owner: int,
        kind: str,
        item_id: str,
        target_folder: str,
        before_id: str,
        after_id: str,
        force_reinsert: bool = False,
    ) -> None:
        if kind == "folder":
            table, id_col, parent_col = "web_conversation_folders", "folder_uuid", "parent_uuid"
        else:
            table, id_col, parent_col = "web_conversations", "conversation_uuid", "folder_uuid"
        cur = await conn.execute(
            f"SELECT * FROM {table} WHERE owner_chat_id=? AND {id_col}=? LIMIT 1",
            (owner, item_id),
        )
        moving = await cur.fetchone()
        if moving is None:
            raise web.HTTPNotFound(text=f"{kind}_not_found")
        moving = dict(moving)
        current_parent = str(moving.get(parent_col) or "")
        # A same-parent drop without a new destination, including a self-neighbor
        # sent by an older UI, is an idempotent no-op. Never change timestamps.
        if not force_reinsert and current_parent == target_folder and (
            not before_id and not after_id or before_id == item_id or after_id == item_id
        ):
            return
        if before_id == item_id or after_id == item_id:
            raise web.HTTPConflict(text="move_neighbor_stale")
        pinned = int(moving["pinned_at"] or 0) > 0
        archive_clause = ""
        if kind == "conversation":
            archive_clause = "AND COALESCE(archived_at,0)>0" if int(moving.get("archived_at") or 0)>0 else "AND COALESCE(archived_at,0)=0"
        pin_clause = "COALESCE(pinned_at,0)>0" if pinned else "COALESCE(pinned_at,0)=0"
        cur = await conn.execute(
            f"""SELECT id, {id_col} AS item_id, created_at FROM {table}
                WHERE owner_chat_id=? AND COALESCE({parent_col},'')=? AND {pin_clause} {archive_clause} AND {id_col}<>?
                ORDER BY CASE WHEN display_order IS NULL THEN 1 ELSE 0 END,
                         display_order ASC, COALESCE(created_at,0) DESC, id DESC""",
            (owner, target_folder, item_id),
        )
        rows = [dict(row) for row in await cur.fetchall()]
        positions = {str(row["item_id"]): index for index, row in enumerate(rows)}
        if before_id and after_id and (
            before_id not in positions or after_id not in positions or positions[before_id] >= positions[after_id]
        ):
            raise web.HTTPConflict(text="move_neighbor_stale")
        if before_id:
            if before_id not in positions:
                raise web.HTTPConflict(text="move_neighbor_stale")
            insert_at = positions[before_id] + 1
        elif after_id:
            if after_id not in positions:
                raise web.HTTPConflict(text="move_neighbor_stale")
            insert_at = positions[after_id]
        else:
            # Dropping on a folder has no explicit manual anchor. Insert by the
            # original creation rank; retain every other sibling's manual order.
            created_key = (int(moving.get("created_at") or 0), int(moving["id"]))
            insert_at = sum((int(row.get("created_at") or 0), int(row["id"])) > created_key for row in rows)
        rows.insert(insert_at, {"item_id": item_id})
        # Update by the stable public id; numeric table ids never leave the server.
        await conn.execute(
            f"UPDATE {table} SET {parent_col}=? WHERE owner_chat_id=? AND {id_col}=?",
            (target_folder, owner, item_id),
        )
        for index, row in enumerate(rows, start=1):
            await conn.execute(
                f"UPDATE {table} SET display_order=?, updated_at=? WHERE owner_chat_id=? AND {id_col}=?",
                (float(index * _TREE_ORDER_STEP), now_ts(), owner, str(row["item_id"])),
            )

    async def handle_api_conversation_tree_move(self, request: web.Request) -> web.Response:
        session: WebSession = request[_WEB_SESSION_KEY]
        owner = int(session.chat_id)
        body = await self._json_body(request)
        kind = str(body.get("kind") or "")
        item_id = str(body.get("id") or "").strip()
        target = str(body.get("targetFolderId") or "").strip()
        before_id = str(body.get("beforeId") or "").strip()
        after_id = str(body.get("afterId") or "").strip()
        if before_id and after_id and before_id == after_id:
            return web.json_response({"ok": False, "error": "invalid_move_neighbors"}, status=400)
        async with self._conversation_tree_lock:
            row, folders_before = await self._tree_validate_move_target(owner, kind, item_id, target)
            current_parent = str(row.get("parent_uuid" if kind == "folder" else "folder_uuid") or "")
            old_folder_path = self._tree_folder_path(item_id if kind == "folder" else current_parent, folders_before)
            archived_conversation = kind == "conversation" and int(row.get("archived_at") or 0) > 0
            unarchive = archived_conversation and body.get("unarchive") is True
            refresh_snapshot = archived_conversation and body.get("updateSnapshots") is True
            impact = await self._tree_change_impact(
                owner, kind=kind, item_id=item_id, target_folder_id=target, force_snapshot=refresh_snapshot,
            ) if current_parent != target or refresh_snapshot else {
                "rows": [], "affectedCount": 0, "archivedCount": 0, "runningCount": 0, "updatableCount": 0, "cacheInvalidated": False,
            }

            async def mutate(conn: Any) -> None:
                if unarchive:
                    # Visibility, destination, order and optional snapshot change
                    # commit together. Reorder against active, not archived peers.
                    await conn.execute(
                        "UPDATE web_conversations SET archived_at=0 WHERE owner_chat_id=? AND conversation_uuid=?",
                        (owner, item_id),
                    )
                await self._tree_reorder_entity(
                    conn, owner=owner, kind=kind, item_id=item_id,
                    target_folder=target, before_id=before_id, after_id=after_id, force_reinsert=unarchive,
                )

            result = await self._tree_apply_snapshot_updates_locked(
                impact,
                update_snapshots=body.get("updateSnapshots") is True,
                mutate=mutate,
            )
        result["unarchived"] = unarchive
        if kind == "conversation" and getattr(self, "collab_groups", None) is not None:
            # Members inherit the lead's directory context, so they move with it.
            await self.collab_groups.follow_lead(item_id, folder_uuid=target, archived_at=0 if unarchive else None)
        organization = await self._tree_move_organization(
            owner, kind=kind, item_id=item_id, target_folder=target,
            old_folder_path=old_folder_path,
        )
        self._invalidate_tree_status(owner)
        await self.audit("web.conversation_tree.move", actor="web", chat_id=owner, ip=request.remote or "", detail={"kind": kind, "id": item_id, "targetFolderId": target, **result})
        return web.json_response({"ok": True, **self._tree_public_impact(impact), **result, "organization": organization})

    async def handle_api_conversation_folder_delete(self, request: web.Request) -> web.Response:
        """Delete only the classification node; content is always migrated, never deleted."""
        session: WebSession = request[_WEB_SESSION_KEY]
        owner = int(session.chat_id)
        folder_id = str(request.match_info.get("folder_uuid") or "").strip()
        body = await self._json_body(request)
        target = str(body.get("targetFolderId") or "").strip()
        row, _folder_metadata = await self._tree_validate_move_target(owner, "folder", folder_id, target)
        folders = await self._tree_context_folders(owner)
        if target == folder_id or target in self._tree_descendants(folder_id, folders):
            return web.json_response({"ok": False, "error": "folder_cycle"}, status=409)
        direct_children = [key for key, value in folders.items() if str(value.get("parent_uuid") or "") == folder_id]
        direct_conversations = await self._tree_scalar(
            "SELECT COUNT(*) FROM web_conversations WHERE owner_chat_id=? AND COALESCE(folder_uuid,'')=?",
            (owner, folder_id),
        )
        if (direct_children or direct_conversations) and "targetFolderId" not in body:
            return web.json_response({"ok": False, "error": "folder_not_empty", "childFolderCount": len(direct_children), "conversationCount": direct_conversations}, status=409)
        async with self._conversation_tree_lock:
            impact = await self._tree_change_impact(owner, kind='delete', item_id=folder_id, target_folder_id=target)
            if body.get("impactOnly") is True:
                return web.json_response({"ok": True, **self._tree_public_impact(impact), "nonEmpty": bool(direct_children or direct_conversations)})

            async def mutate(conn: Any) -> None:
                await conn.execute(
                    "UPDATE web_conversation_folders SET parent_uuid=?, updated_at=? WHERE owner_chat_id=? AND parent_uuid=?",
                    (target, now_ts(), owner, folder_id),
                )
                await conn.execute(
                    "UPDATE web_conversations SET folder_uuid=? WHERE owner_chat_id=? AND folder_uuid=?",
                    (target, owner, folder_id),
                )
                await conn.execute(
                    "DELETE FROM web_conversation_folders WHERE owner_chat_id=? AND folder_uuid=?",
                    (owner, folder_id),
                )
            result = await self._tree_apply_snapshot_updates_locked(
                impact, update_snapshots=body.get("updateSnapshots") is True, mutate=mutate
            )
        self._invalidate_tree_status(owner)
        await self.audit("web.conversation_folder.delete", actor="web", chat_id=owner, ip=request.remote or "", detail={"folderId": folder_id, "targetFolderId": target, **result})
        return web.json_response({"ok": True, **self._tree_public_impact(impact), **result})
