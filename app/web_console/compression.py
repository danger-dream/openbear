"""Gzip for buffered text responses (JSON APIs, HTML).

Static files are not handled here: FileResponse already sends a prebuilt
``.br``/``.gz`` sibling. Streams, WebSockets and file downloads are not
``web.Response`` and pass through untouched.
"""
from __future__ import annotations

from aiohttp import hdrs, web

MIN_BYTES = 1024
_TEXT_TYPES = frozenset({
    "application/json", "application/javascript", "application/manifest+json",
    "application/xml", "image/svg+xml",
})


def _accepts(header: str, coding: str) -> bool:
    """A coding named outright wins over ``*``; q=0 refuses it."""
    star = False
    for part in header.lower().split(","):
        name, *params = (piece.strip() for piece in part.split(";"))
        if name not in {coding, "*"}:
            continue
        q = 1.0
        for param in params:
            key, _, value = param.partition("=")
            if key.strip() == "q":
                try:
                    q = float(value)
                except ValueError:
                    q = 0.0
        if name == coding:
            return q > 0
        star = q > 0
    return star


def accepts_gzip(header: str) -> bool:
    return _accepts(header, 'gzip')


class AssetResponse(web.FileResponse):
    async def prepare(self, request):
        # FileResponse selects siblings by substring; negotiate before it sees the list.
        header = request.headers.get(hdrs.ACCEPT_ENCODING, '')
        allowed = ', '.join(name for name in ('br', 'gzip') if _accepts(header, name))
        _add_vary(self)
        if header != allowed:
            headers = request.headers.copy()
            headers[hdrs.ACCEPT_ENCODING] = allowed
            request = request.clone(headers=headers)
        return await super().prepare(request)


def _compressible(response: web.StreamResponse) -> bool:
    if type(response) is not web.Response or response.prepared or response.compression:
        return False
    if response.status < 200 or response.status in {204, 206, 304}:
        return False
    if hdrs.CONTENT_ENCODING in response.headers:
        return False
    if "no-transform" in response.headers.get(hdrs.CACHE_CONTROL, "").lower():
        return False
    ctype = response.content_type
    return ctype.startswith("text/") or ctype in _TEXT_TYPES


def _add_vary(response: web.StreamResponse) -> None:
    vary = response.headers.get(hdrs.VARY, "")
    if "accept-encoding" not in vary.lower() and vary.strip() != "*":
        response.headers[hdrs.VARY] = f"{vary}, Accept-Encoding" if vary else "Accept-Encoding"


@web.middleware
async def compression_middleware(request: web.Request, handler):
    response = await handler(request)
    if not _compressible(response):
        return response
    _add_vary(response)
    body = response.body
    if (request.method != "HEAD" and isinstance(body, (bytes, bytearray)) and len(body) >= MIN_BYTES
            and accepts_gzip(request.headers.get(hdrs.ACCEPT_ENCODING, ""))):
        response.enable_compression(web.ContentCoding.gzip)
    return response
