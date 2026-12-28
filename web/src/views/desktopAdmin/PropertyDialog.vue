<script setup>
import {X} from '@lucide/vue';

const props = defineProps({
  open: Boolean,
  title: {type: String, required: true},
  confirm: String,
  busy: Boolean,
  disabled: Boolean,
  compact: Boolean,
  danger: Boolean,
});
const emit = defineEmits(['close', 'closed', 'confirm']);
function close() { if (!props.busy) emit('close'); }
</script>

<template>
  <el-dialog class="settings-ui obd-admin-dialog" append-to-body align-center destroy-on-close
    :model-value="open" :title="title" :width="compact ? '410px' : '810px'" :show-close="false"
    :close-on-click-modal="!confirm" :before-close="close" @closed="emit('closed')">
    <template #header="{titleId}">
      <h2 :id="titleId">{{ title }}</h2>
      <button type="button" class="obd-button quiet" aria-label="关闭" :disabled="busy" @click="close"><X class="ob-action-icon" aria-hidden="true"/></button>
    </template>
    <slot/>
    <template v-if="confirm" #footer>
      <button type="button" class="obd-button" :disabled="busy" @click="close">取消</button>
      <button type="button" class="obd-button primary" :class="{'is-danger': danger}" :disabled="disabled || busy" :aria-busy="busy" @click="emit('confirm')">{{ busy ? '处理中…' : confirm }}</button>
    </template>
  </el-dialog>
</template>

<style>
.settings-ui.obd-admin-dialog.el-dialog {
  --property-pad: 18px;
  display: flex; flex-direction: column; overflow: hidden; margin: auto; padding: 0;
  max-height: min(86dvh, 744px); max-width: calc(100vw - 48px); border-radius: 10px;
  border: 1px solid var(--ob-border-strong); background: var(--ob-surface); box-shadow: var(--ob-shadow-dialog);
}
.obd-admin-dialog.el-dialog :is(.el-dialog__header, .el-dialog__footer) {
  display: flex; align-items: center; gap: 8px; flex: none; margin: 0; padding: 8px var(--property-pad);
  background: var(--ob-sidebar); border-color: var(--ob-border);
}
.obd-admin-dialog.el-dialog .el-dialog__header { border-bottom: 1px solid var(--ob-border); padding-block: 5px; justify-content: space-between; }
.obd-admin-dialog.el-dialog .el-dialog__header h2 { font-size: var(--ob-size-nav); font-weight: var(--ob-weight-title); line-height: var(--ob-line-body); color: var(--ob-text-strong); overflow-wrap: anywhere; }
.obd-admin-dialog.el-dialog .el-dialog__header .obd-button { margin-right: -6px; }
.obd-admin-dialog.el-dialog .el-dialog__body {
  padding: 16px var(--property-pad); min-height: 0; overflow: auto; overscroll-behavior: contain; scroll-padding-block: 10px;
  color: var(--ob-text); font-size: var(--ob-size-control); line-height: var(--ob-line-control); overflow-wrap: anywhere;
}
.obd-admin-dialog.el-dialog .el-dialog__footer { justify-content: flex-end; }
.obd-admin-dialog.el-dialog .el-dialog__footer .obd-button { min-width: 72px; }
.obd-admin-dialog.el-dialog .obd-button.is-danger:not(:disabled) { color: var(--ob-text-inverse); background: var(--ob-danger); }
.obd-admin-dialog.el-dialog .obd-button.is-danger:not(:disabled):hover { background: color-mix(in srgb, var(--ob-danger) 90%, var(--ob-text)); }
@media (max-width: 660px), (max-height: 480px) {
  .settings-ui.obd-admin-dialog.el-dialog { --property-pad: 12px; max-width: calc(100vw - 16px); max-height: calc(var(--mobile-viewport-height, 100dvh) - 18px); }
  .obd-admin-dialog.el-dialog .el-dialog__body { padding-block: 12px; }
  .obd-admin-dialog.el-dialog .obd-button { min-height: 36px; }
}
</style>
