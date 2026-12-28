<script setup>
import {onBeforeUnmount, onMounted, ref} from 'vue';
import {X} from '@lucide/vue';
import {usePullDown} from './usePullDown.js';

const props = defineProps({title: String, anchor: Object});
const emit = defineEmits(['close']);
const dialog = ref(null), box = ref(null), position = ref({});
const {mask, grip, style, dismiss} = usePullDown(() => emit('close'));
function place() {
  if (!props.anchor || window.matchMedia?.('(max-width: 760px)').matches) { position.value = {}; return; }
  const rect = props.anchor.getBoundingClientRect();
  const {offsetWidth, offsetHeight} = box.value;
  const below = rect.bottom + 5;
  const top = below + offsetHeight <= window.innerHeight - 8 ? below : rect.top - offsetHeight - 5;
  position.value = {position: 'absolute', left: `${Math.max(8, Math.min(window.innerWidth - offsetWidth - 8, rect.right - offsetWidth))}px`,
    top: `${Math.max(8, top)}px`};
}
onMounted(() => {
  if (dialog.value.showModal) dialog.value.showModal();
  else dialog.value.setAttribute('open', '');
  place();
  window.addEventListener('resize', place);
});
onBeforeUnmount(() => { dialog.value?.close?.(); window.removeEventListener('resize', place); });
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" class="ia-sheet" :class="{menu: anchor}" :aria-label="title" @cancel.prevent="dismiss" @keydown.esc.stop.prevent="dismiss">
      <div class="ia-veil" :style="mask" @click="dismiss"></div>
      <section ref="box" :style="[style, position]">
        <header v-on="grip"><strong>{{ title }}</strong><button type="button" aria-label="关闭面板" @click="dismiss"><X :size="18"/></button></header>
        <div class="ia-options"><slot/></div>
      </section>
    </dialog>
  </Teleport>
</template>

<style scoped>
.ia-sheet { position: fixed; z-index: 3100; inset: var(--mobile-viewport-top, 0px) 0 auto; box-sizing: border-box; width: 100%; height: var(--mobile-viewport-height, 100dvh); max-width: none; max-height: none; margin: 0; padding: 12px; overflow: hidden; background: transparent; border: 0; color: var(--ob-chat-text); font: inherit; font-size: 14px; line-height: 1.55; }
.ia-sheet[open] { display: grid; place-items: center; }
.ia-sheet::backdrop { background: transparent; }
.ia-veil { position: absolute; inset: 0; background: var(--ob-mask); }
section { position: relative; display: flex; flex-direction: column; width: min(430px, 100%); max-height: 100%; min-height: 0; overflow: hidden; background: var(--ob-chat-panel); border: 1px solid var(--ob-chat-line); border-radius: 15px; box-shadow: var(--ob-shadow-dialog); }
header { position: relative; display: flex; align-items: center; justify-content: space-between; padding: 8px 10px 4px 18px; gap: 6px; }
strong { font-weight: 600; overflow-wrap: anywhere; }
.ia-options { overflow: auto; padding: 4px 10px 12px; overscroll-behavior: contain; overflow-wrap: anywhere; }
.ia-options :deep(p) { margin: 6px 8px 12px; }
.ia-sheet :deep(button) { display: flex; justify-content: flex-start; align-items: center; gap: 9px; padding: 6px 10px; min-height: 36px; width: 100%; border: none; background: transparent; border-radius: 8px; color: inherit; text-align: left; cursor: pointer; font-size: 14px; }
.ia-sheet header button { width: auto; }
.ia-sheet :deep(svg) { flex: none; stroke-width: 1.7; }
.ia-sheet :deep(button:is(:hover,[aria-pressed=true])) { background: var(--ob-chat-hover); }
.ia-sheet :deep(button.primary) { justify-content: center; background: var(--ob-chat-button); color: var(--ob-chat-button-text); }
.ia-sheet :deep(button.danger) { color: var(--ob-danger); }
.ia-sheet :deep(button:disabled) { cursor: default; opacity: .6; }
.ia-sheet :deep(small) { display: block; color: var(--ob-chat-subtle); font-size: 13px; }
@media (min-width: 761px) {
  .menu .ia-veil { background: transparent; }
  .menu section { width: 210px; border-radius: 12px; box-shadow: var(--ob-shadow-popover); }
  .menu .ia-options :deep(button) { font-size: 13px; min-height: 34px; gap: 10px; }
  .menu .ia-options :deep(svg) { color: var(--ob-chat-subtle); }
  .menu .ia-options :deep(.danger svg) { color: inherit; }
  .menu header { display: none; }
  .menu .ia-options { padding: 7px; }
}
@media (max-width: 760px) {
  .ia-sheet[open] { align-items: end; padding: max(10px, env(safe-area-inset-top)) 0 0; }
  section { width: 100%; border-radius: 18px 18px 0 0; padding-bottom: env(safe-area-inset-bottom); }
  header { padding-top: 12px; touch-action: none; }
  header::before { content: ''; position: absolute; top: 6px; left: 50%; width: 36px; height: 3px; transform: translateX(-50%); background: var(--ob-chat-border); border-radius: 2px; }
  .ia-sheet :deep(button) { min-height: 44px; }
}
</style>
