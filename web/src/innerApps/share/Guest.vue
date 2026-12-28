<script setup>
import {onBeforeUnmount, onMounted, ref} from 'vue';
import GuestContent from './GuestContent.vue';

const doc = ref(null), expires = ref(0), error = ref(''), warning = ref(''), retry = ref(false);
const token = location.hash.slice(1);
const ended = '分享已到期、已撤销或访客会话已失效。';
let session, heartbeat, deadline;
const controller = new AbortController();
function stop(message) {
  clearTimeout(heartbeat);
  clearTimeout(deadline);
  controller.abort();
  doc.value = session = null;
  error.value = message;
  retry.value = false;
}
async function invoke(action, params={}) {
  let response, body;
  try {
    response = await fetch('./api/inner-app-guest', {
      method:'POST', mode:'same-origin', credentials:'omit', redirect:'error', cache:'no-store',
      referrerPolicy:'no-referrer', headers:{'Content-Type':'application/json'}, signal:controller.signal,
      body:JSON.stringify({action, ...params, session}),
    });
    body = await response.json();
  } catch { throw new Error('无法连接分享服务，请稍后重试。'); }
  if (response.status === 410) stop(ended);
  if (!response.ok) throw new Error(body.message || '操作暂时不可用。');
  return body;
}
function schedule(data) {
  if (controller.signal.aborted) return;
  clearTimeout(deadline);
  clearTimeout(heartbeat);
  expires.value = data.expiresAt;
  deadline = setTimeout(() => stop(ended), Math.min(2147483647, data.expiresAt - data.now));
  heartbeat = setTimeout(check, 15000);
}
async function check() {
  if (!session || document.hidden) return;
  try {
    schedule(await invoke('alive'));
    warning.value = '';
  } catch {
    if (!session) return;
    warning.value = '连接中断，正在重新核实分享状态。';
    heartbeat = setTimeout(check,15000);
  }
}
async function open() {
  error.value = '';
  retry.value = false;
  if (!/^[\w-]{43}$/.test(token)) return stop('分享链接不完整，请向分享者索取原链接。');
  try {
    const data = await invoke('open', {token});
    if (controller.signal.aborted) return;
    session = data.session;
    doc.value = data.doc;
    document.title = `${data.doc.title} · 访客视图`;
    schedule(data);
  } catch (e) {
    if (controller.signal.aborted) return;
    error.value = e.message;
    retry.value = true;
  }
}
function reload() { location.reload(); }
onMounted(() => {
  document.title = '访客视图';
  document.addEventListener('visibilitychange', check);
  window.addEventListener('hashchange', reload);
  open();
});
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', check);
  window.removeEventListener('hashchange', reload);
  stop('');
});
</script>

<template>
  <main class="visitor">
    <div class="page">
      <header>
        <span class="identity"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 6 0 0 1 16 0v2"/></svg>访客视图</span>
        <span v-if="doc">第 {{ doc.version }} 版 · {{ new Date(expires).toLocaleString('zh-CN',{month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit'}) }} 到期</span>
      </header>
      <template v-if="doc">
        <h1>{{ doc.title }}</h1>
        <p v-if="warning" role="status">{{ warning }}</p>
        <GuestContent :doc="doc" @error="error=$event" />
      </template>
      <p v-if="error" role="alert">{{ error }} <button v-if="retry" @click="open">重新连接</button></p>
      <p v-else-if="!doc" role="status">正在打开分享…</p>
    </div>
  </main>
</template>

<style scoped>
.visitor {box-sizing:border-box;height:100%;overflow:auto;background:var(--ob-chat-panel);color:var(--ob-chat-text);font-size:var(--ob-size-body);line-height:1.6;overflow-wrap:anywhere}
.page {max-width:940px;margin:auto;padding:max(18px,env(safe-area-inset-top)) max(14px,env(safe-area-inset-right)) max(32px,env(safe-area-inset-bottom)) max(14px,env(safe-area-inset-left))}
header,.identity {display:flex;align-items:center;gap:6px}
header {flex-wrap:wrap;justify-content:space-between;padding-block:4px 16px;border-bottom:1px solid var(--ob-chat-line);font-size:var(--ob-size-control);color:var(--ob-chat-subtle)}
svg {width:16px;height:16px}
h1 {font-size:clamp(18px, 2vw, 22px);font-weight:600;line-height:1.45;margin:22px 0 16px}
p {margin-top:16px}
button {cursor:pointer;min-height:44px;border:0;border-radius:8px;color:inherit;padding:8px 12px;background:var(--ob-chat-selected)}
</style>
