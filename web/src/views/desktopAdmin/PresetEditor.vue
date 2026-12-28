<script setup>
import {computed, ref, watch} from 'vue';
import {RefreshCw} from '@lucide/vue';
import {mobileSelectOptions} from '../../mobileSelect.js';
import {compactThinkingLabel} from '../consoleView/modelPickerCatalog.js';
import PropertyDialog from './PropertyDialog.vue';

const draft = defineModel({type: Object, required: true});
const props = defineProps({
  open: Boolean, saving: Boolean, loading: Boolean, models: Array, levels: Array, defaultLevel: String,
  groups: Array, unavailable: Array, presets: Array,
});
const emit = defineEmits(['close', 'save', 'refresh', 'change-model', 'preset']);
const query = ref('');
watch(() => props.open, () => { query.value = ''; });
const manyTools = computed(() => props.groups.reduce((sum, group) => sum + group.tools.length, 0) > 12);
const groups = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!manyTools.value || !q) return props.groups;
  return props.groups.map(group => ({label: group.label, tools: group.tools.filter(tool =>
    [tool.name, tool.originalToolName, group.label].join(' ').toLowerCase().includes(q))})).filter(group => group.tools.length);
});
const modelMissing = computed(() => draft.value.model && !props.models.some(model => model.key === draft.value.model));
function applyPreset(event) {
  if (event.target.value) emit('preset', event.target.value);
  event.target.value = '';
}
</script>

<template>
  <PropertyDialog :open="open" :title="draft.id ? '编辑预设' : '新建预设'" :busy="saving" confirm="保存预设" @confirm="emit('save')" @close="emit('close')">
    <fieldset :disabled="saving" class="preset-editor">
      <label>名称<input v-model="draft.name" class="obd-field" autocomplete="off" placeholder="例如：项目开发"/></label>
      <label>标识（Key）<input v-model="draft.agentKey" class="obd-field key" autocomplete="off" placeholder="例如：developer"/></label>
      <div class="model-field">使用模型
        <el-select v-model="draft.model" :disabled="saving" clearable value-on-clear="" filterable allow-create default-first-option
          :popper-options="mobileSelectOptions()" popper-class="obd-admin-models" aria-label="使用模型" placeholder="跟随当前模型" @change="emit('change-model')">
          <el-option value="" label="跟随当前模型"/>
          <el-option v-if="modelMissing" :value="draft.model" :label="`不在当前目录 · ${draft.model}`"/>
          <el-option v-for="m in models" :key="m.key" :value="m.key" :title="m.key"
            :label="`${m.key}${m.primary ? ' · 主模型' : ''}${m.reasoning ? ' · reasoning' : ''}${m.supportsFast ? ' · Fast' : ''}`"/>
        </el-select>
      </div>
      <label>思考模式
        <select v-model="draft.thinkLevel" class="obd-field" :disabled="!levels.length">
          <option value="">{{ levels.length ? `模型默认（${compactThinkingLabel(defaultLevel)}）` : '该模型不支持调整' }}</option>
          <option v-if="draft.thinkLevel && !levels.includes(draft.thinkLevel)" :value="draft.thinkLevel" disabled>当前不可用 · {{ draft.thinkLevel }}</option>
          <option v-for="level in levels" :key="level" :value="level">{{ compactThinkingLabel(level) }}</option>
        </select>
      </label>
      <label class="wide">适用场景<textarea v-model="draft.description" rows="2" class="obd-field"/></label>
      <section class="wide" aria-label="工具上限">
        <div class="section-line">
          <h3>工具上限</h3><span>已选 {{ draft.toolAllowlist.length }} 个</span>
          <button type="button" class="obd-button quiet" title="刷新工具目录" aria-label="刷新工具目录" :aria-busy="loading" :disabled="loading" @click="emit('refresh')"><RefreshCw class="ob-action-icon" aria-hidden="true"/></button>
          <input v-if="manyTools" v-model="query" class="obd-field tool-search" type="search" aria-label="筛选工具" placeholder="筛选工具或 MCP 服务"/>
        </div>
        <div class="catalog">
          <div v-for="group in groups" :key="group.label">
            <h4 v-if="group.label !== '内置工具'">{{ group.label }}</h4>
            <div class="tool-list">
              <label v-for="tool in group.tools" :key="tool.name" :title="`${tool.name} · ${tool.description || ''}`">
                <input v-model="draft.toolAllowlist" type="checkbox" :value="tool.name"/>
                <span>{{ tool.originalToolName || tool.name }}</span>
              </label>
            </div>
          </div>
          <p v-if="!groups.length">{{ loading ? '正在刷新工具目录…' : manyTools && query.trim() ? '没有匹配的工具' : '当前目录没有可选工具' }}</p>
        </div>
        <div v-for="name in unavailable" :key="name" class="unavailable">
          <span>{{ name }} · 当前不可用，恢复后按已选设置处理</span>
          <button type="button" class="obd-button quiet" :aria-label="`移除 ${name}`" @click="draft.toolAllowlist = draft.toolAllowlist.filter(item => item !== name)">移除</button>
        </div>
        <p class="note">留空不额外限制。实际工具仍须按任务显式授权；<code>tools=[]</code> 表示本轮无业务工具。MCP 需先在 MCP 管理中开放 Agent 访问，执行时仍遵守调用审批。</p>
      </section>
      <section class="wide">
        <div class="section-line">
          <h3>角色提示词</h3>
          <select class="obd-field" aria-label="套用角色模板" @change="applyPreset">
            <option value="">套用模板</option><option v-for="preset in presets" :key="preset.key" :value="preset.key">{{ preset.label }}</option>
          </select>
        </div>
        <textarea v-model="draft.systemPrompt" aria-label="角色提示词" class="obd-field" rows="5" spellcheck="false" placeholder="只补充此角色的专业能力与领域注意事项"/>
      </section>
      <div class="wide section-line"><h3>启用预设</h3><el-switch v-model="draft.enabled" aria-label="启用预设" :disabled="saving"/></div>
      <details class="wide">
        <summary>调用方式</summary>
        <pre>Agent({
  workerType: {{ JSON.stringify(draft.agentKey || 'general-purpose') }},
  prompt: "...",
  tools: {{ JSON.stringify(draft.toolAllowlist) }}
})</pre>
      </details>
    </fieldset>
  </PropertyDialog>
</template>

<style scoped>
.preset-editor { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 12px 14px; min-width: 0; }
.preset-editor > label, .model-field { display: grid; min-width: 0; gap: 6px; color: var(--ob-text-subtle); font-weight: var(--ob-weight-medium); }
.model-field :deep(.el-select__wrapper) { border-radius: 6px; min-height: 34px; font-size: var(--ob-size-control); font-weight: var(--ob-weight-regular); }
:global(.obd-admin-models.el-popper) { max-width: min(520px, calc(100vw - 24px)); }
:global(.obd-admin-models .el-select-dropdown__item) {
  height: auto; min-height: 34px; padding-block: 7px; white-space: normal; overflow-wrap: anywhere;
  font-size: var(--ob-size-control); line-height: var(--ob-line-control);
}
.key, pre { font-family: var(--ob-font-mono); }
.wide { grid-column: 1 / -1; min-width: 0; }
.section-line, .tool-list label, .unavailable { display: flex; align-items: center; min-width: 0; min-height: 32px; gap: 7px; }
.section-line { flex-wrap: wrap; }
.section-line h3 { margin-right: auto; font-size: var(--ob-size-body); font-weight: var(--ob-weight-title); }
.section-line span, .note, .catalog p { color: var(--ob-text-subtle); font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); }
.section-line select { width: auto; max-width: 60%; text-overflow: ellipsis; }
.tool-search { max-width: 225px; }
.catalog { margin-block: 6px; max-height: 190px; overflow-y: auto; padding-inline: 3px; }
.catalog h4 { color: var(--ob-text-subtle); margin-top: 7px; font-weight: var(--ob-weight-medium); }
.tool-list { display: grid; grid-template-columns: repeat(auto-fill,minmax(min(140px,100%),1fr)); gap: 3px 10px; }
.tool-list label { cursor: pointer; }
.tool-list input { flex: none; width: 15px; height: 15px; accent-color: var(--ob-chat-button); }
.unavailable { justify-content: space-between; color: var(--ob-warning); }
.note { margin-top: 7px; }
.section-line + textarea { margin-top: 7px; }
summary { padding-block: 7px; color: var(--ob-text-subtle); cursor: pointer; }
pre { background: var(--ob-surface-soft); padding: 12px; border-radius: 6px; white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 540px) {
  .preset-editor { grid-template-columns: minmax(0,1fr); gap: 10px; }
  .tool-search { max-width: none; }
  .tool-list { grid-template-columns: repeat(2,minmax(0,1fr)); }
  .tool-list label { min-height: 36px; }
}
</style>
