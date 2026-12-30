"""Read-only, owner-scoped conversation resource panel."""
from __future__ import annotations

import asyncio
import hashlib
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from aiohttp import web

from app.conversation_files import thumbnails
from app.conversation_files.catalog import (
    GROUPS,
    VIEWS,
    PageChanged,
    catalog,
    diff_path,
    is_image,
    resolve,
)
from app.conversation_files.cleanup import CleanupPreviews
from app.conversation_files.history import HistoryIndex
from app.conversation_files.paths import identity, regular, same_entry, unchanged
from app.media.attachments import is_text_file
from app.web_console.artifacts_api import _TOOL_FILE_HASH_LIMIT, _TOOL_FILE_SNIFF_BYTES
from app.web_console.conversation_batch import MAX_BATCH
from app.web_console.core import _WEB_SESSION_KEY

# Keep the actual decoder count bounded even if clients cancel their requests.
_THUMBNAILS = ThreadPoolExecutor(max_workers=2, thread_name_prefix='resource-thumbnail')


def _open(path, mark):
    # Keep the descriptor we checked; never reopen a client-visible pathname for streaming.
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        stream = os.fdopen(fd, 'rb')
    except (OSError, ValueError):
        raise web.HTTPNotFound(text='resource_missing') from None
    opened = os.fstat(stream.fileno())
    if opened.st_nlink != 1 or identity(opened) != mark:
        stream.close()
        raise web.HTTPNotFound(text='resource_replaced')
    return stream


def _thumbnail(path, mark, digest):
    with _open(path, mark) as stream:
        return thumbnails.render(stream, digest)


def _probe(path, mark, digest):
    with _open(path, mark) as stream:
        head = stream.read(_TOOL_FILE_SNIFF_BYTES)
        sha = hashlib.sha256(head) if digest else None
        if sha:
            while part := stream.read(1024 * 1024):
                sha.update(part)
    text = b'\0' not in head
    if text:
        try:
            head.decode('utf-8')
        except UnicodeDecodeError as exc:
            text = exc.end == len(head) and exc.reason == 'unexpected end of data'
    return text, sha.hexdigest() if sha else ''


def _source_state(row, allowed):
    """Compare the source, never the blob to its own hash. Do not stream the source."""
    if not row.get('source_path'):
        return ''
    source = Path(row['source_path'])
    info = regular(source)
    if not info or info.st_nlink != 1 or info.st_size != row['size_bytes']:
        return 'changed'
    if info.st_size > _TOOL_FILE_HASH_LIMIT or not allowed(source):
        return ''
    try:
        _, sha = _probe(source, identity(info), True)
    except (OSError, web.HTTPNotFound):
        return 'changed'
    return 'same' if sha == row['sha256'] else 'changed'


async def _stream(request, path, info, headers):
    length = info.st_size
    headers['Accept-Ranges'] = 'bytes'
    start, stop, status = 0, length, 200
    if 'Range' in request.headers:
        try:
            part = request.http_range
            start = part.start or 0
            if start < 0:
                start = max(0, length + start)
            stop = min(length, part.stop if part.stop is not None else length)
            if start >= stop:
                raise ValueError
        except ValueError:
            raise web.HTTPRequestRangeNotSatisfiable(headers={'Content-Range': f'bytes */{length}'}) from None
        headers['Content-Range'] = f'bytes {start}-{stop-1}/{length}'
        status = 206
    headers['Content-Length'] = str(stop - start)
    response = web.StreamResponse(status=status, headers=headers)
    with await asyncio.to_thread(_open, path, identity(info)) as stream:
        await response.prepare(request)
        if request.method != 'HEAD':
            stream.seek(start)
            while start < stop:
                part = await asyncio.to_thread(stream.read, min(stop-start, 256 * 1024))
                if not part:
                    response.force_close()
                    break
                await response.write(part)
                start += len(part)
    await response.write_eof()
    return response


class WebAdminConversationFilesMixin:
    def _files_workspace(self):
        return Path(getattr(self, 'workspace_dir', '') or Path.cwd() / 'workspace').resolve()

    def _files_history(self):
        if not hasattr(self, '_conversation_file_history'):
            self._conversation_file_history = HistoryIndex()
        return self._conversation_file_history

    def _file_cleanup(self):
        if not hasattr(self, '_cleanup_previews'):
            self._cleanup_previews = CleanupPreviews()
        return self._cleanup_previews

    async def handle_api_cleanup_preview(self, request):
        body = await self._json_body(request)
        ids = body.get('conversationIds')
        if (not isinstance(ids, list) or not 1 <= len(ids) <= MAX_BATCH
                or any(not isinstance(i, str) or not i.strip() for i in ids)):
            raise web.HTTPBadRequest(text='invalid_conversation_ids')
        owner = int(request[_WEB_SESSION_KEY].chat_id)
        ids = list(dict.fromkeys(ids))
        if 'tokens' in body or 'offset' in body:
            offset = body.get('offset', 0)
            if type(offset) is not int or offset < 0:
                raise web.HTTPBadRequest(text='invalid_cleanup_offset')
            preview = self._file_cleanup().page(owner, ids, body.get('tokens'), offset)
        else:
            preview = await self._file_cleanup().preview(self.db, owner, ids, self._files_workspace())
        return web.json_response(preview, status=200 if preview['ok'] else 409, headers={'Cache-Control': 'no-store'})

    async def handle_api_conversation_resources(self, request):
        chat = await self._conversation_from_request(request)
        group = request.query.get('group', '')
        view = request.query.get('view')
        q = request.query.get('q', '').casefold().strip()
        try:
            limit = int(request.query.get('limit', '80'))
            if not 1 <= limit <= 200 or (group and group not in GROUPS) or len(q) > 512:
                raise ValueError
            if view is not None and (view not in VIEWS or 'group' in request.query):
                raise ValueError
        except ValueError:
            raise web.HTTPBadRequest(text='invalid_resource_query') from None
        cursor = request.query.get('cursor')
        overview = view == 'files' and not q and request.query.get('overview') == '1'
        associated, unavailable = (), False
        apps = getattr(self, 'inner_apps', None)
        if (overview and not cursor and apps and chat['owner_chat_id'] == apps.resources.owner
                and not chat.get('assistant')):
            try:
                associated = await asyncio.to_thread(lambda: apps.store.associated(chat['conversation_uuid']))
            except (ValueError, OSError):
                unavailable = True  # App storage must not block access to files.
        try:
            page = await asyncio.to_thread(catalog, self.db.path, chat, self._files_workspace(), self._files_history(),
                                           group, q, cursor, limit, view=view, overview=overview, associated=associated)
        except PageChanged:
            raise web.HTTPConflict(text='resource_page_changed') from None
        if unavailable:
            page['partial'] = True
        return web.json_response(page, headers={'Cache-Control': 'no-store'})

    async def _resolve_resource(self, request):
        chat = await self._conversation_from_request(request)
        conv = chat['conversation_uuid']
        rid = request.match_info['resource_id']
        workspace = self._files_workspace()
        found = await asyncio.to_thread(resolve, self.db.path, chat, workspace, self._files_history(), rid,
                                        request.path.endswith('/diff'))
        if not found:
            raise web.HTTPNotFound(text='resource_not_found')
        entry, row = found
        path = Path(row['storage_path'] if entry['snapshot'] else row['path'])
        if entry['snapshot']:
            try:
                if path != self._web_artifact_blob_path(row['sha256']) or not path.is_relative_to(self._web_artifact_blob_root()):
                    raise web.HTTPNotFound(text='resource_not_found')
            except ValueError:
                raise web.HTTPNotFound(text='resource_not_found') from None
        return conv, entry, row, path

    async def handle_api_resource_diff(self, request):
        _, _, row, _ = await self._resolve_resource(request)
        detail = row.get('detail') or ''
        if detail.startswith('diff:'):
            return web.json_response({'ok': True, 'source': 'snapshot', 'diff': detail[5:400005]})
        path = diff_path(row)
        info = await asyncio.to_thread(regular, path) if path else None
        if not info or info.st_nlink != 1:
            raise web.HTTPNotFound(text='diff_unavailable')
        with await asyncio.to_thread(_open, path, identity(info)) as stream:
            text = (await asyncio.to_thread(stream.read, 400000)).decode('utf-8', 'replace')
        return web.json_response({'ok': True, 'source': 'snapshot', 'diff': text})

    async def handle_api_resource_file(self, request):
        conv, entry, row, path = await self._resolve_resource(request)
        content = request.path.endswith('/content')
        thumbnail = request.path.endswith('/thumbnail')
        name = entry['fileName']
        base = f"/api/conversations/{conv}/resources/{entry['id']}"
        meta = dict(entry, source='resource', conversationUuid=conv, artifactUuid=entry['id'],
                    diffUrl=base + '/diff' if entry['hasDiff'] else '')
        info = await asyncio.to_thread(regular, path)
        if not info or info.st_nlink != 1:
            if content or thumbnail:
                raise web.HTTPNotFound(text='resource_missing')
            return web.json_response({'ok': True, 'artifact': dict(meta, missing=True)})
        mark = identity(info)
        changed = row.get('identity') and not unchanged(info, row['identity'])
        if (changed and entry['kind'] not in ('write', 'edit')
                and not await asyncio.to_thread(same_entry, path, info, row['identity'])):
            if content or thumbnail:
                raise web.HTTPNotFound(text='resource_replaced')
            return web.json_response({'ok': True, 'artifact': dict(meta, missing=True, fileState='changed')})
        if thumbnail:
            if not is_image(name, row.get('mime_type')) or not 0 < info.st_size <= thumbnails.MAX_BYTES:
                raise web.HTTPNotFound(text='thumbnail_unavailable')
            digest = row['sha256'] if entry['snapshot'] else ''
            body = await asyncio.get_running_loop().run_in_executor(_THUMBNAILS, _thumbnail, path, mark, digest)
            if not body:
                raise web.HTTPNotFound(text='thumbnail_unavailable')
            return web.Response(body=body, content_type='image/webp',
                                headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})
        if entry['snapshot']:
            mime, sha = row['mime_type'], row['sha256']
        else:
            text, sha = await asyncio.to_thread(_probe, path, mark, not content and info.st_size <= _TOOL_FILE_HASH_LIMIT)
            mime = self._tool_file_mime(name, text)
        inline = self._web_artifact_inline_allowed(name, mime)
        if content:
            download = request.query.get('download', '').lower() in ('1', 'true', 'yes', 'on')
            return await _stream(request, path, info, {
                'Content-Type': f'{mime}; charset=utf-8' if is_text_file(name, mime) else mime,
                'Content-Disposition': self._web_artifact_content_disposition(name, inline=inline and not download),
                'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
            })
        state = 'changed' if changed else ''
        if entry['snapshot']:
            state = await asyncio.to_thread(_source_state, row, self._web_artifact_source_allowed)
        elif sha and row.get('sha256'):
            state = 'same' if sha == row['sha256'] else 'changed'
        meta.update(sizeBytes=info.st_size, mimeType=mime, sha256=sha, modifiedAt=int(info.st_mtime * 1000),
                    inlinePreview=inline, fileState=state, missing=False, contentUrl=base + '/content',
                    downloadUrl=base + '/content?download=1')
        return web.json_response({'ok': True, 'artifact': meta})
