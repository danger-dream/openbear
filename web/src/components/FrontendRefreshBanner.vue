<script setup>
import {RefreshCw} from '@lucide/vue';
defineProps({failed:Boolean, busy:Boolean, desktop:Boolean});
defineEmits(['refresh']);
</script>

<template>
  <div class="frontend-refresh" role="status" data-testid="frontend-refresh-required">
    <RefreshCw class="ob-action-icon" aria-hidden="true" />
    <span>{{ failed ? '部分页面资源加载失败' : '主控页面版本已变化' }}</span>
    <button type="button" :disabled="busy" @click="$emit('refresh')">
      {{ busy ? '正在检查…' : desktop ? '重新载入' : '刷新页面' }}
    </button>
  </div>
</template>

<style scoped>
.frontend-refresh {
  display: flex; align-items: center; gap: 8px; flex: none; padding: 5px max(14px, var(--obd-right, 0px)) 5px 14px;
  background: var(--ob-info-soft); color: var(--ob-text); border-bottom: 1px solid var(--ob-border);
  font-size: var(--ob-size-control); line-height: var(--ob-line-control);
}
.frontend-refresh svg { flex: none; color: var(--ob-info); }
.frontend-refresh span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
button {
  padding: 3px 12px; min-height: 32px; border: 1px solid var(--ob-border-strong); border-radius: 8px;
  font: inherit; font-weight: var(--ob-weight-medium); background: var(--ob-surface); color: var(--ob-text); cursor: pointer;
  -webkit-app-region: no-drag;
}
button:is(:hover,:active):not(:disabled) { background: var(--ob-hover); }
button:disabled { color: var(--ob-text-subtle); cursor: progress; }
button:focus-visible { outline: 2px solid var(--ob-blue); outline-offset: 2px; }
@media (max-width:760px), (pointer:coarse) {
  .frontend-refresh { padding: 3px max(10px, var(--obd-right, 0px)) 3px 10px; }
  button { min-height: 40px; }
}
</style>
