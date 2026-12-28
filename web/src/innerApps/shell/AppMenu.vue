<script setup>
import {computed, onBeforeUnmount, ref, shallowRef} from 'vue';
import {ChevronRight, History, Minus, MonitorSmartphone, PanelRight, Pin, Pencil, RotateCcw, Share2, SlidersHorizontal, Star} from '@lucide/vue';
import {request} from '../api.js';
import AppSheet from './AppSheet.vue';

const props = defineProps({app: Object, anchor: Object, doc: Object, initial: String, persistent: Boolean, pinned: Boolean, canSplit: Boolean, foldable: Boolean, brief: Boolean});
const emit = defineEmits(['close', 'center', 'edit', 'pin', 'split', 'star', 'fold']);
const {app} = props;
const section = ref(props.initial), versions = shallowRef([]), busy = ref(false), error = ref('');
const title = computed(() => ({menu: app.title || '内应用', history: '历史版本', restore: '恢复当时版本？'})[section.value]);
const version = props.doc?.version;
const base = app.latest;
let disposed = false;
onBeforeUnmount(() => { disposed = true; });
function center(key) { emit('close'); emit('center', key); }
function edit(fit) { emit('close'); emit('edit', fit); }
async function history() {
  section.value = 'history';
  busy.value = true;
  error.value = '';
  try {
    const result = await request('versions', {appId: app.appId});
    versions.value = result.versions;
    if (!disposed) app.latest = Math.max(app.latest, ...versions.value.map(item => item.version));
  } catch (e) { error.value = e.message; }
  finally { busy.value = false; }
}
function preview(item) {
  app.target = item.version === app.latest ? {} : {version: item.version, snapshot: item.snapshot};
  emit('close');
}
async function restore() {
  if (busy.value) return;
  busy.value = true;
  try {
    if (base !== app.latest || version !== props.doc?.version) throw Error('版本已变化，请重新查看历史版本。');
    const {doc} = await request('restore', {appId: app.appId, version, base});
    if (disposed) return;
    app.latest = doc.version;
    app.target = {};
    emit('close');
  } catch (e) { error.value = e.message; }
  finally { busy.value = false; }
}
if (section.value === 'history') history();
</script>

<template>
  <AppSheet :title="title" :anchor="section === 'menu' ? anchor : null" :key="section" @close="emit('close')">
    <template v-if="section === 'menu'">
      <template v-if="brief">
        <button type="button" @click="edit(false)"><Pencil :size="16"/>让 AI 修改</button>
        <button type="button" @click="center('share')"><Share2 :size="16"/>分享</button>
        <button type="button" :disabled="app.busy" @click="emit('close'); emit('star')">
          <Star :size="16" :fill="app.starred ? 'currentColor' : 'none'"/>{{ app.starred ? '取消收藏' : '收藏应用' }}
        </button>
        <hr class="divider">
      </template>
      <button v-if="persistent" type="button" :disabled="app.busy" @click="emit('close'); emit('pin')">
        <Pin :size="16" :fill="pinned ? 'currentColor' : 'none'"/>{{ pinned ? '取消固定' : '固定到本会话' }}
      </button>
      <button v-if="canSplit" type="button" @click="emit('close'); emit('split')"><PanelRight :size="16"/>分屏</button>
      <button v-if="foldable" type="button" @click="emit('close'); emit('fold')"><Minus :size="16"/>收起</button>
      <hr class="divider">
      <button type="button" @click="edit(true)"><MonitorSmartphone :size="16"/>让 AI 适配当前大小</button>
      <button v-if="app.latest > 1" type="button" @click="history"><History :size="16"/>历史版本<small v-if="version" class="version">第 {{ version }} 版</small></button>
      <button type="button" @click="center('')"><SlidersHorizontal :size="16"/>管理应用</button>
    </template>
    <template v-else-if="section === 'history'">
      <p v-if="busy">正在读取版本…</p>
      <button v-for="item in versions" :key="item.version" type="button" :aria-pressed="item.version === doc?.version" @click="preview(item)">
        <span class="ia-version">第 {{ item.version }} 版 · {{ item.version === app.latest ? '当前版' : '只读预览' }}<small>{{ item.summary }}</small></span>
        <ChevronRight :size="16"/>
      </button>
      <button type="button" @click="center('versions')">版本管理</button>
    </template>
    <template v-else-if="section === 'restore'">
      <p>将第 {{ version }} 版保存为新版本。当前版本仍可回看，不会重新执行任务。</p>
      <button type="button" class="primary" :disabled="busy" @click="restore"><RotateCcw :size="16"/>{{ busy ? '正在恢复…' : '确认恢复' }}</button>
    </template>
    <p v-if="error" role="alert">{{ error }}</p>
  </AppSheet>
</template>

<style scoped>
.version { margin-inline-start: auto; }
.divider { margin: 5px 8px; border: 0; border-top: 1px solid var(--ob-chat-line); }
.ia-version { flex: 1; min-width: 0; }
</style>
