// A hint for the next system dialog, never permission to write a path. The
// browser still owns the original request, streaming, cookies and Blob lifetime.
function saveHint(prepare, {name = '', directory = 'ask'} = {}) {
  if (typeof name !== 'string' || /[\\/\0]/.test(name) || !['ask', 'downloads', 'documents'].includes(directory)) return false;
  try { return prepare({name, directory}) === true; } catch { return false; }
}

function localDownload(win, href) {
  try {
    const url = new URL(href, win.location.href);
    if (!['http:', 'https:', 'blob:'].includes(url.protocol) || url.origin !== win.location.origin || url.username || url.password) return null;
    return url;
  } catch { return null; }
}

export function browserFiles(files, win) {
  const prepare = files.prepareSave;
  if (prepare) files.prepareSave = options => saveHint(prepare, options);
  let activating = false;
  // The navigate event runs during the actual download (after click handlers),
  // including detached <a download> elements used for generated content. Do not
  // prevent default or click again. Non-download navigations have a null name.
  const navigation = win?.navigation;
  if (navigation?.addEventListener && navigation.removeEventListener) {
    files.onDownload = callback => {
      function request(event) {
        if (activating || event.defaultPrevented || typeof event.downloadRequest !== 'string') return;
        const url = localDownload(win, event.destination.url);
        if (url) callback({name: event.downloadRequest, source: url.protocol === 'blob:' ? 'blob' : 'url'});
      }
      navigation.addEventListener('navigate', request);
      return () => navigation.removeEventListener('navigate', request);
    };
  }

  if (!win?.document?.createElement) return;
  // Explicit SDK callers and existing links share the same save mechanism. No
  // await before click: a rejected or unavailable hint still uses the browser.
  files.download = (href, {name = '', directory = 'ask'} = {}) => {
    if (!href || !localDownload(win, href)) return false;
    const link = win.document.createElement('a');
    link.href = href;
    link.download = name;
    link.hidden = true;
    win.document.body.appendChild(link);
    try {
      activating = true;
      files.prepareSave?.({name, directory});
      link.click();
      return true;
    } finally { activating = false; link.remove(); }
  };
  if (win.URL?.createObjectURL && win.URL.revokeObjectURL) {
    files.save = (blob, options) => {
      const url = win.URL.createObjectURL(blob);
      try { return files.download(url, options); }
      // Some mobile browsers resolve the URL after the click returns.
      finally { win.setTimeout(() => win.URL.revokeObjectURL(url), 60000); }
    };
  }
}
