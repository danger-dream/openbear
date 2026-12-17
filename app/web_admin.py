"""OpenBear 内置 Web 管理服务。"""
from __future__ import annotations

import asyncio
import contextlib
import time
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from aiogram import Bot
from aiohttp import web

from app.assistant import changes as assistant_changes
from app.assistant import conversations as assistant_conversations
from app.assistant.page import PageBridge, page_registry
from app.config import Config
from app.control_actions import schedule_openbear_restart
from app.db.engine import DB
from app.interaction_telegram import InteractionTelegram
from app.operation_locks import ChatOperationLocks
from app.agents.dao import AgentDAO
from app.agents.control import AgentControlService
from app.runtime.scheduler import ControllerRuns, ExecutionScheduler
from app.user_interactions import InteractionService
from app.web_console.access_log import access_logger
from app.web_console.artifacts_api import WebAdminArtifactsMixin
from app.web_console.extensions_api import WebAdminExtensionsMixin
from app.web_console.auth_api import WebAdminAuthMixin
from app.web_console.chat_api import WebAdminChatHandlersMixin
from app.web_console.collab_api import WebAdminCollabMixin
from app.web_console.chat_runtime import WebAdminChatRunMixin
from app.web_console.chat_state import WebAdminChatStateMixin
from app.web_console.prompt_suggestions import WebAdminPromptSuggestionsMixin
from app.web_console.config_api import WebAdminSettingsChannelsMixin
from app.web_console.conversation_overview import WebAdminConversationOverviewMixin
from app.web_console.conversation_prompt import WebAdminConversationPromptMixin
from app.web_console.conversation_batch import WebAdminConversationBatchMixin
from app.web_console.conversation_retention import WebAdminConversationRetentionMixin
from app.web_console.conversation_files import WebAdminConversationFilesMixin
from app.web_console.prompt_policy import PromptPolicyMixin
from app.web_console.context_editor import WebAdminContextEditorMixin
from app.web_console.conversation_tree import WebAdminConversationTreeMixin
from app.web_console.conversations import WebAdminConversationsMixin
from app.web_console.core import (
    _COOKIE,
    _LOGIN_FAIL_LIMIT,
    _LOGIN_NONCE_COOKIE,
    _STATE_WEB_SECRET,
    _WEB_FRONTEND_EVENT_LOG_DIR,
    _WEB_SESSION_KEY,
    _WEB_WS_AUDIT_LOG_DIR,
    WebSession,
    _ChannelTestJob,
    _human_bytes,
    _json,
    _log_web_frontend_event,
    _log_web_ws_audit,
    _MCPServerNotFoundError,
    _origin_key,
    _parse_ts,
    _safe_upload_name,
    _sha256,
    _usage_cost_usd,
    _usage_json,
    _usage_sum,
    _web_media_kind,
    _web_operation_event_key,
    _web_operation_event_uuid,
    log,
)
from app.web_console.live_stream import (
    _WebDBPersister,
    _WebLiveStream,
    _WebStreamRenderer,
)
from app.web_console.memory_api import WebAdminMemoryMixin
from app.web_console.message_visibility import WebAdminMessageVisibilityMixin
from app.web_console.operation_store import WebAdminOperationsMixin
from app.web_console.agents_api import WebAdminAgentsMixin
from app.web_console.realtime import WebAdminRealtimeMixin
from app.web_console.reference_api import WebAdminReferenceMixin
from app.web_console.routing import WebAdminAppMixin
from app.web_console.system_mcp_api import WebAdminSystemMcpMixin
from app.web_console.statistics_api import WebAdminStatisticsMixin
from app.web_console.task_memory_api import WebAdminTaskMemoryMixin
from app.web_console.work_items_api import WebAdminWorkItemsMixin
from app.web_console.notes_api import WebAdminNotesMixin
from app.web_console.kb_notes_api import WebAdminKBNotesMixin
from app.web_console.update_api import WebAdminUpdateMixin
from app.web_console.uploads import WebAdminUploadsMixin
from app.web_console.webhooks_api import WebhookPropertiesMixin
from app.web_task_telegram import WebTaskTelegramNotifier
from app.web_push import BrowserPush
from app.web_console.push_api import WebAdminPushMixin
from app.web_telegram_replies import WebTelegramReplies


class WebAdminServer(
    WebAdminCollabMixin,
    PromptPolicyMixin,
    WebhookPropertiesMixin,
    WebAdminPushMixin,
    WebAdminAppMixin,
    WebAdminRealtimeMixin,
    WebAdminReferenceMixin,
    WebAdminAuthMixin,
    WebAdminArtifactsMixin,
    WebAdminConversationFilesMixin,
    WebAdminExtensionsMixin,
    WebAdminConversationsMixin,
    WebAdminConversationTreeMixin,
    WebAdminConversationRetentionMixin,
    WebAdminConversationBatchMixin,
    WebAdminConversationOverviewMixin,
    WebAdminConversationPromptMixin,
    WebAdminContextEditorMixin,
    WebAdminOperationsMixin,
    WebAdminMessageVisibilityMixin,
    WebAdminAgentsMixin,
    WebAdminSystemMcpMixin,
    WebAdminStatisticsMixin,
    WebAdminUpdateMixin,
    WebAdminSettingsChannelsMixin,
    WebAdminUploadsMixin,
    WebAdminChatStateMixin,
    WebAdminChatRunMixin,
    WebAdminPromptSuggestionsMixin,
    WebAdminChatHandlersMixin,
    WebAdminTaskMemoryMixin,
    WebAdminWorkItemsMixin,
    WebAdminNotesMixin,
    WebAdminKBNotesMixin,
    WebAdminMemoryMixin,
):
    def __init__(
        self,
        config: Config,
        db: DB,
        bot: Bot | None,
        *,
        operation_locks: ChatOperationLocks | None = None,
        control_actions: Any = None,
        runs: Any = None,
        llm_factory: Any = None,
        model_selection: Any = None,
        agents: AgentControlService | None = None,
        tools: Any = None,
        messages: Any = None,
        config_store: Any = None,
        models_dev_catalog: Any = None,
        apply_config_hook: Callable[[Config], None] | None = None,
        mcp_reload_hook: Callable[[], Awaitable[dict[str, Any]]] | None = None,
        mcp_agent_access_hook: Callable[[str], Awaitable[dict[str, Any]]] | None = None,
    ) -> None:
        self.config = config
        self.db = db
        self.bot = bot
        self.operation_locks = operation_locks or ChatOperationLocks()
        self.control_actions = control_actions
        # Both role facades must use the same scheduler even in standalone Web setup.
        self.runtime = agents.scheduler if agents is not None else (
            runs.scheduler if runs is not None else ExecutionScheduler())
        if runs is not None and runs.scheduler is not self.runtime:
            if runs.count():
                raise RuntimeError("cannot rebind an active controller scheduler")
            runs.scheduler = self.runtime
        self.runs = runs if runs is not None else ControllerRuns(self.runtime)
        self.llm_factory = llm_factory
        self.model_selection = model_selection
        self.agents = agents or AgentControlService(AgentDAO(db), scheduler=self.runtime)
        self.agent_dao = self.agents.dao
        self.mcp = None
        self.tools = tools
        self.messages = messages
        self.config_store = config_store
        # Kept as a separate cache service rather than a config field: external
        # catalog data must never be serialized with API keys or routing settings.
        self.models_dev_catalog = models_dev_catalog
        self._apply_config_hook = apply_config_hook
        self._mcp_reload_hook = mcp_reload_hook
        self._mcp_agent_access_hook = mcp_agent_access_hook
        self.skills_prompt = ""
        # Short-lived owner/range aggregates keep repeat dashboard visits instant
        # without turning the statistics view into a stale materialized ledger.
        self._statistics_cache: dict[tuple[int, int, str], tuple[float, dict[str, Any]]] = {}
        self._statistics_inflight: dict[tuple[int, int, str], asyncio.Task[dict[str, Any]]] = {}
        self._statistics_cache_lock = asyncio.Lock()
        self.skills_count = 0
        self.workspace_dir = str((Path.cwd() / "workspace").resolve())
        self._memory_operation_lock = asyncio.Lock()
        self._web_conversation_create_lock = asyncio.Lock()
        self._conversation_tree_lock = asyncio.Lock()
        self.started_at = time.time()
        self._web_operation_locks: dict[str, asyncio.Lock] = {}
        self._web_live_streams: dict[str, _WebLiveStream] = {}
        # Foreground turn startup spans several awaited steps: persist accepted,
        # persist the user operation, create the controller task, then register
        # it in ControllerRuns. Reconciliation must not classify that short window
        # as a stale inactive run merely because process-local facts are not all
        # visible yet. Values are turn UUID sets so concurrent starters cannot
        # clear each other's guard.
        self._web_starting_turns: dict[str, set[str]] = {}
        self._web_steering_handoffs: set[asyncio.Task[Any]] = set()
        self._web_stopping = False
        self._web_task_notification_locks: dict[int, asyncio.Lock] = {}
        self._web_task_notification_pending: dict[str, list[dict[str, Any]]] = {}
        self._web_task_notification_deferred: dict[str, list[dict[str, Any]]] = {}
        self._web_task_notification_workers: set[str] = set()
        self._web_conversation_title_tasks: dict[str, asyncio.Task[Any]] = {}
        self._web_prompt_suggestion_tasks: dict[str, asyncio.Task[Any]] = {}
        self._web_frame_prune_task: asyncio.Task[Any] | None = None
        self._conversation_retention_task: asyncio.Task[Any] | None = None
        self._web_notification_recovery_task: asyncio.Task[Any] | None = None
        # One event/queue per Web conversation keeps the original controller run
        # asleep (not exited) while its detached Agents work. User interruptions
        # and Agent notifications wake that same root turn immediately.
        self._web_controller_wake_events: dict[str, asyncio.Event] = {}
        self._web_controller_notifications: dict[str, list[dict[str, Any]]] = {}
        self._web_held_notification_claims: dict[object, set[str]] = {}
        self._web_stop_markers: dict[str, int] = {}
        self._web_stopped_task_uuids: dict[str, set[str]] = {}
        self.interactions = InteractionService(db)
        self.interactions.add_listener(self._interaction_changed)
        self.browser_push = BrowserPush(db, managed=config.managed)
        self.interactions.add_listener(self.browser_push.on_interaction)
        # Compatibility aliases; all mutations go through the shared service.
        self._web_confirmations = self.interactions.pending
        self._web_confirm_by_conversation = self.interactions.by_conversation
        self._channel_test_jobs: dict[str, _ChannelTestJob] = {}
        self.web_task_telegram = None
        self.telegram_replies = None
        self.interaction_telegram = None
        if not config.managed.enabled:
            self.web_task_telegram = WebTaskTelegramNotifier(config, db, bot)
            self.telegram_replies = WebTelegramReplies(config, db, bot, self._submit_telegram_reply)
            self.interaction_telegram = InteractionTelegram(config, db, bot, self.interactions)
            self.interactions.add_listener(self.interaction_telegram.on_interaction)
        self.update_service = None
        self.page_bridge = PageBridge(lambda: self.config.assistant.page_action_timeout_s,
                                      lambda conversation_uuid: assistant_conversations.scope_by_uuid(self.db, conversation_uuid))
        self.page_tools = page_registry(self.page_bridge)
        self._secret_usage_task: asyncio.Task[Any] | None = None
        self._resource_change_unsubscribe: Callable[[], None] | None = None
        self._runner: web.AppRunner | None = None
        self._site: web.TCPSite | None = None

    async def start(self) -> None:
        if not self.config.web.enabled:
            return
        self._web_stopping = False
        if not self.config.managed.enabled:
            await self.ensure_secret_key()
        app = self.make_app()
        self._runner = web.AppRunner(app, access_log_class=access_logger(app))
        await self._runner.setup()
        self._site = web.TCPSite(self._runner, self.config.web.host, self.config.web.port)
        if self.interaction_telegram:
            await self.interaction_telegram.start()
        if self.web_task_telegram:
            await self.web_task_telegram.start()
        await self._site.start()
        await self._recover_web_task_notifications(reset_processing=True)
        if self.telegram_replies:
            await self.telegram_replies.start()

        async def _notification_recovery_loop() -> None:
            from app.lifecycle import wait_for_startup
            await wait_for_startup(self)
            while True:
                await asyncio.sleep(60)
                try:
                    await self._recover_web_task_notifications()
                except asyncio.CancelledError:
                    raise
                except Exception:
                    log.exception("恢复 Web task notification outbox 失败")

        self._web_notification_recovery_task = asyncio.create_task(
            _notification_recovery_loop(),
            name="web-task-notification-recovery",
        )

        async def _frame_retention_loop() -> None:
            from app.lifecycle import wait_for_startup
            await wait_for_startup(self)
            # Retention must not compete with startup recovery on every restart.
            delay = 86_400
            frames_done = False
            deleted = 0
            while True:
                await asyncio.sleep(delay)
                try:
                    if not frames_done:
                        deleted += await self._prune_web_event_frames()
                        if getattr(self, "_web_event_frame_retention_pending", False):
                            delay = 1
                            continue
                        frames_done = True
                    delay = 86_400
                    await self.interactions.prune()
                    notification_deleted = await self._prune_web_task_notification_history()
                    tg_runs_deleted, tg_deliveries_deleted = await self.web_task_telegram.prune() if self.web_task_telegram else (0, 0)
                    push_runs_deleted, push_deliveries_deleted = await self.browser_push.prune()
                    if deleted or notification_deleted or tg_runs_deleted or tg_deliveries_deleted or push_runs_deleted or push_deliveries_deleted:
                        log.info(
                            "已清理过期 Web 运行历史",
                            event_frames=deleted,
                            task_notifications=notification_deleted,
                            telegram_notification_runs=tg_runs_deleted,
                            telegram_notification_deliveries=tg_deliveries_deleted,
                            browser_push_runs=push_runs_deleted,
                            browser_push_deliveries=push_deliveries_deleted,
                        )
                    deleted = 0
                    if any(getattr(owner, "_maintenance_cursors", None) for owner in (
                        self, self.interactions, self.web_task_telegram, self.browser_push,
                    )):
                        delay = 1
                    else:
                        frames_done = False
                except asyncio.CancelledError:
                    raise
                except Exception:
                    delay = 300
                    log.exception("清理 Web Event Frames 失败")

        self._web_frame_prune_task = asyncio.create_task(
            _frame_retention_loop(),
            name="web-event-frame-retention",
        )
        self._conversation_retention_task = asyncio.create_task(
            self._conversation_retention_loop(),
            name="web-conversation-retention",
        )

        async def _secret_usage_backfill() -> None:
            from app.lifecycle import wait_for_startup
            from app.memory import secret_usage
            await wait_for_startup(self)
            try:
                await secret_usage.backfill(self.db)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("回填凭证最近使用时间失败")

        self._secret_usage_task = asyncio.create_task(_secret_usage_backfill(), name="secret-usage-backfill")
        self._resource_change_unsubscribe = assistant_changes.on_change(self._broadcast_resource_change)
        log.info("Web 管理服务已启动", host=self.config.web.host, port=self.config.web.port)

    async def _broadcast_resource_change(self, packet: dict[str, Any]) -> None:
        hub = getattr(self, "global_realtime", None)
        if hub is not None:
            hub.broadcast(packet)

    async def stop(self) -> None:
        # Close admission before any await: controller done callbacks can run
        # throughout shutdown, including after the runner registry is drained.
        self._web_stopping = True

        async def close(name, operation):
            try:
                await operation()
            except (Exception, asyncio.CancelledError):
                log.exception("Web 组件关停失败，继续释放其他资源", 组件=name)

        if self._web_notification_recovery_task is not None:
            self._web_notification_recovery_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._web_notification_recovery_task
            self._web_notification_recovery_task = None
        if self._web_frame_prune_task is not None:
            self._web_frame_prune_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._web_frame_prune_task
            self._web_frame_prune_task = None
        if self._conversation_retention_task is not None:
            self._conversation_retention_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._conversation_retention_task
            self._conversation_retention_task = None
        if self._secret_usage_task is not None:
            self._secret_usage_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._secret_usage_task
            self._secret_usage_task = None
        if self._resource_change_unsubscribe is not None:
            self._resource_change_unsubscribe()
            self._resource_change_unsubscribe = None
        # Stop accepting browser work first, then let every registered controller
        # unwind while SQLite and the live operation sink are still available.
        # Closing DB before these tasks receive CancelledError leaves active Web
        # run/status/reasoning operations durable across restart.
        if self._runner is not None:
            # cleanup() stops all sites and drains already-accepted HTTP/WS
            # handlers. Do this before snapshotting ControllerRuns so an in-flight
            # composer POST cannot register a new controller after cancellation.
            await close("http-runner", self._runner.cleanup)
            self._runner = None
            self._site = None
        if self.telegram_replies:
            await close("telegram-replies", self.telegram_replies.stop)
        # Handoffs are not controller runners yet. Stop them first so none can
        # register a new controller after cancel_all_and_wait takes its snapshot.
        handoffs = list(self._web_steering_handoffs)
        for task in handoffs:
            task.cancel()
        if handoffs:
            await asyncio.gather(*handoffs, return_exceptions=True)
        self._web_steering_handoffs.clear()
        if self.runs is not None:
            await close("controller-runs", self.runs.cancel_all_and_wait)
        await close("interactions", self.interactions.stop)
        if self.interaction_telegram:
            await close("interaction-telegram", self.interaction_telegram.stop)
        if self.web_task_telegram:
            await close("web-task-telegram", self.web_task_telegram.stop)
        title_tasks = [task for task in self._web_conversation_title_tasks.values() if not task.done()]
        for task in title_tasks:
            task.cancel()
        if title_tasks:
            await asyncio.gather(*title_tasks, return_exceptions=True)
        self._web_conversation_title_tasks.clear()
        workers = [
            task for task in asyncio.all_tasks()
            if task is not asyncio.current_task()
            and not task.done()
            and str(task.get_name() or "").startswith("web-task-notification-")
        ]
        for task in workers:
            task.cancel()
        if workers:
            await asyncio.gather(*workers, return_exceptions=True)

    def apply_config(self, config: Config, *, llm_factory: Any = None,
                     model_selection: Any = None, tools: Any = None) -> None:
        """同步运行期配置快照，避免 Web 管理端继续使用旧模型/旧记忆身份。"""
        old_web = (self.config.web.enabled, self.config.web.host, self.config.web.port)
        new_web = (config.web.enabled, config.web.host, config.web.port)
        self.config = config
        if self.web_task_telegram:
            self.web_task_telegram.apply_config(config)
        if self.telegram_replies:
            self.telegram_replies.apply_config(config)
        if self.interaction_telegram:
            self.interaction_telegram.apply_config(config)
        self.llm_factory = llm_factory
        self.model_selection = model_selection
        if tools is not None:
            self.tools = tools
        if self._runner is not None and old_web != new_web:
            log.warning(
                "Web 监听配置已更新；host/port/enabled 需重启服务后完全生效",
                旧配置=old_web,
                新配置=new_web,
            )


__all__ = [
    "WebAdminServer",
    "WebSession",
    "_COOKIE",
    "_LOGIN_FAIL_LIMIT",
    "_LOGIN_NONCE_COOKIE",
    "_MCPServerNotFoundError",
    "_STATE_WEB_SECRET",
    "_WEB_FRONTEND_EVENT_LOG_DIR",
    "_WEB_SESSION_KEY",
    "_WEB_WS_AUDIT_LOG_DIR",
    "_WebDBPersister",
    "_WebLiveStream",
    "_WebStreamRenderer",
    "_human_bytes",
    "_json",
    "_log_web_frontend_event",
    "_log_web_ws_audit",
    "_origin_key",
    "_parse_ts",
    "_safe_upload_name",
    "_sha256",
    "_usage_cost_usd",
    "_usage_json",
    "_usage_sum",
    "_web_media_kind",
    "_web_operation_event_key",
    "_web_operation_event_uuid",
    "log",
    "schedule_openbear_restart",
]
