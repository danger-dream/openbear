<script setup>
import {computed, ref, watch} from 'vue';
import {Bot, Brain, ChevronRight, Pencil, Play, Trash2, Wrench} from '@lucide/vue';
import {ElMessage} from 'element-plus';
import {Api, apiError} from '../../api.js';
import {compactThinkingLabel} from '../consoleView/modelPickerCatalog.js';
import SettingsValueDialog from '../SettingsValueDialog.vue';
import PropertyDialog from './PropertyDialog.vue';
import {useDraftGuard} from './useAdminPage.js';

const props = defineProps({agents: Array, active: Boolean, busy: Boolean, cooperation: Object, startTrial: Function});
const emit = defineEmits(['toggle', 'edit', 'remove', 'limit-saved']);
const showDisabled = defineModel('showDisabled', {type: Boolean});
const enabled = computed(() => props.agents.filter(row => row.enabled));
const removing = ref(null), trial = ref(null), instruction = ref(''), receipts = ref([]);
const trialAgent = computed(() => enabled.value.find(row => row.id === trial.value?.id));
watch(() => props.active, active => { if (!active) removing.value = null; });
function remove() {
  if (!props.busy && props.active && removing.value) emit('remove', removing.value);
  removing.value = null;
}
function openTrial(row) {
  instruction.value = '';
  trial.value = row;
}
async function submitTrial() {
  const agent = trialAgent.value;
  const text = instruction.value.trim();
  if (!props.active || props.busy || !agent || !text || props.cooperation?.enabled === false) return;
  const result = await props.startTrial(agent, text);
  if (!result?.taskUuid) return;
  // Only the launch receipt is known here, not whether the task completed.
  receipts.value = [{name: agent.name, text, id: result.taskUuid, label: result.item?.queue ? '提交时已排队' : '已提交'}, ...receipts.value].slice(0, 5);
  trial.value = null;
}

const limitPath = 'rath.maxConcurrentTasks';
const spec = ref(null), changing = ref(false), limit = ref(''), limitError = ref('');
const limitOrigin = ref('');
useDraftGuard(() => Boolean((trial.value && instruction.value) || (spec.value && limit.value !== limitOrigin.value)));
async function adjustLimit() {
  if (!props.active || changing.value) return;
  changing.value = true;
  try {
    const {specs, domains, groups} = await Api.settingsSpecs();
    const available = (domains?.length ? domains : groups || []).some(domain =>
      (domain.sections || [domain]).some(section => section.paths?.includes(limitPath)));
    if (!available || specs?.[limitPath]?.kind !== 'int') throw new Error('当前主控未开放并发上限设置。');
    if (!props.active) return;
    limitOrigin.value = limit.value = String(props.cooperation.limit);
    spec.value = specs[limitPath];
    limitError.value = '';
  } catch (error) { if (props.active) ElMessage.error(apiError(error)); }
  finally { changing.value = false; }
}
async function saveLimit() {
  if (!props.active || changing.value || !spec.value) return;
  changing.value = true;
  try {
    const result = await Api.updateSetting(limitPath, Number(limit.value));
    if (result?.ok !== true) throw new Error(result?.error || '未能保存并发上限');
    spec.value = null;
    emit('limit-saved');
  } catch (error) { limitError.value = apiError(error); }
  finally { changing.value = false; }
}
</script>

<template>
  <div class="preset-summary">
    <span>共 {{ agents.length }} 个预设，{{ enabled.length }} 个启用</span>
    <label><input v-model="showDisabled" type="checkbox"/>显示停用</label>
  </div>
  <article v-for="row in showDisabled ? agents : enabled" :key="row.id" class="obd-group preset-item" :aria-label="row.name">
    <div class="preset-head">
      <span class="obd-glyph"><Bot aria-hidden="true"/></span>
      <h2>{{ row.name }} <code>{{ row.agent_key }}</code></h2>
      <el-switch :model-value="!!row.enabled" :aria-label="`启用 ${row.name}`" :disabled="busy" @change="emit('toggle', row)"/>
    </div>
    <p>{{ row.description || '尚未填写适用场景' }}</p>
    <div class="preset-meta">
      <span><Brain class="ob-action-icon" aria-hidden="true"/>{{ row.model || '跟随当前模型' }} · {{ row.think_level ? compactThinkingLabel(row.think_level) : '模型默认' }}</span>
      <span><Wrench class="ob-action-icon" aria-hidden="true"/>{{ row.tool_allowlist?.join('、') || '工具不另设限' }}</span>
    </div>
    <div class="preset-actions">
      <button type="button" class="obd-button quiet" :disabled="busy || !row.enabled || cooperation?.enabled === false" @click="openTrial(row)"><Play class="ob-action-icon" aria-hidden="true"/>试运行</button>
      <button type="button" class="obd-button quiet" :disabled="busy" @click="emit('edit', row)"><Pencil class="ob-action-icon" aria-hidden="true"/>编辑</button>
      <button type="button" class="obd-button quiet danger" :disabled="busy" :aria-label="`删除 ${row.name}`" title="删除预设" @click="removing = row"><Trash2 class="ob-action-icon" aria-hidden="true"/></button>
    </div>
  </article>
  <p v-if="!(showDisabled ? agents : enabled).length" class="obd-empty">{{ busy ? '正在读取预设…' : '暂无符合条件的预设' }}</p>
  <section v-if="receipts.length" class="extra">
    <h2 class="obd-title">最近试运行</h2>
    <div class="obd-group">
      <div v-for="receipt in receipts" :key="receipt.id" class="extra-row">
        <div>{{ receipt.name }}<p>{{ receipt.text }}</p><code>{{ receipt.id }}</code></div><span>{{ receipt.label }}</span>
      </div>
    </div>
  </section>
  <section v-if="cooperation?.limit != null" class="extra">
    <h2 class="obd-title">协作设置</h2>
    <div class="obd-group extra-row">
      <div>每个会话的 Agent 并发上限<p>{{ cooperation.limit }} 个任务</p></div>
      <button type="button" class="obd-button" :disabled="changing || busy" @click="adjustLimit"><ChevronRight class="ob-action-icon" aria-hidden="true"/>调整</button>
    </div>
  </section>
  <p v-if="cooperation?.enabled === false" class="obd-hint">系统设置中已关闭子 Agent。重新启用后需重启主控。</p>
  <template v-if="active">
    <PropertyDialog :open="!!removing" title="删除预设？" compact danger confirm="删除" @close="removing = null" @confirm="remove">
      删除「{{ removing?.name }}」后将无法再使用这个预设。历史任务仍会保留。
    </PropertyDialog>
    <PropertyDialog :open="!!trial" title="试运行 Agent" compact confirm="启动试运行" :busy="busy"
      :disabled="!instruction.trim() || !trialAgent || cooperation?.enabled === false" @close="trial = null" @confirm="submitTrial">
      <label>交给「{{ trialAgent?.name || trial?.name }}」的任务
        <textarea v-model="instruction" class="obd-field trial-input" :disabled="busy" rows="4" placeholder="例如：请用三句话介绍你的能力和适用场景。"/>
      </label>
      <p v-if="!trialAgent || cooperation?.enabled === false">此预设当前不可试运行。</p>
      <p v-else>将提交真实任务，可能产生模型调用费用。启用计划审批时请从会话中指派。</p>
    </PropertyDialog>
    <SettingsValueDialog v-if="spec" :spec="spec" open :busy="changing" :value="limit" :error="limitError" :changed="limit !== limitOrigin"
      @input="limit = $event; limitError = ''" @cancel="spec = null" @save="saveLimit"/>
  </template>
</template>

<style scoped>
.preset-summary, .preset-summary label, .preset-head, .preset-meta, .preset-meta span, .preset-actions, .extra-row { display: flex; align-items: center; }
.preset-summary { flex-wrap: wrap; justify-content: space-between; gap: 4px 10px; margin-bottom: 11px; color: var(--ob-text-subtle); font-size: var(--ob-size-control); line-height: var(--ob-line-control); }
.preset-summary label { gap: 8px; min-height: 32px; cursor: pointer; }
.preset-summary input { width: 15px; height: 15px; accent-color: var(--ob-chat-button); }
.preset-item { padding: 14px 16px; border-radius: 12px; }
.preset-item + .preset-item { margin-top: 11px; }
.preset-head { gap: 10px; }
.preset-head h2 { flex: 1; min-width: 0; color: var(--ob-text-strong); font-size: var(--ob-size-body); font-weight: var(--ob-weight-title); }
code, .preset-meta { font-size: var(--ob-size-caption); color: var(--ob-text-subtle); line-height: var(--ob-line-caption); font-weight: var(--ob-weight-regular); }
.preset-head code { margin-left: 7px; }
.preset-item > p { margin-top: 5px; }
.preset-meta { gap: 4px 12px; margin-top: 7px; flex-wrap: wrap; }
.preset-meta span { gap: 6px; min-width: 0; }
.preset-actions { justify-content: flex-end; gap: 2px; margin-top: 4px; }
.extra { margin-top: 23px; }
.extra-row { padding: 10px 16px; justify-content: space-between; gap: 10px; }
.extra-row + .extra-row { border-top: 1px solid var(--ob-border-soft); }
.extra-row p, .extra-row span { color: var(--ob-text-subtle); font-size: var(--ob-size-control); line-height: var(--ob-line-control); }
.extra-row span { flex: none; color: var(--ob-success); }
.trial-input { margin-block: 9px; }
@container admin-content (max-width: 540px) {
  .preset-head code { display: block; margin-left: 0; }
  .preset-item { padding: 11px 12px; }
  .preset-summary label { min-height: 36px; }
}
</style>
