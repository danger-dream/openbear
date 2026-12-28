import {acceptMessage, askRequest, objectIssue, plain, selectionFor, STATE_LIMIT, validObject} from './guards.js';
import {bootstrap, pagePrefix} from './sdk.js';
import {activeRunLabel} from '../runStatus.js';

const palette = ['bg', 'panel', 'text', 'subtle', 'line', 'border', 'bubble', 'button', 'button-text', 'hover', 'selected'];
function snapshot(value) {
  return JSON.parse(JSON.stringify(value ?? {}));
}

export function connectPage(frame, doc, state, readonly, emit, prompt) {
  const mountId = crypto.getRandomValues(new Uint32Array(4)).join('-');
  const shell = frame.closest?.('.ia-frame');
  let access = doc.ownerAccess;
  function updateAccess({detail}) {
    if (detail.appId === doc.appId && detail.version === doc.version) access = detail.access;
  }
  const actions = new Map();
  if (!readonly && Array.isArray(doc.manifest?.actions)) {
    for (const action of doc.manifest.actions) {
      if (action?.enabled === false || action?.authorized === false) continue;
      if (typeof action?.name === 'string' && /^[\p{L}\p{N}_.:-]{1,100}$/u.test(action.name)) actions.set(action.name, action);
    }
  }
  let port, seq = 0, incoming = 1, closed = false, ready = false, pending = null, busy = false;
  let selection = null, numeric = null, lastId = 0, raf = 0, height = 0, lastContext = '';
  let fullscreen = !!shell?.classList.contains('full');
  let windowStart = 0, messages = 0, startupCall = null, initialIssue = '';
  const subscriptions = new Map();
  const runs = new Set();
  const timeout = setTimeout(() => fail('网页未能在 5 秒内打开'), 5000);
  const resize = new ResizeObserver(schedule);
  const theme = new MutationObserver(schedule);
  function context() {
    const style = getComputedStyle(frame);
    const colors = {};
    for (const key of palette) {
      const name = '--ob-chat-' + key;
      const value = style.getPropertyValue(name).trim();
      if (value) colors[name] = value;
    }
    const safeArea = {};
    for (const edge of ['top', 'bottom', 'left', 'right']) safeArea[edge] = parseFloat(style.getPropertyValue('--ia-safe-' + edge)) || 0;
    return {theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light', safeArea,
      width: frame.clientWidth, height: frame.clientHeight, fontSize: parseFloat(style.fontSize),
      inline: !!shell?.classList.contains('inline'),
      viewportHeight: Math.round(window.visualViewport?.height || window.innerHeight),
      touch: matchMedia('(pointer:coarse)').matches, colors, readonly,
      capabilities: {ask: !readonly, state: !readonly, call: !!actions.size, watch: !readonly, operations: [...actions.keys()]}};
  }
  function schedule() {
    if (raf || closed) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      // A viewport-sized page must not write its fullscreen height back to chat.
      const full = !!shell?.classList.contains('full');
      if (fullscreen && !full) send('measure');
      if (height && !full && !fullscreen) frame.style.height = height + 'px';
      height = 0;
      fullscreen = full;
      const value = context();
      const text = JSON.stringify(value);
      if (lastContext !== text) send('context', value);
      lastContext = text;
    });
  }
  function cleanup() {
    closed = true;
    startupCall = null;
    clearTimeout(timeout);
    cancelAnimationFrame(raf);
    resize.disconnect();
    theme.disconnect();
    window.removeEventListener('message', hello);
    window.removeEventListener('openbear:owner-access', updateAccess);
    window.visualViewport?.removeEventListener('resize', schedule);
    port?.close();
    prompt(null);
    for (const sub of subscriptions.values()) clearTimeout(sub.timer);
    subscriptions.clear();
  }
  function fail(message) {
    if (closed) return;
    cleanup();
    emit('error', message);
  }
  function hello(event) {
    if (closed || port || event.source !== frame.contentWindow || event.origin !== 'null' ||
      !acceptMessage(event.data, mountId, 0) || event.data.seq !== 1 || event.data.type !== 'ob:hello' || event.ports.length !== 1) return;
    if (event.data.payload?.version !== 1) return fail('网页接口版本不兼容');
    window.removeEventListener('message', hello);
    port = event.ports[0];
    port.onmessage = receive;
    port.onmessageerror = () => fail('网页数据无法读取');
    const initial = context();
    lastContext = JSON.stringify(initial);
    // No manifest, host credentials, bindings, app identity or file tree cross this boundary.
    initialIssue = objectIssue(state, STATE_LIMIT);
    send('init', {version: 1, context: initial, data: snapshot(doc.data), state: initialIssue ? {} : snapshot(state),
      source: {prefix: pagePrefix, html: doc.html}});
    theme.observe(document.documentElement, {attributes: true, attributeFilter: ['class', 'style']});
    if (shell) theme.observe(shell, {attributes: true, attributeFilter: ['class']});
    resize.observe(frame);
    window.visualViewport?.addEventListener('resize', schedule);
  }
  function send(type, payload) {
    if (closed) return;
    port.postMessage({mountId, seq: ++seq, type, payload});
  }
  function reply(id, value, error = '') {
    send('reply', {id, value, error});
  }
  function stop(id, error) {
    clearTimeout(subscriptions.get(id)?.timer);
    subscriptions.delete(id);
    if (error) send('task', {id, done: true, value: {state: 'error', error}});
    if (pending?.type === 'watch' && pending.id === id) { pending = null; prompt(null); }
  }
  function watch({id, runId, after}) {
    const sub = {after};
    subscriptions.set(id, sub);
    function poll() {
      if (closed || !subscriptions.has(id)) return;
      emit('task', {runId, after: sub.after, resolve(value) {
        if (closed || !subscriptions.has(id)) return;
        if (!value || (value.runId && value.runId !== runId) || (value.appId && value.appId !== doc.appId) ||
          (value.version && value.version !== doc.version) || !Number.isSafeInteger(value.seq) || value.seq < 0) {
          stop(id, '任务不属于当前应用版本或状态无效');
          return;
        }
        const done = !activeRunLabel(value.state);
        if (value.seq > sub.after || done) {
          const task = {runId};
          for (const key of ['seq', 'state', 'steps', 'progress', 'outputs', 'result', 'error', 'effectUnknown', 'reset']) {
            if (value[key] !== undefined) task[key] = value[key];
          }
          send('task', {id, value: snapshot(task), done});
          sub.after = value.seq;
        }
        if (done) stop(id);
        else sub.timer = setTimeout(poll, 1200);
      }, reject: () => stop(id, '暂时无法读取任务进度')});
    }
    poll();
  }
  function confirm(type, payload, details, action) {
    const record = {id: payload.id, type, ...details, respond(yes) {
      if (closed || pending !== record) return;
      pending = null;
      prompt(null);
      if (yes) action(yes);
      else if (type === 'watch') stop(payload.id, '已取消');
      else if (type === 'ask') reply(payload.id, false);
      else reply(payload.id, null, '已取消');
    }};
    pending = record;
    prompt(record);
  }
  function request(type, payload) {
    if (!plain(payload) || !Number.isSafeInteger(payload.id) || payload.id <= lastId) return;
    const {id, operation, args, runId, after} = payload;
    lastId = id;
    const refuse = message => type === 'watch' ? stop(id, message) : reply(id, null, message);
    if (readonly) return refuse('只读版本不可用');
    if (type === 'watch' && (typeof runId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(runId) ||
      !Number.isSafeInteger(after) || after < 0 || subscriptions.size >= 5)) return refuse('任务订阅无效');
    if (type === 'watch' && runs.has(runId)) return watch(payload);
    if (pending || busy) return refuse('请先处理当前请求');
    if (type === 'ask') {
      const value = askRequest(payload, selection);
      if (!value) return refuse('聊天请求无效');
      confirm(type, payload, value, () => { reply(id, true); emit('ask', value); });
    } else if (type === 'watch') {
      // A saved run id is data, not permission to query another operation.
      confirm(type, payload, {runId}, () => watch(payload));
    } else {
      const action = actions.get(operation);
      if (!action || !validObject(args, 4096)) return refuse('操作未登记或参数无效');
      const title = typeof action.title === 'string' ? action.title.slice(0, 100) : '';
      const slots = Array.isArray(action.requires) ? action.requires.map(r => r?.slot).filter(k => typeof k === 'string') : [];
      const scope = access?.scope;
      const query = access?.queries.includes(operation);
      function run(decision) {
        busy = true;
        emit('call', {operation, args, decision, scope, resolve(value) {
          busy = false;
          if (closed) return;
          if (typeof value?.runId === 'string') runs.add(value.runId);
          reply(id, snapshot(value));
        }, reject(error) {
          if (error?.code === 'permission_changed') access = null;
          busy = false;
          reply(id, null, '操作未完成，请检查授权与运行条件');
        }});
      }
      const remembered = () => scope && access?.scope === scope &&
        (access.mode === 'all' || (access.mode === 'read' && access.queries.includes(operation)));
      if (remembered()) {
        if (ready) return run('saved');
        // Only this mount's first saved request may wait for activation. The
        // host still checks the stage and the server rechecks the grant.
        busy = true;
        startupCall = () => {
          busy = false;
          if (remembered()) run('saved');
          else refuse('授权已变化，请重试');
        };
        return;
      }
      const queries = query ? access.queries.map(name => actions.get(name)?.title || name) : [];
      confirm(type, payload, {operation, title, args, slots, queries, custom: action.handler?.startsWith('python:')}, run);
    }
  }
  function receive({data}) {
    if (closed || !acceptMessage(data, mountId, incoming)) return;
    incoming = data.seq;
    const now = performance.now();
    if (now - windowStart > 1000) { windowStart = now; messages = 0; }
    if (++messages > 500) return fail('网页发出的请求过于频繁，已停止显示。');
    const {type, payload} = data;
    if (type === 'error') fail('网页脚本运行出错');
    else if (type === 'size' && Number.isSafeInteger(payload) && payload > 0) {
      height = Math.max(48, Math.min(2400, payload));
      schedule();
    } else if (type === 'ready' && payload === 1 && !ready) {
      ready = true;
      clearTimeout(timeout);
      emit('ready');
      if (initialIssue) emit('state', null, undefined, initialIssue);
      startupCall?.();
      startupCall = null;
    } else if (type === 'state' && !readonly && Number.isSafeInteger(payload?.id)) {
      const issue = objectIssue(payload.value, STATE_LIMIT);
      if (!ready) {
        // Script initialization can change its local copy, but opening a page
        // is never an instruction to replace the owner's persisted inputs.
        initialIssue ||= issue;
        reply(payload.id, false);
      } else emit('state', issue ? null : payload.value, saved => reply(payload.id, saved), issue);
    } else if (type === 'numeric' && !readonly) {
      numeric = selectionFor(doc, payload);
      selection = numeric;
      emit('select', selection);
    } else if (type === 'select') {
      // The same edit may trigger both input and change with the same malformed selection.
      const explicit = selectionFor(doc, payload);
      if (explicit || !payload) numeric = null;
      selection = explicit ?? numeric;
      emit('select', selection);
    } else if (type === 'unwatch' && Number.isSafeInteger(payload?.id)) stop(payload.id);
    else if (type === 'ask' || type === 'call' || type === 'watch') request(type, payload);
  }
  window.addEventListener('message', hello);
  if (!readonly && actions.size) window.addEventListener('openbear:owner-access', updateAccess);
  frame.srcdoc = bootstrap(mountId);
  return cleanup;
}
