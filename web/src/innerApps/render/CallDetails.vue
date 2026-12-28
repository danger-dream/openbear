<script setup>
import {computed} from 'vue';

const props = defineProps({doc:Object, pending:Object});
const operation = computed(() => props.doc.manifest.actions.find(item => item.name === props.pending.operation));
const impacts = {write:'可能修改数据', delete:'可能删除数据', external:'可能执行任务或向外部发送数据'};
const labels = {path:'路径', paths:'所选路径', file:'文件', files:'文件', target:'目标', destination:'写入位置',
  source:'来源', query:'搜索', name:'名称', task:'任务', url:'地址', server:'服务器', directory:'目录',
  amount:'数值', count:'数量', date:'日期', start:'开始', end:'结束', message:'内容', recipient:'接收人'};
function display(value, field) {
  const mapped = field?.oneOf?.find?.(option => option?.const === value)?.title;
  if (typeof mapped === 'string') return mapped;
  if (Array.isArray(value)) return value.length ? `${value.length} 项` : '';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'string' || /^[\da-f-]{24,}$/i.test(value)) return '';
  return value;
}
const facts = computed(() => {
  const fields = operation.value?.input?.properties;
  const rows = [];
  for (const [key, value] of Object.entries(props.pending.args)) {
    const field = fields?.[key];
    if (field?.const !== undefined) continue;
    const label = field?.title || (Object.hasOwn(labels, key) && labels[key]) || (/\p{Script=Han}/u.test(key) ? key : '');
    if (!label) continue;
    const text = display(value, field);
    if (key==='source' && field?.enum && text===value && /^[a-z_-]+$/i.test(text)) continue;
    if (text) rows.push({label, text, first:key==='path'||key==='paths'||key==='target'});
    if (key==='paths' && Array.isArray(value)) {
      for (const path of value.slice(0,3)) if (typeof path==='string') rows.push({label:'', text:path, first:true});
    }
  }
  return rows.sort((a,b)=>Number(b.first)-Number(a.first)).slice(0,5);
});
const resources = computed(() => props.pending.slots.map(key => props.doc.manifest.resources?.[key]?.title || key));
</script>

<template>
  <div class="heading"><strong>{{ pending.title || '运行后台操作' }}</strong><span>第 {{ doc.version }} 版</span></div>
  <div v-if="Object.hasOwn(impacts,operation?.effect)" class="impact">{{ impacts[operation.effect] }}</div>
  <div v-if="operation?.description && operation.description!==pending.title">{{ operation.description }}</div>
  <div v-for="(fact,i) in facts" :key="i" class="fact"><span v-if="fact.label">{{ fact.label }}</span><bdi>{{ fact.text }}</bdi></div>
  <div v-if="resources.length" class="fact"><span>使用资源</span>{{ resources.join('、') }}</div>
  <details v-if="pending.queries.length">
    <summary>记住后，本版声明的 {{ pending.queries.length }} 项查询不再询问</summary>
    <ul><li v-for="(title,i) in pending.queries" :key="i">{{ title }}</li></ul>
    <p>可在「管理应用 → 资源与信任」中撤销。</p>
  </details>
  <details class="technical">
    <summary>技术详情</summary>
    <div>{{ pending.custom ? '自定义后台' : '内置操作' }} · {{ pending.operation }}</div>
    <pre>{{ JSON.stringify(pending.args,null,2) }}</pre>
  </details>
</template>

<style scoped>
.heading,.fact {display:flex;align-items:baseline;gap:8px}
.heading {justify-content:space-between;margin-bottom:4px}
.heading strong {font-weight:600}
.heading span,.fact span,summary,p {font-size:13px;color:var(--ob-chat-subtle)}
.heading span {flex:none}
.fact span {flex:none;max-width:40%}
.impact {color:var(--ob-warning);font-size:13px}
summary {cursor:pointer;padding-block:4px;width:fit-content;max-width:100%}
ul {margin:0;padding-left:20px}
p {margin:4px 0}
pre {margin:5px 0;padding:8px;border-radius:8px;background:var(--ob-chat-hover);font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere}
@media(pointer:coarse){summary {padding-block:8px}}
</style>
