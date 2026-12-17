"""A deferred uninstall belongs to one authenticated enrollment, not to a server name."""
import json
import logging
import secrets

from app.instances.contracts import InstanceError
from app.webhooks.repository import one

log = logging.getLogger(__name__)


def registration(row):
    return row['public_key'], row['enrolled_ms']


def forget_removal(stored):
    stored.pop('uninstallPending', None)
    stored.pop('uninstallFailed', None)


class Removals:
    def __init__(self, service):
        self.service = service
        self.active = {}

    def check(self, sid, node, session):
        if sid in self.active:
            expected = self.active[sid]
            if registration(node) != expected or (session and session.registration != expected):
                raise InstanceError('node_registration_changed', 409)

    async def _record(self, owner, sid, expected, pending=None, *, failed=False):
        key, enrolled = expected
        async with self.service.db.write_transaction(label='node-uninstall-state') as conn:
            result = await conn.execute(
                "UPDATE server_nodes SET info_json=json_set(info_json,'$.uninstallPending',?,'$.uninstallFailed',?) "
                "WHERE server_id=? AND owner=? AND public_key=? AND enrolled_ms=?",
                (pending, int(failed), sid, owner, key, enrolled))
            if not result.rowcount:
                raise InstanceError('node_registration_changed', 409)

    async def cancel(self, owner, sid):
        if sid in self.active:
            raise InstanceError('node_removal_active', 409)
        self.active[sid] = None
        try:
            async with self.service.db.write_transaction(label='node-uninstall-cancel') as conn:
                result = await conn.execute(
                    "UPDATE server_nodes SET info_json=json_remove(info_json,'$.uninstallPending') "
                    "WHERE server_id=? AND owner=? AND json_extract(info_json,'$.uninstallPending') IS NOT NULL", (sid, owner))
                if not result.rowcount:
                    raise InstanceError('node_uninstall_not_pending', 409)
            return {'ok': True}
        finally:
            del self.active[sid]

    def connected(self, owner, session, token):
        # The websocket reader must remain free to receive the node's replies.
        if not token or not session or session.server_id in self.active or session.removal_attempt == token:
            return
        session.removal_attempt = token
        self.service.spawn(self._resume(owner, session, token))

    async def _resume(self, owner, session, token):
        try:
            await self.revoke(owner, session.server_id, uninstall=True, resume=(session, token))
        except Exception:
            log.exception('resuming node removal failed for %s', session.server_id)

    async def revoke(self, owner, sid, *, uninstall=False, enrolled=None, resume=None):
        service = self.service
        if sid in self.active:
            raise InstanceError('node_removal_active', 409)
        self.active[sid] = None
        pending = session = None
        stopping = False
        try:
            await service.registry.get(owner, sid)
            row = await one(service.db.conn, 'SELECT * FROM server_nodes WHERE owner=? AND server_id=?', (owner, sid))
            stored = json.loads(row['info_json']) if row else {}
            duplicate = bool(stored.get('joinPending'))
            session = service.hub.sessions.get(sid)
            if resume and (session is not resume[0] or resume[1] != stored.get('uninstallPending') or duplicate):
                return
            if enrolled is not None and (not row or str(row['enrolled_ms']) != enrolled):
                raise InstanceError('node_registration_changed', 409)
            expected = self.active[sid] = registration(row) if row else None
            work = None
            uninstall = uninstall and not duplicate
            if uninstall:
                if not row:
                    raise InstanceError('node_not_enrolled', 404)
                self.check(sid, row, session)
                token = stored.get('uninstallPending') or secrets.token_hex(12)
                if session:
                    session.removal_attempt = token
                stopping = True
                try:
                    work = await service._stop_work(owner, sid)
                    if not session or work['offline'] or service.hub.sessions.get(sid) is not session:
                        raise InstanceError('node_offline', 409)
                    await service.components.before_node_removal(owner, session)
                    await service._node_call(owner, sid, 'uninstall', {}, timeout=60)
                except InstanceError as exc:
                    lost = exc.error in ('node_offline', 'node_connection_lost') or service.hub.sessions.get(sid) is not session
                    if exc.error == 'server_work_stop_failed':
                        lost |= any(x['error'] in ('node_offline', 'node_connection_lost') for x in exc.errors)
                    if not lost:
                        if resume or stored.get('uninstallPending'):
                            await self._record(owner, sid, expected, failed=True)
                        raise
                    await self._record(owner, sid, expected, token)
                    pending = token
                    return {'ok': True, 'uninstalled': False, 'uninstallPending': True, 'work': work,
                            'note': '原节点上线后自动卸载，上线前可取消', 'item': await service.get(owner, sid)}
            async with service.db.write_transaction(label='server-node-revoke') as conn:
                current = await one(conn, 'SELECT * FROM server_nodes WHERE server_id=? AND owner=?', (sid, owner))
                if (registration(current) if current else None) != expected:
                    raise InstanceError('node_registration_changed', 409)
                await conn.execute('DELETE FROM server_nodes WHERE server_id=? AND owner=?', (sid, owner))
                await conn.execute('DELETE FROM server_enrollments WHERE server_id=? AND owner=?', (sid, owner))
            live = service.hub.sessions.get(sid)
            if not live or live.registration == expected:
                await service.hub.disconnect(sid)
            service.spawn(service.mesh.leave(owner, sid))
            return {'ok': True, 'uninstalled': uninstall, **({'work': work} if work else {}),
                    **({'note': '重复登记仅注销，不停止或卸载原机器上的节点和任务'} if duplicate else {}),
                    'item': await service.get(owner, sid)}
        finally:
            if stopping:
                service.bench.resume_server(sid)
            del self.active[sid]
            # A new hello can precede the commit that made the request pending.
            latest = service.hub.sessions.get(sid)
            if pending and latest and latest is not session and latest.greeted:
                self.connected(owner, latest, pending)
