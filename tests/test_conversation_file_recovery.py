from __future__ import annotations

import asyncio
import json
import sqlite3
import threading

import pytest

from app.conversation_files.capture import Capture
from app.conversation_files.catalog import resolve
from app.conversation_files.history import HistoryIndex
from app.conversation_files.paths import TEMP
from app.conversation_files.protection import Protection
from app.db.engine import DB
from tests.test_conversation_files import get, preview, run
from tests.test_conversation_files import site as site
from tests.test_conversation_files import web_env as web_env
from tests.test_resource_catalog import content


async def _settle(db):
    worker = getattr(getattr(db, '_file_registrations', None), 'worker', None)
    if worker:
        await asyncio.wait_for(asyncio.shield(worker), 3)


def _capture(site, path, call, *, chat=None, kind='write', turn='root'):
    event = Capture(site.db, site.workspace, (chat or site.chat)['conversation_uuid'], turn, call=call)
    event.add(path, kind)
    return event


async def test_busy_writer_batches_without_blocking_tools_or_losing_references(site, monkeypatch):
    db = site.db
    other = await site.server._create_web_conversation(123, title='reader')
    path = site.dirs[TEMP] / 'scratch.txt'
    transactions = 0
    write = db.write_transaction

    def count(**kw):
        nonlocal transactions
        if kw.get('label') == 'conversation-files':
            transactions += 1
        return write(**kw)

    monkeypatch.setattr(db, 'write_transaction', count)
    async with write(label='busy') as conn:
        # Separate tasks: a nested transaction in this task would be reentrant.
        result = await asyncio.wait_for(run(site, 'Bash', {
            'command': 'echo original > "$OPENBEAR_TEMP_DIR/scratch.txt"'}, call='bash'), 2)
        assert 'status: ok' in result
        assert 'original' in await asyncio.wait_for(run(site, 'Read', {'path': str(path)}, chat=other), 1)
        assert Protection(db).uncertain(str(path))  # Durable even while still pending.
        path.write_text('next')
        await asyncio.wait_for(_capture(site, path, 'update').flush(), 1)
        files = [site.dirs[TEMP] / f'batch-{i}' for i in range(12)]
        for p in files:
            p.write_text('ok')
        await asyncio.wait_for(asyncio.gather(*(_capture(site, p, p.name).flush() for p in files)), 1)
        assert not await conn.execute_fetchall('SELECT id FROM conversation_files')
        await asyncio.sleep(.09)
    await _settle(db)
    assert transactions < len(files)
    rows = await db.conn.execute_fetchall('SELECT kind,call_id FROM conversation_files WHERE path=? ORDER BY id',
                                           (str(path),))
    assert [r[0] for r in rows] == ['temporary', 'reference', 'temporary']
    assert [r[1] for r in rows[::2]] == ['bash', 'update']
    assert not Protection(db).uncertain(str(path))  # Successful registration retires the transient hold.
    page = await get(site, group='tools')
    assert len(page['items']) == len(files) + 2
    [latest] = [i for i in page['items'] if i['fileName'] == path.name]
    assert latest['changes'] == 2 and latest['operationId'] == 'tool:update' and latest['shared']
    assert path.name not in {i['fileName'] for i in (await preview(site))['items']}


@pytest.mark.parametrize('cancel', [False, True])
async def test_slow_old_observation_cannot_overtake_new_file_version(site, monkeypatch, tmp_path, cancel):
    path = tmp_path / 'file.md'
    path.write_text('old')
    slow = _capture(site, path, 'old')
    observed = asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()
    collect = slow._rows

    def pause():
        rows = collect()
        loop.call_soon_threadsafe(observed.set)
        assert release.wait(4)
        return rows

    monkeypatch.setattr(slow, '_rows', pause)
    first = asyncio.create_task(slow.flush())
    try:
        await asyncio.wait_for(observed.wait(), 2)
        path.write_text('latest')
        await asyncio.wait_for(_capture(site, path, 'new').flush(), 1)
        if cancel:
            first.cancel()
    finally:
        release.set()
        if cancel:
            with pytest.raises(asyncio.CancelledError):
                await first
        else:
            await first
    await _settle(site.db)
    [latest] = (await get(site))['items']
    assert latest['operationId'] == 'tool:new' and latest['changes'] == 2 and latest['sizeBytes'] == 6


async def test_delayed_flush_respects_deletion_and_independent_newer_commit(site, tmp_path):
    db, conv = site.db, site.conv
    other = await site.server._create_web_conversation(123, title='deleted')
    path = tmp_path / 'active.md'
    path.write_text('old')
    suffix, kept = tmp_path / 'suffix.md', tmp_path / 'kept.md'
    suffix.write_text('removed')
    kept.write_text('valid')
    async with db.write_transaction() as conn:
        await conn.execute('''INSERT INTO messages(chat_id,conversation_uuid,turn_uuid,role)
            VALUES (?,?,'removed','user')''', (site.chat['internal_chat_id'], conv))
    async with db.write_transaction() as conn:
        await asyncio.gather(_capture(site, path, 'late').flush(),
                             _capture(site, path, 'gone', chat=other).flush(),
                             _capture(site, suffix, 'suffix', turn='removed').flush(),
                             _capture(site, kept, 'valid').flush())
        await conn.execute('DELETE FROM web_conversations WHERE conversation_uuid=?', (other['conversation_uuid'],))
        await conn.execute("DELETE FROM messages WHERE turn_uuid='removed'")
        path.write_text('new')
        await conn.execute('''INSERT INTO conversation_files(conversation_uuid,kind,path,call_id,created_at)
            VALUES (?,'write',?,'independent',1)''', (conv, str(path)))
    await _settle(db)
    rows = await db.conn.execute_fetchall('SELECT call_id FROM conversation_files ORDER BY id')
    assert [r[0] for r in rows] == ['independent', 'valid']


async def test_native_sqlite_lock_drained_by_db_close(tmp_path):
    db = DB(str(tmp_path / 'db.sqlite'))
    await db.connect()
    try:
        async with db.write_transaction() as conn:
            await conn.execute('''INSERT INTO web_conversations(conversation_uuid,owner_chat_id,internal_chat_id)
                VALUES ('conversation',1,2)''')
        path = tmp_path / 'output.txt'
        path.write_text('ok')
        other = sqlite3.connect(db.path)
        try:
            other.execute('BEGIN IMMEDIATE')
            event = Capture(db, tmp_path, 'conversation', call='closing')
            event.add(path, 'write')
            await asyncio.wait_for(event.flush(), 1)
            unlock = asyncio.get_running_loop().call_later(.09, other.rollback)
            try:
                await asyncio.wait_for(db.close(), 3)
            finally:
                unlock.cancel()
        finally:
            other.close()
    finally:
        await db.close()
    with sqlite3.connect(db.path) as conn:
        assert conn.execute('SELECT call_id FROM conversation_files').fetchall() == [('closing',)]


async def test_failed_pending_reference_survives_a_successful_sibling(site, monkeypatch):
    from app.conversation_files import registration

    monkeypatch.setattr(registration, '_MAX_CALLS', 1)
    other = await site.server._create_web_conversation(123, title='reader')
    path = site.dirs[TEMP] / 'retained'
    path.parent.mkdir(parents=True)
    path.write_text('body')
    async with site.db.write_transaction():
        for call in ('accepted', 'overflow'):
            await asyncio.wait_for(_capture(site, path, call, chat=other, kind='reference').flush(), 1)
    await _settle(site.db)
    assert Protection(site.db).uncertain(str(path))
    rows = await site.db.conn.execute_fetchall('SELECT call_id FROM conversation_files')
    assert [r[0] for r in rows] == ['accepted']


async def test_shutdown_timeout_leaves_a_durable_veto(tmp_path, monkeypatch):
    from app.conversation_files import registration

    monkeypatch.setattr(registration, '_CLOSE_SECONDS', .04)
    db = DB(str(tmp_path / 'closing.db'))
    await db.connect()
    try:
        async with db.write_transaction() as conn:
            await conn.execute('''INSERT INTO web_conversations(conversation_uuid,owner_chat_id,internal_chat_id)
                VALUES ('reader',1,2)''')
        path = tmp_path / 'artifacts/sessions/writer/temp/file'
        path.parent.mkdir(parents=True)
        path.write_text('body')
        other = sqlite3.connect(db.path)
        try:
            other.execute('BEGIN IMMEDIATE')
            event = Capture(db, tmp_path, 'reader', call='pending')
            event.add(path, 'reference')
            await event.flush()
            await asyncio.wait_for(db.close(), 1)
        finally:
            other.close()
        assert Protection(db).uncertain(str(path))
        assert db._file_registrations.worker is None and not db._file_registrations.pending
    finally:
        await db.close()


def _header(path):
    return f'status: ok\nexit_code: 0\noutput_path: {path}\noutput_bytes: 4\ntruncated: false\noutput:\nbody'


async def test_agent_history_is_scoped_typed_read_only_and_resolves_cold_links(site, tmp_path):
    db, conv, internal = site.db, site.conv, site.chat['internal_chat_id']
    other = await site.server._create_web_conversation(123, title='another')
    folder = tmp_path / 'data/tool_artifacts/bash-output' / conv
    folder.mkdir(parents=True)
    one, two, bad = (folder / f'20261214-100000-{i:08x}.log' for i in range(3))
    for path in (one, two, bad):
        path.write_text('body')
    cross = folder.parent / other['conversation_uuid'] / bad.name
    cross.parent.mkdir()
    cross.write_text('body')
    rows = []

    def add(preview, *, task='child', kind='tool_call_finished', name='Bash', **extra):
        detail = json.dumps(dict(name=name, resultPreview=preview, **extra))
        rows.append((task, len(rows) + 1, kind, detail))

    add(_header(one))
    add(_header(one))  # Repeated audit records aren't more versions.
    add(_header(two))
    add(_header(cross))
    add(_header(bad), task='wrong-chat')
    add(_header(bad), task='wrong-parent')
    add(_header(bad), kind='tool_call_started')
    add(_header(bad), name='Read')
    add(_header(bad), contextEdited=True)
    add('stdout:\n' + _header(bad))
    add('', arguments={'path': str(bad)}, resultText=_header(bad))
    add(_header(folder / '..' / conv / bad.name))
    add(_header(folder / 'not-a-spool.log'))
    async with db.write_transaction() as conn:
        await conn.executemany('''INSERT INTO rath_tasks(task_uuid,parent_session_uuid,chat_id,turn_uuid,run_root_turn_uuid)
            VALUES (?,?,?,'turn','root')''', [('child', conv, internal), ('wrong-chat', conv, other['internal_chat_id']),
                                               ('wrong-parent', other['conversation_uuid'], internal)])
        await conn.executemany('''INSERT INTO rath_task_events(task_uuid,seq,kind,detail_json,ts)
            VALUES (?,?,?,?,1700000000)''', rows)
    page = await get(site, view='tools', limit=1)
    assert page['total'] == 2 and page['nextCursor']
    last = await get(site, view='tools', cursor=page['nextCursor'], limit=1)
    entries = page['items'] + last['items']
    assert {i['path'] for i in entries} == {str(one), str(two)} and not last['nextCursor']
    assert all(i['operationId'] == 'agent:child' and i['taskUuid'] == 'child' and i['turnUuid'] == 'root'
               and i['changes'] == 1 and i['kind'] == 'log' for i in entries)
    assert not await db.conn.execute_fetchall('SELECT id FROM conversation_files')
    assert not (await preview(site))['count']
    [entry] = (await get(site, q=one.name))['items']
    site.server._conversation_file_history = HistoryIndex()
    assert await content(site, entry) == b'body'
    for chat in (other, dict(site.chat, owner_chat_id=789)):
        assert not resolve(db.path, chat, site.workspace, HistoryIndex(), entry['id'], False)
    one.unlink()
    one.symlink_to(cross)
    await content(site, entry, 404)
    one.unlink()
    one.write_text('body')
    await _capture(site, one, 'verified', kind='log').flush()
    [captured] = (await get(site, q=one.name))['items']
    assert captured['operationId'] == 'tool:verified' and captured['changes'] == 1
    await content(site, entry, 404)
    [remaining] = (await get(site, q=two.name))['items']
    async with db.write_transaction() as conn:
        await conn.execute("DELETE FROM rath_tasks WHERE task_uuid='child'")
    await content(site, remaining, 404)
    assert not (await get(site, q=two.name))['items']
