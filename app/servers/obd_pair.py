"""Owner-only OBd pairing. The website never gets a command, a node seed or a
registration code. A pair of signed challenges proves both pinned identities.
"""
import asyncio
import base64
import json
import re
import secrets
import time

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from app.instances.contracts import InstanceError
from app.servers.install import fingerprint
from app.servers.onboarding import digest, now_ms
from app.webhooks.repository import one

PENDING = 'obd-pending'
TTL = 180


def message(role, *fields):
    return ('openbear-obd-v1/' + role + '\n' + '\n'.join(fields)).encode()


def valid_hex(value):
    return isinstance(value, str) and re.fullmatch('[a-f0-9]{64}', value)


class Pairing:
    def __init__(self, service):
        self.service = service
        self.challenges = {}
        self.join_lock = asyncio.Lock()

    def sign(self, role, *fields):
        return base64.b64encode(self.service.identity.sign(message(role, *fields))).decode()

    def begin(self, owner, data):
        if not self.service.servers_enabled():
            raise InstanceError('feature_disabled', 409)
        nonce = data.get('nonce')
        if not valid_hex(nonce) or set(data) != {'nonce'}:
            raise InstanceError('invalid_pair_request')
        now = time.monotonic()
        self.challenges = {k: v for k, v in self.challenges.items() if v > now}
        if len(self.challenges) >= 256:
            raise InstanceError('too_many_attempts', 429)
        challenge = secrets.token_hex(32)
        self.challenges[owner, challenge] = now + TTL
        return {'ok': True, 'challenge': challenge, 'controllerKey': self.service.identity_public,
                'signature': self.sign('controller', nonce, challenge)}

    async def _join(self, owner, proof):
        # Only a fresh key reaches here. Use exactly the node registration path
        # (including protocol checks, duplicate review and notifications). The
        # raw single-use code lives only in this invocation, never in the list
        # of install commands, logs, process arguments or an HTTP response.
        code = 'reg-' + secrets.token_urlsafe(24)
        ident = 'obd-' + secrets.token_hex(12)
        sealed = self.service.instances.vault.seal({'code': ''})
        async with self.service.db.write_transaction(label='obd-registration') as conn:
            await conn.execute('INSERT INTO server_registration_codes(id,owner,name,code_hash,sealed,expires_ms,max_uses,created_ms) '
                               'VALUES(?,?,?,?,?,?,1,?)', (ident, owner, 'OBd', digest(code), sealed, now_ms() + 60000, now_ms()))
        try:
            await self.service.enroll(dict(proof, code=code))
        finally:
            async with self.service.db.write_transaction(label='obd-registration-done') as conn:
                await conn.execute('DELETE FROM server_registration_codes WHERE id=?', (ident,))

    async def _known(self, owner, proof):
        # Look up a staging key *before* issuing a code: retry after a lost
        # response or interrupted local install must not create another server.
        key = proof['publicKey']
        async with self.join_lock:
            sql = 'SELECT * FROM server_nodes WHERE public_key=?'
            row = await one(self.service.db.conn, sql, (key,))
            if not row:
                await self._join(owner, proof)
                row = await one(self.service.db.conn, sql, (key,))
            return row

    async def finish(self, owner, data):
        if not self.service.servers_enabled():
            raise InstanceError('feature_disabled', 409)
        challenge = data.get('challenge')
        if not valid_hex(challenge) or self.challenges.pop((owner, challenge), 0) <= time.monotonic():
            raise InstanceError('obd_challenge_expired', 409)
        signed, node = data.get('signature'), data.get('nodeId')
        if (not isinstance(signed, str) or not isinstance(node, str) or not re.fullmatch('[A-Za-z0-9_-]{1,128}', node)
                or set(data) - {'challenge', 'signature', 'nodeId', 'publicKey', 'info', 'version', 'protocol', 'protocolMin'}):
            raise InstanceError('invalid_pair_request')
        fresh = node == PENDING
        if fresh:
            public = data.get('publicKey')
            if not isinstance(public, str) or not isinstance(data.get('info'), dict):
                raise InstanceError('invalid_pair_request')
        else:
            # As in NodeHub.handle: a takeover keeps the old on-disk nodeId.
            # Never substitute a machine id, a host name or another owner's row.
            row = await one(self.service.db.conn,
                            "SELECT * FROM server_nodes WHERE server_id=? OR json_extract(info_json,'$.nodeId')=? "
                            "ORDER BY server_id=? DESC LIMIT 1", (node, node, node))
            if not row or row['owner'] != owner:
                raise InstanceError('obd_unknown_node', 409)
            public = row['public_key']
        try:
            raw = base64.b64decode(public, validate=True)
            if base64.b64encode(raw).decode() != public:
                raise ValueError()
            key = Ed25519PublicKey.from_public_bytes(raw)
            key.verify(base64.b64decode(signed, validate=True),
                       message('node', challenge, fingerprint(self.service.identity_public), node))
        except (InvalidSignature, ValueError):
            raise InstanceError('obd_identity_conflict', 409) from None
        if fresh:
            # A local interruption must not cancel onboarding between creating
            # the registry record and binding its key. A retry waits on the lock.
            row = await asyncio.shield(self.service.spawn(self._known(owner, data)))
        if not row or row['owner'] != owner:
            raise InstanceError('obd_unknown_node', 409)
        sid, stored = row['server_id'], json.loads(row['info_json'])
        if stored.get('uninstallPending') or sid in self.service.removals.active:
            raise InstanceError('node_removal_active', 409)
        node_id = stored.get('nodeId') or sid
        if not fresh and node_id != node:
            raise InstanceError('obd_identity_conflict', 409)
        item = await self.service.registry.get(owner, sid)
        return {'ok': True, 'serverId': sid, 'name': item['name'], 'nodeId': node_id, 'reused': not fresh,
                'joinPending': bool(stored.get('joinPending')),
                'signature': self.sign('accepted', challenge, signed, node_id, sid)}
