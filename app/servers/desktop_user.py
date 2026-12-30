"""Desktop login RPCs on the existing authenticated node channel.

Never emulate them with ordinary exec, SSH or an account chosen by a caller.
Only a positive old-node refusal of the harmless info probe permits the caller's
legacy path. A lookup/permission failure is *not* an old node.
"""
from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import json
import os
import re
import secrets
from pathlib import Path, PurePosixPath, PureWindowsPath

from app.conversation_files import capture
from app.conversation_files.paths import OUTPUT, directories
from app.instances.contracts import InstanceError
from app.servers.desktop_components import in_use
from app.servers.hub import MAX_MESSAGE
from app.servers.service import now_ms
from app.tools.file_images import verify_image
from app.tools.file_state import FileToolError

FEATURE = 'desktop.user'
INPUT_FEATURE = 'desktop.input.v2'
CLIPBOARD_CHUNK_BYTES = 4 * 1024 * 1024
CLIPBOARD_PAGE_BYTES = 22 * 1024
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
    target['_desktopInputSAS'] = info.get('inputSAS') is True
    return {k: info[k] for k in (*fields, 'locked')}


def _uncertain(code):
    error = InstanceError(code, 502)
    error.effect_state = 'unknown'
    return error


async def _logged(target, method, params, timeout, label, origin, *, expect_sas=False):
    service, owner, sid = target['service'], target['owner'], target['serverId']
    _connection(target)
    started, receipt = now_ms(), {'outcome': 'unknown'}
    try:
        if method == 'desktop.interact' and params.get('op') == 'clipboard_write':
            value = await _write_clipboard(target, params, timeout)
        else:
            value = await service._node_call(owner, sid, method, params, timeout=timeout)
        if method == 'desktop.interact':
            if value.get('done') is not True or (expect_sas and value.get('sas') is not True):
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
        if exc.error == 'desktop_sas_policy_denied':
            exc.message = 'Windows 当前策略未允许服务发送 Ctrl+Alt+Del，本次未发送。'
        elif exc.error == 'desktop_sas_unsupported':
            exc.message = '当前 Windows 服务或控制台会话不支持发送 Ctrl+Alt+Del。'
        elif exc.error == 'desktop_input_busy':
            exc.message = '等待桌面键鼠空闲超时，未发送本次输入。'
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
    'clipboard_read': ('读取剪贴板文本并提供给本会话和模型', ()),
    'clipboard_write': ('替换剪贴板文本', ('text',)),
    'open_app': ('打开应用', ('app',)),
    'click': ('单击主屏幕鼠标左键', ('x', 'y')),
    'key': ('向前台窗口发送按键或文本', ()),
}
_LEGACY_KEYS = ('Enter', 'Escape', 'Space', 'Tab', 'Backspace', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown')
_MODIFIERS = {
    'ctrl': 'Control', 'control': 'Control', 'shift': 'Shift', 'alt': 'Alt', 'option': 'Alt',
    'meta': 'Meta', 'win': 'Meta', 'windows': 'Meta', 'super': 'Meta', 'cmd': 'Meta', 'command': 'Meta',
}
_KEY_ALIASES = {
    'return': 'Enter', 'esc': 'Escape', 'del': 'Delete', 'ins': 'Insert',
    'pgup': 'PageUp', 'pgdn': 'PageDown', 'page_up': 'PageUp', 'page_down': 'PageDown',
    'left': 'ArrowLeft', 'right': 'ArrowRight', 'up': 'ArrowUp', 'down': 'ArrowDown',
    'spacebar': 'Space', ' ': 'Space', 'bs': 'Backspace', 'prtsc': 'PrintScreen', 'print': 'PrintScreen',
    'apps': 'ContextMenu', 'menu': 'ContextMenu',
    '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight',
    ';': 'Semicolon', "'": 'Quote', '`': 'Backquote', '\\': 'Backslash',
    ',': 'Comma', '.': 'Period', '/': 'Slash',
}
_KEY_NAMES = set(_LEGACY_KEYS) | set('''Insert Delete Minus Equal BracketLeft BracketRight Semicolon Quote Backquote
    Backslash Comma Period Slash IntlBackslash IntlRo IntlYen CapsLock NumLock ScrollLock Pause PrintScreen ContextMenu
    NumpadEnter NumpadDivide NumpadMultiply NumpadSubtract NumpadAdd NumpadDecimal NumpadEqual AudioVolumeMute
    AudioVolumeDown AudioVolumeUp MediaTrackNext MediaTrackPrevious MediaStop MediaPlayPause Convert NonConvert KanaMode Fn'''.split())
_KEY_NAMES_CI = {name.lower(): name for name in _KEY_NAMES}
CONTRACT = {
    'serverId': 'required, one explicit node, not a group', 'op': '|'.join(_OPERATIONS),
    'authorization': 'Runs directly on the active desktop login without per-action prompts; supports unattended turns, locked sessions and active remote-desktop shares (Wayland full desktop control unsupported).',
    'app': 'open_app: application name, local path (executable, shortcut, document or folder), or URL/URI scheme.',
    'args': 'open_app: optional array of literal arguments. Linux desktop IDs take files or supported URIs, not command options. '
            'For documents or URLs, arguments require a Windows or macOS handler that accepts them.',
    'key': 'key: one physical KeyboardEvent.code, common alias or chord (e.g. KeyA, F5, Ctrl+Shift+S, Cmd+Shift+G). Windows Ctrl+Alt+Delete uses the system action when available; a receipt confirms dispatch only. '
           'Pass text instead of key to type arbitrary UTF-8 text.',
    'x,y': 'click: normalized numbers 0..1 (left to right, top to bottom) on the screen used by screenshot',
    'text': 'clipboard_write: nonempty UTF-8 text (no separate clipboard quota). key: optional nonempty UTF-8 text to type directly.',
    'offset': 'clipboard_read: optional UTF-8 byte offset. To continue, pass nextOffset as offset with the same clipboardVersion.',
    'clipboardVersion': 'clipboard_read: use the value returned on page one. If the clipboard changed, restart at offset 0.',
    'returns': 'screenshot: conversation artifact and image input; clipboard_read: text; info: user {username,home,desktop,downloads,kind,locked}',
}


def _chunk_text(text: str, max_json_bytes: int):
    """Bound each ASCII-escaped JSON string, splitting only between codepoints."""
    chunks, start = [], 0
    while start < len(text):
        end = min(len(text), start + max_json_bytes)
        while end - start > 1 and len(json.dumps(text[start:end])) - 2 > max_json_bytes:
            end = start + (end - start) // 2
        chunks.append(text[start:end])
        start = end
    return chunks


async def _write_clipboard(target, params, timeout):
    service, owner, sid = target['service'], target['owner'], target['serverId']
    session = _connection(target)
    text = params['text']
    capacity = MAX_MESSAGE - len(json.dumps(params['session'])) - 256
    # A single codepoint expands to at most two escaped UTF-16 units.
    if len(text) * 12 <= capacity:
        return await service._node_call(owner, sid, 'desktop.interact', params, timeout=timeout)
    chunks = await asyncio.to_thread(_chunk_text, text, min(CLIPBOARD_CHUNK_BYTES, capacity))
    chunk_id = secrets.token_hex(12)
    try:
        for idx, piece in enumerate(chunks):
            if _connection(target) is not session:
                raise InstanceError('node_connection_changed', 409)
            payload = {**params, 'text': piece, 'chunkId': chunk_id, 'chunkIndex': idx, 'eof': idx == len(chunks) - 1}
            value = await service._node_call(owner, sid, 'desktop.interact', payload, timeout=timeout)
            if value.get('done') is not True:
                raise _uncertain('invalid_desktop_receipt')
        return value
    except (Exception, asyncio.CancelledError):
        # Never retry a lost final receipt. Discard only this unfinished transfer.
        if service.hub.sessions.get(sid) is session:
            abort = {'op': 'clipboard_abort', 'session': params['session'], 'chunkId': chunk_id}
            try:
                await service._node_call(owner, sid, 'desktop.interact', abort, timeout=3)
            except Exception:
                pass  # The node also expires abandoned transfers independently.
        raise


def _key_chord(value):
    if not isinstance(value, str) or not value or len(value) > 80:
        raise InstanceError('invalid_desktop_key')
    if value == ' ':
        return 'Space'
    keys, modifiers = [], set()
    parts = value.split('+')
    for index, raw_key in enumerate(parts):
        key = raw_key if raw_key == ' ' else raw_key.strip()
        if not key:
            raise InstanceError('invalid_desktop_key')
        mod = re.fullmatch(r'([A-Za-z]+?)(Left|Right)?', key, re.IGNORECASE)
        family = _MODIFIERS.get(mod[1].lower()) if mod else None
        if family and family not in modifiers:
            modifiers.add(family)
            side = 'Right' if mod[2] and mod[2].lower() == 'right' else 'Left'
            keys.append(family + side)
        elif index != len(parts) - 1:
            raise InstanceError('invalid_desktop_key')
        elif re.fullmatch('[a-zA-Z]', key):
            keys.append('Key' + key.upper())
        elif re.fullmatch('[0-9]', key):
            keys.append('Digit' + key)
        elif key.lower() in _KEY_ALIASES:
            keys.append(_KEY_ALIASES[key.lower()])
        elif key.lower() in _KEY_NAMES_CI:
            keys.append(_KEY_NAMES_CI[key.lower()])
        elif m := re.fullmatch(r'(Key)([A-Za-z])|(Digit|Numpad)([0-9])|(F)([1-9]|1[0-9]|2[0-4])', key, re.IGNORECASE):
            if m[1]:
                keys.append('Key' + m[2].upper())
            elif m[3]:
                keys.append(m[3].capitalize() + m[4])
            else:
                keys.append('F' + m[6])
        else:
            raise InstanceError('invalid_desktop_key')
    return '+'.join(keys)


def _app_details(app, args):
    if not isinstance(app, str) or not app or app != app.strip() or '\0' in app or '\n' in app or '\r' in app:
        raise InstanceError('invalid_desktop_app')
    if not isinstance(args, list) or not all(isinstance(arg, str) and '\0' not in arg for arg in args):
        raise InstanceError('invalid_desktop_args')
    return json.dumps([app, *args], ensure_ascii=False)


def _app_name(app):
    return '..' not in app and bool(re.fullmatch(r'[^\W_][\w .-]{0,95}', app))


def _operation(params):
    op = params.get('op')
    if not isinstance(op, str) or op not in _OPERATIONS:
        raise InstanceError('invalid_desktop_action')
    label, fields = _OPERATIONS[op]
    if op == 'open_app' and 'args' in params:
        fields = (*fields, 'args')
    if op == 'clipboard_read':
        fields = tuple(k for k in ('offset', 'clipboardVersion') if k in params)
        if 'clipboardVersion' in params and not (isinstance(params['clipboardVersion'], str)
                                                 and re.fullmatch('[0-9a-f]{32}', params['clipboardVersion'])):
            raise InstanceError('invalid_clipboard_version')
    if op == 'key':
        has_key, has_text = 'key' in params, 'text' in params
        if has_key == has_text:
            raise InstanceError('invalid_desktop_params')
        fields = ('key',) if has_key else ('text',)
    if set(params) != {'serverId', 'op', *fields}:
        raise InstanceError('invalid_desktop_params')
    if op == 'click' and not all(type(params[k]) in (int, float) and 0 <= params[k] <= 1 for k in fields):
        raise InstanceError('invalid_desktop_point')
    if op == 'key':
        if 'key' in params:
            return label, {'key': _key_chord(params['key'])}
        text = params['text']
        if not isinstance(text, str) or not text or '\0' in text:
            raise InstanceError('invalid_desktop_text')
        return label, {'text': text}
    if op == 'open_app':
        _app_details(params['app'], params.get('args', []))
    if op == 'clipboard_read' and 'offset' in params:
        if type(params['offset']) is not int or params['offset'] < 0:
            raise InstanceError('invalid_offset')
    if op == 'clipboard_write':
        text = params['text']
        if not isinstance(text, str) or not text or '\0' in text:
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
    """One direct desktop operation on the active login."""
    label, args = _operation(params)
    op, sid, service = params['op'], target['serverId'], target['service']
    session = _connection(target)
    info = await user_info(target)
    if info is None:
        raise InstanceError('node_update_required', 409)
    result = {'ok': True, 'serverId': sid, 'op': op}
    if op == 'info':
        return {**result, 'user': {k: v for k, v in info.items() if k != 'session'}}
    if in_use(session, allow_share=True) or sid in service.auto_dispatch or sid in service.node_updates:
        raise InstanceError('desktop_busy', 409)
    if info['kind'] == 'wayland':
        raise InstanceError('desktop_wayland_unsupported', 409)
    sas = False
    if op == 'key' and info['kind'] == 'windows' and args.get('key', '').endswith('+Delete'):
        modifiers = {k.removesuffix('Left').removesuffix('Right') for k in args['key'].split('+')[:-1]}
        sas = modifiers == {'Control', 'Alt'}
        if sas:
            # Early v2 nodes accepted this chord as ordinary keys and falsely
            # acknowledged it. Require an explicit service dispatch capability.
            if not target.get('_desktopInputSAS'):
                raise InstanceError('node_update_required', 409)
            label = '请求 Windows 发送 Ctrl+Alt+Del'
    extended = (op == 'open_app' and ('args' in args or not _app_name(args['app'])) or
                op == 'key' and ('text' in args or args.get('key') not in _LEGACY_KEYS) or
                op == 'clipboard_write' and (len(args['text']) > 4096 or len(args['text'].encode()) > 4096))
    if extended and INPUT_FEATURE not in session.features:
        raise InstanceError('node_update_required', 409)
    modern = INPUT_FEATURE in session.features
    if op == 'clipboard_read':
        args = {'offset': 0, **args, 'maxBytes': CLIPBOARD_PAGE_BYTES} if modern else {}
    if _connection(target) is not session:
        raise InstanceError('node_connection_changed', 409)
    session.desktop_users += 1
    try:
        # N-1 may wait 75s for a local decision. Leave room for the reply on either version.
        value = await _logged(target, 'desktop.interact', {'session': info['session'], 'op': op, **args},
                              55 if modern else 85, f'[桌面] {label}', origin, expect_sas=sas)
    except InstanceError as exc:
        if exc.error == 'desktop_app_args_unsupported':
            if info['kind'] == 'x11':
                exc.message = ('此打开方式不支持所给参数。Linux 桌面应用 ID 接受文件路径或处理器支持的 URI；'
                               '传递普通选项请指定可执行程序。')
            else:
                exc.message = '当前文件或协议的默认打开方式无法原样传递这些参数，请指定支持参数的应用程序。'
        raise
    finally:
        session.desktop_users -= 1
    if sas:
        result['sas'] = 'dispatched'
    elif op == 'screenshot':
        image, artifact = await asyncio.to_thread(_screenshot, service.host.workspace_dir, ctx.conversation_uuid, value.get('image'))
        capture.record(image.path, 'write')
        ctx.tool_images.append({'type': 'image', 'path': str(image.path), 'mime_type': image.mime, 'name': image.path.name})
        result.update(artifact=artifact, imageInput=True, width=image.width, height=image.height)
    elif op == 'clipboard_read':
        offset = params.get('offset', 0)
        text = value.get('text', '')
        total = value.get('totalBytes')
        at_end = (value.get('eof') is True and type(total) is int and total > 0
                  and total == offset == value.get('offset'))
        if not isinstance(text, str) or '\0' in text or (not text and not at_end):
            raise InstanceError('desktop_clipboard_unavailable', 502)
        result['text'] = text
        if type(total) is int:
            result['totalBytes'] = total
            result['offset'] = int(value.get('offset') or 0)
        version = value.get('clipboardVersion')
        if not version and not result.get('offset') and (total is None or len(text.encode()) == total):
            # Legacy nodes return the complete clipboard in one response.
            version = hashlib.sha256(text.encode()).hexdigest()[:32]
        if version:
            if not isinstance(version, str) or not re.fullmatch('[0-9a-f]{32}', version):
                raise InstanceError('invalid_desktop_receipt', 502)
            result['clipboardVersion'] = version
        elif not at_end:
            raise InstanceError('node_update_required', 409)
    return result
