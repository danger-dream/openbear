"""Controller-only OBd preference snapshots. Merging and category selection live on the client."""
from __future__ import annotations

import json
import re
from urllib.parse import unquote_plus, urlsplit

from aiohttp import web
from pydantic import AnyHttpUrl, TypeAdapter

from app.managed.http import has_gateway_credentials
from app.web_console.core import _WEB_SESSION_KEY
from app.web_operations import now_ms
from app.webhooks.repository import one

_HEARTBEAT_MS = 60_000
# Allow all 200 URLs plus labels even with JSON's escaped Unicode representation.
_BODY_LIMIT = 12 * 1024 * 1024
_DEVICE_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
_SITE_ID = re.compile(r"site-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
_PAGE = re.compile(r"[A-Za-z][A-Za-z0-9_-]{0,63}")
_CONTROL = re.compile(r"[\x00-\x1f\x7f\ud800-\udfff]")
_HTTP_URL = TypeAdapter(AnyHttpUrl)
_COMMON = {"action", "deviceId", "account"}
_GROUPS = ("sites", "navigation", "layout", "appearance", "general", "keys", "notifications")


def _text(value, limit, *, empty=False):
    return (isinstance(value, str) and len(value) <= limit and (empty or bool(value.strip()))
            and not _CONTROL.search(value))


def _device_id(value):
    return isinstance(value, str) and _DEVICE_ID.fullmatch(value)


def _public_url(raw):
    if not _text(raw, 4096) or "\\" in raw:
        return False
    try:
        parts = urlsplit(raw)
        if not parts.hostname or "@" in parts.netloc or parts.path == "/inner-app-share":
            return False
        _HTTP_URL.validate_python(raw, strict=True)
    except ValueError:
        return False
    # Also cover hash-router queries, encoded keys and nested redirect parameters.
    for component in (parts.query, parts.fragment):
        decoded = unquote_plus(unquote_plus(component))
        for param in re.split(r"[?&#;]", decoded):
            key = param.partition("=")[0].strip().lower()
            name = key.replace("_", "").replace("-", "")
            if (key.startswith("_ob_") or name in {"auth", "authorization", "session", "sessionid", "sig", "pwd"}
                    or name.endswith(("token", "apikey", "password", "secret", "signature"))):
                return False
    return True


def _site(row):
    return (isinstance(row, dict) and row.keys() == {"key", "label", "url", "external", "keep", "icon"}
            and isinstance(row["key"], str) and _SITE_ID.fullmatch(row["key"])
            and _text(row["label"], 255) and _public_url(row["url"])
            and isinstance(row["external"], bool) and isinstance(row["keep"], bool)
            and row["icon"] in ("auto", "globe", "feather", "compass", "shield"))


def _page(key):
    return isinstance(key, str) and (_SITE_ID if key.startswith("site-") else _PAGE).fullmatch(key)


def _unique(values, limit, valid):
    return (isinstance(values, list) and len(values) <= limit and all(valid(v) for v in values)
            and len(values) == len(set(values)))


def _group(name, value):
    if name == "sites":
        return (isinstance(value, list) and len(value) <= 200 and all(_site(s) for s in value)
                and len({s["key"] for s in value}) == len(value))
    if not isinstance(value, dict):
        return False
    fields = value.keys()
    if name == "navigation":
        # More has its own drag order. Do not require a sites snapshot to sync it.
        return (fields == {"order", "more"} and _unique(value["order"], 512, _page)
                and _unique(value["more"], 512, _page) and "console" in value["order"]
                and "console" not in value["more"] and set(value["more"]).issubset(value["order"]))
    if name == "layout":
        return (fields == {"sidebar", "collapsed", "folded"} and value["sidebar"] in ("recent", "folders")
                and isinstance(value["collapsed"], bool)
                and _unique(value["folded"], 4, lambda k: k in ("tasks", "memory", "notes", "files")))
    if name == "appearance":
        return fields == {"appearance"} and value["appearance"] in ("light", "dark", "auto")
    if name == "general":
        flags = {"rememberMain", "rememberAux", "rememberDesktop"}
        return (fields == flags | {"closeMode"} and value["closeMode"] in ("hide", "quit")
                and all(isinstance(value[k], bool) for k in flags))
    if name == "keys":
        return fields == {"toggle", "newChat", "settings"} and all(_text(v, 50, empty=True) for v in value.values())
    if name == "notifications":
        flags = {"completed", "failed", "waiting"}
        return (fields == flags | {"position", "duration"} and all(isinstance(value[k], bool) for k in flags)
                and value["position"] in ("top-left", "top-right", "bottom-left", "bottom-right")
                and type(value["duration"]) is int and value["duration"] in (3000, 5000, 8500, 15000, 30000))
    return False


def _valid(body):
    if not isinstance(body, dict) or type(body.get("account")) is not int or not _device_id(body.get("deviceId")):
        return False
    action = body.get("action")
    if action in ("join", "read"):
        if "groups" in body and not _unique(body["groups"], len(_GROUPS), lambda g: g in _GROUPS):
            return False
        fields = body.keys() - {"groups"}
        if action == "read":
            return fields == _COMMON
        return (fields == _COMMON | {"name", "platform"} and _text(body["name"], 80)
                and body["platform"] in ("win32", "linux", "darwin"))
    if action == "patch":
        changes = body.get("changes")
        return (body.keys() == _COMMON | {"revision", "changes"}
                and type(body["revision"]) is int and body["revision"] >= 0
                and isinstance(changes, dict) and changes and all(_group(k, v) for k, v in changes.items()))
    if action == "stop":
        return body.keys() == _COMMON | {"targetId"} and _device_id(body["targetId"])
    return False


def _error(code, status=400):
    return web.json_response({"ok": False, "error": code}, status=status, headers={"Cache-Control": "no-store"})


async def _snapshot(conn, owner, device):
    # One SQLite snapshot even on the reader: authorization, data and active devices
    # cannot straddle a concurrent patch/stop. A join alone creates no preferences.
    return await one(conn, """
        SELECT me.last_sync_at_ms, me.groups_json, p.revision, p.data_json,
               (SELECT json_group_array(json_object('id', d.device_id, 'name', d.name,
                         'platform', d.platform, 'lastSyncAtMs', d.last_sync_at_ms, 'groups', json(d.groups_json)))
                  FROM client_preference_devices d
                 WHERE d.owner_chat_id=me.owner_chat_id AND d.stopped=0) AS devices_json
          FROM client_preference_devices me LEFT JOIN client_preferences p USING(owner_chat_id)
         WHERE me.owner_chat_id=? AND me.device_id=? AND me.stopped=0
    """, (owner, device))


def _payload(row):
    return {"ok": True, "revision": row["revision"] or 0, "data": json.loads(row["data_json"] or "{}"),
            "devices": json.loads(row["devices_json"])}


def _selection(row, body):
    # Only join/read can report a new selection. None means legacy full sync, [] means none.
    stored = json.loads(row["groups_json"]) if row["groups_json"] is not None else None
    if "groups" in body and (stored is None or set(stored) != set(body["groups"])):
        return body["groups"], True
    return stored, False


def _response(result, groups):
    # Filter only after merging into the complete account document, never before a patch.
    if groups is not None and "data" in result:
        result["data"] = {key: value for key, value in result["data"].items() if key in groups}
    return web.json_response(result, headers={"Cache-Control": "no-store"})


async def _sync(host, owner, body):
    action, device = body["action"], body["deviceId"]
    if action == "read":
        row = await _snapshot(host.db.conn, owner, device)
        if row is None:
            return _error("sync_stopped", 403)
        groups, changed = _selection(row, body)
        if not changed and now_ms() - row["last_sync_at_ms"] < _HEARTBEAT_MS:
            return _response(_payload(row), groups)

    notify = False
    async with host.db.write_transaction(label="client-preferences") as conn:
        ts = now_ms()
        if action == "join":
            cursor = await conn.execute("""
                INSERT INTO client_preference_devices(owner_chat_id,device_id,name,platform,last_sync_at_ms,groups_json)
                VALUES(?,?,?,?,?,?) ON CONFLICT(owner_chat_id,device_id) DO NOTHING
            """, (owner, device, body["name"], body["platform"], ts,
                  json.dumps(body["groups"]) if "groups" in body else None))
            notify = cursor.rowcount == 1

        # Recheck membership after taking the writer, including for a delayed heartbeat.
        row = await _snapshot(conn, owner, device)
        if row is None:
            return _error("sync_stopped", 403)
        groups, changed = _selection(row, body)
        result = _payload(row)
        if action == "patch":
            outside_selection = groups is not None and not set(body["changes"]).issubset(groups)
            if outside_selection or result["revision"] != body["revision"]:
                return _error("sync_conflict", 409)
            merged = result["data"] | body["changes"]
            if merged != result["data"]:
                result["revision"] += 1
                result["data"] = merged
                await conn.execute("""
                    INSERT INTO client_preferences(owner_chat_id,revision,data_json) VALUES(?,?,?)
                    ON CONFLICT(owner_chat_id) DO UPDATE SET revision=excluded.revision,data_json=excluded.data_json
                """, (owner, result["revision"], json.dumps(merged, ensure_ascii=False, separators=(",", ":"))))
                notify = True
        elif action == "stop":
            target = body["targetId"]
            cursor = await conn.execute("""
                UPDATE client_preference_devices SET stopped=1, name='', platform='', groups_json=NULL
                 WHERE owner_chat_id=? AND device_id=? AND stopped=0
            """, (owner, target))
            notify = cursor.rowcount == 1
            if not notify and not await one(conn, "SELECT 1 FROM client_preference_devices WHERE owner_chat_id=? AND device_id=?", (owner, target)):
                return _error("sync_stopped", 403)
            result["devices"] = [d for d in result["devices"] if d["id"] != target]

        heartbeat = action in ("read", "patch") and (notify or ts - row["last_sync_at_ms"] >= _HEARTBEAT_MS)
        if changed or heartbeat:
            current = next(d for d in result["devices"] if d["id"] == device)
            current["lastSyncAtMs"] = ts
            if changed:
                current["groups"] = groups
                notify = True
            await conn.execute("""
                UPDATE client_preference_devices SET last_sync_at_ms=?, groups_json=?
                 WHERE owner_chat_id=? AND device_id=? AND stopped=0
            """, (ts, json.dumps(groups) if changed else row["groups_json"], owner, device))

    if notify:
        hub = host.global_realtime
        for queue, state in hub.clients.items():
            if state["owner"] == owner:
                hub.put(queue, {"type": "preference-sync", "revision": result["revision"]})
    if action == "stop" and device == body["targetId"]:
        result = {"ok": True}
    return _response(result, groups)


def install(app, host):
    async def preferences(request):
        if host.config.managed.enabled or has_gateway_credentials(request):
            return _error("controller_only", 403)
        owner = request[_WEB_SESSION_KEY].chat_id
        if request.content_type != "application/json":
            return _error("invalid_request")
        try:
            body = await request.clone(client_max_size=_BODY_LIMIT).json()
        except web.HTTPRequestEntityTooLarge:
            return _error("request_too_large", 413)
        except (ValueError, LookupError, RecursionError):
            return _error("invalid_request")
        if not _valid(body):
            return _error("invalid_request")
        if not owner or owner != body["account"]:
            return _error("account_mismatch", 403)
        return await _sync(host, owner, body)

    app.router.add_post("/api/client/preferences", preferences)
