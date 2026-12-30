import {native} from '../../native/index.js';
import {userDatabaseName} from '../../sessionBoundary.js';
import {randomUuid} from '../../utils/randomUuid.js';

export function hasAppWindows(host = native()) {
  return host.role === 'application' && host.supports('window.create') && host.supports('window.onInnerEvent');
}

export function appWindowSpec({appId, version, snapshot}, conversationUuid = '') {
  if (typeof appId !== 'string' || !/^[-a-zA-Z0-9_]{1,70}$/.test(appId)) return null;
  const target = new URLSearchParams();
  if (conversationUuid) target.set('conversation', conversationUuid);
  if (version != null) {
    if (!Number.isSafeInteger(version) || version < 1) return null;
    target.set('version', version);
    if (snapshot) target.set('snapshot', snapshot);
  }
  return {id: `inner-${appId}`, route: `/?page=inner-app&appId=${appId}#${target}`, reuse: true, remember: true,
    width: 1080, height: 760, minWidth: 420, minHeight: 320};
}

export function windowTarget(hash) {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const version = params.has('version') ? Number(params.get('version')) : undefined;
  return {conversationUuid: params.get('conversation') || '', version, snapshot: params.get('snapshot') || undefined};
}

// OBd's main and app windows share the same origin and session partition.
// Only send invalidations and owner changes, never user input or an ask.
function appChannel(appId) {
  try { return new window.BroadcastChannel(userDatabaseName(`openbear.inner-app.${appId}`)); }
  catch { return null; }
}
export function watchAppWindow(appId, receive) {
  const channel = appChannel(appId);
  if (!channel) return;
  channel.onmessage = event => receive(event.data);
  return () => channel.close();
}
export function notifyAppWindow(appId, message) {
  const channel = appChannel(appId);
  if (!channel) return;
  try { channel.postMessage(message); }
  catch { /* A notification failure must not undo a confirmed save or creation. */ }
  finally { channel.close(); }
}

// local:new is a reusable composer slot, not an identity. A window carries
// the handle of the particular draft it opened from, even during creation.
let draft;
const owners = new Map(), opening = new Map(); // one target per reusable app window
function currentDraft() {
  return draft ??= {handle:`local:${randomUuid()}`, conversationUuid:'local:new'};
}
export function trackAppDraft() {
  const source = currentDraft();
  return conversationUuid => {
    if (source !== draft) return;
    draft = null;
    source.conversationUuid = conversationUuid;
    for (const [appId, owner] of owners) if (owner === source) syncAppWindowOwner(appId);
  };
}
export function discardAppDraft() {
  if (!draft) return;
  draft.conversationUuid = null;
  for (const [appId, owner] of owners) if (owner === draft) owners.delete(appId);
  draft = null;
}
export function appWindowOwner(appId, handle) {
  if (typeof handle !== 'string') return null;
  if (!handle.startsWith('local:')) return handle;
  const owner = owners.get(appId);
  return owner?.handle === handle ? owner.conversationUuid : null;
}
export function syncAppWindowOwner(appId) {
  const owner = owners.get(appId);
  if (owner && owner !== draft) notifyAppWindow(appId, {type:'promoted', ...owner});
}

// Start the host call inside the click, before a view switch or a network request.
export function openAppWindow(detail, conversationUuid) {
  const host = native();
  if (!hasAppWindows(host)) return null;
  const owner = conversationUuid === 'local:new' ? currentDraft() : null;
  const spec = appWindowSpec(detail, owner?.handle ?? conversationUuid);
  if (!spec) return null;
  const {appId} = detail;
  // A failed launch falls back in-page; it must not steal the old window's
  // owner. Reuse can also finish before the first window's loadURL resolves.
  const pending = host.window.create(spec).catch(() => false);
  opening.set(appId, pending);
  return pending.then(opened => {
    if (opening.get(appId) !== pending) return opened;
    opening.delete(appId);
    if (opened) {
      if (owner?.conversationUuid) {
        owners.set(appId, owner);
        syncAppWindowOwner(appId);
      } else owners.delete(appId);
    }
    return opened;
  });
}
