"""One optional development ASAR teaches older launchers how to install full updates."""
from __future__ import annotations

import json

from app import versioning
from app.update import client


def _bridge(selected, requested=None):
    if not selected or not selected.get('local'):
        return None
    try:
        pointer = json.loads(client._read(client.BIN / 'bridge.json', 1024), object_pairs_hook=client._unique)
        new = selected['target']
        sha = pointer['sha256']
        if (pointer['to'] != new['runtimeHash'] or not client.digest(sha)
                or requested is not None and requested != sha):
            return None
        folder = client.BIN / sha
        if client.BIN.is_symlink() or folder.is_symlink():
            return None
        record = {'manifest': client._read(folder / 'manifest.json', client.MAX_MANIFEST).decode(),
                  'signature': client._read(folder / 'manifest.sig', 256).decode('ascii').strip()}
        target = client._verify(record, local=True)
        core = folder / 'core.asar'
        if (sha != target['sha256'] or target['runtimeHash'] == new['runtimeHash']
                or not versioning.newer(new['runtimeVersion'], target['version'])
                or core.is_symlink() or not core.is_file() or core.stat().st_size != target['bytes']):
            return None
        return dict(record, target=target, local=True, notes='启用安装包自动更新。重启后将按本机设置获取新安装包。')
    except (*client._INVALID, OSError):
        return None


def bridge_for(installed, selected):
    if (not installed.get('dev') or 'installer' in installed or not versioning.is_dev(installed['version'])):
        return None
    record = _bridge(selected)
    if record:
        target = record['target']
        if (all(target[k] == installed[k] for k in ('runtime', 'runtimeHash'))
                and versioning.newer(target['version'], installed['version'])):
            return record
    return None


def bridge_record(sha, selected):
    return _bridge(selected, sha)
