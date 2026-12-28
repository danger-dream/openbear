<script setup>
import {computed} from 'vue';
import {unknownEffect, verifyEffect} from './runStatus.js';

const reasons = {timeout:'执行超时', cancelled:'已取消', resource_limit:'达到资源上限', output_limit:'达到输出上限',
  handler_failed:'后台操作失败', process_exited:'进程已退出', executor_interrupted:'执行中断', executor_offline:'执行器离线'};

const props = defineProps({record: Object});
const steps = computed(() => props.record.steps?.filter(item => item.type === 'step') || []);
const progress = computed(() => props.record.progress);
const percent = computed(() => {
  const p = progress.value;
  if (Number.isFinite(p?.processed) && Number.isFinite(p?.total) && p.total > 0) return Math.round(100 * p.processed / p.total);
  const value = p?.value ?? p;
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
});
</script>

<template>
  <div v-if="progress != null" class="ia-progress">
    <template v-if="percent != null"><progress max="100" :value="percent" aria-label="任务进度"/> {{ percent }}%</template>
    <span v-else-if="progress.processed != null">已处理 {{ progress.processed }} 项</span>
    <span v-if="progress.message">{{ progress.message }}</span>
  </div>
  <ol v-if="steps.length">
    <li v-for="step in steps" :key="step.seq">{{ step.value?.name }}</li>
  </ol>
  <p v-if="unknownEffect(record)" class="ia-unknown" role="alert">{{ verifyEffect }}</p>
  <p v-if="record.error">原因：{{ reasons[record.error] || record.error }}</p>
  <template v-if="record.outputs?.length">
    <b>部分输出</b>
    <pre>{{ JSON.stringify(record.outputs, null, 2) }}</pre>
  </template>
  <pre v-if="record.result != null">{{ JSON.stringify(record.result, null, 2) }}</pre>
</template>

<style scoped>
p.ia-unknown { color:var(--ob-warning); }
pre { font:var(--ob-size-control)/var(--ob-line-control) var(--ob-font-mono); }
.ia-progress { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-block:8px; }
progress { accent-color:var(--ob-chat-text); min-width:0; flex:1; height:8px; }
ol { list-style:decimal; padding-left:1.7em; max-height:180px; overflow:auto; }
</style>
