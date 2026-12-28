"""Anthropic 协议 backend —— /v1/messages。

出：content_block_start/delta（text_delta / thinking_delta / input_json_delta）
    + message_delta(usage, stop_reason) + message_start(usage)
入：assistant 的 tool_use 块 + 顶层 system + role:user 里的 tool_result 块

★ thinking/redacted_thinking 多轮回传：工具循环内原始块（含签名/密文）
  必须保持完整、顺序与原值，不可由中性 reasoning 重建签名。
"""
from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any

from app.llm.base import (
    AgentResult,
    LLMBackend,
    Message,
    OpenBearLLMError,
    apply_fast_request_body,
    fast_request_parts,
    merge_fast_request_headers,
)
from app.llm.client import HTTPClient
from app.llm.error_payloads import error_event, read_error
from app.llm.events import StreamEvent, ToolCall, Usage
from app.llm.image_limits import prepare_image_payload
from app.llm.image_work import has_images, run_image_work
from app.llm.multimodal import for_model_media, text_from_content, to_anthropic_content
from app.llm.tool_arguments import safe_tool_arguments_dict
from app.llm.tool_input import ToolInputTracker
from app.logging import get_logger
from app.models.thinking import api_effort, normalize_think_level

log = get_logger("llm.anthropic")

_CACHE_EPHEMERAL = {"type": "ephemeral"}
_CACHE_EPHEMERAL_1H = {"type": "ephemeral", "ttl": "1h"}
FAST_MODE_BETA = "fast-mode-2026-02-01"


def _is_fast_mode(value: Any) -> bool:
    return str(value or "").strip().lower() == "fast"


def _norm_stop(stop_reason: str) -> str:
    """Anthropic stop_reason 归一到跨协议统一值。

    tool_use → tool_calls；end_turn/stop_sequence → stop；max_tokens → length。
    """
    return {
        "tool_use": "tool_calls",
        "end_turn": "stop",
        "stop_sequence": "stop",
        "max_tokens": "length",
        "": "stop",
    }.get(stop_reason, stop_reason)


def _active_tool_turn_start(messages: list[Message]) -> int | None:
    """Return the latest user turn's start if its tool cycle is still active."""
    last_user = max((i for i, m in enumerate(messages) if m.get("role") == "user"), default=-1)
    tail = messages[last_user + 1:]
    # A final assistant answer closes the tool turn. Tool results (neutral role
    # 'tool') do not: their preceding thinking must survive even with /think off.
    if not tail or tail[-1].get("role") not in {"tool", "assistant"}:
        return None
    if tail[-1].get("role") == "assistant" and not tail[-1].get("tool_calls"):
        return None
    return last_user + 1 if any(m.get("role") == "assistant" and m.get("tool_calls") for m in tail) else None


def _to_anthropic(messages: list[Message], *, include_thinking: bool = True) -> list[dict[str, Any]]:
    """中性消息 → Anthropic messages（system 单独抽出，不在这里）。"""
    out: list[dict[str, Any]] = []
    tool_turn_start = _active_tool_turn_start(messages) if not include_thinking else None
    for index, m in enumerate(messages):
        role = m["role"]
        if role == "system":
            continue  # system 顶层传，跳过
        if role == "assistant":
            blocks: list[dict[str, Any]] = []
            # New checkpoints hold the complete native turn; legacy checkpoints
            # contain only thinking. Preserve both without duplicating text/tools.
            native = [dict(item) for item in (m.get("native_output_items") or [])
                      if isinstance(item, dict)]
            keep_thinking = include_thinking or (tool_turn_start is not None and index >= tool_turn_start)
            if native and any(item.get("type") in {"text", "tool_use"} for item in native):
                blocks = (native if keep_thinking else [item for item in native
                          if item.get("type") not in {"thinking", "redacted_thinking"}])
                out.append({"role": "assistant", "content": blocks or ""})
                continue
            if keep_thinking:
                if native:
                    blocks.extend(item for item in native if item.get("type") in {"thinking", "redacted_thinking"})
                elif m.get("signature"):
                    blocks.append({
                        "type": "thinking",
                        "thinking": m.get("reasoning") or "",
                        "signature": m["signature"],
                    })
            if m.get("content"):
                blocks.append({"type": "text", "text": text_from_content(m.get("content"))})
            for i, tc in enumerate(m.get("tool_calls") or []):
                blocks.append({
                    "type": "tool_use",
                    "id": tc.id or f"call_{i}",
                    "name": tc.name,
                    "input": safe_tool_arguments_dict(tc.arguments),
                })
            out.append({"role": "assistant", "content": blocks or ""})
        elif role == "tool":
            out.append({
                "role": "user",
                "content": [{
                    "type": "tool_result",
                    "tool_use_id": m.get("tool_call_id", ""),
                    "content": m.get("content") or "",
                }],
            })
        else:  # user
            content = to_anthropic_content(m.get("content"))
            # Always the block form: a cache breakpoint needs a block, and a
            # message must keep one wire shape whether or not it carries one.
            if isinstance(content, str) and content:
                content = [{"type": "text", "text": content}]
            out.append({"role": "user", "content": content})

    # A neutral assistant may emit several tool results in one batch. Anthropic
    # represents every result as role=user, so combine only those already-adjacent
    # provider units. Later real/runtime users are separated by
    # repair_role_alternation's deterministic assistant bridge; an earlier cached
    # user unit is therefore never reopened and rewritten.
    normalized: list[dict[str, Any]] = []
    for message in out:
        if normalized and normalized[-1].get("role") == "user" and message.get("role") == "user":
            previous = dict(normalized[-1])
            previous_content = previous.get("content")
            current_content = message.get("content")
            previous_blocks = (
                list(previous_content)
                if isinstance(previous_content, list)
                else ([{"type": "text", "text": previous_content}] if isinstance(previous_content, str) and previous_content else [])
            )
            current_blocks = (
                list(current_content)
                if isinstance(current_content, list)
                else ([{"type": "text", "text": current_content}] if isinstance(current_content, str) and current_content else [])
            )
            previous["content"] = [*previous_blocks, *current_blocks]
            normalized[-1] = previous
            continue
        normalized.append(message)
    return normalized


def _to_anthropic_tools(tools: list[dict[str, Any]] | None) -> list[dict[str, Any]] | None:
    """中性 schema {"name","description","parameters"} → Anthropic input_schema。"""
    if not tools:
        return None
    return [
        {"name": t["name"], "description": t.get("description", ""),
         "input_schema": t.get("parameters", {"type": "object", "properties": {}})}
        for t in tools
    ]


# ── Anthropic Prompt Cache 断点注入 ─────────────────────────────────
# 4 个 ephemeral 断点(Anthropic 上限):system 末 block / tools 末 block /
# 最后一条 message / 倒数第二个 user turn。
#
# Anthropic 是前缀缓存，只缓存到断点为止：断点必须随会话滚动到最新一条
# 消息，否则断点之后追加的全部历史每次都按未缓存输入全价重发。
# cache_control 标记本身不参与前缀匹配，移动它不会破坏已缓存前缀；
# 倒数第二个 user turn 上的断点保证新一轮追加后仍能命中上一轮的前缀。
# parrot ≥ 0.23.5 尊重客户端显式断点、不再 strip 重打，这里的位置即实际生效位置。

def _inject_cache_on_block(block: dict, control: dict = _CACHE_EPHEMERAL) -> dict:
    """给单个 content block 打 ephemeral 断点(浅拷贝,不改原对象)。"""
    return {**block, "cache_control": dict(control)}


def _inject_cache_on_msg(msg: dict, control: dict = _CACHE_EPHEMERAL) -> dict:
    """给一条 message 的 content 末 block 打断点。"""
    msg = dict(msg)
    content = msg.get("content")
    if isinstance(content, list) and content:
        content = list(content)
        # Cache metadata must not be appended to an opaque signed block.
        target = next((i for i in range(len(content) - 1, -1, -1)
                       if isinstance(content[i], dict)
                       and content[i].get("type") not in {"thinking", "redacted_thinking"}), None)
        if target is not None:
            content[target] = _inject_cache_on_block(dict(content[target]), control)
            msg["content"] = content
    elif isinstance(content, str):
        msg["content"] = [{"type": "text", "text": content, "cache_control": dict(control)}]
    return msg


def _apply_cache_breakpoints(payload: dict, control: dict = _CACHE_EPHEMERAL) -> None:
    """原地注入 prompt cache 断点到 payload 的 system/tools/messages。

    All four breakpoints share one TTL; Anthropic rejects a 1h breakpoint after a 5m one.
    """
    # system:字符串 → list[{type:text, text:..., cache_control}];list → 末 block 打断点
    system = payload.get("system")
    if isinstance(system, str) and system:
        payload["system"] = [{"type": "text", "text": system, "cache_control": dict(control)}]
    elif isinstance(system, list) and system:
        blocks = [dict(b) if isinstance(b, dict) else b for b in system]
        if isinstance(blocks[-1], dict):
            blocks[-1] = _inject_cache_on_block(blocks[-1], control)
        payload["system"] = blocks

    # tools:末 block 打断点
    tools = payload.get("tools")
    if isinstance(tools, list) and tools:
        tools = [dict(t) for t in tools]
        tools[-1] = {**tools[-1], "cache_control": dict(control)}
        payload["tools"] = tools

    # messages:最后一条 + 倒数第二个 user turn(滚动断点,缓存全部多轮历史前缀)
    messages = payload.get("messages")
    if isinstance(messages, list) and messages:
        messages = list(messages)
        last = len(messages) - 1
        if isinstance(messages[last], dict):
            messages[last] = _inject_cache_on_msg(messages[last], control)
        for index in range(last - 1, -1, -1):
            message = messages[index]
            if isinstance(message, dict) and message.get("role") == "user":
                messages[index] = _inject_cache_on_msg(message, control)
                break
        payload["messages"] = messages


class AnthropicBackend(LLMBackend):
    protocol = "anthropic"

    def __init__(self, client: HTTPClient, base_url: str, api_key: str) -> None:
        self._client = client
        self._base = base_url.rstrip("/")
        self._key = api_key

    def _headers(
        self,
        session_id: str | None = None,
        *,
        fast_mode: bool = False,
        fast_headers: Any = None,
    ) -> dict[str, str]:
        h = {
            "Authorization": f"Bearer {self._key}",
            "x-api-key": self._key,
            "anthropic-version": "2023-06-01",
            "Content-Type": "application/json",
        }
        if fast_mode:
            # Legacy/manual Fast fallback. Confirmed models.dev Fast configs are
            # merged below and can replace this safe beta header when published.
            h["anthropic-beta"] = FAST_MODE_BETA
        if session_id:
            # 与 body.metadata.user_id.session_id 同源（对齐 Claude Code / parrot 约定）
            h["X-Claude-Code-Session-Id"] = session_id
        return merge_fast_request_headers(h, fast_headers)

    def _payload(self, messages, system, tools, max_tokens, stream,
                 think_level: str | None = None,
                 session_id: str | None = None,
                 service_tier: str | None = None,
                 fast_request: Any = None, *, model: str = "", cache_ttl: str | None = None) -> dict[str, Any]:
        level = normalize_think_level(think_level) if think_level else None
        messages = for_model_media(messages, self, model)
        active_tool_turn = _active_tool_turn_start(messages) is not None
        payload: dict[str, Any] = {
            "model": model or None,
            "max_tokens": max_tokens,
            "messages": _to_anthropic(messages, include_thinking=level != "off"),
            "stream": stream,
        }
        if level == "off" and not active_tool_turn:
            payload["thinking"] = {"type": "disabled"}
        elif level and level != "off":
            # Newer Claude models default thinking.display to "omitted": thinking
            # blocks carry only the signature. Request the readable summary.
            payload["thinking"] = {"type": "adaptive", "display": "summarized"}
            effort = api_effort(level)
            if effort:
                payload["output_config"] = {"effort": effort}
        if _is_fast_mode(service_tier):
            payload["speed"] = "fast"
        if system:
            payload["system"] = system
        atools = _to_anthropic_tools(tools)
        if atools:
            payload["tools"] = atools
        if session_id:
            # 稳定会话 id 内嵌 metadata.user_id，让上游识别同源轮次并保持 prompt cache 亲和
            payload["metadata"] = {"user_id": json.dumps(
                {"session_id": session_id}, separators=(",", ":"))}
        # Prompt Cache:在 system/tools/messages 上注入 ephemeral 断点。
        # parrot ≥ 0.23.5 尊重客户端显式断点,直连裸 Anthropic 时同样生效,位置即实际生效位置。
        payload = prepare_image_payload(payload, base_url=self._base, protocol=self.protocol)
        _apply_cache_breakpoints(payload, _CACHE_EPHEMERAL_1H if cache_ttl == "1h" else _CACHE_EPHEMERAL)
        fast_body, _ = fast_request_parts(fast_request)
        return apply_fast_request_body(payload, fast_body)

    def build_payload(
        self,
        messages: list[Message],
        *,
        model: str,
        system: str = "",
        tools: list[dict[str, Any]] | None = None,
        max_tokens: int = 8192,
        stream: bool = True,
        **opts: Any,
    ) -> dict[str, Any]:
        payload = self._payload(
            messages,
            system,
            tools,
            max_tokens,
            stream,
            opts.get("think_level"),
            opts.get("session_id"),
            opts.get("service_tier"),
            opts.get("fast_request"),
            model=model,
            cache_ttl=opts.get("cache_ttl"),
        )
        payload["model"] = model
        return payload

    async def stream(
        self, messages: list[Message], *, model: str, system: str = "",
        tools: list[dict[str, Any]] | None = None, max_tokens: int = 8192, **opts: Any,
    ) -> AsyncIterator[StreamEvent]:
        sid = opts.get("session_id")
        service_tier = opts.get("service_tier")
        fast_request = opts.get("fast_request")
        _, fast_headers = fast_request_parts(fast_request)
        payload = await run_image_work(
            has_images(messages), self.build_payload, messages, model=model, system=system,
            tools=tools, max_tokens=max_tokens, stream=True, think_level=opts.get("think_level"),
            session_id=sid, service_tier=service_tier, fast_request=fast_request, cache_ttl=opts.get("cache_ttl"),
        )
        url = f"{self._base}/messages"

        # content_block 索引 → 累积状态
        blocks: dict[int, dict[str, Any]] = {}
        tool_input = ToolInputTracker()
        in_usage = Usage()
        stop_reason = ""
        stop_details = {}
        message_stopped = False

        async for ev_name, data in self._client.post_sse(
            url,
            self._headers(sid, fast_mode=_is_fast_mode(service_tier), fast_headers=fast_headers),
            payload,
            protocol="anthropic",
            first_byte_timeout_s=opts.get("first_byte_timeout_s"),
            total_timeout_s=opts.get("total_timeout_s"),
        ):
            if ev_name == "__openbear_metrics__":
                yield StreamEvent(kind="metrics", connect_ms=int(data.get("connect_ms") or 0))
                continue
            err = error_event(data, event_name=ev_name)
            if err:
                yield err
                return
            t = data.get("type") or ev_name
            if t == "message_start":
                msg = data.get("message") or {}
                u = msg.get("usage") or {}
                in_usage.input_tokens = u.get("input_tokens", 0)
                in_usage.cache_read_tokens = u.get("cache_read_input_tokens", 0)
                in_usage.cache_write_tokens = u.get("cache_creation_input_tokens", 0)
                yield StreamEvent(kind="usage_preview", usage=Usage(
                    input_tokens=in_usage.input_tokens, cache_read_tokens=in_usage.cache_read_tokens,
                    cache_write_tokens=in_usage.cache_write_tokens))
            elif t == "content_block_start":
                # Even opaque/empty-start blocks mean the request has begun
                # producing output; a later error is not a preflight rejection.
                yield StreamEvent(kind="output_started")
                idx = data.get("index", 0)
                cb = data.get("content_block") or {}
                blocks[idx] = {"type": cb.get("type"), "id": cb.get("id", ""),
                               "name": cb.get("name", ""), "args": "",
                               "native": dict(cb) if cb.get("type") in {"thinking", "redacted_thinking", "text", "tool_use"} else None}
                if cb.get("type") == "tool_use":
                    initial_input = cb.get("input")
                    progress = tool_input.update(
                        str(idx), name=cb.get("name") or "",
                        arguments=json.dumps(initial_input, ensure_ascii=False) if initial_input else None,
                    )
                    if progress is not None:
                        yield progress
            elif t == "content_block_delta":
                idx = data.get("index", 0)
                d = data.get("delta") or {}
                dt = d.get("type")
                if dt == "text_delta":
                    native = blocks.get(idx, {}).get("native")
                    if native is not None and native.get("type") == "text":
                        native["text"] = native.get("text", "") + d.get("text", "")
                    yield StreamEvent(kind="content", text=d.get("text", ""))
                elif dt == "citations_delta":
                    native = blocks.get(idx, {}).get("native")
                    citation = d.get("citation")
                    if native is not None and native.get("type") == "text" and isinstance(citation, dict):
                        native["citations"] = [*(native.get("citations") or []), dict(citation)]
                elif dt == "thinking_delta":
                    native = blocks.get(idx, {}).get("native")
                    if native is not None and native.get("type") == "thinking":
                        native["thinking"] = native.get("thinking", "") + d.get("thinking", "")
                    yield StreamEvent(kind="reasoning", text=d.get("thinking", ""))
                elif dt == "signature_delta":
                    native = blocks.get(idx, {}).get("native")
                    if native is not None and native.get("type") == "thinking":
                        native["signature"] = native.get("signature", "") + d.get("signature", "")
                elif dt == "input_json_delta":
                    blocks.setdefault(idx, {"args": ""})
                    blocks[idx]["args"] = blocks[idx].get("args", "") + d.get("partial_json", "")
                    progress = tool_input.update(str(idx), arguments=blocks[idx]["args"])
                    if progress is not None:
                        yield progress
            elif t == "content_block_stop":
                idx = data.get("index", 0)
                blk = blocks.get(idx) or {}
                blk["closed"] = True
                if blk.get("type") == "tool_use":
                    arguments = blk.get("args") or json.dumps((blk.get("native") or {}).get("input", {}), ensure_ascii=False)
                    progress = tool_input.update(str(idx), arguments=arguments, done=True)
                    if progress is not None:
                        yield progress
                native = blk.get("native")
                if native is not None:
                    if native.get("type") == "tool_use":
                        try:
                            native["input"] = json.loads(blk["args"]) if blk.get("args") else native.get("input", {})
                            blk["valid_input"] = isinstance(native["input"], dict)
                        except (ValueError, TypeError):
                            # Never fabricate an empty input for malformed JSON.
                            blk["valid_input"] = False
                    if native.get("type") == "thinking" and native.get("signature"):
                        # 中性签名继续供旧调用方使用，回放只取原生块。
                        yield StreamEvent(kind="reasoning", text="", signature=native["signature"])
            elif t == "message_delta":
                d = data.get("delta") or {}
                if d.get("stop_reason"):
                    stop_reason = d["stop_reason"]
                if isinstance(d.get("stop_details"), dict):
                    stop_details = dict(d["stop_details"])
                u = data.get("usage") or {}
                # message_delta usage is a cumulative snapshot, not an amount
                # to add. Managed server tools may revise input/cache totals
                # after message_start; absent fields still retain that snapshot.
                for field, attr in (
                    ("input_tokens", "input_tokens"),
                    ("cache_read_input_tokens", "cache_read_tokens"),
                    ("cache_creation_input_tokens", "cache_write_tokens"),
                    ("output_tokens", "output_tokens"),
                ):
                    if field in u and u[field] is not None:
                        setattr(in_usage, attr, u[field])
            elif t == "message_stop":
                message_stopped = True

        # 收尾：tool_use 块 → tool_call 事件
        calls: list[ToolCall] = []
        for idx in sorted(blocks):
            blk = blocks[idx]
            if (blk.get("type") == "tool_use" and stop_reason in ("", "tool_use", "end_turn")
                    and (stop_reason or (blk.get("closed") and blk.get("valid_input")))):
                native_input = (blk.get("native") or {}).get("input", {})
                calls.append(ToolCall(id=blk.get("id", ""), name=blk.get("name", ""),
                                      arguments=blk.get("args") or json.dumps(native_input, ensure_ascii=False)))
        native_blocks = [blocks[idx].get("native") for idx in sorted(blocks)]
        if native_blocks and all(isinstance(block, dict) for block in native_blocks):
            yield StreamEvent(kind="native_output_item", native_output_items=native_blocks)
        elif native_blocks:
            # An unknown provider block makes a full-turn snapshot incomplete.
            # Keep the legacy opaque thinking fallback instead of misrepresenting
            # the provider's complete block sequence.
            thinking_blocks = [block for block in native_blocks if isinstance(block, dict)
                               and block.get("type") in {"thinking", "redacted_thinking"}]
            if thinking_blocks:
                yield StreamEvent(kind="native_output_item", native_output_items=thinking_blocks)
        in_usage.total_tokens = (
            in_usage.input_tokens + in_usage.output_tokens
            + in_usage.cache_read_tokens + in_usage.cache_write_tokens
        )
        yield StreamEvent(kind="usage", usage=in_usage)
        if calls:
            yield StreamEvent(kind="tool_call", tool_calls=calls)
        if not stop_reason and not message_stopped:
            raise OpenBearLLMError("Anthropic 流提前结束：未收到消息终态", retryable=True, protocol="anthropic")
        yield StreamEvent(kind="finish", finish_reason="tool_calls" if calls else _norm_stop(stop_reason),
                          details={"stopDetails": stop_details} if stop_details else {})

    async def complete(
        self, messages: list[Message], *, model: str, system: str = "",
        tools: list[dict[str, Any]] | None = None, max_tokens: int = 8192, **opts: Any,
    ) -> AgentResult:
        sid = opts.get("session_id")
        service_tier = opts.get("service_tier")
        fast_request = opts.get("fast_request")
        _, fast_headers = fast_request_parts(fast_request)
        payload = await run_image_work(
            has_images(messages), self.build_payload, messages, model=model, system=system,
            tools=tools, max_tokens=max_tokens, stream=False, think_level=opts.get("think_level"),
            session_id=sid, service_tier=service_tier, fast_request=fast_request, cache_ttl=opts.get("cache_ttl"),
        )
        url = f"{self._base}/messages"
        data = await self._client.post_json(
            url,
            self._headers(sid, fast_mode=_is_fast_mode(service_tier), fast_headers=fast_headers),
            payload,
            protocol="anthropic",
            read_timeout_s=opts.get("read_timeout_s"),
        )
        parsed_error = read_error(data)
        if parsed_error:
            from app.llm.base import OpenBearLLMError
            raise OpenBearLLMError(
                parsed_error.message,
                **parsed_error.exception_kwargs(protocol="anthropic"),
            )
        result = AgentResult()
        content_blocks = data.get("content") or []
        complete_native = all(isinstance(blk, dict) and blk.get("type") in
                              {"text", "thinking", "redacted_thinking", "tool_use"}
                              for blk in content_blocks)
        for blk in content_blocks:
            bt = blk.get("type")
            if bt in ({"text", "thinking", "redacted_thinking", "tool_use"} if complete_native else
                      {"thinking", "redacted_thinking"}):
                result.native_output_items.append(dict(blk))
            if bt == "text":
                result.text += blk.get("text", "")
            elif bt in {"thinking", "redacted_thinking"}:
                if bt == "thinking":
                    result.reasoning += blk.get("thinking", "")
                    if blk.get("signature"):
                        result.signature = blk["signature"]
            elif bt == "tool_use" and data.get("stop_reason") not in {"max_tokens", "refusal", "model_context_window_exceeded"}:
                result.tool_calls.append(ToolCall(
                    id=blk.get("id", ""), name=blk.get("name", ""),
                    arguments=json.dumps(blk.get("input") or {}, ensure_ascii=False),
                ))
        u = data.get("usage") or {}
        input_tokens = u.get("input_tokens", 0)
        output_tokens = u.get("output_tokens", 0)
        cache_read = u.get("cache_read_input_tokens", 0)
        cache_write = u.get("cache_creation_input_tokens", 0)
        result.usage = Usage(
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            total_tokens=input_tokens + output_tokens + cache_read + cache_write,
            cache_read_tokens=cache_read,
            cache_write_tokens=cache_write,
        )
        result.finish_reason = _norm_stop(data.get("stop_reason") or "")
        if isinstance(data.get("stop_details"), dict):
            result.finish_details = dict(data["stop_details"])
        return result
