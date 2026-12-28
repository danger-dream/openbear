"""Exercise the async request paths, not just the synchronous image serializer."""
from __future__ import annotations

import asyncio
import threading

import pytest
from PIL import Image

from app.llm import image_limits
from app.llm.anthropic import AnthropicBackend
from app.llm.image_limits import request_image_copies
from app.llm.image_work import has_images, run_image_work
from app.llm.openai_chat import OpenAIChatBackend
from app.llm.openai_responses import OpenAIResponsesBackend
from app.llm.retry import RetryPolicy
from app.runtime.model_call import ModelCallDriver, PreparedRequest
from tests.test_context_strategies import env as env

MODEL = "claude-test"


@pytest.fixture
def messages(tmp_path):
    path = tmp_path / "wide.png"
    Image.new("RGB", (2100, 40), "red").save(path)
    return [{"role": "user", "content": [{"type": "image", "path": str(path), "mime_type": "image/png"}]}]


class Capture:
    def __init__(self):
        self.sent = []

    async def post_sse(self, url, headers, payload, **kwargs):
        self.sent.append(payload)
        if url.endswith("/messages"):
            yield "message_stop", {"type": "message_stop"}
        elif url.endswith("/responses"):
            yield "response.completed", {"type": "response.completed", "response": {"output": []}}
        else:
            yield "__openbear_done__", {}

    async def post_json(self, url, headers, payload, **kwargs):
        self.sent.append(payload)
        return {"content": [], "output": [], "choices": [{"message": {"content": "done"}}]}


@pytest.mark.parametrize("cls", [AnthropicBackend, OpenAIChatBackend, OpenAIResponsesBackend])
@pytest.mark.parametrize("stream", [True, False])
async def test_image_build_off_loop_preserves_wire_payload(messages, cls, stream, monkeypatch):
    client = Capture()
    backend = cls(client, "https://relay.invalid", "test")
    opts = dict(model=MODEL, system="test", session_id="s", cache_ttl="1h", native_continuation=True)
    expected = backend.build_payload(messages, stream=stream, **opts)
    main = threading.get_ident()
    calls = []
    original = image_limits.prepare_image

    def checked(*args):
        calls.append(threading.get_ident())
        return original(*args)

    monkeypatch.setattr(image_limits, "prepare_image", checked)
    if stream:
        async for _ in backend.stream(messages, **opts):
            pass
    else:
        await backend.complete(messages, **opts)
    assert len(calls) == 1 and calls[0] != main
    assert client.sent == [expected]


async def test_estimate_and_transport_share_only_one_attempt(env, messages, monkeypatch):
    client = Capture()
    backend = AnthropicBackend(client, "https://relay.invalid", "test")
    manager = env.manager
    manager.backend, manager.model = backend, MODEL
    driver = ModelCallDriver(RetryPolicy(max_retries=0))
    main = threading.get_ident()
    original = image_limits.prepare_image
    threads = []

    def checked(*args):
        threads.append(threading.get_ident())
        return original(*args)

    monkeypatch.setattr(image_limits, "prepare_image", checked)

    async def prepare(tail):
        outgoing = await manager.prepare(messages, system="", tools=[])
        return PreparedRequest(backend, outgoing, {"model": MODEL})

    for n in (1, 2):
        await driver.call(prepare, lambda _: None)
        assert len(threads) == n and main not in threads
        assert len(client.sent) == n
    assert client.sent[0] == client.sent[1]


async def test_overlay_and_window_selection_stay_off_loop(env, messages, monkeypatch):
    manager = env.manager
    manager.backend = AnthropicBackend(None, "https://relay.invalid", "test")
    manager.model = MODEL
    main = threading.get_ident()
    original = image_limits.prepare_image_payload
    threads = []

    def checked(*args, **kwargs):
        threads.append(threading.get_ident())
        return original(*args, **kwargs)

    monkeypatch.setattr("app.llm.anthropic.prepare_image_payload", checked)
    stored = [{"role": "user", "content": "see attached reference"}]
    with request_image_copies():
        await manager.prepare(stored, system="", tools=[], force=True,
                              request_view=lambda items: messages if items else [])
    assert len(threads) > 2 and main not in threads


async def test_cancelling_image_work_never_sends_request(messages, monkeypatch):
    client = Capture()
    backend = AnthropicBackend(client, "https://relay.invalid", "test")
    entered = asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()
    original = image_limits.prepare_image

    def pause(*args):
        assert threading.get_ident() != main
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(5)
        return original(*args)

    main = threading.get_ident()
    monkeypatch.setattr(image_limits, "prepare_image", pause)
    task = asyncio.create_task(backend.complete(messages, model=MODEL))
    try:
        await asyncio.wait_for(entered.wait(), 3)
        # Plain text should make progress even while the only image worker is busy.
        plain = Capture()
        other = AnthropicBackend(plain, "https://relay.invalid", "test")
        await asyncio.wait_for(other.complete([{"role": "user", "content": "hello"}], model=MODEL), 2)
        assert len(plain.sent) == 1
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        release.set()
        await run_image_work(True, lambda: None)
    assert not client.sent


def test_image_cache_is_keyed_by_content_and_limits(messages, tmp_path):
    relay = AnthropicBackend(None, "https://relay.invalid", "test")
    direct = AnthropicBackend(None, "https://api.anthropic.com", "test")
    with request_image_copies() as cache:
        first = relay.build_payload(messages, model=MODEL)
        assert first == direct.build_payload(messages, model=MODEL)
        assert len(cache.copies) == 2
        Image.new("RGB", (2100, 40), "blue").save(tmp_path / "wide.png")
        assert relay.build_payload(messages, model=MODEL) != first
        assert len(cache.copies) == 3
        (tmp_path / "wide.png").unlink()
        assert "图片无法" in relay.build_payload(messages, model=MODEL)["messages"][0]["content"][0]["text"]
    assert not cache.copies
    with request_image_copies() as cache:
        cache.remaining = 1
        Image.new("RGB", (2100, 40), "red").save(tmp_path / "wide.png")
        assert relay.build_payload(messages, model=MODEL) == first
        assert not cache.copies


def test_detect_images_in_content_not_tool_arguments():
    image = {"type": "input_image"}
    assert has_images([{"content": [{"type": "Image"}]}])
    assert has_images([{"content": [{"type": "tool_result", "content": [image]}]}])
    assert has_images([{"native_output_items": [{"type": "function_call_output", "output": [image]}]}])
    assert not has_images([{"content": [{"type": "text", "text": "image"}], "tool_calls": [image]}])


async def test_concurrent_attempts_do_not_share_converted_images(messages, monkeypatch):
    backend = AnthropicBackend(Capture(), "https://relay.invalid", "test")
    original = image_limits.prepare_image
    calls = []
    both_ready = asyncio.Event()
    ready = 0

    def checked(*args):
        calls.append(threading.get_ident())
        return original(*args)

    monkeypatch.setattr(image_limits, "prepare_image", checked)

    async def prepare(tail):
        nonlocal ready
        await run_image_work(True, backend.build_payload, messages, model=MODEL)
        ready += 1
        if ready == 2:
            both_ready.set()
        await both_ready.wait()
        return PreparedRequest(backend, messages, {"model": MODEL})

    driver = ModelCallDriver(RetryPolicy(max_retries=0))
    async with asyncio.timeout(5):
        await asyncio.gather(*(driver.call(prepare, lambda _: None) for _ in range(2)))
    assert len(calls) == 2 and threading.get_ident() not in calls


@pytest.mark.parametrize('stream', [True, False])
@pytest.mark.parametrize('body', [
    {'messages': [{'content': [{'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,YQ=='}}]}]},
    {'messages': [{'content': [{'type': 'tool_result', 'content': [{'type': 'image', 'source': {}}]}]}]},
    {'input': [{'type': 'function_call_output', 'output': [{'type': 'input_image', 'image_url': 'data:image/png;base64,YQ=='}]}]},
])
async def test_http_image_encoding_is_off_loop_and_wire_compatible(monkeypatch, stream, body):
    import json

    import httpx

    from app.llm.client import HTTPClient

    url = 'https://relay.invalid/v1'
    body = {**body, 'stream': stream, 'model': '图像测试'}
    expected = httpx.Request('POST', url, json=body)
    seen = []
    encode = json.JSONEncoder.encode

    def track(self, data):
        if data is body:
            seen.append(threading.get_ident())
        return encode(self, data)

    def receive(request):
        assert request.content == expected.content
        assert request.headers['content-type'] == 'application/json'
        assert request.headers['x-sample'] == 'kept'
        return httpx.Response(200, content=b'data: [DONE]\n\n' if stream else b'{}')

    monkeypatch.setattr(json.JSONEncoder, 'encode', track)
    client = HTTPClient()
    await client.close()
    headers = {'X-Sample': 'kept'}
    async with httpx.AsyncClient(transport=httpx.MockTransport(receive)) as client._http:
        if stream:
            async for _ in client.post_sse(url, headers, body):
                pass
        else:
            await client.post_json(url, headers, body)
    assert len(seen) == 1 and seen[0] != threading.get_ident()
    assert headers == {'X-Sample': 'kept'}
