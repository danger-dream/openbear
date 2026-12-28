<script setup>
import {computed} from 'vue';
import {ChevronRight, Pencil} from '@lucide/vue';
import {settingRangeLabel} from '../settingsDisplay.js';

const props = defineProps({
  field: Object, open: Boolean, searching: Boolean, editing: Boolean, dirty: Boolean, busy: Boolean, saving: Boolean,
});
const emit = defineEmits(['edit', 'expand', 'toggle']);
const shortened = computed(() => !props.open && !props.searching && props.field.desc?.length > 65);
const description = computed(() => shortened.value ? props.field.desc.slice(0, 65).replace(/[，、。；,; ]+$/, '') + '…' : props.field.desc);
const pending = computed(() => props.field.modified && props.field.effect === '需要重启');
const value = computed(() => {
  const f = props.field;
  if (f.sensitive || f.readOnly) return f.label;
  if (f.editor === 'template' || f.editor === 'prompt') return f.builtin ? '内置默认' : '已自定义';
  if (f.kind === 'multi') {
    if (f.value.length) return `已选 ${f.value.length} 项`;
    if (f.path === 'models.compressionModels') return '使用当前模型';
    return f.path.startsWith('models.') ? '自动选择' : '未选择';
  }
  if (f.options.length) return f.options.find(item => item.value === f.value)?.label || (f.path === 'assistant.model' ? '所选模型不可用' : f.label);
  return f.label;
});
</script>

<template>
  <div class="cfg-row">
    <button class="conf-title" type="button" :aria-expanded="open" :aria-controls="open ? `info-${field.path}` : undefined"
      :title="open ? '收起配置详情' : '显示配置路径与取值范围'" @click="emit('expand')">
      <span>{{ field.title }}</span><ChevronRight class="ob-action-icon" aria-hidden="true" />
    </button>
    <span class="cfg-effect" :class="{warning:field.effect === '需要重启'}">{{ pending ? '待重启' : field.effect }}</span>
    <div class="cfg-value">
      <span v-if="field.readOnly" class="read-value" :title="value">{{ value }}</span>
      <button v-else-if="field.kind === 'bool'" type="button" class="sys-switch" :class="{unsupported:field.fastBlocked}" role="switch" :aria-label="field.title"
        :aria-checked="Boolean(field.value && !field.fastBlocked)" :aria-busy="saving" :disabled="busy || field.fastBlocked" @click="emit('toggle')" />
      <span v-else-if="editing" class="edit-label">正在编辑</span>
      <button v-else class="conf-val" type="button" :disabled="busy || (!dirty && field.path === 'assistant.thinkingLevel' && field.options.length < 2)"
        :aria-label="`编辑${field.title}：${value}`" :title="value" @click="emit('edit')">
        <span>{{ value }}</span><Pencil class="ob-action-icon" aria-hidden="true" />
      </button>
    </div>
    <p v-if="description" class="sys-desc">{{ description }}<button v-if="shortened" class="read-more" type="button" :aria-label="`展开说明：${field.title}`" @click="emit('expand')">展开</button></p>
    <div v-if="field.readOnly || field.sensitive || dirty || field.fastBlocked" class="cfg-flags">
      <span v-if="field.readOnly">{{ field.path.startsWith('webhooks.scripts.') ? '自动检测' : '只读' }}</span>
      <span v-if="dirty" class="warning">未保存</span>
      <span v-if="field.sensitive">敏感</span>
      <span v-if="field.fastBlocked">模型不支持</span>
    </div>
  </div>
  <div v-if="open" :id="`info-${field.path}`" class="cfg-info">
    <code>{{ field.path }}</code>
    <span v-if="field.min != null || field.max != null">{{ settingRangeLabel(field) }}</span>
    <span v-else-if="field.unit">单位 {{ field.unit }}</span>
    <span v-if="field.nullable || field.sensitive">{{ field.placeholder }}</span>
  </div>
</template>

<style scoped>
.cfg-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(128px, 23%);
  align-items: center;
  gap: 0 14px;
  padding: 6px 6px 8px;
  overflow-wrap: anywhere;
}
.conf-title, .conf-val {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 32px;
  max-width: 100%;
  min-width: 0;
  text-align: left;
  border-radius: 6px;
  font-weight: var(--ob-weight-medium);
  color: var(--ob-text-strong);
}
.conf-title { justify-self: start; }
.conf-title span, .conf-val span { min-width: 0; }
.conf-title svg { color: var(--ob-text-subtle); transition: transform var(--ob-feedback) ease; }
.conf-title[aria-expanded=true] svg { transform: rotate(90deg); }
.cfg-effect, .edit-label, .cfg-info, .read-value, .cfg-flags {
  color: var(--ob-text-subtle);
  font-size: var(--ob-size-caption);
  line-height: var(--ob-line-caption);
}
.cfg-effect { text-align: right; }
.cfg-value { display: flex; justify-content: flex-end; min-width: 0; }
.conf-val {
  padding: 3px 6px;
  text-align: right;
  font-variant-numeric: tabular-nums;
  border: 1px solid var(--ob-border);
  background: var(--ob-sidebar);
}
.conf-val svg { color: var(--ob-text-subtle); }
.conf-val:hover:not(:disabled) { border-color: var(--ob-border-strong); background: var(--ob-surface-soft); }
.read-value, .cfg-info code { font-family: var(--ob-font-mono); overflow-wrap: anywhere; }
.read-value { text-align: right; }
.sys-desc, .cfg-flags { grid-column: 1 / -1; }
.sys-desc { color: var(--ob-text-subtle); font-size: var(--ob-size-control); line-height: var(--ob-line-control); text-wrap: pretty; }
.expanded .sys-desc { color: var(--ob-text); }
.read-more { margin-left: 4px; padding-inline: 4px; min-height: 24px; color: var(--ob-blue); font-size: var(--ob-size-caption); }
.read-more:hover { text-decoration: underline; }
.cfg-flags, .cfg-info { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
.cfg-flags { margin-top: 4px; }
.cfg-flags span { border: 1px solid var(--ob-border); padding: 0 5px; border-radius: 5px; }
.cfg-info { justify-content: space-between; padding: 0 6px 10px; }
.compact .cfg:not(.expanded) .sys-desc { display: none; }
.compact .cfg:not(.expanded) .cfg-row { padding-block: 5px; }
.compact .cfg:not(.expanded) .conf-title { font-weight: var(--ob-weight-regular); }
@container config-area (max-width: 660px) {
  .cfg-row { gap: 0 6px; grid-template-columns: minmax(0, 1fr) auto minmax(112px, 23%); padding-inline: 2px; }
  .cfg-info { padding-inline: 2px; }
  .conf-val { font-size: var(--ob-size-control); line-height: var(--ob-line-control); padding-inline: 4px; }
}
@container config-area (max-width: 490px) {
  .cfg-row { grid-template-columns: minmax(0, 1fr) minmax(90px, 36%); gap: 0 5px; padding-block: 8px; }
  .cfg-effect { grid-area: 2/1; text-align: left; }
  .cfg-value { grid-area: 1/2/3/3; }
  .conf-val { min-height: 36px; }
  .sys-desc { margin-top: 4px; font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); }
  .read-more { min-height: 30px; }
}
</style>
