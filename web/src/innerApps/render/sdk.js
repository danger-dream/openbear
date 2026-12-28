import {htmlPreviewDocument} from '../../artifacts/htmlPreview.js';

import {localSdk} from './localSdk.js';
export {localSdk};

function bootFrame(mountId, install) {
  const channel = new MessageChannel();
  const port = channel.port1;
  let out = 1, incoming = 0, apply, remeasure, identifier = 0;
  const requests = new Map();
  const watches = new Map();
  function send(type, payload) {
    port.postMessage({mountId, seq: ++out, type, payload});
  }
  function request(type, payload) {
    const id = ++identifier;
    const promise = new Promise((resolve, reject) => {
      requests.set(id, {resolve, reject});
      send(type, {...payload, id});
    });
    // A declined operation is not a rendering failure, even if the app did
    // not await the result. Explicit callers can still handle the rejection.
    promise.catch(() => {});
    return promise;
  }
  function start({data, state, context, source}) {
    // Re-open only our own sandbox. This gives normal parser ordering to complete
    // HTML documents and to fragments with scripts that synchronously use ob.data.
    document.open();
    let failed = false;
    function error() {
      if (!failed) send('error', null);
      failed = true;
    }
    window.addEventListener('error', error);
    window.addEventListener('unhandledrejection', error);
    document.write(source.prefix);
    const update = install(data, state, context, (type, value) =>
      type === 'state' ? request('state', {value}) : send(type, value));
    document.documentElement.toggleAttribute('data-ob-inline', !!context.inline);
    apply = next => {
      document.documentElement.toggleAttribute('data-ob-inline', !!next.inline);
      update(next);
    };
    const ob = window.ob;
    ob.ask = options => request('ask', options);
    ob.call = (operation, args = {}) => request('call', {operation, args});
    ob.watch = (runId, after, fn) => {
      if (typeof after === 'function') { fn = after; after = 0; }
      if (typeof fn !== 'function') throw TypeError('需要提供回调');
      const id = ++identifier;
      watches.set(id, fn);
      send('watch', {id, runId, after: after ?? 0});
      return () => {
        if (watches.delete(id)) send('unwatch', {id});
      };
    };
    document.write(source.html);
    document.close();
    // A dual-scheme body otherwise resolves light-dark() against the OS even
    // when the chat uses the opposite theme. Keep explicitly fixed pages intact.
    if (document.body) {
      const schemes = getComputedStyle(document.body).colorScheme.split(/\s+/);
      if (schemes.includes('light') && schemes.includes('dark')) document.body.style.colorScheme = 'inherit';
    }
    let last = 0, frame = 0;
    function measure() {
      frame = 0;
      const body = document.body;
      if (!body) return;
      const style = getComputedStyle(body);
      const size = Math.ceil(Math.max(body.offsetHeight, body.scrollHeight) + parseFloat(style.marginTop) + parseFloat(style.marginBottom));
      if (size && size !== last) { last = size; send('size', size); }
    }
    remeasure = () => { last = 0; measure(); };
    const observer = new ResizeObserver(() => {
      if (!frame) frame = requestAnimationFrame(measure);
    });
    if (document.body) observer.observe(document.body);
    // The workspace stages a replacement invisibly. Chromium can suspend
    // animation frames in that iframe until the host gets this first signal.
    setTimeout(() => {
      measure();
      if (!failed && document.body && (last || document.body.innerText.trim())) send('ready', 1);
      else error();
    }, 0);
  }
  port.onmessage = ({data}) => {
    if (data?.mountId !== mountId || !Number.isSafeInteger(data.seq) || data.seq <= incoming) return;
    incoming = data.seq;
    const {type, payload} = data;
    if (type === 'init' && !apply && payload.version === 1) start(payload);
    else if (type === 'context') apply?.(payload);
    else if (type === 'measure') remeasure?.();
    else if (type === 'reply') {
      const record = requests.get(payload.id);
      requests.delete(payload.id);
      if (payload.error) record?.reject(new Error(payload.error));
      else record?.resolve(payload.value);
    } else if (type === 'task') {
      const fn = watches.get(payload.id);
      if (payload.done) watches.delete(payload.id);
      fn?.(payload.value);
    }
  };
  parent.postMessage({mountId, type: 'ob:hello', seq: out, payload: {version: 1}}, '*', [channel.port2]);
}

export const pagePrefix = htmlPreviewDocument(`<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>
:root{--ob-bg:var(--ob-chat-panel);--ob-fg:var(--ob-chat-text);--ob-text:var(--ob-chat-text);--ob-muted:var(--ob-chat-subtle);--ob-border:var(--ob-chat-border);--ob-accent:#08796e}
:root.dark{--ob-accent:#53cfba}
body{font:14px/1.5 -apple-system,'PingFang SC','Noto Sans CJK SC',sans-serif;color:var(--ob-fg);overflow-wrap:anywhere}
input,textarea,select,button{font:inherit;max-width:100%;accent-color:var(--ob-accent)}
button{cursor:pointer}
img,svg,video,canvas{max-width:100%}
/* Let the browser chain vertical scroll at the edge of inline pages, except while a modal owns it. */
:root[data-ob-inline]:not(:has(:is(dialog[open],[aria-modal="true"]:not([hidden]),:popover-open))),
:root[data-ob-inline]:not(:has(:is(dialog[open],[aria-modal="true"]:not([hidden]),:popover-open))) *{overscroll-behavior-y:auto!important}
@media(pointer:coarse),(max-width:600px){input,select,textarea{font-size:16px!important}button,select{min-height:38px}}
</style>`);

export function bootstrap(mountId) {
  return htmlPreviewDocument(`<script>(${bootFrame})(${JSON.stringify(mountId)},${localSdk})</script>`);
}
