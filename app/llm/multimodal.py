"""中性多模态 content block 转各 LLM 协议原生入参。

中性消息保留图片和音频的本机路径，在构造上游 payload 时读取和编码，不把 base64 落库。
"""
from __future__ import annotations

import base64
import hashlib
import mimetypes
from pathlib import Path
from typing import Any

Content = str | list[dict[str, Any]]

_SUPPORTED_ANTHROPIC_IMAGE_MIMES = {"image/jpeg", "image/png", "image/gif", "image/webp"}


def _norm_mime(mime: str | None, path: str | None = None) -> str:
    raw = (mime or "").strip().lower()
    if raw in {"image/jpg", "image/pjpeg"}:
        return "image/jpeg"
    if raw:
        return raw
    if path:
        guessed, _enc = mimetypes.guess_type(path)
        if guessed:
            return guessed.lower()
    return "application/octet-stream"


def _media_bytes(path: Path) -> bytes:
    with path.open('rb') as stream:
        data = stream.read(20 * 1024 * 1024 + 1)
    if not data or len(data) > 20 * 1024 * 1024:
        raise ValueError('media size')
    digest = path.stem
    if len(digest) == 64 and all(c in '0123456789abcdef' for c in digest) and hashlib.sha256(data).hexdigest() != digest:
        raise ValueError('media snapshot changed')
    return data


def _image_data_url(block: dict[str, Any]) -> str:
    path = str(block.get("path") or "")
    if not path:
        raise ValueError("image block 缺少 path")
    p = Path(path)
    data = _media_bytes(p)
    mime = _norm_mime(str(block.get("mime_type") or block.get("mime") or ""), str(p))
    encoded = base64.b64encode(data).decode("ascii")
    return f"data:{mime};base64,{encoded}"


def _image_base64_source(block: dict[str, Any]) -> dict[str, str]:
    path = str(block.get("path") or "")
    if not path:
        raise ValueError("image block 缺少 path")
    p = Path(path)
    mime = _norm_mime(str(block.get("mime_type") or block.get("mime") or ""), str(p))
    if mime not in _SUPPORTED_ANTHROPIC_IMAGE_MIMES:
        raise ValueError(f"Anthropic 不支持的图片 MIME: {mime}")
    encoded = base64.b64encode(_media_bytes(p)).decode("ascii")
    return {"type": "base64", "media_type": mime, "data": encoded}


def _fallback_text_for_failed_image(block: dict[str, Any], exc: Exception) -> dict[str, str]:
    name = str(block.get("name") or block.get("path") or "图片")
    mime = str(block.get("mime_type") or block.get("mime") or "")
    detail = f"，MIME: {mime}" if mime else ""
    return {"type": "text", "text": f"[图片无法作为多模态输入读取：{name}{detail}；错误：{type(exc).__name__}]"}


def for_model_media(messages: list, backend: Any, model: str) -> list:
    inputs = getattr(backend, 'input_modalities', ('text', 'image'))
    protocol = backend.protocol
    # Older catalogs omit audio on the Responses model that accepts Codex audio inputs.
    audio = protocol in ('chat', 'responses') and ('audio' in inputs or (
        protocol == 'responses' and model == 'gpt-6.3-astra' and 'image' in inputs
    ))
    if audio and 'image' in inputs:
        return messages
    out = []
    for message in messages:
        content = message.get('content')
        if message.get('role') != 'user' or not isinstance(content, list):
            out.append(message)
            continue
        source = message.get('openbear_context_source')
        tool_media = isinstance(source, dict) and source.get('kind') == 'execution'
        blocks = []
        for block in content:
            kind = block.get('type') if isinstance(block, dict) else None
            if kind == 'audio' and not audio:
                block = {'type': 'text', 'text': '[当前模型或协议不支持音频输入，未提供这段声音；不能据此判断原片是否静音。]'}
            elif kind == 'image' and (tool_media or block.get('mcp')) and 'image' not in inputs:
                block = {'type': 'text', 'text': '[当前模型未声明图片输入能力，未提供这张图片。]'}
            blocks.append(block)
        out.append({**message, 'content': blocks})
    return out


def _audio_input(block: dict[str, Any], *, responses: bool = False) -> dict[str, Any]:
    try:
        fmt = {'audio/wav': 'wav', 'audio/mpeg': 'mp3'}[block['mime_type']]
        data = _media_bytes(Path(block['path']))
    except (KeyError, OSError, TypeError, ValueError):
        return {'type': 'input_text' if responses else 'text', 'text': '[音频文件无法读取，未提供这段声音。]'}
    return {'type': 'input_audio', 'input_audio': {'data': base64.b64encode(data).decode('ascii'), 'format': fmt}}


def text_from_content(content: Any) -> str:
    """把中性 content 安全降级为文本（用于不支持 list 的历史/边界场景）。"""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return "" if content is None else str(content)
    parts: list[str] = []
    for block in content:
        if not isinstance(block, dict):
            continue
        btype = str(block.get("type") or "").lower()
        if btype == "text":
            text = str(block.get("text") or "")
            if text:
                parts.append(text)
        elif btype == "audio":
            parts.append(f"[音频: {block.get('name') or block.get('path') or '未提供文件名'}]")
        elif btype == "image":
            name = str(block.get("name") or block.get("path") or "图片")
            mime = str(block.get("mime_type") or block.get("mime") or "")
            parts.append(f"[图片: {name}{', ' + mime if mime else ''}]")
    return "\n\n".join(p for p in parts if p)


def to_openai_chat_content(content: Any) -> str | list[dict[str, Any]]:
    """中性 content → OpenAI Chat message.content。"""
    if not isinstance(content, list):
        return "" if content is None else str(content)
    out: list[dict[str, Any]] = []
    for block in content:
        if not isinstance(block, dict):
            continue
        btype = str(block.get("type") or "").lower()
        if btype == "text":
            text = str(block.get("text") or "")
            if text:
                out.append({"type": "text", "text": text})
        elif btype == "audio":
            out.append(_audio_input(block))
        elif btype == "image":
            try:
                out.append({"type": "image_url", "image_url": {"url": _image_data_url(block)}})
            except Exception as exc:
                out.append(_fallback_text_for_failed_image(block, exc))
    return out or text_from_content(content)


def to_openai_responses_content(content: Any, *, output: bool = False) -> list[dict[str, Any]]:
    """中性 content → OpenAI Responses message.content。"""
    text_type = "output_text" if output else "input_text"
    if not isinstance(content, list):
        return [{"type": text_type, "text": "" if content is None else str(content)}]
    out: list[dict[str, Any]] = []
    for block in content:
        if not isinstance(block, dict):
            continue
        btype = str(block.get("type") or "").lower()
        if btype == "text":
            text = str(block.get("text") or "")
            if text:
                out.append({"type": text_type, "text": text})
        elif btype == "audio" and not output:
            out.append(_audio_input(block, responses=True))
        elif btype == "image" and not output:
            try:
                out.append({"type": "input_image", "image_url": _image_data_url(block)})
            except Exception as exc:
                fallback = _fallback_text_for_failed_image(block, exc)
                out.append({"type": text_type, "text": fallback["text"]})
    return out or [{"type": text_type, "text": text_from_content(content)}]


def to_anthropic_content(content: Any) -> str | list[dict[str, Any]]:
    """中性 content → Anthropic user/assistant content。

    仅 user 多模态会走到 image block；assistant 历史通常是字符串。
    """
    if not isinstance(content, list):
        return "" if content is None else str(content)
    out: list[dict[str, Any]] = []
    for block in content:
        if not isinstance(block, dict):
            continue
        btype = str(block.get("type") or "").lower()
        if btype == "text":
            text = str(block.get("text") or "")
            if text:
                out.append({"type": "text", "text": text})
        elif btype == "image":
            try:
                out.append({"type": "image", "source": _image_base64_source(block)})
            except Exception as exc:
                out.append(_fallback_text_for_failed_image(block, exc))
    return out or text_from_content(content)
