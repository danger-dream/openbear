"""Owner-scoped work devices for ordinary Web conversations and their folders."""
from __future__ import annotations

import hashlib
import json
import sys
from dataclasses import dataclass
from typing import NamedTuple

from aiohttp import web

from app.db.engine import now_ts
from app.instances.contracts import InstanceError
from app.instances.servers import LOCAL
from app.runtime.work_device import TurnDevice, owner_allowed, registration_stamp
from app.servers.checks import server_region
from app.servers.files import path as device_path
from app.servers.install import platform_of
from app.web_console.conversation_tree import _TEMPORARY_PROPERTIES_ID
from app.web_console.core import _WEB_SESSION_KEY
from app.webhooks.repository import many

_CONTROLLER = {'serverId': '', 'name': '主控', 'online': True,
               'platform': 'windows' if sys.platform == 'win32' else sys.platform}


@dataclass(frozen=True)
class Selection:
    override: dict | None
    selected: dict | None


def _resolve(chain) -> Selection:
    """Nearest first. A legacy folder path is a controller choice *at that level*."""
    initial = None
    for depth, (binding, workspace) in enumerate(chain):
        if binding and binding['initial']:
            initial = binding
        elif binding:
            return Selection(None if depth else binding, binding)
        if cwd := str(workspace or '').strip():
            return Selection(None, dict(server_id='', cwd=cwd, registration='', as_system=0, initial=0))
    return Selection(initial, initial)


async def _selection(conn, owner, scope, identity, chat_id=None) -> Selection:
    # Resolve both the current folder and its ancestors in ONE SQLite snapshot.
    # A real root never inherits the virtual temporary group's preferences.
    rows = await many(conn, '''
        WITH RECURSIVE chain(scope, uuid, parent, workspace) AS (
          SELECT 'conversation', conversation_uuid, COALESCE(NULLIF(folder_uuid,''),:temporary), ''
          FROM web_conversations WHERE :scope='conversation' AND owner_chat_id=:owner
            AND conversation_uuid=:id AND (:chat IS NULL OR internal_chat_id=:chat)
            AND assistant=0 AND origin_kind IN ('','user')
          UNION SELECT 'start', '', :id, '' WHERE :scope='folder'
          UNION SELECT 'folder', c.parent, f.parent_uuid, f.workspace_dir
            FROM chain c LEFT JOIN web_conversation_folders f
            ON f.owner_chat_id=:owner AND f.folder_uuid=c.parent WHERE c.parent<>''
        )
        SELECT c.*, w.server_id, w.cwd, w.registration, w.initial, w.as_system FROM chain c
          LEFT JOIN web_work_devices w ON w.owner_chat_id=:owner AND w.scope=c.scope AND w.scope_uuid=c.uuid
          WHERE c.scope<>'start'
    ''', {'scope': scope, 'owner': owner, 'id': identity, 'chat': chat_id, 'temporary': _TEMPORARY_PROPERTIES_ID})
    by_id = {(r['scope'], r['uuid']): r for r in rows}
    key = (scope, identity)
    current = by_id.get(key)
    if not current or (scope == 'folder' and current['parent'] is None and identity != _TEMPORARY_PROPERTIES_ID):
        raise InstanceError(f'{scope}_not_found', 404)
    chain = []
    while key[1]:
        row = by_id.pop(key, None)
        if not row or (row['parent'] is None and row['uuid'] != _TEMPORARY_PROPERTIES_ID):
            raise InstanceError('work_device_invalid_folder_chain', 409)
        chain.append((row if row['server_id'] is not None else None, row['workspace']))
        key = ('folder', row['parent'])
    return _resolve(chain)


def _authorize(host, owner):
    if getattr(host.config.managed, 'enabled', False):
        raise InstanceError('controller_only', 403)
    if not owner_allowed(host, owner):
        raise InstanceError('owner_required', 403)
    service = getattr(host, 'servers', None)
    if service:
        service.instances.require_controller()
    return service


async def _nodes(conn, service, owner, sid=None):
    """Only paired remote nodes, not SSH-only hosts, the controller alias or names."""
    if not service or not service.servers_enabled():
        return {}
    rows = await many(conn, '''
        SELECT n.server_id, n.public_key, n.enrolled_ms, json_extract(s.public_json,'$.name') AS name,
               json_extract(n.info_json,'$.info.platform') AS platform,
               json_extract(p.profile_json,'$.region') AS region, json_extract(n.info_json,'$.geo.country') AS country
        FROM server_nodes n JOIN instance_servers s ON s.id=n.server_id AND s.owner=n.owner
        LEFT JOIN server_profiles p ON p.server_id=n.server_id AND p.owner=n.owner
        WHERE n.owner=? AND n.server_id NOT IN ('',?) AND (? IS NULL OR n.server_id=?)
        ORDER BY s.created_ms, s.id
    ''', (owner, LOCAL, sid, sid))
    nodes = {}
    for row in rows:
        key = row['server_id']
        registration = (row['public_key'], row['enrolled_ms'])
        session = service.hub.sessions.get(key)
        online = bool(session and session.registration == registration)
        info = getattr(session, 'info', None) if online else None
        public = {'serverId': key, 'name': row['name'] or key, 'online': online,
                  'platform': platform_of(info or row), 'enrolledAtMs': row['enrolled_ms']}
        region = server_region(row, {'geo': {'country': row['country']}})
        if region:
            public['region'] = region
        nodes[key] = (public, registration_stamp(registration))
    return nodes


def _override(row):
    value = {'serverId': row['server_id'], 'cwd': row['cwd']}
    if row['server_id']:
        # System identity belongs to this exact binding, never a separate
        # inherited preference that could follow a change of device.
        value['asSystem'] = row['as_system'] == 1 and not row['initial']
    return value


def _effective(selection, nodes):
    row = selection.selected
    if not row:
        return {**_CONTROLLER, 'cwd': ''}  # No configured cwd: use the process default, not the artifacts root.
    sid = row['server_id']
    public = _CONTROLLER
    if sid:
        public, stamp = nodes.get(sid, (None, ''))
        if not public or stamp != row['registration']:
            public = {'serverId': sid, 'name': '设备不可用', 'online': False, 'platform': ''}
    return {**public, **_override(row)}


def _public(host, selection, nodes):
    return {
        'configured': bool(selection.selected),
        'canBrowseDirectories': bool(getattr(host, 'servers', None) and host.servers.servers_enabled()),
        'override': _override(selection.override) if selection.override else None,
        'effective': _effective(selection, nodes),
        'devices': [_CONTROLLER, *(item for item, _ in nodes.values())],
    }


def prompt_workspace(target):
    # The shared artifact root is never the implicit path of a remote shell.
    return (target['cwd'] or '设备默认目录（调用工具时省略 cwd）') if target else None


async def conversation_workspace(conn, owner, conversation_uuid):
    selection = await _selection(conn, owner, 'conversation', conversation_uuid)
    return prompt_workspace(selection.selected)


async def _tree_bindings(conn, owner, ids):
    rows = await many(conn, '''SELECT * FROM web_work_devices WHERE owner_chat_id=?
        AND (scope='folder' OR scope_uuid IN (SELECT value FROM json_each(?)))''', (owner, json.dumps(ids)))
    return {(r['scope'], r['scope_uuid']): r for r in rows}


def _tree_selection(host, bindings, cid, parent, folders):
    chain = [(bindings.get(('conversation', cid)), '')]
    for fid in reversed(host._tree_folder_path(parent or _TEMPORARY_PROPERTIES_ID, folders)):
        chain.append((bindings.get(('folder', fid)), folders[fid]['workspace_dir']))
    return _resolve(chain)


def _identity(selection):
    row = selection.selected
    return (row['server_id'], row['registration'], bool(row['as_system']), row['cwd']) if row else ('', '', False, '')


async def _device_changes(host, owner, before, after):
    changes = {}
    nodes = None
    for cid, old in before.items():
        new = after[cid]
        previous, target = _identity(old), _identity(new)
        if previous == target:
            continue
        if nodes is None:
            nodes = await _nodes(host.db.conn, getattr(host, 'servers', None), owner)
        changes[cid] = {'before': _effective(old, nodes), 'after': _effective(new, nodes),
                        'identities': (previous, target)}
    return changes


async def tree_device_changes(host, owner, candidates, before, after, destinations, *, edited_folder='', binding=...,
                              legacy_workspace=False):
    """Project the same selection used by freeze, without writing a proposed move."""
    ids = [r['conversation_uuid'] for r in candidates if not r['assistant'] and r['origin_kind'] in ('', 'user')]
    managed = getattr(getattr(host, 'config', None), 'managed', None)
    if not ids or getattr(managed, 'enabled', False):
        return {}, {}
    bindings = await _tree_bindings(host.db.conn, owner, ids)
    old = {cid: _tree_selection(host, bindings, cid, destinations[cid][0], before) for cid in ids}
    key = ('folder', edited_folder)
    if binding is not ...:
        bindings[key] = binding._asdict() if binding else None
    elif legacy_workspace and (saved := bindings.get(key)):
        # Match the legacy editor's DELETE even if the separate device editor
        # left a controller binding different from the stored workspace_dir.
        if not saved['server_id'] and saved['cwd'] != after[edited_folder]['workspace_dir']:
            del bindings[key]
    new = {cid: _tree_selection(host, bindings, cid, destinations[cid][1], after) for cid in ids}
    workspaces = {cid: (prompt_workspace(old[cid].selected), prompt_workspace(new[cid].selected)) for cid in ids}
    return await _device_changes(host, owner, old, new), workspaces


def summarize_changes(changes):
    groups = {}
    count = 0
    for change in changes:
        key = json.dumps([change['before'], change['after']], sort_keys=True)
        group = groups.setdefault(key, {'before': change['before'], 'after': change['after'], 'count': 0})
        group['count'] += change.get('count', 1)
        count += change.get('count', 1)
        if 'conversation' in change:
            group.setdefault('conversations', []).append(change['conversation'])
    return {'deviceChanges': list(groups.values()), 'deviceChangedCount': count}


def folder_device_impact(owner, folder_id, changes, rows, *, standalone=False):
    # A cwd change alone is safe. If any running chat will change machine,
    # registration or execution account, bind approval to the entire device
    # preview, including idle chats, the running subset and both paths.
    by_id = {row['conversation_uuid']: row for row in rows}
    affected = []
    switches = 0
    for cid, change in changes.items():
        previous, target = change['identities']
        running = by_id[cid]['running_now']
        switches += int(running and previous[:3] != target[:3])
        affected.append((cid, running, previous, target, change['before'].get('enrolledAtMs'),
                         change['after'].get('enrolledAtMs')))
    if not switches:
        return summarize_changes(changes.values())

    def with_conversation(cid):
        row = by_id[cid]
        chat = {'conversationUuid': cid, 'title': row['title'] or '', 'running': row['running_now']}
        return {**changes[cid], 'conversation': chat}

    # Put running conversations first, even in folders with many idle chats.
    ordered = sorted(changes, key=lambda cid: not by_id[cid]['running_now'])
    summary = summarize_changes(with_conversation(cid) for cid in ordered)
    version = hashlib.sha256(json.dumps([owner, folder_id, standalone, sorted(affected)]).encode()).hexdigest()
    return {**summary, 'runningDeviceChangeCount': switches, 'deviceChangeVersion': version}


def _enabled(host, owner):
    service = _authorize(host, owner)
    if not service or not service.servers_enabled():
        raise InstanceError('servers_disabled', 403)
    return service


async def folder_settings(host, owner, folder_id, parent_id):
    # Its presence also signals support for atomic property + device saves.
    if folder_id == _TEMPORARY_PROPERTIES_ID or not getattr(host, 'servers', None):
        return {}
    try:
        service = _enabled(host, owner)
    except InstanceError:
        return {}  # The original workspace-only editor is still available.
    conn = host.db.conn
    selection = await _selection(conn, owner, 'folder', folder_id)
    inherited = await _selection(conn, owner, 'folder', parent_id) if parent_id else Selection(None, None)
    nodes = await _nodes(conn, service, owner)
    return {'workDevice': {**_public(host, selection, nodes), 'inherited': _effective(inherited, nodes),
                           'canConfirmRunningDevice': True}}


async def folder_targets(host, conn, owner, folder_id):
    """Capture real selections inside the writer. Do not load prompts or session bodies."""
    if getattr(getattr(getattr(host, 'config', None), 'managed', None), 'enabled', False):
        return [], {}
    folders = {r['folder_uuid']: r for r in await many(conn, '''SELECT folder_uuid, parent_uuid, workspace_dir
        FROM web_conversation_folders WHERE owner_chat_id=?''', (owner,))}
    folders[_TEMPORARY_PROPERTIES_ID] = {'parent_uuid': '', 'workspace_dir': ''}
    ids = {''} if folder_id == _TEMPORARY_PROPERTIES_ID else host._tree_descendants(folder_id, folders)
    rows = [r for r in await host._tree_conversation_rows(owner, folder_ids=ids)
            if not r['assistant'] and r['origin_kind'] in ('', 'user')]
    bindings = await _tree_bindings(conn, owner, [r['conversation_uuid'] for r in rows])
    return rows, {r['conversation_uuid']: _tree_selection(host, bindings, r['conversation_uuid'], r['folder_uuid'], folders)
                  for r in rows}


def require_device_confirmation(impact, confirmed):
    if confirmed == impact.get('deviceChangeVersion'):
        return
    # Older clients render the error field verbatim, ahead of message.
    missing = confirmed is None
    message = ('运行中的会话将从下一轮切换工作设备或账号。请重新保存并确认；旧版客户端请刷新页面或等任务结束后再保存。'
               if missing else '受影响的会话或工作设备已变化，请重新保存并确认。')
    raise web.HTTPConflict(text=json.dumps({'ok': False, 'error': message,
        'code': 'work_device_confirmation_required' if missing else 'work_device_impact_changed',
        **({'impact': impact} if missing else {})}, ensure_ascii=False), content_type='application/json')


async def check_folder_targets(host, conn, owner, folder_id, targets, confirmed, *, standalone=False):
    # Re-resolve the actual writes, including inheritance, temporary defaults
    # and initial device fallbacks. A mismatch rolls back the entire save.
    rows, before = targets
    changes = {}
    if before:
        _, after = await folder_targets(host, conn, owner, folder_id)
        changes = await _device_changes(host, owner, before, after)
        for row in rows:
            cid = row['conversation_uuid']
            if cid in changes:
                row['running_now'] = bool(host._web_starting_turns.get(cid)) or await host._web_conversation_has_active_runtime(row)
    impact = folder_device_impact(owner, folder_id, changes, rows, standalone=standalone)
    require_device_confirmation(impact, confirmed)


async def freeze(host, conversation, chat_id) -> TurnDevice | None:
    if not conversation or conversation.get('assistant') or (conversation.get('origin_kind') or 'user') != 'user':
        return None
    owner = int(conversation['owner_chat_id'])
    selection = await _selection(host.db.conn, owner, 'conversation', conversation['conversation_uuid'], chat_id)
    if not selection.selected:
        return None  # Unconfigured Web conversations keep the original local handlers and cwd.
    sid = selection.selected['server_id']
    if not sid and getattr(host.config.managed, 'enabled', False):
        return None  # Managed instances only support the original workspace editor.
    service = _authorize(host, owner)
    nodes = await _nodes(host.db.conn, service, owner, sid) if sid else {}
    target = {**_effective(selection, nodes), 'owner': owner, 'service': service, 'host': host}
    return TurnDevice(target, selection.selected['registration'])


def matches_expected(device, expected) -> bool:
    """The client can veto a stale target, never supply a target for execution."""
    target = device.target if device else {}
    return (isinstance(expected, dict) and expected.get('serverId') == target.get('serverId', '')
            and expected.get('cwd') == target.get('cwd', '')
            and expected.get('asSystem') is bool(target.get('asSystem'))
            and expected.get('enrolledAtMs') == target.get('enrolledAtMs'))


def _check_enrollment(public, expected):
    if type(expected) is not int or expected <= 0 or expected != public.get('enrolledAtMs'):
        raise InstanceError('work_device_registration_changed', 409)


class Binding(NamedTuple):
    server_id: str
    cwd: str
    registration: str
    initial: int
    as_system: int


def _binding(override, nodes, *, initial=False, creating=False) -> Binding | None:
    if override is None:
        return None
    if not isinstance(override, dict) or set(override) - {'asSystem', 'enrolledAtMs'} != {'serverId', 'cwd'}:
        raise InstanceError('invalid_work_device_override')
    sid, cwd = override['serverId'], override['cwd']
    if not isinstance(sid, str) or not isinstance(cwd, str):
        raise InstanceError('invalid_work_device_override')
    as_system = override.get('asSystem', False)
    if type(as_system) is not bool or (as_system and (not sid or initial)):
        raise InstanceError('invalid_work_device_as_system')
    if sid and sid not in nodes:
        raise InstanceError('work_device_not_found', 404)
    public, stamp = nodes[sid] if sid else (_CONTROLLER, '')
    if initial or (creating and sid) or 'enrolledAtMs' in override:
        _check_enrollment(public, override.get('enrolledAtMs'))
    if cwd:
        cwd = device_path(cwd, public['platform'])
    return Binding(sid, cwd, stamp, int(initial), int(as_system))


async def _save(conn, owner, scope, identity, binding):
    if binding is None:
        await conn.execute('DELETE FROM web_work_devices WHERE owner_chat_id=? AND scope=? AND scope_uuid=?',
                           (owner, scope, identity))
        return
    await conn.execute('''INSERT OR REPLACE INTO web_work_devices
        (owner_chat_id,scope,scope_uuid,server_id,cwd,registration,initial,as_system) VALUES (?,?,?,?,?,?,?,?)''',
        (owner, scope, identity, *binding))


def _default_key(owner, cid):
    return f'work_device_default:{owner}:{cid}'


async def forget_default(conn, owner, cid):
    await conn.execute('DELETE FROM app_state WHERE key=?', (_default_key(owner, cid),))


async def _set_override(conn, owner, scope, identity, binding):
    # web_work_devices has one slot per scope. Keep the original enrollment
    # while a manual override occupies the conversation slot. Restore it
    # verbatim (including a revoked registration), never by current server ID.
    if scope == 'conversation' and binding:
        await conn.execute('''INSERT OR IGNORE INTO app_state(key, value, updated_at)
            SELECT ?, json_object('serverId', server_id, 'registration', registration), ?
            FROM web_work_devices WHERE owner_chat_id=? AND scope='conversation' AND scope_uuid=? AND initial=1''',
            (_default_key(owner, identity), now_ts(), owner, identity))
    await _save(conn, owner, scope, identity, binding)
    if scope == 'conversation' and binding is None:
        await conn.execute('''INSERT INTO web_work_devices(owner_chat_id, scope, scope_uuid, server_id, registration, initial)
            SELECT ?, 'conversation', ?, json_extract(value,'$.serverId'), json_extract(value,'$.registration'), 1
            FROM app_state WHERE key=?''', (owner, identity, _default_key(owner, identity)))
        await forget_default(conn, owner, identity)


async def folder_binding(host, owner, folder_id, override, *, conn=None):
    """Preview without writing. Recheck ownership and enrollment in the property transaction."""
    try:
        if folder_id == _TEMPORARY_PROPERTIES_ID:
            raise InstanceError('invalid_work_device_scope')
        service = _enabled(host, owner)
        reader = conn if conn is not None else host.db.conn
        await _selection(reader, owner, 'folder', folder_id)
        nodes = await _nodes(reader, service, owner)
        binding = _binding(override, nodes)
        if binding and binding.server_id and not nodes[binding.server_id][0]['online']:
            raise InstanceError('node_offline', 409)
        if conn is not None:
            await _save(conn, owner, 'folder', folder_id, binding)
        return binding
    except InstanceError as exc:
        status = {403: web.HTTPForbidden, 404: web.HTTPNotFound, 409: web.HTTPConflict}.get(exc.status, web.HTTPBadRequest)
        raise status(text=json.dumps({'ok': False, 'error': exc.error}), content_type='application/json') from exc


async def initialize(host, conn, owner, conversation_uuid, default_sid, copy_from, *, enrolled_ms=None, override=None):
    """Use the conversation-creation transaction; no momentary local fallback."""
    if copy_from:
        # Copy even a stale enrollment verbatim; never bind its replacement.
        await conn.execute('''INSERT INTO web_work_devices
            (owner_chat_id,scope,scope_uuid,server_id,cwd,registration,initial,as_system)
            SELECT owner_chat_id,scope,?,server_id,cwd,registration,initial,as_system FROM web_work_devices
            WHERE owner_chat_id=? AND scope='conversation' AND scope_uuid=?''', (conversation_uuid, owner, copy_from))
        await conn.execute('''INSERT INTO app_state(key, value, updated_at)
            SELECT ?, value, updated_at FROM app_state WHERE key=?''',
            (_default_key(owner, conversation_uuid), _default_key(owner, copy_from)))
    elif override is not None:
        service = _enabled(host, owner)
        await _selection(conn, owner, 'conversation', conversation_uuid)
        nodes = await _nodes(conn, service, owner)
        binding = _binding(override, nodes, creating=True)
        if binding.server_id and not nodes[binding.server_id][0]['online']:
            raise InstanceError('node_offline', 409)
        await _save(conn, owner, 'conversation', conversation_uuid, binding)
    elif default_sid:
        service = _authorize(host, owner)
        # Keep the fallback even when a folder currently masks it. Moving an
        # inherited conversation out of the folder must restore the paired PC.
        await _selection(conn, owner, 'conversation', conversation_uuid)
        nodes = await _nodes(conn, service, owner, default_sid)
        binding = _binding({'serverId': default_sid, 'cwd': '', 'enrolledAtMs': enrolled_ms}, nodes, initial=True)
        await _save(conn, owner, 'conversation', conversation_uuid, binding)


def _scope(data, update):
    fields = set(data) - ({'override'} if update else set())
    if len(data) != (2 if update else 1) or fields not in ({'conversationUuid'}, {'folderId'}):
        raise InstanceError('invalid_work_device_scope')
    field = fields.pop()
    value = data[field]
    if not isinstance(value, str) or (not value and field == 'conversationUuid'):
        raise InstanceError('invalid_work_device_scope')
    return ('conversation', value) if field == 'conversationUuid' else ('folder', value or _TEMPORARY_PROPERTIES_ID)


def install(app, host):
    async def handle(request):
        headers = {'Cache-Control': 'no-store'}
        try:
            owner = int(request[_WEB_SESSION_KEY].chat_id)
            service = _authorize(host, owner)
            update = request.method == 'PUT'
            data = await host._json_body(request) if update else request.query
            confirmed = data.pop('confirmedDeviceChange', None) if update and 'folderId' in data else None
            scope, identity = _scope(data, update)
            if update:
                async with host.db.write_transaction(label='work-device') as conn:
                    await _selection(conn, owner, scope, identity)
                    nodes = await _nodes(conn, service, owner)
                    binding = _binding(data['override'], nodes)
                    if scope == 'folder':
                        targets = await folder_targets(host, conn, owner, identity)
                    await _set_override(conn, owner, scope, identity, binding)
                    if scope == 'folder':
                        await check_folder_targets(host, conn, owner, identity, targets, confirmed, standalone=True)
                    selection = await _selection(conn, owner, scope, identity)
                await host.audit('web.work_device.update', actor='web', chat_id=owner, ip=request.remote or '',
                                 detail={'scope': scope, 'id': identity, 'serverId': (data['override'] or {}).get('serverId'),
                                         'asSystem': (data['override'] or {}).get('asSystem', False)})
            else:
                selection = await _selection(host.db.conn, owner, scope, identity)
                nodes = await _nodes(host.db.conn, service, owner)
            public = _public(host, selection, nodes)
            if scope == 'folder':
                public['canConfirmRunningDevice'] = True
            return web.json_response({'ok': True, **public}, headers=headers)
        except InstanceError as exc:
            return web.json_response({'ok': False, 'error': exc.error}, status=exc.status, headers=headers)

    async def directories(request):
        from app.web_console.work_directories import listing
        headers = {'Cache-Control': 'no-store'}
        try:
            owner = int(request[_WEB_SESSION_KEY].chat_id)
            service = _enabled(host, owner)
            body = await host._json_body(request)
            sid = body.pop('serverId', None)
            enrolled = body.pop('enrolledAtMs', ...)
            path, as_system = body.pop('path', ''), body.pop('asSystem', False)
            scope, identity = _scope(body, False)
            await _selection(host.db.conn, owner, scope, identity)
            if not isinstance(sid, str) or type(as_system) is not bool:
                raise InstanceError('invalid_work_device_override')
            device, stamp = _CONTROLLER, ''
            if sid:
                nodes = await _nodes(host.db.conn, service, owner, sid)
                if sid not in nodes:
                    raise InstanceError('work_device_not_found', 404)
                device, stamp = nodes[sid]
                if enrolled is not ...:
                    _check_enrollment(device, enrolled)
            result = await listing(host, service, owner, device, stamp, path, as_system)
            return web.json_response(result, headers=headers)
        except InstanceError as exc:
            # Node errors are untrusted and may contain paths or file metadata.
            code = exc.error if exc.error in {
                'invalid_file_path', 'invalid_work_device_scope', 'invalid_work_device_override',
                'invalid_work_device_as_system', 'controller_only', 'owner_required', 'servers_disabled',
                'work_device_not_found', 'node_offline', 'node_update_required', 'capability_disabled',
                'desktop_session_locked', 'desktop_user_unavailable', 'work_device_registration_changed',
            } else 'directory_unavailable'
            return web.json_response({'ok': False, 'error': code}, status=exc.status, headers=headers)

    app.add_routes([web.get('/api/work-device', handle), web.put('/api/work-device', handle),
                    web.post('/api/work-device/directories', directories)])
