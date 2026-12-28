"""The ordinary tools on the working device selected by the runtime.

A device path is never opened on the controller, even if it happens to exist
there. Only explicitly named controller resources and private snapshots used
by the existing file handlers are local. Never replay a node mutation.
"""
from __future__ import annotations

import codecs
import json
import math
import posixpath
import re
import shlex
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any

from app.config import ToolsConfig
from app.conversation_files import capture
from app.conversation_files.paths import MAX_DECLARED, OUTPUT, TEMP, directories
from app.instances.contracts import InstanceError
from app.instances.servers import LOCAL
from app.media.attachments import download_root
from app.runtime.tool_result import ToolOutcome
from app.servers import desktop_user, files as node_files
from app.servers.install import ps
from app.servers.service import EDIT_LIMIT, FILE_CHUNK
from app.servers.transfers import TERMINAL
from app.tools import bash, file_state as state, files, secret_refs
from app.tools.base import ToolRuntimeContext
from app.tools.file_audio import audio_format
from app.tools.file_images import is_image
from app.tools.file_media import MAX_MEDIA_BYTES, MediaBudget, read_media
from app.tools.servers import ServersTool, automatic_changes_allowed

_WRITERS = {'Write': files.make_write_tool, 'Edit': files.make_edit_tool, 'EditBatch': files.make_edit_batch_tool}
_UNKNOWN = '操作可能已经执行；请先核实设备上的结果，不要直接重试。'
_SYSTEM = 'node system (explicit / 节点系统身份)'


def _code(exc: Exception) -> str:
    # Transport exceptions can contain the request, including env. Do not log
    # them or echo their message into tool history.
    if isinstance(exc, InstanceError) and re.fullmatch(r'[a-z][a-z0-9_]{0,63}', str(exc.error)):
        return exc.error
    if isinstance(exc, (TimeoutError, ConnectionError)):
        return 'node_connection_lost'
    return 'device_tool_failed'


def _unknown(message: str) -> ToolOutcome:
    return ToolOutcome(f'error: {message}\n{_UNKNOWN}', 'unknown', 'unknown')


def controller_resource(host, ctx, value: str, *, write=False) -> Path | None:
    """An explicit, lexical namespace, not a local-existence probe."""
    workspace = Path(host.workspace_dir).resolve()
    path = Path(value)
    if not path.is_absolute():
        if path.parts[:2] == ('workspace', 'artifacts'):
            path = workspace.joinpath(*path.parts[1:])
        elif path.parts[:2] in {('data', 'media'), ('data', 'tool_artifacts')}:
            path = Path.cwd() / path
        else:
            return None
    cid = ctx.conversation_uuid
    media = getattr(host.config, 'media', None)
    uploads = (download_root(media) if media else Path.cwd() / 'data/media/inbound') / 'web/uploads'
    artifacts = workspace / 'artifacts'
    cache = Path.cwd() / 'data/tool_artifacts'
    if path.is_relative_to(artifacts):
        sessions = artifacts / 'sessions'
        if path.is_relative_to(sessions) and not path.is_relative_to(sessions / cid):
            raise InstanceError('other_conversation_artifact')
    elif path.is_relative_to(uploads):
        if write or not path.is_relative_to(uploads / cid):
            raise InstanceError('attachment_access_denied')
    elif path.is_relative_to(cache):
        rel = path.relative_to(cache).parts
        session = ctx.session_uuid or f'chat-{ctx.chat_id or 0}'
        if write or len(rel) != 3 or rel[0] not in {'bash-output', 'file-backups', 'file-diffs', 'images', 'audio'}:
            raise InstanceError('tool_artifact_access_denied')
        expected = re.sub(r'[^A-Za-z0-9_.-]+', '_', session)[:120] if rel[0] == 'bash-output' else state._safe_name(session)
        if rel[1] != expected:
            raise InstanceError('tool_artifact_access_denied')
    else:
        return None
    if '..' in path.parts or path.resolve() != path:
        raise InstanceError('invalid_controller_path')
    return path


class _Device:
    def __init__(self, target: dict[str, Any], ctx: ToolRuntimeContext):
        self.target, self.ctx = target, ctx
        self.service, self.sid, self.owner = target['service'], target['serverId'], target['owner']
        self.host = self.service.host
        self.tools = ServersTool(self.service)
        self.config = getattr(self.host.config, 'tools', None) or ToolsConfig()
        self.store = getattr(getattr(self.host, 'tools', None), 'file_state', None) or state.DEFAULT_FILE_STATE
        self.platform = str(target.get('platform') or 'linux').lower()
        self.windows = self.platform == 'windows'
        # A deliberate turn-level selection, never inferred from RPC errors
        # (e.g. a locked session or no graphical login on a Linux host).
        self.as_system = target.get('asSystem') is True
        self.workspace = Path(self.host.workspace_dir).resolve()
        self.remote_error = None
        self.origin = None
        self.session = None
        self.user = None
        self.cwd = ''

    async def authorize(self, name: str):
        if not self.sid or self.sid == LOCAL:
            raise InstanceError('invalid_work_device')
        if await self.tools.owner(self.ctx) != self.owner:
            raise InstanceError('owner_required', 403)
        if name != 'Read' and not await automatic_changes_allowed(self.service.db.conn, self.ctx):
            raise InstanceError('automatic_mutation_forbidden', 403)

    def connected(self):
        if not self.target.get('online') or self.session is None:
            raise InstanceError('node_offline')
        if self.service.hub.sessions.get(self.sid) is not self.session:
            raise InstanceError('node_connection_changed')

    async def connect(self):
        if self.session is not None:
            self.connected()
            if not self.cwd:
                raise InstanceError('desktop_user_unavailable')
            return
        # Controller artifacts were resolved first. Only a real project path
        # may reach this branch, including each remote entry in a mixed Read.
        if self.ctx.work_device is not None:
            from app.runtime.work_device import _remote_error
            self.remote_error = await _remote_error(self.ctx.work_device, self.ctx)
            if self.remote_error:
                raise InstanceError(self.remote_error)
        if not self.service.servers_enabled():
            raise InstanceError('invalid_work_device')
        if not self.target.get('online') or self.sid not in self.service.hub.sessions:
            raise InstanceError('node_offline')
        await self.service.registry.get(self.owner, self.sid)
        self.origin = await self.tools.origin(self.ctx)
        self.session = self.service.hub.sessions.get(self.sid)
        self.connected()
        # None is a positive indication of an older node. An error looking up
        # the desktop account is not permission to run as the service account.
        if not self.as_system:
            self.user = await desktop_user.user_info(self.target)
        self.connected()
        home = (self.user or {}).get('home')
        base = self.target.get('cwd') or home or ('C:/' if self.windows else '/')
        self.cwd = self.path(base, cwd='')

    def path(self, value: str, *, cwd: str | None = None) -> str:
        if not value or not isinstance(value, str) or any(ord(c) < 32 for c in value):
            raise InstanceError('invalid_file_path')
        if self.windows:
            value = value.replace('\\', '/')
        first, _, rest = value.partition('/')
        if first in ('~', '$HOME', '${HOME}', '%USERPROFILE%', '$env:USERPROFILE'):
            home = (self.user or {}).get('home')
            if not home:
                raise InstanceError('device_home_unavailable')
            value = posixpath.join(home, rest.lstrip('/'))
            if self.windows:
                value = value.replace('\\', '/')
        if self.windows:
            if value.startswith('/') or re.match(r'^[a-zA-Z]:(?!/)', value):
                raise InstanceError('absolute_windows_drive_path_required')
            absolute = re.match(r'^[a-zA-Z]:/', value)
        else:
            if re.match(r'^[a-zA-Z]:[\\/]', value):
                raise InstanceError('invalid_file_path')
            absolute = value.startswith('/')
        if not absolute:
            value = posixpath.join(self.cwd if cwd is None else cwd, value)
        return node_files.path(value, self.platform)

    async def check_user_access(self, path: str, *, write=False):
        # fs.* still uses the node service account. A refusal by the login
        # account must not silently become a privileged read/overwrite.
        if self.user is None:
            return
        if self.windows:
            access = 'ReadWrite' if write else 'Read'
            check = (f'$file = [IO.File]::Open({ps(path)}, [IO.FileMode]::Open, [IO.FileAccess]::{access}, '
                     '[IO.FileShare]::ReadWrite); $file.Dispose()')
        else:
            quoted = shlex.quote(path)
            check = f'test -f {quoted} && test -r {quoted}'
            if write:
                check += f' && test -w {quoted} && test -w {shlex.quote(posixpath.dirname(path))}'
        result = await self.execute(check, cwd=self.user['home'], timeout=15)
        if not result.get('ok'):
            raise InstanceError(result.get('error') or 'desktop_permission_denied')

    async def chunks(self, path: str):
        offset, identity = 0, None
        while True:
            self.connected()
            part = await self.service.read_file(self.owner, self.sid, path, offset, FILE_CHUNK)
            data, size = part['data'], part['size']
            current = size, part.get('file'), part.get('mtime')
            if (type(size) is not int or size < 0 or not isinstance(data, bytes) or len(data) > FILE_CHUNK
                    or part.get('offset') != offset or part.get('read') != len(data)
                    or offset + len(data) > size or (not data and offset != size)
                    or identity is not None and identity != current):
                raise InstanceError('remote_file_changed')
            identity = current
            yield data, size
            offset += len(data)
            if offset == size:
                return

    async def snapshot(self, path: str) -> bytes:
        chunks = []
        async for data, size in self.chunks(path):
            if size > EDIT_LIMIT:
                raise InstanceError('file_too_large')
            chunks.append(data)
        return b''.join(chunks)

    async def read_remote(self, path, offset, limit, force, budget, media):
        await self.check_user_access(path)
        data, skipped, eof = bytearray(), 0, False
        name = Path(path).name
        is_media = False
        async for chunk, size in self.chunks(path):
            if not data and not skipped:
                is_media = is_image(Path(name), chunk[:16]) or bool(audio_format(Path(name), chunk[:16]))
                if is_media and size > MAX_MEDIA_BYTES:
                    return 'error: 图片或音频超过 Read 的 20 MiB 上限'
                if is_media and size > media.remaining:
                    return 'error: 本批剩余媒体额度不足，请分批读取。'
                if not is_media:
                    if budget < 1024:
                        return 'skipped: shared output budget used up; read it in another call'
                    encoding, binary, reason = state._detect_encoding_from_sample(chunk[:4096], Path(name).suffix)
                    if binary or (size >= state.FAST_PATH_MAX_BYTES and encoding == 'utf-16'):
                        return f'error: 无法按文本读取：{reason or "大型 UTF-16 文件"}'
            data.extend(chunk)
            if is_media or size < state.FAST_PATH_MAX_BYTES:
                continue
            # Avoid downloading a whole log for a small window. Discard complete
            # lines before offset; keep a bounded lookahead for the next line.
            if skipped < offset:
                parts = data.split(b'\n', offset - skipped)
                skipped += len(parts) - 1
                data = parts[-1]
            if (len(data) > budget + self.config.file_read_max_line_bytes
                    or limit is not None and data.count(b'\n') > limit):
                break
        else:
            eof = True
        if is_media:
            with tempfile.TemporaryDirectory(prefix='openbear-read-') as tmp:
                local = Path(tmp) / name
                local.write_bytes(data)
                result = await read_media(str(local), media)
                if result is None:
                    raise InstanceError('invalid_media')
                result.content = json.dumps({**json.loads(result.content), 'path': path}, ensure_ascii=False)
                snapshot = Path(result.images[0]['path'])
                capture.record(snapshot, 'cache', sha=snapshot.stem, detail=f'device:{self.sid}:{path}')
                return result
        scope = state.ToolScope.current()
        key = f'device:{self.owner}:{self.sid}:{path}'
        digest = state.sha256_bytes(data) if size < state.FAST_PATH_MAX_BYTES else None
        previous = self.store.get(scope, key)
        header = dict(path=path, size_bytes=size, offset=offset, limit=limit)
        if (not force and digest and previous and previous.content_sha256 == digest
                and previous.offset == offset and previous.limit == limit):
            return state._format_read_header(**header, returned_lines=0, truncated=False, deduped=True) + '\n' + state.FILE_UNCHANGED_STUB
        text = codecs.getincrementaldecoder(encoding)().decode(data, final=eof)
        lines, total, cut, next_offset, reason = state._select_lines(
            text, offset=offset - skipped, limit=limit, output_bytes=budget, max_line_bytes=self.config.file_read_max_line_bytes)
        lines = [(n + skipped, line) for n, line in lines]
        total += skipped
        body = state._render_lines(lines) or ('[空文件]' if not size else f'[文件存在，但 offset={offset} 超出可读取范围]')
        if cut:
            body += f'\n…[文件至少 {total} 行，本次截断：{reason}；继续读取用 offset={next_offset + skipped}]'
        if digest:
            fp = state.FileFingerprint(path, key, 0, 0, 0, size, 0, 0, sha256=digest)
            self.store.put(state.ReadRecord(scope, path, key, fp, encoding, state._newline_style(text), offset, limit,
                                            uuid.uuid4().hex, digest, time.time()))
        return state._format_read_header(**header, returned_lines=len(lines), total_lines=total,
                                         total_lines_known=eof, truncated=cut or not eof) + '\n' + body

    async def read_one(self, args, budget, media):
        value = args.get('path')
        if not isinstance(value, str) or not value:
            return 'error: missing path'
        default = max(1, self.config.file_read_limit_lines)
        try:
            offset = max(0, int(args.get('offset') or 0))
            raw_limit = args.get('limit', default)
            limit = None if raw_limit is None else max(1, min(default, int(raw_limit or default)))
        except (TypeError, ValueError, OverflowError):
            return 'error: offset and limit must be integers'
        force = bool(args.get('force'))
        try:
            local = controller_resource(self.host, self.ctx, value)
            if local is None:
                await self.connect()
                return await self.read_remote(self.path(value), offset, limit, force, budget, media)
            capture.before_read(local)
            result = await read_media(str(local), media)
            if result is not None:
                return result
            if budget < 1024:
                return 'skipped: shared output budget used up; read it in another call'
            result = state.read_file_for_tool(str(local), offset=offset, limit=limit, force=force, store=self.store,
                                              limits=state.ReadLimits(default, budget, self.config.file_read_max_line_bytes))
            capture.record(result.fingerprint.resolved_path, 'reference')
            return result.text
        except state.FileToolError as exc:
            return f'error: {exc}'
        except UnicodeError:
            return 'error: invalid text encoding'
        except Exception as exc:
            return f'error: {_code(exc)}'

    async def read(self, args):
        media, remaining = MediaBudget(), max(1024, self.config.file_read_output_bytes)
        reads = args.get('reads')
        if reads is None:
            return await self.read_one(args, remaining, media)
        if args.get('path'):
            return 'error: give either path or reads, not both'
        if not isinstance(reads, list) or not 1 <= len(reads) <= files._MAX_READS or not all(isinstance(item, dict) for item in reads):
            return f'error: reads must contain 1-{files._MAX_READS} entries'
        parts = [f'<reads count="{len(reads)}" budget_bytes="{remaining}">']
        blocks = []
        for index, entry in enumerate(reads, 1):
            item = await self.read_one({'force': args.get('force'), **entry}, remaining, media)
            path = entry.get('path') or ''
            if isinstance(item, ToolOutcome):
                parts.append(f'[reads[{index}]] {item.content}')
                blocks.append({'type': 'text', 'text': f'Read reads[{index}]: {json.dumps(path, ensure_ascii=False)}'})
                blocks.extend(item.images)
                continue
            if item.startswith(('error: ', 'skipped: ')):
                item = f'[reads[{index}] {path}] {item}'
            parts.append(item)
            remaining = max(0, remaining - len(item.encode()))
        content = '\n\n'.join([*parts, '</reads>'])
        return ToolOutcome(content, 'completed', 'not_started', images=blocks) if blocks else content

    async def execute(self, command, *, cwd='', timeout=120, env=None):
        self.connected()
        if self.user is not None:
            result = await desktop_user.user_exec(self.target, command, cwd=cwd, timeout=timeout, env=env, origin=self.origin)
            if result is None:
                # Never change account halfway through a tool call.
                raise InstanceError('desktop_user_unavailable')
            return result
        return await self.service.exec(self.owner, self.sid, command, cwd=cwd, timeout=timeout, env=env,
                                       source='ai', origin=self.origin, ssh_fallback=False,
                                       log=f'[节点系统身份] {command}' if self.as_system else None)

    async def upload(self, path, data, *, create):
        async def chunks():
            for start in range(0, len(data), FILE_CHUNK):
                yield data[start:start + FILE_CHUNK]

        self.connected()
        receipt = await self.service.write_file(self.owner, self.sid, path, chunks(), mkdirs=create, no_replace=create,
                                                source='ai', label='AI 写入文件')
        if not receipt.get('ok') or receipt.get('size') != len(data):
            raise InstanceError('invalid_commit_receipt')

    async def create_as_user(self, path, data):
        """Keep content out of commands. The desktop user creates both parents
        and the published inode; fs.writeSafe puts bytes in a private staging dir.
        The final link/move must not replace a concurrently created file.
        """
        parent, name = posixpath.split(path)
        stage = posixpath.join(parent, '.ob-' + uuid.uuid4().hex)
        seed, ready = stage + '/.data', stage + '/' + name
        if name == '.data':
            seed = stage + '/.data2'
        if self.windows:
            prepare = f"$ErrorActionPreference = 'Stop'; [IO.Directory]::CreateDirectory({ps(stage)}) | Out-Null"
            publish = ("$ErrorActionPreference = 'Stop'; "
                       f'try {{ [IO.File]::WriteAllBytes({ps(ready)}, [IO.File]::ReadAllBytes({ps(seed)})); '
                       f'[IO.File]::Move({ps(ready)}, {ps(path)}) }} finally {{ '
                       f'[IO.File]::Delete({ps(seed)}); [IO.File]::Delete({ps(ready)}); [IO.Directory]::Delete({ps(stage)}) }}')
        else:
            q = shlex.quote
            prepare = f'mkdir -p {q(parent)} && mkdir -m 700 {q(stage)}'
            # ln SRC PARENT/ creates PARENT/basename(SRC) without clobbering.
            publish = (f'set -C; cat {q(seed)} > {q(ready)} && ln {q(ready)} {q(parent)}/; '
                       f'status=$?; rm -f {q(ready)} {q(seed)}; rmdir {q(stage)}; exit "$status"')
        prepared = await self.execute(prepare, cwd=self.user['home'])
        if not prepared.get('ok'):
            raise InstanceError(prepared.get('error') or 'device_prepare_failed')
        await self.upload(seed, data, create=True)
        published = await self.execute(publish, cwd=self.user['home'])
        if not published.get('ok'):
            raise InstanceError(published.get('error') or 'device_publish_failed')

    async def commit(self, name, args, path, before, after):
        if before is None:
            if self.user is None:
                await self.upload(path, after, create=True)
            else:
                await self.create_as_user(path, after)
            return
        # The service preserves mode/owner. Native fs.edit re-matches every
        # change against one snapshot and commits once. The UTF-16 case cannot
        # use fs.edit, which accepts UTF-8 only; choose the RPC *before* sending.
        if name == 'Write' or before.startswith((b'\xff\xfe', b'\xfe\xff')):
            await self.upload(path, after, create=False)
            return
        source = before.decode('utf-8')
        newline = state._newline_style(source)
        if state._apply_newline_style(source, newline) != source:
            # The local editor normalizes all mixed endings, fs.edit only
            # changes the matched spans. Pick a single consistent commit.
            await self.upload(path, after, create=False)
            return
        edits = [{'old': state._apply_newline_style(e['old_string'], newline),
                  'new': state._apply_newline_style(e['new_string'], newline), 'replaceAll': e.get('replace_all', False)}
                 for e in ([args] if name == 'Edit' else args['edits'])]
        self.connected()
        result = await self.service.edit_file(self.owner, self.sid, path, edits, source='ai', label='AI 修改文件')
        if not result.get('ok'):
            raise InstanceError('edit_not_applied')

    async def write(self, name, args):
        value = args.get('path')
        if not isinstance(value, str) or not value:
            return 'error: missing path'
        if name == 'Write' and not isinstance(args.get('content'), str):
            return 'error: missing content'
        handler = _WRITERS[name](store=self.store, diff_max_chars=self.config.file_diff_max_chars)
        local = controller_resource(self.host, self.ctx, value, write=True)
        if local is not None:
            return await handler({**args, 'path': str(local)})
        if name == 'Write' and len(args['content'].encode()) > EDIT_LIMIT:
            raise InstanceError('file_too_large')
        await self.connect()
        path = node_files.unprotected([self.path(value)], self.platform)[0]
        try:
            info = await self.service.stat_file(self.owner, self.sid, path)
        except InstanceError as exc:
            if exc.error != 'not_found':
                raise
            before = None
        else:
            if info.get('type') != 'file':
                raise InstanceError('not_regular_file')
            await self.check_user_access(path, write=True)
            before = await self.snapshot(path)
        # Reuse local validation, matching, newline and BOM handling, backup and
        # full diff generation on a private copy. Never register a provisional
        # snapshot or a remote path as a local project modification.
        with tempfile.TemporaryDirectory(prefix='openbear-edit-') as tmp:
            copy = Path(tmp) / posixpath.basename(path)
            if before is not None:
                copy.write_bytes(before)
            token = capture.start(self.ctx, None)
            try:
                text = await handler({**args, 'path': str(copy)})
            finally:
                await capture.finish(token)
            text = text.replace(str(copy), path)
            if not text.startswith('status: success\n'):
                return text
            after = copy.read_bytes()
        meta = dict(line.split(': ', 1) for line in text.partition('\ndiff:\n')[0].split('\n') if ': ' in line)
        backup, diff = meta.get('backup_path'), meta.get('diff_path')
        if backup:
            capture.record(backup, 'reference')
        if diff:
            full = Path(diff)
            if full.parent != state._artifact_base('file-diffs') or full.resolve() != full:
                raise InstanceError('invalid_diff_path')
            full.write_text(full.read_text(encoding='utf-8').replace(str(copy), path), encoding='utf-8')
            capture.record(diff, 'reference')
        if len(after) > EDIT_LIMIT:
            raise InstanceError('file_too_large')
        if before is not None and await self.snapshot(path) != before:
            raise InstanceError('remote_file_changed')
        acknowledged = False
        try:
            await self.commit(name, args, path, before, after)
            acknowledged = True
            if await self.snapshot(path) != after:
                raise InstanceError('final_hash_mismatch')
        except Exception as exc:
            code = _code(exc)
            if not acknowledged and code in {'file_exists', 'edit_not_applied', 'invalid_edits', 'protected_path',
                                              'capability_disabled', 'node_update_required', 'desktop_permission_denied'}:
                return ToolOutcome(f'error: {code}\ncommitted: false', 'failed', 'not_started')
            recovery = f'\nbackup_path: {backup}' if backup else ''
            return _unknown(f'{code}\npath: {path}\ncommitted: unknown{recovery}')
        return text

    def output_dirs(self, command, declared, cwd):
        # Never send the controller's env or output paths to the node. Only set
        # these variables when used. env= is for credentials (masked by exec).
        root = self.path(posixpath.join((self.user or {}).get('home') or cwd, '.openbear', 'sessions',
                                        self.ctx.conversation_uuid, uuid.uuid4().hex))
        dirs, prefix = {}, []
        for key, folder in ((OUTPUT, 'outputs'), (TEMP, 'temp')):
            if key not in command and not any(key in p for p in declared):
                continue
            path = posixpath.join(root, folder)
            dirs[key] = path
            if self.windows:
                prefix.append(f'$env:{key} = {ps(path)}; [IO.Directory]::CreateDirectory($env:{key}) | Out-Null')
            else:
                prefix.append(f'export {key}={shlex.quote(path)}; mkdir -p "${key}" || exit 1')
        return '\n'.join([*prefix, command]), dirs

    async def output_before(self, values, dirs, cwd):
        previous = {}
        for value in values:
            if self.windows:
                value = value.replace('\\', '/')
            for key, folder in dirs.items():
                for token in ('${' + key + '}', '$' + key, '$env:' + key, '%' + key + '%'):
                    if value.startswith(token + '/'):
                        value = folder + value[len(token):]
            path = self.path(value, cwd=cwd)
            if path in previous or TEMP in dirs and path.startswith(dirs[TEMP] + '/'):
                continue
            self.connected()
            try:
                info = await self.service.stat_file(self.owner, self.sid, path)
            except InstanceError as exc:
                if exc.error != 'not_found':
                    raise
                previous[path] = None
            else:
                if info.get('type') != 'file':
                    raise InstanceError('output_not_regular_file')
                await self.check_user_access(path)
                # Node mtimes have second precision. A size/mtime pair would
                # miss same-length rewrites in a single clock tick.
                previous[path] = await self.remote_hash(path)
        return previous

    async def remote_hash(self, path):
        self.connected()
        item = await self.service._call_newer(self.owner, self.sid, 'fs.transfer', 'fs.hash', {'path': path}, timeout=300)
        return item['sha256']

    async def collect(self, previous, dirs, mask):
        notes = []
        if OUTPUT in dirs:
            # This directory is private to this invocation. Discover direct
            # children only; never traverse links or a whole working directory.
            self.connected()
            try:
                listing = await self.service.list_files(self.owner, self.sid, dirs[OUTPUT])
                for entry in listing['entries']:
                    if entry.get('type') != 'file':
                        continue
                    name = node_files.name(entry['name'], self.platform)
                    if len(previous) >= MAX_DECLARED:
                        notes.append(f'outputFiles: 最多回传 {MAX_DECLARED} 个文件')
                        break
                    previous.setdefault(posixpath.join(dirs[OUTPUT], name), None)
            except Exception as exc:
                notes.append(f'outputFiles: 输出目录读取失败 ({_code(exc)})')
        if not previous:
            return notes
        local = directories(self.workspace, self.ctx.conversation_uuid, create=True)[OUTPUT]
        dest = Path(tempfile.mkdtemp(prefix='device-', dir=local))
        transfers = self.service.transfers
        for index, (path, prior) in enumerate(previous.items(), 1):
            if mask.text(path) != path:
                notes.append('outputFiles: 路径包含凭据，未回传')
                continue
            try:
                self.connected()
                info = await self.service.stat_file(self.owner, self.sid, path)
                if info.get('type') != 'file':
                    raise InstanceError('output_not_regular_file')
                await self.check_user_access(path)
                if prior is not None and prior == await self.remote_hash(path):
                    notes.append(f'outputFiles: {path}: unchanged')
                    continue
                name = node_files.name(posixpath.basename(path), self.platform)
                target = dest / str(index) / name
                # Transfers does verified SHA-256 download, no-replace commit,
                # server audit and conversation-file registration with origin.
                job = (await transfers.start(self.owner, self.sid, 'download', {
                    'remotePath': path, 'localPath': str(target), 'mkdirs': True, 'overwrite': False,
                }, origin=self.origin))['transfer']
                if job['state'] not in TERMINAL:
                    job = (await transfers.status(self.owner, self.sid, job['id'], wait=30))['transfer']
                if job['state'] == 'done' and job.get('verified'):
                    reference = 'workspace/' + target.relative_to(self.workspace).as_posix()
                    notes.append(f'outputFiles: {path} -> {reference}')
                elif job['state'] not in TERMINAL:
                    notes.append(f"outputFiles: {path}: 传输中，Servers transfer_status transferId={job['id']}")
                else:
                    notes.append(f"outputFiles: {path}: {job['state']}, transferId={job['id']}")
            except Exception as exc:
                notes.append(f'outputFiles: {path}: {_code(exc)}')
        return notes

    async def secret_env(self, refs):
        if refs is None or refs == {}:
            return {}
        # ServerService.host is WebAdmin, not Services. Use its configured
        # memory provider, as in the local Bash registration.
        from app.memory.builtin import BuiltinMemoryClient
        from app.memory.client import MemoryClient
        config = self.host.config.memory
        client = (BuiltinMemoryClient(self.service.db, identity=config.identity) if config.provider == 'builtin'
                  else MemoryClient(config.base_url, config.identity, config.access_key, timeout_s=config.timeout_s))
        try:
            return await secret_refs.resolve(client, refs)
        except secret_refs.SecretRefError as exc:
            raise InstanceError(exc.code) from None
        finally:
            await client.close()

    async def run(self, args):
        command = args.get('command')
        if not isinstance(command, str) or not command.strip():
            return 'error: missing command'
        if bash._blocks_openbear_self_control(command):
            return 'error: OpenBear service-control commands are not allowed through Bash.'
        try:
            requested = float(args.get('timeout') or self.config.bash_timeout_s)
            if not math.isfinite(requested):
                raise ValueError
        except (ValueError, TypeError, OverflowError):
            return 'error: timeout must be a finite number of seconds'
        if requested > 5 and bash._detect_blocked_sleep(command):
            return 'error: blocked long sleep detected; wait for the actual condition with a bounded timeout instead'
        maximum = max(1, min(3600, int(self.config.bash_max_timeout_s)))
        timeout = max(1, min(maximum, math.ceil(requested)))
        timeout_note = f'timeout: requested {requested:g}s; effective {timeout:g}s; maximum {maximum:g}s'
        outputs = args.get('outputFiles', [])
        if (not isinstance(outputs, list) or len(outputs) > MAX_DECLARED
                or not all(isinstance(path, str) and path.strip() for path in outputs)):
            return f'error: outputFiles must be a list of at most {MAX_DECLARED} paths'
        await self.connect()
        cwd = self.path(args['cwd']) if args.get('cwd') else self.cwd
        script, dirs = self.output_dirs(command, outputs, cwd)
        previous = await self.output_before(outputs, dirs, cwd)
        env = await self.secret_env(args.get('secrets'))
        if any(k.upper() in (OUTPUT, TEMP) for k in env):
            return 'error: OPENBEAR_OUTPUT_DIR 和 OPENBEAR_TEMP_DIR 是保留变量'
        if timeout != requested and self.ctx.progress_update:
            await self.ctx.progress_update(f'💻 Bash 超时已调整\n{timeout_note}')
        mask = secret_refs.OutputMask(env)
        buf = bash.SpoolingTextBuffer(inline_limit=self.config.bash_output_limit,
                                      spool_max_bytes=self.config.bash_spool_max_bytes, mask=mask)
        result = {}
        try:
            result = await self.execute(script, cwd=cwd, timeout=timeout, env=env)
            out, err = result.get('stdout') or '', result.get('stderr') or ''
            buf.append(out.encode())
            if err:
                buf.append(('\n' if out and not out.endswith('\n') else '').encode() + err.encode())
        except Exception as exc:
            if isinstance(exc, InstanceError) and getattr(exc, 'effect_state', '') != 'unknown' and exc.error != 'node_connection_lost':
                return ToolOutcome(f'error: {_code(exc)}', 'failed', 'not_started')
            return _unknown(_code(exc))
        finally:
            buf.close()
            capture.record(buf.output_path, 'log', detail='partial' if result.get('truncated') else '')
        if result.get('error'):
            error = _code(InstanceError(result['error']))
            if result.get('effectState') == 'not_started':
                return ToolOutcome(f'error: {error}', 'failed', 'not_started')
            return _unknown(error)
        if type(result.get('exitCode')) is not int:
            return _unknown('invalid_exec_receipt')
        interrupted = bool(result.get('timedOut'))
        uncertain = interrupted or result.get('effectState') == 'unknown'
        text = bash._format_bash_result(command, result['exitCode'], buf, interrupted=interrupted, timeout_note=timeout_note)
        notes = [f"shell: {result.get('shell') or ('powershell' if self.windows else 'bash/sh')}"]
        if not self.as_system:
            notes.append('identity: desktop user' if self.user is not None else 'identity: node service (legacy node)')
        if result.get('truncated'):
            text = text.replace('truncated: false', 'truncated: true', 1).replace('完整输出见', '节点返回的输出见', 1)
            notes.append('note: 设备端已截断输出；主控日志仅包含节点返回的部分。')
        if uncertain:
            notes.append(_UNKNOWN)
        else:
            try:
                notes += await self.collect(previous, dirs, mask)
            except Exception as exc:
                notes.append(f'outputFiles: 回传失败 ({_code(exc)})；命令已执行，不要重复运行。')
        text = text.replace('\noutput:\n', '\n' + mask.text('\n'.join(notes)) + '\noutput:\n', 1)
        return ToolOutcome(text, 'unknown', 'unknown') if uncertain else text


async def execute_device_tool(name: str, args: dict[str, Any], ctx: ToolRuntimeContext,
                              target: dict[str, Any]) -> str | ToolOutcome:
    """Called inside the normal registry dispatch (approval, audit and capture).

    ``target`` is the host's turn snapshot. No tool argument can select an
    owner, service, account, transport or a different device.
    """
    if name not in {'Read', 'Bash', *_WRITERS}:
        return ToolOutcome('error: unsupported_device_tool', 'failed', 'not_started')
    device = None
    try:
        device = _Device(target, ctx)
        await device.authorize(name)
        if name == 'Read':
            result = await device.read(args)
        elif name == 'Bash':
            result = await device.run(args)
        else:
            result = await device.write(name, args)
    except Exception as exc:
        result = ToolOutcome(f'error: {_code(exc)}', 'failed', 'not_started')
    if device and device.remote_error and not (name == 'Read' and args.get('reads')):
        return ToolOutcome(f'error: {device.remote_error}; 工作设备不可用，未在其他设备执行', 'denied', 'not_started')
    if device is None or not device.as_system or device.session is None:
        return result
    # Preserve tool-specific wire shapes (notably Read's media JSON) and
    # distinguish the device identity from any local controller resources.
    text = result.content if isinstance(result, ToolOutcome) else result
    if text.startswith(('<file ', '<reads ')):
        text = text.replace('>', f' device_identity="{_SYSTEM}">', 1)
    elif name == 'Read' and isinstance(result, ToolOutcome) and result.images:
        text = json.dumps({**json.loads(text), 'device_identity': _SYSTEM}, ensure_ascii=False)
    else:
        first, sep, rest = text.partition('\n')
        text = f'{first}\nidentity: {_SYSTEM}{sep}{rest}'
    if isinstance(result, ToolOutcome):
        result.content = text
        return result
    return text
