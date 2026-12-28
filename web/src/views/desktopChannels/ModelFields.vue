<script setup>
import { computed } from 'vue';
import { ChevronRight, Plus, Trash2 } from '@lucide/vue';
import { priceTable, rateLabels } from './channelData.js';

const props = defineProps({ form:Object, overlay:Object, levelLabels:Object, modalities:Object });
const levels = computed({
  get: () => props.form.thinkingLevels.split(',').filter(Boolean),
  set: values => {
    const ordered = Object.keys(props.levelLabels).filter(level => values.includes(level));
    props.form.thinkingLevels = ordered.join(',');
    if (!ordered.includes(props.form.defaultThinkingLevel)) props.form.defaultThinkingLevel = ordered.at(-1) || '';
  },
});
const modes = computed(() => props.form.supportsFast ? ['cost', 'fastCost'] : ['cost']);
const extra = computed(() => [...new Set([...Object.keys(props.modalities), ...props.form.otherInputs])].filter(k => k !== 'text' && k !== 'image'));
function json(text, label) {
  let value;
  try { value = JSON.parse(text.trim() || '{}'); } catch { /* report field below */ }
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error(`${label}必须是有效的 JSON 对象`);
  return value;
}
function validate() {
  if (!props.form.supportsFast) return {};
  const { body, headers } = props.overlay;
  const fastRequest = !body.trim() && !headers.trim() ? null : {
    body:json(body, 'Fast 请求参数'), headers:json(headers, 'Fast 请求头'),
  };
  return { fastRequest, fastCost:priceTable(props.form.fastCost, 'Fast 费率') };
}
function addTier(mode) { (props.form[mode].tiers ??= []).push({contextTokens:''}); }
defineExpose({validate});
</script>

<template>
  <div class="cw-model-fields">
    <div class="cw-checks" role="group" aria-label="输入能力">
      <span>输入能力</span><label><input v-model="form.capText" type="checkbox" />文本</label><label><input v-model="form.capImage" type="checkbox" />图片</label>
      <label v-for="k in extra" :key="k"><input v-model="form.otherInputs" type="checkbox" :value="k" />{{ modalities[k] || k }}</label>
    </div>
    <div class="cw-spec-inputs">
      <label>上下文窗口<input v-model.number="form.contextWindow" type="number" min="1" /></label>
      <label>最大输出<input v-model.number="form.maxTokens" type="number" min="1" /></label>
      <label>压缩触发 Token<input v-model.number="form.rolloverTriggerTokens" type="number" min="0" /></label>
    </div>
    <p>压缩触发填 0 时按全局比例。</p>
    <div class="cw-checks"><label><input v-model="form.reasoning" type="checkbox" />支持推理</label></div>
    <template v-if="form.reasoning">
      <div class="cw-checks" role="group" aria-label="可选思考档位">
        <span>可选思考档位</span>
        <label v-for="(label, k) in levelLabels" :key="k"><input v-model="levels" type="checkbox" :value="k" />{{ label }}</label>
      </div>
      <label class="cw-level">默认思考档位
        <select v-model="form.defaultThinkingLevel" :disabled="!levels.length">
          <option v-if="!levels.length" value="">无可选档位</option>
          <option v-for="k in levels" :key="k" :value="k">{{ levelLabels[k] }}</option>
        </select>
      </label>
    </template>
    <template v-for="mode in modes" :key="mode">
      <details open>
        <summary><ChevronRight class="ob-action-icon" aria-hidden="true" />{{ mode === 'cost' ? '标准费率' : '请求配置与 Fast 费率' }} · 美元 / 百万 Token</summary>
        <template v-if="mode === 'fastCost'">
          <div class="cw-json">
            <label>请求参数 · JSON<textarea v-model="overlay.body" rows="2" placeholder="未配置" spellcheck="false" /></label>
            <label>请求头 · JSON<textarea v-model="overlay.headers" rows="2" placeholder="未配置" spellcheck="false" /></label>
          </div>
          <p>只配置支持能力，不自动开启会话 Fast。两个输入框均留空时不设置请求覆盖。</p>
        </template>
        <template v-for="(row, i) in [form[mode], ...(form[mode].tiers || [])]" :key="i">
          <div v-if="i" class="cw-threshold">
            <label>第 {{ i }} 段 · 超过此 Token 数<input v-model.number="row.contextTokens" type="number" min="1" /></label>
            <button type="button" @click="form[mode].tiers.splice(i-1,1)"><Trash2 class="ob-action-icon" aria-hidden="true" />移除</button>
          </div>
          <div class="cw-rate-inputs">
            <label v-for="(name,k) in rateLabels" :key="k">{{ name }}<input v-model.number="row[k]" type="number" min="0" step="any" placeholder="未设置" /></label>
          </div>
        </template>
        <button type="button" @click="addTier(mode)"><Plus class="ob-action-icon" aria-hidden="true" />添加阶梯价</button>
      </details>
      <div v-if="mode === 'cost'" class="cw-checks"><label><input v-model="form.supportsFast" type="checkbox" />支持 Fast</label></div>
    </template>
  </div>
</template>

<style scoped>
.cw-model-fields { display:grid; grid-column:1/-1; gap:6px; min-width:0; font-size:var(--ob-size-control); line-height:var(--ob-line-control); color:var(--ob-text); }
.cw-checks, .cw-checks label, .cw-level, summary, button, .cw-threshold { display:flex; align-items:center; gap:6px; min-height:30px; }
.cw-checks { flex-wrap:wrap; gap:2px 16px; }
.cw-checks label, summary, button { cursor:pointer; }
.cw-checks span, p { color:var(--ob-text-subtle); font-size:var(--ob-size-caption); }
.cw-spec-inputs, .cw-rate-inputs, .cw-json { display:grid; gap:8px 12px; grid-template-columns:repeat(3,minmax(0,1fr)); }
.cw-rate-inputs { grid-template-columns:repeat(4,minmax(0,1fr)); margin:5px 0; }
.cw-json { grid-template-columns:repeat(2,minmax(0,1fr)); margin:5px 0; }
:is(.cw-spec-inputs,.cw-rate-inputs,.cw-json,.cw-threshold) label { display:grid; min-width:0; gap:4px; color:var(--ob-text-subtle); font-size:var(--ob-size-caption); }
input[type=number], select, textarea { width:100%; min-width:0; height:30px; padding:3px 7px; color:var(--ob-text); background:var(--ob-surface); font-size:var(--ob-size-control); border:1px solid var(--ob-border-strong); border-radius:5px; }
select { width:auto; min-width:110px; appearance:auto; }
textarea { height:auto; resize:vertical; font-family:var(--ob-font-mono); }
summary { font-weight:var(--ob-weight-medium); }
details { border-block:1px solid var(--ob-border); padding:4px 0; min-width:0; }
details[open] summary svg { transform:rotate(90deg); }
button { padding-inline:8px; border-radius:4px; }
button:hover { background:var(--ob-hover); }
.cw-threshold { justify-content:space-between; padding-top:6px; margin-top:10px; border-top:1px solid var(--ob-border); }
.cw-threshold button { color:var(--ob-danger); }
@container channel-dialog (max-width:465px) {
  .cw-checks { column-gap:10px; }
  .cw-rate-inputs { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .cw-spec-inputs { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .cw-json { grid-template-columns:minmax(0,1fr); }
}
</style>
