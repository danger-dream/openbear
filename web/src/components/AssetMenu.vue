<script setup>
import { ref } from 'vue';
import { X } from '@lucide/vue';
import { useDrawerSheet } from '../views/consoleView/useDrawerSheet.js';

const props = defineProps({ label: String, buttonClass: String, disabled: Boolean, placement: { type: String, default: 'bottom-end' } });
const emit = defineEmits(['open']);
const open = ref(false);
const { phone, sheetStyle, sheetDragging, sheetClosed, dragStart, dragMove, dragEnd, dragCancel } = useDrawerSheet(open);
function close() { open.value = false; }
</script>

<template>
  <template v-if="phone">
    <button type="button" class="al-btn" :class="buttonClass" :disabled="disabled" :aria-label="label" aria-haspopup="dialog" @click="emit('open'); open = true"><slot name="toggle" /></button>
    <el-drawer v-model="open" append-to-body destroy-on-close direction="btt" size="auto" :title="label" :with-header="false"
      class="al-menu-drawer mobile-viewport-sheet" :class="{'is-dragging': sheetDragging}" :style="sheetStyle" modal-class="al-sheet-overlay" @closed="sheetClosed">
      <div class="al-menu">
        <div class="al-menu-head" @pointerdown="dragStart" @pointermove="dragMove" @pointerup="dragEnd" @pointercancel="dragCancel">
          {{ label }}<button type="button" class="al-btn al-icon" aria-label="关闭" @click="close"><X /></button>
        </div>
        <slot :close="close" />
      </div>
    </el-drawer>
  </template>
  <el-popover v-else v-model:visible="open" :placement="props.placement" :width="286" trigger="click" :disabled="disabled"
    :show-arrow="false" popper-class="al-menu-popover" @before-enter="emit('open')">
    <template #reference>
      <button type="button" class="al-btn" :class="buttonClass" :disabled="disabled" :title="label" :aria-label="label" aria-haspopup="dialog"><slot name="toggle" /></button>
    </template>
    <div class="al-menu" @keydown.esc="close"><slot :close="close" /></div>
  </el-popover>
</template>
