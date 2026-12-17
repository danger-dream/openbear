"""Account for external media both within one MCP result and across a tool batch."""
from __future__ import annotations

from dataclasses import dataclass


@dataclass
class MCPMediaBudget:
    items: int = 20
    remaining: int = 20 * 1024 * 1024
    seconds: float = 180

    def take(self, size, duration):
        if not self.items or size > self.remaining or duration > self.seconds + 1e-6:
            return False
        self.items -= 1
        self.remaining -= size
        self.seconds -= duration
        return True


def limit_mcp_media(blocks):
    budget = MCPMediaBudget()
    for block in blocks:
        if not block.get('mcp') or '_media_bytes' not in block:
            yield block
            continue
        item = dict(block)
        if budget.take(item.pop('_media_bytes'), item.pop('_media_seconds')):
            yield item
        else:
            yield {'type': 'text', 'text': f"本批媒体超过上限，未向模型提供，文件已保留：{block['path']}"}
