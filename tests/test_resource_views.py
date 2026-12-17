from __future__ import annotations

from io import BytesIO
from unittest.mock import Mock

from PIL import Image

from app.conversation_files import catalog, thumbnails
from app.conversation_files.paths import record_identity
from tests.test_conversation_files import get
from tests.test_conversation_files import site as site
from tests.test_conversation_files import web_env as web_env


async def _events(site, rows):
    async with site.db.write_transaction() as conn:
        await conn.executemany('''INSERT INTO conversation_files
            (conversation_uuid,kind,path,created_at,detail,identity) VALUES(?,?,?,?,?,?)''', [
            (site.conv, kind, str(path), stamp, detail, record_identity(path, path.stat()) if path.is_file() else '')
            for kind, path, stamp, detail in rows])


async def _upload(site, name, mime, stamp):
    source = site.workspace / 'artifacts' / name
    source.parent.mkdir(exist_ok=True)
    Image.new('RGB', (24, 12), 'orange').save(source, format='PNG')
    artifact = await site.server._register_web_artifact_from_path(source, conversation=site.chat, turn_uuid='sent')
    async with site.db.write_transaction() as conn:
        await conn.execute('''UPDATE web_artifacts SET source_path=?,file_name=?,op_id='sent',mime_type=?,created_at=?
            WHERE artifact_uuid=?''', ('/private/uploads/hidden-dir/' + name, name, mime, stamp, artifact['artifactUuid']))
    return artifact['artifactUuid']


async def _thumbnail(site, entry, status=200):
    url = f"{site.base}/resources/{entry['id']}/thumbnail"
    async with site.client.get(url, cookies=site.cookies) as response:
        assert response.status == status
        if status == 200:
            assert response.content_type == 'image/webp'
            assert response.headers['X-Content-Type-Options'] == 'nosniff'
            assert 'no-store' in response.headers['Cache-Control']
        return await response.read()


async def test_view_time_order_pagination_and_legacy_contract(site, tmp_path, monkeypatch):
    await _events(site, [('output', tmp_path / 'Straße%_' / f'{i}.txt', 100, '') for i in range(81)] + [
        ('declared', tmp_path / 'edit.md', 104, 'update'), ('temporary', tmp_path / 'temp.gif', 102, ''),
        ('log', tmp_path / 'run.log', 101, 'partial')])
    await _upload(site, 'photo.png', 'image/png', 103)
    legacy = await get(site, group='generated', limit=1)
    assert set(legacy) == {'ok', 'items', 'counts', 'partial', 'nextCursor'}
    assert not {'image', 'hint'}.intersection(legacy['items'][0])
    with monkeypatch.context() as patch:
        hydrate = Mock(wraps=catalog._event)
        patch.setattr(catalog, '_event', hydrate)
        first = await get(site, view='all')
        assert len(first['items']) == 80 and hydrate.call_count == 79  # plus the upload
    assert first['partial'] and first['counts'] == dict(generated=81, uploaded=1, tools=2, project=1)
    assert [i['createdAt'] for i in first['items'][:5]] == [104, 103, 102, 101, 100]
    last = await get(site, view='all', cursor=first['nextCursor'])
    assert first['total'] == last['total'] == 85 and not last['nextCursor']
    assert first['items'] + last['items'] == (await get(site, view='all', limit=200))['items']
    files = await get(site, view='files', limit=2)
    assert files['total'] == 82 and [i['group'] for i in files['items']] == ['uploaded', 'generated']
    for view, count in [('project', 1), ('uploaded', 1), ('tools', 2)]:
        result = await get(site, view=view)
        assert result['view'] == view and result['total'] == count
        assert all(i['group'] == view for i in result['items'])
    assert (await get(site, view='files', q='STRASSE%_'))['total'] == 81
    for params in [dict(view='all', cursor=files['nextCursor']), dict(view='files', cursor=legacy['nextCursor']),
                   dict(view='files', cursor=files['nextCursor'], q='strasse')]:
        response = await site.client.get(site.base + '/resources', params=params, cookies=site.cookies)
        assert response.status == 409 and await response.text() == 'resource_page_changed'
    for params in [dict(view='x'), dict(view='all', group='tools'), dict(view='files', limit=201)]:
        response = await site.client.get(site.base + '/resources', params=params, cookies=site.cookies)
        assert response.status == 400


async def test_images_include_temporary_and_mime_upload_but_not_active_or_cache(site, tmp_path):
    await _events(site, [('temporary', tmp_path / 'draft.WEBP', 50, ''),
                         ('declared', tmp_path / 'edit.jpg', 30, 'update'),
                         ('cache', tmp_path / 'data/tool_artifacts/images/copy.png', 60, ''),
                         ('output', tmp_path / '.env.png', 80, ''), ('output', tmp_path / 'art.svg', 70, '')])
    rid = await _upload(site, 'portrait', 'IMAGE/PNG; charset=binary', 40)
    await _upload(site, 'page.html', 'image/png', 90)
    await _upload(site, 'fake.png', 'image/svg+xml', 100)
    first = await get(site, view='images', limit=1)
    assert first['total'] == 3 and first['items'][0]['kind'] == 'temporary'
    [uploaded, edited] = (await get(site, view='images', cursor=first['nextCursor']))['items']
    assert uploaded['id'] == rid and not uploaded['path'] and edited['group'] == 'project'
    assert all(item['image'] and not item['hint'] for item in [*first['items'], uploaded, edited])
    assert (await get(site, view='images', q='hidden-dir'))['total'] == 0
    with Image.open(BytesIO(await _thumbnail(site, uploaded))) as small:
        assert small.size == (24, 12)
    for item in (await get(site, view='uploaded'))['items']:
        if item['id'] != rid:
            assert not item['image']
            await _thumbnail(site, item, 404)
    async with site.db.write_transaction() as conn:
        await conn.execute("UPDATE web_artifacts SET mime_type='text/html' WHERE artifact_uuid=?", (rid,))
    assert (await get(site, view='images'))['total'] == 2
    await _thumbnail(site, uploaded, 404)


async def test_cross_page_hints_distinguish_live_versions_and_private_uploads(site, tmp_path):
    source = site.workspace / 'artifacts/versions/guide.md'
    source.parent.mkdir(parents=True)
    source.write_text('old')
    await site.server._register_web_artifact_from_path(source, conversation=site.chat, turn_uuid='published')
    source.write_text('new')
    await _events(site, [('output', source, 100, ''), ('output', tmp_path / 'A/file.png', 30, ''),
                         ('output', tmp_path / 'B/file.png', 20, ''), ('output', tmp_path / 'unique.txt', 10, '')])
    await _upload(site, 'file.png', 'image/png', 40)
    first = await get(site, view='files', limit=1)
    [snapshot] = first['items']
    assert snapshot['hint'] == '会话副本'
    current, uploaded, a, b, unique = (await get(site, view='files', cursor=first['nextCursor']))['items']
    assert current['hint'] == '当前版' and not current['snapshot']
    assert uploaded['hint'] == '我上传的' and not uploaded['path'] and 'hidden-dir' not in str(uploaded)
    assert (a['hint'], b['hint'], unique['hint']) == ('A', 'B', '')


async def test_same_name_uses_readable_hints_even_across_pages(site, tmp_path):
    await _events(site, [('output', tmp_path / f'{project}/src/main.js', i, '')
                         for i, project in enumerate(['desktop', 'phone'], start=1)])
    await _upload(site, 'cover.png', 'image/png', 45)
    second = await _upload(site, 'another.png', 'image/png', 55)
    async with site.db.write_transaction() as conn:
        await conn.execute("UPDATE web_artifacts SET file_name='cover.png' WHERE artifact_uuid=?", (second,))
    first = await get(site, view='files', limit=1)
    rest = await get(site, view='files', cursor=first['nextCursor'])
    assert [item['hint'] for item in first['items'] + rest['items']] == [
        '第 2 次上传', '第 1 次上传', 'phone/src', 'desktop/src']


async def test_thumbnail_reencodes_only_checked_rasters(site, tmp_path, monkeypatch):
    path = tmp_path / 'photo.jpg'
    exif = Image.Exif()
    exif[274] = 6
    exif[270] = 'private data'
    Image.new('RGB', (1200, 600), 'green').save(path, exif=exif)
    fake = tmp_path / 'pretend.png'
    fake.write_bytes(b'<svg xmlns="http://www.w3.org/2000/svg"/>')
    await _events(site, [('temporary', path, 2, ''), ('output', fake, 1, '')])
    [item, invalid] = (await get(site, view='all'))['items']
    body = await _thumbnail(site, item)
    assert b'private data' not in body and body != path.read_bytes()
    with Image.open(BytesIO(body)) as image:
        assert image.size == (216, 432) and not image.getexif()
    await _thumbnail(site, invalid, 404)
    for limit in ('MAX_BYTES', 'MAX_PIXELS'):
        with monkeypatch.context() as patch:
            patch.setattr(thumbnails, limit, 100)
            await _thumbnail(site, item, 404)
    other = await site.server._create_web_conversation(123, title='not the owner conversation')
    url = f"{site.base}/resources/{item['id']}/thumbnail"
    assert (await site.client.get(url.replace(site.conv, other['conversation_uuid']), cookies=site.cookies)).status == 404
    site.client.session.cookie_jar.clear()
    assert (await site.client.get(url)).status == 401
    link = tmp_path / 'replacement.jpg'
    link.hardlink_to(path)
    await _thumbnail(site, item, 404)
    link.unlink()
    link.write_bytes(path.read_bytes())
    link.replace(path)
    await _thumbnail(site, item, 404)
