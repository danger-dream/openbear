from __future__ import annotations

import gzip

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from app.web_console.compression import accepts_gzip, compression_middleware

BIG = {"rows": [{"id": i, "text": "重复的内容" * 4} for i in range(200)]}


@pytest.mark.parametrize(("header", "expected"), [
    ("gzip, deflate, br", True),
    ("GZIP", True),
    ("deflate, br", False),
    ("gzip;q=0, *", False),
    ("*;q=0, gzip", True),
    ("br, *", True),
    ("gzip; q=0.0", False),
    ("", False),
])
def test_accepts_gzip(header, expected):
    assert accepts_gzip(header) is expected


@pytest.fixture
async def client(tmp_path):
    asset = tmp_path / "app.js"
    asset.write_bytes(b"console.log(1);" * 200)
    (tmp_path / "app.js.gz").write_bytes(gzip.compress(asset.read_bytes()))

    async def big(request):
        return web.json_response(BIG)

    async def small(request):
        return web.json_response({"ok": True})

    async def binary(request):
        return web.Response(body=b"\0" * 4096, content_type="application/octet-stream")

    async def file(request):
        return web.FileResponse(asset)

    async def stream(request):
        response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await response.prepare(request)
        await response.write(b"data: " + b"x" * 4096 + b"\n\n")
        return response

    app = web.Application(middlewares=[compression_middleware])
    app.router.add_get("/big", big)
    app.router.add_get("/small", small)
    app.router.add_get("/binary", binary)
    app.router.add_get("/stream", stream)
    app.router.add_get("/file", file)
    async with TestClient(TestServer(app)) as test_client:
        yield test_client


async def test_large_json_is_gzipped_only_when_accepted(client):
    response = await client.get("/big", headers={"Accept-Encoding": "gzip, deflate"})
    assert response.headers["Content-Encoding"] == "gzip"
    assert "Accept-Encoding" in response.headers["Vary"]
    assert int(response.headers["Content-Length"]) < 2000
    assert await response.json() == BIG

    plain = await client.get("/big", headers={"Accept-Encoding": "identity"})
    assert "Content-Encoding" not in plain.headers
    assert "Accept-Encoding" in plain.headers["Vary"]
    assert await plain.json() == BIG


async def test_small_binary_stream_and_head_are_untouched(client):
    accept = {"Accept-Encoding": "gzip"}
    assert "Content-Encoding" not in (await client.get("/small", headers=accept)).headers
    assert "Content-Encoding" not in (await client.get("/binary", headers=accept)).headers
    stream = await client.get("/stream", headers=accept)
    assert "Content-Encoding" not in stream.headers
    assert (await stream.read()).startswith(b"data: xxx")
    head = await client.head("/big", headers=accept)
    assert "Content-Encoding" not in head.headers


async def test_static_file_uses_prebuilt_sibling(client):
    response = await client.get("/file", headers={"Accept-Encoding": "gzip"}, auto_decompress=False)
    assert response.headers["Content-Encoding"] == "gzip"
    assert gzip.decompress(await response.read()) == b"console.log(1);" * 200
