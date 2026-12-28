<script setup>
import { computed, nextTick, ref, shallowRef, watch } from 'vue';
import { ArrowDown, ArrowUp, Blocks, ChartColumn, Check, ChevronLeft, ChevronRight, GripVertical, Plus, RefreshCw, Search } from '@lucide/vue';
import draggable from 'vuedraggable';
import ProviderIcon from './ProviderIcon.vue';
import UsageDetails from './UsageDetails.vue';

const props = defineProps({ providers:Array, orderFor:String, format:Object, overview:Object, primary:String, busy:Boolean,
  catalog:Object, refreshing:Boolean, run:Function });
const emit = defineEmits(['back', 'open']);
const query = ref(''), sorting = ref(false), stats = ref(false), order = shallowRef([]), orderList = ref(null);
const provider = computed(() => props.providers.find(p => p.name === props.orderFor));
const ordering = computed(() => !!props.orderFor || sorting.value);
const enabled = computed(() => props.providers.filter(p => p.enabled));
const primary = computed(() => enabled.value.find(p => props.primary.startsWith(`${p.name}/`))?.models.find(m => m.fullname === props.primary));
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  return props.providers.filter(p => !q || `${p.name} ${props.format.protocol(p.protocol)}`.toLowerCase().includes(q)
    || p.models.some(m => `${m.id} ${m.name}`.toLowerCase().includes(q)));
});
function chooseDefault(key) {
  const target = enabled.value.find(p => key.startsWith(`${p.name}/`));
  const model = target?.models.find(m => m.fullname === key);
  if (model) props.run('primary', target, model);
}
function defaultLevel(level) {
  props.run('level', enabled.value.find(p => props.primary.startsWith(`${p.name}/`)), primary.value, level);
}
function resetOrder() {
  const items = props.orderFor ? provider.value?.models : props.providers;
  order.value = (items || []).map(item => ({ key:props.orderFor ? item.id : item.name, name:item.name || item.id, item }));
}
watch([() => props.providers, ordering], resetOrder, {immediate:true});
async function saveOrder(items) {
  if (props.busy) return;
  order.value = items;
  try { await props.run('reorder', provider.value, null, items.map(item => item.key)); }
  finally { resetOrder(); }
}
function move(i, j) {
  const items = order.value.slice();
  items.splice(j, 0, items.splice(i, 1)[0]);
  saveOrder(items);
  nextTick(() => orderList.value?.$el?.children[j]?.scrollIntoView({block:'nearest'}));
}
function back() { if (sorting.value) sorting.value = false; else emit('back'); }
</script>

<template>
  <div class="cw-manager" @keydown.esc.prevent="back">
    <div v-if="ordering" class="cw-commands">
      <strong :title="orderFor || '调整渠道顺序'">{{ orderFor ? `调整顺序 · ${orderFor}` : '调整渠道顺序' }}</strong>
      <button class="cw-button" type="button" :disabled="busy" @click="back"><Check class="ob-action-icon" aria-hidden="true" />完成排序</button>
    </div>
    <div v-else class="cw-commands">
      <button class="cw-button" type="button" @click="back"><ChevronLeft class="ob-action-icon" aria-hidden="true" />模型列表</button>
      <div class="cw-space" />
      <button class="cw-button" type="button" :aria-expanded="stats" @click="stats = !stats"><ChartColumn class="ob-action-icon" aria-hidden="true" />{{ stats ? '收起统计' : '调用统计' }}</button>
      <button class="cw-button" type="button" :disabled="busy" @click="run('new-channel')"><Plus class="ob-action-icon" aria-hidden="true" />添加渠道</button>
    </div>
    <draggable v-if="ordering" ref="orderList" class="cw-draglist" :model-value="order" item-key="key" handle=".cw-handle" ghost-class="cw-ghost" :disabled="busy" @update:model-value="saveOrder">
      <template #item="{element, index}">
        <div class="cw-order-item">
          <ProviderIcon v-if="!orderFor" :provider="element.item" />
          <div class="cw-space"><strong>{{ element.name }}</strong> <code v-if="orderFor">{{ element.key }}</code></div>
          <button type="button" class="cw-icon cw-handle" title="拖动排序" :aria-label="'拖动排序：' + element.name" :disabled="busy"><GripVertical class="ob-action-icon" aria-hidden="true" /></button>
          <button type="button" class="cw-icon" :aria-label="'上移 ' + element.name" title="上移" :disabled="busy || index === 0" @click="move(index, index-1)"><ArrowUp class="ob-action-icon" aria-hidden="true" /></button>
          <button type="button" class="cw-icon" :aria-label="'下移 ' + element.name" title="下移" :disabled="busy || index === order.length-1" @click="move(index, index+1)"><ArrowDown class="ob-action-icon" aria-hidden="true" /></button>
        </div>
      </template>
    </draggable>
    <div v-else class="cw-management">
      <div class="cw-defaults">
        <label>新会话默认模型
          <select aria-label="新会话默认模型" :value="primary?.fullname || ''" :disabled="busy || !enabled.length" @change="chooseDefault($event.target.value)">
            <option v-if="!primary" value="" disabled>{{ enabled.length ? '选择模型' : '无可用模型' }}</option>
            <optgroup v-for="p in enabled" :key="p.name" :label="p.name">
              <option v-for="m in p.models" :key="m.id" :value="m.fullname">{{ m.name || m.id }} · {{ p.name }}</option>
            </optgroup>
          </select>
        </label>
        <label>思考档位
          <select aria-label="默认思考档位" :value="primary?.defaultThinkingLevel || ''" :disabled="busy || !primary?.thinkingLevels?.length" @change="defaultLevel($event.target.value)">
            <option v-if="!primary?.thinkingLevels?.length" value="">不可用</option>
            <option v-for="level in primary?.thinkingLevels" :key="level" :value="level">{{ format.level(level) }}</option>
          </select>
        </label>
      </div>
      <template v-if="stats">
        <strong>全渠道累计 · {{ providers.reduce((n,p) => n + (p.modelCount || 0),0) }} 个模型</strong>
        <UsageDetails :format="format" :stats="overview" />
      </template>
      <div class="cw-management-tools">
        <strong>模型渠道 {{ providers.length }}</strong>
        <label class="cw-search"><Search class="ob-action-icon" aria-hidden="true" /><input v-model="query" type="search" placeholder="搜索渠道或模型" aria-label="搜索渠道或模型" /></label>
        <button class="cw-button" type="button" aria-label="调整渠道顺序" :disabled="busy || !!query || providers.length < 2" @click="sorting = true"><GripVertical class="ob-action-icon" aria-hidden="true" />排序</button>
        <button class="cw-icon" type="button" aria-label="刷新渠道" title="刷新渠道" :disabled="busy" @click="run('refresh')"><RefreshCw class="ob-action-icon" aria-hidden="true" /></button>
      </div>
      <button v-for="p in filtered" :key="p.name" type="button" class="cw-channel" @click="emit('open', p.name)">
        <ProviderIcon :provider="p" />
        <span><strong>{{ p.name }}</strong><small>{{ format.protocol(p.protocol) }} · {{ p.modelCount }} 个模型</small></span>
        <span>{{ format.num(p.stats?.calls) }} 次<small>成功率 {{ format.rate(p.stats) }}</small></span>
        <span>{{ format.money(p.stats?.cost_usd) }}<small>{{ p.enabled ? '已启用' : '已停用' }}</small></span>
        <ChevronRight class="ob-action-icon" aria-hidden="true" />
      </button>
      <div v-if="!filtered.length" class="cw-empty">{{ query ? '没有匹配的渠道或模型' : '还没有渠道' }}</div>
      <div class="cw-catalog"><Blocks class="ob-action-icon" aria-hidden="true" /><span class="cw-space">模型目录 · {{ catalog.available ? `${catalog.modelCount ?? '—'} 个模型` : '等待目录' }}</span>
        <button class="cw-button" type="button" :disabled="busy || refreshing" :title="catalog.lastError" @click="run('catalog')"><RefreshCw class="ob-action-icon" aria-hidden="true" />{{ refreshing ? '刷新中…' : '刷新目录' }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cw-manager { display:flex; flex-direction:column; height:100%; min-height:0; }
.cw-management, .cw-draglist { overflow:auto; scrollbar-width:thin; overscroll-behavior:contain; padding:0 clamp(10px,3cqi,24px) 20px; overflow-wrap:anywhere; }
.cw-management { width:100%; max-width:910px; margin-inline:auto; }
.cw-manager strong { font-size:var(--ob-size-body); color:var(--ob-text-strong); font-weight:var(--ob-weight-title); }
.cw-commands strong { flex:1; padding-left:6px; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.cw-catalog, .cw-management-tools, .cw-order-item { display:flex; align-items:center; gap:8px; min-height:44px; }
.cw-order-item { border-bottom:1px solid var(--ob-border); }
.cw-order-item strong { margin-right:6px; }
.cw-order-item code, .cw-channel small, .cw-catalog { font-size:var(--ob-size-caption); color:var(--ob-text-subtle); }
.cw-order-item .cw-handle { cursor:grab; touch-action:none; }
.cw-ghost { opacity:.45; }
.cw-defaults { display:grid; grid-template-columns:minmax(0,1fr) minmax(96px,25%); gap:12px; padding:14px 0; border-bottom:1px solid var(--ob-border); margin-bottom:9px; }
.cw-defaults label { display:grid; min-width:0; gap:4px; font-size:var(--ob-size-caption); color:var(--ob-text-subtle); }
.cw-defaults select { appearance:auto; width:100%; min-width:0; height:var(--cw-control); padding:0 8px; background:var(--ob-surface); color:var(--ob-text); border-radius:5px; border:1px solid var(--ob-border-strong); font-size:var(--ob-size-control); }
.cw-management-tools { flex-wrap:wrap; gap:4px; padding:6px 0; }
.cw-management-tools strong { margin-right:auto; }
.cw-management-tools .cw-search { flex:0 1 220px; }
.cw-channel { display:grid; grid-template-columns:20px minmax(0,1fr) minmax(70px,20%) minmax(65px,16%) 15px; gap:8px; width:100%; min-height:51px; padding:7px 5px; border-bottom:1px solid var(--ob-border); border-radius:0; text-align:left; white-space:normal; overflow-wrap:anywhere; }
.cw-channel small { display:block; }
.cw-channel span:nth-last-child(-n+3) { text-align:right; }
.cw-catalog { margin-top:8px; }
@container cw (max-width:490px) {
  .cw-management-tools .cw-search { flex:1 0 100%; order:1; }
  .cw-channel { gap:5px; padding-inline:0; grid-template-columns:17px minmax(0,1fr) minmax(63px,27%) minmax(48px,22%) 14px; }
  .cw-channel span:nth-child(2) small { text-overflow:ellipsis; white-space:nowrap; overflow:hidden; }
  .cw-commands .cw-button { padding:0 3px; gap:3px; }
}
</style>
