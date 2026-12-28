"""Only fixed, trusted arithmetic examples; no external resources or service configuration."""
from __future__ import annotations

import asyncio
import os
import sys
import tempfile
from pathlib import Path

import pytest

from app.inner_apps.execution import Runner
from app.inner_apps.execution.companion import Companion
from app.inner_apps.execution.protocol import ACTIVE

SOCKET = 'OPENBEAR_INNER_EXECUTOR_SOCKET'
ACTION = {'name': 'sum', 'handler': 'python:backend/main.py:run', 'mode': 'task', 'effect': 'compute'}
DOC = {'appId': 'local-example', 'version': 1, 'source': 'local', 'trusted': True,
       'files': {'backend/main.py': '''
import asyncio
import ob
from backend.maths import total

async def run(args, ctx):
    start = ctx.resume or 0
    ctx.step('sum', start=start)
    ob.progress({'processed': start + 1})
    if args.get('checkpoint') and not start:
        ctx.checkpoint(1)
        if args.get('wait'):
            ctx.wait_for_input('continue?')
    if not start:
        await asyncio.sleep(args.get('delay', 0))
    return total(args.get('n', 5)) + start
''', 'backend/maths.py': 'def total(n): return sum(range(n))'}}


@pytest.fixture(autouse=True)
def local_only(monkeypatch):
    monkeypatch.delenv(SOCKET, raising=False)
    monkeypatch.delenv('OPENBEAR_INNER_EXECUTOR_UID', raising=False)


@pytest.fixture
async def runner(tmp_path):
    r = Runner(tmp_path)
    await r.start()
    try:
        yield r
    finally:
        await r.close()


def needs(r, key='local'):
    if not r.capabilities()[key]:
        pytest.skip(f'{key} process prerequisites unavailable')


async def submit(r, args=None, *, doc=DOC, action=ACTION, request='first', scope='owner', bindings=None):
    return await r.submit(doc, action, args or {}, scope=scope, request_id=request,
                          bindings=bindings or {}, restricted=False)


async def wait(r, record, scope='owner', *, progress=False):
    async with asyncio.timeout(10):
        while True:
            state = await r.task(record['runId'], scope=scope)
            if state['state'] not in ACTIVE or (progress and state['progress']):
                return state
            await asyncio.sleep(0.03)


async def test_pinned_receipt_cursor_idempotence_and_scope(runner):
    needs(runner)
    a, b = await asyncio.gather(submit(runner), submit(runner))
    assert a['runId'] == b['runId']
    final = await wait(runner, a)
    assert final['state'] == 'completed' and final['result'] == 10
    assert final['progress'] == {'processed': 1}
    assert [s['type'] for s in final['steps']] == ['step', 'progress']
    delta = await runner.task(a['runId'], scope='owner', after=final['steps'][0]['seq'])
    assert delta['steps'] == final['steps'][1:]
    for scope in ('guest:a:x', 'model:x'):
        assert await runner.list(scope) == []
        for fn in (runner.task, runner.cancel):
            with pytest.raises(ValueError, match='task_not_found'):
                await fn(a['runId'], scope=scope)
    with pytest.raises(ValueError, match='request_conflict'):
        await submit(runner, {'n': 8})
    with pytest.raises(ValueError, match='request_conflict'):
        await submit(runner, doc={**DOC, 'version': 2})
    await runner.close()
    await runner.start()
    assert (await submit(runner))['runId'] == a['runId']
    assert (await runner.list('owner'))[0]['state'] == 'completed'


async def test_model_revoke_and_cancel(runner):
    needs(runner)
    x, y, owner = [await submit(runner, {'delay': 5}, scope=s)
                   for s in ('model:one', 'model:two', 'owner')]
    await wait(runner, x, 'model:one', progress=True)
    await runner.revoke(DOC['appId'], scope='model:')
    assert (await wait(runner, x, 'model:one'))['state'] == 'cancelled'
    assert (await wait(runner, y, 'model:two'))['error'] == 'revoked'
    assert (await runner.cancel(owner['runId'], scope='owner'))['state'] in ('cancelling', 'cancelled')
    assert (await wait(runner, owner))['state'] == 'cancelled'
    assert not list((runner.root / 'work').iterdir())


async def test_guests_force_isolation_and_share_prefix_revoke(runner):
    scope = 'guest:abc:first'
    for kwargs in ({'scope': scope}, {'doc': {**DOC, 'trusted': False, 'source': 'import'}}):
        with pytest.raises(ValueError, match='isolation_unsupported'):
            await submit(runner, bindings={'slot': 'sample'}, **kwargs)
    if not runner.capabilities()['restricted']:
        with pytest.raises(ValueError, match='restricted_unavailable|platform_unsupported'):
            await submit(runner, scope=scope)
        return
    other = 'guest:abc:second'
    x = await submit(runner, {'delay': 4}, scope=scope)
    y = await submit(runner, {'delay': 4}, scope=other)
    assert (await wait(runner, x, scope, progress=True))['restricted']
    with pytest.raises(ValueError, match='task_not_found'):
        await runner.task(x['runId'], scope=other)
    await runner.revoke(DOC['appId'], scope='guest:abc:')
    assert (await wait(runner, x, scope))['state'] == 'cancelled'
    assert (await wait(runner, y, other))['state'] == 'cancelled'
    with pytest.raises(ValueError, match='permission_required'):
        await submit(runner, scope='guest:abc:new')
    z = await submit(runner, scope='guest:abcd:first')
    assert (await wait(runner, z, 'guest:abcd:first'))['result'] == 10


async def test_uncertain_effect_never_replayed(runner):
    needs(runner)
    # No real side effect; use write metadata solely to exercise reconciliation.
    action = {**ACTION, 'effect': 'write'}
    record = await submit(runner, {'delay': 5}, action=action)
    await wait(runner, record, progress=True)
    await runner.close()
    await runner.start()
    same = await submit(runner, {'delay': 5}, action=action)
    assert same['runId'] == record['runId'] and same['state'] == 'unknown'


async def test_checkpoint_explicit_authorized_resume(runner):
    needs(runner)
    action = {**ACTION, 'resume': 'checkpoint'}
    args = {'delay': 5, 'checkpoint': True}
    task = await submit(runner, args, action=action)
    assert (await wait(runner, task, progress=True))['state'] == 'running'
    await runner.close()
    await runner.start()
    assert (await submit(runner, args, action=action))['state'] == 'paused'
    resumed = await runner.resume(task['runId'], DOC, action, args, scope='owner',
                                  request_id='first', bindings={}, restricted=False)
    result = await wait(runner, resumed)
    assert result['result'] == 11 and result['attempt'] == 2 and result['runId'] == task['runId']
    waiting = await submit(runner, {'checkpoint': True, 'wait': True}, action=action, request='wait')
    assert (await wait(runner, waiting))['state'] == 'waiting'
    await runner.close()
    await runner.start()
    assert (await runner.cancel(waiting['runId'], scope='owner'))['state'] == 'cancelled'


async def test_private_binding_never_in_receipt_or_db(runner):
    needs(runner)
    marker = 'synthetic-value-657832'
    doc = {**DOC, 'files': {'backend/main.py': '''
def run(args, ctx):
    value = ctx.bindings['sample']['label']
    if args.get('echo'):
        ctx.progress(value)
    return len(value)
'''}}
    for echo in (False, True):
        receipt = await submit(runner, {'echo': echo}, doc=doc, bindings={'sample': {'label': marker}},
                               request=str(echo))
        result = await wait(runner, receipt)
        assert marker not in str(result)
        if echo:
            assert result['error'] == 'sensitive_output'
        else:
            assert result['result'] == len(marker)
    await runner.close()
    assert marker.encode() not in (runner.root / 'runs.db').read_bytes()


async def test_resident_state_revocation_output_and_limits(runner):
    needs(runner)
    doc = {**DOC, 'files': {'backend/main.py': 'values=[]\ndef run(args):\n values.append(1)\n return sum(values)'}}
    action = {**ACTION, 'mode': 'resident'}
    for i in range(2):
        r = await submit(runner, doc=doc, action=action, request=str(i))
        assert (await wait(runner, r))['result'] == i + 1
    await runner.revoke(doc['appId'], scope='owner')
    assert not list((runner.root / 'work').iterdir())
    warm = await runner.keep_resident(doc, action)
    assert (await wait(runner, warm))['state'] == 'completed'
    await runner.close()
    await runner.start()
    recovered = (await runner.list('owner'))[0]
    assert recovered['warmup'] and recovered['runId'] != warm['runId']
    assert (await wait(runner, recovered))['state'] == 'completed'
    after = await submit(runner, doc=doc, action=action, request='after-restart')
    assert (await wait(runner, after))['result'] == 1  # warmup never calls run()
    await runner.revoke(doc['appId'], scope='owner')
    r = await submit(runner, action={**ACTION, 'output': {'type': 'string'}}, request='output')
    assert (await wait(runner, r))['error'] == 'invalid_output'
    r = await submit(runner, {'delay': 4}, action={**ACTION, 'timeoutSeconds': 1}, request='timeout')
    assert (await wait(runner, r))['error'] == 'timeout'


@pytest.mark.skipif(sys.platform != 'linux', reason='Linux peer credentials')
async def test_companion_reattachment_and_offline_receipts(monkeypatch):
    with tempfile.TemporaryDirectory() as path:
        base = Path(path)
        socket = base / 'daemon.sock'
        monkeypatch.setenv(SOCKET, str(socket))
        daemon = Companion(socket, base / 'sidecar', os.getuid())
        await daemon.start()
        runner = Runner(base / 'records')
        try:
            await runner.start()
            needs(runner)
            task = await submit(runner, {'delay': 1})
            before = await wait(runner, task, progress=True)
            await runner.close()
            await runner.start()
            after = await wait(runner, task)
            assert after['startedAt'] == before['startedAt'] and after['result'] == 10
        finally:
            await runner.close()
            await daemon.close()
        await runner.start()
        try:
            assert not runner.capabilities()['local']
            with pytest.raises(ValueError, match='executor_offline'):
                await submit(runner, request='new')
            assert (await runner.task(task['runId'], scope='owner'))['result'] == 10
        finally:
            await runner.close()
