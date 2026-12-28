"""Optional local sidecar: one trusted controller, no TCP, no shared task database."""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import os
import signal
import socket
import stat
import struct
import uuid
from pathlib import Path

from .pool import Pool
from .process import encode
from .protocol import MAX_REQUEST

PROTOCOL = 1


def _peer(writer, expected_uid):
    sock = writer.get_extra_info('socket')
    _, uid, _ = struct.unpack('3i', sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if uid != expected_uid:
        raise PermissionError


def lock_directory(root):
    import fcntl
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = (root / 'supervisor.lock').open('ab')
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        fd.close()
        raise ValueError('executor_busy') from None
    return fd


class Remote:
    def __init__(self, endpoint):
        self.path = endpoint
        self.generation = uuid.uuid4().hex
        self.uid = os.environ.get('OPENBEAR_INNER_EXECUTOR_UID')

    async def _call(self, method, *args):
        msg = encode([PROTOCOL, self.generation, method, args])
        if len(msg) > MAX_REQUEST:
            raise ValueError('request_too_large')
        async with asyncio.timeout(6 if method == 'revoke' else 2):
            reader, writer = await asyncio.open_unix_connection(self.path, limit=MAX_REQUEST)
            try:
                _peer(writer, os.getuid() if self.uid is None else int(self.uid))
                writer.write(msg + b'\n')
                await writer.drain()
                data = json.loads(await reader.readline())
                if data.get('protocol') != PROTOCOL:
                    raise ValueError('executor_incompatible')
                if data.get('error'):
                    raise ValueError(data['error'])
                return data['value']
            finally:
                writer.close()

    async def start(self):
        caps = await self._call('claim')
        if (caps.get('protocol') != PROTOCOL or not isinstance(caps.get('runtime'), dict)
                or caps.get('limits', {}).get('processesPerRun') != 1):
            raise ValueError('executor_incompatible')
        return caps

    async def pin(self, keys):
        return await self._call('pin', keys)

    async def dispatch(self, record, request):
        return await self._call('dispatch', record, request)

    async def read(self, ticket, stop=None):
        return await self._call('read', ticket, stop)

    async def ack(self, ticket):
        return await self._call('ack', ticket)

    async def revoke(self, app_id, scope):
        return await self._call('revoke', app_id, scope)


class Companion:
    def __init__(self, endpoint: Path, root: Path, controller_uid: int):
        self.endpoint = endpoint
        self.root = root
        self.uid = controller_uid
        self.pool = Pool(root / 'work')
        self.generation = None
        self.retired = set()
        self.lock = self.server = None

    async def start(self):
        self.lock = lock_directory(self.root)
        try:
            await self.pool.start()
            self.endpoint.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if self.endpoint.is_socket():
                self.endpoint.unlink()
            self.server = await asyncio.start_unix_server(self._handle, self.endpoint, limit=MAX_REQUEST)
            self.endpoint.chmod(0o600)
            if self.uid != os.getuid():
                os.chown(self.endpoint, self.uid, -1)
        except BaseException:
            await self.close()
            raise

    async def _handle(self, reader, writer):
        try:
            _peer(writer, self.uid)
            protocol, generation, method, args = json.loads(await asyncio.wait_for(reader.readline(), 3))
            reply = {'protocol': PROTOCOL}
            if protocol != PROTOCOL:
                reply['error'] = 'executor_incompatible'
            elif method == 'claim' and generation not in self.retired:
                if self.generation and self.generation != generation:
                    self.retired.add(self.generation)
                self.generation = generation
                reply['value'] = self.pool.caps
            elif not self.generation or self.generation != generation:
                reply['error'] = 'executor_generation_changed'
            elif method in ('dispatch', 'read', 'ack', 'revoke', 'pin'):
                try:
                    reply['value'] = await getattr(self.pool, method)(*args)
                except ValueError as exc:
                    reply['error'] = str(exc)
            else:
                reply['error'] = 'executor_incompatible'
            writer.write(encode(reply) + b'\n')
            await asyncio.wait_for(writer.drain(), 2)
        except (OSError, ValueError, TypeError, TimeoutError):
            pass
        finally:
            writer.close()

    async def close(self):
        if self.server:
            self.server.close()
            await self.server.wait_closed()
            with contextlib.suppress(FileNotFoundError):
                if stat.S_ISSOCK(self.endpoint.lstat().st_mode):
                    self.endpoint.unlink()
        await self.pool.close()
        if self.lock:
            self.lock.close()


async def _main(args):
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(sig, stop.set)
    daemon = Companion(args.socket, args.root, args.controller_uid)
    await daemon.start()
    try:
        await stop.wait()
    finally:
        await daemon.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--socket', type=Path, required=True)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--controller-uid', type=int, default=os.getuid())
    asyncio.run(_main(parser.parse_args()))
