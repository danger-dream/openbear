<script setup>
import {computed, onBeforeUnmount, onMounted, ref, shallowRef, watch} from 'vue';
import {Activity, ChartColumn, ChartPie, ChartSpline, Ellipsis, FileCode, Network, Search, Star, Table2, Upload} from '@lucide/vue';
import AdminPageHeader from '../components/AdminPageHeader.vue';
import AppWorkspace from './shell/AppWorkspace.vue';
import {request} from './api.js';
import './library.css';

defineOptions({inheritAttrs:false});
const emit = defineEmits(['mobile-header-ready', 'ask-from-library']);
const tabs = {all:'全部', starred:'收藏', deleted:'回收站'};
const icons = {breakdown:ChartPie, trend:ChartSpline, relation:Network, compare:ChartColumn, html:FileCode, table:Table2};
const workspace = shallowRef(null), picker = ref(null), list = ref(null);
const rows = shallowRef([]), tab = ref('all'), query = ref(''), loading = ref(false), error = ref('');
const pending = ref(new Set());
const deleted = computed(() => tab.value === 'deleted');
const results = computed(() => {
  const term = query.value.trim().toLowerCase();
  return rows.value.filter(row => (tab.value !== 'starred' || row.starred) &&
    (!term || `${row.title} ${row.summary}`.toLowerCase().includes(term)));
});
const empty = computed(() => query.value.trim() ? '没有匹配的内应用' : deleted.value ? '回收站为空' :
  tab.value === 'starred' ? '点击应用旁的星标即可收藏' : '聊天中生成的内应用和保存的表格会出现在这里。');
const date = new Intl.DateTimeFormat('zh-CN', {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
let seq = 0, origin;
async function load() {
  const id = ++seq;
  loading.value = true;
  error.value = '';
  try {
    const data = await request('list', {deleted:deleted.value});
    if (id === seq) rows.value = data.apps;
  } catch (e) { if (id === seq) error.value = e.message; }
  finally { if (id === seq) loading.value = false; }
}
watch(tab, (value, previous) => {
  query.value = '';
  list.value.scrollTop = 0;
  if ((previous === 'deleted') !== deleted.value) { rows.value = []; load(); }
});
function options(detail) {
  window.dispatchEvent(new CustomEvent('openbear:apps-center', {detail}));
}
function inspect(event) {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (file) options({file});
}
async function mark(row, changes) {
  const {appId} = row;
  if (pending.value.has(appId)) return;
  pending.value.add(appId);
  try {
    await request('mark', {appId, ...changes});
    window.dispatchEvent(new CustomEvent('openbear:apps-changed', {detail:{appId}}));
  } catch (e) { error.value = e.message; }
  finally { pending.value.delete(appId); }
}
function open(row, button) {
  origin = button;
  workspace.value.open({appId:row.appId});
}
watch(() => workspace.value?.active, (current, previous) => {
  if (!current && previous) origin?.focus({preventScroll:true});
}, {flush:'post'});
onMounted(() => {
  load();
  window.addEventListener('openbear:apps-changed', load);
});
onBeforeUnmount(() => { seq++; window.removeEventListener('openbear:apps-changed', load); });
</script>

<template>
  <section class="ia-library" aria-label="内应用">
    <div class="ia-library-page" :inert="!!workspace?.active">
      <AdminPageHeader title="内应用" inline-actions @mobile-header-ready="emit('mobile-header-ready', $event)">
        <template #mobile-navigation><slot name="mobile-navigation"/></template>
        <template #actions>
          <button class="admin-header-link" @click="options({section:'runtime'})"><Activity :size="15"/>运行记录</button>
        </template>
        <template #primary>
          <button class="admin-header-link" @click="picker.click()"><Upload :size="15"/>导入</button>
          <input ref="picker" type="file" hidden accept=".obapp" @change="inspect"/>
        </template>
      </AdminPageHeader>
      <div class="ia-library-tools">
        <div class="ia-library-tabs" role="group" aria-label="查看范围">
          <button v-for="(label,key) in tabs" :key="key" :aria-pressed="tab===key" @click="tab=key">{{ label }}</button>
        </div>
        <label class="ia-library-search"><Search :size="15"/><input v-model="query" type="search" placeholder="搜索内应用" aria-label="搜索内应用"/></label>
      </div>
      <div ref="list" class="ia-library-list" :aria-busy="loading">
        <div v-if="error" role="alert">{{ error }} <button @click="load">重试</button></div>
        <p v-else-if="!results.length" role="status">{{ loading ? '正在加载…' : empty }}</p>
        <div v-for="row in results" :key="row.appId" class="ia-entry">
          <button class="ia-entry-open" :disabled="deleted" :aria-label="row.title" @click="open(row, $event.currentTarget)">
            <component :is="icons[row.view] || Table2" :size="19"/>
            <span><strong>{{ row.title }}</strong><small v-if="row.summary">{{ row.summary }}</small></span>
            <time v-if="row.updatedAt">{{ date.format(row.updatedAt) }}</time>
          </button>
          <button v-if="deleted" :disabled="pending.has(row.appId)" @click="mark(row, {deleted:false})">恢复</button>
          <template v-else>
            <button class="ia-star" :aria-label="row.starred?'取消收藏':'收藏'" :title="row.starred?'取消收藏':'收藏'" :aria-pressed="row.starred" :disabled="pending.has(row.appId)" @click="mark(row,{starred:!row.starred})"><Star :size="16" :fill="row.starred?'currentColor':'none'"/></button>
            <button :aria-label="`管理 ${row.title}`" title="管理应用" @click="options({appId:row.appId})"><Ellipsis :size="18"/></button>
          </template>
        </div>
      </div>
    </div>
    <AppWorkspace ref="workspace" library conversation-uuid="" @ask="emit('ask-from-library',$event)"/>
  </section>
</template>
