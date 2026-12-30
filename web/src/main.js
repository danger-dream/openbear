import "./browserCompatibility.js"; // API fallbacks must run before application/vendor evaluation.
import "./monaco-worker.js"; // 配置 Monaco worker，仍早于 monaco-editor 求值。
import "./pwa/bootstrap.js"; // Capture install events before the app (including lazy Settings) starts.
import { isInstalledMobile } from './pwa/install.js';
import {native} from './native/index.js';
import "./theme.js";
import { createApp } from "vue";
import { installGlobalComponents } from "virtual:openbear-global-components";
import "element-plus/dist/index.css";
import "element-plus/theme-chalk/dark/css-vars.css";
import { initializePageSession, pageSession } from './sessionBoundary.js';
import "./style.css";
import "./dark-theme.css";
import "./admin-mobile.css";
import "./mobile-overlays.css";
import "./mobile-inputs.css";
import './sessionBoundary.css';

let app;
const root = document.getElementById('app');
function showBoundary(message, retry = false, reload = false) {
  app?.unmount(); app = null;
  root.replaceChildren();
  const panel = document.createElement('section');
  panel.className = 'session-boundary';
  panel.setAttribute('role', 'alert');
  const text = document.createElement('p'); text.textContent = message;
  const button = document.createElement('button'); button.type = 'button';
  button.textContent = reload ? '重新载入页面' : retry ? '重试连接' : '前往登录页';
  button.onclick = reload ? () => window.location.reload() : retry ? start : () => window.location.assign('/login');
  panel.append(text, button); root.append(panel);
}
window.addEventListener('openbear:session-ended', () => showBoundary('当前页面登录已失效或账号已切换，已停止请求并清理本页。请从登录页重新进入；不会自动切换身份或重发操作。'));
async function start() {
  let loadingApp = false;
  try {
    if (window.location.pathname === '/inner-app-share') {
      const {default: Guest} = await import('./innerApps/share/Guest.vue');
      app = createApp(Guest);
      installGlobalComponents(app);
      app.mount('#app');
      return;
    }
    await initializePageSession();
    if (!pageSession.initialized) return;
    if (pageSession.blocked) { showBoundary('此页面或通知不属于当前登录，请从登录页重新进入。'); return; }
    const desktop = window.location.pathname === '/servers' && new URLSearchParams(window.location.search).has('desktop');
    const host = native();
    const innerApp = host.supports('window.onInnerTarget') && window.location.pathname === '/' &&
      new URLSearchParams(window.location.search).get('page') === 'inner-app';
    const preferences = host.role === 'panel' && host.supports('panel.onRoute') && host.supports('panel.rendered');
    if (preferences) {
      document.documentElement.classList.add('obd', 'obd-preferences', host.platform === 'mac' ? 'obd-mac' : host.platform === 'windows' ? 'obd-win' : 'obd-linux');
    }
    loadingApp = true;
    const {default: App} = innerApp ? await import('./innerApps/shell/AppWindow.vue')
      : preferences ? await import('./views/DesktopSettings.vue')
      : desktop && !isInstalledMobile(window) ? await import('./servers/DesktopPage.vue') : await import('./App.vue');
    if (pageSession.blocked) return;
    loadingApp = false;
    app = createApp(App);
    installGlobalComponents(app);
    app.mount('#app');
  } catch {
    if (pageSession.blocked) return;
    // Retrying a rejected dynamic import of yesterday's URL cannot get a new
    // entry document. Offer a manual reload only; never a boot/reload loop.
    if (loadingApp) showBoundary('页面资源加载失败，可能已被新版本替换。请确认网络连接后重新载入。', true, true);
    else showBoundary('无法连接服务，请检查网络后重试。', true);
  }
}
void start();
