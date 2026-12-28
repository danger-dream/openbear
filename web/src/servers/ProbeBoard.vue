<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import draggable from 'vuedraggable';
import { ArrowDown, ArrowRight, Monitor, Warning } from '@element-plus/icons-vue';
import { Api } from '../api.js';
import { isInstalledMobile } from '../pwa/install.js';
import { ok } from '../instances/instanceHelpers.js';
import DesktopLink from './DesktopLink.vue';
import ClientUpdates from './ClientUpdates.vue';
import PlatformMark from './PlatformMark.vue';
import ProbeMap from './ProbeMap.vue';
import ProbeBadges from './ProbeBadges.vue';
import ProbeHints from './ProbeHints.vue';
import ServerCard from './ServerCard.vue';
import { dragEdgeScroll } from './dragEdgeScroll.js';
import { updateAllText, updateRunText, updateSummary } from './nodeVersions.js';
import { addressNetworks, asnText, bytes, canDesktop, daysLeft, expiryTone, flag, monthly, percent, rate, regionName, safeError, spendInCny, tone, noAutofill } from './serverHelpers.js';
import { latencyTone, lossText, lossTone, ms, pingTitle } from './detail/detailHelpers.js';
import PingStrip from './PingStrip.vue';

const props = defineProps({items: {type: Array, required: true}, now: {type: Number, required: true}, loading: Boolean, phone: Boolean,
  spark: {type: Object, default: () => ({})}, pings: {type: Object, default: () => ({})}, build: {type: Object, default: () => ({})}, fx: {type: Object, default: null}});
const emit = defineEmits(['open', 'terminal', 'bgp', 'add', 'changed', 'reordered']);
const desktopTitle = isInstalledMobile(window) ? '打开远程桌面' : '在新标签页打开远程桌面';
const VIEW = 'openbear.servers.view';
const group = ref(''), region = ref(''), sort = ref('default'), query = ref(''), quick = ref(''), updating = ref(false);
const expanded = ref(false);
const showSearch = computed(() => props.items.length > 8 || Boolean(query.value));
const byName = new Intl.Collator('zh-CN', {sensitivity: 'accent'});
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const dragDuration = ref(reducedMotion.matches ? 0 : 160);
const syncMotion = () => { dragDuration.value = reducedMotion.matches ? 0 : 160; };
reducedMotion.addEventListener?.('change', syncMotion);
onBeforeUnmount(() => reducedMotion.removeEventListener?.('change', syncMotion));
const view = ref(localStorage.getItem(VIEW) === 'list' ? 'list' : 'cards');
watch(view, value => { try { localStorage.setItem(VIEW, value); } catch { /* storage may be blocked */ } });
const SORTS = [['default', '默认排序'], ['name', '名称'], ['cpu', 'CPU 占用'], ['mem', '内存占用'], ['traffic', '流量使用'], ['expiry', '到期时间'], ['price', '月均价格']];
const m = item => item.live?.m;
const expiry = item => item.profile.billing?.cycle === -1 ? null : daysLeft(item.profile.billing?.expiresAt, new Date(props.now));
const expiring = item => { const d = expiry(item); return d !== null && d <= 30; };

const groups = computed(() => [...new Set(props.items.map(i => i.profile.group).filter(Boolean))]);
const regions = computed(() => [...new Set(props.items.map(i => i.region).filter(Boolean))]);
// Online nodes that can be brought to the controller's node build; those without command
// execution can only be updated on the machine itself.
const summary = computed(() => updateSummary(props.items));
const target = computed(() => `${props.build.source === 'local' ? '本地构建' : ''} ${props.build.version}`);
// The listing says what it found; before it arrives nothing is claimed missing.
const noRelease = computed(() => 'checkedAtMs' in props.build && !props.build.available && props.items.some(i => i.node));
const checking = ref(false);
async function retryRelease() {
  if (checking.value) return;
  checking.value = true;
  try {
    const release = ok(await Api.checkNodeRelease()).release;
    if (!release.available) ElMessage.warning('暂时还是没有可用的节点版本，稍后再试');
    emit('changed');
  } catch (e) { ElMessage.error(safeError(e)); }
  finally { checking.value = false; }
}
// Reordering on the board: drag a card (or a row) by its flag, in the default order only, since any
// other sort is not the saved order. With a group, region, quick filter or search, the servers shown
// change places among themselves and the hidden ones keep theirs. Installed and uninstalled servers are
// ordered apart (the uninstalled always come last), so a card does not cross between them.
// A drop shows at once and is saved with PUT /servers/order; if that fails it goes back.
const order = ref(null), savingOrder = ref(false), frozen = ref(null);
const sortable = computed(() => sort.value === 'default' && props.items.length > 1);
const ordered = computed(() => {
  if (!order.value) return props.items;
  const at = new Map(order.value.map((id, i) => [id, i]));
  return [...props.items].sort((a, b) => (at.get(a.id) ?? Infinity) - (at.get(b.id) ?? Infinity));
});
const visible = computed(() => {
  const q = query.value.trim().toLowerCase();
  const list = ordered.value.filter(i => (!group.value || i.profile.group === group.value) && (!region.value || i.region === region.value)
    && (quick.value !== 'offline' || i.node && !i.live) && (quick.value !== 'expiring' || expiring(i))
    && (!q || [i.name, i.profile.provider, i.profile.group, ...(i.profile.tags || []), i.node?.info?.ipv4, i.ssh?.host].some(v => String(v || '').toLowerCase().includes(q))));
  if (sort.value === 'name') return list.sort((a, b) => byName.compare(a.name, b.name));
  const key = {
    cpu: i => -(m(i)?.cpu ?? -1),
    mem: i => -(m(i) ? percent(m(i).mem.used, m(i).mem.total) : -1),
    traffic: i => -(i.traffic?.limit ? i.traffic.used / i.traffic.limit : -1),
    expiry: i => expiry(i) ?? Infinity,
    price: i => -monthly(i.profile.billing),
  }[sort.value];
  return key ? [...list].sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0) : list;
});
// Summary markers and links reflect the whole fleet, even while the board is filtered.
const nodes = computed(() => props.items.filter(i => i.node));
const alerts = computed(() => {
  const offline = [], disks = [];
  for (const item of nodes.value) {
    const live = m(item);
    if (!live) offline.push({item, text: '离线', tone: 'bad'});
    else if (tone(pct(live.disk)) === 'bad') disks.push({item, text: `磁盘 ${pct(live.disk)}%`, tone: 'warn'});
  }
  return [...offline, ...disks];
});
const stats = computed(() => {
  const all = nodes.value, online = all.filter(m);
  const sum = (list, fn) => list.reduce((total, i) => total + (fn(i) || 0), 0);
  const spend = {};
  for (const i of props.items) {
    const value = monthly(i.profile.billing);
    if (value) spend[i.profile.billing.currency || ''] = (spend[i.profile.billing.currency || ''] || 0) + value;
  }
  return {
    online: online.length, nodes: all.length, offline: all.length - online.length, regions: regions.value.length,
    up: sum(online, i => m(i).net.txRate), down: sum(online, i => m(i).net.rxRate),
    periodUp: sum(all, i => i.traffic?.tx), periodDown: sum(all, i => i.traffic?.rx),
    spend: Object.entries(spend).sort((a, b) => b[1] - a[1]), expiring: props.items.filter(expiring).length,
  };
});
const money = (currency, value) => `${currency}${value >= 1000 ? Math.round(value).toLocaleString() : value.toFixed(2)}`;
// Bills in other currencies add up in CNY once the controller has rates;
// without them each currency keeps its own total.
const cny = computed(() => props.fx?.rates ? spendInCny(stats.value.spend, props.fx) : null);
const spendTitle = computed(() => !cny.value ? '' : [
  ...cny.value.parts.map(p => p.code === 'CNY' ? money('¥', p.value) : `${money(p.currency, p.value)} ≈ ${money('¥', p.cny)}（1 ${p.code} = ${p.rate.toFixed(4)} CNY）`),
  ...cny.value.rest.map(([currency, value]) => `${money(currency, value)}（没有汇率，未计入）`),
  props.fx.date ? `汇率日期 ${props.fx.date}` : '',
].filter(Boolean).join('\n'));
function toggleQuick(value) { quick.value = quick.value === value ? '' : value; }
function clearFilters() { group.value = region.value = query.value = quick.value = ''; }
// 全部更新 runs on the controller: the board follows it until it ends, and after a reload
// picks up one still running. However long the relays take, no request waits on them.
const run = ref(null), RUN_POLL_MS = 2000;
let runTimer = 0, unmounted = false;
const runText = computed(() => run.value ? updateRunText(run.value, props.items) : '');
function finished(r) {
  const {tone, text, failed} = updateAllText(r.items);
  if (r.error) ElMessage.error(`全部更新中断：${safeError({response: {data: {error: r.error}}})}`);
  else ElMessage[tone](failed?.length ? `${text}：${safeError({response: {data: {error: failed[0].error}}})}` : text);
  emit('changed');
}
function follow(r) {
  clearTimeout(runTimer);
  if (unmounted) return;
  if (!r?.running) {
    if (run.value && r) finished(r);
    run.value = null; updating.value = false;
    return;
  }
  run.value = r; updating.value = true;
  runTimer = setTimeout(async () => {
    // A request that fails (the network, a restart) is tried again: the run goes on regardless.
    try { follow(ok(await Api.serverNodeUpdateRun()).run); } catch { follow(run.value); }
  }, RUN_POLL_MS);
}
async function updateAll() {
  if (updating.value) return;
  updating.value = true;
  try {
    const r = ok(await Api.updateServerNodes()).run;
    if (r.running) follow(r);
    else { updating.value = false; finished(r); }
  } catch (e) { updating.value = false; ElMessage.error(safeError(e)); }
}
onMounted(async () => {
  try {
    const r = ok(await Api.serverNodeUpdateRun()).run;
    if (r?.running && !run.value) follow(r);
  } catch { /* the summary stays as it is */ }
});
onBeforeUnmount(() => { unmounted = true; clearTimeout(runTimer); });
// While a card is dragged the list holds still: a poll replacing the items must not move it underneath.
const shown = computed(() => frozen.value || visible.value);
const sameSection = e => !e.relatedContext?.element || Boolean(e.draggedContext.element.node) === Boolean(e.relatedContext.element.node);
let stopEdgeScroll = () => {};
function dragStart(event) { frozen.value = visible.value.slice(); stopEdgeScroll(); stopEdgeScroll = dragEdgeScroll(event.from); }
function dragEnd() { stopEdgeScroll(); stopEdgeScroll = () => {}; frozen.value = null; }
function dropped(list) {
  const ids = list.map(i => i.id);
  if (ids.join('\n') === shown.value.map(i => i.id).join('\n')) return;
  // The shown servers take the shown servers' places in the whole order, in their new order.
  const now = new Set(ids);
  let k = 0;
  void saveOrder(ordered.value.map(i => now.has(i.id) ? ids[k++] : i.id));
}
async function saveOrder(ids) {
  order.value = ids; savingOrder.value = true;
  try { emit('reordered', ok(await Api.orderServers(ids)).items); }
  catch (e) { ElMessage.error(`顺序没有保存：${safeError(e)}`); }
  finally { order.value = null; savingOrder.value = false; }
}
onBeforeUnmount(() => stopEdgeScroll());
const pct = (u) => u?.total ? Math.round(percent(u.used, u.total)) : 0;
// The table's 延迟 and 丢包 columns, there while any server is measured.
const pinged = computed(() => Object.keys(props.pings).length > 0);
const pingOf = item => props.pings[item.id] || null;
const pingLabel = {latency: '延迟', loss: '丢包'};
function pingValue(item, kind) {
  const p = pingOf(item);
  return kind === 'loss' ? lossText(p?.loss) : p?.avg == null ? '—' : ms(p.avg);
}
function listName(item) {
  const network = addressNetworks(item.node, item.profile.region).find(e => e.asn || e.org);
  return [item.name, asnText(network)].filter(Boolean).join('\n');
}
const trafficPct = i => i.traffic?.limit ? Math.round(percent(i.traffic.used, i.traffic.limit)) : null;
</script>
<template>
  <ProbeHints :phone="phone">
    <div class="pb-heading">
      <h2>服务器</h2>
      <div v-if="alerts.length" class="pb-alerts">
        <button v-for="a in alerts" :key="a.item.id" type="button" :title="`${a.item.name} · ${a.text}`" :data-tone="a.tone" @click="emit('open', a.item)">
          <el-icon v-if="a.tone === 'bad'"><Warning /></el-icon>
          <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="m2 13 4-9h12l4 9M4 13h16a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2Zm2 3.5h.1m4 0h.1" /></svg>
          <span>{{ a.item.name }}</span>{{ a.text }}<el-icon><ArrowRight /></el-icon>
        </button>
      </div>
    </div>
    <section class="pb-stats" :class="{'is-expanded': expanded}" aria-label="服务器汇总">
      <button type="button" class="pb-stat pb-online" :aria-pressed="quick === 'offline'" :disabled="!stats.offline && quick !== 'offline'" :title="stats.offline ? '只看离线的服务器' : ''" @click="toggleQuick('offline')">
        <span class="pb-figure"><span>在线主机</span><b>{{ stats.online }} <small>/ {{ stats.nodes }}</small><em v-if="stats.offline" class="pb-stat-alert">{{ stats.offline }} 离线</em></b>
          <span v-if="nodes.length" class="pb-presence" :style="{'--count': nodes.length}" aria-hidden="true"><i v-for="item in nodes" :key="item.id" :class="{'is-offline': !m(item)}" :title="`${item.name} · ${m(item) ? '在线' : '离线'}`" /></span>
        </span>
      </button>
      <div class="pb-stat pb-places"><span class="pb-figure"><span>地区</span><b>{{ stats.regions }}</b></span><ProbeMap :items="items" /></div>
      <div class="pb-stat pb-rate"><span class="pb-figure"><span>实时速率</span><b class="pb-pair"><em>↑ {{ rate(stats.up) }}</em><em>↓ {{ rate(stats.down) }}</em></b></span></div>
      <div class="pb-stat pb-period"><span class="pb-figure"><span>本期流量</span><b class="pb-pair"><em>↑ {{ bytes(stats.periodUp) }}</em><em>↓ {{ bytes(stats.periodDown) }}</em></b></span></div>
      <div class="pb-stat pb-spend" :title="cny && stats.spend.length ? spendTitle : null">
        <span class="pb-figure"><span>每月费用</span>
          <b v-if="cny && stats.spend.length">{{ money('¥', cny.total) }}<small v-if="cny.rest.length"> + {{ cny.rest.length }} 种外币</small></b>
          <b v-else class="pb-pair is-wrap"><em v-for="[currency, value] in stats.spend" :key="currency">{{ money(currency, value) }}</em><em v-if="!stats.spend.length">—</em></b>
        </span>
      </div>
      <button type="button" class="pb-stat pb-expiring" :aria-pressed="quick === 'expiring'" :disabled="!stats.expiring && quick !== 'expiring'" :title="stats.expiring ? '只看 30 天内到期的服务器' : ''" @click="toggleQuick('expiring')">
        <span class="pb-figure"><span>30 天内到期</span><b :class="{'ob-warn': stats.expiring}">{{ stats.expiring }} <small>台</small></b></span>
        <el-icon v-if="stats.expiring"><ArrowRight /></el-icon>
      </button>
      <button class="pb-expand" type="button" :aria-expanded="expanded" :aria-label="expanded ? '收起流量和账单' : '展开流量和账单'" @click="expanded = !expanded"><el-icon><ArrowDown /></el-icon></button>
    </section>

    <div v-if="noRelease" class="pb-notice" role="status" data-node-release="none">
      <span>暂时没有可用的节点版本，稍后重试</span>
      <span class="ob-grow" />
      <el-button size="small" :loading="checking" @click="retryRelease">重试</el-button>
    </div>
    <div v-else-if="run" class="pb-notice" role="status" data-node-update="running">
      <span>{{ runText }}</span>
      <span class="ob-grow" />
      <el-button size="small" loading disabled>正在更新</el-button>
    </div>
    <div v-else-if="summary.due" class="pb-notice" role="status" data-node-update="summary">
      <span v-if="summary.direct">{{ summary.direct }} 台服务器的节点可以更新到{{ target }}<template v-if="summary.required">，其中 {{ summary.required }} 台{{ summary.features ? `需要更新才能使用${summary.features}` : '必须更新' }}</template><template v-if="summary.blocked">；另有 {{ summary.blocked }} 台关闭了命令执行，需要在服务器上重新运行安装命令</template></span>
      <span v-else>{{ summary.due }} 台服务器的节点可以更新到{{ target }}，它们关闭了命令执行，需要在服务器上重新运行安装命令来更新</span>
      <span class="ob-grow" />
      <el-button v-if="summary.direct" size="small" :loading="updating" @click="updateAll">全部更新</el-button>
    </div>

    <ClientUpdates :items="items" :now="now" @changed="emit('changed')" />

    <div class="pb-filters" :class="{'has-search': showSearch}">
      <div class="pb-chips" role="group" aria-label="按分组筛选">
        <button type="button" :aria-pressed="!group" @click="group = ''">全部</button>
        <button v-for="g in groups" :key="g" type="button" :aria-pressed="group === g" @click="group = group === g ? '' : g">{{ g }}</button>
      </div>
      <select v-if="regions.length > 1 || region" v-model="region" class="pb-regions" aria-label="按地区筛选" :title="regionName(region) || '全部地区'">
        <option value="">全部地区</option>
        <option v-for="r in regions" :key="r" :value="r">{{ flag(r) }} {{ regionName(r) }}</option>
      </select>
      <div class="pb-tools">
        <input v-bind="noAutofill" v-if="showSearch" v-model="query" type="search" class="pb-search" placeholder="搜索名称、IP、标签" aria-label="搜索服务器" />
        <select v-model="sort" class="pb-sort" aria-label="排序方式"><option v-for="[key, label] in SORTS" :key="key" :value="key">{{ label }}</option></select>
        <div class="pb-view" role="group" aria-label="显示方式">
          <button type="button" :aria-pressed="view === 'cards'" title="卡片" aria-label="卡片视图" @click="view = 'cards'"><svg viewBox="0 0 24 24" aria-hidden="true"><rect v-for="(pos, i) in [[3, 3], [14, 3], [3, 14], [14, 14]]" :key="i" :x="pos[0]" :y="pos[1]" width="7" height="7" rx="1.5" /></svg></button>
          <button type="button" :aria-pressed="view === 'list'" title="列表" aria-label="列表视图" @click="view = 'list'"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18M3 15h18" /></svg></button>
        </div>
      </div>
    </div>
    <p v-if="quick" class="pb-quick">{{ quick === 'offline' ? '只显示离线的服务器' : '只显示 30 天内到期的服务器' }}<button type="button" class="ix-text-button" @click="clearFilters">显示全部</button></p>

    <!-- While a card is dragged the frozen list stays up whatever a poll brings: taking it away would end the drag without its end. -->
    <p v-if="!frozen && loading && !items.length" class="instance-empty" role="status">正在加载…</p>
    <div v-else-if="!frozen && !items.length" class="ob-empty">
      <h2>还没有服务器</h2>
      <p>添加服务器并安装节点后，这里显示每台服务器的运行状态、流量和账单。</p>
      <el-button type="primary" @click="emit('add')">添加服务器</el-button>
    </div>
    <div v-else-if="!shown.length" class="instance-empty pb-empty-filter">
      <span role="status">没有符合条件的服务器</span>
      <button type="button" class="ix-text-button" @click="clearFilters">清除筛选</button>
    </div>
    <draggable v-else-if="view === 'cards'" :model-value="shown" item-key="id" class="pb-grid" handle=".pb-grip" :animation="dragDuration" ghost-class="so-ghost" :scroll="false"
      :disabled="!sortable || savingOrder" :move="sameSection" @update:model-value="dropped" @start="dragStart" @end="dragEnd">
      <template #item="{element: item}">
        <ServerCard :item="item" :now="now" :spark="spark[item.id]" :ping="pings[item.id] || null" :sortable="sortable" @open="emit('open', $event)" @terminal="emit('terminal', $event)"
          @bgp="(item, anchor) => emit('bgp', item, anchor)" />
      </template>
    </draggable>
    <draggable v-else :model-value="shown" item-key="id" class="pl" :class="{'has-ping': pinged}" role="table" aria-label="服务器列表" handle=".pb-grip" :animation="dragDuration" ghost-class="so-ghost" :scroll="false"
      :disabled="!sortable || savingOrder" :move="sameSection" @update:model-value="dropped" @start="dragStart" @end="dragEnd">
      <template #header>
        <div class="pl-head" role="row">
          <span role="columnheader">服务器</span><span role="columnheader">CPU</span><span role="columnheader">内存</span><span role="columnheader">硬盘</span>
          <span role="columnheader">网速</span><span role="columnheader">本期流量</span>
          <template v-if="pinged"><span role="columnheader">延迟</span><span role="columnheader">丢包</span></template>
          <span role="columnheader">到期</span><span role="columnheader">价格</span>
        </div>
      </template>
      <template #item="{element: item}">
      <div class="pl-row" role="row" tabindex="0" :data-state="!item.node ? 'none' : m(item) ? 'online' : 'offline'"
        @click="emit('open', item)" @keydown.enter.self="emit('open', item)">
        <span class="pl-name" role="cell">
          <span class="pb-dot" :data-tone="!item.node ? 'off' : m(item) ? 'ok' : 'bad'" aria-hidden="true"></span>
          <span class="sv-flag" :class="{'pb-grip': sortable}" :title="[regionName(item.region), sortable && '拖动调整顺序'].filter(Boolean).join(' · ')" aria-hidden="true">{{ flag(item.region) || '🖥' }}</span>
          <strong :title="listName(item)">{{ item.name }}</strong>
          <PlatformMark :item="item" />
          <DesktopLink v-if="canDesktop(item)" :item="item" class="pb-icon pb-desktop" aria-label="打开远程桌面" :title="desktopTitle" @click.stop>
            <el-icon><Monitor /></el-icon>
          </DesktopLink>
          <small v-if="item.profile.group" :title="item.profile.group">{{ item.profile.group }}</small>
        </span>
        <template v-if="m(item)">
          <span v-for="[label, value] in [['CPU', Math.round(m(item).cpu)], ['内存', pct(m(item).mem)], ['硬盘', pct(m(item).disk)]]" :key="label" class="pl-meter" role="cell" :data-label="label" :data-tone="tone(value)" :aria-label="`${label} ${value}%`">
            <i class="sv-bar" :style="{'--v': value + '%'}" aria-hidden="true"></i><b>{{ value }}%</b>
          </span>
          <span class="pl-net" role="cell"><span>↑ {{ rate(m(item).net.txRate) }}</span><span>↓ {{ rate(m(item).net.rxRate) }}</span></span>
        </template>
        <span v-else class="pl-off" role="cell">{{ item.node ? '离线' : '未安装节点' }}</span>
        <span class="pl-traffic" :class="{'has-limit': trafficPct(item) !== null}" role="cell" :data-tone="trafficPct(item) === null ? '' : tone(trafficPct(item))"><span class="pl-used">{{ item.traffic ? bytes(item.traffic.used) : '—' }}</span><small v-if="trafficPct(item) !== null">{{ trafficPct(item) }}%</small></span>
        <template v-if="pinged">
          <span v-for="kind in ['latency', 'loss']" :key="kind" class="pl-reading" role="cell">
            <button type="button" class="pl-ping" :data-ping="kind" :data-label="pingLabel[kind]" aria-haspopup="dialog"
              :aria-label="`${pingLabel[kind]} ${pingValue(item, kind)}`" :data-explain="`${pingLabel[kind]} · ${pingValue(item, kind)}`"
              :title="pingOf(item) ? pingTitle(pingOf(item), kind) : '这台服务器暂无延迟监测数据。'"
              :data-tone="!pingOf(item) ? null : kind === 'latency' ? latencyTone(pingOf(item).avg) : lossTone(pingOf(item).loss)">
              <b>{{ pingValue(item, kind) }}</b>
              <PingStrip v-if="pingOf(item)" :cells="pingOf(item).cells" :kind="kind" />
            </button>
          </span>
        </template>
        <span class="pl-expiry" role="cell" :data-tone="expiryTone(item.profile.billing, new Date(now))">{{ expiry(item) === null ? (item.profile.billing?.cycle === -1 ? '一次性' : '—') : expiry(item) < 0 ? `过期 ${-expiry(item)} 天` : expiry(item) > 36500 ? '长期' : `${expiry(item)} 天` }}</span>
        <span class="pl-price" role="cell">{{ monthly(item.profile.billing) ? money(item.profile.billing.currency || '', monthly(item.profile.billing)) + '/月' : '—' }}</span>
        <ProbeBadges list :item="item" :now="now" :spark="spark[item.id]" />
      </div>
      </template>
    </draggable>
  </ProbeHints>
</template>
