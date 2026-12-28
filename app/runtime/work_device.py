"""A controller turn owns the device choice; tool arguments never do."""
from __future__ import annotations

import hashlib
import json
import os
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any

from app.runtime.tool_result import ToolOutcome
from app.webhooks.repository import one

REMOTE_TOOLS = frozenset({'Read', 'Write', 'Edit', 'EditBatch', 'Bash'})
# Browser keeps its registered handler (including approvals). Servers, including
# its desktop actions, always uses its own explicit target and authorization.
DEVICE_TOOLS = REMOTE_TOOLS | {'Browser'}


@dataclass(frozen=True, slots=True)
class TurnDevice:
    target: dict[str, Any]
    registration: str


# Only set across a device handler. In particular Servers, Agent and tasks it
# spawns do not inherit a node capability just by sharing the controller turn.
_active: ContextVar[tuple[TurnDevice, bool] | None] = ContextVar('work_device', default=None)


def active_device() -> dict[str, Any] | None:
    call = _active.get()
    return call[0].target if call else None


def registration_stamp(registration) -> str:
    """The same enrollment pair as NodeHub.Session.registration; no secret material."""
    if not registration:
        return ''
    public_key, enrolled_ms = registration
    return hashlib.sha256(f'{enrolled_ms}:{public_key}'.encode()).hexdigest()


def check_device_session(server_id, session) -> None:
    """Close the re-enrollment race after a tool's last await, before an RPC."""
    call = _active.get()
    if not call:
        return
    device, browser_explicit = call
    sid = device.target['serverId']
    if not sid or (browser_explicit and server_id != sid):
        return
    if not device.target['online'] or server_id != sid or registration_stamp(session.registration) != device.registration:
        raise PermissionError('work_device_registration_changed')


def owner_allowed(host, owner: int) -> bool:
    return owner in {int(v) for v in host.config.telegram.whitelist_ids}


async def _remote_error(device: TurnDevice, ctx) -> str:
    # Revalidate authority, not preferences: a concurrent PUT must take effect
    # next turn, but a removed owner, deleted node or replaced enrollment now.
    target = device.target
    service, owner, sid = target['service'], target['owner'], target['serverId']
    if not service or not service.servers_enabled() or not owner_allowed(service.host, owner):
        return 'work_device_unavailable'
    service.instances.require_controller()
    row = await one(service.db.conn, '''
        SELECT n.public_key, n.enrolled_ms FROM server_nodes n
        JOIN instance_servers s ON s.id=n.server_id AND s.owner=n.owner
        JOIN web_conversations c ON c.owner_chat_id=n.owner
        WHERE n.owner=? AND n.server_id=? AND c.conversation_uuid=? AND c.internal_chat_id=?
          AND c.assistant=0 AND c.origin_kind IN ('','user')
    ''', (owner, sid, ctx.conversation_uuid, ctx.chat_id))
    if not row or registration_stamp((row['public_key'], row['enrolled_ms'])) != device.registration:
        return 'work_device_registration_changed'
    session = service.hub.sessions.get(sid)
    if not session or not target['online']:
        return 'work_device_offline'
    if registration_stamp(session.registration) != device.registration:
        return 'work_device_registration_changed'
    return ''


def _local_args(name, args, target, ctx):
    """Only an explicit controller cwd rebases relative paths. Never chdir."""
    cwd = target['cwd']
    if not cwd or name not in REMOTE_TOOLS:
        return args

    def rebase(path):
        if not isinstance(path, str) or not path:
            return path
        if target.get('host'):
            from app.tools.device_tools import controller_resource
            resource = controller_resource(target['host'], ctx, path, write=name != 'Read')
            if resource is not None:
                return str(resource)
        return os.path.join(cwd, os.path.expanduser(path))

    if name == 'Bash':
        return {**args, 'cwd': rebase(args.get('cwd')) or cwd}
    if name == 'Read' and isinstance(args.get('reads'), list):
        return {**args, 'reads': [{**item, 'path': rebase(item.get('path'))} if isinstance(item, dict) else item
                                 for item in args['reads']]}
    return {**args, 'path': rebase(args.get('path'))}


async def run_on_device(name, args, ctx, handler):
    """Called *inside* ordinary registry dispatch, after policy and argument checks."""
    device = ctx.work_device
    if ctx.source != 'web' or ctx.agent_session_uuid or ctx.task_uuid or ctx.agent_key:
        return ToolOutcome('error: work_device_main_controller_only', 'denied', 'not_started')
    target = device.target
    # Explicit node selection and previously owned page handles already have
    # Browser's authorization. A stale default must not block a different node.
    params = args.get('params') if isinstance(args.get('params'), dict) else {}
    action = args.get('action')
    uses_page = args.get('page') and (action != 'page' or params.get('op') in ('close', 'adopt'))
    # An explicit repeat of the frozen ID is still that exact node, never a
    # similarly named one if the original ID can no longer be resolved.
    other_node = params.get('node') and params['node'] != target['serverId']
    browser_explicit = name == 'Browser' and bool(other_node or uses_page or action in ('status', 'describe'))
    # File handlers validate the controller scope first, then check the remote
    # binding only when they actually need the node. Read may span both.
    defer_to_files = name in ('Read', 'Write', 'Edit', 'EditBatch') and bool(args.get('path') or args.get('reads'))
    if target['serverId'] and not browser_explicit and not defer_to_files:
        error = await _remote_error(device, ctx)
        if error:
            if name == 'Browser':
                content = json.dumps({'status': 'error', 'error': error, 'outcome': 'not_started'})
            else:
                content = f'error: {error}; 工作设备不可用，未在其他设备执行'
            return ToolOutcome(content, 'denied', 'not_started')
    token = _active.set((device, browser_explicit))
    try:
        if target['serverId'] and name in REMOTE_TOOLS:
            from app.tools.device_tools import execute_device_tool
            return await execute_device_tool(name, args, ctx, target)
        if not target['serverId']:
            from app.instances.contracts import InstanceError
            try:
                args = _local_args(name, args, target, ctx)
            except InstanceError as exc:
                return ToolOutcome(f'error: {exc.error}', 'denied', 'not_started')
        return await handler(args)
    finally:
        _active.reset(token)
