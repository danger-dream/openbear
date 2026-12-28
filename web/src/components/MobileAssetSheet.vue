<script setup>
import { computed, watch } from 'vue';
import { useDrawerSheet } from '../views/consoleView/useDrawerSheet.js';

const props = defineProps({ open: Boolean, phone: Boolean, editing: Boolean, busy: Boolean, title: String });
const emit = defineEmits(['close']);
const visible = computed({ get: () => props.open, set: value => { if (!value) emit('close'); } });
const { sheetStyle, sheetDragging, sheetClosed, dragStart, dragMove, dragEnd, dragCancel } = useDrawerSheet(visible);
watch(() => props.phone, sheetClosed);
function start(event) {
  if (!props.busy && !props.editing && event.target.closest('.al-toolbar')) dragStart(event);
}
</script>

<template>
  <section v-if="!phone" class="al-pane"><slot /></section>
  <el-drawer v-else :model-value="open" direction="btt" size="calc(var(--mobile-viewport-height, 100dvh) - max(52px, env(safe-area-inset-top, 0px) + 36px))"
    :title="title" :with-header="false" append-to-body destroy-on-close modal-class="al-sheet-overlay"
    class="mobile-asset-sheet mobile-viewport-sheet" :class="{'is-dragging': sheetDragging}" :style="sheetStyle"
    :before-close="() => emit('close')" @closed="sheetClosed">
    <section class="al-pane" @pointerdown="start" @pointermove="dragMove" @pointerup="dragEnd" @pointercancel="dragCancel">
      <slot />
    </section>
  </el-drawer>
</template>

<style>
html .mobile-asset-sheet.el-drawer > .el-drawer__body { display: flex; min-height: 0; overflow: hidden; padding: 0; }
.al-sheet-overlay .el-drawer.btt { overflow: hidden; border-radius: 18px 18px 0 0; background: var(--ob-chat-panel); transition: transform 280ms cubic-bezier(.22,.68,0,1); }
.al-sheet-overlay .el-drawer.is-dragging { transition: none; user-select: none; }
.al-sheet-overlay.el-drawer-fade-enter-active, .al-sheet-overlay.el-drawer-fade-leave-active { transition: background-color 280ms linear; }
.al-sheet-overlay.el-drawer-fade-leave-from .el-drawer { transform: translateY(var(--sheet-drag-y, 0px)); }
.al-sheet-overlay.el-drawer-fade-leave-active .el-drawer { pointer-events: none; }
@media (prefers-reduced-motion: reduce) {
  .al-sheet-overlay .el-drawer.btt, .al-sheet-overlay.el-drawer-fade-enter-active, .al-sheet-overlay.el-drawer-fade-leave-active { transition: none; }
}
</style>
