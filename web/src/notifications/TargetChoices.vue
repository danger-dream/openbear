<script setup>
import {targetKinds, targetName} from './presentation.js';

defineProps({targets:{type:Array,required:true}, disabled:Boolean});
const selected = defineModel({type:Array,required:true});
</script>

<template>
  <div class="recipient-choices" role="group" aria-label="选择接收目标">
    <label v-for="target in targets" :key="target.id" :class="{'is-off': !target.enabled}">
      <input v-model="selected" type="checkbox" :value="target.id" :disabled="disabled || !target.enabled" />
      <component :is="targetKinds.find(group => group.kind === target.kind)?.icon" class="ob-action-icon" aria-hidden="true" />
      <span>{{ targetName(target) }}</span>
      <small v-if="!target.enabled">已停用</small><small v-else-if="target.current">本机</small>
    </label>
    <span v-if="!targets.length">请先在通知管理中添加接收目标。</span>
  </div>
</template>

<style scoped>
.recipient-choices { display:grid; gap:2px 12px; grid-template-columns:repeat(auto-fit,minmax(min(210px,100%),1fr)); color:var(--ob-text); font-size:var(--ob-size-control); line-height:var(--ob-line-control); }
.recipient-choices label { display:flex; align-items:center; gap:8px; padding:5px; min-height:36px; min-width:0; border-radius:8px; cursor:pointer; overflow-wrap:anywhere; }
.recipient-choices label:not(.is-off):hover { background:var(--ob-hover); }
.recipient-choices .is-off { color:var(--ob-text-subtle); cursor:not-allowed; }
.recipient-choices input { width:16px; height:16px; flex:none; accent-color:var(--ob-chat-button); cursor:inherit; }
.recipient-choices label:focus-within { outline:2px solid var(--ob-blue); outline-offset:-2px; }
.recipient-choices small { margin-left:auto; font-size:var(--ob-size-caption); color:var(--ob-text-subtle); flex:none; }
@media (max-width:760px) { .recipient-choices label { min-height:40px; } }
</style>
