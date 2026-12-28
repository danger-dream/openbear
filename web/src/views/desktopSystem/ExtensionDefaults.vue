<script setup>
import {computed} from 'vue';
import {ChevronDown, ChevronRight} from '@lucide/vue';
import {fmtTokens} from '../consoleView/display.js';

const props = defineProps({data: Object, busy: Boolean, open: Boolean});
const emit = defineEmits(['update:open', 'save', 'retry']);
const items = computed(() => props.data?.extensions || []);
const selected = computed(() => items.value.filter(item => item.enabled));
const tokens = computed(() => selected.value.reduce((n, item) => n + Number(item.tokens || 0), 0));
const autoAllow = computed(() => Boolean(props.data?.default?.autoAllow));
function toggle(item) {
  const enabled = new Set(selected.value.map(x => x.key));
  // As in SystemExtensionDefaults: keep prerequisites and dependants together.
  if (item.enabled) {
    enabled.delete(item.key);
    for (const other of items.value) if (other.requires?.includes(item.key)) enabled.delete(other.key);
  } else {
    enabled.add(item.key);
    for (const key of item.requires || []) enabled.add(key);
  }
  emit('save', {enabled: items.value.map(x => x.key).filter(key => enabled.has(key)), autoAllow: autoAllow.value});
}
</script>

<template>
  <div class="group-line">
    <h3>新会话默认扩展</h3>
    <button v-if="data" type="button" class="sys-btn" :aria-expanded="open" @click="emit('update:open', !open)">
      {{ open ? '收起' : '管理' }}<component :is="open ? ChevronDown : ChevronRight" class="ob-action-icon" aria-hidden="true" />
    </button>
    <button v-else type="button" class="sys-btn" :disabled="busy" @click="emit('retry')">重新读取</button>
  </div>
  <div v-if="!data" class="extension-summary" role="status">{{ busy ? '正在读取…' : '扩展默认设置读取失败' }}</div>
  <template v-else>
    <div class="extension-summary">
      <span>{{ data.default?.explicit ? `已选 ${selected.length} 项` : '未设置' }}</span>
      <small>每次请求约多 {{ fmtTokens(tokens) }} token</small>
    </div>
    <template v-if="open">
      <p>目录及上级目录、临时会话没有单独设置时，新会话使用这些扩展；定时任务和 Webhook 未指定扩展时也使用此设置。已有会话不变。</p>
      <div class="extension-list">
        <div v-for="item in items" :key="item.key" class="extension-item">
          <div>{{ item.label || item.key }} <small>约 {{ fmtTokens(item.tokens) }} token</small><p>{{ item.hint }}</p></div>
          <button type="button" role="switch" class="sys-switch" :aria-checked="!!item.enabled" :aria-label="`${item.label || item.key}扩展`" :disabled="busy" @click="toggle(item)" />
        </div>
      </div>
      <div class="extension-item">
        <div>自动允许模型开启扩展<p>打开后，模型申请开启扩展时直接通过，不再询问。</p></div>
        <button type="button" role="switch" class="sys-switch" :aria-checked="autoAllow" aria-label="自动允许模型开启扩展" :disabled="busy"
          @click="emit('save', {enabled: selected.map(x => x.key), autoAllow: !autoAllow})" />
      </div>
    </template>
  </template>
</template>

<style scoped>
.extension-summary, .extension-item { display: flex; align-items: center; gap: 6px 12px; padding: 8px 6px; }
.extension-summary { flex-wrap: wrap; }
.extension-summary + p { margin: 0 6px 8px; }
.extension-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(285px, 100%), 1fr)); column-gap: 20px; }
.extension-item { justify-content: space-between; border-top: 1px solid var(--ob-border); overflow-wrap: anywhere; }
small, p { color: var(--ob-text-subtle); font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); }
</style>
