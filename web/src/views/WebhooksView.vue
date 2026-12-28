<script setup>
import {computed, onBeforeUnmount, ref, watch} from 'vue';
import {RefreshCw} from '@lucide/vue';
import {Api} from '../api.js';
import {ElMessageBox} from 'element-plus';
import WebhookStatistics from '../components/webhooks/WebhookStatistics.vue';
import WebhookEventDialog from '../components/webhooks/WebhookEventDialog.vue';
import {statusLabel, ENDPOINT_STATES} from '../components/webhooks/webhookConfig.js';
import '../components/webhooks/webhooks.css';
const emit = defineEmits(['open-webhook-properties','mobile-header-ready']);
const search = ref(''), state = ref(''), scopeType = ref(''), scopeId = ref(''), endpointId = ref('');
const items = ref([]), waits = ref([]), loading = ref(false), error = ref(''), summary = ref(null), cursor = ref(null), previous = ref([]), currentCursor = ref(null);
const waitsCursor = ref(null), waitsPrevious = ref([]), waitsCurrent = ref(null), waitsLoading = ref(false), waitsError = ref('');
const eventOpen = ref(false), eventId = ref('');
const targets = ref([]), targetsError = ref('');
const scopeTargets = computed(() => targets.value.filter(item => !scopeType.value || item.type === scopeType.value));
let targetsGeneration = 0;
async function loadTargets() {
  const current = ++targetsGeneration; targetsError.value = '';
  try { const result = await Api.webhookTargets({}); if (current === targetsGeneration) targets.value = result.items || []; }
  catch (exception) { if (current === targetsGeneration) targetsError.value = exception?.response?.data?.message || exception.message; }
}
function selectScope(id) { const item = targets.value.find(value => value.id === id); scopeType.value = item?.type || scopeType.value; scopeId.value = id || ''; }
const waitOpen = ref(false), selectedWait = ref(null), waitBusy = ref(false), waitError = ref('');
let cancelIntent = null;
function inspectWait(wait) { selectedWait.value=wait;waitError.value='';waitOpen.value=true; }
async function cancelSelectedWait() {
  const wait=selectedWait.value;if(waitBusy.value || !wait?.canCancel)return;
  try {await ElMessageBox.confirm('取消后不会被迟到事件唤醒；已认领事件保留原归属，不偷偷回流普通队列。','取消外部等待',{type:'warning',confirmButtonText:'取消此等待',cancelButtonText:'保留等待',closeOnClickModal:false});}catch{return;}
  waitBusy.value=true;waitError.value='';
  if(cancelIntent?.waitId!==wait.waitId || cancelIntent?.version!==wait.version)cancelIntent={waitId:wait.waitId,version:wait.version,requestId:crypto.randomUUID()};
  try {const value=await Api.controlWebhookWait(wait.waitId,{action:'cancel',expectedVersion:wait.version,requestId:cancelIntent.requestId,reason:'用户在总览取消'});selectedWait.value=value.wait;await Promise.all([load(currentCursor.value),loadWaits(waitsCurrent.value)]);}
  catch(exception){waitError.value=exception?.response?.data?.message || exception.message;}
  finally{waitBusy.value=false;}
}
let generation = 0, abort;
async function load(next = null) {
  const run = ++generation; abort?.abort(); abort = new AbortController(); loading.value = true; error.value = '';
  try {
    const params = {search:search.value, effectiveStatus:state.value, scopeType:scopeType.value, scopeId:scopeId.value, limit:30,cursor:next};
    const [entries,stats] = await Promise.all([Api.webhooks(params,{signal:abort.signal}),Api.webhookStatistics({...params,view:'overview'},{signal:abort.signal})]);
    if (run !== generation) return;
    items.value = entries.items || []; summary.value = stats.overview; cursor.value = entries.nextCursor; currentCursor.value = next;
  } catch (exception) { if (run === generation && !abort.signal.aborted) error.value = exception?.response?.data?.message || exception.message; }
  finally { if (run === generation) loading.value = false; }
}
let waitsGeneration = 0, waitsAbort;
async function loadWaits(next = null) {
  const run = ++waitsGeneration; waitsAbort?.abort(); waitsAbort = new AbortController(); waitsLoading.value = true; waitsError.value = '';
  try {
    const data = await Api.webhookWaits({search:search.value,effectiveStatus:state.value,scopeType:scopeType.value,scopeId:scopeId.value,active:true,limit:30,cursor:next},{signal:waitsAbort.signal});
    if (run !== waitsGeneration) return;
    waits.value = data.items || []; waitsCursor.value = data.nextCursor; waitsCurrent.value = next;
  } catch (exception) { if (run === waitsGeneration && !waitsAbort.signal.aborted) waitsError.value = exception?.response?.data?.message || exception.message; }
  finally { if (run === waitsGeneration) waitsLoading.value = false; }
}
function nextWaitsPage() { waitsPrevious.value.push(waitsCurrent.value); loadWaits(waitsCursor.value); }
function previousWaitsPage() { loadWaits(waitsPrevious.value.pop() ?? null); }
function filter() { previous.value = []; waitsPrevious.value = []; load(); loadWaits(); }
function nextPage() { previous.value.push(currentCursor.value); load(cursor.value); }
function previousPage() { load(previous.value.pop() ?? null); }
function inspect(id) { eventId.value = id; eventOpen.value = true; }
watch(scopeType, value => { if (scopeId.value && !targets.value.some(item => item.id === scopeId.value && (!value || item.type === value))) scopeId.value = ''; });
watch([scopeType,scopeId], () => { endpointId.value = ''; });
watch([state,scopeType,scopeId],filter);
load(); loadWaits(); loadTargets();
onBeforeUnmount(() => {generation++;targetsGeneration++;waitsGeneration++;abort?.abort();waitsAbort?.abort();});
const fmt = value => value == null ? '—' : value.toLocaleString();
</script>
<template>
  <div class="wh-overview">
    <header class="statistics-header"><div class="statistics-title"><h1>触发器总览</h1><p>查看入口、积压与当前等待；配置仍在目录／会话属性中</p></div>
      <div class="statistics-filters">
        <el-input v-model="search" clearable placeholder="搜索入口或所属对象" aria-label="搜索触发器" @keyup.enter="filter" @clear="filter" />
        <el-select v-model="state" clearable placeholder="全部有效状态" aria-label="有效状态筛选"><el-option v-for="value in ENDPOINT_STATES" :key="value" :value="value" :label="statusLabel(value)" /></el-select>
        <el-select class="scope-filter" :model-value="scopeId" clearable filterable placeholder="全部目录与会话" aria-label="所属目录或会话筛选" @update:model-value="selectScope"><el-option v-for="item in scopeTargets" :key="`${item.type}:${item.id}`" :value="item.id" :label="`${item.type === 'folder' ? '目录' : '会话'} · ${item.path || item.title || item.name}`" /></el-select>
        <el-button :icon="RefreshCw" :loading="loading" @click="filter">刷新</el-button>
      </div>
    </header>
    <div class="statistics-scroll">
      <span v-if="scopeId" class="wh-muted scope-note">按入口所属对象筛选，不按处理目标混算。</span>
      <p v-if="targetsError" class="wh-error-text" role="alert">{{ targetsError }} <el-button link @click="loadTargets">重载筛选对象</el-button></p>
      <div v-if="error" class="wh-alert" role="alert">{{ error }}<el-button @click="load()">重新加载</el-button></div>
      <el-skeleton v-if="loading && !summary" :rows="7" animated />
      <template v-else>
        <section class="kpi-grid" aria-label="外部触发关键指标"><article v-for="[label,value,note] in [['有效入口',summary?.activeEndpoints,'按当前控制状态'],['待处理事件',summary?.pendingEvents,'持久积压，不静默丢弃'],['需要关注',summary?.needsReview,'失败、未知与协议不完整']]" :key="label" class="kpi-card"><div class="kpi-top">{{ label }}</div><div class="kpi-value">{{ fmt(value) }}</div><div class="kpi-foot">{{ note }}</div></article></section>
        <section class="panel"><div class="panel-head"><div class="panel-title"><h2>入口列表</h2><p>所属对象与处理目标分开显示；查看属性直接编辑同一份配置</p></div><el-select v-model="scopeType" clearable aria-label="所属对象类型" placeholder="目录与会话"><el-option value="folder" label="目录入口" /><el-option value="conversation" label="会话入口" /></el-select></div><div class="table-scroll"><table><thead><tr><th>入口／所属对象</th><th>处理位置</th><th>实际状态</th><th>规则</th><th>积压</th><th>管理</th></tr></thead><tbody><tr v-for="item in items" :key="item.id"><td><strong>{{ item.name }}</strong><small>{{ item.scope.path || `${item.scope.type} · ${item.scope.id}` }}</small></td><td><span class="cell-label">处理位置</span>{{ item.target.mode === 'newConversation' ? '新建会话' : item.target.path || item.target.conversationId }}</td><td><span class="status-pill" :data-status="item.effectiveStatus">{{ statusLabel(item.effectiveStatus) }}</span><small>{{ item.pauseReasons?.map(statusLabel).join('；') }}</small></td><td><span class="cell-label">规则</span>v{{ item.revision }}</td><td><span class="cell-label">积压</span>{{ fmt(item.pendingEvents) }}</td><td><div class="endpoint-actions"><el-button link @click="emit('open-webhook-properties',item)">查看属性</el-button><el-button link @click="endpointId = item.id">统计</el-button></div></td></tr></tbody></table></div><p v-if="!items.length" class="wh-empty">暂无符合条件的入口。请从目录或会话属性创建；不会自动启用子节点。</p><div class="wh-pagination"><el-button :disabled="!previous.length" @click="previousPage">上一页</el-button><el-button :disabled="!cursor" @click="nextPage">下一页</el-button></div></section>
        <section class="panel"><div class="panel-head"><div class="panel-title"><h2>当前等待与阻塞</h2><p>认领与交付不同，等待不会占模型执行槽，也不会开放第二个普通主控</p></div></div><div v-for="wait in waits" :key="wait.waitId" class="waiting-row"><div><strong>{{ wait.waitId }}</strong><small>{{ wait.endpointId }} · {{ wait.deadline ? `截止 ${new Date(wait.deadline).toLocaleString()}` : '无超时' }}</small></div><span class="status-pill">{{ statusLabel(wait.state) }}</span><span>认领 {{ Array.isArray(wait.claimed) ? wait.claimed.length : wait.claimed ?? '—' }} / 交付 {{ Array.isArray(wait.delivered) ? wait.delivered.length : wait.delivered ?? '—' }}</span><el-button link @click="inspectWait(wait)">详情</el-button></div><p v-if="waitsError" class="wh-error-text" role="alert">{{ waitsError }}<el-button @click="loadWaits(waitsCurrent)">重读等待</el-button></p><p v-if="!waits.length && !waitsLoading" class="wh-empty">没有符合筛选条件的活动等待。</p><div class="wh-pagination" aria-label="当前等待分页"><el-button :disabled="!waitsPrevious.length || waitsLoading" @click="previousWaitsPage">上一页等待</el-button><el-button :disabled="!waitsCursor || waitsLoading" @click="nextWaitsPage">下一页等待</el-button></div></section>
        <section class="panel"><div class="panel-head"><div class="panel-title"><h2>事件、阶段与业务统计</h2><p>{{ endpointId ? `入口 ${endpointId}` : '全部入口' }} · 原始事实与业务声明分别查看</p></div><el-button v-if="endpointId" link @click="endpointId = ''">全部入口</el-button></div><WebhookStatistics :endpoint-id="endpointId || undefined" :scope-type="scopeType || undefined" :scope-id="scopeId || undefined" :global="!endpointId" /></section>
      </template>
    </div><WebhookEventDialog v-model="eventOpen" :event-id="eventId" />
    <el-dialog v-model="waitOpen" title="外部等待详情" width="min(760px, calc(100vw - 24px))" append-to-body class="mobile-viewport-dialog wh-event-dialog" :close-on-click-modal="!waitBusy" :close-on-press-escape="!waitBusy" :show-close="!waitBusy"><div v-if="selectedWait" class="wh-event-content"><h3>{{ selectedWait.waitId }} · {{ statusLabel(selectedWait.state) }}</h3><p>入口 {{ selectedWait.endpointId }} · 原轮 {{ selectedWait.assignmentId }}</p><p>{{ selectedWait.deadline ? `截止 ${new Date(selectedWait.deadline).toLocaleString()}` : '无超时' }}。认领和交付不等于业务已完成，等待不会开放第二个普通主控。</p><h3>匹配条件</h3><pre>{{ JSON.stringify(selectedWait.match,null,2) }}</pre><h3>已认领事件</h3><p v-if="!selectedWait.claimed?.length">尚未认领任何事件。</p><div class="wh-actions"><el-button v-for="id in selectedWait.claimed || []" :key="id" link @click="inspect(id)">{{ id }}</el-button></div><h3>已交付事件</h3><pre>{{ JSON.stringify(selectedWait.delivered || [],null,2) }}</pre><p v-if="selectedWait.pauseReasons?.length" class="wh-warning">{{ selectedWait.pauseReasons.map(statusLabel).join('；') }}</p><p v-if="waitError" class="wh-error-text" role="alert">{{ waitError }}</p></div><template #footer><el-button v-if="selectedWait?.canCancel" type="danger" plain :loading="waitBusy" @click="cancelSelectedWait">取消此等待…</el-button><el-button :disabled="waitBusy" @click="waitOpen=false">关闭</el-button></template></el-dialog>
  </div>
</template>
<style scoped src="./managementDashboard.css"></style>
<style scoped>
.wh-overview { min-width:0; min-height:0; flex:1; display:flex; flex-direction:column; overflow:hidden; background:var(--ob-bg); color:var(--ob-text); }
.statistics-filters .el-input { width:210px; }
.statistics-filters .el-select { width:150px; }
.statistics-filters .el-button { min-width:72px; padding-inline:10px; border:0; height:34px; background:var(--ob-surface-soft); color:var(--ob-text-strong); }
.statistics-filters .el-button:hover { background:var(--ob-chat-selected); }
.statistics-filters .scope-filter { width:222px; }
.scope-note { display:block; margin-bottom:10px; }
.kpi-grid { --columns:3; }
.panel { margin-top:24px; }
.panel + .panel { padding-top:20px; border-top:1px solid var(--ob-border); }
.panel-head { padding:0 0 14px; align-items:center; }
.panel-head .el-select { width:150px; flex:none; }
.panel :deep(.wh-statistics) { padding:0; overflow:visible; }
.table-scroll { overflow-x:auto; width:100%; border-radius:10px 10px 0 0; }
table { width:100%; border-collapse:collapse; text-align:left; font-size:var(--ob-size-control); font-variant-numeric:tabular-nums; }
th { padding:10px 12px; font-size:var(--ob-size-caption); font-weight:var(--ob-weight-medium); color:var(--ob-text-subtle); background:var(--ob-sidebar); white-space:nowrap; }
td { padding:13px 12px; border-bottom:1px solid var(--ob-border); }
td:nth-child(-n+3) { max-width:300px; overflow-wrap:anywhere; }
td:nth-child(4),td:nth-child(5) { white-space:nowrap; }
tbody tr:hover,.waiting-row:hover { background:var(--ob-hover); }
td small,.waiting-row small { display:block; color:var(--ob-text-subtle); font-size:var(--ob-size-caption); overflow-wrap:anywhere; margin-top:3px; }
td strong,.waiting-row strong { font-size:var(--ob-size-body); font-weight:var(--ob-weight-title); }
.cell-label { display:none; }
.status-pill { display:inline-flex; align-items:center; gap:6px; font-size:var(--ob-size-caption); white-space:nowrap; color:var(--ob-text-subtle); }
.status-pill::before { content:""; width:7px; height:7px; border-radius:50%; background:var(--ob-text-muted); }
.status-pill[data-status="receiving"]::before { background:var(--ob-success); }
.status-pill[data-status="needs_review"]::before { background:var(--ob-danger); }
.status-pill[data-status="paused"]::before { background:var(--ob-warning); }
.endpoint-actions { display:flex; gap:6px; }
.waiting-row { display:flex; gap:16px; align-items:center; padding:12px; border-block:1px solid var(--ob-border); font-size:var(--ob-size-control); overflow-wrap:anywhere; }
.waiting-row + .waiting-row { border-top:0; }
.waiting-row>div { flex:1; min-width:0; }
.wh-pagination { padding:12px 0 0; }
@media(max-width:1070px) {
  .statistics-header { flex-wrap:wrap; }
  .statistics-filters { width:100%; }
  .statistics-filters .el-input,.statistics-filters .scope-filter { min-width:0; flex:1; }
}
@media(max-width:760px) {
  .statistics-filters { display:grid; grid-template-columns:minmax(0,1fr) 90px 68px; }
  .statistics-filters .el-input { grid-area:1/1/2/3; width:100%; }
  .statistics-filters .el-select { grid-area:2/2/3/4; width:100%; }
  .statistics-filters .scope-filter { grid-area:2/1/3/2; width:100%; }
  .statistics-filters .el-button { grid-area:1/3/2/4; }
  .statistics-filters .el-button { min-width:0; height:40px; padding:0 6px; }
  .kpi-grid { overflow-x:auto; grid-template-columns:repeat(3,minmax(90px,1fr)); scroll-snap-type:x proximity; }
  .kpi-card { padding-inline:8px; scroll-snap-align:start; }
  .kpi-foot { text-wrap:balance; }
  .panel-head { padding-bottom:10px; }
  .panel,.panel + .panel { margin-top:16px; }
  .panel-head .el-select { width:100%; }
  .waiting-row { flex-wrap:wrap; gap:6px 12px; padding:10px 0; }
  .waiting-row>div { flex:0 0 100%; }
  .waiting-row .el-button { margin-left:auto; }
  .table-scroll { border-radius:0; }
  table,tbody { display:block; }
  thead { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); }
  tbody tr { display:grid; grid-template-columns:auto minmax(0,1fr) auto; gap:4px 14px; align-items:center; padding:12px 0 5px; border-bottom:1px solid var(--ob-border); }
  td,td:nth-child(-n+3) { padding:0; border:0; max-width:none; }
  td:nth-child(1),td:nth-child(2) { grid-column:1/3; }
  td:nth-child(3) { grid-area:1/3/3/4; text-align:right; align-self:start; max-width:105px; }
  td:nth-child(4) { justify-self:start; }
  td:nth-child(6) { justify-self:end; }
  .cell-label { display:inline; margin-right:6px; color:var(--ob-text-subtle); font-size:var(--ob-size-caption); }
  .endpoint-actions { justify-content:flex-end; gap:6px; }
}
@media(max-width:360px) {
  .statistics-filters { grid-template-columns:minmax(0,1fr) 80px 68px; }
  tbody tr { column-gap:8px; }
}
</style>
