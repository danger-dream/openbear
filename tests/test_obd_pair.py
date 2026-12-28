"""Owner-only OBd pairing, using the isolated Servers HTTP fixture and fresh test keys."""
import asyncio
import base64
import hashlib
import json
import secrets

import aiohttp
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from app.webhooks.repository import many, one
from tests.test_servers import api, base_env, env, shipped  # noqa: F401

ROOT = '/api/servers/obd-pair/'


def b64(value):
    return base64.b64encode(value).decode()


async def proof(e, key, node='obd-pending'):
    nonce = secrets.token_hex(32)
    begin = await api(e, 'POST', ROOT + 'begin', {'nonce': nonce})
    challenge = begin['challenge']
    controller = base64.b64decode(begin['controllerKey'])
    Ed25519PublicKey.from_public_bytes(controller).verify(base64.b64decode(begin['signature']),
                                                       f'openbear-obd-v1/controller\n{nonce}\n{challenge}'.encode())
    text = f'openbear-obd-v1/node\n{challenge}\n{hashlib.sha256(controller).hexdigest()}\n{node}'
    result = {'nodeId': node, 'challenge': challenge, 'signature': b64(key.sign(text.encode()))}
    if node == 'obd-pending':
        result.update(publicKey=b64(key.public_key().public_bytes_raw()), version='fixture', protocol=1,
                      info={'hostname': 'pair-test', 'machineId': 'same-cloned-machine-id'})
    return result


async def test_obd_pair_once_recovery_and_reuse(env):
    e = env
    async with aiohttp.ClientSession() as anonymous:
        async with anonymous.post(e.app.make_url(ROOT + 'begin'), headers=e.origin, json={'nonce': secrets.token_hex(32)}) as response:
            assert response.status == 401
    mesh_before = await many(e.db.conn, 'SELECT * FROM mesh_network')
    key = Ed25519PrivateKey.generate()
    make = await proof(e, key)
    again = await proof(e, key)
    a, b = await asyncio.gather(*(api(e, 'POST', ROOT + 'finish', body) for body in (make, again)))
    assert a['serverId'] == b['serverId'] == a['nodeId'] and a['name'] == 'pair-test'
    assert not a['reused'] and not a['joinPending'] and 'code' not in a and 'publicKey' not in a
    assert (await api(e, 'POST', ROOT + 'finish', make, 409))['error'] == 'obd_challenge_expired'
    assert not await many(e.db.conn, 'SELECT * FROM server_registration_codes')
    assert await many(e.db.conn, 'SELECT * FROM mesh_network') == mesh_before
    sid = a['serverId']
    before = await one(e.db.conn, 'SELECT * FROM server_nodes WHERE server_id=?', (sid,))
    known = await api(e, 'POST', ROOT + 'finish', await proof(e, key, sid))
    assert known['reused'] and known['serverId'] == sid
    wrong = await proof(e, Ed25519PrivateKey.generate(), sid)
    assert (await api(e, 'POST', ROOT + 'finish', wrong, 409))['error'] == 'obd_identity_conflict'
    unknown = await proof(e, key, 'not-enrolled')
    assert (await api(e, 'POST', ROOT + 'finish', unknown, 409))['error'] == 'obd_unknown_node'
    assert await many(e.db.conn, 'SELECT * FROM server_nodes') == [before]


async def test_obd_pair_takeover_keeps_on_disk_id(env):
    e = env
    first = await api(e, 'POST', ROOT + 'finish', await proof(e, Ed25519PrivateKey.generate()))
    key = Ed25519PrivateKey.generate()
    clone = await api(e, 'POST', ROOT + 'finish', await proof(e, key))
    assert clone['joinPending'] and clone['serverId'] != first['serverId']
    await api(e, 'POST', f"/api/servers/{clone['serverId']}/join", {'action': 'takeover'})
    known = await api(e, 'POST', ROOT + 'finish', await proof(e, key, clone['nodeId']))
    assert known['reused'] and known['serverId'] == first['serverId'] and known['nodeId'] == clone['nodeId']
    assert not known['joinPending']
    row = await one(e.db.conn, 'SELECT info_json FROM server_nodes WHERE server_id=?', (first['serverId'],))
    assert json.loads(row['info_json'])['nodeId'] == clone['nodeId']
