import {native} from '../native/index.js';

// A browser tab keeps its own sizing rules. Only a dedicated viewer can
// report decoded dimensions and the local chrome around the remote surface.
export function desktopWindow(serverId, protocol) {
  const host = native();
  if (host.role !== 'viewer' || !host.supports('window.reportContentSize')) return null;
  const key = `openbear.obd.display.${protocol}.${serverId}`;
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(key)) || {}; } catch {}
  let last = '';
  return {
    saved,
    save(profile) {
      try { localStorage.setItem(key, JSON.stringify(profile)); } catch {}
    },
    report(stage, source, follow = false) {
      if (!stage?.clientWidth || !stage.clientHeight || document.fullscreenElement || !source?.width || !source.height) return;
      const style = getComputedStyle(stage);
      const padX = window.innerWidth - stage.clientWidth + (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const padY = window.innerHeight - stage.clientHeight + (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
      const {width, height} = source;
      const signature = [protocol, width, height, padX, padY, follow, window.devicePixelRatio].join(':');
      if (last === signature) return;
      last = signature;
      host.window.reportContentSize({key:protocol, width, height, padX, padY, follow});
    },
  };
}
