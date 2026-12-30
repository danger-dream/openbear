"""Restart-safe Telegram notifications for long-running Web Agent turns."""
from __future__ import annotations

import asyncio
import contextlib
import html
import json
import re
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse

from aiogram import Bot
from aiogram.exceptions import TelegramBadRequest, TelegramForbiddenError, TelegramRetryAfter

from app import notifications, telegram_ui
from app.agents.schemas import TERMINAL_TASK_STATUSES, agent_notification_status
from app.config import Config, WebTaskNotificationsConfig
from app.db.engine import DB
from app.db.maintenance import prune_rows
from app.html_chunking import split_html_chunks
from app.lifecycle import wait_for_startup
from app.logging import get_logger
from app.telegram_ui import send_rich
from app.web_telegram_replies import bind_message, link_keyboard, reply_keyboard
from app.webhooks.repository import one
from app.work_items import WorkItemsDAO

log = get_logger("web_task_telegram")

_TERMINAL_STATUSES = {"completed", "failed", "interrupted", "short"}
_AGENT_TERMINAL = {*TERMINAL_TASK_STATUSES, 'partial'}
# Creation/continuation starts a task; AgentMessage only reports an existing
# task's state while delivering guidance, not a new lifecycle transition.
_AGENT_TASK_TOOLS = {"Agent", "AgentContinue"}
_MAX_DELIVERY_ATTEMPTS = 5


def _now() -> int:
    return int(time.time())


def _json_loads(value: Any, default: Any) -> Any:
    try:
        parsed = json.loads(str(value or ""))
    except Exception:
        return default
    return parsed


def agent_event(event: dict[str, Any]) -> dict[str, Any] | None:
    kind = event.get('type')
    nested = event.get("payload") if isinstance(event.get("payload"), dict) else event
    if kind == "tool_result" and str(event.get("name") or "") in _AGENT_TASK_TOOLS:
        parsed_result = _json_loads(event.get("result"), {})
        if isinstance(parsed_result, dict):
            nested = parsed_result
    task = nested.get("task") if isinstance(nested.get("task"), dict) else {}
    tool_name = str(event.get("name") or nested.get("toolName") or "")
    task_uuid = str(task.get("taskUuid") or nested.get("taskUuid") or event.get("taskUuid") or "").strip()
    # A detached completion patch copies the previous snapshot. Older compact
    # notifications only replace top-level status; task.status may still be running.
    if kind == 'task_notification':
        status = agent_notification_status(event) or agent_notification_status(nested)
    elif nested.get('completedByTaskNotification'):
        status = agent_notification_status(nested)
    else:
        status = str(task.get("status") or nested.get("status") or event.get("status") or "").strip()
    if (tool_name in _AGENT_TASK_TOOLS or kind == "task_notification") and task_uuid:
        payload = {
            "taskUuid": task_uuid,
            "title": _safe_text(task.get("title") or task.get("displayName") or nested.get("title") or "", 120),
            "status": status,
        }
        if task_uuid.startswith("collab:"):
            # A conversation-request result always reports status=completed; only its
            # summary carries the receiver and the real request state.
            payload.update(source="collab", title=_safe_text(nested.get("summary") or payload["title"], 120))
        return payload
    return None


async def observed_agent(conn, event):
    agent = agent_event(event)
    if agent and event.get('type') == 'task_notification' and agent['status'] in _AGENT_TERMINAL:
        # The notice frame precedes the detached Agent operation's durable
        # terminal tool_progress. Wait for that frame and its read watermark.
        # N-1 tasks without an Agent operation still get their notification.
        if await one(conn, '''SELECT 1 FROM web_operations WHERE conversation_uuid=? AND op_id=?
                AND op_type='agent' AND lifecycle<>'terminal' ''',
                (event.get('conversationUuid'), 'agent:' + agent['taskUuid'])):
            return None
    return agent


def _safe_text(value: Any, limit: int = 160) -> str:
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    return text[:limit]


def _duration(seconds: int) -> str:
    seconds = max(0, int(seconds or 0))
    hours, rem = divmod(seconds, 3600)
    minutes, secs = divmod(rem, 60)
    if hours:
        return f"{hours}小时{minutes:02d}分{secs:02d}秒"
    if minutes:
        return f"{minutes}分{secs:02d}秒"
    return f"{secs}秒"


def _safe_link(url: str) -> str:
    value = str(url or "").strip()
    parsed = urlparse(value)
    return value if parsed.scheme.lower() in {"http", "https"} and parsed.netloc else ""


def _inline_markdown(value: str) -> str:
    """Convert a conservative Markdown subset after escaping all model text."""
    source = str(value or "")
    codes: list[str] = []

    def stash_code(match: re.Match[str]) -> str:
        codes.append(f"<code>{html.escape(match.group(1), quote=False)}</code>")
        return f"\x00CODE{len(codes) - 1}\x00"

    source = re.sub(r"`([^`\n]+)`", stash_code, source)
    escaped = html.escape(source, quote=False)

    def link(match: re.Match[str]) -> str:
        label = match.group(1)
        url = html.unescape(match.group(2))
        safe = _safe_link(url)
        return f'<a href="{html.escape(safe, quote=True)}">{label}</a>' if safe else label

    escaped = re.sub(r"\[([^\]\n]+)\]\(([^)\s]+)\)", link, escaped)
    escaped = re.sub(r"\*\*([^*\n]+)\*\*", r"<b>\1</b>", escaped)
    escaped = re.sub(r"__([^_\n]+)__", r"<b>\1</b>", escaped)
    escaped = re.sub(r"~~([^~\n]+)~~", r"<s>\1</s>", escaped)
    escaped = re.sub(r"(?<!\*)\*([^*\n]+)\*(?!\*)", r"<i>\1</i>", escaped)
    for index, code in enumerate(codes):
        escaped = escaped.replace(f"\x00CODE{index}\x00", code)
    return escaped


def markdown_to_telegram_blocks(markdown: str) -> list[str]:
    """Return individually valid Telegram HTML blocks.

    Raw HTML is always escaped. Fenced code and table-like rows are rendered as
    preformatted text; all other formatting uses the Telegram-safe subset.
    """
    lines = str(markdown or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    blocks: list[str] = []
    paragraph: list[str] = []
    i = 0

    def flush_paragraph() -> None:
        if not paragraph:
            return
        text = "\n".join(paragraph).strip()
        paragraph.clear()
        if not text:
            return
        # Keep each block small enough for progressive Rich Message edits.
        while len(text) > 1800:
            cut = text.rfind("。", 0, 1800)
            if cut < 600:
                cut = text.rfind("\n", 0, 1800)
            if cut < 600:
                cut = 1800
            else:
                cut += 1
            blocks.append(_inline_markdown(text[:cut]))
            text = text[cut:].lstrip()
        if text:
            blocks.append(_inline_markdown(text))

    while i < len(lines):
        line = lines[i]
        if line.lstrip().startswith("```"):
            flush_paragraph()
            language = line.lstrip()[3:].strip()
            code_lines: list[str] = []
            i += 1
            while i < len(lines) and not lines[i].lstrip().startswith("```"):
                code_lines.append(lines[i])
                i += 1
            code = "\n".join(code_lines) or " "
            for start in range(0, len(code), 5000):
                piece = html.escape(code[start:start + 5000], quote=False)
                cls = f' class="language-{html.escape(language, quote=True)}"' if language and start == 0 else ""
                blocks.append(f"<pre><code{cls}>{piece}</code></pre>")
            i += 1
            continue
        if not line.strip():
            flush_paragraph()
            i += 1
            continue
        if line.startswith("|") and i + 1 < len(lines) and re.match(r"^\s*\|?[\s:|-]+\|?\s*$", lines[i + 1]):
            flush_paragraph()
            table = [line, lines[i + 1]]
            i += 2
            while i < len(lines) and "|" in lines[i] and lines[i].strip():
                table.append(lines[i])
                i += 1
            table_text = "\n".join(table)
            for start in range(0, len(table_text), 5000):
                blocks.append(f"<pre>{html.escape(table_text[start:start + 5000], quote=False)}</pre>")
            continue
        heading = re.match(r"^\s{0,3}#{1,6}\s+(.+)$", line)
        if heading:
            flush_paragraph()
            blocks.append(f"<b>{_inline_markdown(heading.group(1))}</b>")
            i += 1
            continue
        if line.lstrip().startswith(">"):
            flush_paragraph()
            quote_lines: list[str] = []
            while i < len(lines) and lines[i].lstrip().startswith(">"):
                quote_lines.append(lines[i].lstrip()[1:].lstrip())
                i += 1
            blocks.append(f"<blockquote>{_inline_markdown(chr(10).join(quote_lines))}</blockquote>")
            continue
        item = re.match(r"^\s*(?:[-*+]\s+|\d+[.)]\s+)(.+)$", line)
        if item:
            flush_paragraph()
            marker = "•" if not re.match(r"^\s*\d+", line) else re.match(r"^\s*(\d+)", line).group(1) + "."  # type: ignore[union-attr]
            blocks.append(f"{marker} {_inline_markdown(item.group(1))}")
            i += 1
            continue
        paragraph.append(line)
        i += 1
    flush_paragraph()
    return blocks or ["…"]


def _rich_pages(blocks: list[str], limit: int = 28_000) -> list[list[str]]:
    pages: list[list[str]] = []
    current: list[str] = []
    size = 0
    for block in blocks:
        extra = len(block) + (2 if current else 0)
        if current and size + extra > limit:
            pages.append(current)
            current, size = [], 0
        current.append(block)
        size += len(block) + (2 if len(current) > 1 else 0)
    if current:
        pages.append(current)
    return pages or [["…"]]


@dataclass(slots=True)
class Delivery:
    id: int
    root_turn_uuid: str
    event_type: str
    payload: dict[str, Any]
    attempts: int
    message_ids: tuple[int, ...]


class WebTaskTelegramNotifier:
    def __init__(self, config: Config, db: DB, bot: Bot) -> None:
        self.config = config
        self.db = db
        self.bot = bot
        self._worker: asyncio.Task[Any] | None = None
        self._wake = asyncio.Event()

    def apply_config(self, config: Config) -> None:
        self.config = config
        self._wake.set()

    async def start(self) -> None:
        now = _now()
        # Upgrade existing webhook channel runs using their durable assignment
        # identity before applying recovery policy; ordinary turns stay ordinary.
        await self.db.conn.execute(
            "INSERT OR IGNORE INTO webhook_notification_routes(root_turn_uuid,notification_key,created_at_ms) SELECT root_turn_uuid,notification_key,? FROM webhook_assignments WHERE origin_kind='webhook' AND notification_key IS NOT NULL",
            (now * 1000,),
        )
        await self.db.conn.execute(
            "UPDATE web_tg_notification_outbox SET state=CASE WHEN root_turn_uuid IN (SELECT root_turn_uuid FROM webhook_notification_routes) THEN 'unknown' ELSE 'pending' END, updated_at=? WHERE state='processing'",
            (now,),
        )
        await self.db.conn.commit()
        cur = await self.db.conn.execute('''SELECT r.root_turn_uuid,o.status,
                json_extract(o.payload_json,'$.terminalAtMs') AS terminal_ms
            FROM web_tg_notification_runs r LEFT JOIN web_operations o
              ON o.conversation_uuid=r.conversation_uuid AND o.op_id='run:'||r.root_turn_uuid
              AND o.op_type='run' AND o.lifecycle='terminal'
            WHERE r.status='running' ORDER BY r.started_at''')
        for row in await cur.fetchall():
            await self.recover_run(row['root_turn_uuid'], row['status'], int(row['terminal_ms'] or 0) // 1000)
        self._worker = asyncio.create_task(self._worker_loop(), name="web-tg-notification-worker")
        self._wake.set()

    async def recover_run(self, root: str, status: str | None, ended: int) -> None:
        """Settle stale TG ownership before the journal looks for a terminal delivery."""
        if not await one(self.db.conn, "SELECT 1 FROM web_tg_notification_runs WHERE root_turn_uuid=? AND status='running'", (root,)):
            return
        await self.db.conn.execute(
            "UPDATE web_tg_notification_outbox SET state='cancelled', updated_at=? WHERE root_turn_uuid=? AND state IN ('pending','processing')",
            (_now(), root),
        )
        await self.db.conn.commit()
        await self.finish(root, status if status in ('completed', 'failed') else 'interrupted', ended_at=ended)

    async def prune(self, *, keep_days: int = 90) -> tuple[int, int]:
        cutoff = _now() - max(7, int(keep_days)) * 86_400
        outbox_deleted = await prune_rows(
            self, "web_tg_notification_outbox", "state IN ('sent','cancelled','failed') AND updated_at<?", (cutoff,),
        )
        runs_deleted = await prune_rows(
            self, "web_tg_notification_runs",
            """status IN ('completed','failed','interrupted','short') AND updated_at<?
               AND NOT EXISTS (
                   SELECT 1 FROM web_tg_notification_outbox AS outbox
                   WHERE outbox.root_turn_uuid=web_tg_notification_runs.root_turn_uuid
               )""", (cutoff,),
        )
        return runs_deleted, outbox_deleted

    async def send_test(self, owner_chat_id: int) -> int:
        owner = int(owner_chat_id or 0)
        whitelist = {int(value) for value in self.config.telegram.whitelist_ids}
        if owner <= 0 or owner not in whitelist:
            raise ValueError("owner_not_whitelisted")
        if not await notifications.enabled(self.db.conn, owner, 'tg'):
            raise ValueError('target_disabled')
        cfg = self.config.web.task_notifications
        events = "、".join(cfg.events) if cfg.events else "未选择事件"
        message = await send_rich(
            self.bot,
            owner,
            "<b>✅ OpenBear 长任务通知测试成功</b>\n\n"
            f"时长阈值：{int(cfg.threshold_minutes)} 分钟\n"
            f"发送最终回答：{'开启' if cfg.include_result else '关闭'}\n"
            f"通知事件：{html.escape(events)}",
        )
        return int(message.message_id)

    async def stop(self) -> None:
        task = self._worker
        self._worker = None
        if task is None:
            return
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await task

    @staticmethod
    def _direct_reply_config() -> WebTaskNotificationsConfig:
        return WebTaskNotificationsConfig(
            enabled=True, include_result=True,
            events=["task_completed", "task_failed", "task_interrupted"],
        )

    async def enable_direct_reply(self, conversation: dict[str, Any], root: str) -> None:
        """An explicit TG instruction always gets a terminal response, even quickly."""
        run = await self._run(root)
        if run is None:
            await self.register(
                {"runUuid": root, "conversationUuid": conversation["conversation_uuid"], "source": "telegram"},
                owner_chat_id=int(conversation["owner_chat_id"]), internal_chat_id=int(conversation["internal_chat_id"]),
                title=str(conversation.get("title") or "新对话"), model=str(conversation.get("model") or ""),
            )
            return
        cfg = self._run_config(run)
        cfg.enabled, cfg.include_result = True, True
        cfg.events = list(dict.fromkeys([*cfg.events, "task_completed", "task_failed", "task_interrupted"]))
        await self.db.conn.execute(
            "UPDATE web_tg_notification_runs SET direct_reply=1, config_json=?, threshold_at=MIN(threshold_at, ?), updated_at=? WHERE root_turn_uuid=? AND status='running'",
            (cfg.model_dump_json(by_alias=True), _now(), _now(), root),
        )
        await self.db.conn.commit()

    async def send_notice(
        self, key: str, *, owner_chat_id: int, title: str, text: str, link: tuple[str, str] | None = None,
        conversation_uuid: str = "", internal_chat_id: int = 0, text_html: bool = False, conn=None,
    ) -> bool:
        """Queue a notice that is not the result of a task turn.

        It shares the durable outbox (one delivery per key, retries) but renders
        only its own title and text, never the task-completion layout. With a
        conversation, Telegram replies to it still route into that conversation.
        """
        owner = int(owner_chat_id or 0)
        if not key or owner <= 0 or owner not in {int(value) for value in self.config.telegram.whitelist_ids}:
            return False
        if not await notifications.enabled(conn or self.db.conn, owner, 'tg'):
            return False
        now = _now()
        await (conn or self.db.conn).execute(
            """
            INSERT OR IGNORE INTO web_tg_notification_runs (
              root_turn_uuid, conversation_uuid, owner_chat_id, internal_chat_id,
              title, model, status, config_json, result_text, started_at,
              threshold_at, completed_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, '', 'completed', '{}', '', ?, ?, ?, ?, ?)
            """,
            (key, str(conversation_uuid or ""), owner, int(internal_chat_id or owner), _safe_text(title, 200), now, now, now, now, now),
        )
        payload: dict[str, Any] = {"title": _safe_text(title, 120), "text": str(text or "")[:3500]}
        if text_html:
            # Already Telegram HTML, escaped by the caller; only short texts, so the cut above never splits a tag.
            payload["html"] = True
        if link:
            payload["link"] = {"path": link[0], "label": link[1]}
        await self._queue_event(key, "notice", "notice", payload, deliver_after=now, conn=conn)
        return True

    async def register(self, event: dict[str, Any], *, owner_chat_id: int, internal_chat_id: int, title: str, model: str, config_override: WebTaskNotificationsConfig | None = None) -> None:
        direct = event.get("source") == "telegram"
        cfg = config_override if config_override is not None else self._direct_reply_config() if direct else self.config.web.task_notifications
        if not cfg.enabled or event.get("taskNotificationSilent") or event.get("hidden") or event.get("internal"):
            return
        root = str(event.get("runUuid") or event.get("turnUuid") or "").strip()
        owner = int(owner_chat_id or 0)
        whitelist = {int(value) for value in self.config.telegram.whitelist_ids}
        if not root or owner <= 0 or owner not in whitelist:
            return
        if not direct and not await notifications.enabled(self.db.conn, owner, 'tg'):
            return
        now = _now()
        event_ts_ms = int(event.get("ts") or 0)
        started_at = event_ts_ms // 1000 if event_ts_ms > 0 else now
        threshold_at = started_at if direct or config_override is not None else started_at + int(cfg.threshold_minutes) * 60
        snapshot = cfg.model_dump(by_alias=True)
        await self.db.conn.execute(
            """
            INSERT OR IGNORE INTO web_tg_notification_runs (
              root_turn_uuid, conversation_uuid, owner_chat_id, internal_chat_id,
              title, model, status, config_json, result_text, started_at,
              threshold_at, completed_at, created_at, updated_at, direct_reply
            ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, '', ?, ?, 0, ?, ?, ?)
            """,
            (
                root,
                str(event.get("conversationUuid") or ""),
                owner,
                int(internal_chat_id),
                _safe_text(title, 200),
                _safe_text(model, 120),
                json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")),
                started_at,
                threshold_at,
                now,
                now,
                int(direct),
            ),
        )
        await self.db.conn.commit()
        if "task_started" in cfg.events:
            await self._queue_event(root, "task_started", "task_started", {}, deliver_after=threshold_at)

    async def observe(self, event: dict[str, Any], *, owner_chat_id: int, internal_chat_id: int) -> None:
        kind = str(event.get("type") or "").strip()
        if kind == "accepted":
            if (
                (not self.config.web.task_notifications.enabled and event.get("source") != "telegram")
                or event.get("taskNotificationSilent")
                or event.get("hidden")
                or event.get("internal")
            ):
                return
            cur = await self.db.conn.execute(
                "SELECT title, model FROM web_conversations WHERE conversation_uuid=? LIMIT 1",
                (str(event.get("conversationUuid") or ""),),
            )
            row = await cur.fetchone()
            await self.register(
                event,
                owner_chat_id=owner_chat_id,
                internal_chat_id=internal_chat_id,
                title=str(row["title"] or "新对话") if row else "新对话",
                model=str(row["model"] or "") if row else "",
            )
            return
        root = str(event.get("runUuid") or event.get("rootTurnUuid") or event.get("turnUuid") or "").strip()
        if not root:
            return
        run = await self._run(root)
        if not run or str(run.get("status") or "") != "running":
            return
        if kind == "final" and not event.get("internal") and not event.get("hidden"):
            text = str(event.get("text") or "")
            if text:
                await self.db.conn.execute(
                    "UPDATE web_tg_notification_runs SET result_text=?, updated_at=? WHERE root_turn_uuid=? AND status='running'",
                    (text, _now(), root),
                )
                await self.db.conn.commit()
            return
        if kind == "retry_wait":
            retry = event.get("retry") if isinstance(event.get("retry"), dict) else {}
            if retry.get("active"):
                attempt = int(retry.get("attempt") or retry.get("retry") or retry.get("retryCount") or 0)
                await self._queue_selected(
                    run,
                    "retrying",
                    f"retrying:{attempt or event.get('eventUuid')}",
                    {"attempt": attempt, "delaySeconds": float(retry.get("delaySeconds") or retry.get("delay") or 0)},
                )
            return
        if kind in {"tool_progress", "tool_result", "task_notification"}:
            payload = await observed_agent(self.db.conn, event)
            if payload:
                task_uuid, status = payload['taskUuid'], payload['status']
                if status == "running":
                    await self._queue_selected(run, "agent_started", f"agent_started:{task_uuid}", payload)
                elif status in _AGENT_TERMINAL:
                    await self._queue_selected(run, "agent_finished", f"agent_finished:{task_uuid}:{status}", payload)
            return
        if kind == "error":
            await self.finish(root, "failed")
        elif kind == "stopped":
            await self.finish(root, "interrupted")
        elif kind == "done":
            await self.finish(root, "completed")

    async def finish(self, root_turn_uuid: str, status: str, *, ended_at: int = 0) -> None:
        run = await self._run(root_turn_uuid)
        if not run or str(run.get("status") or "") in _TERMINAL_STATUSES:
            return
        now = ended_at or _now()
        threshold_at = int(run.get("threshold_at") or 0)
        config = self._run_config(run)
        if not config.enabled or now < threshold_at:
            await self.db.conn.execute(
                "UPDATE web_tg_notification_runs SET status='short', completed_at=?, updated_at=? WHERE root_turn_uuid=? AND status='running'",
                (now, now, root_turn_uuid),
            )
            await self.db.conn.execute(
                "UPDATE web_tg_notification_outbox SET state='cancelled', updated_at=? WHERE root_turn_uuid=? AND state IN ('pending','processing')",
                (now, root_turn_uuid),
            )
            await self.db.conn.commit()
            return
        normalized = status if status in {"completed", "failed", "interrupted"} else "failed"
        await self.db.conn.execute(
            "UPDATE web_tg_notification_runs SET status=?, completed_at=?, updated_at=? WHERE root_turn_uuid=? AND status='running'",
            (normalized, now, now, root_turn_uuid),
        )
        await self.db.conn.commit()
        event_type = {"completed": "task_completed", "failed": "task_failed", "interrupted": "task_interrupted"}[normalized]
        if not run['direct_reply'] and not root_turn_uuid.startswith('cron-result:'):
            route = await self.db.conn.execute('SELECT 1 FROM webhook_notification_routes WHERE root_turn_uuid=?', (root_turn_uuid,))
            if not await route.fetchone() and not await notifications.telegram_allowed(
                    self.db.conn, run['owner_chat_id'], 'completed' if normalized == 'completed' else 'failed'):
                return
        result = str(run.get("result_text") or "")
        if normalized == "completed" and config.include_result and result:
            result = await self._with_work_items(run, root_turn_uuid, result)
            # One logical completion message, with metadata and the full answer.
            await self._queue_event(root_turn_uuid, "result", "result", {"text": result, "combined": True}, deliver_after=now)
        elif event_type in config.events:
            await self._queue_event(root_turn_uuid, event_type, event_type, {}, deliver_after=now)
        self._wake.set()

    async def _with_work_items(self, run: dict[str, Any], root_turn_uuid: str, result: str) -> str:
        """The answer followed by the state of the tasks this turn worked on, as plain lines."""
        try:
            lines = await WorkItemsDAO(self.db).turn_status_lines(str(run.get("conversation_uuid") or ""), root_turn_uuid)
        except Exception:
            log.exception("web_task_telegram.work_items_failed", root_turn_uuid=root_turn_uuid)
            return result
        return result.rstrip() + "\n\n" + "\n\n".join(lines) if lines else result

    async def _run(self, root_turn_uuid: str) -> dict[str, Any] | None:
        cur = await self.db.conn.execute(
            "SELECT * FROM web_tg_notification_runs WHERE root_turn_uuid=? LIMIT 1",
            (root_turn_uuid,),
        )
        row = await cur.fetchone()
        return dict(row) if row else None

    @staticmethod
    def _run_config(run: dict[str, Any]) -> WebTaskNotificationsConfig:
        raw = _json_loads(run.get("config_json"), {})
        try:
            return WebTaskNotificationsConfig.model_validate(raw)
        except Exception:
            return WebTaskNotificationsConfig(enabled=False, include_result=False, events=[])

    async def _queue_selected(self, run: dict[str, Any], event_type: str, key: str, payload: dict[str, Any]) -> None:
        cfg = self._run_config(run)
        if not cfg.enabled or event_type not in cfg.events:
            return
        if event_type == 'agent_finished':
            if not await notifications.telegram_allowed(self.db.conn, run['owner_chat_id'], 'agent'):
                return
            # A follow-up run can replay the same detached completion under
            # another root. The journal owns this business key across roots.
            if await one(self.db.conn, 'SELECT 1 FROM notification_events WHERE owner=? AND source_key=?',
                         (run['owner_chat_id'], 'agent:' + payload['taskUuid'])):
                return
        now = _now()
        await self._queue_event(
            str(run.get("root_turn_uuid") or ""),
            event_type,
            key,
            payload,
            deliver_after=max(now, int(run.get("threshold_at") or now)),
        )

    async def _queue_event(self, root: str, event_type: str, key: str, payload: dict[str, Any], *, deliver_after: int, conn=None) -> None:
        if not root:
            return
        now = _now()
        await (conn or self.db.conn).execute(
            """
            INSERT OR IGNORE INTO web_tg_notification_outbox (
              delivery_key, root_turn_uuid, event_type, payload_json, state,
              deliver_after, attempts, telegram_message_ids_json, last_error,
              created_at, updated_at, delivered_at
            ) VALUES (?, ?, ?, ?, 'pending', ?, 0, '[]', '', ?, ?, 0)
            """,
            (
                f"{root}:{key}",
                root,
                event_type,
                json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
                int(deliver_after),
                now,
                now,
            ),
        )
        if conn is None:
            await self.db.conn.commit()
        self._wake.set()

    async def _worker_loop(self) -> None:
        await wait_for_startup(self)
        while True:
            try:
                delivery = await self._claim_due()
                if delivery is None:
                    self._wake.clear()
                    try:
                        await asyncio.wait_for(self._wake.wait(), timeout=2.0)
                    except TimeoutError:
                        pass
                    continue
                await self._deliver(delivery)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("Web 长任务 Telegram 通知 worker 异常")
                await asyncio.sleep(1)

    async def _coalesce_due_buffered(self, now: int) -> None:
        cur = await self.db.conn.execute(
            """
            SELECT outbox.id, outbox.root_turn_uuid, outbox.event_type,
                   outbox.payload_json, outbox.created_at, runs.started_at,
                   d.event_id, d.status='skipped' OR e.read_ms>0 OR e.resolved_ms>0 AS inactive
            FROM web_tg_notification_outbox AS outbox
            JOIN web_tg_notification_runs AS runs
              ON runs.root_turn_uuid=outbox.root_turn_uuid
            LEFT JOIN notification_deliveries d ON d.transport='tg' AND d.transport_id=outbox.id
            LEFT JOIN notification_events e ON e.id=d.event_id
            WHERE outbox.state='pending'
              AND outbox.deliver_after<=?
              AND outbox.created_at<runs.threshold_at
              AND outbox.event_type IN ('task_started','agent_started','agent_finished','retrying')
            ORDER BY outbox.root_turn_uuid, outbox.id
            """,
            (now,),
        )
        grouped: dict[str, list[dict[str, Any]]] = {}
        for row in await cur.fetchall():
            grouped.setdefault(str(row["root_turn_uuid"] or ""), []).append(dict(row))
        for rows in grouped.values():
            if len(rows) < 2:
                continue
            first, rest = rows[0], rows[1:]
            events = [
                {
                    "eventType": str(row.get("event_type") or ""),
                    "eventId": row['event_id'],  # null for original progress, e.g. retrying
                    "payload": _json_loads(row.get("payload_json"), {}),
                    "createdAt": int(row.get("created_at") or 0),
                    "elapsedSeconds": max(0, int(row.get("created_at") or 0) - int(row.get("started_at") or 0)),
                }
                for row in rows if not row['inactive']
            ]
            # Keep one physical outbox row, not one member's read state. Move
            # the receipts before cancellation so ACKs and retries cover every
            # active member. Claim and send can race a later read on any device.
            async with self.db.write_transaction(label='notification-tg-summary') as conn:
                updated = await conn.execute(
                    "UPDATE web_tg_notification_outbox SET event_type='threshold_summary', payload_json=?, updated_at=? WHERE id=? AND state='pending' AND event_type<>'threshold_summary'",
                    (json.dumps({"events": events}, ensure_ascii=False, separators=(",", ":")), now, first['id']),
                )
                if not updated.rowcount:
                    continue
                await conn.executemany("""UPDATE notification_deliveries SET transport_id=?
                    WHERE transport='tg' AND transport_id=? AND status='pending'""",
                    [(first['id'], row['id']) for row in rest])
                await conn.executemany("""UPDATE web_tg_notification_outbox SET state='cancelled', updated_at=?
                    WHERE id=? AND state='pending'""", [(now, row['id']) for row in rest])

    async def _summary_live(self, delivery: Delivery, owner: int) -> bool:
        events = delivery.payload.get('events') or []
        if not events or not await notifications.enabled(self.db.conn, owner, 'tg'):
            return False
        if 'eventId' not in events[0]:  # N-1 summary, only a single linked receipt
            return await notifications.delivery_live(self.db.conn, owner, 'tg', 'tg', delivery.id)
        cur = await self.db.conn.execute('''SELECT d.event_id FROM notification_deliveries d
            JOIN notification_events e ON e.id=d.event_id WHERE d.owner=? AND d.transport='tg'
            AND d.transport_id=? AND d.status='pending' AND e.read_ms=0 AND e.resolved_ms=0''', (owner, delivery.id))
        active = {row['event_id'] for row in await cur.fetchall()}
        kept = [item for item in events if not item['eventId'] or item['eventId'] in active]
        if len(kept) < len(events) and not delivery.message_ids:
            delivery.payload.pop('_telegramPages', None)  # rebuild any unsent retry body
        delivery.payload['events'] = kept
        return bool(kept)

    async def _claim_due(self) -> Delivery | None:
        now = _now()
        await self._coalesce_due_buffered(now)
        cur = await self.db.conn.execute(
            """
            SELECT outbox.* FROM web_tg_notification_outbox AS outbox
            WHERE outbox.state='pending' AND outbox.deliver_after<=?
              AND NOT EXISTS (
                SELECT 1 FROM web_tg_notification_outbox AS earlier
                WHERE earlier.root_turn_uuid=outbox.root_turn_uuid
                  AND earlier.id<outbox.id
                  AND earlier.state IN ('pending','processing')
              )
            ORDER BY outbox.id LIMIT 1
            """,
            (now,),
        )
        row = await cur.fetchone()
        if row is None:
            return None
        delivery_id = int(row["id"])
        result = await self.db.conn.execute(
            "UPDATE web_tg_notification_outbox SET state='processing', attempts=attempts+1, updated_at=? WHERE id=? AND state='pending'",
            (now, delivery_id),
        )
        await self.db.conn.commit()
        if int(result.rowcount or 0) != 1:
            return None
        return Delivery(
            id=delivery_id,
            root_turn_uuid=str(row["root_turn_uuid"] or ""),
            event_type=str(row["event_type"] or ""),
            payload=_json_loads(row["payload_json"], {}),
            attempts=int(row["attempts"] or 0) + 1,
            message_ids=tuple(
                int(item)
                for item in _json_loads(row["telegram_message_ids_json"], [])
                if str(item).isdigit() and int(item) > 0
            ),
        )

    async def _deliver(self, delivery: Delivery) -> None:
        run = await self._run(delivery.root_turn_uuid)
        if not run:
            await self._mark(delivery, "cancelled", "run_not_found")
            return
        cur = await self.db.conn.execute('SELECT 1 FROM webhook_notification_routes WHERE root_turn_uuid=?', (delivery.root_turn_uuid,))
        webhook_owned = await cur.fetchone() is not None
        owner = int(run.get("owner_chat_id") or 0)
        whitelist = {int(value) for value in self.config.telegram.whitelist_ids}
        if owner <= 0 or owner not in whitelist:
            await self._mark(delivery, "failed", "owner_not_whitelisted")
            return
        direct = run['direct_reply'] and delivery.event_type in ('result', 'task_completed', 'task_failed', 'task_interrupted')
        if delivery.event_type == 'threshold_summary':
            active = await self._summary_live(delivery, owner)
        else:
            active = direct or await notifications.delivery_live(self.db.conn, owner, 'tg', 'tg', delivery.id)
        if not active:
            await self._mark(delivery, 'cancelled', 'notice_inactive')
            return
        try:
            if delivery.event_type == "result":
                message_ids = await self._stream_result(delivery, owner, str(delivery.payload.get("text") or ""), run=run)
            elif delivery.event_type == "notice":
                text = str(delivery.payload.get('text') or '')
                body = f"<b>{html.escape(str(delivery.payload.get('title') or ''))}</b>\n\n{text if delivery.payload.get('html') is True else html.escape(text)}"
                message_ids = await self._send_notification_page(delivery, owner, run, 1, body)
            else:
                message_ids = await self._send_notification_page(delivery, owner, run, 1, await self._event_html(run, delivery))
        except asyncio.CancelledError:
            if webhook_owned:
                await asyncio.shield(self._mark(delivery, 'unknown', 'delivery_cancelled_verify_before_retry'))
            raise
        except TelegramRetryAfter as exc:
            await self._retry(delivery, f"rate_limited:{int(exc.retry_after)}", delay=max(1, int(exc.retry_after)))
            return
        except (TelegramForbiddenError, TelegramBadRequest) as exc:
            await self._mark(delivery, "failed", type(exc).__name__)
            return
        except Exception as exc:
            if webhook_owned:
                await self._mark(delivery, 'unknown', type(exc).__name__ + ':verify_before_retry')
            elif delivery.attempts >= _MAX_DELIVERY_ATTEMPTS:
                await self._mark(delivery, "failed", type(exc).__name__)
            else:
                await self._retry(delivery, type(exc).__name__, delay=min(300, 2 ** delivery.attempts))
            return
        now = _now()
        await self.db.conn.execute(
            "UPDATE web_tg_notification_outbox SET state='sent', telegram_message_ids_json=?, last_error='', delivered_at=?, updated_at=? WHERE id=? AND state='processing'",
            (json.dumps(message_ids), now, now, delivery.id),
        )
        await self.db.conn.commit()

    async def _retry(self, delivery: Delivery, error: str, *, delay: int) -> None:
        now = _now()
        await self.db.conn.execute(
            "UPDATE web_tg_notification_outbox SET state='pending', deliver_after=?, last_error=?, updated_at=? WHERE id=? AND state='processing'",
            (now + max(1, int(delay)), _safe_text(error), now, delivery.id),
        )
        await self.db.conn.commit()
        self._wake.set()

    async def _mark(self, delivery: Delivery, state: str, error: str) -> None:
        await self.db.conn.execute(
            "UPDATE web_tg_notification_outbox SET state=?, last_error=?, updated_at=? WHERE id=? AND state='processing'",
            (state, _safe_text(error), _now(), delivery.id),
        )
        await self.db.conn.commit()

    async def _event_html(self, run: dict[str, Any], delivery: Delivery) -> str:
        event = delivery.event_type
        labels = {
            "task_started": ("⏳", "OpenBear 长任务仍在运行"),
            "threshold_summary": ("⏳", "OpenBear 长任务仍在运行"),
            "agent_started": ("🚀", "Agent 已启动"),
            "agent_finished": ("✅", "Agent 执行结束"),
            "retrying": ("⚠️", "模型调用失败，正在重试"),
            "task_completed": ("✅", "OpenBear 任务已完成"),
            "result_ready": ("✅", "OpenBear 任务已完成"),
            "result": ("✅", "OpenBear 任务已完成"),
            "task_failed": ("❌", "OpenBear 任务失败"),
            "task_interrupted": ("⏹", "OpenBear 任务已中断"),
        }
        icon, title = labels.get(event, ("ℹ️", "OpenBear 任务通知"))
        collab = event.startswith("agent_") and delivery.payload.get("source") == "collab"
        if collab:
            icon, title = "💬", "会话请求有结果"
        latest_title = str(run.get("title") or "新对话")
        latest_model = str(run.get("model") or "")
        with contextlib.suppress(Exception):
            cur = await self.db.conn.execute(
                "SELECT title, model FROM web_conversations WHERE conversation_uuid=? LIMIT 1",
                (str(run.get("conversation_uuid") or ""),),
            )
            row = await cur.fetchone()
            if row:
                latest_title = str(row["title"] or latest_title)
                latest_model = str(row["model"] or latest_model)
        elapsed = _duration((_now() if not run.get("completed_at") else int(run.get("completed_at") or 0)) - int(run.get("started_at") or 0))
        lines = [f"<b>{icon} {html.escape(title)}</b>", "", f"会话：{html.escape(_safe_text(latest_title, 120))}"]
        if latest_model:
            lines.append(f"模型：<code>{html.escape(_safe_text(latest_model, 120))}</code>")
        lines.append(f"耗时：{elapsed}")
        payload = delivery.payload
        if collab:
            lines.append(f"会话请求：{html.escape(_safe_text(payload.get('title') or payload.get('taskUuid'), 120))}")
        elif event.startswith("agent_"):
            agent_name = _safe_text(payload.get("title") or payload.get("taskUuid") or "Agent", 100)
            lines.append(f"Agent：{html.escape(agent_name)}")
            if payload.get("status"):
                lines.append(f"状态：<code>{html.escape(_safe_text(payload.get('status'), 40))}</code>")
        elif event == "retrying":
            if int(payload.get("attempt") or 0) > 0:
                lines.append(f"重试：第 {int(payload['attempt'])} 次")
            if float(payload.get("delaySeconds") or 0) > 0:
                lines.append(f"等待：{float(payload['delaySeconds']):g} 秒")
        elif event == "threshold_summary":
            event_labels = {
                "task_started": "任务启动",
                "agent_started": "Agent 启动",
                "agent_finished": "Agent 执行结束",
                "retrying": "模型出错重试",
            }
            lines.extend(["", "此前事件："])
            for item in payload.get("events") if isinstance(payload.get("events"), list) else []:
                item_payload = item.get("payload") if isinstance(item, dict) and isinstance(item.get("payload"), dict) else {}
                label = event_labels.get(str((item or {}).get("eventType") or ""), "任务更新")
                if item_payload.get("source") == "collab":
                    label = "会话请求有结果"
                suffix = ""
                if item_payload.get("title") or item_payload.get("taskUuid"):
                    suffix = " · " + _safe_text(item_payload.get("title") or item_payload.get("taskUuid"), 80)
                elif int(item_payload.get("attempt") or 0) > 0:
                    suffix = f" · 第 {int(item_payload['attempt'])} 次"
                lines.append(f"• +{_duration(int((item or {}).get('elapsedSeconds') or 0))} {html.escape(label + suffix)}")
        if event == "result_ready":
            lines.extend(["", "最终回答将在下一条消息中显示。"])
        return "\n".join(lines)

    async def _save_pages(self, delivery: Delivery, owner: int, run: dict[str, Any], message_id: int = 0) -> None:
        pages = delivery.payload.get("_telegramPages") or {}
        ids = [int(mid) for key in sorted(pages, key=int) for mid in pages[key].get("ids", [])]
        if message_id and run.get("conversation_uuid"):
            await bind_message(self.db, owner, message_id, str(run["conversation_uuid"]), delivery.root_turn_uuid)
        await self.db.conn.execute(
            "UPDATE web_tg_notification_outbox SET payload_json=?, telegram_message_ids_json=?, updated_at=? WHERE id=? AND state='processing'",
            (json.dumps(delivery.payload, ensure_ascii=False), json.dumps(ids), _now(), delivery.id),
        )
        await self.db.conn.commit()
        delivery.message_ids = tuple(ids)

    async def _send_notification_page(self, delivery: Delivery, owner: int, run: dict[str, Any], page_index: int, body: str) -> list[int]:
        """Checkpoint every physical message, including ordinary-HTML fallback.

        The answer is already final: send it whole instead of replaying artificial
        streaming edits. This also avoids re-appending legacy pages on every edit.
        """
        states = delivery.payload.setdefault("_telegramPages", {})
        page = states.setdefault(str(page_index), {
            "html": body, "mode": "rich" if telegram_ui.USE_RICH_MESSAGES else "html", "ids": [],
        })
        body = str(page["html"])
        link = delivery.payload.get("link") if delivery.event_type == "notice" and isinstance(delivery.payload.get("link"), dict) else {}
        if link:
            markup = link_keyboard(self.config, str(link.get("path") or ""), str(link.get("label") or ""))
        elif delivery.event_type == "notice" and not run.get("conversation_uuid"):
            markup = None
        else:
            markup = reply_keyboard(self.config, str(run.get("conversation_uuid") or ""))
        if page["mode"] == "rich":
            if page["ids"] and not page.get("needsEdit"):
                return list(page["ids"])
            message_id = int(page["ids"][0]) if page["ids"] else 0
            try:
                if message_id:
                    await self.bot.edit_message_text(
                        chat_id=owner, message_id=message_id, rich_message=telegram_ui._rich(body), reply_markup=markup,
                    )
                else:
                    message = await self.bot.send_rich_message(
                        chat_id=owner, rich_message=telegram_ui._rich(body), reply_markup=markup,
                    )
                    message_id = int(message.message_id)
                    page["ids"].append(message_id)
            except (TelegramBadRequest, AttributeError) as exc:
                if not (message_id and "message is not modified" in str(exc).lower()):
                    page["mode"] = "html"
            if page["mode"] == "rich":
                page.pop("needsEdit", None)
                await self._save_pages(delivery, owner, run, message_id)
                return list(page["ids"])
            await self._save_pages(delivery, owner, run)
        chunks = split_html_chunks(telegram_ui._rich_html_to_legacy_html(body), telegram_ui.LEGACY_HTML_LIMIT)
        if page.get("needsEdit"):
            message_id = int(page["ids"][0])
            try:
                await self.bot.edit_message_text(chunks[0], chat_id=owner, message_id=message_id, parse_mode="HTML", reply_markup=markup)
            except TelegramBadRequest as exc:
                if "message is not modified" not in str(exc).lower():
                    if not telegram_ui._looks_parse_error(exc):
                        raise
                    plain = html.unescape(re.sub(r"<[^>]*>", "", chunks[0]))
                    await self.bot.edit_message_text(plain, chat_id=owner, message_id=message_id, parse_mode=None, reply_markup=markup)
            page.pop("needsEdit", None)
            await self._save_pages(delivery, owner, run, message_id)
        for chunk in chunks[len(page["ids"]):]:
            try:
                message = await self.bot.send_message(owner, chunk, parse_mode="HTML", reply_markup=markup)
            except TelegramBadRequest as exc:
                if not telegram_ui._looks_parse_error(exc):
                    raise
                # Strip only our actual markup; escaped user/model HTML remains text.
                plain = html.unescape(re.sub(r"<[^>]*>", "", chunk))
                message = await self.bot.send_message(owner, plain, parse_mode=None, reply_markup=markup)
            page["ids"].append(int(message.message_id))
            await self._save_pages(delivery, owner, run, int(message.message_id))
        return list(page["ids"])

    async def _stream_result(self, delivery: Delivery, owner: int, text: str, *, run: dict[str, Any] | None = None) -> list[int]:
        run = run or await self._run(delivery.root_turn_uuid) or {}
        blocks = markdown_to_telegram_blocks(text)
        ids: list[int] = []
        legacy_ids = delivery.message_ids if not delivery.payload.get("_telegramPages") else ()
        bodies = []
        for page_index, page in enumerate(_rich_pages(blocks), start=1):
            prefix = "<b>📄 最终回答</b>\n\n" if page_index == 1 else f"<b>📄 最终回答 · 第 {page_index} 页</b>\n\n"
            if page_index == 1 and delivery.payload.get("combined"):
                prefix = await self._event_html(run, delivery) + "\n\n" + prefix
            bodies.append(prefix + "\n\n".join(page))
        if legacy_ids:
            # Import all pre-upgrade checkpoints together so a retry while editing
            # one page cannot forget the other already-sent pages.
            delivery.payload["_telegramPages"] = {
                str(index): {"html": bodies[index - 1], "mode": "rich", "ids": [message_id], "needsEdit": True}
                for index, message_id in enumerate(legacy_ids, start=1) if index <= len(bodies)
            }
        for page_index, body in enumerate(bodies, start=1):
            ids.extend(await self._send_notification_page(delivery, owner, run, page_index, body))
        return ids
