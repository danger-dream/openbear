import {onBeforeUnmount} from 'vue';
import {isGateway, onSessionEnd, pageSession, validatePageSession} from './sessionBoundary.js';

// One module realm per workspace document. Never use storage, the HTTP cache or
// a shared worker for these previews. A ticket belongs to one visit and one
// verified owner. Clearing invalidates outstanding writers as well as readers.
export function createWorkspaceCache({maxEntries = 16, maxChars = 2_000_000, ttl = 300_000, now = Date.now} = {}) {
  const entries = new Map();
  let generation = 0, chars = 0, owner = '', verified = false;
  function remove(key) {
    chars -= entries.get(key)?.text.length || 0;
    entries.delete(key);
  }
  function clear() { generation++; entries.clear(); chars = 0; }
  function pause() { generation++; verified = false; }
  function bind(identity) {
    if (!identity || (owner && identity !== owner)) { pause(); clear(); return false; }
    owner = identity;
    verified = true;
    return true;
  }
  function begin(key) {
    if (!key) return null;
    const current = generation, prior = verified && entries.get(key);
    if (prior) {
      remove(key);
      if (now() - prior.time < ttl) { entries.set(key, prior); chars += prior.text.length; }
    }
    return {
      preview: verified && entries.has(key) ? JSON.parse(prior.text) : null,
      save(data) {
        if (current !== generation || !verified) return;
        remove(key);
        if (!data) return;
        const text = JSON.stringify(data);
        if (text.length > maxChars / 2) return;
        entries.set(key, {text, time: now()});
        chars += text.length;
        while (entries.size > maxEntries || chars > maxChars) remove(entries.keys().next().value);
      },
    };
  }
  return {begin, clear, pause, bind, remove};
}

let cache, verify, verifying;
const onDiscard = new Set(), onResume = new Set();
export function workspaceSnapshot(key) {
  const ticket = cache?.begin(key);
  if (!ticket || !verifying) return ticket;
  // A fast first GET may finish before /auth/session. Neither block rendering
  // nor publish the result before the owning account is known.
  const check = verifying;
  return {preview:ticket.preview, save(data) { void check.then(ok => { if (ok) ticket.save(data); }); }};
}
export function forgetSnapshot(key) { cache?.remove(key); }
export function verifyingWorkspace() { return Boolean(verifying); }
export function verifyWorkspace() { return verify?.() ?? Promise.resolve(false); }
export function discardWorkspaceCache() {
  cache?.clear();
  for (const release of onDiscard) release();
}
export function useWorkspaceRefresh(refresh, release) {
  if (!cache) return;
  if (refresh) onResume.add(refresh);
  if (release) onDiscard.add(release);
  onBeforeUnmount(() => { onResume.delete(refresh); onDiscard.delete(release); });
}

// Native partitions cookies by workspace. Check the actual account again on
// return, independently of connection status. A temporary failure is not a
// logout. A legacy controller without an owner key gets no snapshot reuse.
export function startWorkspaceCache(browser = window) {
  const store = cache = createWorkspaceCache();
  const page = browser.document;
  let pending, idleTimer, retryTimer, hiddenAt, stopped = false, paused = false, resumeId = 0;
  function pause() {
    paused = true;
    hide();
  }
  function unlock() { paused = false; } // The following online event verifies the same owner again.
  function revoke() {
    paused = true;
    discardWorkspaceCache();
    store.pause();
    browser.dispatchEvent(new browser.Event('openbear:session-ended'));
  }
  function check() {
    if (stopped || paused || page.hidden || pageSession.blocked) return Promise.resolve(false);
    if (pending) return verifying;
    browser.clearTimeout(retryTimer);
    const request = pending = new AbortController();
    const timer = browser.setTimeout(() => request.abort(), 6000);
    verifying = (async () => {
      try {
        let identity;
        if (isGateway()) {
          if (!await validatePageSession()) return false;
          identity = [pageSession.mode, pageSession.instanceId, pageSession.username];
        } else {
          const response = await browser.fetch('/api/auth/session', {
            cache:'no-store', redirect:'error', credentials:'same-origin', signal:request.signal,
          });
          if (request.signal.aborted) return false;
          if (response.status === 401) { revoke(); return false; }
          if (!response.ok) return false;
          const info = await response.json();
          if (request.signal.aborted || info?.ok !== true) return false;
          if (info.authenticated === false || (info.mode && info.mode !== pageSession.mode)) { revoke(); return false; }
          if (info.chatId == null) { store.pause(); return true; }
          identity = [pageSession.mode, String(info.chatId)];
        }
        if (request.signal.aborted || pageSession.blocked) return false;
        if (!store.bind(JSON.stringify([browser.location.origin, ...identity]))) { revoke(); return false; }
        return true;
      } catch { return false; }
    })().then(ok => {
      if (!ok && pending === request && !paused && !stopped && !pageSession.blocked) {
        store.pause();
        // A controller can still be restarting when the window is shown. The
        // network need not transition through 'offline' for this to recover.
        retryTimer = browser.setTimeout(resume, 15_000);
      }
      return ok;
    }).finally(() => {
      browser.clearTimeout(timer);
      if (pending === request) pending = verifying = null;
    });
    return verifying;
  }
  verify = check;
  function hide() {
    resumeId++;
    browser.clearTimeout(retryTimer);
    pending?.abort(); pending = verifying = null;
    store.pause();
    hiddenAt = Date.now();
    browser.clearTimeout(idleTimer);
    idleTimer = browser.setTimeout(() => {
      if (page.hidden) { discardWorkspaceCache(); hiddenAt = null; }
    }, 300_000);
  }
  async function resume() {
    if (page.hidden || stopped) return;
    const visit = ++resumeId;
    browser.clearTimeout(idleTimer);
    if (hiddenAt && Date.now() - hiddenAt >= 300_000) discardWorkspaceCache();
    hiddenAt = null;
    if (await check() && !page.hidden && !stopped && visit === resumeId) for (const refresh of onResume) refresh();
  }
  function visible() { if (page.hidden) hide(); else void resume(); }
  const unsubscribe = onSessionEnd(discardWorkspaceCache);
  browser.addEventListener('obd:workspace-pause', pause);
  browser.addEventListener('obd:workspace-resume', unlock);
  browser.addEventListener('obd:clear-cache', discardWorkspaceCache);
  browser.addEventListener('online', resume);
  page.addEventListener('visibilitychange', visible);
  if (page.hidden) hide(); else void check();
  return () => {
    stopped = true;
    pending?.abort(); browser.clearTimeout(idleTimer); browser.clearTimeout(retryTimer);
    browser.removeEventListener('obd:workspace-pause', pause);
    browser.removeEventListener('obd:workspace-resume', unlock);
    browser.removeEventListener('obd:clear-cache', discardWorkspaceCache);
    browser.removeEventListener('online', resume);
    page.removeEventListener('visibilitychange', visible);
    unsubscribe(); store.pause(); store.clear();
    if (cache === store) cache = verify = verifying = null;
  };
}
