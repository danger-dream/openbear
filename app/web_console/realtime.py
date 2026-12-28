"""One authenticated global metadata channel, independent of chat streaming."""

from __future__ import annotations

import asyncio
import contextlib
import json
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from aiohttp import WSMsgType, web

from app.reference_policy import CONVERSATION_CONTENT_LIMIT, catalog_history_sizes
from app.web_console.core import _WEB_SESSION_KEY, log
from app.web_console.websockets import PeerDisconnected, send_text


def catalog_preview(value: str) -> str:
    """A bounded, single-line excerpt, never a second copy of a resource body."""
    text = " ".join(str(value or "").split())
    return text[:30] + ("…" if len(text) > 30 else "")


# Project only string field names inside SQLite. Credential values/notes and the
# complete kv_json must never leave the database as part of a catalog row.
_SECRET_KEYS_SQL = """(
    SELECT json_group_array(json_extract(field.value, '$.key'))
    FROM json_each(CASE WHEN json_valid(kv_json) THEN
        CASE WHEN json_type(kv_json)='array' THEN kv_json ELSE '[]' END
        ELSE '[]' END) AS field
    WHERE CASE WHEN field.type='object'
        THEN json_type(field.value, '$.key')='text' ELSE 0 END
)"""


class CatalogReader:
    """A private read-only connection per hub, never a retained WAL snapshot."""

    def __init__(self):
        self._lock = threading.Lock()
        self._conn: sqlite3.Connection | None = None
        self._path = None
        self._feed: tuple[int, int, dict[str, int]] = (0, 0, {})

    def _reset(self):
        if self._conn is not None:
            self._conn.close()
            self._conn = None
        self._feed = (0, 0, {})

    def close(self):
        with self._lock:
            self._reset()

    def read(self, db_path: str, owner: int, include_archived: bool, length_cache: dict | None):
        # Cancelling to_thread does not stop its worker. Serialize on the
        # worker side as well, including shutdown and subsequent resyncs.
        with self._lock:
            if self._conn is None or self._path != db_path:
                self._reset()
                uri = Path(db_path).resolve().as_uri() + "?mode=ro"
                self._conn = sqlite3.connect(uri, uri=True, check_same_thread=False)
                self._conn.row_factory = sqlite3.Row
                self._path = db_path
            try:
                return _read_catalog(self._conn, owner, include_archived, length_cache, self)
            except sqlite3.Error:
                self._reset()
                raise

    def revisions(self, conn: sqlite3.Connection) -> tuple[int, dict[str, int]]:
        first, seq = conn.execute(
            """SELECT COALESCE((SELECT MIN(seq) FROM web_catalog_changes),0),
                      COALESCE((SELECT MAX(seq) FROM web_catalog_changes),0)"""
        ).fetchone()
        start, cursor, previous = self._feed
        # Retention can drop an entity's last revision. Rebuild when the
        # oldest row moves so those entries revert to zero as before.
        if first != start or seq < cursor:
            revisions = {}
            rows = conn.execute(
                "SELECT kind,entity_id,MAX(seq) FROM web_catalog_changes GROUP BY kind,entity_id"
            )
        elif seq == cursor:
            return seq, previous
        else:
            revisions = previous.copy()
            rows = conn.execute(
                "SELECT kind,entity_id,seq FROM web_catalog_changes WHERE seq>? ORDER BY seq", (cursor,)
            )
        for kind, entity, revision in rows:
            key = f"{'chat' if kind == 'chat-content' else kind}:{entity}"
            revisions[key] = max(revisions.get(key, 0), revision)
        self._feed = (first, seq, revisions)
        return seq, revisions


def read_catalog(
    db_path: str, owner: int, include_archived: bool = False, length_cache: dict | None = None
) -> tuple[int, dict[str, dict]]:
    with contextlib.closing(CatalogReader()) as reader:
        return reader.read(db_path, owner, include_archived, length_cache)


def _read_catalog(conn, owner, include_archived, length_cache, reader):
    """Read a metadata snapshot and watermark in the SAME SQLite snapshot."""
    with conn:
        conn.execute("BEGIN")
        seq, revisions = reader.revisions(conn)
        items: dict[str, dict] = {}
        for kind, table, name, title in [
            ("mem", "memory_entries", "ref", "title"),
            ("doc", "memory_docs", "name", "title"),
            ("secret", "memory_secrets", "name", "name"),
        ]:
            # Read a short excerpt for ordinary resources; credential projection
            # is names-only. Never fetch full bodies, values or arbitrary metadata.
            projection = {
                "mem": "substr(COALESCE(NULLIF(trim(body),''),fields_json,''),1,256)",
                "doc": "substr(content,1,256)",
                "secret": _SECRET_KEYS_SQL,
            }[kind]
            rows = conn.execute(
                f"SELECT id,{name} AS name,{title} AS title,grp,enabled,archived,updated_at,"
                f"{projection} AS preview_source FROM {table}"
            )
            for row in rows:
                if (not row["enabled"] and not row["archived"]) or (
                    row["archived"] and not include_archived
                ):
                    continue
                key = f"{kind}:{row['id']}"
                items[key] = {
                    "key": key,
                    "kind": kind,
                    "id": str(row["id"]),
                    "name": row["name"],
                    "label": row["title"] or row["name"],
                    "group": row["grp"] or "",
                    "archived": bool(row["archived"]),
                    "updatedAt": row["updated_at"] or 0,
                    "revision": revisions.get(key, 0),
                }
                if kind == "secret":
                    items[key]["fieldKeys"] = list(
                        dict.fromkeys(
                            key.strip()
                            for key in json.loads(row["preview_source"] or "[]")
                            if key.strip()
                        )
                    )
                else:
                    source = row["preview_source"] or ""
                    items[key]["preview"] = catalog_preview("" if source == "{}" else source)
        folders = {
            str(r["folder_uuid"]): dict(r)
            for r in conn.execute(
                "SELECT folder_uuid,parent_uuid,name FROM web_conversation_folders WHERE owner_chat_id=?",
                (owner,),
            )
        }

        paths = {}

        def folder_path(key: str) -> str:
            if key in paths:
                return paths[key]
            folder = key
            names, seen = [], set()
            while key and key in folders and key not in seen:
                seen.add(key)
                names.append(str(folders[key]["name"]))
                key = str(folders[key]["parent_uuid"] or "")
            paths[folder] = " / ".join(reversed(names))
            return paths[folder]

        # Finish this metadata cursor before nested length reads register their
        # SQLite function; re-registering while a statement is active fails once
        # the catalog has at least three conversations. Keep the same snapshot.
        archive_filter = "" if include_archived else "AND COALESCE(archived_at,0) IN (0,'')"
        for row in conn.execute(
            f"""SELECT conversation_uuid,title,folder_uuid,archived_at,updated_at,reference_revision
                FROM web_conversations WHERE owner_chat_id=? {archive_filter} ORDER BY id DESC""",
            (owner,),
        ).fetchall():
            key = "chat:" + row["conversation_uuid"]
            sizes = catalog_history_sizes(
                conn, row["conversation_uuid"], length_cache,
                revision=int(row["reference_revision"] or 0),
            )
            items[key] = {
                "bodyChars": sizes["bodyChars"],
                "recentTurnChars": sizes["recentTurnChars"],
                "key": key,
                "kind": "chat",
                "id": row["conversation_uuid"],
                "name": row["conversation_uuid"],
                "label": row["title"] or "新会话",
                "group": folder_path(row["folder_uuid"]) or "临时会话",
                "archived": bool(row["archived_at"]),
                "updatedAt": row["updated_at"] or 0,
                "revision": revisions.get(key, 0),
            }

        kb_rows = {
            str(r["note_uuid"]): dict(r)
            for r in conn.execute(
                """SELECT note_uuid, parent_uuid, title, substr(COALESCE(NULLIF(summary,''), content, ''), 1, 256) AS preview_source, updated_at_ms
                   FROM kb_notes WHERE owner_chat_id=? ORDER BY id DESC""",
                (owner,),
            ).fetchall()
        }

        def kb_parent_path(parent_uuid: str) -> str:
            names, seen = [], set()
            cur = parent_uuid
            while cur and cur in kb_rows and cur not in seen:
                seen.add(cur)
                names.append(str(kb_rows[cur]["title"] or "未命名笔记"))
                cur = str(kb_rows[cur]["parent_uuid"] or "")
            return " / ".join(reversed(names))

        for nuuid, r in kb_rows.items():
            key = "note:" + nuuid
            items[key] = {
                "key": key,
                "kind": "note",
                "id": nuuid,
                "name": nuuid,
                "label": str(r["title"] or "未命名笔记"),
                "group": kb_parent_path(str(r["parent_uuid"] or "")) or "顶层笔记",
                "archived": False,
                "updatedAt": int((r["updated_at_ms"] or 0) // 1000),
                "revision": revisions.get(key, 0),
                "preview": catalog_preview(str(r["preview_source"] or "")),
            }
        return seq, items


class GlobalRealtime:
    def __init__(self, owner: Any):
        self.owner = owner
        self.epoch = uuid.uuid4().hex
        self.wake = asyncio.Event()
        self.lock = asyncio.Lock()
        self.clients: dict[asyncio.Queue, dict] = {}
        self.writers: set[asyncio.Task] = set()
        self.task: asyncio.Task | None = None
        self._stopping = False
        self.serial = 0
        self.last_cursor = -1
        self.last_calibration = 0.0
        self.reference_length_cache = {}
        self.catalog_reader = CatalogReader()
        self.cached_version: dict = {}
        self.version_at = 0.0

    def invalidate_tree(self):
        """Recompute attention at the next coalesced refresh, without a catalog edit."""
        self.last_calibration = 0.0
        self.wake.set()

    async def start(self):
        if self.task and not self.task.done():
            return
        self._stopping = False
        listeners = getattr(self.owner.db.conn, "commit_listeners", None)
        if listeners is not None:
            listeners.add(self.wake.set)
        self.task = asyncio.create_task(self.run(), name="web-global-metadata")

    async def close(self):
        listeners = getattr(self.owner.db.conn, "commit_listeners", None)
        if listeners is not None:
            listeners.discard(self.wake.set)
        if not self._stopping:
            # Own the stop transition before cancelling. Repeated close calls
            # must join the task, not interrupt its cancellation cleanup again.
            self._stopping = True
            if self.task:
                self.task.cancel()
        if self.task:
            with contextlib.suppress(asyncio.CancelledError):
                await self.task
        for queue in tuple(self.clients):
            while not queue.empty():
                queue.get_nowait()
            queue.put_nowait({"type": "reconnect"})
        self.clients.clear()
        await asyncio.to_thread(self.catalog_reader.close)

    def broadcast(self, value: dict):
        """Metadata every open console page receives, such as which object a tool changed."""
        for queue in tuple(self.clients):
            self.put(queue, value)

    def put(self, queue: asyncio.Queue, value: dict):
        if queue.full():
            while not queue.empty():
                queue.get_nowait()
            queue.put_nowait({"type": "resync"})
            return
        queue.put_nowait(value)

    async def version(self) -> dict:
        if self.cached_version and time.monotonic() - self.version_at < 2:
            return self.cached_version
        service = getattr(self.owner, "update_service", None)
        running = await self.owner._restart_running_json()
        # Counts belong on the global channel; commands and operation details
        # remain behind the explicit version/detail HTTP request.
        summary = {
            key: value
            for key, value in running.items()
            if key not in {"processes", "operationItems"}
        }
        data = (
            service.snapshot(running=summary)
            if service is not None
            else {"ok": True, "phase": "idle", "running": summary}
        )
        from app import installed_version

        data["version"] = installed_version()
        data["frontend"] = self.owner._frontend_build_info()
        # Do not inspect git/running tasks per keystroke or per streaming token.
        self.cached_version, self.version_at = data, time.monotonic()
        return data

    async def snapshot(self, queue: asyncio.Queue, owner: int, archive: bool):
        async with self.lock:
            cursor, items = await asyncio.to_thread(
                self.catalog_reader.read, self.owner.db.path, owner, archive, self.reference_length_cache
            )
            status = await self.owner._tree_running_state(owner)
            version = await self.version()
            self.serial += 1
            state = {
                "owner": owner,
                "archive": archive,
                "cursor": cursor,
                "items": items,
                "status": status,
                "version": version,
                "seq": self.serial,
                "overview": self.clients.get(queue, {}).get("overview"),
            }
            if state["overview"]:
                state["overview"]["checkedAt"] = 0.0
                state["overview"]["last"] = None
            self.clients[queue] = state
            self.put(
                queue,
                {
                    "type": "snapshot",
                    "epoch": self.epoch,
                    "seq": self.serial,
                    "items": list(items.values()),
                    "includeArchived": archive,
                    "conversationContentLimit": CONVERSATION_CONTENT_LIMIT,
                    "treeStatus": status,
                    "version": version,
                },
            )

    async def watch_overview(
        self, queue: asyncio.Queue, conversation_uuid: str, subscription_id: str
    ):
        # One visible card per browser; never aggregate every conversation on the
        # tree. Empty id cancels. Ownership is rechecked on every snapshot/update.
        async with self.lock:
            state = self.clients.get(queue)
            if state is None:
                return
            state["overview"] = (
                {
                    "uuid": conversation_uuid,
                    "subscriptionId": subscription_id,
                    "last": None,
                    "checkedAt": 0.0,
                }
                if conversation_uuid
                else None
            )
            await self.refresh_overviews(force=True, only_queue=queue)

    async def refresh_overviews(
        self, *, force: bool = False, only_queue: asyncio.Queue | None = None
    ):
        current = time.monotonic()
        values = {}
        for queue, state in list(self.clients.items()):
            if only_queue is not None and queue is not only_queue:
                continue
            watch = state.get("overview")
            if not watch or (not force and current - watch["checkedAt"] < 1.0):
                continue
            scope = (state["owner"], watch["uuid"])
            if scope not in values:
                try:
                    overview = await self.owner._conversation_overview(*scope)
                    values[scope] = {"overview": overview} if overview else {"error": "not_found"}
                except Exception:
                    # Do not expose exception text, row contents or private data.
                    values[scope] = {"error": "temporarily_unavailable"}
            if self.clients.get(queue) is not state:
                continue
            value = values[scope]
            watch["checkedAt"] = current
            if watch["last"] == value:
                continue
            watch["last"] = value
            self.put(
                queue,
                {
                    "type": "conversation-overview",
                    "conversationUuid": watch["uuid"],
                    "subscriptionId": watch["subscriptionId"],
                    **value,
                },
            )

    async def run(self):
        from app.lifecycle import wait_for_startup
        await wait_for_startup(self.owner)
        while not self._stopping:
            try:
                await asyncio.wait_for(self.wake.wait(), timeout=2.0)
            except TimeoutError:
                pass
            # Python 3.11 wait_for can swallow cancellation when Event.wait
            # completes at the same time; cancelling() stays > 0 even without close().
            current = asyncio.current_task()
            if self._stopping or (current is not None and current.cancelling()):
                break
            self.wake.clear()
            # Coalesce one transaction/bulk import, not every streamed character.
            await asyncio.sleep(0.06)
            if self._stopping:
                break
            try:
                await self.refresh()
            except asyncio.CancelledError:
                raise
            except Exception:
                # A future wake or the bounded calibration retries; no fabricated
                # empty catalog on a temporary database/read failure.
                for queue in tuple(self.clients):
                    self.put(queue, {"type": "stale"})

    async def refresh(self):
        if not self.clients:
            return
        async with self.lock:
            # Accounting/tool commits wake the existing hub even when the
            # resource-name catalog has not changed. Coalesce only visible cards.
            await self.refresh_overviews()
            cur = await self.owner.db.conn.execute(
                "SELECT COALESCE(MAX(seq),0) FROM web_catalog_changes"
            )
            latest = int((await cur.fetchone())[0])
            calibration = time.monotonic() - self.last_calibration >= 2
            if latest == self.last_cursor and not calibration:
                return
            tree_changed = calibration or self.last_cursor < 0
            if latest != self.last_cursor and not tree_changed:
                cur = await self.owner.db.conn.execute(
                    """SELECT 1 FROM web_catalog_changes
                       WHERE seq>? AND kind IN ('chat','folder') LIMIT 1""",
                    (self.last_cursor,),
                )
                tree_changed = await cur.fetchone() is not None
            self.last_cursor = latest
            # Content/resource-only patches must not postpone the tree's deadline.
            # Advance before awaiting the scan so an invalidation during it survives.
            if tree_changed:
                self.last_calibration = time.monotonic()
            version = await self.version()
            catalogs, statuses = {}, {}
            for queue, state in list(self.clients.items()):
                owner, archive = state["owner"], state["archive"]
                scope = (owner, archive)
                upserts, removed = [], []
                if latest != state["cursor"] or calibration:
                    if scope not in catalogs:
                        catalogs[scope] = await asyncio.to_thread(
                            self.catalog_reader.read, self.owner.db.path, owner, archive,
                            self.reference_length_cache,
                        )
                    cursor, current = catalogs[scope]
                    upserts = [
                        item for key, item in current.items() if state["items"].get(key) != item
                    ]
                    removed = [key for key in state["items"] if key not in current]
                    state["items"], state["cursor"] = current, cursor
                if tree_changed and owner not in statuses:
                    statuses[owner] = await self.owner._tree_running_state(owner)
                status = statuses.get(owner, state["status"])
                # The status endpoint's timestamp is diagnostic, not a change.
                same_status = {
                    k: v
                    for k, v in status.items()
                    if k not in {"ts", "serverTime", "updatedAt", "revision"}
                } == {
                    k: v
                    for k, v in state["status"].items()
                    if k not in {"ts", "serverTime", "updatedAt", "revision"}
                }
                if upserts or removed or not same_status or state["version"] != version:
                    self.serial += 1
                    self.put(
                        queue,
                        {
                            "type": "patch",
                            "epoch": self.epoch,
                            "seq": self.serial,
                            "previousSeq": state["seq"],
                            "upserts": upserts,
                            "conversationContentLimit": CONVERSATION_CONTENT_LIMIT,
                            "removed": removed,
                            **({"treeStatus": status} if not same_status else {}),
                            **({"version": version} if state["version"] != version else {}),
                        },
                    )
                    state.update(seq=self.serial, status=status, version=version)


class WebAdminRealtimeMixin:
    async def _realtime_context(self, app):
        self.global_realtime = GlobalRealtime(self)
        await self.global_realtime.start()
        yield
        await self.global_realtime.close()

    async def _realtime_shutdown(self, app):
        hub = self.global_realtime
        await hub.close()
        # Give authenticated subscribers a chance to receive reconnect + 1012
        # before the generic WebSocket sweep. Never wait on a stalled client.
        if hub.writers:
            await asyncio.wait(tuple(hub.writers), timeout=0.25)

    async def handle_api_reference_catalog(self, request):
        session = request[_WEB_SESSION_KEY]
        archive = request.query.get("archived") == "1"
        cursor, items = await asyncio.to_thread(
            read_catalog, self.db.path, int(session.chat_id), archive
        )
        return web.json_response({"ok": True, "cursor": cursor, "items": list(items.values()), "conversationContentLimit": CONVERSATION_CONTENT_LIMIT})

    async def handle_api_global_ws(self, request):
        session = request[_WEB_SESSION_KEY]
        ws = web.WebSocketResponse(heartbeat=25, max_msg_size=8192)
        await ws.prepare(request)
        queue = asyncio.Queue(maxsize=128)
        hub = self.global_realtime
        await hub.snapshot(queue, int(session.chat_id), request.query.get("archived") == "1")

        async def writer():
            try:
                while not ws.closed:
                    # Check both idle subscriptions and queued outgoing metadata.
                    try:
                        async with asyncio.timeout(20):
                            packet = await queue.get()
                    except TimeoutError:
                        packet = {"type": "ping"}
                    if await self.session_from_request(request) is None:
                        await ws.close(code=1008, message=b"session expired")
                        return
                    await send_text(ws, json.dumps(packet))
                    if packet.get("type") == "reconnect":
                        await ws.close(code=1012)
                        return
            except asyncio.CancelledError:
                raise
            except PeerDisconnected:
                await ws.close()
            except Exception:
                log.exception("Global WebSocket writer failed")
                with contextlib.suppress(Exception):
                    await ws.close(code=1011, message=b"metadata writer failed; reconnect")

        task = asyncio.create_task(writer())
        hub.writers.add(task)
        try:
            async for message in ws:
                if message.type != WSMsgType.TEXT:
                    continue
                if await self.session_from_request(request) is None:
                    await ws.close(code=1008, message=b"session expired")
                    break
                try:
                    data = json.loads(message.data)
                except (ValueError, TypeError):
                    continue
                if not isinstance(data, dict):
                    continue
                if data.get("type") in {"resync", "scope"}:
                    await hub.snapshot(
                        queue, int(session.chat_id), bool(data.get("includeArchived"))
                    )
                elif data.get("type") == "conversation-overview":
                    conversation_uuid = data.get("conversationUuid", "")
                    subscription_id = data.get("subscriptionId", "")
                    if (
                        isinstance(conversation_uuid, str)
                        and len(conversation_uuid) <= 128
                        and isinstance(subscription_id, str)
                        and len(subscription_id) <= 128
                    ):
                        await hub.watch_overview(queue, conversation_uuid, subscription_id)
                elif data.get("type") == "ping":
                    await send_text(ws, json.dumps({"type": "pong"}))
        except PeerDisconnected:
            pass
        finally:
            hub.clients.pop(queue, None)
            hub.writers.discard(task)
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        return ws
