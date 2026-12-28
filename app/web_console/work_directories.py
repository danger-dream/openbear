"""Read one level of directories as the selected work-device identity. No file data on the wire."""
from __future__ import annotations

import asyncio
import os
import posixpath
import re
from itertools import islice

from app.instances.contracts import InstanceError
from app.runtime.work_device import registration_stamp
from app.servers import desktop_user
from app.servers.files import path as device_path

_LIMIT = 500
# fs.list runs as the node service, NOT the desktop login. Use the login's
# pinned RPC instead. These programs are constants: the path only ever goes
# into the structured cwd field, never script text, a glob, or an audit label.
_FIND = '/usr/bin/find . -mindepth 1 -maxdepth 1 -type d -print0'
_FIND_WINDOWS = """$ErrorActionPreference='Stop'
foreach ($d in [IO.Directory]::EnumerateDirectories([Environment]::CurrentDirectory)) {
    [Console]::Write([IO.Path]::GetFileName($d) + [char]0)
}"""
_DRIVES = 'foreach ($d in [Environment]::GetLogicalDrives()) { [Console]::Write($d.Substring(0,2) + [char]0) }'


def _local(path, drives):
    try:
        if drives:
            if hasattr(os, 'listdrives'):
                return [d[:2] for d in os.listdrives()], False
            return [c + ':' for c in 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' if os.path.isdir(c + ':/')], False
        with os.scandir(path) as entries:
            names = (e.name for e in entries if e.is_dir(follow_symlinks=False))
            return list(islice(names, _LIMIT + 1)), False
    except (OSError, ValueError):
        raise InstanceError('directory_unavailable', 409) from None


async def _remote(target, stamp, path, windows):
    service, sid = target['service'], target['serverId']
    session = service.hub.sessions.get(sid)

    def check_session(row=None):
        if not target['online'] or not session or service.hub.sessions.get(sid) is not session:
            raise InstanceError('node_offline', 409)
        if (registration_stamp(session.registration) != stamp
                or row and registration_stamp((row['public_key'], row['enrolled_ms'])) != stamp):
            raise InstanceError('work_device_registration_changed', 409)
        if session.caps.get('exec') is not True:
            raise InstanceError('capability_disabled', 403)

    check_session()
    if target['asSystem']:
        path = path or '/'
        result = await service._node_call(target['owner'], sid, 'fs.list', {'path': path}, timeout=15, guard=check_session)
        check_session()
        entries = result.get('entries')
        if not isinstance(entries, list):
            raise InstanceError('directory_unavailable', 409)
        names = [e.get('name') for e in entries if isinstance(e, dict) and e.get('type') == 'dir']
        return path, names, bool(result.get('truncated'))

    user = await desktop_user.user_info(target)
    if not user:
        raise InstanceError('node_update_required', 409)
    if user['locked']:
        raise InstanceError('desktop_session_locked', 409)
    check_session()
    path = path or device_path(user['home'], target['platform'])
    drives = windows and path == '/'
    command = _DRIVES if drives else _FIND_WINDOWS if windows else _FIND
    result = await desktop_user.user_exec(target, command, cwd='' if drives else path, timeout=12)
    check_session()
    if not result or not result.get('ok'):
        raise InstanceError('directory_unavailable', 409)
    # NUL framing prevents a line break in a name from inventing another entry.
    # Drop the unfinished final record if the node hit its own output limit.
    names = [name.removeprefix('./') for name in result['stdout'].split('\0')[:-1] if windows or name.startswith('./')]
    return path, names, bool(result.get('truncated'))


async def listing(host, service, owner, device, stamp, path, as_system):
    windows = device['platform'] == 'windows'
    if not isinstance(path, str) or not path.isprintable() or type(as_system) is not bool:
        raise InstanceError('invalid_file_path')
    if path and not (windows and path == '/'):
        path = device_path(path, device['platform'])
    if device['serverId']:
        target = {**device, 'service': service, 'owner': owner, 'asSystem': as_system}
        path, names, truncated = await _remote(target, stamp, path, windows)
    else:
        if as_system:
            raise InstanceError('invalid_work_device_as_system')
        path = path or device_path(os.path.abspath(host.workspace_dir), device['platform'])
        names, truncated = await asyncio.to_thread(_local, path, windows and path == '/')
    drives = windows and path == '/'
    parent = None if path == '/' else posixpath.dirname(path)
    if windows and parent and parent.endswith(':'):
        parent = '/' if path == parent + '/' else parent + '/'

    def valid(name):
        if not isinstance(name, str) or not name or not name.isprintable() or name in ('.', '..'):
            return False
        if drives:
            return bool(re.fullmatch('[A-Za-z]:', name))
        return '/' not in name and (not windows or not any(c in name for c in '\\:'))

    directories = sorted(filter(valid, names), key=str.casefold)
    return {'ok': True, 'path': path, 'parent': parent, 'canSelect': not drives,
            'directories': directories[:_LIMIT], 'truncated': truncated or len(directories) > _LIMIT}
