<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Copy, Eye, EyeOff, Plus, ShieldCheck, X } from '@lucide/vue';
import { copyAssetText } from './assetLibrary.js';

const props = defineProps({ fields: { type: Array, default: () => [] }, editing: Boolean });
const visible = ref(new Set());
const hide = () => visible.value.clear();
function toggle(field) {
  if (visible.value.has(field)) visible.value.delete(field);
  else visible.value.add(field);
}
function remove(index) {
  visible.value.delete(props.fields[index]);
  props.fields.splice(index, 1);
}
// Password inputs strip line breaks. Pasting a private key must retain its original lines.
function pasteValue(event, field) {
  const text = event.clipboardData?.getData('text/plain');
  if (!text || !/[\r\n]/.test(text)) return;
  event.preventDefault();
  const { selectionStart, selectionEnd } = event.target;
  field.value = field.value.slice(0, selectionStart) + text + field.value.slice(selectionEnd);
}
const vResizeValue = {
  mounted(el) {
    el.observer = new ResizeObserver(() => {
      if (el.lastWidth === el.clientWidth) return;
      el.lastWidth = el.clientWidth;
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    });
    el.observer.observe(el);
  },
  beforeUnmount(el) { el.observer?.disconnect(); },
};
function onVisibility() { if (document.hidden) hide(); }
watch(() => props.fields, hide);
onMounted(() => document.addEventListener('visibilitychange', onVisibility));
onBeforeUnmount(() => document.removeEventListener('visibilitychange', onVisibility));
</script>

<template>
  <div v-if="editing" class="al-line al-edit-label">
    <span class="al-grow">凭证字段</span>
    <button type="button" class="al-btn" @click="fields.push({key: '', value: ''})"><Plus />添加字段</button>
  </div>
  <div :class="editing ? 'al-field-edit' : 'al-fields'">
    <div v-for="(field, i) in fields" :key="i" class="al-field-row">
      <input v-if="editing" v-model="field.key" class="al-input al-field-name" aria-label="字段名" placeholder="字段名" autocomplete="off" />
      <div class="al-grow">
        <div v-if="!editing" class="al-field-key">{{ field.key }}</div>
        <div class="al-line" data-credential-value>
          <template v-if="editing">
            <el-input v-if="visible.has(field)" v-model="field.value" type="textarea" :autosize="{minRows: 1, maxRows: 10}" placeholder="字段值（支持多行）" :aria-label="`${field.key || '字段'}的值`" spellcheck="false" autocomplete="off" />
            <button v-else-if="/[\r\n]/.test(field.value)" type="button" class="al-input al-cut" title="显示后编辑多行内容" @click="toggle(field)">•••••••• · 多行</button>
            <input v-else class="al-input" type="password" :value="field.value" :aria-label="`${field.key || '字段'}的值`" placeholder="字段值" autocomplete="new-password"
              @input="field.value = $event.target.value" @paste="pasteValue($event, field)" />
          </template>
          <textarea v-else-if="visible.has(field)" rows="1" class="al-value" readonly :value="field.value" :aria-label="`${field.key}的值`" v-resize-value />
          <span v-else class="al-value">{{ field.value ? '••••••••••••' : '（空）' }}</span>
        </div>
      </div>
      <button type="button" class="al-btn al-icon" :aria-pressed="visible.has(field)" :aria-label="`${visible.has(field) ? '隐藏' : '显示'}${field.key || '字段值'}`" @click="toggle(field)">
        <EyeOff v-if="visible.has(field)" /><Eye v-else />
      </button>
      <button v-if="editing" type="button" class="al-btn al-icon al-danger" aria-label="移除字段" @click="remove(i)"><X /></button>
      <button v-else type="button" class="al-btn al-icon" :aria-label="`复制${field.key}`" :disabled="!field.value" @click="copyAssetText(field.value, field.key)"><Copy /></button>
    </div>
  </div>
  <p v-if="!editing" class="al-privacy al-line"><ShieldCheck />可直接复制单个字段。离开这条凭证后，已显示的值会重新隐藏。</p>
</template>
