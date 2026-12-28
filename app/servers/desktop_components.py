"""Manage the optional native desktop on enrolled, command-enabled nodes."""
from __future__ import annotations

from app import versioning
from app.instances.contracts import InstanceError
from app.servers import desktop_releases, install, releases
from app.servers.hub import apply_desktop_status, now_ms

PENDING = {'installing', 'updating', 'uninstalling'}


def builtin(session):
    return 'desktop.builtin' in session.features


def legacy(session):
    return 'desktop.manage' in session.features and not builtin(session)


def target(session):
    info = session.info
    arch = str(info.get('arch') or '').lower()
    arch = {'x86_64': 'amd64', 'aarch64': 'arm64'}.get(arch, arch)
    name = f'{install.platform_of(info)}-{arch}'
    return name if not info.get('openwrt') and name in install.DESKTOP_PACKAGES else None


def in_use(session, *, allow_share=False):
    status = session.desktop_status or {}
    if session.desktop_changing or status.get('state') in PENDING:
        return True
    # Only an authenticated, live owner share explains a busy desktop.
    if allow_share and session.desktop_users and session.desktop_users == session.desktop_shares:
        return False
    return bool(session.desktop_users or status.get('busy'))


def needs_update(status, pkg):
    if status.get('installed') is not True or not status.get('version') or not pkg:
        return False
    if not versioning.valid(status['version']):
        return False
    return (versioning.newer(pkg['version'], status['version']) or
            (pkg['version'] == status['version'] and status.get('reason') == 'missing_encoder'))


class Components:
    def __init__(self, service):
        self.service = service

    def _current(self, sid, *, manage=True):
        session = self.service.hub.sessions.get(sid)
        if not session:
            raise InstanceError('node_offline', 409)
        if not session.caps.get('exec') or session.incompatible or session.info.get('openwrt'):
            raise InstanceError('capability_disabled', 403)
        if manage and not legacy(session):
            raise InstanceError('node_update_required', 409)
        return session

    async def _call(self, owner, session, method, params, timeout):
        sid = session.server_id
        if self._current(sid, manage=method != 'status') is not session:
            raise InstanceError('node_connection_lost', 409)
        raw = await self.service._node_call(owner, sid, 'desktop.' + method, params, timeout=timeout)
        if self._current(sid, manage=method != 'status') is not session:
            raise InstanceError('node_connection_lost', 409)
        status = apply_desktop_status(session, raw.get('status') if isinstance(raw, dict) else None)
        if not status or raw.get('ok') is False:
            raise InstanceError('desktop_status_unknown', 502)
        return status

    async def ensure_node_build(self, owner, sid):
        await self.service.registry.get(owner, sid)
        session = self.service.hub.sessions.get(sid)
        if not session or not session.caps.get('exec'):
            raise InstanceError('node_update_needs_exec', 409)
        if not {'desktop.manage', 'desktop.builtin'}.intersection(install.manifest().get('features') or []):
            await releases.check()
        if not {'desktop.manage', 'desktop.builtin'}.intersection(install.manifest().get('features') or []):
            raise InstanceError('desktop_node_unavailable', 503)

    async def status(self, owner, sid):
        await self.service.registry.get(owner, sid)
        session = self._current(sid, manage=False)
        manage = legacy(session)
        if manage or builtin(session):
            await self._call(owner, session, 'status', {}, 12)
        platform = target(session)
        pkg = desktop_releases.selected(platform) if manage else None
        return {'ok': True, 'builtin': builtin(session), 'desktopStatus': session.desktop_status, 'desktopReady': bool(session.desktop_ready),
                'desktopCapable': bool(session.desktop_capable or session.desktop_ready), 'canManage': manage,
                'latestVersion': pkg['version'] if pkg else None, 'packageAvailable': pkg is not None,
                'source': pkg['source'] if pkg else None, 'target': platform}

    async def guide(self, owner, sid):
        await self.service.registry.get(owner, sid)
        session = self._current(sid, manage=False)
        if not builtin(session) or 'desktop.guide' not in session.features or target(session) != 'darwin-arm64':
            raise InstanceError('desktop_platform_unsupported', 409)
        if in_use(session) or sid in self.service.node_updates:
            return {'ok': True, 'sent': False}
        result = await self.service._node_call(owner, sid, 'desktop.guide', {}, timeout=12)
        if self._current(sid, manage=False) is not session:
            raise InstanceError('node_connection_lost', 409)
        if not isinstance(result, dict) or not apply_desktop_status(session, result.get('status')):
            raise InstanceError('desktop_status_unknown', 502)
        return {'ok': True, 'sent': result.get('sent') is True}

    async def file_guide(self, owner, sid):
        from app.servers.desktop_user import user_info

        await self.service.registry.get(owner, sid)
        session = self._current(sid, manage=False)
        if install.platform_of(session.info) != 'darwin':
            raise InstanceError('desktop_platform_unsupported', 409)
        if not {'desktop.user', 'fs.accessGuide'}.issubset(session.features):
            raise InstanceError('node_update_required', 409)
        # The owner needs this while controlling the Mac, not just on an idle desktop.
        if session.desktop_changing or sid in self.service.node_updates:
            raise InstanceError('desktop_busy', 409)
        info = await user_info({'service': self.service, 'owner': owner, 'serverId': sid})
        if not info or info['kind'] != 'aqua' or self._current(sid, manage=False) is not session:
            raise InstanceError('desktop_session_changed', 409)
        if info['locked']:
            raise InstanceError('desktop_session_locked', 409)
        result = await self.service._node_call(owner, sid, 'fs.accessGuide', {'session': info['session']}, timeout=15)
        if self._current(sid, manage=False) is not session or result.get('opened') is not True:
            raise InstanceError('file_access_guide_failed', 502)
        return {'ok': True, 'opened': True}

    async def install(self, owner, sid, *, enable=False, automatic=False):
        await self.service.registry.get(owner, sid)
        session = self._current(sid)
        platform = target(session)
        if not platform:
            raise InstanceError('desktop_platform_unsupported', 409)
        current = session.desktop_status or {}
        if in_use(session) or sid in self.service.node_updates:
            raise InstanceError('desktop_busy', 409)
        if not enable and not current.get('installed'):
            raise InstanceError('desktop_enable_required', 409)
        try:
            if automatic and not needs_update(current, await desktop_releases.resolve(platform)):
                return None
            pkg = await desktop_releases.prepare(platform)
        except desktop_releases.PackageError as exc:
            raise InstanceError(str(exc), 503) from None
        except OSError:
            raise InstanceError('desktop_cache_unavailable', 503) from None
        # Downloading can take minutes. Don't lock the desktop during it, and don't
        # start an upgrade if a user has meanwhile connected, uninstalled or re-enrolled.
        current = await self._call(owner, session, 'status', {}, 12)
        if in_use(session) or sid in self.service.node_updates:
            raise InstanceError('desktop_busy', 409)
        if current.get('reason') == 'unsupported_os':
            raise InstanceError('desktop_platform_unsupported', 409)
        update = current.get('installed') is True
        if not update and (not enable or current['state'] == 'no_display'):
            raise InstanceError('desktop_enable_required', 409)
        if automatic and not needs_update(current, pkg):
            return None
        if update and versioning.valid(pkg['version']) and versioning.newer(current.get('version'), pkg['version']):
            raise InstanceError('desktop_downgrade', 409)
        params = {key: pkg[key] for key in ('target', 'version', 'sha256', 'size')}
        session.desktop_changing = True
        try:
            status = await self._call(owner, session, 'install', dict(params, update=update), 30)
        finally:
            session.desktop_changing = False
        if status['state'] not in ('installing', 'updating') and not (
                status.get('installed') and status.get('running') and status.get('version') == pkg['version']):
            raise InstanceError('desktop_status_unknown', 502)
        await self.service._log(owner, sid, 'auto' if automatic else 'web',
                                f"下发{'更新' if update else '安装'}原生桌面组件任务 {pkg['version']}（{platform}）",
                                now_ms(), {'outcome': 'submitted'})
        return {'ok': True, 'desktopStatus': status, 'latestVersion': pkg['version']}

    async def uninstall(self, owner, sid):
        await self.service.registry.get(owner, sid)
        session = self._current(sid)
        if (session.desktop_status or {}).get('state') in PENDING:
            await self._call(owner, session, 'status', {}, 12)
        if sid in self.service.node_updates or session.desktop_changing or (session.desktop_status or {}).get('state') in PENDING:
            raise InstanceError('desktop_busy', 409)
        session.desktop_changing = True
        try:
            status = await self._call(owner, session, 'uninstall', {}, 60)
        finally:
            session.desktop_changing = False
        if status['state'] not in ('not_installed', 'no_display', 'unavailable') or status.get('installed') is not False or status.get('running') is not False:
            raise InstanceError('desktop_uninstall_failed', 409)
        await self.service._log(owner, sid, 'web', '卸载原生桌面组件', now_ms(), {'exitCode': 0, 'outcome': 'ok'})
        return {'ok': True, 'desktopStatus': status}

    async def before_node_removal(self, owner, session):
        if not legacy(session):
            return
        if not session.caps.get('exec'):
            # New nodes can clean their own installation as part of uninstall.
            if (session.desktop_status or {}).get('installed'):
                raise InstanceError('capability_disabled', 403)
            return
        current = await self._call(owner, session, 'status', {}, 12)
        if current.get('installed') or current.get('running'):
            await self.uninstall(owner, session.server_id)
        elif current['state'] in PENDING or current.get('installed') is not False:
            raise InstanceError('desktop_status_unknown', 409)
