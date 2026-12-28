from __future__ import annotations

import asyncio
import copy
import json
import os
from pathlib import Path
from types import SimpleNamespace

from PIL import Image

from app.conversation_files import capture
from app.conversation_files.paths import OUTPUT, TEMP
from app.db.dao import MessageDAO
from app.llm.events import ToolCall
from app.web_console import chat_api
from tests.test_context_editor import Backend
from tests.test_conversation_files import delete, get, preview, run
from tests.test_conversation_files import site as site
from tests.test_web_admin import web_env as web_env


async def test_branch_keeps_original_file_after_source_delete(site):
    server = site.server
    server.tools = site.reg
    server.llm_factory = SimpleNamespace(backend_for=lambda label: (Backend(), 'gpt', 8192),
                                         context_window=lambda _: 128000)
    server.model_selection = SimpleNamespace(current='openai/gpt')
    dao = MessageDAO(site.db)
    chat = site.chat['internal_chat_id']
    await dao.get_or_set_system_snapshot(chat, 'example')
    kw = dict(conversation_uuid=site.conv, turn_uuid='root')
    await dao.add(chat, 'user', 'generate', **kw)
    args = {'path': str(site.dirs[TEMP] / 'kept.txt'), 'content': 'preserve'}
    result = await run(site, 'Write', args, call='original')
    await dao.add(chat, 'assistant', '', tool_calls=[ToolCall('original', 'Write', json.dumps(args))], **kw)
    await dao.add(chat, 'tool', result, name='Write', tool_call_id='original', **kw)
    await dao.add(chat, 'assistant', 'done', **kw)
    plan = await preview(site)
    data = await get(site, '/context-editor')
    doc = data['baseline']
    body = dict(baseline=doc, working=copy.deepcopy(doc), snapshotToken=data['snapshotToken'],
                mode='compatible', targetModel='openai/gpt', revision=0)
    response = await site.client.post(site.base + '/context-editor/branch', json=body, cookies=site.cookies)
    assert response.status == 200, await response.text()
    branch = (await response.json())['conversation']['conversationUuid']
    url = f'/api/conversations/{branch}/resources'
    [item] = (await (await site.client.get(url, cookies=site.cookies)).json())['items']
    assert item['shared'] and item['operationId'].startswith('edit-tool:')
    assert not (await preview(site, site.conv, branch))['count']
    assert (await delete(site, plan))['cleanup']['skipped'] == 1
    content = await site.client.get(url + '/' + item['id'] + '/content', cookies=site.cookies)
    assert await content.text() == 'preserve'


async def test_cache_cannot_be_its_own_source(site, tmp_path):
    src = tmp_path / 'image.png'
    Image.new('RGB', (4, 5), 'green').save(src)
    await run(site, 'Read', {'path': str(src)})
    cache = next((tmp_path / 'data/tool_artifacts/images').rglob('*.png'))
    src.unlink()
    assert not (await preview(site))['count']
    await run(site, 'Read', {'path': str(cache)})
    assert not (await preview(site))['count']
    await delete(site)
    assert cache.is_file()


async def test_temporary_image_does_not_justify_cache_removal(site, tmp_path):
    src = site.dirs[TEMP] / 'image.png'
    src.parent.mkdir(exist_ok=True, parents=True)
    Image.new('RGB', (5, 3), 'green').save(src)
    await run(site, 'Read', {'path': str(src)})
    assert not (await preview(site))['count']


async def test_read_while_db_locked_is_prompt_and_protected(site):
    p = site.dirs[TEMP] / 'shared.txt'
    await run(site, 'Write', {'path': str(p), 'content': 'shared-body'})
    plan = await preview(site)
    other = await site.server._create_web_conversation(123, title='other')
    entered, release = asyncio.Event(), asyncio.Event()

    async def hold():
        async with site.db.write_transaction(label='contention'):
            entered.set()
            await release.wait()

    task = asyncio.create_task(hold())
    await entered.wait()
    try:
        text = await asyncio.wait_for(run(site, 'Read', {'path': str(p)}, chat=other), 1.2)
        assert 'shared-body' in text
        assert not (await preview(site))['count']
    finally:
        release.set()
        await task
    # A new in-memory coordinator must also see the on-disk retention hold.
    del site.db._conversation_file_protection
    assert not (await preview(site))['count']
    assert (await delete(site, plan))['cleanup']['skipped'] == 1
    assert p.exists()


async def test_replacement_during_final_removal_is_restored(site, monkeypatch):
    temp = site.dirs[TEMP] / 'scratch.txt'
    await run(site, 'Write', {'path': str(temp), 'content': 'original'})
    plan = await preview(site)
    replacement = temp.parent / 'later.txt'
    replacement.write_text('replacement')
    rename = os.rename

    def concurrent_rename(src, dst, **kwargs):
        if src == temp.name and dst == 'held':
            os.replace(replacement, temp)
        return rename(src, dst, **kwargs)

    monkeypatch.setattr(os, 'rename', concurrent_rename)
    assert (await delete(site, plan))['cleanup']['skipped'] == 1
    assert temp.read_text() == 'replacement'
    assert not list(temp.parent.glob('.ob-clean-*'))


async def test_reference_after_commit_prevents_removal(site, monkeypatch):
    p = site.dirs[TEMP] / 'late.txt'
    await run(site, 'Write', {'path': str(p), 'content': 'shared-body'})
    plan = await preview(site)
    other = await site.server._create_web_conversation(123, title='another')
    resume = chat_api.cleanup_after_commit

    async def after_commit(*args, **kwargs):
        assert await site.server._conversation_row(123, site.conv) is None
        assert 'shared-body' in await run(site, 'Read', {'path': str(p)}, chat=other)
        return await resume(*args, **kwargs)

    monkeypatch.setattr(chat_api, 'cleanup_after_commit', after_commit)
    assert (await delete(site, plan))['cleanup']['skipped'] == 1
    assert p.exists()


async def test_concurrent_command_does_not_claim_other_writes(site, monkeypatch):
    begin, done = asyncio.Event(), asyncio.Event()
    prepare = capture.prepare_bash

    async def overlap(*args, **kwargs):
        env = await prepare(*args, **kwargs)
        begin.set()
        await done.wait()
        return env

    monkeypatch.setattr(capture, 'prepare_bash', overlap)
    cmd = asyncio.create_task(run(site, 'Bash', {'command': 'true'}, call='observe'))
    await asyncio.wait_for(begin.wait(), 2)
    try:
        await run(site, 'Write', {'path': str(site.dirs[OUTPUT] / 'agent.csv'), 'content': 'a,b'},
                  call='produce', task='child')
    finally:
        done.set()
        await cmd
    [item] = (await get(site, q='agent.csv'))['items']
    assert item['taskUuid'] == 'child' and item['changes'] == 1


async def test_overlapping_shell_declarations_do_not_cancel_one_another(site, monkeypatch):
    started, release = asyncio.Event(), asyncio.Event()
    prepare = capture.prepare_bash

    async def overlap(*args, **kwargs):
        env = await prepare(*args, **kwargs)
        if not started.is_set():
            started.set()
            await release.wait()
        return env

    monkeypatch.setattr(capture, 'prepare_bash', overlap)
    target = str(site.dirs[OUTPUT] / 'combined.txt')
    first = asyncio.create_task(run(site, 'Bash', dict(command='true', outputFiles=[target])))
    await asyncio.wait_for(started.wait(), 2)
    try:
        await run(site, 'Bash', dict(command='echo done > "$OPENBEAR_OUTPUT_DIR/combined.txt"',
                                     outputFiles=[target]), task='child')
    finally:
        release.set()
        await first
    [item] = (await get(site, q='combined.txt'))['items']
    assert item['changes'] == 1 and not item['operationId']


async def test_direct_write_adds_new_nested_directory_to_future_commands(site):
    await run(site, 'Bash', {'command': 'true'})
    await run(site, 'Write', {'path': str(site.dirs[OUTPUT] / 'plots' / 'first.csv'), 'content': 'first'})
    await run(site, 'Bash', {'command': 'echo data > "$OPENBEAR_OUTPUT_DIR/plots/second.csv"'})
    page = await get(site, group='generated')
    assert {r['fileName'] for r in page['items']} == {'first.csv', 'second.csv'}


async def test_cleanup_list_is_complete_and_frozen(site):
    await run(site, 'Bash', {'command': 'for i in {1..205}; do echo x > "$OPENBEAR_TEMP_DIR/$i.txt"; done'})
    plan = await preview(site)
    assert plan['count'] == 206 and plan['truncated']
    await run(site, 'Write', {'path': str(site.dirs[TEMP] / 'late'), 'content': 'new'})
    response = await site.client.post('/api/conversations/resources/cleanup-preview', cookies=site.cookies,
                                      json=dict(conversationIds=[site.conv], tokens=plan['tokens'], offset=len(plan['items'])))
    last = await response.json()
    assert not last['truncated'] and last['count'] == 206 and last['tokens'] == plan['tokens']
    assert len({i['fileName'] for i in plan['items'] + last['items']}) == 206
    assert (await delete(site, plan))['cleanup']['deleted'] == 206
    assert (site.dirs[TEMP] / 'late').exists()


async def test_batch_preview_keeps_paging_order_and_expires_together(site, monkeypatch):
    from app.conversation_files import cleanup

    other = await site.server._create_web_conversation(123, title='another')
    ids = [site.conv, other['conversation_uuid']]
    for chat in (site.chat, other):
        await run(site, 'Bash', {'command': 'for i in {1..105}; do echo x > "$OPENBEAR_TEMP_DIR/$i"; done'}, chat=chat)
    plan = await preview(site, *ids)
    tokens = dict(reversed(list(plan['tokens'].items())))
    url = '/api/conversations/resources/cleanup-preview'
    body = dict(conversationIds=ids, tokens=tokens, offset=200)
    page = await (await site.client.post(url, cookies=site.cookies, json=body)).json()
    assert len({(i['conversationUuid'], i['fileName']) for i in plan['items'] + page['items']}) == 212
    monkeypatch.setattr(cleanup, '_LIFETIME', -1)
    assert (await site.client.post(url, cookies=site.cookies, json=body)).status == 409
    assert (await site.client.delete(site.base, params={'cleanupToken': tokens[site.conv]}, cookies=site.cookies)).status == 409
    assert await site.server._conversation_row(123, site.conv)


async def test_bad_token_stops_entire_batch_and_single_delete(site):
    other = await site.server._create_web_conversation(123, title='other')
    ids = [site.conv, other['conversation_uuid']]
    for chat in (site.chat, other):
        await run(site, 'Bash', {'command': 'echo ok'}, chat=chat)
    plan = await preview(site, *ids)
    tokens = {**plan['tokens'], ids[1]: 'expired'}
    batch = await site.client.post('/api/conversations/batch', cookies=site.cookies,
                                   json=dict(action='delete', conversationIds=ids, cleanupTokens=tokens))
    assert batch.status == 409 and (await batch.json())['error'] == 'cleanup_preview_expired'
    single = await site.client.delete(site.base, cookies=site.cookies, params={'cleanupToken': 'expired'})
    assert single.status == 409 and (await single.json())['error'] == 'cleanup_preview_expired'
    assert (await preview(site, *ids))['count'] == 2
