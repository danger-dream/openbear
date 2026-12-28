<script setup>
import {computed, onBeforeUnmount, onMounted, ref, shallowRef, watch} from 'vue';
import {showChart} from './export.js';
import {connectPage} from './bridge.js';
import CallDetails from './CallDetails.vue';

const props = defineProps({
  doc: {type: Object, required: true},
  state: {type: Object, default: () => ({})},
  readonly: Boolean,
});
const emit = defineEmits(['select', 'state', 'ask', 'error', 'ready', 'call', 'task']);
const host = ref(null), frame = ref(null), pending = shallowRef(null);
const blocked = computed(() => props.doc.trusted !== true);
const locked = computed(() => props.readonly || blocked.value || props.doc.deleted ||
  (props.doc.latest != null && props.doc.latest !== props.doc.version));
const confirmation = computed(() => {
  const record = pending.value;
  if (!record) return '';
  if (record.type === 'watch') return '查看任务进度';
  if (record.type === 'call') return record.queries.length ? '仅本次' : '确认运行';
  return '带入输入框';
});
let release;
function mount() {
  release?.();
  const doc = props.doc;
  if (doc.libs?.length) return emit('error', '缺少页面依赖，请改用原生网页或通用图表。');
  if (doc.deleted) return emit('error', '此应用已删除。');
  try {
    if (doc.view === 'html') {
      if (blocked.value) return emit('error', '未信任的页面不运行，请先在应用中心核对来源。');
      if (!doc.html?.trim()) return emit('error', '缺少页面内容。');
      release = connectPage(frame.value, doc, locked.value ? {} : props.state, locked.value, emit, value => { pending.value = value; });
    } else {
      const rows = doc.view === 'relation' ? doc.data?.nodes : doc.data;
      if (!Array.isArray(rows) || !rows.length) return emit('error', '没有可展示的数据。');
      const dispose = showChart(host.value, doc, props.state, value => emit('select', value),
        value => { if (!locked.value) emit('state', value); });
      const id = requestAnimationFrame(() => emit('ready'));
      release = () => { cancelAnimationFrame(id); dispose(); };
    }
  } catch { emit('error', '无法显示此视图，请检查数据和字段。'); }
}
function decide(event, yes) {
  if (!event.isTrusted || locked.value) return;
  pending.value?.respond(yes);
}
onMounted(mount);
watch([() => props.doc, () => props.doc.version, () => props.doc.snapshot, locked], mount, {flush: 'post'});
onBeforeUnmount(() => release?.());
</script>

<template>
  <div class="app-content">
    <div v-if="doc.view !== 'html'" ref="host" class="chart-host" />
    <iframe v-else-if="!blocked && !doc.deleted" ref="frame" :title="doc.title" sandbox="allow-scripts"
      referrerpolicy="no-referrer" allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'" />
    <section v-if="pending && !locked" :key="pending.id" class="confirmation" role="region" aria-label="OpenBear 请求确认">
      <div class="details">
        <template v-if="pending.type === 'ask'">
          <b>将以下内容放入聊天输入框？</b>
          <div class="preview" dir="auto">{{ pending.text }}</div>
          <div v-if="pending.selection">选区：{{ pending.selection.label }}</div>
          <div v-if="pending.selection?.indices?.length">记录序号：{{ pending.selection.indices.map(i => i + 1).join('、') }}</div>
          <div v-if="Object.keys(pending.selection?.values || {}).length">试算输入：{{ JSON.stringify(pending.selection.values) }}</div>
        </template>
        <CallDetails v-else-if="pending.type === 'call'" :doc="doc" :pending="pending"/>
        <template v-else>
          <b>允许页面读取这次任务的进度和结果？</b>
          <div>{{ pending.runId }}</div>
        </template>
      </div>
      <div class="actions">
        <button type="button" @click="decide($event, false)">取消</button>
        <button type="button" :class="{primary:!pending.queries?.length}" @click="decide($event, true)">{{ confirmation }}</button>
        <button v-if="pending.queries?.length" type="button" class="primary" @click="decide($event, 'remember')">允许并记住</button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.app-content, .chart-host {min-width: 0; width: 100%;}
iframe {
  --ia-safe-top: env(safe-area-inset-top); --ia-safe-bottom: env(safe-area-inset-bottom);
  --ia-safe-left: env(safe-area-inset-left); --ia-safe-right: env(safe-area-inset-right);
  display: block; width: 100%; height: 160px; max-height: 80vh; max-height: 80dvh; border: 0; background: var(--ob-chat-panel);
}
.confirmation {display:flex;flex-direction:column;flex:none;max-height:55vh;max-height:55dvh;border-top: 1px solid var(--ob-chat-border); padding:12px var(--ia-confirm-inset,4px) var(--ia-confirm-bottom,12px); font-size: 14px; line-height: 1.65; color: var(--ob-chat-text); overflow-wrap: anywhere;}
.details {overflow:auto;overscroll-behavior:contain;min-height:0}
.preview {white-space: pre-wrap; max-height: 10em; overflow-y: auto;}
.actions {display: flex; flex-wrap:wrap; flex:none; gap: 8px; align-items: center; justify-content: flex-end; margin-top: 8px;}
.actions button {border: none; border-radius: 8px; padding: 7px 11px; min-height: 40px; background: var(--ob-chat-hover); color: inherit; font: inherit; cursor: pointer;}
.actions .primary {background: var(--ob-chat-button); color: var(--ob-chat-button-text);}
@container ia (max-width: 400px) {
  .actions {gap:6px}
  .actions button {font-size:13px;padding-inline:8px;min-height:42px}
}
</style>
