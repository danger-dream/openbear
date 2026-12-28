import {browserFiles} from './browserFiles.js';

// Public, framework-independent adapter contract. A missing operation is absent,
// not a successful no-op. on* returns a disposer; transfers.observe also emits
// the initial snapshot synchronously so a reloaded view can rejoin a transfer.
const operations = {
  window: ['create', 'reportContentSize', 'openPreferences', 'openMenu', 'setAppearance'],
  files: ['pickDirectory', 'prepareSave', 'listReferences', 'saveReference'],
  preview: ['reserveHtml'],
  transfers: ['observe', 'open'],
  shortcuts: ['read', 'onChange'],
  notifications: ['post', 'onAction', 'enabled', 'setEnabled', 'onChange'],
  device: ['current', 'onChange'],
  updates: ['read', 'onChange', 'open'],
  panel: ['open', 'publish', 'onMessage', 'onRoute', 'rendered', 'index', 'back', 'changed'],
  session: ['requestLogout', 'expired'],
};

// Creation must start synchronously in the user action. Keep the payload
// declarative; the host still verifies activation, route and geometry itself.
const windowFields = ['id', 'route', 'title', 'width', 'height', 'minWidth', 'minHeight', 'x', 'y', 'resizable', 'remember', 'reuse'];
function windowCreator(create, win) {
  return async options => {
    if (typeof options?.route !== 'string' || !options.route || win?.navigator?.userActivation?.isActive === false) return false;
    if (win?.location?.href) {
      let url;
      try { url = new URL(options.route, win.location.href); } catch { return false; }
      if (!['http:', 'https:'].includes(url.protocol) || url.origin !== win.location.origin || url.username || url.password) return false;
    }
    const request = {};
    for (const key of windowFields) if (Object.hasOwn(options, key)) request[key] = options[key];
    return await create(request) === true;
  };
}

// The adapter supplies only the operations granted to this view. Never pass
// through an entire privileged object, an IPC channel, or a generic invoke().
export function createNative(adapter = {}, win = globalThis.window) {
  const available = new Set();
  const sdk = {
    role: adapter.role || 'browser', platform: adapter.platform || '', version: adapter.version || '',
    supports: capability => available.has(capability),
  };
  for (const [group, keys] of Object.entries(operations)) {
    const service = adapter[group];
    const methods = {};
    for (const key of keys) {
      if (typeof service?.[key] === 'function') methods[key] = service[key].bind(service);
    }
    if (group === 'window' && methods.create) methods.create = windowCreator(methods.create, win);
    if (group === 'files') browserFiles(methods, win);
    for (const method of Object.keys(methods)) available.add(`${group}.${method}`);
    sdk[group] = Object.freeze(methods);
  }
  return Object.freeze(sdk);
}
