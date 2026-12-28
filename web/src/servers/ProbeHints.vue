<script setup>
import { nextTick, onBeforeUnmount, onDeactivated, ref, useId } from 'vue';
import { computePosition, flip, offset, shift } from '@floating-ui/dom';
import MeshSheet from './mesh/MeshSheet.vue';

// One tooltip and one detail surface for the entire board, not a popper per reading.
const props = defineProps({phone: Boolean});
const id = useId(), tip = ref(null), hint = ref('');
const open = ref(false), heading = ref(''), body = ref('');
let anchor = null, timer, text;
function hide() {
  clearTimeout(timer);
  if (!anchor) return;
  // Keep the native title as a fallback, but never draw both tips over each other.
  // A poll may already have supplied a newer title.
  if (anchor.getAttribute('title') === '') anchor.title = text;
  if (anchor.getAttribute('aria-describedby') === id) anchor.removeAttribute('aria-describedby');
  anchor = null;
  hint.value = '';
  window.removeEventListener('scroll', hide, true);
  window.removeEventListener('resize', hide);
  document.removeEventListener('keydown', escape);
}
function escape(event) { if (event.key === 'Escape') hide(); }
function enter(event) {
  if (props.phone || open.value || event.pointerType === 'touch' || event.buttons) return;
  const focus = event.type === 'focusin';
  if (focus && !event.target.matches(':focus-visible')) return;
  const el = event.target.closest('[title]');
  if (el === anchor || !el?.title) return;
  hide();
  anchor = el;
  text = el.title;
  el.title = '';
  window.addEventListener('scroll', hide, true);
  window.addEventListener('resize', hide);
  document.addEventListener('keydown', escape);
  timer = setTimeout(async () => {
    if (!el.getClientRects().length) return hide();
    hint.value = text;
    await nextTick();
    const panel = tip.value;
    if (!panel) return;
    const {x, y} = await computePosition(el, panel, {strategy: 'fixed', placement: 'bottom', middleware: [offset(7), flip(), shift({padding: 10})]});
    if (anchor !== el || tip.value !== panel) return;
    Object.assign(panel.style, {left: `${x}px`, top: `${y}px`, visibility: 'visible'});
    if (!el.hasAttribute('aria-describedby')) el.setAttribute('aria-describedby', id);
  }, focus ? 0 : 160);
}
function leave(event) {
  if (!(event.relatedTarget instanceof Node) || !anchor?.contains(event.relatedTarget)) hide();
}
function explain(event) {
  const button = event.target.closest('button[data-explain]');
  hide();
  if (!button) return;
  // Capture the native button's click (including Enter/Space) before the card or row.
  event.stopPropagation();
  const lines = button.title.split('\n');
  heading.value = button.dataset.explain || lines.shift();
  body.value = lines.join(button.hasAttribute('data-service') && lines.length === 2 ? ' · ' : '\n');
  open.value = true;
}
onBeforeUnmount(hide);
onDeactivated(() => { hide(); open.value = false; });
</script>
<template>
  <div class="pb" @pointerover="enter" @pointerout="leave" @focusin="enter" @focusout="leave" @pointerdown.capture="hide" @click.capture="explain">
    <slot />
    <Teleport to="body"><div v-if="hint" :id="id" ref="tip" class="pb-tooltip" role="tooltip">{{ hint }}</div></Teleport>
    <MeshSheet v-if="phone" v-model="open" :title="heading" panel-class="pb-explanation">
      <p class="pb-explanation-text">{{ body }}</p>
    </MeshSheet>
    <el-dialog v-else v-model="open" :title="heading" width="450px" align-center append-to-body destroy-on-close
      class="instance-ui servers-ui pb-explanation" modal-class="pb-explanation-overlay">
      <p class="pb-explanation-text">{{ body }}</p>
    </el-dialog>
  </div>
</template>
