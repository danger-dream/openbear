import {assetUrl} from './assetBase.js';

export const FRONTEND_BUILD = {
  buildId: typeof __OPENBEAR_BUILD_ID__ === "string" ? __OPENBEAR_BUILD_ID__ : "",
  version: typeof __OPENBEAR_VERSION__ === "string" ? __OPENBEAR_VERSION__ : "",
};

// The asset can change during installation. Use it only to request an
// authoritative version snapshot, never to prompt or reload on its own.
export function watchFrontendBuild(knownId, checkVersion, browser = window) {
  const url = assetUrl('assets/build-id.txt', browser);
  let pending;
  async function check() {
    if (browser.document.visibilityState !== 'visible' || pending) return;
    const controller = new AbortController();
    pending = controller;
    const timeout = browser.setTimeout(() => controller.abort(), 4000);
    try {
      const response = await browser.fetch(url, {cache: 'no-store', redirect: 'error', signal: controller.signal});
      if (!response.ok) return;
      const id = (await response.text()).trim();
      if (!controller.signal.aborted && browser.document.visibilityState === 'visible'
          && /^[a-f0-9]{16}$/.test(id) && id !== knownId()) await checkVersion();
    } catch { /* Offline or an older server without the marker. Retry on the next tick. */ }
    finally {
      browser.clearTimeout(timeout);
      pending = null;
    }
  }
  const timer = browser.setInterval(check, 5000);
  return () => {
    browser.clearInterval(timer);
    pending?.abort();
  };
}

// A non-ready snapshot may show disk files before the paired update is committed.
// Result acknowledgement and which tab started the update are deliberately irrelevant.
export function frontendMismatch(snapshot, current = FRONTEND_BUILD) {
  if (!snapshot || !["idle", "done", "checking"].includes(snapshot.phase || "idle")) return null;
  const buildId = String(snapshot.frontend?.buildId || "");
  if (buildId && current.buildId) return buildId !== current.buildId ? buildId : "";
  const version = String(snapshot.version || "");
  return version && current.version && version !== current.version ? `version:${version}` : "";
}
