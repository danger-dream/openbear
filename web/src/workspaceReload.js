import {onBeforeUnmount} from 'vue';
import {assetBase} from './assetBase.js';
import {contextFetch} from './sessionBoundary.js';
import {frontendMismatch} from './versionSync.js';

// Owned by the document, including mounted assistant and deactivated server
// editors. Check live state, not the contents of text fields or a sticky bit.
const blockers = new Set();
export function useReloadBlocker(check) {
  blockers.add(check);
  onBeforeUnmount(() => blockers.delete(check));
}
export function reloadBlockReason(browser = window) {
  for (const check of blockers) {
    const reason = check();
    if (reason) return reason;
  }
  // Reuse the same cancellable probe used by the desktop shell. It covers
  // resource, note, cron and webhook editors without submitting a form.
  return browser.dispatchEvent(new browser.Event('beforeunload', {cancelable:true}))
    ? '' : '还有未保存的编辑。请先保存或取消修改。';
}

const offline = '暂时无法连接主控。当前页面已保留，请恢复连接后重试。';
const unavailable = '页面资源暂不可用。请稍后重试，当前页面已保留。';

// A ready version can race promotion of index.html, or a rollback between
// opening and accepting the dialog. Verify this window's entry, not /login,
// a redirected site, another gateway instance, or a stale cached document.
export async function checkReloadEntry(expectedBuild, signal, browser = window) {
  const options = {cache:'no-store', redirect:'error', credentials:'same-origin', signal};
  const response = await browser.fetch(browser.location.href, options);
  if (!response.ok) return false;
  const doc = new browser.DOMParser().parseFromString(await response.text(), 'text/html');
  const actual = doc.querySelector('meta[name="openbear-build"]')?.content;
  if (expectedBuild && actual && actual !== expectedBuild) return false;
  const base = assetBase(browser);
  const source = Array.from(doc.querySelectorAll('script[type="module"][src]'), el => el.getAttribute('src'))
    .find(path => path.startsWith(base + 'assets/') || path === base + 'src/main.js');
  if (!source || !doc.getElementById('app')) return false;
  const modules = [source, ...Array.from(doc.querySelectorAll('link[rel="modulepreload"][href]'), el => el.getAttribute('href'))
    .filter(path => /\/App-[^/]+\.js$/.test(path))];
  return (await Promise.all(modules.map(async path => {
    const url = new URL(path, browser.location.href);
    if (url.origin !== browser.location.origin || !(url.pathname.startsWith(base + 'assets/') || url.pathname === base + 'src/main.js')) return false;
    const asset = await browser.fetch(url.href, {...options, method:'HEAD'});
    return asset.ok && /javascript|ecmascript/i.test(asset.headers.get('content-type') || '');
  }))).every(Boolean);
}

export async function reloadReadiness(target, resourceFailed, browser = window) {
  if (browser.navigator.onLine === false) return offline;
  const controller = new AbortController(), {signal} = controller;
  const timer = browser.setTimeout(() => controller.abort(), 8000);
  try {
    const response = await contextFetch('/api/system/version', {cache:'no-store', redirect:'error', credentials:'same-origin', signal});
    let buildId;
    if (response.ok) {
      const snapshot = await response.json();
      const next = frontendMismatch(snapshot);
      if (snapshot.ok === false || !['idle','done','checking'].includes(snapshot.phase || 'idle')) return '主控仍在更新，请稍后重试。';
      if (next !== target && !resourceFailed) return '主控版本又有变化，请核对后重试。';
      buildId = snapshot.frontend?.buildId;
    } else if (!resourceFailed || response.status !== 404) return offline;
    return await checkReloadEntry(buildId, signal, browser) && !signal.aborted ? '' : unavailable;
  } catch { return offline; }
  finally { browser.clearTimeout(timer); }
}
