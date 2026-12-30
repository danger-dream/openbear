"""OBd reports and explicit preparation through the already enrolled node.

One last-reported installation per server. The report and its intent share the
node row so removing the node removes them too. A receipt from the node means
staged, never running: only an authenticated client report changes version/build.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import secrets
import time

from app.instances.contracts import InstanceError
from app.runtime.work_device import owner_allowed, registration_stamp
from app.servers.hub import MAX_MESSAGE
from app.servers.node_removal import registration
from app.update.client import digest, valid_build, valid_version
from app.webhooks.repository import one

log = logging.getLogger(__name__)
FEATURE = 'client.core'
REPORT = {'serverId', 'enrolledAtMs', 'installId', 'version', 'sha256', 'runtime', 'runtimeHash', 'dev', 'pending'}
UPDATABLE = {'available', 'mismatch'}
MAX_REPORT_AGE = 7 * 24 * 3600 * 1000


def _now():
    return int(time.time() * 1000)


def _valid(data):
    return (set(data) - {'blockedSha256', 'devKeyId', 'trial'} == REPORT and valid_build(data) and type(data['dev']) is bool
            and ('devKeyId' not in data or data['dev'] and digest(data['devKeyId']))
            and ('trial' not in data or type(data['trial']) is bool)
            and ('blockedSha256' not in data or digest(data['blockedSha256']))
            and isinstance(data['serverId'], str) and re.fullmatch(r'[A-Za-z0-9_-]{1,128}', data['serverId'])
            and type(data['enrolledAtMs']) is int and 0 < data['enrolledAtMs'] < 2**53
            and isinstance(data['installId'], str) and re.fullmatch('[0-9a-f]{32}', data['installId'])
            and (data['pending'] == '' or valid_version(data['pending'])))


def _ticket(client, target):
    # The UI must not accidentally act on a different installation after a
    # refresh/re-pair. Do not publish the marker's installId or accept a URL.
    material = (client['owner'], client['serverId'], client['registration'], client['installId'], client['dev'],
                client['version'], client['sha256'], target.get('version'), target.get('sha256'))
    return hashlib.sha256(json.dumps(material).encode()).hexdigest()


def _associated(node, stored):
    client = stored.get('client')
    if (client and not stored.get('joinPending') and not stored.get('uninstallPending')
            and client.get('owner') == node['owner'] and client.get('serverId') == node['server_id']
            and client.get('enrolledAtMs') == node['enrolled_ms']
            and client.get('registration') == registration_stamp(registration(node))):
        return client
    return None


async def _row(conn, owner, sid):
    row = await one(conn, 'SELECT * FROM server_nodes WHERE owner=? AND server_id=?', (owner, sid))
    if not row:
        raise InstanceError('node_not_enrolled', 404)
    return row, json.loads(row['info_json'])


async def _save(conn, row, client):
    await conn.execute("UPDATE server_nodes SET info_json=json_set(info_json,'$.client',json(?)) WHERE server_id=? AND owner=?",
                       (json.dumps(client, separators=(',', ':')), row['server_id'], row['owner']))


class ClientManagement:
    def __init__(self, service):
        self.service = service
        self.updates = service.client_updates
        self._active = set()
        self._slots = asyncio.Semaphore(3)

    def _require(self, owner):
        self.service.instances.require_controller()
        if not self.service.servers_enabled():
            raise InstanceError('feature_disabled', 409)
        if not owner_allowed(self.service.host, owner):
            raise InstanceError('owner_required', 403)

    async def report(self, owner, data):
        self._require(owner)
        if not _valid(data):
            raise InstanceError('invalid_client_report')
        sid = data['serverId']
        await self.service.registry.get(owner, sid)
        async with self.service.db.write_transaction(label='client-report') as conn:
            row, stored = await _row(conn, owner, sid)
            if (row['enrolled_ms'] != data['enrolledAtMs'] or stored.get('joinPending')
                    or stored.get('uninstallPending') or sid in self.service.removals.active):
                raise InstanceError('client_association_changed', 409)
            client = dict(data, owner=owner, registration=registration_stamp(registration(row)), reportedAtMs=_now())
            previous = _associated(row, stored) or {}
            # A regular heartbeat from the still-running version does not undo
            # the node's receipt. A new install, activation or channel change does.
            intent = previous.get('intent')
            if (intent and not data['pending'] and not data.get('trial') and previous.get('devKeyId') == data.get('devKeyId')
                    and all(previous.get(k) == data[k] for k in REPORT - {'pending'})):
                # The ticket also pins the full digest for pre-upgrade intents.
                # Do not compare just the version, or today's (possibly newer) offer.
                rejected = data.get('blockedSha256')
                if not rejected or _ticket(client, {'version': intent['version'], 'sha256': rejected}) != intent['ticket']:
                    client['intent'] = intent
            await _save(conn, row, client)
        self.resume(owner, sid, client)
        return {'ok': True}

    def _blocked(self, node, stored):
        sid = node['server_id']
        client = stored['client']
        if client.get('trial'):
            return 'client_trial'
        if _now() - client.get('reportedAtMs', 0) > MAX_REPORT_AGE:
            return 'client_report_stale'
        if sid in self.service.removals.active:
            return 'node_removal_active'
        session = self.service.hub.sessions.get(sid)
        if session and session.registration != registration(node):
            return 'client_association_changed'
        caps = session.caps if session else stored.get('caps') or {}
        features = session.features if session else stored.get('features') or []
        if caps.get('exec') is not True:
            return 'capability_disabled'
        if FEATURE not in features or session and session.incompatible:
            return 'node_update_required'
        return ''

    def view(self, node, stored):
        if not self.service.servers_enabled() or not (client := _associated(node, stored)):
            return None
        offer = self.updates.offer(client)
        target = offer['target'] or {}
        intent = client.get('intent') or {}
        blocked = self._blocked(node, stored)
        phase = 'trial' if client.get('trial') else 'pending' if client['pending'] else intent.get('phase', '')
        if offer.get('pendingWithdrawn') or phase == 'staged' and intent.get('version') in self.updates.state().get('withdrawn', []):
            blocked, phase = 'client_withdrawn', 'withdrawn'
        ticket = _ticket(client, target)
        if offer['state'] in UPDATABLE and target['sha256'] == client.get('blockedSha256'):
            blocked = 'client_core_blocked'
            if not phase:
                phase = 'failed'
        if phase == 'queued' and (intent['ticket'] != ticket or offer['state'] not in UPDATABLE):
            phase = 'failed'
            intent = dict(intent, error='client_target_changed')
        can_prepare = not blocked and phase not in ('queued', 'staged', 'pending') and offer['state'] in UPDATABLE
        return {'version': client['version'], 'build': client['sha256'][:12], 'reportedAtMs': client['reportedAtMs'],
                'dev': client['dev'], 'state': offer['state'], 'target': target.get('version', ''),
                'targetBuild': target.get('sha256', '')[:12], 'phase': phase,
                'pending': client['pending'] or (intent.get('version', '') if phase == 'staged' else ''),
                'requested': intent.get('version', ''), 'error': intent.get('error') or blocked,
                'canPrepare': can_prepare, **({'ticket': ticket} if can_prepare else {})}

    async def check(self, owner):
        self._require(owner)
        state = await self.updates.check()
        return {'ok': True, 'error': state['error'], 'checkedAtMs': state['checkedAtMs']}

    async def tool(self, owner, params):
        self._require(owner)
        if (set(params) - {'serverId', 'serverIds', 'all', 'check'} or type(params.get('check', False)) is not bool
                or len(set(params) & {'serverId', 'serverIds', 'all'}) != 1):
            raise InstanceError('invalid_targets')
        result = await self.check(owner) if params.get('check') else {'ok': True}
        rows = await self.service._nodes(owner)
        if params.get('all') is True:
            ids = [sid for sid, node in rows.items() if _associated(node, json.loads(node['info_json']))]
        else:
            ids = [params['serverId']] if 'serverId' in params else params.get('serverIds')
            if not isinstance(ids, list) or not ids or not all(isinstance(sid, str) and sid in rows for sid in ids):
                raise InstanceError('invalid_targets')
        if len(ids) > 50:
            raise InstanceError('too_many_targets')
        items, devices = [], []
        for sid in dict.fromkeys(ids):
            node = rows[sid]
            view = self.view(node, json.loads(node['info_json']))
            if not view:
                items.append({'serverId': sid, 'ok': False, 'error': 'client_not_associated'})
                continue
            ticket = view.pop('ticket', '')
            if ticket and not params.get('check'):
                devices.append({'serverId': sid, 'ticket': ticket})
            else:
                skipped = not params.get('check') and view['phase'] not in ('queued', 'staged', 'pending', 'trial')
                if skipped and not view['phase']:
                    view['phase'] = 'skipped'
                    if view['state'] == 'runtime':
                        view['error'] = 'client_runtime_mismatch'
                items.append({'serverId': sid, 'ok': not skipped or (not view['error'] and view['state'] in {'current', 'ahead'}), **view})
        if devices:
            items.extend((await self.prepare(owner, devices))['items'])
        return {**result, 'items': items}

    async def prepare(self, owner, devices):
        self._require(owner)
        if (not isinstance(devices, list) or not 1 <= len(devices) <= 50
                or not all(isinstance(d, dict) and set(d) == {'serverId', 'ticket'} and digest(d['ticket'])
                           and isinstance(d['serverId'], str) and 0 < len(d['serverId']) <= 128 for d in devices)
                or len({d['serverId'] for d in devices}) != len(devices)):
            raise InstanceError('invalid_targets')
        results = await asyncio.gather(*(self._request(owner, d['serverId'], d['ticket']) for d in devices))
        return {'ok': True, 'items': results}

    async def _request(self, owner, sid, ticket):
        try:
            async with self.service.db.write_transaction(label='client-prepare') as conn:
                row, stored = await _row(conn, owner, sid)
                view = self.view(row, stored)
                if not view:
                    raise InstanceError('client_not_associated', 409)
                if not view['canPrepare'] or ticket != view.get('ticket'):
                    raise InstanceError(view['error'] or 'client_target_changed', 409)
                client = stored['client']
                client['intent'] = {'id': secrets.token_hex(16), 'ticket': ticket, 'version': view['target'],
                                    'phase': 'queued', 'atMs': _now()}
                await _save(conn, row, client)
            # Durable before sending. A slow download or a large batch continues
            # past this request. The next listing shows each eventual receipt.
            task = self.service.spawn(self._dispatch(owner, sid, client['intent']))
            done, _ = await asyncio.wait({task}, timeout=15)
            result = task.result() if done else {'serverId': sid, 'ok': True, 'phase': 'queued', 'requested': view['target']}
            return {'version': client['version'], **result}
        except InstanceError as exc:
            return {'serverId': sid, 'ok': False, 'error': exc.error}

    def resume(self, owner, sid, client):
        intent = (client or {}).get('intent') or {}
        if (intent.get('phase') == 'queued' and intent['id'] not in self._active
                and self.service.servers_enabled() and sid in self.service.hub.sessions):
            self.service.spawn(self._dispatch(owner, sid, intent))

    def _validate(self, owner, row, stored, intent, session):
        self._require(owner)
        client = _associated(row, stored)
        if not client or client.get('intent') != intent or client['pending']:
            raise InstanceError('client_association_changed', 409)
        sid = row['server_id']
        if self.service.hub.sessions.get(sid) is not session or not session.greeted:
            raise InstanceError('node_offline', 409)
        if blocked := self._blocked(row, stored):
            raise InstanceError(blocked, 409)
        if sid in self.service.node_updates or self.service._desktop_busy(sid, session):
            raise InstanceError('desktop_busy', 409)
        offer = self.updates.offer(client)
        if offer['state'] not in UPDATABLE or _ticket(client, offer['target']) != intent['ticket']:
            raise InstanceError('client_target_changed', 409)
        if offer['target']['sha256'] == client.get('blockedSha256'):
            raise InstanceError('client_core_blocked', 409)
        return client, offer['target']

    async def _send(self, owner, sid, intent, session):
        from app.servers.desktop_user import user_info
        row, stored = await _row(self.service.db.conn, owner, sid)
        client, target = self._validate(owner, row, stored, intent, session)
        payload = await self.updates.envelope(target['sha256'])
        if self.service.hub.sessions.get(sid) is not session:
            raise InstanceError('node_offline', 409)
        user = await user_info({'service': self.service, 'owner': owner, 'serverId': sid})
        if not user:
            raise InstanceError('node_update_required', 409)
        params = {k: client[k] for k in ('serverId', 'enrolledAtMs', 'installId')}
        params.update(payload, session=user['session'])
        if len(json.dumps(params, separators=(',', ':'))) + 256 > min(MAX_MESSAGE, 12 << 20):
            raise InstanceError('client_core_too_large', 413)

        def guard(node):
            # Re-read after the download *and* user lookup, with no await between
            # the last authorization check and NodeHub pinning the live session.
            self._validate(owner, node, json.loads(node['info_json']), intent, session)

        reply = await self.service._node_call(owner, sid, 'desktop.clientCore', params, timeout=90, guard=guard)
        if reply.get('prepared') is not True or any(reply.get(k) != target[k] for k in ('version', 'sha256')):
            raise InstanceError('invalid_client_receipt', 502)

    async def _dispatch(self, owner, sid, intent):
        queued = {'serverId': sid, 'ok': True, 'phase': 'queued', 'requested': intent['version']}
        if intent['id'] in self._active:
            return queued
        self._active.add(intent['id'])
        try:
            async with self._slots:
                session = self.service.hub.sessions.get(sid)
                if not session or not session.greeted:
                    return queued
                error = ''
                try:
                    await self._send(owner, sid, intent, session)
                except InstanceError as exc:
                    if exc.error == 'node_offline':
                        # A fresh hello may have arrived while this attempt held
                        # the active slot; it must not miss its only wake-up.
                        latest = self.service.hub.sessions.get(sid)
                        if latest and latest is not session and latest.greeted:
                            self.service.spawn(self._dispatch(owner, sid, intent))
                        return queued
                    error = exc.error
                async with self.service.db.write_transaction(label='client-receipt') as conn:
                    node, stored = await _row(conn, owner, sid)
                    client = _associated(node, stored)
                    if not client or client.get('intent') != intent:
                        raise InstanceError('client_association_changed', 409)
                    phase = 'failed' if error else 'staged'
                    client['intent'] = dict(intent, phase=phase, error=error, atMs=_now())
                    await _save(conn, node, client)
                return {**queued, 'ok': not error, 'phase': phase, 'version': client['version'], 'error': error}
        except InstanceError as exc:
            return {'serverId': sid, 'ok': False, 'error': exc.error}
        except Exception:  # noqa: BLE001 - a background retry must not break node hello or another device
            log.exception('客户端更新准备未确认：%s', sid)
            return {'serverId': sid, 'ok': False, 'error': 'client_prepare_unknown'}
        finally:
            self._active.discard(intent['id'])
