"""Keep synchronous media serializers off the event loop without changing their API."""
from __future__ import annotations

import asyncio
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context
from typing import Any, TypeVar

from app.llm.base import Message

_T = TypeVar("_T")
# Cancellation cannot stop a running decoder. Serialize these jobs without
# occupying the event loop or competing with the default executor for DNS.
_WORKER = ThreadPoolExecutor(max_workers=1, thread_name_prefix="llm-images")


def _image_blocks(content: Any) -> bool:
    if not isinstance(content, list):
        return False
    for block in content:
        if not isinstance(block, dict):
            continue
        kind = str(block.get("type") or "").lower()
        if kind in ("image", "input_image", "image_url"):
            return True
        if kind == "tool_result" and _image_blocks(block.get("content")):
            return True
    return False


def has_images(messages: list[Message]) -> bool:
    for message in messages:
        if not isinstance(message, dict):
            continue
        if _image_blocks(message.get("content")) or _image_blocks(message.get("output")):
            return True
        for item in message.get("native_output_items") or ():
            if isinstance(item, dict) and (_image_blocks(item.get("content")) or _image_blocks(item.get("output"))):
                return True
    return False


async def run_image_work(offload: bool, fn: Callable[..., _T], /, *args: Any, **kwargs: Any) -> _T:
    if not offload:
        return fn(*args, **kwargs)
    context = copy_context()
    return await asyncio.get_running_loop().run_in_executor(
        _WORKER, lambda: context.run(fn, *args, **kwargs),
    )
