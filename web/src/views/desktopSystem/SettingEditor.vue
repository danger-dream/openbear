<script setup>
import {computed, defineAsyncComponent, ref, watch} from 'vue';
import {Cable, Check, CodeXml, Play, RotateCcw} from '@lucide/vue';
import {Api, apiError} from '../../api.js';
import {mobileSelectOptions} from '../../mobileSelect.js';
import ModelOrderPicker from '../../components/ModelOrderPicker.vue';
import {settingDisplayValue, settingRangeLabel} from '../settingsDisplay.js';
import {fmtTokens} from '../consoleView/display.js';

const MdEditor = defineAsyncComponent(() => import('../../components/MdEditor.vue'));
const props = defineProps({
  field: Object, models: Array, modelValue: [String, Number, Array], error: String,
  busy: Boolean, saving: Boolean, testing: Boolean, changed: Boolean,
});
const emit = defineEmits(['update:modelValue', 'save', 'cancel', 'probe']);
const input = ref(null), feedback = ref(null), validation = ref('');
const code = ref(null), output = ref(null);
const previewing = ref(false), preview = ref(null), advanced = ref(false);
const value = computed({get: () => props.modelValue, set: v => {
  validation.value = '';
  preview.value = null;
  emit('update:modelValue', v);
}});
const numeric = computed(() => ['int', 'float', 'number'].includes(props.field.kind));
const integer = computed(() => props.field.kind === 'int' && !(props.field.displayScale > 1));
const prompt = computed(() => ['template', 'prompt'].includes(props.field.editor));
const order = computed(() => ({'models.compressionModels': '摘要模型', 'models.namingModels': '命名模型', 'models.suggestionModels': '推荐模型'})[props.field.path]);
const multi = computed(() => props.field.kind === 'multi');
const simple = computed(() => !prompt.value && !multi.value && !props.field.options.length);
const staleChoice = computed(() => !multi.value && props.field.options.length && !props.field.options.some(o => o.value === value.value));
const canSave = computed(() => !props.busy && props.changed && !staleChoice.value && (!props.field.sensitive || Boolean(String(value.value).trim())));
const options = computed(() => {
  const known = props.field.options;
  if (!multi.value) return known;
  const missing = props.field.value.filter(key => !known.some(o => o.value === key));
  return [...known, ...missing.map(key => ({value: key, label: `${key}（不可用）`}))];
});
const variables = computed(() => (props.field.variables || []).map(name => props.field.editor === 'template' ? `[[ ${name} ]]` : `{${name}}`));
for (const element of [feedback, output, code]) {
  watch(element, node => node?.scrollIntoView({block: 'nearest'}), {flush: 'post'});
}
watch(advanced, enabled => {
  if (!enabled) input.value?.scrollIntoView({block: 'nearest'});
}, {flush: 'post'});

function pick(item) {
  const selected = new Set(value.value);
  if (selected.has(item)) selected.delete(item);
  else selected.add(item);
  value.value = options.value.map(o => o.value).filter(key => selected.has(key));
}
function insert(variable) {
  const el = input.value;
  el.setRangeText(variable, el.selectionStart, el.selectionEnd, 'end');
  value.value = el.value;
  el.focus();
}
async function renderPreview() {
  const source = value.value;
  validation.value = '';
  previewing.value = true;
  try {
    const data = await Api.previewSettingPrompt(props.field.path, source);
    if (data?.ok === false) throw new Error(data.error || '预览失败');
    if (value.value === source) preview.value = data.rendered || '';
  } catch (e) {
    if (value.value === source) validation.value = apiError(e);
  } finally { previewing.value = false; }
}
function save() {
  if (!canSave.value) return;
  if (props.field.sensitive && /(\*\*\*|••)/.test(value.value)) {
    validation.value = '不能保存掩码，请输入完整的新值。';
    return;
  }
  if (numeric.value) {
    // Like SettingsValueDialog: bad numeric input must not become a nullable reset.
    const el = input.value;
    if (el.validity.badInput || (!props.field.nullable && !el.value)) validation.value = '请填写有效的数字';
    else if (integer.value && el.value && !Number.isSafeInteger(Number(el.value))) validation.value = '请填写整数';
    else if (el.validity.rangeUnderflow || el.validity.rangeOverflow) validation.value = `取值范围：${settingRangeLabel(props.field)}`;
    if (validation.value) { el.focus({preventScroll: true}); return; }
  }
  emit('save', value.value);
}
function keydown(event) {
  if (event.isComposing || event.keyCode === 229 || event.target.closest('.monaco-editor,.el-select,.model-order-picker')) return;
  if (event.key === 'Escape' && !props.busy) {
    event.stopPropagation();
    emit('cancel');
  } else if (event.key === 'Enter' && (event.target.tagName === 'INPUT' && simple.value || event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    save();
  }
}
</script>

<template>
  <div class="cfg-edit" :class="{simple}" @keydown="keydown">
    <ModelOrderPicker v-if="order" v-model="value" :models="models" :label="order" :disabled="busy"
      :empty-label="field.path === 'models.compressionModels' ? '使用当前执行模型' : '自动选择最便宜模型'"
      :footer-text="{'models.namingModels':'按调用次数循环候选；配置候选后不追加隐藏模型。', 'models.suggestionModels':'按顺序尝试，前一个失败才换下一个；配置候选后不追加隐藏模型。'}[field.path] || ''" />
    <div v-else-if="multi" class="multi-options" role="group" :aria-label="field.title">
      <label v-for="option in options" :key="option.value">
        <input type="checkbox" :disabled="busy" :checked="value.includes(option.value)" @change="pick(option.value)" />
        {{ option.label }} <small v-if="option.tokens != null">≈{{ fmtTokens(option.tokens) }} tokens</small>
      </label>
      <p v-if="!options.length">暂无可用选项</p>
    </div>
    <template v-else-if="prompt">
      <div v-if="variables.length && !advanced" class="variables" role="group" aria-label="插入变量">
        <button v-for="variable in variables" :key="variable" type="button" class="sys-btn" :disabled="busy" @click="insert(variable)">{{ variable }}</button>
      </div>
      <div v-if="advanced" ref="code" class="editor-code">
        <MdEditor v-model="value" :read-only="busy" :completion-mode="field.editor === 'template' ? 'template' : 'none'" :completion-roots="field.completionRoots" />
      </div>
      <textarea v-else ref="input" v-model="value" class="edit-input" :readonly="busy" :aria-label="field.title" rows="7" spellcheck="false" />
      <div class="preview-actions">
        <button type="button" class="sys-btn" :disabled="busy || previewing" @click="renderPreview"><Play class="ob-action-icon" aria-hidden="true" />{{ previewing ? '渲染中…' : '预览' }}</button>
        <button type="button" class="sys-btn" :disabled="busy" @click="emit('save', field.editor === 'template' ? field.defaultValue : '')"><RotateCcw class="ob-action-icon" aria-hidden="true" />恢复内置默认</button>
        <button type="button" class="sys-btn" :aria-pressed="advanced" @click="advanced = !advanced"><CodeXml class="ob-action-icon" aria-hidden="true" />{{ advanced ? '文本编辑' : field.editor === 'template' ? '代码补全' : '代码编辑' }}</button>
      </div>
      <div v-if="preview !== null" ref="output" class="preview" role="status"><p>渲染预览 · 示例参数</p><pre>{{ preview }}</pre></div>
    </template>
    <el-select v-else-if="field.path === 'assistant.model'" v-model="value" filterable :aria-label="field.title" :disabled="busy"
      :popper-options="mobileSelectOptions()" :empty-values="[null, undefined]" placeholder="跟随新会话默认模型">
      <el-option v-for="option in options" :key="option.value" :value="option.value" :label="option.label" />
    </el-select>
    <select v-else-if="options.length" v-model="value" class="edit-input" :aria-label="field.title" :disabled="busy">
      <option v-for="option in options" :key="option.value" :value="option.value">{{ option.label }}</option>
    </select>
    <div v-else class="input-unit">
      <input ref="input" class="edit-input" :value="value" :type="field.sensitive ? 'password' : numeric ? 'number' : 'text'"
        :autocomplete="field.sensitive ? 'new-password' : 'off'" :aria-label="field.title" :placeholder="field.sensitive ? '输入新值' : field.placeholder"
        :min="settingDisplayValue(field, field.min)" :max="settingDisplayValue(field, field.max)" :step="integer ? 1 : 'any'"
        :aria-invalid="Boolean(validation || error)" :readonly="busy" @input="value = $event.target.value" />
      <span v-if="field.unit">{{ field.unit }}</span>
    </div>
    <p v-if="staleChoice" class="warning" role="status">先前选择已不可用，请重新选择。</p>
    <div class="edit-actions">
      <button v-if="field.path === 'browser.mainEndpoint'" type="button" class="sys-btn" :disabled="busy || testing" @click="emit('probe')">
        <Cable class="ob-action-icon" aria-hidden="true" />{{ testing ? '验证中…' : '测试连接' }}
      </button>
      <button type="button" class="sys-btn" :disabled="busy" @click="emit('cancel')">取消</button>
      <button type="button" class="sys-btn primary" :disabled="!canSave" @click="save">
        <Check class="ob-action-icon" aria-hidden="true" />{{ saving ? '保存中…' : order ? '保存模型及顺序' : '保存' }}
      </button>
    </div>
    <div v-if="validation || error" ref="feedback" role="alert">{{ validation || error }}</div>
  </div>
</template>

<style scoped>
.cfg-edit { display: grid; align-items: center; gap: 10px; grid-template-columns: minmax(0, 1fr); padding: 0 6px 13px; font-size: var(--ob-size-control); line-height: var(--ob-line-control); }
.input-unit, .edit-actions, .variables, .preview-actions, .multi-options, .multi-options label { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; min-width: 0; }
.edit-actions { justify-content: flex-end; }
.input-unit { flex-wrap: nowrap; color: var(--ob-text-subtle); white-space: nowrap; }
.edit-input { width: 100%; min-height: 34px; min-width: 0; padding: 5px 9px; border: 1px solid var(--ob-border-strong); background: var(--ob-surface); color: var(--ob-text); font-size: var(--ob-size-body); line-height: var(--ob-line-body); border-radius: 6px; }
.edit-input:focus { outline: 2px solid var(--ob-focus); border-color: var(--ob-blue); }
.multi-options { gap: 4px 16px; }
.multi-options label { min-height: 34px; cursor: pointer; overflow-wrap: anywhere; }
.multi-options small { color: var(--ob-text-subtle); font-size: var(--ob-size-caption); }
.variables, .preview-actions { gap: 4px; }
.variables { max-height: min(25vh, 136px); overflow-y: auto; scrollbar-width: thin; border-bottom: 1px solid var(--ob-border); }
.variables .sys-btn { font-family: var(--ob-font-mono); white-space: normal; overflow-wrap: anywhere; }
textarea.edit-input, .editor-code { height: clamp(160px, 36vh, 360px); font-family: var(--ob-font-mono); resize: vertical; }
.preview { color: var(--ob-text-subtle); }
.preview pre { padding: 9px; background: var(--ob-bg); max-height: 40vh; overflow-y: auto; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ob-text); border: 1px solid var(--ob-border); border-radius: 6px; }
[role=alert] { color: var(--ob-danger); overflow-wrap: anywhere; grid-column: 1/-1; }
.cfg-edit :deep(.model-picker-trigger) { background: var(--ob-surface); box-shadow: none; }
@container config-area (min-width: 491px) {
  .cfg-edit.simple { grid-template-columns: minmax(0, 1fr) auto; }
  .input-unit:has([type=number]) { max-width: 280px; }
}
@container config-area (max-width: 490px) {
  .cfg-edit { padding-inline: 2px; }
  .edit-input { min-height: 36px; }
}
</style>
