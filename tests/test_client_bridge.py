"""Only the last, explicitly prepared development runtime can bootstrap its updater."""
import base64
import json

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app.instances.contracts import InstanceError
from app.update import client
from tests.test_client_updates import Repo


async def test_bridge_is_bound_to_the_old_runtime_and_a_newer_local_installer(tmp_path, monkeypatch):
    root = tmp_path / 'client' / 'bin'
    monkeypatch.setattr(client, 'BIN', root)
    repo = Repo()
    key = Ed25519PrivateKey.generate()
    source = repo.local('1.0.0-dev.5', key)
    transition = repo.local('1.0.0-dev.6', key, runtimeVersion=source['version'])
    target = repo.local('1.0.0-dev.8', key, runtimeVersion='1.0.0-dev.7', runtimeHash='e' * 64)
    service = client.ClientUpdates(tmp_path / 'check', lambda: False)
    monkeypatch.setattr(service, 'stale', lambda: False)
    query = dict(source, dev='1', runtime=str(source['runtime']))
    assert (await service.update(query))['state'] == 'runtime'
    pointer = root / 'bridge.json'
    pointer.write_text(json.dumps({'sha256': transition['sha256'], 'to': target['runtimeHash']}))
    result = await service.update(query)
    assert result['state'] == 'available' and result['target']['sha256'] == transition['sha256']
    assert base64.b64decode((await service.envelope(transition['sha256']))['core']) == b'core 1.0.0-dev.6'
    assert (await service.update(dict(query, installer='none')))['state'] == 'runtime'
    assert (await service.update(dict(query, version=transition['version'])))['state'] == 'runtime'
    assert (await service.update(dict(query, runtimeHash='f' * 64)))['state'] == 'runtime'
    assert (await service.update(dict(query, dev='0')))['state'] == 'unavailable'
    (root / transition['sha256'] / 'manifest.sig').write_text('invalid')
    assert (await service.update(query))['state'] == 'runtime'
    with pytest.raises(InstanceError):
        await service.envelope(transition['sha256'])
