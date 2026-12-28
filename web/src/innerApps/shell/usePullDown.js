import {computed, onBeforeUnmount, ref} from 'vue';
import {useDrawerSheet} from '../../views/consoleView/useDrawerSheet.js';

// Only the grip/header captures touches. Keep the live DOM at its dragged
// offset until the outgoing animation completes (including the iframe).
export function usePullDown(close) {
  const closing = ref(false);
  let timer;
  const sheet = useDrawerSheet(computed({get: () => !closing.value, set: dismiss}));
  const style = computed(() => ({
    transform: closing.value ? 'translateY(100%)' : sheet.sheetStyle.value?.transform,
    transition: sheet.sheetDragging.value ? 'none' : 'transform 180ms ease-out',
  }));
  const mask = computed(() => ({
    opacity: closing.value ? 0 : Math.max(0, 1 - (parseFloat(sheet.sheetStyle.value?.['--sheet-drag-y']) || 0) / 400),
    transition: sheet.sheetDragging.value ? 'none' : 'opacity 180ms ease-out',
  }));
  function reset() {
    clearTimeout(timer);
    closing.value = false;
    sheet.dragCancel();
    sheet.sheetClosed();
  }
  function dismiss() {
    if (closing.value) return;
    if (!sheet.phone.value || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return close();
    closing.value = true;
    timer = setTimeout(() => { reset(); close(); }, 185);
  }
  onBeforeUnmount(() => clearTimeout(timer));
  const grip = {pointerdown: sheet.dragStart, pointermove: sheet.dragMove, pointerup: sheet.dragEnd, pointercancel: sheet.dragCancel};
  return {grip, mask, style, dismiss, reset};
}
