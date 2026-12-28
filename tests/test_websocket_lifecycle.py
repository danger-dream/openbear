"""Real aiohttp shutdown, early disconnects and cancelled permessage-deflate sends."""
from __future__ import annotations

import asyncio
import logging
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from aiohttp import ClientSession, WSServerHandshakeError, WSMsgType, web
from aiohttp.compression_utils import ZLibCompressor

from app.web_admin import WebAdminServer
from tests.test_web_admin import _login_cookie, web_env


async def test_shutdown_sweeps_upgrades_in_parallel_but_drains_http_and_rejects_late_upgrade():
    # Use the production AppRunner defaults (TestServer enables handler cancellation).
    server = WebAdminServer.__new__(WebAdminServer)
    server.config = SimpleNamespace(web=SimpleNamespace(custom_url=""))
    server.session_from_request = AsyncMock(return_value=SimpleNamespace(chat_id=1))

    async def context(app):
        yield

    server._realtime_context = server._web_push_context = context
    server._realtime_shutdown = AsyncMock()
    app = server.make_app()
    handshaking, writing, swept, commit = (asyncio.Event() for _ in range(4))

    async def upgrade(request):
        if "late" in request.query:
            handshaking.set()
            await swept.wait()
        ws = web.WebSocketResponse(heartbeat=25)
        await ws.prepare(request)
        # No receiver on either side during the sweep. Each unresponsive peer
        # would otherwise cost the default 10s close timeout.
        await swept.wait()
        await ws.receive()
        return ws

    async def write(request):
        await request.read()
        writing.set()
        await commit.wait()
        return web.Response(text="committed")

    async def after_sweep(app):
        swept.set()

    app.add_routes([web.get("/other-protocol", upgrade), web.post("/write", write)])
    app.on_shutdown.append(after_sweep)
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", 0).start()
    origin = f"http://127.0.0.1:{runner.addresses[0][1]}"
    cleanup = None
    try:
        async with ClientSession() as client, asyncio.timeout(4):
            peers = [await client.ws_connect(origin + "/other-protocol") for _ in range(5)]
            late = asyncio.ensure_future(client.ws_connect(origin + "/other-protocol?late"))
            post = asyncio.ensure_future(client.post(origin + "/write", data=b"work"))
            await asyncio.gather(handshaking.wait(), writing.wait())
            cleanup = asyncio.create_task(runner.cleanup())
            await swept.wait()
            with pytest.raises(WSServerHandshakeError) as rejected:
                await late
            assert rejected.value.status == 503
            for ws in peers:
                # These peers deliberately didn't answer before the deadline.
                # aiohttp's late auto-reply can change close_code to a local
                # 1006, but the server's code is preserved in the CLOSE frame.
                frame = await ws.receive()
                assert frame.type == WSMsgType.CLOSE
                assert frame.data == 1001
            assert not cleanup.done() and not post.done()
            commit.set()
            assert await (await post).text() == "committed"
            await cleanup
    finally:
        commit.set()
        swept.set()
        await asyncio.wait_for(cleanup or runner.cleanup(), 2)


@pytest.mark.parametrize("active", [False, True], ids=["delayed", "active"])
async def test_chat_and_global_shutdown_drain_without_client_heartbeats(web_env, active):
    row = await web_env.server._create_web_conversation(123, title="shutdown")
    cookie = await _login_cookie(web_env)
    headers = {"Cookie": f"openbear_web_session={cookie}"}
    chat = await web_env.client.ws_connect(f"/api/conversations/{row['conversation_uuid']}/ws", headers=headers)
    events = await web_env.client.ws_connect("/api/events/ws", headers=headers)
    assert (await chat.receive_json(timeout=3))["type"] == "state"
    assert (await events.receive_json(timeout=3))["type"] == "snapshot"

    async def receive_close(ws, code):
        if ws is events:
            assert (await events.receive_json(timeout=3))["type"] == "reconnect"
        frame = await ws.receive(timeout=3)
        assert frame.type == WSMsgType.CLOSE
        assert frame.data == code
        if active:
            assert ws.closed and ws.exception() is None
            assert ws.close_code == code

    async def receive_frames():
        await asyncio.gather(receive_close(chat, 1001), receive_close(events, 1012))

    # Active clients can auto-reply during shutdown. Delayed clients must not
    # hold shutdown open even if they don't read until cleanup has returned.
    closing = asyncio.create_task(web_env.client.server.close())
    try:
        if active:
            await receive_frames()
        done, _ = await asyncio.wait([closing], timeout=3)
        assert closing in done
        await closing
        if not active:
            await receive_frames()
        assert not web_env.server._live_for(row)._subscribers
        assert not web_env.server.global_realtime.clients
    finally:
        await asyncio.gather(chat.close(), events.close())
        await asyncio.wait_for(closing, 2)


@pytest.mark.parametrize("suffix", ["", "?bootstrap=incremental"])
async def test_first_chat_send_reset_is_a_disconnect_not_a_handler_error(web_env, monkeypatch, caplog, suffix):
    row = await web_env.server._create_web_conversation(123, title="reset")
    cookie = await _login_cookie(web_env)
    reset = AsyncMock(side_effect=ConnectionResetError("Cannot write to closing transport"))
    monkeypatch.setattr(web.WebSocketResponse, "send_str", reset)
    with caplog.at_level(logging.ERROR):
        ws = await web_env.client.ws_connect(f"/api/conversations/{row['conversation_uuid']}/ws{suffix}",
                                             headers={"Cookie": f"openbear_web_session={cookie}"})
        assert (await ws.receive(timeout=3)).type == WSMsgType.CLOSE
    reset.assert_awaited_once()
    assert not web_env.server._live_for(row)._subscribers
    assert not [r for r in caplog.records if r.name == "aiohttp.server" and r.levelno >= logging.ERROR]


async def test_bootstrap_connection_error_outside_socket_write_is_not_hidden(web_env, monkeypatch, caplog):
    row = await web_env.server._create_web_conversation(123, title="backend failure")
    cookie = await _login_cookie(web_env)
    error = ConnectionResetError("not the WebSocket")
    monkeypatch.setattr(web_env.server, "_chat_payload", AsyncMock(side_effect=error))
    with caplog.at_level(logging.ERROR, logger="aiohttp.server"):
        ws = await web_env.client.ws_connect(f"/api/conversations/{row['conversation_uuid']}/ws",
                                             headers={"Cookie": f"openbear_web_session={cookie}"})
        await ws.receive(timeout=3)
    assert any(r.exc_info and r.exc_info[1] is error for r in caplog.records)
    assert not web_env.server._live_for(row)._subscribers


@pytest.mark.parametrize("channel", ["chat", "global"])
@pytest.mark.parametrize("bug", [False, True])
async def test_cancelled_writer_observes_late_compression_error(web_env, monkeypatch, caplog, channel, bug):
    # Hold aiohttp's actual shielded compression task until the receiver has
    # closed the transport and cancelled the application writer awaiting it.
    row = await web_env.server._create_web_conversation(123, title="compression")
    cookie = await _login_cookie(web_env)
    path = f"/api/conversations/{row['conversation_uuid']}/ws" if channel == "chat" else "/api/events/ws"
    ws = await web_env.client.ws_connect(path, compress=15, headers={"Cookie": f"openbear_web_session={cookie}"})
    assert (await ws.receive_json(timeout=3))["type"] in {"state", "snapshot"}
    assert ws.compress
    started = asyncio.get_running_loop().create_future()
    resume = asyncio.Event()
    compress = ZLibCompressor.compress

    async def delayed(self, data):
        started.set_result(asyncio.current_task())
        await resume.wait()
        if bug:
            raise ValueError("compression bug")
        return await compress(self, data)

    monkeypatch.setattr(ZLibCompressor, "compress", delayed)
    if channel == "chat":
        subscribers = web_env.server._live_for(row)._subscribers
        packet = {"type": "message_visibility.changed", "visibility": "x" * 65536}
    else:
        subscribers = web_env.server.global_realtime.clients
        packet = {"type": "patch", "value": "x" * 65536}
    try:
        async with asyncio.timeout(3):
            next(iter(subscribers)).put_nowait(packet)
            inner = await started
            await ws.close()
            while subscribers:
                await asyncio.sleep(0)
            await asyncio.sleep(0)
            assert not inner.done()
            resume.set()
            await asyncio.wait([inner])  # unlike gather, does not retrieve exceptions
            await asyncio.sleep(0)
            # CPython's flag before the test itself retrieves the exception.
            unobserved = inner._log_traceback
            assert isinstance(inner.exception(), ValueError if bug else ConnectionResetError)
            assert not unobserved
            errors = [r for r in caplog.records if r.exc_info and r.levelno >= logging.ERROR]
            if bug:
                assert any(str(r.exc_info[1]) == "compression bug" for r in errors)
            else:
                assert not errors
    finally:
        resume.set()
        await ws.close()
