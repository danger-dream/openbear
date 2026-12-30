import {createNative} from './sdk.js';

// This is the only binding to the preload. Resolve one role, never pool
// authority from the controller, its settings panel and a standalone viewer.
const views = new WeakMap();
const browser = createNative({}, null);
const has = (object, key) => typeof object?.[key] === 'function';
const method = (object, key) => has(object, key) ? (...args) => object[key](...args) : undefined;

function event(win, name) {
  if (!has(win, 'addEventListener') || !has(win, 'removeEventListener')) return;
  return callback => {
    const listener = e => callback(e.detail);
    win.addEventListener(name, listener);
    return () => win.removeEventListener(name, listener);
  };
}

// Older preloads only register a callback. Keep one relay per document, not a
// retained component per mount. Prefer a real disposer as soon as one exists.
function relay(connect, replay = false) {
  if (!connect) return;
  const subscribers = new Set();
  let connected = false, detach, latest;
  return callback => {
    subscribers.add(callback);
    if (!connected) {
      connected = true;
      detach = connect((...args) => {
        if (replay) latest = args;
        for (const fn of subscribers) fn(...args);
      });
    } else if (latest) callback(...latest);
    return () => {
      if (!subscribers.delete(callback) || subscribers.size || typeof detach !== 'function') return;
      connected = false;
      latest = undefined;
      detach();
    };
  };
}

function transferObserver(win, app) {
  if (!has(app, 'downloadState')) return;
  return callback => {
    const initial = app.downloadState();
    // New hosts also send completed for old pages. Never let it override the
    // timestamp, including the explicit zero sent when opening a save dialog.
    const timed = Object.hasOwn(initial || {}, 'completedAt');
    function publish(state) {
      if (!state) return callback(null);
      const {count, shortcut, received, total} = state;
      callback({count, shortcut, received, total, ...(timed ? {completedAt:state.completedAt} : {completed:state.completed === true})});
    }
    const stop = event(win, timed ? 'obd:transfers' : 'obd:shortcuts')?.(() => publish(app.downloadState()));
    publish(initial);
    return () => stop?.();
  };
}

function application(win, app) {
  const message = relay(method(app, 'onSettingsEvent'));
  const create = method(app, 'createWindow');
  return {
    role: 'application', version:app.version,
    window: {
      create, openPreferences:method(app, 'openSettings'), openMenu:method(app, 'openMenu'),
      setAppearance:method(app, 'setAppearance'),
      onInnerEvent:relay(method(app, 'onInnerEvent')), onInnerTarget:relay(method(app, 'onInnerTarget'), true),
      postInnerEvent:method(app, 'postInnerEvent'),
    },
    sites: {open:method(app, 'openSite'), forget:method(app, 'forgetSite'), icon:method(app, 'siteIcon')},
    panel: {
      open:has(app, 'openUnifiedSettings') && (({section, setting} = {}) => app.openUnifiedSettings(section, setting)),
      publish:method(app, 'settingsStatus'), syncPreferences:method(app, 'syncPreferences'),
      onMessage:message && (callback => message((name, value) => callback({name, value}))),
    },
    notifications: {
      post:method(app, 'activity'), onAction:has(app, 'activity') && event(win, 'obd:open'),
      enabled:method(app, 'notificationsEnabled'), setEnabled:method(app, 'setNotificationsEnabled'),
      onChange:has(app, 'notificationsEnabled') && event(win, 'obd:notifications'),
    },
    device: {current:method(app, 'currentDevice'), onChange:has(app, 'currentDevice') && event(win, 'obd:device')},
    updates: {
      read:method(app, 'clientUpdate'), onChange:has(app, 'clientUpdate') && event(win, 'obd:client-update'),
      open:method(app, 'openClientUpdate'),
    },
    shortcuts: {
      read:has(app, 'newChatShortcut') && (() => ({newChat:app.newChatShortcut()})),
      onChange:has(app, 'newChatShortcut') && event(win, 'obd:shortcuts'),
    },
    transfers: {observe:transferObserver(win, app), open:method(app, 'openDownloads')},
    files: {pickDirectory:method(app, 'chooseDirectory'), prepareSave:method(app, 'prepareSave')},
    preview: {
      reserveHtml:has(app, 'previewHtml') && (() => {
        // A rejected reservation must never fall through to the old direct call.
        const open = has(app, 'reserveHtmlPreview') ? app.reserveHtmlPreview() : method(app, 'previewHtml');
        if (!open) return null;
        let used = false;
        return async ({title, html}) => {
          if (used) return false;
          used = true;
          return open(title, html);
        };
      }),
    },
  };
}

function panel(view) {
  return {
    role:'panel',
    panel: {
      onRoute:relay(method(view, 'connect'), true), rendered:method(view, 'rendered'),
      index:method(view, 'index'), back:method(view, 'back'), changed:method(view, 'changed'),
    },
    session: {requestLogout:method(view, 'logout'), expired:method(view, 'expired')},
    files: {
      listReferences:method(view, 'developmentFiles'),
      saveReference:has(view, 'downloadDevelopment') && (({revision, name}) => view.downloadDevelopment(revision, name)),
    },
  };
}

function viewer(view) {
  return {
    role:'viewer',
    window: {
      reportContentSize:has(view, 'reportSize') && (({key, width, height, padX, padY, follow}) =>
        view.reportSize(key, width, height, padX, padY, follow)),
    },
  };
}

export function nativeForWindow(win) {
  if (!win) return browser;
  const view = win.obdDesktop || win.obdSettings || win.obd;
  const cached = views.get(win);
  if (cached && cached.view === view) return cached.sdk;
  const adapter = win.obdDesktop ? viewer(view) : win.obdSettings ? panel(view) : view ? application(win, view) : {};
  if (view) {
    const platform = view.platform || (win.navigator?.platform?.startsWith('Mac') ? 'darwin' : '');
    adapter.platform = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : platform;
  }
  const sdk = createNative(adapter, win);
  views.set(win, {view, sdk});
  return sdk;
}
