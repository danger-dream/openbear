"""Credentials a command names instead of carrying.

A command lists {ENV_NAME: "secret" | "secret.field"}; the values are read from
the credential store at run time and handed to the process as environment
variables, so arguments, records and pages only ever show the names. Output is
masked before anything keeps it.
"""
from __future__ import annotations

import re
from typing import Any

ENV_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
MAX_REFS = 16

SCHEMA = {
    "type": "object",
    "additionalProperties": {"type": "string"},
    "description": "凭据引用：{\"环境变量名\": \"凭据名\" 或 \"凭据名.字段名\"}，执行时把凭据库里的值注入为环境变量，命令里用 $环境变量名 引用；"
                   "参数和记录里只出现名字，输出中出现的值会替换成 [凭据:环境变量名]。凭据只有一个字段时可省略字段名。仅主控可用。",
}


class SecretRefError(ValueError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code, self.message = code, message


async def _lookup(mem: Any, name: str) -> dict[str, Any] | None:
    result = await mem.tool_call("secret", {"action": "get", "name": name})
    item = result.get("item") if isinstance(result, dict) and result.get("ok") else None
    return item if isinstance(item, dict) else None


async def _value(mem: Any, ref: str) -> str:
    # A secret's own name may contain dots: the whole reference is tried as a name first.
    item, field = await _lookup(mem, ref), ""
    if item is None and "." in ref:
        name, field = ref.rsplit(".", 1)
        item = await _lookup(mem, name)
    if item is None:
        raise SecretRefError("secret_not_found", f"凭据库里没有「{ref}」")
    entries = [e for e in item.get("kv") or [] if isinstance(e, dict)]
    keys = "、".join(str(e.get("key") or "") for e in entries)
    if field:
        match = [e for e in entries if str(e.get("key") or "") == field]
        if not match:
            raise SecretRefError("secret_field_not_found", f"「{item.get('name') or ref}」没有字段「{field}」，可用字段：{keys}")
    else:
        match = entries if len(entries) == 1 else []
        if not match:
            raise SecretRefError("secret_field_required", f"「{ref}」有多个字段，请写成 凭据名.字段名，可用字段：{keys}")
    if item.get("id") and hasattr(mem, "touch_secret"):
        await mem.touch_secret(int(item["id"]))
    return str(match[0].get("value") or "")


async def resolve(mem: Any, refs: Any) -> dict[str, str]:
    """{ENV_NAME: value} for a command's secrets parameter; {} when it names none."""
    if refs is None or refs == {}:
        return {}
    if not isinstance(refs, dict) or len(refs) > MAX_REFS:
        raise SecretRefError("invalid_secrets", f"secrets 必须是 {{环境变量名: 凭据引用}}，最多 {MAX_REFS} 项")
    if mem is None:
        raise SecretRefError("secrets_unavailable", "这里不能读取凭据库")
    env: dict[str, str] = {}
    for name, ref in refs.items():
        if not isinstance(name, str) or not ENV_NAME.match(name):
            raise SecretRefError("invalid_secret_env_name", f"「{name}」不是合法的环境变量名")
        if not isinstance(ref, str) or not ref.strip():
            raise SecretRefError("invalid_secret_ref", f"「{name}」没有写凭据名")
        env[name] = await _value(mem, ref.strip().removeprefix("@secret/"))
    return env


class OutputMask:
    """Look for overlapping matches on the original bytes, never on replacement labels."""

    def __init__(self, env: dict[str, str]) -> None:
        self._marks = {v.encode(): f"[凭据:{k}]".encode() for k, v in sorted(env.items(), reverse=True) if v}
        values = sorted(self._marks, key=len, reverse=True)
        self._pattern = re.compile(b"(?=(" + b"|".join(map(re.escape, values)) + b"))") if values else None
        self._lookahead = len(values[0]) - 1 if values else 0
        self._carry = b""
        self._covered = 0

    def __bool__(self) -> bool:
        return bool(self._marks)

    def _scan(self, data: bytes, limit: int, covered: int) -> tuple[bytes, int]:
        if not self._pattern:
            return data, 0
        result = bytearray()
        for match in self._pattern.finditer(data):
            start, end = match.span(1)
            if start >= limit:
                break
            if end > covered:
                result.extend(data[covered:start])
                result.extend(self._marks[match[1]])
                covered = end
        result.extend(data[covered:limit])
        return bytes(result), max(0, covered - limit)

    def feed(self, chunk: bytes) -> bytes:
        data = self._carry + chunk
        # A shorter match at the boundary may still grow into a longer value.
        limit = max(0, len(data) - self._lookahead)
        result, self._covered = self._scan(data, limit, self._covered)
        self._carry = data[limit:]
        return result

    def flush(self) -> bytes:
        result, self._covered = self._scan(self._carry, len(self._carry), self._covered)
        self._carry = b""
        return result

    def text(self, value: str) -> str:
        if not self or not value:
            return value
        data = value.encode()
        return self._scan(data, len(data), 0)[0].decode("utf-8", "replace")
