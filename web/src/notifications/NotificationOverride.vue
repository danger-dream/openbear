<script setup>
import TargetChoices from './TargetChoices.vue';
import {managementPath} from './inbox.js';

const props = defineProps({routing:{type:Object,required:true}, id:String, disabled:Boolean, mode:String});
const {targets, selected, loading, error} = props.routing;
</script>

<template>
  <div class="notice-override" :aria-busy="loading">
    <div v-if="loading">正在读取接收目标…</div>
    <div v-else-if="error" role="status">{{ error }} <button type="button" :disabled="disabled" @click="routing.load(id)">重试</button></div>
    <template v-else-if="targets">
      <div class="route-header">
        <label><el-switch :model-value="selected !== null" :disabled="disabled || mode === 'silent'" aria-label="单独指定接收目标" @change="selected = $event ? [] : null" />单独指定接收目标</label>
        <a :href="managementPath" target="_blank" rel="noopener">通知管理</a>
      </div>
      <template v-if="selected !== null">
        <TargetChoices v-model="selected" :targets="targets" :disabled="disabled || mode === 'silent'" />
        <div>{{ mode === 'silent' ? '静默期间保留选择，不主动推送。' : !selected.length ? '未选择接收目标，保存后不推送。' : '只发给指定目标。已停用的目标不会收到通知。' }}</div>
      </template>
      <div v-else-if="mode !== 'silent'">默认使用通知管理中的推送规则。停用的目标不会收到通知。</div>
    </template>
  </div>
</template>

<style scoped>
.notice-override { display:grid; gap:5px; min-width:0; padding:10px 0; color:var(--ob-text-subtle); font-size:var(--ob-size-caption); line-height:var(--ob-line-caption); }
.route-header, .route-header label { display:flex; align-items:center; flex-wrap:wrap; gap:4px 8px; font-size:var(--ob-size-control); color:var(--ob-text); }
.route-header { justify-content:space-between; }
.notice-override a, .notice-override button { display:inline-flex; align-items:center; min-height:32px; padding:0 6px; font-size:var(--ob-size-control); color:var(--ob-text); border-radius:6px; text-decoration:underline; text-underline-offset:3px; }
.notice-override :is(button,a):hover { background:var(--ob-hover); }
.notice-override :is(button,a):focus-visible { outline:2px solid var(--ob-blue); }
@media (max-width:760px) { .notice-override :is(button,a,label) { min-height:40px; } }
</style>
