<script setup>
import { computed, ref, watch } from 'vue';
import { X } from '@lucide/vue';
import { useDrawerSheet } from './consoleView/useDrawerSheet.js';
import { settingDisplayValue, settingRangeLabel } from './settingsDisplay.js';

const props = defineProps({
  spec: { type: Object, required: true },
  open: Boolean,
  value: String,
  summary: String,
  placeholder: String,
  multiline: Boolean,
  changed: Boolean,
  busy: Boolean,
  error: String,
});
const emit = defineEmits(['input', 'save', 'cancel', 'closed']);
const field = ref(null);
const validation = ref('');
const feedback = ref(null);
watch(feedback, node => node?.scrollIntoView({block: 'nearest'}), {flush: 'post'});
// A long description can push a focused input below the sheet's scrollport
// when the visual viewport shrinks. Never scroll while reading the body.
watch(field, (input, _, onCleanup) => {
  if (!input || typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(() => {
    if (document.activeElement === input) input.scrollIntoView({block: 'nearest'});
  });
  observer.observe(input.closest('.el-dialog__body'));
  onCleanup(() => observer.disconnect());
}, {flush: 'post'});
const numeric = computed(() => ['int', 'float', 'number'].includes(props.spec.kind));
const scaled = computed(() => props.spec.displayScale > 1);
const integer = computed(() => props.spec.kind === 'int' && !scaled.value);
const range = computed(() => settingRangeLabel(props.spec));
const canSave = computed(() => !props.busy && props.changed && (!props.spec.sensitive || Boolean(props.value.trim())));
const visible = computed({get: () => props.open, set: open => { if (!open) cancel(); }});
const {sheetStyle, sheetDragging, dragStart, dragMove, dragEnd, dragCancel} = useDrawerSheet(visible);

function cancel() {
  if (!props.busy) emit('cancel');
}
function sizeTextArea(input) {
  if (!props.multiline || !input) return;
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight + 2}px`;
}
function focusField() {
  // Element Plus first moves focus to the trap container in its next tick.
  requestAnimationFrame(() => {
    if (!props.open) return;
    sizeTextArea(field.value);
    field.value?.focus({preventScroll: true});
    field.value?.select();
    field.value?.scrollIntoView({block: 'nearest'});
  });
}
function onInput(event) {
  validation.value = '';
  sizeTextArea(event.target);
  emit('input', event.target.value);
}
function save() {
  if (!canSave.value) return;
  const input = field.value;
  if (numeric.value) {
    // A malformed number also has an empty value. Never turn it into a nullable reset.
    if (input.validity.badInput || (!props.spec.nullable && !input.value)) validation.value = '请填写有效的数字';
    else if (integer.value && input.value && !Number.isInteger(Number(input.value))) validation.value = '请填写整数';
    else if (input.validity.rangeUnderflow || input.validity.rangeOverflow) validation.value = `取值范围：${range.value}`;
    if (validation.value) {
      input.focus({preventScroll: true});
      return;
    }
  }
  emit('save');
}
function keydown(event) {
  if (event.isComposing || event.keyCode === 229) {
    event.stopPropagation();
    return;
  }
  if (event.key === 'Enter' && !props.multiline) {
    event.preventDefault();
    save();
  }
}
</script>

<template>
  <el-dialog
    :model-value="open" :title="spec.title" append-to-body align-center destroy-on-close
    class="settings-ui settings-value-editor" :class="{'is-dragging': sheetDragging}" :style="sheetStyle"
    modal-class="settings-value-overlay" transition="settings-value" :show-close="false"
    :before-close="cancel" @open-auto-focus="focusField" @closed="emit('closed')"
  >
    <template #header>
      <div class="settings-value-header" @pointerdown="!busy && dragStart($event)" @pointermove="dragMove" @pointerup="dragEnd" @pointercancel="dragCancel">
        <h2>{{ spec.title }}</h2>
        <button type="button" aria-label="关闭" :disabled="busy" @click="cancel"><X :size="16" aria-hidden="true" /></button>
      </div>
    </template>
    <p id="setting-description">{{ summary || spec.desc }}</p>
    <div class="setting-input" :class="{'has-unit': scaled}">
      <textarea v-if="multiline" ref="field" :value="value" rows="4" :placeholder="placeholder" :aria-label="spec.title"
        aria-describedby="setting-description setting-info" :readonly="busy" @input="onInput" @keydown="keydown" />
      <input v-else ref="field" :value="value" :type="spec.sensitive ? 'password' : numeric ? 'number' : 'text'"
        :min="settingDisplayValue(spec, spec.min)" :max="settingDisplayValue(spec, spec.max)" :step="integer ? 1 : 'any'"
        :inputmode="integer ? 'numeric' : numeric ? 'decimal' : undefined" :autocomplete="spec.sensitive ? 'new-password' : 'off'"
        :placeholder="spec.sensitive ? '输入新值' : placeholder" :aria-label="spec.title" aria-describedby="setting-description setting-info"
        :aria-invalid="Boolean(validation || error)" :readonly="busy" @input="onInput" @keydown="keydown" />
      <span v-if="scaled" aria-hidden="true">{{ spec.unit }}</span>
    </div>
    <p v-if="validation || error" ref="feedback" role="alert">{{ validation || error }}</p>
    <p id="setting-info">
      <span :class="{'is-warning': spec.effect === '需要重启'}">{{ spec.effect }}</span> · {{ spec.path }}
      <template v-if="spec.unit"> · 单位 {{ spec.unit }}</template>
      <template v-if="range"> · {{ range }}</template>
      <template v-if="summary && summary !== spec.desc"> · {{ spec.desc }}</template>
      <template v-if="spec.sensitive || spec.nullable"> · {{ placeholder }}</template>
    </p>
    <slot />
    <template #footer>
      <button type="button" :disabled="busy" @click="cancel">取消</button>
      <button type="button" class="settings-value-save" :disabled="!canSave" @click="save">{{ busy ? '保存中…' : '保存' }}</button>
    </template>
  </el-dialog>
</template>

<style>
/* Body-teleported Element Plus dialog. The same field survives rotation and keyboard resize. */
.settings-value-overlay.el-overlay { background-color: var(--ob-mask); overflow: hidden; }
.settings-value-overlay .el-overlay-dialog { align-items: center; justify-content: center; overflow: hidden; }
.settings-value-overlay .settings-value-editor.el-dialog {
  display: flex;
  flex-direction: column;
  width: min(450px, 94%);
  max-height: 90%;
  padding: 19px 0;
  border: 0;
  margin: 0;
  border-radius: 18px;
  background: var(--ob-chat-bg);
  box-shadow: var(--ob-shadow-dialog);
  color: var(--ob-chat-text);
  overflow-wrap: anywhere;
  --value-inset: 22px;
  transition: transform .18s ease, opacity .18s ease;
}
.settings-value-editor .el-dialog__header, .settings-value-editor .el-dialog__footer {
  flex: none;
  padding: 0 var(--value-inset);
}
.settings-value-header, .settings-value-editor .el-dialog__footer { display: flex; align-items: center; gap: 10px; }
.settings-value-header { justify-content: space-between; }
.settings-value-header h2 { font-size: 16px; font-weight: 600; line-height: 1.5; }
.settings-value-editor .el-dialog__body {
  min-height: 0;
  padding: 8px var(--value-inset) 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  font-size: 13px;
  line-height: 1.7;
  color: var(--ob-chat-subtle);
}
.settings-value-editor .setting-input { margin: 18px 0; }
.settings-value-editor .setting-input :is(input, textarea) {
  width: 100%;
  display: block;
  padding: 10px;
  border: 1px solid var(--ob-chat-line);
  border-radius: 9px;
  background: var(--ob-sidebar);
  color: var(--ob-chat-text);
  font-size: 16px;
  line-height: 1.7;
  scroll-margin-block: 6px;
}
.settings-value-editor .setting-input.has-unit { position: relative; }
.settings-value-editor .setting-input.has-unit input { padding-right: 54px; }
.settings-value-editor .setting-input.has-unit span { position: absolute; right: 14px; top: 50%; transform: translateY(-50%); pointer-events: none; }
.settings-value-editor .setting-input textarea { resize: vertical; min-height: calc(6.8em + 22px); max-height: calc(20.4em + 22px); }
.settings-value-editor .setting-input :focus { outline: 2px solid var(--ob-chat-text); outline-offset: 1px; }
.settings-value-editor [role="alert"] { color: var(--ob-danger); margin-bottom: 8px; }
.settings-value-editor .is-warning { color: var(--ob-warning); }
.settings-value-overlay .settings-value-editor .el-dialog__footer { justify-content: flex-end; border: 0; margin-top: 18px; }
.settings-value-editor button {
  border-radius: 8px;
  padding: 6px 12px;
  min-height: 34px;
  font-size: 13px;
  color: var(--ob-chat-text);
  background: var(--ob-chat-selected);
  transition: opacity .15s ease;
}
.settings-value-header button { flex: none; display: grid; place-items: center; width: 32px; min-height: 32px; padding: 0; border-radius: 50%; }
.settings-value-editor .settings-value-save { background: var(--ob-chat-button); color: var(--ob-chat-button-text); }
.settings-value-editor button:hover:not(:disabled) { opacity: .82; }
.settings-value-editor button:disabled { cursor: not-allowed; opacity: .5; }
.settings-value-overlay.settings-value-enter-active, .settings-value-overlay.settings-value-leave-active { transition: background-color 180ms ease; }
.settings-value-overlay.settings-value-enter-from, .settings-value-overlay.settings-value-leave-to { background-color: transparent; }
.settings-value-enter-from .settings-value-editor, .settings-value-leave-to .settings-value-editor { transform: translateY(8px); opacity: 0; }
@media (max-width: 760px) {
  .settings-value-overlay .el-overlay-dialog {
    top: var(--mobile-viewport-top, 0px);
    height: var(--mobile-viewport-height, 100dvh);
    bottom: auto;
    align-items: flex-end;
  }
  .settings-value-overlay .settings-value-editor.el-dialog {
    width: 100%;
    max-height: calc(100% - max(20px, env(safe-area-inset-top, 0px)));
    border-radius: 19px 19px 0 0;
    padding: 17px 0 max(20px, env(safe-area-inset-bottom, 0px));
    --value-inset: max(18px, env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px));
    transition: transform 280ms cubic-bezier(.22,.68,0,1);
  }
  html[data-openbear-keyboard] .settings-value-overlay .settings-value-editor.el-dialog { padding-bottom: 12px; }
  .settings-value-header { touch-action: none; user-select: none; }
  .settings-value-header button { width: 40px; }
  .settings-value-editor button { min-height: 40px; }
  .settings-value-overlay.settings-value-enter-active, .settings-value-overlay.settings-value-leave-active { transition: background-color 280ms linear; }
  .settings-value-overlay .settings-value-editor.is-dragging { transition: none; }
  .settings-value-leave-from .settings-value-editor { transform: translateY(var(--sheet-drag-y, 0px)); }
  .settings-value-enter-from .settings-value-editor, .settings-value-leave-to .settings-value-editor { transform: translateY(100%); opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .settings-value-overlay.settings-value-enter-active, .settings-value-overlay.settings-value-leave-active,
  .settings-value-overlay .settings-value-editor.el-dialog, .settings-value-editor button { transition: none; }
}
</style>
