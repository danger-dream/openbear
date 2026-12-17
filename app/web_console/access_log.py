"""Keep routine probes out of the per-request log without hiding failures."""
from __future__ import annotations

import asyncio
import ipaddress
import re
import time
from collections import Counter

from aiohttp import web
from aiohttp.web_log import AccessLogger

from app.servers.hub import handshake_source


class _Minute:
    def __init__(self):
        self.counts = Counter()
        self.timer: asyncio.TimerHandle | None = None
        self.minute = 0

    def add(self, logger, kind):
        now = time.time()
        minute = int(now // 60)
        if self.counts and self.minute != minute:
            self.flush()
        if not self.counts:
            self.minute = minute
            self.logger = logger
            self.timer = asyncio.get_running_loop().call_later(60 - now % 60, self.flush)
        self.counts[kind] += 1

    def flush(self):
        if self.timer is not None:
            self.timer.cancel()
            self.timer = None
        if self.counts:
            self.logger.info('访问汇总 | 分钟=%s | 在线心跳=%d | 健康探测=%d',
                             time.strftime('%Y-%m-%d %H:%M', time.localtime(self.minute * 60)),
                             self.counts['presence'], self.counts['health'])
            self.counts.clear()

    async def close(self, app):
        self.flush()


def _routine(request, response):
    if request.method == 'POST' and request.raw_path == '/api/push/presence' and response.status == 200:
        return 'presence'
    if request.method in ('GET', 'HEAD'):
        if request.raw_path == '/health' and response.status == 200:
            return 'health'
        if (request.raw_path == '/' and response.status == 302 and response.headers.get('Location') == '/login'
                and re.search(r'\b(?:probe|healthcheck)\b', request.headers.get('User-Agent', ''), re.I)):
            return 'health'
    return None


def _unknown_node(logger, request):
    source = handshake_source(request)
    try:
        source = str(ipaddress.ip_address(source.split('%', 1)[0]))
    except ValueError:
        source = '-'
    node = request.headers.get('X-OpenBear-Node', '')
    version = re.fullmatch(r'openbear-node/(\d+\.\d+\.\d+(?:-(?:dev|beta|rc)\.\d+)?)',
                           request.headers.get('User-Agent', '')[:64])
    logger.info('未知节点连接 | HTTP=401 | 来源=%s | 节点=%s | 版本=%s', source,
                node if re.fullmatch(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}', node) else '-',
                version[1] if version else '-')


def access_logger(app: web.Application) -> type[AccessLogger]:
    # aiohttp constructs a logger for every connection; the bucket belongs to the app.
    minute = _Minute()
    app.on_cleanup.append(minute.close)

    class WebAccessLogger(AccessLogger):
        def log(self, request, response, time):
            if kind := _routine(request, response):
                minute.add(self.logger, kind)
            elif (request.method == 'GET' and request.path == '/api/server-nodes/v1/connect'
                  and response.status == 401):
                _unknown_node(self.logger, request)
            else:
                super().log(request, response, time)

    return WebAccessLogger
