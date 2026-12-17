"""Rate limits and interruption accounting for Telegram long polling."""
from __future__ import annotations

import asyncio
import time

from aiogram.exceptions import TelegramRetryAfter
from aiogram.methods import GetUpdates

from app.logging import get_logger

log = get_logger("telegram.polling")


class PollingRecovery:
    def __init__(self) -> None:
        self.started: float | None = None
        self.failures = 0
        self.limits = 0

    async def __call__(self, make_request, bot, method):
        if not isinstance(method, GetUpdates):
            return await make_request(bot, method)
        while True:
            try:
                updates = await make_request(bot, method)
            except Exception as exc:
                self.failures += 1
                if self.started is None:
                    self.started = time.monotonic()
                    log.warning("Telegram 轮询中断", 原因=type(exc).__name__)
                if not isinstance(exc, TelegramRetryAfter):
                    # The dispatcher owns network backoff and the update offset.
                    raise
                self.limits += 1
                delay = max(1, exc.retry_after)
                log.warning("Telegram 轮询限流", 等待秒=delay, 次数=self.limits)
                await asyncio.sleep(delay)
                continue
            if self.started is not None:
                log.info("Telegram 轮询已恢复", 中断秒=round(time.monotonic() - self.started, 1),
                         失败次数=self.failures, 限流次数=self.limits)
                self.started = None
                self.failures = self.limits = 0
            return updates
