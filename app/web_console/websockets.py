"""Connection-local WebSocket lifetime management for the Web application."""
from __future__ import annotations

import asyncio

from aiohttp import WSCloseCode, web
from aiohttp.web import WebSocketResponse

from app.logging import get_logger

log = get_logger(__name__)
_CLOSE_TIMEOUT = 1.0
_DISCONNECTS = (ConnectionResetError, BrokenPipeError, ConnectionAbortedError)


class PeerDisconnected(ConnectionError):
    """Only raised at the socket write boundary, not by application work."""


def _pending_frames(ws: WebSocketResponse) -> tuple[asyncio.Task, ...]:
    # aiohttp 3.14 shields large deflate+write tasks and keeps them here until
    # done. Older versions don't have this set. Never cancel or alter it: the
    # compressor and the wire must advance together.
    return tuple(getattr(getattr(ws, "_writer", None), "_background_tasks", ()))


def _frame_finished(task: asyncio.Task) -> None:
    if task.cancelled():
        return
    try:
        task.result()
    except _DISCONNECTS:
        pass
    except Exception:
        log.exception("WebSocket 后台压缩发送失败")


def _observe_pending_frames(ws: WebSocketResponse) -> None:
    # asyncio.shield can detach its result callback when its waiter is
    # cancelled. Sender cancellation and connection teardown can overlap.
    for task in _pending_frames(ws):
        task.remove_done_callback(_frame_finished)
        task.add_done_callback(_frame_finished)


async def send_text(ws: WebSocketResponse, text: str) -> None:
    try:
        await ws.send_str(text)
    except asyncio.CancelledError:
        _observe_pending_frames(ws)
        raise
    except _DISCONNECTS as exc:
        raise PeerDisconnected(str(exc)) from exc


async def _close(ws: WebSocketResponse, request: web.Request) -> None:
    transport = request.transport
    if transport is None:
        return
    try:
        async with asyncio.timeout(_CLOSE_TIMEOUT):
            if ws.prepared:
                # Do not let a CLOSE control frame overtake an in-flight
                # compressed data frame. wait() never cancels the senders.
                while pending := _pending_frames(ws):
                    await asyncio.wait(pending)
                if await ws.close(code=WSCloseCode.GOING_AWAY, message=b"server shutdown"):
                    return
                # Another close already owns the handshake.
                if transport.is_closing():
                    return
    except (TimeoutError, ConnectionError):
        pass
    except Exception:
        log.exception("WebSocket 关停失败")
    # A stalled drain, a close already awaiting its peer, or a handshake
    # interrupted before the writer was ready. Never cancel the HTTP handler.
    transport.abort()


class WebSockets:
    """One registry per application, independent of URL and subprotocol."""

    def __init__(self) -> None:
        self._active: dict[WebSocketResponse, web.Request] = {}
        self._stopping = False

    async def prepare(self, request: web.Request, response: web.StreamResponse) -> None:
        if not isinstance(response, WebSocketResponse):
            return
        # This runs before the 101 headers, even for requests admitted before
        # the site stopped that were still authenticating during shutdown.
        if self._stopping:
            raise web.HTTPServiceUnavailable(headers={"Retry-After": "1"})
        self._active[response] = request

        def finished(_task: asyncio.Task) -> None:
            self._active.pop(response, None)
            _observe_pending_frames(response)

        request.task.add_done_callback(finished)

    async def stop_accepting(self, _app: web.Application) -> None:
        self._stopping = True

    async def close(self, _app: web.Application) -> None:
        await asyncio.gather(*(_close(ws, request) for ws, request in tuple(self._active.items())))
