<script setup>
import { computed, nextTick, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch } from 'vue';
import { ArrowDown, ArrowUp, Box, ChevronDown, ChevronRight, Download, Ellipsis, GripVertical, ListRestart, PanelBottom, PanelRight, Plus, RefreshCw, Search, SearchX, SquarePen, Star, X } from '@lucide/vue';
import ChannelInspector from './ChannelInspector.vue';
import ChannelMenu from './ChannelMenu.vue';
import ChannelManager from './ChannelManager.vue';
import ProviderIcon from './ProviderIcon.vue';
import UsageDetails from './UsageDetails.vue';
import { compact, rateText } from './channelData.js';
import { columns, useChannelGrid } from './useChannelGrid.js';
import { useModelOrder } from './useModelOrder.js';
import './workspace.css';
import './dialogs.css';

const props = defineProps({
  providers:Array, primary:String, overview:Object, format:Object, catalog:Object, copied:String,
  run:Function, busy:Boolean, dialog:Boolean, refreshing:Boolean, error:String, probe:Object,
});
const emit = defineEmits(['select', 'dismiss-probe']);
const root = ref(null), inspector = ref(null), search = ref(null), menu = shallowRef(null);
const summary = ref(''), managing = ref(false), orderFor = ref('');
const grid = useChannelGrid(props);
const { panes, table, side, size, paneHidden, limits, position, drag, start, move, stop, reset, gripKey,
  source, query, sort, descending, sortBy, switchSource, columnCount, toggleGroup, rows, groups,
  selected, current, reveal, select, onScroll, showSaved } = grid;
const { manual, restoreOrder, dragging, marker, begin, cancel, step: moveModel } = useModelOrder(props, grid);
const restoreLabel = computed(() => (query.value.trim() ? '清空搜索，' : '') + '恢复手动顺序');
const summaryProvider = computed(() => props.providers.find(p => p.name === summary.value));
const testing = computed(() => !!props.probe?.running);
const targetReady = computed(() => current.value && !current.value.pending && !current.value.readError);
const chooseForAdd = computed(() => !source.value && props.providers.length > 1);
const addTitle = computed(() => chooseForAdd.value ? '选择渠道并添加模型' : `为 ${current.value?.name} 添加模型`);
// Keep large totals comparable in narrow numeric columns. The unabridged
// numbers stay in the cell title and usage details; never sort display text.
const short = new Intl.NumberFormat('en-US', { notation:'compact', maximumSignificantDigits:3 });
function count(n) {
  const text = props.format.num(n);
  return text.length > (size.table < 500 ? 6 : size.table < 710 ? 7 : 10) ? short.format(n) : text;
}
function spend(n) {
  const text = props.format.money(n);
  return text.length > (size.table < 500 ? 7 : size.table < 710 ? 8 : 11) ? '$' + short.format(n) : text;
}
function price(n) {
  const text = rateText(n);
  if (text.length <= (size.table < 500 ? 5 : 8) || (n >= .001 && n < 1e6)) return text;
  const scientific = Number(n).toExponential().replace('e+', 'e');
  return scientific.length < text.length ? scientific : text;
}
watch([current, () => props.dialog], ([provider]) => { if (!props.dialog) emit('select', provider); });
watch([() => props.providers, () => size.width, managing], () => closeMenu());
function saved(name, id) {
  managing.value = false;
  showSaved(name, id);
}
function restoreFocus() { if (!managing.value) reveal(true); }
defineExpose({ saved, restoreFocus });

function closeMenu(focus = false) {
  const anchor = menu.value?.anchor;
  menu.value = null;
  if (focus && anchor?.isConnected) anchor.focus({preventScroll:true});
}
function launch(e, kind, p = current.value, model = null) {
  if (props.busy || props.dialog) return;
  const anchor = e.currentTarget;
  if (menu.value?.anchor === anchor) return closeMenu(true);
  const title = { sources:'切换渠道', add:'选择渠道并添加模型', model:'模型操作' }[kind] || '渠道操作';
  const point = e.type === 'contextmenu' && (e.clientX || e.clientY) ? {x:e.clientX, y:e.clientY} : null;
  const heading = kind === 'model' ? model.name || model.id : kind === 'add' ? '添加模型到' : kind === 'sources' ? '' : p?.name;
  menu.value = { title, kind, anchor, point, provider:p, model, heading, expanded:!!inspector.value?.expanded() };
}
function modelMenu(e, row) {
  if (selected.value?.key !== row.key) select(row);
  launch(e, 'model', row.provider, row.model);
}
function togglePane() { paneHidden.value = !paneHidden.value; reveal(true); }
function setSource(name) {
  managing.value = false;
  switchSource(name);
  nextTick(() => root.value?.querySelector('.cw-source')?.focus({preventScroll:true}));
}
async function choose(item) {
  const p = item.provider || menu.value.provider, model = menu.value.model;
  closeMenu(true);
  switch (item.key) {
    case 'source': return setSource(item.name);
    case 'manage': case 'order':
      orderFor.value = item.key === 'order' ? p.name : '';
      if (orderFor.value) { sort.value = null; query.value = ''; }
      managing.value = true;
      await nextTick();
      root.value.querySelector('.cw-manager button')?.focus();
      return;
    case 'details':
      paneHidden.value = false;
      await nextTick();
      return inspector.value?.toggleDetails();
    case 'stats': summary.value = p.name; return;
    case 'new-channel': case 'refresh': case 'catalog': return props.run(item.key);
    default: return props.run(item.key, p, model);
  }
}
function add(e) {
  if (!current.value) return props.run('new-channel');
  if (chooseForAdd.value) return launch(e, 'add');
  return props.run('new-model', current.value);
}
function modelAction(action, level) {
  const row = selected.value;
  if (row) props.run(action, row.provider, row.model, level);
}
function clear() { query.value = ''; search.value.focus(); }
function keydown(e) {
  if (!(e.target instanceof Node) || !root.value?.isConnected || e.isComposing || e.defaultPrevented || props.dialog || menu.value || summary.value || managing.value) return;
  const inside = root.value.contains(e.target);
  if (!inside && (e.target.closest?.('input,textarea,select,[contenteditable=true],[role=dialog]') || document.querySelector('.el-overlay:not([style*="display: none"]) .el-message-box'))) return;
  const key = e.key;
  if (dragging.value) {
    if (key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
    return;
  }
  if (key === 'F9' || ((e.ctrlKey || e.metaKey) && key.toLowerCase() === 'f')) {
    e.preventDefault(); e.stopPropagation();
    if (key === 'F9') togglePane(); else { search.value.focus(); search.value.select(); }
    return;
  }
  if (e.target === search.value) {
    if (key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (query.value) clear(); else reveal(true); }
    else if (key === 'ArrowDown' || key === 'Enter') { e.preventDefault(); select(rows.value[0]); }
    return;
  }
  if (props.busy || !selected.value) return;
  if (!(inside ? e.target === table.value || e.target.closest('.cw-record') : e.target === document.body || e.target.contains(root.value))) return;
  if (manual.value && e.altKey && (key === 'ArrowUp' || key === 'ArrowDown')) {
    e.preventDefault(); e.stopPropagation();
    moveModel(selected.value, key === 'ArrowUp' ? -1 : 1);
    return;
  }
  const pos = selected.value.index, last = rows.value.length - 1;
  const step = Math.max(1, Math.floor((size.view - size.head - size.cap) / size.row));
  const moves = {ArrowUp:pos - 1, ArrowDown:pos + 1, Home:0, End:last, PageUp:pos - step, PageDown:pos + step};
  if (Object.hasOwn(moves, key)) {
    e.preventDefault(); e.stopPropagation();
    select(rows.value[Math.max(0, Math.min(moves[key], last))]);
  } else if (key === 'Enter' || key === 'F2') {
    e.preventDefault(); modelAction('edit-model');
  } else if (key === 'ContextMenu' || (e.shiftKey && key === 'F10')) {
    e.preventDefault();
    const anchor = table.value.querySelector('[aria-selected=true]');
    if (anchor) modelMenu({currentTarget:anchor}, selected.value);
  } else if (key === 'ArrowRight') {
    e.preventDefault(); paneHidden.value = false; nextTick(() => inspector.value?.focus());
  }
}
onMounted(() => window.addEventListener('keydown', keydown, true));
onDeactivated(() => { closeMenu(); summary.value = ''; });
onBeforeUnmount(() => window.removeEventListener('keydown', keydown, true));
</script>

<template>
  <div ref="root" class="cw-work">
    <ChannelManager v-if="managing" :providers="providers" :order-for="orderFor" :primary="primary" :format="format"
      :run="run" :overview="overview" :catalog="catalog" :busy="busy" :refreshing="refreshing"
      @back="managing = false; reveal(true)" @open="setSource" />
    <div v-show="!managing" class="cw-commands" role="group" aria-label="渠道与模型">
      <button type="button" class="cw-button cw-source" title="切换渠道" aria-label="切换渠道" aria-haspopup="menu" :aria-expanded="menu?.kind === 'sources'" @click="launch($event, 'sources')">
        <ProviderIcon :provider="source ? current : null" /><span>{{ source || '全部渠道' }}</span><ChevronDown class="ob-action-icon" aria-hidden="true" />
      </button>
      <i aria-hidden="true" />
      <button type="button" class="cw-button cw-add" :disabled="busy || (!!current && !chooseForAdd && !targetReady)" :aria-label="current ? addTitle : '添加渠道'" :title="current ? addTitle : '添加渠道'" :aria-haspopup="chooseForAdd ? 'menu' : undefined" :aria-expanded="chooseForAdd ? menu?.kind === 'add' : undefined" @click="add">
        <Plus class="ob-action-icon" aria-hidden="true" /><span>{{ current ? '添加模型' : '添加渠道' }}</span>
      </button>
      <button type="button" class="cw-icon cw-pull" :disabled="busy || !targetReady" :title="`${current?.name || ''} · 拉取模型`" aria-label="拉取模型" @click="run('pull', current)"><Download class="ob-action-icon" aria-hidden="true" /></button>
      <button type="button" class="cw-icon cw-batch" :disabled="busy || !catalog.available || !current?.models.length" :title="catalog.available ? `${current?.name || ''} · 批量同步元数据` : '模型目录未就绪，可在渠道操作中刷新'" aria-label="批量同步元数据" @click="run('batch', current)"><RefreshCw class="ob-action-icon" aria-hidden="true" /></button>
      <div class="cw-space" />
      <label class="cw-search"><Search class="ob-action-icon" aria-hidden="true" /><input ref="search" v-model="query" type="search" aria-label="搜索模型" placeholder="搜索模型" autocomplete="off" spellcheck="false" /></label>
      <button type="button" class="cw-icon cw-pane" :aria-pressed="!paneHidden" title="模型属性（F9）" aria-label="模型属性（F9）" @click="togglePane"><component :is="side ? PanelRight : PanelBottom" class="ob-action-icon" aria-hidden="true" /></button>
      <button type="button" class="cw-icon" aria-haspopup="menu" :aria-expanded="menu?.kind === 'global'" aria-label="渠道操作" title="渠道操作" @click="launch($event, 'global')"><Ellipsis class="ob-action-icon" aria-hidden="true" /></button>
    </div>
    <div v-if="!managing && probe?.visible" class="cw-report" role="status">
      <div><strong class="cw-space">{{ probe.title }} · {{ probe.running ? `测试中 ${probe.results.length}/${probe.total}` : probe.error || `${probe.results.filter(r => r.ok).length}/${probe.results.length} 通过` }}</strong>
        <button class="cw-icon" type="button" title="关闭测试结果" aria-label="关闭测试结果" @click="emit('dismiss-probe')"><X class="ob-action-icon" aria-hidden="true" /></button>
      </div>
      <div v-for="result in probe.results" :key="result.model"><span :class="result.ok ? 'cw-pass' : 'cw-fail'">{{ result.ok ? '通过' : '失败' }}</span><code>{{ result.model }}</code><span>{{ result.error || result.snippet }}</span><small>{{ result.elapsedMs }} ms</small></div>
    </div>
    <div v-show="!managing" ref="panes" class="cw-panes" :class="{'cw-side':side, 'cw-closed':paneHidden, 'cw-moving':drag}" :style="{'--cw-split':position + 'px'}">
      <div ref="table" class="cw-table" :class="{'cw-manual':manual && !busy && !dialog, 'cw-dragging':dragging, 'cw-cannot-drop':dragging && !marker}"
          tabindex="-1" aria-label="模型列表" @scroll="onScroll" @lostpointercapture.self="cancel">
        <div v-if="marker" class="cw-insert" aria-hidden="true" :style="{ top:marker.y + 'px' }" />
        <table v-if="providers.length" class="cw-list" aria-label="按渠道分组的模型">
          <thead><tr>
            <th v-for="col in columns" :key="col.key" scope="col" :data-col="col.key" :aria-sort="sort?.key !== col.key ? 'none' : descending ? 'descending' : 'ascending'">
              <button v-if="col.key === 'title' && !manual" type="button" class="cw-restore" :aria-label="restoreLabel" :title="restoreLabel" @click="restoreOrder"><ListRestart class="ob-action-icon" aria-hidden="true" /></button>
              <button type="button" :title="col.hint + ' · 点击排序'" @click="sortBy(col)">
                <template v-if="col.key === 'fee'">标准价<span class="cw-money">$/1M</span> 入/出</template><template v-else>{{ col.label }}</template>
                <component v-if="sort?.key === col.key" :is="descending ? ArrowDown : ArrowUp" aria-hidden="true" class="ob-action-icon" />
              </button>
            </th>
          </tr></thead>
          <tbody v-for="g in groups" :key="g.provider.name">
            <tr class="cw-section" @contextmenu.prevent="launch($event, 'group', g.provider)" @click="summary = g.provider.name">
              <th :colspan="columnCount === 6 ? 3 : 2" scope="rowgroup">
                <div>
                  <button type="button" class="cw-group" :aria-expanded="!g.closed" :title="g.provider.name + ' · ' + g.provider.baseUrl" @click.stop="toggleGroup(g.provider.name)">
                    <component :is="g.closed ? ChevronRight : ChevronDown" class="ob-action-icon" aria-hidden="true" />
                    <ProviderIcon :provider="g.provider" /><strong>{{ g.provider.name }}</strong>
                    <span>{{ g.provider.pending || g.provider.readError ? g.provider.modelCount : g.count }}</span><span v-if="!g.provider.enabled">已停用</span>
                  </button>
                  <button type="button" class="cw-icon" :aria-label="g.provider.name + ' 渠道操作'" :title="g.provider.name + ' 渠道操作'" aria-haspopup="menu" :aria-expanded="menu?.kind === 'group' && menu.provider === g.provider" @click.stop="launch($event, 'group', g.provider)"><Ellipsis class="ob-action-icon" aria-hidden="true" /></button>
                  <button type="button" class="cw-total" :title="`${g.provider.name} 合计 · ${format.num(g.provider.stats?.calls)} 次 · ${format.rate(g.provider.stats)} · ${format.money(g.provider.stats?.cost_usd)}`" :aria-label="g.provider.name + ' 合计 · 渠道信息与统计'">合计</button>
                </div>
              </th>
              <td data-col="calls" :title="format.num(g.provider.stats?.calls) + ' 次调用'"><span>{{ count(g.provider.stats?.calls) }}</span></td>
              <td data-col="success" :title="'成功率：' + format.rate(g.provider.stats)"><span>{{ format.rate(g.provider.stats) }}</span></td>
              <td data-col="spend" :title="'累计花费：' + format.money(g.provider.stats?.cost_usd)"><span>{{ spend(g.provider.stats?.cost_usd) }}</span></td>
            </tr>
            <tr v-if="!g.closed && (g.provider.pending || g.provider.readError)" class="cw-loading"><td :colspan="columnCount">
              <button v-if="g.provider.readError" type="button" :title="g.provider.readError" @click="run('refresh')"><RefreshCw class="ob-action-icon" aria-hidden="true" />读取失败，点击重试</button><span v-else>正在读取模型…</span>
            </td></tr>
            <tr v-if="g.before" aria-hidden="true"><td :colspan="columnCount" :style="{height:g.before + 'px'}" /></tr>
            <tr v-for="row in g.rows" :key="row.key" v-memo="[row, selected?.key === row.key, size.table, manual, dragging === row.key]" class="cw-record" :class="{ inactive: !row.provider.enabled, 'cw-drag-source':dragging === row.key }" :data-ob-key="'model:' + row.key"
                :aria-selected="selected?.key === row.key" :tabindex="selected?.key === row.key ? 0 : -1" :aria-label="`${row.provider.name} · ${row.name}${row.model.primary ? ' · 全局默认模型' : ''}`"
                :aria-keyshortcuts="manual && row.provider.models.length > 1 ? 'Alt+ArrowUp Alt+ArrowDown' : undefined"
                @pointerdown="begin($event, row)" @click="select(row)" @dblclick="run('edit-model', row.provider, row.model)" @contextmenu.prevent="modelMenu($event, row)">
              <td data-col="title" :title="`${row.name} · ${row.key}`">
                <span v-if="manual && row.provider.models.length > 1" class="cw-model-handle" title="拖动调整模型顺序（Alt + ↑ / ↓）" aria-hidden="true"><GripVertical class="ob-action-icon" /></span>
                <div><span>{{ row.name }}</span><Star v-if="row.model.primary" class="ob-action-icon" aria-label="全局默认模型" /></div>
              </td>
              <td data-col="context" :title="`上下文窗口：${format.num(row.model.contextWindow)} Token`"><span>{{ compact(row.model.contextWindow) }}</span></td>
              <td data-col="fee" :title="`输入 / 输出：${rateText(row.price?.input)} / ${rateText(row.price?.output)} 美元 / 百万 Token`">
                <div v-if="row.price?.input != null || row.price?.output != null" class="cw-fee" :class="{precise:rateText(row.price.input).length > 5 || rateText(row.price.output).length > 5}">
                  <span>{{ price(row.price.input) }}</span><i>/</i><span>{{ price(row.price.output) }}</span>
                </div><span v-else>—</span>
              </td>
              <td data-col="calls" :title="format.num(row.model.stats?.calls) + ' 次调用'"><span>{{ count(row.model.stats?.calls) }}</span></td>
              <td data-col="success" :title="'成功率：' + format.rate(row.model.stats)"><span>{{ format.rate(row.model.stats) }}</span></td>
              <td data-col="spend" :title="'累计花费：' + format.money(row.model.stats?.cost_usd)"><span>{{ spend(row.model.stats?.cost_usd) }}</span></td>
            </tr>
            <tr v-if="g.after" aria-hidden="true"><td :colspan="columnCount" :style="{height:g.after + 'px'}" /></tr>
          </tbody>
        </table>
        <div v-if="!providers.length && !busy" class="cw-empty">
          <template v-if="error">{{ error }}<button class="cw-button" type="button" @click="run('refresh')"><RefreshCw class="ob-action-icon" aria-hidden="true" />重试</button></template>
          <template v-else><Box aria-hidden="true" />还没有渠道<button class="cw-button" type="button" @click="run('new-channel')"><Plus class="ob-action-icon" aria-hidden="true" />添加渠道</button></template>
        </div>
        <div v-else-if="query && !groups.length" class="cw-empty"><SearchX aria-hidden="true" />没有匹配的模型<button type="button" class="cw-button" @click="clear">清空搜索</button></div>
      </div>
      <div v-show="!paneHidden" class="cw-grip" role="separator" aria-label="调整模型列表与属性的大小" tabindex="0" title="拖动调整大小，双击还原"
        :aria-orientation="side ? 'vertical' : 'horizontal'" :aria-valuemin="limits.min" :aria-valuemax="limits.max" :aria-valuenow="position"
        @pointerdown="start" @pointermove="move" @lostpointercapture="stop" @dblclick="reset" @keydown="gripKey" />
      <ChannelInspector v-if="selected" v-show="!paneHidden" ref="inspector" :key="selected.key" :row="selected" :format="format" :catalog="catalog" :busy="busy" :testing="testing"
        :menu-open="menu?.kind === 'model'" @menu="modelMenu($event, selected)" @action="modelAction" @back="reveal(true)" />
      <div v-else-if="!paneHidden" class="cw-empty"><Box aria-hidden="true" />选择一个模型查看属性</div>
    </div>
    <ChannelMenu v-if="menu" :menu="menu" :providers="providers" :source="source" :catalog="catalog" :busy="busy" :testing="testing" :copied="copied" :refreshing="refreshing" @close="closeMenu" @choose="choose" />
    <el-dialog :model-value="!!summaryProvider" :title="summary + ' · 渠道信息'" class="settings-ui cw-summary" :lock-scroll="false" modal-class="cw-overlay" width="500px" @close="summary = ''">
      <template v-if="summaryProvider">
        <p>{{ summaryProvider.enabled ? '已启用' : '已停用' }} · {{ format.protocol(summaryProvider.protocol) }} · {{ summaryProvider.modelCount }} 个模型</p>
        <code>{{ summaryProvider.baseUrl }}</code><code>Key · {{ summaryProvider.apiKeyMasked || '未配置' }}</code>
        <UsageDetails :stats="summaryProvider.stats" :format="format" />
      </template>
      <template #footer>
        <button class="cw-button" type="button" @click="summary = ''">关闭</button>
        <button class="cw-button" type="button" :disabled="!summaryProvider || summaryProvider.pending || !!summaryProvider.readError" @click="run('edit-channel', summaryProvider); summary = ''"><SquarePen class="ob-action-icon" aria-hidden="true" />编辑渠道</button>
      </template>
    </el-dialog>
  </div>
</template>
