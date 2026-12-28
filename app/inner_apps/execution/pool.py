"""Worker pool shared by the in-process supervisor and optional companion."""
from __future__ import annotations

import asyncio
import contextlib
import os
import shutil
import time
from collections import deque
from copy import deepcopy
from pathlib import Path

from jsonschema import Draft202012Validator

from .process import Worker, encode, now, probe
from .protocol import LEASE_SECONDS, interrupt, matches, sensitive

IDLE_SECONDS = 300
MAX_ACTIVE = min(4, max(1, (os.cpu_count() or 1) // 2))


def _headroom(base, memory):
    try:
        if shutil.disk_usage(base).free < 64 << 20:
            return False
        available = int(Path('/proc/meminfo').read_text().split('MemAvailable:')[1].split()[0]) * 1024
        with contextlib.suppress(OSError, ValueError):
            limit = int(Path('/sys/fs/cgroup/memory.max').read_text())
            available = min(available, limit - int(Path('/sys/fs/cgroup/memory.current').read_text()))
        return available > (memory + 64) << 20
    except (OSError, ValueError, IndexError):
        return False


class Job:
    def __init__(self, record):
        self.record = record
        self.share = record['_scope'].rsplit(':', 1)[0] if record['source'] == 'guest' else None
        self.key = (record['appId'], record['version'], record['operation'], record['_code'], record['_scope'])
        self.resident = record['mode'] in ('resident', 'service')
        self.deadline = time.monotonic() + LEASE_SECONDS
        self.stop = None
        self.task = None
        self.reserved = False
        self.events = 0
        self.outcome = None

    def event(self, kind, value, bindings):
        self.events += 1
        raw = encode(value)
        if self.events > 1024 or (kind != 'result' and len(raw) > 4096):
            self.outcome = ('failed', 'output_limit', None)
        elif sensitive(bindings, value):
            self.outcome = ('failed', 'sensitive_output', None)
        elif kind == 'result':
            self.outcome = ('completed', None, value)
        elif kind == 'error' and value in ('dependency_missing', 'handler_failed', 'resource_limit'):
            self.outcome = ('failed', value, None)
        elif kind == 'waiting':
            self.outcome = ('waiting', 'input_required', value)
        elif kind == 'checkpoint':
            if not self.record['_recoverable']:
                self.outcome = ('failed', 'checkpoint_unsupported', None)
            else:
                self.record['_checkpoint'] = value
        elif kind == 'partial' and len(self.record['outputs']) < 16:
            self.record['outputs'].append(value)
        elif kind in ('step', 'progress'):
            if kind == 'progress':
                self.record['progress'] = value
            step = {'seq': self.record['seq'] + 1, 'type': kind, 'value': value, 'at': now()}
            steps = self.record['steps']
            steps.append(step)
            if len(steps) > 64:
                self.record['_offset'] = steps.pop(0)['seq']
        else:
            self.outcome = ('failed', 'invalid_output', None)
        self.record['seq'] += 1
        return self.outcome is not None

    def finish(self):
        record = self.record
        if self.stop in ('executor_shutdown', 'lease_expired'):
            interrupt(record, self.stop)
            return
        state, error, result = self.outcome or ('failed', 'process_exited', None)
        if self.stop:
            state, error, result = 'cancelled', self.stop, None
        if record.get('startedAt') and not record['_safe'] and state in ('cancelled', 'failed'):
            # The process has stopped, not necessarily its external effect.
            record['effectUnknown'] = True
            if state == 'failed':
                state = 'unknown'
        if state == 'failed' and record['outputs']:
            state = 'partial'
        if state not in ('waiting', 'paused'):
            record.pop('_checkpoint', None)
        record.update(state=state, error=error, result=result, finishedAt=now(), seq=record['seq'] + 1)


class Pool:
    def __init__(self, base: Path):
        self.base = base
        self.jobs = {}
        self.idle = {}
        self.crashes = {}
        self.pins = set()
        self.pins_until = 0
        self.stopping = asyncio.Event()
        self.maintenance = None
        self.caps = {}
        self.closing = False

    async def start(self):
        self.base.mkdir(mode=0o700, parents=True, exist_ok=True)
        for old in self.base.glob('worker-*'):
            await asyncio.to_thread(shutil.rmtree, old, ignore_errors=True)
        self.caps = await probe(self.base)
        self.caps['limits'].update(concurrent=MAX_ACTIVE, perApp=2, perShare=1)
        self.maintenance = asyncio.create_task(self._maintain())
        return self.caps

    async def _maintain(self):
        while not self.closing:
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self.stopping.wait(), 0.5)
            t = time.monotonic()
            for ticket, job in list(self.jobs.items()):
                if job.task.done() and t > job.deadline + 60:
                    self.jobs.pop(ticket, None)
            for key, worker in list(self.idle.items()):
                if self.idle.get(key) is worker and (worker.proc.returncode is not None or
                                                      (t - worker.idle_since > IDLE_SECONDS and
                                                       (key[3] not in self.pins or t > self.pins_until))):
                    self.idle.pop(key)
                    await worker.close()

    async def pin(self, keys):
        self.pins = set(keys)
        self.pins_until = time.monotonic() + LEASE_SECONDS

    async def dispatch(self, record, request):
        ticket = record['_ticket']
        if ticket in self.jobs:
            return
        key = 'restricted' if record['restricted'] else 'local'
        if self.closing or not self.caps.get(key):
            raise ValueError(self.caps.get(key + 'Reason') or 'executor_unavailable')
        if len(self.jobs) >= 64:
            raise ValueError('quota_exceeded')
        job = self.jobs[ticket] = Job(deepcopy(record))
        job.task = asyncio.create_task(self._run(job, request))

    async def read(self, ticket, stop=None):
        job = self.jobs.get(ticket)
        if job is None:
            return None
        job.deadline = time.monotonic() + LEASE_SECONDS
        if stop and not job.task.done():
            job.stop = stop
        return deepcopy(job.record)

    async def ack(self, ticket):
        job = self.jobs.get(ticket)
        if job and job.task.done():
            self.jobs.pop(ticket, None)

    def _available(self, job):
        busy = [j for j in self.jobs.values() if j.reserved]
        return (len(busy) < MAX_ACTIVE and sum(j.key[0] == job.key[0] for j in busy) < 2
                and not (job.share and any(j.share == job.share for j in busy))
                and not (job.resident and any(j.key == job.key for j in busy)))

    def _stopped(self, job):
        if not job.stop and time.monotonic() >= job.deadline:
            job.stop = 'lease_expired'
        return bool(job.stop)

    async def _run(self, job, request):
        record = job.record
        limits = record['limits']
        worker = None
        try:
            while not self._available(job):
                if self._stopped(job):
                    return
                await asyncio.sleep(0.1)
            if self._stopped(job):
                return
            if job.resident:
                history = self.crashes.get(job.key)
                if history and time.monotonic() - history[-1] < (300 if len(history) >= 3 else 2 ** len(history)):
                    job.outcome = ('failed', 'resident_backoff', None)
                    return
                worker = self.idle.pop(job.key, None)
            job.reserved = True
            if worker and worker.proc.returncode is not None:
                await worker.close()
                worker = None
            if worker is None:
                busy = sum(j.reserved for j in self.jobs.values())
                if self.idle and len(self.idle) + busy > MAX_ACTIVE:
                    victim = min(self.idle, key=lambda k: (k[3] in self.pins, self.idle[k].idle_since))
                    await self.idle.pop(victim).close()
                if not _headroom(self.base, limits['memoryMiB']):
                    job.outcome = ('failed', 'quota_exceeded', None)
                    return
                worker = Worker(self.base, record['restricted'], limits)
                await worker.start()
            if self._stopped(job):
                return
            record.update(state='running', startedAt=now(), seq=record['seq'] + 1)
            await self._drive(job, request, worker)
            if request.get('output') and job.outcome and job.outcome[0] == 'completed':
                validator = Draft202012Validator(request['output'])
                if not await asyncio.to_thread(validator.is_valid, job.outcome[2]):
                    job.outcome = ('failed', 'invalid_output', None)
        except (ValueError, RecursionError, UnicodeError):
            job.outcome = ('failed', 'invalid_output', None)
        except Exception:
            job.outcome = ('failed', 'process_exited' if record.get('startedAt') else 'executor_unavailable', None)
        finally:
            if worker:
                if job.resident and job.outcome and job.outcome[0] == 'completed' and not job.stop:
                    worker.idle_since = time.monotonic()
                    self.idle[job.key] = worker
                    self.crashes.pop(job.key, None)
                else:
                    if job.resident and not job.stop:
                        self.crashes.setdefault(job.key, deque(maxlen=3)).append(time.monotonic())
                    await worker.close()
                    if worker.proc and worker.proc.returncode in (-24, -25, -9) and job.outcome == ('failed', 'process_exited', None):
                        job.outcome = ('failed', 'resource_limit', None)
            job.reserved = False
            job.finish()

    async def _drive(self, job, request, worker):
        record = job.record
        start = time.monotonic()
        io = asyncio.create_task(worker.run(request, lambda k, v: job.event(k, v, request['bindings'])))
        try:
            while not self._stopped(job):
                done, _ = await asyncio.wait([io], timeout=0.1)
                elapsed = time.monotonic() - start
                record['usage'] = {'elapsedMs': int(elapsed * 1000), **worker.usage()}
                if done:
                    io.result()
                    break
                if elapsed > record['limits']['timeoutSeconds']:
                    job.outcome = ('failed', 'timeout', None)
                    break
                if await worker.oversize():
                    job.outcome = ('failed', 'disk_limit', None)
                    break
        finally:
            io.cancel()
            await asyncio.gather(io, return_exceptions=True)

    async def revoke(self, app_id, scope):
        tasks = []
        for job in self.jobs.values():
            if matches(job.record, app_id, scope) and not job.task.done():
                job.stop = 'revoked'
                tasks.append(job.task)
        for key in list(self.idle):
            if matches({'appId': key[0], '_scope': key[-1]}, app_id, scope):
                if worker := self.idle.pop(key, None):
                    await worker.close()
        await asyncio.gather(*tasks)

    async def close(self):
        self.closing = True
        self.stopping.set()
        for job in self.jobs.values():
            if not job.task.done():
                job.stop = job.stop or 'executor_shutdown'
        await asyncio.gather(*(job.task for job in self.jobs.values()))
        if self.maintenance:
            await self.maintenance
        await asyncio.gather(*(worker.close() for worker in self.idle.values()))
        self.idle.clear()
