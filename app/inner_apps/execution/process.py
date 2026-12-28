"""Linux process lifecycle and the optional, fail-closed compute sandbox."""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import shutil
import signal
import sys
import sysconfig
import tempfile
import time
from pathlib import Path

WORKER = Path(__file__).with_name('_worker.py').resolve()
LINE = 262144


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(',', ':')).encode()


def _sandbox():
    # Only distribution CPython, its libraries and the bootstrap. No application,
    # home, /etc, devices, procfs, host scratch dir, IPC endpoints or host network.
    triplet = sysconfig.get_config_var('MULTIARCH')
    python = Path('/usr/bin/python3').resolve(strict=True)
    if not triplet or not python.name.startswith('python3.'):
        raise OSError
    libs = '/usr/lib/' + triplet
    stdlib = '/usr/lib/' + python.name
    args = ['/usr/bin/bwrap', '--die-with-parent', '--unshare-all', '--unshare-user',
            '--disable-userns', '--uid', '65534', '--gid', '65534', '--cap-drop', 'ALL',
            '--hostname', 'worker', '--clearenv', '--setenv', 'LANG', 'C.UTF-8',
            '--setenv', 'HOME', '/work', '--setenv', 'TMPDIR', '/work',
            '--ro-bind', str(python), str(python), '--ro-bind', stdlib, stdlib,
            '--ro-bind', libs, libs, '--symlink', 'usr/lib', '/lib',
            '--ro-bind', str(WORKER), '/worker.py']
    if Path('/lib64').exists():
        args += ['--ro-bind', '/lib64', '/lib64']
    return args + ['--size', str(16 << 20), '--tmpfs', '/work', '--chdir', '/work',
                   '--remount-ro', '/', '--', str(python), '-IBSu', '/worker.py']


def _oversize(root):
    size = count = 0
    pending = [root]
    while pending:
        with os.scandir(pending.pop()) as entries:
            for entry in entries:
                try:
                    size += entry.stat(follow_symlinks=False).st_size
                    count += 1
                    if count > 512 or size > 32 << 20:
                        return True
                    if entry.is_dir(follow_symlinks=False):
                        pending.append(entry.path)
                except FileNotFoundError:
                    continue
    return False


class Worker:
    def __init__(self, base, restricted, limits):
        self.base = base
        self.restricted = restricted
        self.limits = limits
        self.proc = self.cwd = None
        self.version = None
        self.idle_since = None

    async def start(self):
        if sys.platform != 'linux' or not hasattr(os, 'killpg'):
            raise OSError
        args = _sandbox() if self.restricted else [sys.executable, '-IBSu', str(WORKER)]
        args.extend(map(str, [os.getpid(), self.limits['cpuSeconds'],
                              self.limits['memoryMiB'] << 20, int(self.restricted)]))
        self.cwd = tempfile.mkdtemp(prefix='worker-', dir=self.base)
        self.proc = await asyncio.create_subprocess_exec(
            *args, cwd=self.cwd, start_new_session=True, close_fds=True,
            env={'PATH': '/usr/bin:/bin', 'HOME': self.cwd, 'TMPDIR': self.cwd, 'LANG': 'C.UTF-8'},
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, limit=LINE)
        kind, version = await asyncio.wait_for(self.receive(), 4)
        if kind != 'ready' or version[:2] < [3, 11]:
            raise OSError
        self.version = '.'.join(map(str, version))

    async def receive(self):
        line = await self.proc.stdout.readline()
        if not line:
            raise EOFError
        event = json.loads(line)
        if not isinstance(event, list) or len(event) != 2 or not isinstance(event[0], str):
            raise ValueError
        # Bound subsequent copies, schema validation and JSON transport, even
        # when a worker bypasses the helper and emits its own JSON frame.
        frontier = [event[1]]
        nodes = 0
        for _ in range(32):
            if not frontier:
                return event
            nodes += len(frontier)
            if nodes > 20000:
                raise ValueError
            frontier = [item for group in frontier if isinstance(group, (list, dict))
                        for item in (group.values() if isinstance(group, dict) else group)]
        raise ValueError

    async def run(self, request, event):
        self.proc.stdin.write(encode(request) + b'\n')
        await self.proc.stdin.drain()
        while True:
            kind, value = await self.receive()
            if event(kind, value):
                return

    def usage(self):
        info = {}
        if self.proc and self.proc.returncode is None and not self.restricted:
            with contextlib.suppress(OSError, IndexError, ValueError):
                stats = Path(f'/proc/{self.proc.pid}/stat').read_text().rsplit(')', 1)[1].split()
                info['rssBytes'] = int(stats[21]) * os.sysconf('SC_PAGE_SIZE')
                info['cpuMs'] = (int(stats[11]) + int(stats[12])) * 1000 // os.sysconf('SC_CLK_TCK')
        return info

    async def oversize(self):
        return not self.restricted and await asyncio.to_thread(_oversize, self.cwd)

    async def close(self):
        if self.proc:
            if self.proc.returncode is None:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(self.proc.pid, signal.SIGKILL)
            # Drain even a broken/overlong frame before wait (pipe backpressure).
            while await self.proc.stdout.read(65536):
                pass
            await self.proc.wait()
        if self.cwd:
            await asyncio.to_thread(shutil.rmtree, self.cwd, ignore_errors=True)


def budget(action, restricted):
    defaults = {'timeoutSeconds': 120, 'memoryMiB': 192, 'cpuSeconds': 60}
    maximum = {'timeoutSeconds': 300 if restricted else 3600,
               'memoryMiB': 256 if restricted else 512,
               'cpuSeconds': 120 if restricted else 900}
    raw = action.get('limits', {})
    if not isinstance(raw, dict):
        raise ValueError('invalid_limits')
    for key in defaults:
        value = raw.get(key, action.get(key, defaults[key]))
        if type(value) is not int or not (64 if key == 'memoryMiB' else 1) <= value <= maximum[key]:
            raise ValueError('invalid_limits')
        defaults[key] = value
    return defaults


async def probe(base):
    caps = {'local': False, 'restricted': False, 'protocol': 1, 'runtime': {},
            'localReason': 'executor_unavailable', 'restrictedReason': 'restricted_unavailable',
            'limits': {'processesPerRun': 1, 'frameBytes': LINE, 'restrictedDiskMiB': 16}}
    for key in ('local', 'restricted'):
        restricted = key == 'restricted'
        worker = Worker(base, restricted, budget({}, restricted))
        try:
            await worker.start()
            # Exercise the exact path using a fixed, harmless stdlib computation.
            req = {'args': {}, 'bindings': {}, 'resume': None, 'runId': 'probe',
                   'code': {'files': {'backend/probe.py': 'def run(): return sum(range(4))'},
                            'file': 'backend/probe.py', 'function': 'run'}}
            await asyncio.wait_for(worker.run(req, lambda kind, value: (kind, value) == ('result', 6)), 3)
            caps[key] = True
            caps[key + 'Reason'] = ''
            caps['runtime'][key] = worker.version
        except (OSError, ValueError, EOFError, TimeoutError):
            pass
        finally:
            await worker.close()
    return caps


def now():
    return time.time_ns() // 1_000_000
