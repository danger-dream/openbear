<script setup>
import { computed, h } from 'vue';
import { ArrowDown, ArrowUp, Check, CircleDashed, FileText, GripVertical, Pause, Pin } from '@lucide/vue';
import { assetTitle, excerpt, status, statuses, usedAt } from './assetLibrary.js';

const props = defineProps({ item: Object, kind: String, mode: String, active: Boolean, selected: Boolean,
  query: String, match: String, first: Boolean, last: Boolean, busy: Boolean });
const emit = defineEmits(['open', 'select', 'move']);
const state = computed(() => status(props.kind, props.item));
const label = computed(() => {
  if (state.value !== 'enabled') return statuses[state.value];
  return props.kind === 'secret' ? usedAt(props.item, true) : props.item.project;
});
const snippet = computed(() => props.match || props.item.note || props.item.summary || excerpt(props.item.body) || props.item.tags || (props.kind === 'secret' ? '' : props.item.name));
function Highlight({ text }) {
  const value = String(text || ''), index = value.toLowerCase().indexOf(props.query.toLowerCase());
  if (index < 0 || !props.query) return value;
  const end = index + props.query.length;
  return [value.slice(0, index), h('mark', value.slice(index, end)), value.slice(end)];
}
</script>

<template>
  <div class="al-row" :class="{ 'is-current': mode === 'select' ? selected : active }" :data-ob-key="`${kind}:${item.id}`">
    <span v-if="mode === 'sort'" class="drag-handle"><GripVertical /></span>
    <button type="button" class="al-row-main" :disabled="mode === 'sort' || busy" :aria-pressed="mode === 'select' ? selected : undefined"
      :aria-current="mode === 'browse' && active ? 'true' : undefined" @click="mode === 'select' ? emit('select') : emit('open')">
      <span v-if="mode === 'select'" class="al-tick"><Check v-if="selected" /></span>
      <FileText v-else-if="kind === 'doc' && mode === 'browse'" />
      <span class="al-grow">
        <span class="al-line">
          <span class="al-row-title al-grow al-cut" :title="assetTitle(item)"><Highlight :text="assetTitle(item)" /></span>
          <span v-if="label && mode !== 'sort'" class="al-row-meta" :class="state">
            <Pin v-if="state === 'always'" /><CircleDashed v-else-if="state === 'index'" /><Pause v-else-if="state === 'off'" />
            <span class="al-cut">{{ label }}</span>
          </span>
        </span>
        <span v-if="snippet" class="al-summary al-cut"><Highlight :text="snippet" /></span>
      </span>
    </button>
    <template v-if="mode === 'sort'">
      <button type="button" class="al-btn al-icon" :disabled="first || busy" aria-label="向上移" @click="emit('move', -1)"><ArrowUp /></button>
      <button type="button" class="al-btn al-icon" :disabled="last || busy" aria-label="向下移" @click="emit('move', 1)"><ArrowDown /></button>
    </template>
  </div>
</template>
