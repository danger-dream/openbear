<script setup>
import {computed, ref} from 'vue';
import {fieldTitle} from './shareLabels.js';
import AppContent from '../render/AppContent.vue';

const props = defineProps({doc: {type: Object, required: true}});
const emit = defineEmits(['error', 'ready']);
const page = ref(0);
const rows = computed(() => props.doc.data.slice(page.value * 20, page.value * 20 + 20));
const columns = computed(() => Object.keys(props.doc.data[0] || {}));
const label = k => {
  const fields = props.doc.fields;
  const unit = k === fields.value && fields.unit;
  return fieldTitle(k, fields) + (unit ? `（${unit}）` : '');
};
function display(value, key, i) {
  if (value == null) return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  const unit = key === props.doc.fields.value && props.doc.rowUnits?.[page.value * 20 + i];
  return String(value) + (unit ? ` ${unit}` : '');
}
</script>

<template>
  <div class="visitor-content">
    <p v-if="doc.view==='html'" class="subtle">仅展示保存时的结果。可在页面内交互，刷新数据和后台操作不可用。</p>
    <AppContent v-if="doc.view !== 'table'" :doc="doc" readonly @error="emit('error', $event)" @ready="emit('ready')" />
    <template v-else-if="doc.data.length">
      <p v-if="doc.fields.timeZone" role="note"><template v-if="doc.fields.seriesOmitted">未分享系列名称，以下是未合并的原始记录。</template>原图时区：{{ doc.fields.timeZone }}。</p>
      <p class="subtle">{{ doc.fields.simulated ? '模拟数据 · ' : '' }}{{ doc.sampledAt ? `快照 ${new Date(doc.sampledAt).toLocaleString('zh-CN')} · ` : '' }}共 {{ doc.data.length }} 条</p>
      <div class="table-wrap">
        <table>
          <thead><tr><th v-for="key in columns" :key="key" scope="col">{{ label(key) }}</th></tr></thead>
          <tbody><tr v-for="(row,i) in rows" :key="i"><td v-for="key in columns" :key="key">{{ display(row[key], key, i) }}</td></tr></tbody>
        </table>
      </div>
      <div v-if="doc.data.length > 20" class="bar">
        <button :disabled="page===0" @click="page--">上一页</button>
        <span>{{ page + 1 }} / {{ Math.ceil(doc.data.length / 20) }}</span>
        <button :disabled="(page+1)*20>=doc.data.length" @click="page++">下一页</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.visitor-content {min-width:0;overflow-wrap:anywhere;font-size:var(--ob-size-body);line-height:1.6;color:var(--ob-chat-text)}
.table-wrap {overflow:auto;max-height:55dvh;max-width:100%}
table {width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
th,td {text-align:start;padding:8px;min-width:6em;border-bottom:1px solid var(--ob-chat-line)}
th {position:sticky;top:0;background:var(--ob-chat-selected)}
.bar {display:flex;align-items:center;justify-content:space-between;gap:8px;margin:6px 0}
.visitor-content .bar button:not(.el-button) {cursor:pointer;flex:none;min-height:40px;padding:6px 14px;background:var(--ob-chat-hover);color:inherit;border:0;border-radius:8px}
button:disabled {opacity:.55;cursor:default}
.subtle {font-size:var(--ob-size-control);color:var(--ob-chat-subtle);margin:8px 0}
</style>
