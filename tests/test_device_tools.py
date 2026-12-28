"""In-memory node and isolated controller. No live services or devices."""
from __future__ import annotations

import asyncio
import hashlib
import io
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

from PIL import Image

from app.config import ToolsConfig
from app.instances.contracts import InstanceError
from app.servers.transfers import Transfers
from app.tools import device_tools as device
from app.tools.base import ToolRegistry, ToolRuntimeContext
from app.tools.file_state import FileStateStore


class Node:
    def __init__(self, root: Path):
        self.files = {}
        self.writes = []
        self.commands = []
        self.host = SimpleNamespace(workspace_dir=root / 'workspace', tools=ToolRegistry(), config=SimpleNamespace(
            telegram=SimpleNamespace(whitelist_ids=[76]), tools=ToolsConfig(),
            memory=SimpleNamespace(provider='builtin', identity='test')))
        self.host.workspace_dir.mkdir()
        self.host.tools.file_state = FileStateStore()
        self.db = SimpleNamespace(conn=SimpleNamespace(execute=self.query))
        self.registry = SimpleNamespace(get=AsyncMock())
        self.instances = SimpleNamespace(require_controller=lambda: None)
        self.hub = SimpleNamespace(sessions={'pc': SimpleNamespace(caps={'exec': True}, features={'fs.transfer'})})
        self.servers_enabled = lambda: True
        self.spawn = asyncio.create_task
        self._log = AsyncMock()
        self.transfers = Transfers(self)
        self.target = dict(service=self, owner=76, serverId='pc', online=True, name='PC', cwd='/remote', platform='linux')
        self.ctx = ToolRuntimeContext(source='web', conversation_uuid='conv', session_uuid='session', chat_id=42,
                                      turn_uuid='turn', run_root_turn_uuid='root')
        for name in ('Read', 'Edit', 'EditBatch', 'Write', 'Bash'):
            async def handler(args, name=name):
                return await device.execute_device_tool(name, args, self.ctx, self.target)
            self.host.tools.add(name, name, {}, handler)

    async def call(self, name, **args):
        return await self.host.tools.dispatch_outcome(name, json.dumps(args), context=self.ctx)

    async def query(self, sql, args):
        row = None
        if 'SELECT owner_chat_id' in sql and args == ('conv', 42):
            row = {'owner_chat_id': 76}
        if 'SELECT title' in sql:
            row = {'title': 'task'}
        return SimpleNamespace(fetchone=AsyncMock(return_value=row), close=AsyncMock())

    async def stat_file(self, owner, sid, path):
        assert (owner, sid) == (76, 'pc')
        if path not in self.files:
            raise InstanceError('not_found')
        return dict(type='file', size=len(self.files[path]))

    async def read_file(self, owner, sid, path, offset, limit):
        info = await self.stat_file(owner, sid, path)
        data = self.files[path][offset:offset + limit]
        return dict(info, offset=offset, read=len(data), data=data, eof=offset + len(data) == info['size'])

    async def write_file(self, owner, sid, path, chunks, **options):
        assert (owner, sid, options['source']) == (76, 'pc', 'ai')
        assert options['no_replace'] == (path not in self.files)
        self.writes.append(path)
        self.files[path] = b''.join([piece async for piece in chunks])
        return dict(ok=True, size=len(self.files[path]))

    async def edit_file(self, owner, sid, path, edits, **options):
        assert (owner, sid, options['source']) == (76, 'pc', 'ai')
        self.writes.append(edits)
        for edit in edits:
            self.files[path] = self.files[path].replace(edit['old'].encode(), edit['new'].encode(), -1 if edit['replaceAll'] else 1)
        return dict(ok=True)

    async def _call_newer(self, owner, sid, feature, method, params, **kw):
        assert (feature, method) == ('fs.transfer', 'fs.hash')
        data = self.files[params['path']]
        return dict(size=len(data), sha256=hashlib.sha256(data).hexdigest())

    async def exec(self, owner, sid, command, **kw):
        self.commands.append((command, kw))
        assert (owner, sid, kw['source'], kw['ssh_fallback']) == (76, 'pc', 'ai', False)
        self.files[kw['cwd'] + '/result.txt'] = b'file'
        return dict(ok=True, exitCode=0, stdout='stdout', stderr='stderr', shell='/bin/bash')


def setup_node(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(device.desktop_user, 'user_info', AsyncMock(return_value=None))
    monkeypatch.setattr(device.desktop_user, 'user_exec', AsyncMock())
    return Node(tmp_path)


def field(content, name):
    return next(line.split(': ', 1)[1] for line in content.splitlines() if line.startswith(name + ': '))


async def test_device_mixed_read_cache_and_explicit_controller_files(tmp_path, monkeypatch):
    node = setup_node(tmp_path, monkeypatch)
    (tmp_path / 'file.txt').write_text('never use this')
    node.files['/remote/file.txt'] = b'a\nb\nc'
    image = io.BytesIO()
    Image.new('RGB', (4, 3)).save(image, format='PNG')
    node.files['/remote/sample.png'] = image.getvalue()
    attachment = tmp_path / 'data/media/inbound/web/uploads/conv/attachment/photo.txt'
    attachment.parent.mkdir(parents=True)
    attachment.write_text('from the attachment')
    args = {'reads': [{'path': 'file.txt', 'offset': 1, 'limit': 1}, {'path': 'sample.png'}, {'path': str(attachment)}]}
    read = await node.call('Read', **args)
    assert '2\tb' in read.content and 'offset=2' in read.content
    assert 'never use' not in read.content and 'from the attachment' in read.content
    assert read.images[0]['type'] == 'text' and Path(read.images[1]['path']).read_bytes() == image.getvalue()
    again = await node.call('Read', **args)
    assert 'deduped="true"' in again.content and len(again.images) == 2
    assert '2\tb' in (await node.call('Read', **args, force=True)).content
    assert 'attachment_access_denied' in (await node.call('Write', path=str(attachment), content='no')).content
    out = await node.call('Write', path='workspace/artifacts/p.txt', content='controller')
    assert 'status: success' in out.content and not node.writes
    assert (node.host.workspace_dir / 'artifacts/p.txt').read_text() == 'controller'
    (node.host.workspace_dir / 'artifacts/link').symlink_to(tmp_path)
    bad = await node.call('Write', path='workspace/artifacts/link/file.txt', content='replaced')
    assert 'invalid_controller_path' in bad.content and (tmp_path / 'file.txt').read_text() == 'never use this'


async def test_device_editor_snapshot_backup_crlf_diff_and_conflicts(tmp_path, monkeypatch):
    node = setup_node(tmp_path, monkeypatch)
    path = '/remote/a.txt'
    created = await node.call('Write', path='a.txt', content='created')
    assert 'operation: create' in created.content and node.writes == [path]
    node.files[path] = b'alpha\r\nbeta\r\n'
    node.host.config.tools.file_diff_max_chars = 32
    result = await node.call('EditBatch', path='a.txt', edits=[
        {'old_string': 'alpha', 'new_string': 'A\nline'}, {'old_string': 'beta', 'new_string': 'B'}])
    assert 'committed: true' in result.content and 'openbear-edit-' not in result.content
    assert node.files[path] == b'A\r\nline\r\nB\r\n' and len(node.writes) == 2
    assert Path(field(result.content, 'backup_path')).read_bytes() == b'alpha\r\nbeta\r\n'
    assert path in Path(field(result.content, 'diff_path')).read_text()
    conflict = await node.call('EditBatch', path=path, edits=[
        {'old_string': 'line', 'new_string': 'b'}, {'old_string': 'in', 'new_string': 'x'}])
    assert 'overlapping_edits' in conflict.content and 'committed: false' in conflict.content
    assert 'unchanged' in (await node.call('Edit', path=path, old_string='line', new_string='line')).content
    assert len(node.writes) == 2
    result = await node.call('Edit', path=path, old_string='line', new_string='new')
    assert 'operation: edit' in result.content and node.files[path] == b'A\r\nnew\r\nB\r\n'


async def test_device_does_not_replay_after_ambiguous_completion(tmp_path, monkeypatch):
    node = setup_node(tmp_path, monkeypatch)
    source = tmp_path / 'file.txt'
    source.write_text('controller')
    node.files[str(source)] = b'old'
    node.write_file = AsyncMock(side_effect=ConnectionError('private request'))
    result = await node.call('Write', path=str(source), content='new')
    assert result.effect_state == result.status == 'unknown' and 'private request' not in result.content
    assert node.write_file.await_count == 1 and source.read_text() == 'controller' and not node.commands
    node.exec = AsyncMock(return_value={'error': 'node_connection_lost', 'effectState': 'unknown'})
    result = await node.call('Bash', command='build')
    assert result.status == 'unknown' and node.exec.await_count == 1 and not node.exec.call_args.kwargs['ssh_fallback']
    node.hub.sessions.clear()
    refused = await node.call('Write', path=str(source), content='new')
    assert 'node_offline' in refused.content and node.write_file.await_count == 1


async def test_device_authority_gates_before_rpc(tmp_path, monkeypatch):
    node = setup_node(tmp_path, monkeypatch)
    node.ctx.task_uuid = 'child'
    assert 'main_controller_only' in (await node.call('Bash', command='test')).content
    node.ctx.task_uuid, node.ctx.source = '', 'cron'
    assert 'automatic_mutation_forbidden' in (await node.call('Write', path='a', content='no')).content
    node.ctx.source, node.target['owner'] = 'web', 79
    assert 'owner_required' in (await node.call('Read', path='a')).content
    assert not node.writes and not node.commands
    device.desktop_user.user_info.assert_not_awaited()


async def test_device_shell_user_identity_and_masked_spool(tmp_path, monkeypatch):
    node = setup_node(tmp_path, monkeypatch)
    node.target.update(platform='windows', cwd='')
    device.desktop_user.user_info.return_value = {'home': 'C:\\Users\\Ada'}
    device.desktop_user.user_exec.return_value = dict(ok=True, exitCode=0, stdout='sample-token', shell='powershell')
    client = SimpleNamespace(tool_call=AsyncMock(return_value={'ok': True, 'item': {'kv': [{'value': 'sample-token'}]}}), close=AsyncMock())
    monkeypatch.setattr('app.memory.builtin.BuiltinMemoryClient', MagicMock(return_value=client))
    result = await node.call('Bash', command='echo $env:KEY', secrets={'KEY': 'example'}, timeout=900, cwd='Desk\\sub')
    call = device.desktop_user.user_exec.call_args
    assert call.kwargs['cwd'] == 'C:/Users/Ada/Desk/sub' and call.kwargs['timeout'] == 600
    assert call.kwargs['origin']['turnUuid'] == 'root' and call.kwargs['env'] == {'KEY': 'sample-token'}
    assert 'sample-token' not in call.args[1] and 'sample-token' not in result.content
    assert Path(field(result.content, 'output_path')).read_text() == '[凭据:KEY]'
    assert 'powershell' in result.content and not node.commands
    device.desktop_user.user_info.side_effect = InstanceError('desktop_session_changed')
    denied = await node.call('Bash', command='echo 2')
    assert 'desktop_session_changed' in denied.content and not node.commands
    assert device.desktop_user.user_exec.await_count == 1


async def test_device_headless_system_identity_is_only_selected_by_trusted_target(tmp_path, monkeypatch):
    node = setup_node(tmp_path, monkeypatch)
    device.desktop_user.user_info.side_effect = InstanceError('desktop_no_active_session')
    node.target['asSystem'] = True
    for name, args in [('Write', dict(path='hello', content='text')), ('Read', dict(path='hello')), ('Bash', dict(command='build'))]:
        result = await node.call(name, **args)
        assert '节点系统身份' in result.content and 'legacy node' not in result.content
    assert len(node.commands) == 1 and not node.commands[0][1]['ssh_fallback']
    device.desktop_user.user_info.assert_not_awaited()
    device.desktop_user.user_exec.assert_not_awaited()
    for value in (False, 'true', 1):
        node.target['asSystem'] = value
        refused = await node.call('Bash', command='untrusted', asSystem=True)
        assert 'desktop_no_active_session' in refused.content and len(node.commands) == 1


async def test_device_login_refusal_cannot_become_privileged_file_rpc(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    node = Node(tmp_path)
    node.target['cwd'] = ''
    node.files['/home/ada/project'] = b'old'
    info = dict(username='ada', session='session1', kind='x11', locked=False,
                home='/home/ada', desktop='/home/ada/Desktop', downloads='/home/ada/Downloads')
    node._node_call = AsyncMock(side_effect=[info, dict(exitCode=1, stdout='', stderr='', shell='/bin/bash',
                                                       timedOut=False, truncated=False, durationMs=1)])
    node.read_file = AsyncMock()
    denied = await node.call('Write', path='project', content='changed')
    assert 'desktop_permission_denied' in denied.content and not node.commands and not node.writes
    assert node._node_call.call_args.args[2] == 'desktop.userExec'
    node.read_file.assert_not_awaited()
    node._node_call.side_effect = [dict(info, session='changed')]
    denied = await node.call('Bash', command='build')
    assert 'desktop_session_changed' in denied.content and not node.commands


async def test_device_outputs_verified_and_registered(tmp_path, monkeypatch):
    node = setup_node(tmp_path, monkeypatch)
    mock_capture = MagicMock()
    mock_capture.return_value.flush = AsyncMock()
    monkeypatch.setattr('app.servers.transfers.Capture', mock_capture)
    node.files['/remote/build/result.txt'] = b'prev'
    node.files['/remote/build/input.txt'] = b'unchanged'
    result = await node.call('Bash', command='build', cwd='build', outputFiles=['result.txt', 'input.txt'])
    assert 'status: ok' in result.content and 'input.txt: unchanged' in result.content
    saved = Path(field(result.content, 'outputFiles').split(' -> ')[1])
    assert saved.read_bytes() == b'file' and len(node.transfers.jobs) == 1
    assert saved.is_relative_to('workspace/artifacts/sessions/conv/outputs')
    mock_capture.return_value.add.assert_called_once_with(saved.resolve(), 'download', sha=hashlib.sha256(b'file').hexdigest())
    assert mock_capture.call_args.args[2:] == ('conv', 'root')
    assert len(node.commands) == 1 and node.commands[0][1]['cwd'] == '/remote/build'
    assert 'file' in (await node.call('Read', path=str(saved))).content
