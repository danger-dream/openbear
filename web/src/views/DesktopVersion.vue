<script setup>
import {computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch} from 'vue';
import {ElMessage} from 'element-plus';
import {ChevronLeft, RefreshCw, Server} from '@lucide/vue';
import {Api, apiError} from '../api.js';
import {authMode} from '../authMode.js';
import {native} from '../native/index.js';
import {confirmControllerUpdate} from '../controllerUpdate.js';
import ConsoleMarkdown from './consoleView/ConsoleMarkdown.vue';

const props = defineProps({desktopSettings:Boolean, hostVersion:Object});
const info = ref(null), loading = ref(false), busy = ref(false), error = ref('');
const notes = computed(() => String(info.value?.latest?.body || '').replace(/^生效方式预告：[^\n]*\n*/u,'').trim());
const upgrading = computed(() => props.hostVersion?.updating || busy.value);
const published = computed(() => {
  const value = info.value?.latest?.publishedAt;
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', {hour12: false});
});
const settings = native().panel;
const panel = ref(null);
let active = false;
async function refresh() {
  if (loading.value || !active) return;
  loading.value = true;
  try {
    const data = await Api.systemVersion();
    if (data?.ok === false) throw new Error(data.error);
    info.value = data;
    error.value = '';
  } catch (err) { error.value = apiError(err); }
  finally { loading.value = false; }
}
async function upgrade() {
  if (authMode.value !== 'controller' || !info.value?.updateAvailable || upgrading.value) return;
  const before = info.value;
  busy.value = true;
  try {
    const options = await confirmControllerUpdate(before);
    if (!options || !active) return;
    if (before.latest?.version !== info.value?.latest?.version) return ElMessage.warning('版本已变化，请重新检查。');
    const result = await Api.systemUpdate(options);
    if (result?.ok === false) throw new Error(result.error);
    ElMessage.info(result.previewRequiresRestart === false ? '正在更新前端，请稍候。' : '正在更新，主控可能会重启。');
    settings.changed?.('version');
  } catch (err) { ElMessage.error(apiError(err)); }
  finally { busy.value = false; void refresh(); }
}
watch([() => props.hostVersion?.version, () => props.hostVersion?.latest, () => props.hostVersion?.updating], refresh);
function show() {
  if (active || !panel.value?.isConnected) return;
  active = true;
  void refresh();
}
onMounted(show);
onActivated(show);
onDeactivated(() => { active = false; });
onBeforeUnmount(() => { active = false; });
</script>
<template>
  <section ref="panel" class="host-version">
    <header>
      <button @click="settings.back?.()"><ChevronLeft class="ob-action-icon"/>关于与更新</button>
      <button :disabled="loading || upgrading" @click="refresh"><RefreshCw class="ob-action-icon"/>检查更新</button>
    </header>
    <div class="version-content">
      <div class="host-product">
        <Server :size="24"/>
        <div><h2>OpenBear 主控</h2><p>{{ info?.version ? `版本 ${info.version}` : loading ? '正在检查…' : '' }}</p></div>
        <button v-if="info?.updateAvailable" class="update" :disabled="loading || upgrading" @click="upgrade">
          {{ upgrading ? '更新中…' : '更新到 v' + info.latest?.version }}
        </button>
        <span v-else-if="info && !error">{{ upgrading ? '更新中…' : '已是最新版本' }}</span>
      </div>
      <p v-if="error" class="warn">{{ error }}</p>
      <p v-if="info?.updateAvailable">{{ info.latest?.requiresRestart === false ? '预计仅需刷新页面。' : '更新可能重启主控，所有设备会短暂断开。' }}</p>
      <p v-if="info?.dirtyWorktree" class="warn">当前工作区有未提交改动，更新可能覆盖这些文件。</p>
      <p v-if="info?.lastResult?.message">上次更新：{{ info.lastResult.message }}</p>
      <h3>主控更新说明</h3>
      <p v-if="published">{{ info.latest.version }} · 发布于 {{ published }}</p>
      <ConsoleMarkdown v-if="notes" :text="notes" />
      <p v-else>{{ loading ? '正在读取…' : '暂无发行说明。' }}</p>
      <a v-if="info?.latest?.htmlUrl" :href="info.latest.htmlUrl" target="_blank" rel="noreferrer">在 GitHub 查看</a>
    </div>
  </section>
</template>
<style scoped>
.host-version { height:100%; display:flex; flex-direction:column; font-size:var(--ob-size-body); }
.version-content { padding:16px clamp(14px,3vw,32px); overflow:auto; }
header,.host-product,button { display:flex; align-items:center; gap:8px; }
header,.host-product { flex-wrap:wrap; border-bottom:1px solid var(--ob-border); }
header { padding:6px 10px; justify-content:space-between; }
.host-product { padding:4px 0 16px; gap:14px; }
.host-product > div { flex:1; min-width:150px; }
h2,h3 { font-size:var(--ob-size-section); font-weight:var(--ob-weight-title); color:var(--ob-text-strong); }
h3 { margin:22px 0 12px; }
p,span { margin-block:6px; color:var(--ob-text-subtle); font-size:var(--ob-size-control); }
button { font-size:var(--ob-size-control); padding:5px 9px; min-height:31px; border-radius:5px; }
button:enabled:hover { background:var(--ob-hover); }
button.update,button.update:enabled:hover { color:var(--ob-chat-button-text); background:var(--ob-chat-button); }
button:disabled { opacity:.6; }
.warn { color:var(--ob-warning); }
a { color:var(--ob-blue); }
</style>
