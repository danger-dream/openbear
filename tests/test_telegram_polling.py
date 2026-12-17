import asyncio
import logging
from unittest.mock import AsyncMock, call

from aiogram import Bot
from aiogram.exceptions import TelegramRetryAfter
from aiogram.methods import GetMe, GetUpdates
import pytest

from app.bot import polling


async def test_polling_recovery_respects_retry_after_and_keeps_offset(monkeypatch, caplog):
    bot = Bot('1234:local')
    bot.session.middleware.register(polling.PollingRecovery())
    method = GetUpdates(offset=91, timeout=10)
    retry = TelegramRetryAfter(method, 'Flood control', 5)
    request = AsyncMock(side_effect=[retry, TimeoutError(), retry, [], []])
    monkeypatch.setattr(bot.session, 'make_request', request)
    sleep = AsyncMock()
    monkeypatch.setattr(polling.asyncio, 'sleep', sleep)
    caplog.set_level(logging.INFO, logger='telegram.polling')
    with pytest.raises(TimeoutError):
        await bot(method)
    assert await bot(method) == []
    assert await bot(method) == []
    assert sleep.await_args_list == [call(5), call(5)]
    assert method.offset == 91 and all(c.args[1] is method for c in request.await_args_list)
    records = [r for r in caplog.records if r.name == 'telegram.polling']
    assert [r.msg for r in records] == ['Telegram 轮询中断', 'Telegram 轮询限流', 'Telegram 轮询限流', 'Telegram 轮询已恢复']
    assert records[-1].kv['失败次数'] == 3 and records[-1].kv['限流次数'] == 2
    await bot.session.close()


async def test_only_get_updates_is_retried_and_wait_is_cancellable(monkeypatch):
    recover = polling.PollingRecovery()
    request = AsyncMock(side_effect=TelegramRetryAfter(GetUpdates(), 'Flood control', 30))
    with pytest.raises(TelegramRetryAfter):
        await recover(request, None, GetMe())
    monkeypatch.setattr(polling.asyncio, 'sleep', AsyncMock(side_effect=asyncio.CancelledError))
    with pytest.raises(asyncio.CancelledError):
        await recover(request, None, GetUpdates())
    assert request.await_count == 2
