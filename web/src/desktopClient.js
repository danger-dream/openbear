import {native} from './native/index.js';

// Only the workspace uses desktop navigation and key labels. A settings panel
// or remote viewer can have its own capabilities without becoming a workspace.
export function desktopProfile(host = native()) {
  const desktopClient = host.role === 'application';
  const macClient = desktopClient && host.platform === 'mac';
  function shortcut(label) {
    if (!macClient) return label;
    return label.replace('Ctrl+Y', '⇧⌘Z').replace('Ctrl+Shift+', '⇧⌘').replace('Ctrl+Alt+', '⌥⌘').replace('Ctrl+', '⌘');
  }
  return {desktopClient, macClient, shortcut};
}
export const {desktopClient, macClient, shortcut} = desktopProfile();

const DOWNLOAD_SUCCESS_MS = 3000;
export function watchDesktopDownloads(display, sdk = native()) {
  let timer;
  const stop = sdk.transfers.observe?.(snapshot => {
    clearTimeout(timer);
    if (!snapshot || snapshot.completedAt === undefined) return display(snapshot);
    const {count, completedAt} = snapshot;
    // A tiny transfer can finish between snapshots. A reloaded workspace gets
    // only the time left since success, not a fresh three seconds on each event.
    const age = Date.now() - completedAt;
    const completed = !count && completedAt > 0 && age >= 0 && age < DOWNLOAD_SUCCESS_MS;
    if (completed) timer = setTimeout(() => display({...snapshot, completed:false}), DOWNLOAD_SUCCESS_MS - age);
    display({...snapshot, completed});
  });
  // Leave an empty name empty so the response can supply its original filename.
  // Keep the system dialog for both generated content and streamed downloads.
  const stopSaving = sdk.files.prepareSave && sdk.files.onDownload?.(({name}) => {
    sdk.files.prepareSave({name, directory:'ask'});
  });
  return () => { clearTimeout(timer); stop?.(); stopSaving?.(); };
}

// Match the Download History window, including large file transfers.
function bytes(n) {
  const units = ['B','KB','MB','GB','TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${Number(n.toFixed(n < 100 ? 1 : 0))} ${units[i]}`;
}

export function transferProgress({received, total, verifying}) {
  const measured = Number.isFinite(received) && received >= 0;
  if (!measured || !Number.isFinite(total) || total <= 0 || verifying) {
    const amount = measured ? `已接收 ${bytes(received)}` : '总大小未知';
    return {amount, description: amount};
  }
  const value = Math.min(100, 100 * received / total);
  const amount = `${bytes(received)} / ${bytes(total)}`;
  const percent = `${Math.floor(value)}%`;
  return {amount, value, percent, description: `${amount}，${percent}`};
}

export function clientUpdateLabel(update) {
  const version = update?.target ? `v${update.target}` : '';
  switch (update?.state) {
    case 'pending': return {mode:'restart', status:'客户端待重启', action:'前往重启',
      text:`${version || '更新'} 已就绪，${update.packageUpdate ? '退出客户端时安装' : '重启客户端后生效'}`};
    case 'downloading': {
      const status = (update.paused ? '已暂停下载' : update.verifying ? '正在校验' : '正在下载') + (update.packageUpdate ? '客户端安装包' : '客户端更新');
      return {mode:'transfer', status, text:`${status} ${version}`.trim(), action:'查看详情', progress:transferProgress(update)};
    }
    case 'available': return {mode:'update', status:'客户端有更新', text:`有可用更新 ${version}`.trim(), action:'查看更新'};
    case 'mismatch': return {mode:'update', status:'客户端有新构建', text:`${version || '当前版本'} 有新构建`, action:'查看更新'};
    case 'runtime': return update.canInstall
      ? {mode:'update', status:'客户端有整包更新', text:`有可用的整包更新 ${version}`.trim(), action:'查看更新'}
      : {mode:'update', status:'需要更新安装包', text:`${version || '新版本'} 需要更新安装包`, action:'查看安装包'};
    case 'checking': return {text:'正在检查更新…'};
    case 'current': return {text:'已是最新版本'};
    case 'skipped': return {text:'已跳过上次回退的版本'};
    case 'error': return {mode:'error', status:'客户端更新失败', text:'更新检查或下载未完成', action:'查看详情'};
    case 'withdrawn': return {text:'该版本已撤回'};
    case 'ahead': return {text:'当前版本高于可用版本'};
    case 'unavailable': return {text:'暂时没有可用版本'};
    default: return {text:'', action:update?'关于与更新':'客户端设置'};
  }
}
