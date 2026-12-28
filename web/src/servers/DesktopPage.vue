<script setup>
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { Api } from '../api.js';
import { browserIssue, builtinDesktop, canManageDesktop, desktopState, useLegacyDesktop } from './desktopPage.js';
import { ok } from '../instances/instanceHelpers.js';
import { canDesktop, hasLegacyDesktop, platformOf, safeError } from './serverHelpers.js';
import '../instances/instances.css';
import './servers.css';

const BearDesk = defineAsyncComponent({
  loader: () => import('./beardesk/BearDesk.vue'),
  onError(_error, _retry, fail) {
    status.value = {title: '远程桌面加载失败', detail: '请检查网络后重试。'};
    fail();
  },
});
const LegacyDesktop = defineAsyncComponent(() => import('./LegacyDesktop.vue'));
const props = defineProps({inApp: Boolean});
const params = new URLSearchParams(window.location.search);
const id = params.get('desktop');
const item = shallowRef(null), status = shallowRef(null), legacy = ref(false), viewOnly = ref(false);
const platform = computed(() => platformOf(item.value));
const protocol = computed(() => platform.value === 'windows' ? 'RDP' : 'VNC');
let generation = 0, timer, repairTried, pendingSince;

function back() {
  if (props.inApp) {
    window.history.back();
    return;
  }
  clear();
  window.close();
  window.location.replace('/servers');
}
function cancelRefresh() {
  generation++;
  clearTimeout(timer);
}
function clear() {
  cancelRefresh();
  item.value = status.value = null;
  legacy.value = viewOnly.value = false;
  repairTried = false;
  pendingSince = 0;
}
function compatible() {
  if (!canDesktop(item.value) || !hasLegacyDesktop(item.value)) return;
  cancelRefresh();
  legacy.value = true;
  status.value = null;
}
function offerLegacy() {
  if (!hasLegacyDesktop(item.value)) return;
  status.value = {title: `确认使用 ${protocol.value} 连接？`, fallback: true, confirm: true};
}
function fromNative() {
  if (platform.value === 'windows') offerLegacy();
  else compatible();
}
function view() {
  cancelRefresh();
  viewOnly.value = true;
  status.value = null;
}

function watchPermissions(server, key, until = Date.now() + 180000) {
  if (Date.now() >= until) return;
  timer = setTimeout(async () => {
    if (generation !== key) return;
    try {
      const result = ok(await Api.serverDesktopStatus(id));
      if (generation !== key || !result.desktopStatus) return;
      const current = {...server, live: {...server.live, desktopStatus: result.desktopStatus, desktopReady: result.desktopReady}};
      const next = desktopState(current);
      // Consent on the Mac is not a request to start a new stream from an idle tab.
      if (next.ready) {
        item.value = current;
        status.value = {...next, canConnect: true};
        return;
      }
      if (next.watchPermissions) {
        item.value = current;
        status.value = next;
      } else if (next.state !== 'unavailable') {
        show(current, next);
        return;
      }
    } catch { return; }
    watchPermissions(server, key, until);
  }, 2500);
}

function show(server, next) {
  item.value = server;
  status.value = next.ready ? null : next;
  if (next.watchPermissions) return watchPermissions(server, generation);
  if (!next.pending) return;
  pendingSince ||= Date.now();
  if (Date.now() - pendingSince > 330000) {
    status.value = {title: '未能确认桌面组件状态', detail: '请重新检测，无需重复安装。', fallback: next.fallback};
    return;
  }
  timer = setTimeout(() => load({refresh: true}), 1500);
}

async function startInstall() {
  const server = item.value;
  const previous = status.value;
  if (!server || !previous?.canInstall || previous.pending) return;
  repairTried = true;
  const key = generation;
  status.value = {title: previous.installed ? '正在修复桌面组件' : '正在安装桌面组件',
    detail: '主控正在准备并校验适用的组件…', pending: true, fallback: previous.fallback};
  try {
    const res = ok(await Api.installServerDesktop(id, previous.first === true));
    if (generation !== key) return;
    if (!res?.desktopStatus) return load({refresh: true});
    const current = {...server, live: {...server.live, desktopStatus: res.desktopStatus, desktopReady: res.desktopStatus.state === 'ready'}};
    show(current, desktopState(current));
  } catch (e) {
    if (generation !== key) return;
    status.value = {...previous, title: '桌面组件安装失败', detail: safeError(e)};
  }
}

async function updateNode() {
  if (!status.value?.canUpdateNode) return;
  const key = generation, previous = status.value;
  status.value = {title: '正在更新节点', detail: '正在等待新节点连接…', pending: true};
  try {
    const result = ok(await Api.updateServerNode(id, {desktop: true}));
    if (generation !== key) return;
    if (result.confirmed === false) {
      status.value = {title: '未确认新节点已上线', detail: result.note || '请稍后重新检测。'};
      return;
    }
    await load();
    if (status.value?.canUpdateNode) status.value = {...status.value, detail: '尚未找到支持原生桌面的节点版本，请稍后重试。'};
  } catch (e) {
    if (generation === key) status.value = {...previous, title: '节点更新失败', detail: safeError(e)};
  }
}

async function load({initial = false, refresh = false} = {}) {
  if (refresh) cancelRefresh();
  else clear();
  const key = generation;
  if (initial) document.title = '远程桌面 · OpenBear';
  if (!id || /[\\/\u0000-\u001f]/.test(id) || id === '.' || id === '..') { status.value = {title: '服务器地址无效。'}; return; }
  try {
    const server = ok(await Api.server(id)).item;
    if (generation !== key) return;
    if (server?.id !== id) { status.value = {title: '找不到这台服务器。'}; return; }
    document.title = `${server.name} · 远程桌面 · OpenBear`;
    // A saved link is not confirmation to sign in with saved credentials.
    if (initial && canDesktop(server) && useLegacyDesktop(server, params.get('protocol'))) {
      item.value = server;
      offerLegacy();
      return;
    }
    const issue = await browserIssue();
    if (generation !== key) return;
    if (issue) {
      show(server, {title: '浏览器不支持原生桌面', detail: issue, fallback: canDesktop(server) && hasLegacyDesktop(server)});
      return;
    }
    if (canManageDesktop(server) || (builtinDesktop(server) && canDesktop(server) && !desktopState(server).ready)) {
      const result = ok(await Api.serverDesktopStatus(id));
      if (generation !== key) return;
      if (result.builtin && !builtinDesktop(server)) server.live.features = [...(server.live.features || []), 'desktop.builtin'];
      if (result.desktopStatus) Object.assign(server.live, {desktopStatus: result.desktopStatus, desktopReady: result.desktopReady});
    }
    const next = desktopState(server);
    show(server, next);
    if (next.canAutoInstall && !repairTried) await startInstall();
  } catch (e) { if (generation === key) status.value = {title: safeError(e)}; }
}
function restore(e) { if (e.persisted) load({initial: true}); }
onMounted(() => {
  window.addEventListener('pagehide', clear);
  window.addEventListener('pageshow', restore);
  load({initial: true});
});
onBeforeUnmount(() => {
  window.removeEventListener('pagehide', clear);
  window.removeEventListener('pageshow', restore);
  clear();
});
</script>
<template>
  <div v-if="status || !item" class="desktop-status">
    <section class="session-boundary">
      <p class="desk-name">{{ item?.name || '远程桌面' }}</p>
      <div role="status" aria-live="polite">
        <h1>{{ status?.title || '正在连接远程桌面…' }}</h1>
        <p v-if="status?.detail">{{ status.detail }}</p>
        <p v-if="status?.first" class="desk-name">可在主机详情的「连接属性」中卸载。<template v-if="platform === 'darwin'">首次连接需在 Mac 上授权录屏和辅助功能。</template></p>
        <div v-if="status?.pending" class="desk-progress">
          <progress :value="status.progress ?? undefined" max="100" :aria-label="status.title" />
          <span v-if="status.progress != null">{{ status.progress }}%</span>
        </div>
      </div>
      <p v-if="status?.fallback && platform === 'windows'" class="desk-warning">使用 RDP 会挤掉当前登录用户。</p>
      <div v-if="status" class="desk-actions">
        <button v-if="status.canUpdateNode" type="button" class="primary" @click="updateNode">更新节点</button>
        <button v-if="status.canConnect" type="button" class="primary" @click="load()">查看桌面</button>
        <button v-if="status.canView" type="button" class="primary" @click="view">仅查看桌面</button>
        <button v-if="!status.pending && status.canInstall && item" type="button" class="primary" @click="startInstall">
          {{ status.installed ? '修复桌面组件' : '安装并连接' }}
        </button>
        <button v-if="!status.pending && !status.first && !status.canUpdateNode && !status.canConnect" type="button" @click="load()">{{ status.confirm ? '使用原生桌面' : '重新检测' }}</button>
        <button v-if="status.fallback" type="button" @click="compatible">改用 {{ protocol }}</button>
        <button type="button" @click="back">返回服务器</button>
      </div>
    </section>
  </div>
  <LegacyDesktop v-else-if="legacy" :item="item" :in-app="inApp" @back="back" @native="load()" />
  <Suspense v-else>
    <BearDesk :server-id="id" :name="item.name" :platform="platform" :view-only="viewOnly" :files="item.live.caps?.exec === true" @back="back" @legacy="fromNative" />
    <template #fallback>
      <div class="desktop-status">
        <section class="session-boundary">
          <p class="desk-name">{{ item.name }}</p>
          <h1 role="status">正在连接远程桌面…</h1>
        </section>
      </div>
    </template>
  </Suspense>
</template>

<style scoped>
.desktop-status { position: fixed; inset: 0; display: flex; overflow: auto; background: var(--ob-chat-bg); }
.desktop-status section { margin: auto; padding-block: max(24px, env(safe-area-inset-top)) max(24px, env(safe-area-inset-bottom)); box-sizing: border-box; }
.desktop-status h1 { margin: 6px 0; font-size: var(--ob-size-title); line-height: var(--ob-line-title); font-weight: 600; }
.desktop-status p { margin: 6px 0; }
.desk-name { color: var(--ob-text-subtle); }
.desktop-status .desk-warning { margin-top: 14px; padding: 8px 12px; border-radius: 9px; background: var(--ob-warning-soft); font-weight: 500; }
.desk-progress, .desk-actions { display: flex; align-items: center; gap: 8px; margin-top: 16px; }
.desk-progress progress { flex: 1; min-width: 0; accent-color: var(--ob-chat-text); }
.desk-actions { flex-wrap: wrap; }
.desk-actions button { margin: 0; padding-inline: 12px; cursor: pointer; font-size: 14px; border-radius: 9px; }
.desk-actions button.primary { background: var(--ob-chat-button); border-color: var(--ob-chat-button); color: var(--ob-chat-button-text); font-weight: 500; }
.desk-actions button:last-child { background: transparent; border-color: transparent; }
</style>
