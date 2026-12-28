"""Desktop login RPCs on the existing authenticated node channel.

Never emulate them with ordinary exec, SSH or an account chosen by a caller.
Only a positive old-node refusal of the harmless info probe permits the caller's
legacy path. A lookup/permission failure is *not* an old node.
"""
from __future__ import annotations

import asyncio
import base64
import binascii
import os
import re
import secrets
from pathlib import Path, PurePosixPath, PureWindowsPath

from app.conversation_files import capture
from app.conversation_files.paths import OUTPUT, directories
from app.instances.contracts import InstanceError
from app.interaction_data import explicit_authorization
from app.servers.desktop_components import in_use
from app.servers.service import now_ms
from app.tools.confirmation import argument_digest
from app.tools.file_images import verify_image
from app.tools.file_state import FileToolError

FEATURE = 'desktop.user'
_UNKNOWN = {'desktop_worker_lost', 'desktop_input_incomplete', 'desktop_macos_permission_or_api_unavailable', 'node_connection_lost'}


def _connection(target):
    session = target['service'].hub.sessions.get(target['serverId'])
    if not session or target.get('online') is False:
        raise InstanceError('node_offline', 409)
    if session.caps.get('exec') is not True:
        raise InstanceError('capability_disabled', 403)
    return session


async def user_info(target) -> dict | None:
    session = _connection(target)
    try:
        info = await target['service']._node_call(target['owner'], target['serverId'], 'desktop.userInfo', {}, timeout=15)
    except InstanceError as exc:
        if (exc.error == 'unsupported_method' and FEATURE not in session.features
                and not target.get('_desktopSession') and _connection(target) is session):
            return None
        raise
    if _connection(target) is not session:
        raise InstanceError('node_connection_changed', 409)
    # Pin this target for subsequent commands and any delayed confirmation.
    # A reconnect/user switch may never silently change who receives an env.
    fields = ('session', 'username', 'kind', 'home', 'desktop', 'downloads')
    if (not all(isinstance(info.get(k), str) and 0 < len(info[k]) <= 4096 and info[k].isprintable() for k in fields)
            or len(info['username']) > 256 or len(info['session']) > 256 or type(info.get('locked')) is not bool
            or info['kind'] not in {'x11', 'wayland', 'aqua', 'windows'}):
        raise InstanceError('invalid_desktop_user_info', 502)
    path = PureWindowsPath if info['kind'] == 'windows' else PurePosixPath
    if not all(path(info[k]).is_absolute() for k in ('home', 'desktop', 'downloads')):
        raise InstanceError('invalid_desktop_user_info', 502)
    if target.setdefault('_desktopSession', info['session']) != info['session']:
        raise InstanceError('desktop_session_changed', 409)
    return {k: info[k] for k in (*fields, 'locked')}


def _uncertain(code):
    error = InstanceError(code, 502)
    error.effect_state = 'unknown'
    return error


async def _logged(target, method, params, timeout, label, origin):
    service, owner, sid = target['service'], target['owner'], target['serverId']
    _connection(target)
    started, receipt = now_ms(), {'outcome': 'unknown'}
    try:
        value = await service._node_call(owner, sid, method, params, timeout=timeout)
        if method == 'desktop.interact':
            if value.get('done') is not True:
                raise _uncertain('invalid_desktop_receipt')
            receipt = {'exitCode': 0, 'outcome': 'ok'}
            return value
        if (type(value.get('exitCode')) is not int or type(value.get('timedOut')) is not bool
                or type(value.get('durationMs')) is not int or type(value.get('truncated')) is not bool
                or not all(isinstance(value.get(k), str) for k in ('stdout', 'stderr', 'shell'))):
            raise _uncertain('invalid_exec_receipt')
        timed_out, ok = value['timedOut'], value['exitCode'] == 0
        receipt = {'ok': ok and not timed_out, 'effectState': 'unknown' if timed_out else 'observed',
                   'outcome': 'timeout' if timed_out else 'ok' if ok else 'failed',
                   **{k: value[k] for k in ('exitCode', 'stdout', 'stderr', 'truncated', 'timedOut', 'durationMs', 'shell')}}
        return receipt
    except InstanceError as exc:
        if exc.error in _UNKNOWN:
            exc.effect_state = 'unknown'
        if getattr(exc, 'effect_state', '') != 'unknown':
            receipt = {'outcome': 'refused'}
        raise
    finally:
        # Neither per-action content nor command results/environments belong in the log.
        audit = {k: receipt[k] for k in ('outcome', 'exitCode', 'durationMs') if k in receipt}
        await service._log(owner, sid, 'ai', label, started, audit, origin)


async def user_exec(target, command, *, cwd='', timeout=120, env=None, origin=None) -> dict | None:
    if not isinstance(command, str) or not command.strip() or not isinstance(cwd, str):
        raise InstanceError('invalid_params')
    if type(timeout) is not int or not 1 <= timeout <= 3600:
        raise InstanceError('invalid_timeout')
    if not target.get('_desktopSession') and await user_info(target) is None:
        return None
    params = {'session': target['_desktopSession'], 'command': command, 'cwd': cwd or target.get('cwd') or '',
              'timeout': timeout, **({'env': env} if env else {})}
    return await _logged(target, 'desktop.userExec', params, timeout + 15, f'[桌面用户] {command}', origin)


_OPERATIONS = {
    'info': ('查看登录用户与常用目录', ()),
    'screenshot': ('截取主屏幕一次，图片会保存到本会话并提供给模型', ()),
    'clipboard_read': ('读取剪贴板文本并提供给本会话和模型，可能含私人信息', ()),
    'clipboard_write': ('替换剪贴板文本', ('text',)),
    'open_app': ('打开应用', ('app',)),
    'click': ('单击主屏幕鼠标左键', ('x', 'y')),
    'key': ('向前台窗口发送一次按键', ('key',)),
}
_KEYS = ('Enter', 'Escape', 'Space', 'Tab', 'Backspace', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown')
CONTRACT = {
    'serverId': 'required, one explicit node, not a group', 'op': '|'.join(_OPERATIONS),
    'authorization': 'info only reports the login and folders. Every interaction requires explicit human confirmation here and at the unlocked desktop. '
                     'Do not pass credentials or bypass a refusal via commands. No unattended or Wayland interaction.',
    'app': 'open_app: application name only (Windows exe name, macOS app name, Linux desktop ID for gtk-launch), no arguments or paths',
    'key': 'key: one press of ' + '|'.join(_KEYS),
    'x,y': 'click: normalized numbers 0..1 (left to right, top to bottom) on the screen used by screenshot',
    'text': 'clipboard_write: nonempty UTF-8 text, max 4096 bytes (same limit for read). X11 writes need xclip.',
    'returns': 'screenshot: conversation artifact and image input; clipboard_read: text; info: user {username,home,desktop,downloads,kind,locked}',
}


def _operation(params):
    op = params.get('op')
    if not isinstance(op, str) or op not in _OPERATIONS:
        raise InstanceError('invalid_desktop_action')
    label, fields = _OPERATIONS[op]
    if set(params) != {'serverId', 'op', *fields}:
        raise InstanceError('invalid_desktop_params')
    if op == 'click' and not all(type(params[k]) in (int, float) and 0 <= params[k] <= 1 for k in fields):
        raise InstanceError('invalid_desktop_point')
    if op == 'key' and params['key'] not in _KEYS:
        raise InstanceError('invalid_desktop_key')
    if op == 'open_app':
        app = params['app']
        if not isinstance(app, str) or not re.fullmatch(r'[^\W_][\w .-]{0,95}', app) or '..' in app or app.strip() != app:
            raise InstanceError('invalid_desktop_app')
    if op == 'clipboard_write':
        text = params['text']
        if not isinstance(text, str) or not text or '\0' in text or len(text.encode()) > 4096:
            raise InstanceError('invalid_desktop_text')
    return label, {k: params[k] for k in fields}


def _screenshot(workspace, conversation, encoded):
    try:
        if not isinstance(encoded, str) or len(encoded) > 12 << 20:
            raise ValueError
        data = base64.b64decode(encoded, validate=True)
        root = Path(workspace).resolve()
        path = directories(root, conversation, create=True)[OUTPUT] / f'desktop-{secrets.token_hex(10)}.jpg'
        image = verify_image(path, data)
        if image.mime != 'image/jpeg' or image.width * image.height > 32 << 20:
            raise ValueError
        with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'wb') as f:
            f.write(data)
        return image, 'workspace/' + path.relative_to(root).as_posix()
    except (OSError, KeyError, ValueError, binascii.Error, FileToolError):
        raise InstanceError('desktop_screenshot_unavailable', 502) from None


async def desktop_action(target, params, ctx, origin):
    """One human-approved operation on a pinned login; never auto-confirm from args."""
    label, args = _operation(params)
    op, sid, service = params['op'], target['serverId'], target['service']
    if op != 'info' and ctx.web_confirm is None:
        raise InstanceError('user_confirmation_unavailable', 403)
    session = _connection(target)
    info = await user_info(target)
    if info is None:
        raise InstanceError('node_update_required', 409)
    result = {'ok': True, 'serverId': sid, 'op': op}
    if op == 'info':
        return {**result, 'user': {k: v for k, v in info.items() if k != 'session'}}
    if in_use(session) or sid in service.auto_dispatch:
        raise InstanceError('desktop_busy', 409)
    if info['locked']:
        raise InstanceError('desktop_session_locked', 409)
    if info['kind'] == 'wayland':
        raise InstanceError('desktop_wayland_unsupported', 409)
    detail = f"（{len(args['text'].encode())} 字节）" if op == 'clipboard_write' else ' '.join(f'{k}={v}' for k, v in args.items())
    answer = await ctx.web_confirm({
        'action': 'confirm', '_sourceTool': 'Servers', '_requiresAuthorization': True,
        '_approvalScope': {'contract': 'desktop-once-v1', 'serverId': sid, 'session': info['session'], 'request': argument_digest(params)},
        'title': '确认一次桌面操作', 'type': 'warning', 'default': False,
        'body': f"节点：{target['name']}（{sid}）\n当前登录用户：{info['username']}\n{label} {detail}\n仅限本次，节点桌面还需现场确认。",
        'confirmText': '仅允许本次', 'cancelText': '取消', 'timeoutSeconds': 300,
    })
    if not explicit_authorization(answer) or answer.get('feedback'):
        await service._log(target['owner'], sid, 'ai', f'[桌面] {label}', now_ms(), {'outcome': 'refused'}, origin)
        return {'ok': False, 'cancelled': True, 'confirmation': answer}
    if _connection(target) is not session:
        raise InstanceError('node_connection_changed', 409)
    if in_use(session) or sid in service.auto_dispatch:
        raise InstanceError('desktop_busy', 409)
    session.desktop_users += 1
    try:
        value = await _logged(target, 'desktop.interact', {'session': info['session'], 'op': op, **args}, 85, f'[桌面] {label}', origin)
    finally:
        session.desktop_users -= 1
    if op == 'screenshot':
        image, artifact = await asyncio.to_thread(_screenshot, service.host.workspace_dir, ctx.conversation_uuid, value.get('image'))
        capture.record(image.path, 'write')
        ctx.tool_images.append({'type': 'image', 'path': str(image.path), 'mime_type': image.mime, 'name': image.path.name})
        result.update(artifact=artifact, imageInput=True, width=image.width, height=image.height)
    elif op == 'clipboard_read':
        text = value.get('text')
        if not isinstance(text, str) or not text or len(text.encode()) > 4096:
            raise InstanceError('desktop_clipboard_unavailable', 502)
        result['text'] = text
    return result
