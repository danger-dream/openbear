# ruff: noqa: F811
"""Real controller HTTP/WS with only the fixture's temporary DB and fake login bot."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.managed.settings import LOCAL_OWNER_ID
from app.web_console import client_preferences
from tests.test_builtin_template_import import web_env

PATH = "/api/client/preferences"
HOME, WORK, NEW = (str(uuid4()) for _ in range(3))
SITE = {"key": f"site-{uuid4()}", "label": "项目", "url": "https://example.invalid/?view=home#/work",
        "external": False, "keep": True, "icon": "globe"}
DARK = {"appearance": {"appearance": "dark"}}
NOTICE = {"completed": True, "failed": False, "waiting": True, "position": "top-left", "duration": 8500}


async def _login(env, owner=123):
    # Separate sessions. Only the fixture's in-memory login recipient changes.
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(env.server.config.telegram, "whitelist_ids", [owner])
        start = await env.client.post("/api/auth/login/start", json={})
        rid = (await start.json())["requestUuid"]
        await env.server.decide_login_request(rid, approved=True, decided_by=owner)
        approved = await env.client.post(f"/api/auth/login/consume/{rid}")
    env.client.session.cookie_jar.clear()
    return {"Cookie": "openbear_web_session=" + approved.cookies["openbear_web_session"].value}


async def _request(env, headers, device, action, *, account=123, status=200, **extra):
    body = {"action": action, "deviceId": device, "account": account, **extra}
    resp = await env.client.post(PATH, headers=headers, json=body)
    data = await resp.json()
    assert resp.status == status, (action, resp.status, data.get("error"))
    assert data["ok"] is (status == 200)
    if status == 400:
        assert data == {"ok": False, "error": "invalid_request"}
    return data


async def _join(env, headers, device, **extra):
    return await _request(env, headers, device, "join", **({"name": "家", "platform": "linux"} | extra))


async def test_join_read_patch_stop_and_replay_protection(web_env, monkeypatch):
    e = web_env
    a, b = await _login(e), await _login(e)
    ts = 1_800_000_000_000
    monkeypatch.setattr(client_preferences, "now_ms", lambda: ts)
    home = {"id": HOME, "name": "家", "platform": "linux", "lastSyncAtMs": ts, "groups": None}
    work = {"id": WORK, "name": "公司", "platform": "win32", "lastSyncAtMs": ts, "groups": ["sites"]}
    initial = {"ok": True, "revision": 0, "data": {}, "devices": [home]}
    assert await _join(e, a, HOME) == initial
    assert await _join(e, a, HOME, name="不覆盖", platform="darwin") == initial
    disallowed = [("read", {"groups": []}), ("patch", {"revision": 0, "changes": DARK}), ("stop", {"targetId": HOME})]
    for action, args in disallowed:
        assert (await _request(e, b, WORK, action, status=403, **args))["error"] == "sync_stopped"
    both = await _join(e, b, WORK, name="公司", platform="win32", groups=["sites"])
    assert {d["id"]: d for d in both["devices"]} == {HOME: home, WORK: work}
    ts += 1
    # A normal frequent read must not acquire or wake the shared writer.
    async with e.db.write_transaction(label="hold-writer"), asyncio.timeout(2):
        assert await _request(e, b, WORK, "read", groups=["sites"]) == both
    ts += 120_000
    synced = await _request(e, b, WORK, "read")
    assert {d["id"]: d for d in synced["devices"]} == {HOME: home, WORK: work | {"lastSyncAtMs": ts}}
    changes = DARK | {"sites": [SITE]}
    saved = await _request(e, a, HOME, "patch", revision=0, changes=changes)
    assert saved["revision"] == 1 and saved["data"] == changes
    visible = saved | {"data": {"sites": [SITE]}}
    assert await _request(e, b, WORK, "read") == visible
    assert await _request(e, b, WORK, "patch", revision=1, changes=visible["data"]) == visible
    cleared = await _request(e, b, WORK, "patch", revision=1, changes={"sites": []})
    assert cleared["revision"] == 2 and cleared["data"] == {"sites": []}
    assert await _request(e, a, HOME, "read") == cleared | {"data": DARK | {"sites": []}}

    stopped = await _request(e, a, HOME, "stop", targetId=WORK)
    assert [d["id"] for d in stopped["devices"]] == [HOME] and stopped["revision"] == 2
    assert await _request(e, a, HOME, "stop", targetId=WORK) == stopped
    for action, args in disallowed + [("join", {"name": "公司", "platform": "win32", "groups": ["sites"]})]:
        denied = await _request(e, b, WORK, action, status=403, **args)
        assert denied == {"ok": False, "error": "sync_stopped"}
    assert await _request(e, a, HOME, "stop", targetId=HOME) == {"ok": True}
    assert (await _request(e, a, HOME, "read", groups=["keys"], status=403))["error"] == "sync_stopped"
    assert (await _join(e, a, HOME, status=403))["error"] == "sync_stopped"
    replacement = await _join(e, b, NEW, name="公司", platform="darwin")
    assert [d["id"] for d in replacement["devices"]] == [NEW]
    assert replacement["data"] == DARK | {"sites": []} and replacement["revision"] == 2
    assert (await _join(e, b, WORK, status=403))["error"] == "sync_stopped"


async def test_device_selection_filters_responses_and_rejects_mixed_patch_atomically(web_env, monkeypatch):
    e = web_env
    a, b = await _login(e), await _login(e)
    ts = 1_800_000_000_000
    monkeypatch.setattr(client_preferences, "now_ms", lambda: ts)
    await _join(e, a, HOME)
    sites = {"sites": [SITE]}
    full = DARK | sites | {"notifications": NOTICE}
    await _request(e, a, HOME, "patch", revision=0, changes=full)
    joined = await _join(e, b, WORK, groups=["appearance"])
    assert joined["data"] == DARK and joined["revision"] == 1
    assert {d["id"]: d["groups"] for d in joined["devices"]} == {HOME: None, WORK: ["appearance"]}
    async with e.db.write_transaction(label="hold-writer"), asyncio.timeout(2):
        assert await _request(e, b, WORK, "read") == joined
    ts += 120_000
    assert (await _request(e, b, WORK, "read"))["data"] == DARK  # heartbeat transaction
    empty = await _request(e, b, WORK, "read", groups=[])
    assert empty["data"] == {} and empty["revision"] == 1
    assert {d["id"]: d["groups"] for d in empty["devices"]} == {HOME: None, WORK: []}
    assert await _request(e, b, WORK, "read") == empty
    assert await _join(e, b, WORK) == empty
    conflict = {"ok": False, "error": "sync_conflict"}
    assert await _request(e, b, WORK, "patch", revision=1, changes=DARK, status=409) == conflict

    assert (await _join(e, b, WORK, groups=["sites"]))["data"] == sites
    light = {"appearance": {"appearance": "light"}}
    mixed = light | {"sites": []}
    assert await _request(e, b, WORK, "patch", revision=1, changes=mixed, status=409) == conflict
    unchanged = await _request(e, a, HOME, "read")
    assert unchanged["data"] == full and unchanged["revision"] == 1
    assert (await _request(e, b, WORK, "read", groups=["appearance"]))["data"] == DARK
    updated = await _request(e, b, WORK, "patch", revision=1, changes=light)
    assert updated["data"] == light and updated["revision"] == 2
    assert (await _request(e, a, HOME, "read"))["data"] == full | light
    stopped = await _request(e, b, WORK, "stop", targetId=HOME)
    assert stopped["data"] == light and stopped["revision"] == 2
    assert {d["id"]: d["groups"] for d in stopped["devices"]} == {WORK: ["appearance"]}


async def test_concurrent_account_revision_has_one_winner_then_retry(web_env):
    e = web_env
    a, b = await _login(e), await _login(e)
    await _join(e, a, HOME)
    await _join(e, b, WORK)
    attempts = [(a, HOME, DARK), (b, WORK, {"sites": [SITE]})]
    responses = await asyncio.gather(*(e.client.post(PATH, headers=h, json={
        "deviceId": device, "account": 123, "action": "patch", "revision": 0, "changes": changes,
    }) for h, device, changes in attempts))
    assert sorted(r.status for r in responses) == [200, 409]
    loser = next(i for i, r in enumerate(responses) if r.status == 409)
    assert await responses[loser].json() == {"ok": False, "error": "sync_conflict"}
    headers, device, changes = attempts[loser]
    latest = await _request(e, headers, device, "read")
    assert latest == await responses[1 - loser].json()
    assert latest["revision"] == 1 and latest["data"] == attempts[1 - loser][2]
    retry = await _request(e, headers, device, "patch", revision=1, changes=changes)
    assert retry["revision"] == 2 and retry["data"] == DARK | {"sites": [SITE]}


async def _events(ws):
    # resync's snapshot uses the same FIFO as preference events: no timing-based negative assertions.
    await ws.send_json({"type": "resync"})
    events = []
    while True:
        msg = await ws.receive_json(timeout=3)
        if msg["type"] == "snapshot":
            return events
        if msg["type"] == "preference-sync":
            events.append(msg)


async def test_owner_only_notifications_groups_and_account_isolation(web_env, monkeypatch):
    e = web_env
    a, b, other = await _login(e), await _login(e), await _login(e, 456)
    sockets = [await e.client.ws_connect("/api/events/ws", headers=h) for h in (a, b, other)]
    try:
        for ws in sockets:
            assert (await ws.receive_json(timeout=3))["type"] == "snapshot"
        groups = ["sites", "navigation"]
        await _join(e, a, HOME, groups=groups)
        await _join(e, a, HOME)
        await _join(e, b, WORK)
        reported = await _request(e, b, WORK, "read", groups=[])
        assert {d["id"]: d["groups"] for d in reported["devices"]} == {HOME: groups, WORK: []}
        assert await _request(e, a, HOME, "read", groups=groups[::-1]) == reported
        await _request(e, b, WORK, "read", groups=[])
        await _join(e, b, WORK, groups=["sites"])
        current = await _request(e, a, HOME, "read")
        assert current["revision"] == 0 and current["data"] == {}
        assert {d["id"]: d["groups"] for d in current["devices"]} == {HOME: groups, WORK: ["sites"]}
        await _request(e, a, HOME, "patch", revision=0, changes={"sites": [SITE]})
        await _request(e, b, WORK, "patch", revision=1, changes={"sites": [SITE]})
        await _request(e, b, WORK, "patch", revision=0, changes=DARK, status=409)
        monkeypatch.setattr(client_preferences, "now_ms", lambda: 2_400_000_000_000)
        await _request(e, a, HOME, "read", groups=groups)
        assert (await _join(e, other, HOME, status=403))["error"] == "account_mismatch"
        assert (await _request(e, other, HOME, "read", account=456, status=403))["error"] == "sync_stopped"
        isolated = await _join(e, other, HOME, account=456)
        assert isolated["data"] == {} and isolated["revision"] == 0 and len(isolated["devices"]) == 1
        assert (await _request(e, other, HOME, "stop", account=456, targetId=WORK, status=403))["error"] == "sync_stopped"
        await _request(e, other, HOME, "patch", account=456, revision=0, changes=DARK)
        assert (await _request(e, b, WORK, "read"))["data"] == {"sites": [SITE]}
        await _request(e, a, HOME, "stop", targetId=WORK)
        await _request(e, a, HOME, "stop", targetId=WORK)
        await _request(e, a, HOME, "stop", targetId=HOME)
        assert (await _request(e, other, HOME, "read", account=456))["data"] == DARK
        mine = [0, 0, 0, 0, 1, 1, 1]
        for ws, revisions in zip(sockets, (mine, mine, [0, 1]), strict=True):
            assert await _events(ws) == [{"type": "preference-sync", "revision": rev} for rev in revisions]
    finally:
        for ws in sockets:
            await ws.close()


async def test_requires_controller_cookie_origin_and_session_identity(web_env, monkeypatch):
    e = web_env
    assert (await _join(e, {}, HOME, status=401))["error"] == "unauthorized"
    h = await _login(e, LOCAL_OWNER_ID)
    for headers, code in [({"Origin": "https://elsewhere.invalid"}, "csrf_origin_rejected"),
                          ({"X-OpenBear-Gateway-Session": "no"}, "controller_only")]:
        assert (await _join(e, h | headers, HOME, account=LOCAL_OWNER_ID, status=403))["error"] == code
    await _join(e, h, HOME, account=True, status=400)
    await _join(e, h, HOME, account="1", status=400)
    await _join(e, h, HOME, account=456, status=403)
    settings = e.server.config.managed
    monkeypatch.setattr(settings, "enabled", True)
    monkeypatch.setattr(e.server, "managed_runtime", SimpleNamespace(settings=settings), raising=False)
    assert (await _join(e, h, HOME, account=LOCAL_OWNER_ID, status=403))["error"] == "controller_only"
    monkeypatch.setattr(settings, "auth_mode", "gateway")
    monkeypatch.setattr(settings, "instance_id", "fixture")
    monkeypatch.setattr(settings, "gateway_key", "fixture-key")
    gateway = {"X-OpenBear-Instance": "fixture", "X-OpenBear-Gateway-Key": "fixture-key", "X-OpenBear-Gateway-Session": "test"}
    assert (await _join(e, gateway, HOME, account=LOCAL_OWNER_ID, status=403))["error"] == "gateway_route_forbidden"
    assert not await e.db.conn.execute_fetchall("SELECT 1 FROM client_preference_devices")


async def test_all_groups_and_legal_limits(web_env):
    e, h = web_env, await _login(web_env)
    keys = ["console", f"site-{uuid4()}", "x" * 64] + [f"page-{n}" for n in range(509)]
    changes = {
        "navigation": {"order": keys, "more": keys[:0:-1]},
        "layout": {"sidebar": "folders", "collapsed": True, "folded": ["memory", "tasks", "files", "notes"]},
        **DARK,
        "general": {"closeMode": "hide", "rememberMain": False, "rememberAux": True, "rememberDesktop": True},
        "keys": {"toggle": "A" * 50, "newChat": "Ctrl+N", "settings": ""},
        "notifications": NOTICE,
    }
    groups = ["sites", *changes]
    joined = await _join(e, h, HOME, name="家" * 80, groups=groups)
    assert joined["devices"][0]["groups"] == groups
    saved = await _request(e, h, HOME, "patch", revision=0, changes=changes)
    assert saved["data"] == changes and "sites" not in saved["data"]
    prefix = "http://[::1]:8888/"
    sites = [SITE | {"key": f"site-{uuid4()}", "label": "站" * 255,
                     "url": (prefix + str(i)).ljust(4096, "z")} for i in range(200)]
    saved = await _request(e, h, HOME, "patch", revision=1, changes={"sites": sites})
    assert saved["data"] == changes | {"sites": sites} and saved["revision"] == 2
    assert await _request(e, h, HOME, "read") == saved


async def test_rejects_invalid_envelopes_and_private_settings_atomically(web_env):
    e, h = web_env, await _login(web_env)
    for invalid in ("{", "[]", "null", "{}"):
        resp = await e.client.post(PATH, headers=h | {"Content-Type": "application/json"}, data=invalid)
        assert resp.status == 400
    for device in (None, {}, "not-an-id", "A" + HOME[1:], HOME[:14] + "1" + HOME[15:], uuid4().hex):
        await _join(e, h, device, status=400)
    for params in ({"name": "  "}, {"name": "x" * 81}, {"name": "\ud800"}, {"platform": "macOS"}, {"changes": DARK}):
        await _join(e, h, HOME, status=400, **params)
    for invalid in (None, "sites", ["sites", "sites"], ["history"], [True], [[]]):
        await _request(e, h, HOME, "read", groups=invalid, status=400)
        await _join(e, h, HOME, groups=invalid, status=400)
    await _request(e, h, HOME, "read", targetId=WORK, groups=["sites"], status=400)
    await _request(e, h, HOME, "stop", targetId="bad", status=400)
    await _request(e, h, HOME, "unknown", status=400)
    initial = await _join(e, h, HOME)
    await _request(e, h, HOME, "patch", revision=0, changes=DARK, groups=[], status=400)
    for rev in (-1, 0.0, True, "0", None):
        await _request(e, h, HOME, "patch", revision=rev, changes=DARK, status=400)
    for changes in ({}, [], None, {"session": {}}, {"sites": [SITE, SITE]}, {"sites": [SITE] * 201},
                    {"navigation": {"order": ["console", "a", "a"], "more": []}},
                    {"navigation": {"order": ["console", "a"], "more": ["console"]}},
                    {"navigation": {"order": ["console", "a"], "more": ["b"]}},
                    {"navigation": {"order": ["console", "x" * 65], "more": []}},
                    {"navigation": {"order": ["console"] + [f"p{i}" for i in range(512)], "more": []}},
                    {"layout": {"sidebar": "recent", "collapsed": True, "folded": ["files", "files"]}},
                    {"layout": {"sidebar": "recent", "collapsed": 1, "folded": []}},
                    {"appearance": {"appearance": "red"}}, {"general": {"closeMode": "quit"}},
                    {"keys": {"toggle": "x" * 51, "newChat": "", "settings": ""}},
                    {"notifications": NOTICE | {"duration": 4000}}, {"notifications": NOTICE | {"enabled": True}}):
        await _request(e, h, HOME, "patch", revision=0, changes=changes, status=400)
    urls = ["file:///tmp/test", "https://bad host", "https://h:65536/", "https://user@host/", "http://a:b@host/",
            "http://x/" + "z" * 4088, "https://h/?token=a", "https://h/#/app?AcCeSs_ToKeN=abc",
            "https://h/?%61pi-key=abc", "https://h/#password=a", "https://h/?_ob_ctx=abc",
            "https://h/?next=%2Fpage%3Fsignature%3Dabc", "https://h/#id_token=abc", "https://h/inner-app-share#x"]
    for invalid in [{"url": url} for url in urls] + [{"label": ""}, {"label": "x" * 256}, {"keep": 1}, {"key": "site-bad"},
                                                   {"icon": "invalid"}, {"history": []}]:
        await _request(e, h, HOME, "patch", revision=0, changes=DARK | {"sites": [SITE | invalid]}, status=400)
    assert await _request(e, h, HOME, "read") == initial
