import { Api } from '../api.js';
import { pageSession } from '../sessionBoundary.js';
import { isInstalledMobile } from '../pwa/install.js';
import { canDesktop, hasLegacyDesktop, platformOf } from './serverHelpers.js';

export function builtinDesktop(server) {
  return server?.live?.features?.includes('desktop.builtin') === true;
}

// Older Linux nodes have no signal for the presence of a graphical session.
export function needsDesktopCheck(item) {
  const {node, live} = item || {};
  return node?.info?.platform === 'linux' && !node.info.openwrt && !node.uninstallPending
    && ['amd64', 'x86_64', 'arm64', 'aarch64'].includes(node.info.arch)
    && live?.online !== false && !live?.incompatible && live?.caps?.exec === true && node.caps?.exec !== false
    && Array.isArray(live.features) && !builtinDesktop(item) && !live.features.includes('desktop.manage') && !live.desktopStatus && !canDesktop(item);
}

export function desktopUrl(item, legacy = false) {
  if (!item?.id || !(canDesktop(item) || needsDesktopCheck(item))) return '';
  const query = new URLSearchParams({desktop: item.id});
  if (legacy && hasLegacyDesktop(item)) query.set('protocol', platformOf(item) === 'windows' ? 'rdp' : 'vnc');
  else if (item.live.desktopReady && hasLegacyDesktop(item)) query.set('protocol', 'native');
  if (pageSession.instanceId) query.set('_ob_instance', pageSession.instanceId);
  return `/servers?${query}`;
}

// Chrome moves a new page without an opener into the installed OpenBear app window instead of a tab.
// A page that keeps its opener stays a tab in the current window.
export const desktopTab = {target: '_blank', rel: 'opener'};

function hasMacGuide(item) {
  return platformOf(item) === 'darwin' && builtinDesktop(item) && item.live.features.includes('desktop.guide');
}

// Only the user's original action can show a window. Reloads, bookmarks and status checks cannot.
export function guideOnOpen(item, legacy = false) {
  if (legacy || !hasMacGuide(item) || !canDesktop(item)) return;
  return Api.showDesktopGuide(item.id).catch(() => null); // The desktop page still offers manual setup.
}

export function openDesktop(item, legacy = false) {
  const url = desktopUrl(item, legacy);
  if (!url) return;
  guideOnOpen(item, legacy);
  if (isInstalledMobile(window)) {
    window.dispatchEvent(new CustomEvent('openbear:open-page', {detail: {path: url}}));
    return;
  }
  // Menu commands have no link of their own. Use the same navigation as DesktopLink.
  const link = Object.assign(document.createElement('a'), desktopTab, {href: url});
  link.click();
}

const stateLabels = {
  not_installed: '尚未安装桌面组件',
  unavailable: '未检测到正在运行的桌面组件',
  service_stopped: '桌面组件已停止运行',
  installing: '正在安装桌面组件',
  updating: '正在更新桌面组件',
  uninstalling: '正在卸载桌面组件',
  missing_permissions: '桌面组件缺少系统权限',
  no_display: '没有可用的图形桌面',
  conflict: '检测到桌面组件冲突',
  error: '桌面组件运行异常',
};

export function canManageDesktop(server) {
  const live = server?.live;
  if (!server?.node || !live || live.online === false || live.incompatible) return false;
  if (live.caps?.exec === false || server.node.caps?.exec === false || server.node.info?.openwrt) return false;
  return !builtinDesktop(server) && Array.isArray(live.features) && live.features.includes('desktop.manage');
}

export async function browserIssue(win = window) {
  if (!win.isSecureContext) return '请通过 HTTPS 或 localhost 打开，才能安全连接并解码画面。';
  if (!win.VideoDecoder || !win.EncodedVideoChunk) return '请使用支持 WebCodecs 和 H.264 解码的新版浏览器。';
  try {
    const config = await win.VideoDecoder.isConfigSupported({codec: 'avc1.42E01F', codedWidth: 1280, codedHeight: 720});
    if (config.supported) return '';
  } catch { /* Unsupported decoder. */ }
  return '当前浏览器不能解码 H.264 画面，请使用支持 H.264 的新版浏览器。';
}

export function desktopState(server) {
  const live = server.live;
  if (!server.node || !live || live.online === false) return {title: '节点已离线', detail: '请在节点重新连接后重试。', state: 'offline'};
  if (live.caps?.exec === false || server.node.caps?.exec === false || server.node.info?.openwrt) {
    return {title: '当前节点不允许打开远程桌面', state: 'disabled'};
  }
  const status = live.desktopStatus;
  const state = status?.state || (live.desktopReady ? 'ready' : 'unavailable');
  const builtin = builtinDesktop(server), manage = canManageDesktop(server);
  const installed = status?.installed === true || state === 'ready' && live.desktopReady === true;
  const version = !builtin && typeof status?.version === 'string' ? status.version : '';
  const pending = ['installing', 'updating', 'uninstalling'].includes(state);
  const fallback = !live.incompatible && hasLegacyDesktop(server);
  const platform = platformOf(server);
  const arch = server.node.info?.arch;
  const unsupported = status?.reason === 'unsupported_os' || (arch && !({windows: ['amd64', 'x86_64'], darwin: ['arm64', 'aarch64'],
    linux: ['amd64', 'x86_64', 'arm64', 'aarch64']}[platform] || []).includes(arch));
  const shared = {state, installed, version, fallback, canManage: manage, builtin};
  if (live.incompatible) return {...shared, state: 'incompatible', title: '节点版本不兼容', canUpdateNode: true};
  if (state === 'ready' && live.desktopReady !== false && status?.installed !== false && status?.running !== false) {
    return {...shared, ready: true, installed: true, title: '原生桌面已就绪'};
  }
  if (unsupported) return {...shared, title: '当前系统不支持原生桌面', detail: status?.reason === 'unsupported_os' ? status.detail
    : platform === 'darwin' ? '请使用 Apple 芯片和 macOS 14 或更高版本。' : '没有适用于当前系统架构的组件。'};
  if (builtin) {
    const canView = platform === 'darwin' && state === 'missing_permissions' && status?.permissions?.screen === true
      && status.permissions.control === false && status.running !== false;
    if (state === 'missing_permissions' && hasMacGuide(server)) {
      const title = canView ? '当前仅可查看桌面' : '需要在 Mac 上授权';
      const detail = status.permissions?.unlocked === false ? '请先解锁这台 Mac，再从服务器页面打开桌面。'
        : canView ? '如需控制键盘和鼠标，请在 Mac 上为 OpenBear Desktop 开启辅助功能。'
          : '请在 Mac 上按 OpenBear Desktop 的提示开启屏幕录制。也可在“系统设置 → 隐私与安全性”中开启。';
      return {...shared, title, detail, canView, watchPermissions: true, permissions: status.permissions};
    }
    const title = state === 'no_display' ? '没有可用的图形桌面' : state === 'missing_permissions' ? '需要系统授权' : '原生桌面尚未就绪';
    const detail = status?.detail || (state === 'missing_permissions' ? '请在 Mac 系统设置的“隐私与安全性”中允许 OpenBear Desktop 录屏和使用辅助功能。' : '请重新检测桌面状态。');
    return {...shared, title, detail, canView, permissions: status?.permissions || null};
  }
  if (!manage && !pending && !installed && ['not_installed', 'unavailable'].includes(state)) {
    return {...shared, title: '请先更新节点', detail: '当前节点不支持安装原生桌面。更新会短暂断开节点，完成后将自动重新检测。', canUpdateNode: true};
  }
  const progress = pending && Number.isFinite(status?.progress) ? Math.min(100, Math.max(0, status.progress)) : null;
  const first = manage && !installed && (state === 'not_installed' || state === 'error');
  const title = first && state !== 'error' ? '在这台电脑上启用原生桌面？' : stateLabels[state] || '原生桌面尚未就绪';
  let detail = status?.detail;
  if (first && state !== 'error') detail = '将从主控下载组件，安装为随系统启动的服务。获授权的管理员可以查看和控制这台电脑，无需本机逐次确认。';
  if (!detail && state === 'missing_permissions' && platform === 'darwin') {
    detail = '请在 Mac 系统设置的“隐私与安全性”中检查 /Applications/OpenBear Desktop.app 的屏幕与系统音频录制、辅助功能权限。';
  }
  const canView = platform === 'darwin' && state === 'missing_permissions' && status?.permissions?.screen === true
    && status.permissions.control === false && status.running !== false;
  const repair = installed && (state === 'service_stopped' || status?.reason === 'missing_encoder');
  return {...shared, title, detail, pending, progress, first, canView, canAutoInstall: manage && repair,
    canInstall: manage && (first || repair || installed && state === 'error'), permissions: status?.permissions || null};
}

export function useLegacyDesktop(server, requested) {
  return hasLegacyDesktop(server) && requested === (platformOf(server) === 'windows' ? 'rdp' : 'vnc');
}
