<script setup>
import {computed, ref, shallowRef, watch} from 'vue';
import {ChevronLeft, ChevronRight, Search, SearchX} from '@lucide/vue';
import {Api, apiError} from '../../api.js';
import AdminPage from './AdminPage.vue';
import PropertyDialog from './PropertyDialog.vue';
import {useAdminPage} from './useAdminPage.js';

const props = defineProps({summarize: Function, tokenCount: Function, prettyParams: Function});
const {panel, active} = useAdminPage(() => load(true));
const audit = ref(false), query = ref(''), kind = ref(''), kinds = ref([]);
const page = ref(1), size = ref(10), total = ref(0);
const pages = computed(() => Math.max(1, Math.ceil(total.value / size.value)));
const rows = ref([]), stats = ref(null), auditCount = ref(null);
const loading = ref(false), error = ref('');
const selected = shallowRef(null), detailOpen = ref(false);
const detail = ref(null), detailError = ref(''), showInput = ref(false);
const detailTokens = computed(() => props.tokenCount(detail.value?.output || ''));
const number = value => Number(value || 0).toLocaleString('zh-CN');
let request = 0;

function rowInfo(row) {
  const time = audit.value ? row.created_at : row.ts;
  const stamp = time ? new Date(time * 1000).toLocaleString('zh-CN', {hour12: false}) : '—';
  const name = audit.value ? row.kind || '审计记录' : row.template_name || '未命名模板';
  const source = (audit.value ? row.actor : row.source) || '—';
  const ip = (audit.value ? row.ip : row.client_ip) || '—';
  const meta = audit.value ? `会话 ${row.chat_id ?? '—'}` : `${number(row.output_len)} 字符`;
  return {row, name, stamp, source, ip, meta};
}
// Only the detail endpoint returns the full rendered output. Don't request an
// entire log history to filter a page, or label the input as global search.
const matches = computed(() => {
  const needle = query.value.trim().toLowerCase();
  return rows.value.map(rowInfo).filter(item => !needle || [item.name, item.stamp, item.source, item.ip, item.meta, item.row.id]
    .join(' ').toLowerCase().includes(needle));
});
async function load(refresh = false) {
  if (!active.value) return;
  const id = ++request;
  const params = {page: page.value, pageSize: size.value};
  const firstRender = refresh && !audit.value && page.value === 1;
  const firstAudit = refresh && audit.value && !kind.value && page.value === 1;
  loading.value = true;
  error.value = '';
  try {
    // Reuse the newest samples for the first visible page. Later pages and
    // exact action-type filtering use the server's real totals and offsets.
    const [renderSample, auditSample, list] = await Promise.all([
      refresh && Api.renderLogs({page: 1, pageSize: 200}),
      refresh && Api.auditLogs({page: 1, pageSize: 100}),
      firstRender || firstAudit ? null : audit.value ? Api.auditLogs(kind.value ? {...params, kind: kind.value} : params) : Api.renderLogs(params),
    ]);
    if (id !== request || !active.value) return;
    const failure = [list, renderSample, auditSample].find(result => result?.ok === false);
    if (failure) throw new Error(failure.error || '未能获取日志');
    const data = list || (firstRender ? renderSample : auditSample);
    if (refresh) {
      const today = props.summarize(renderSample.items || []);
      stats.value = {...today, partial: today.count === 200 && renderSample.total > 200};
      auditCount.value = auditSample.total;
      kinds.value = (auditSample.items || []).map(row => row.kind);
    }
    if (audit.value) {
      if (!kind.value) auditCount.value = data.total;
      kinds.value.push(kind.value, ...(data.items || []).map(row => row.kind));
    }
    kinds.value = [...new Set(kinds.value.filter(Boolean))].sort();
    total.value = Number(data.total || 0);
    if (page.value > pages.value) return go(pages.value);
    rows.value = (data.items || []).slice(0, size.value);
  } catch (reason) {
    if (id === request) {
      rows.value = [];
      error.value = `日志加载失败：${apiError(reason)}`;
    }
  } finally { if (id === request) loading.value = false; }
}
function go(next) {
  page.value = next;
  rows.value = [];
  panel.value.scrollToStart();
  void load();
}
function switchTab(next) {
  if (audit.value === next) return;
  audit.value = next;
  kind.value = '';
  query.value = '';
  go(1);
}
function clearDetail() {
  detailOpen.value = false;
  selected.value = null;
  detail.value = null;
}
watch(active, visible => { if (!visible) clearDetail(); });
async function open(item) {
  const selection = {...item};
  selected.value = selection;
  detailOpen.value = true;
  detailError.value = '';
  showInput.value = false;
  if (audit.value) return;
  try {
    const data = await Api.renderLog(item.row.id);
    if (data?.ok === false) throw new Error(data.error || '日志不存在');
    if (selected.value === selection) detail.value = data.item || data;
  } catch (reason) {
    if (selected.value === selection) detailError.value = `无法读取详情：${apiError(reason)}`;
  }
}
</script>

<template>
  <AdminPage ref="panel" title="系统日志" :busy="loading" :error="error" @refresh="load(true)">
    <dl class="ledger-stats obd-group">
      <div><dt>今日组装</dt><dd>{{ stats ? number(stats.count) : '—' }}</dd></div>
      <div><dt>输出字符</dt><dd>{{ stats ? number(stats.chars) : '—' }}</dd></div>
      <div><dt>平均耗时</dt><dd>{{ stats ? `${stats.avgMs} ms` : '—' }}</dd></div>
      <div><dt>审计记录</dt><dd>{{ auditCount != null ? number(auditCount) : '—' }}</dd></div>
    </dl>
    <p v-if="stats?.partial" class="obd-hint">今日组装、输出字符和平均耗时按最近 200 条渲染日志统计。</p>
    <div class="filters" role="group" aria-label="日志类型">
      <button type="button" :aria-pressed="!audit" :disabled="loading" @click="switchTab(false)">渲染日志</button>
      <button type="button" :aria-pressed="audit" :disabled="loading" @click="switchTab(true)">审计日志</button>
    </div>
    <div class="ledger-search">
      <label><Search class="ob-action-icon" aria-hidden="true"/>
        <input v-model="query" type="search" class="obd-field" aria-label="筛选本页日志" :placeholder="audit ? '筛选本页操作、时间、来源或 IP' : '筛选本页模板、时间、来源或 IP'"/>
      </label>
      <select v-if="audit" v-model="kind" class="obd-field" aria-label="操作类型" :disabled="loading" @change="go(1)">
        <option value="">全部操作</option><option v-for="value in kinds" :key="value" :value="value">{{ value }}</option>
      </select>
    </div>
    <div v-if="matches.length" class="obd-group ledger-rows">
      <button v-for="item in matches" :key="item.row.id" type="button" class="ledger-row" @click="open(item)">
        <time>{{ item.stamp }}</time>
        <span class="subject">{{ item.name }}</span>
        <small>{{ item.source }} · {{ item.ip }} · {{ item.meta }}</small>
        <span class="flag">{{ audit ? `#${item.row.id}` : `${item.row.ms ?? '—'} ms` }}</span>
        <ChevronRight class="ob-action-icon" aria-hidden="true"/>
      </button>
    </div>
    <p v-else-if="!error" class="obd-empty"><SearchX v-if="!loading" :size="20" aria-hidden="true"/>{{ loading ? '正在读取日志…' : query.trim() ? '本页没有匹配的记录' : '暂无记录' }}</p>
    <div v-if="!error" class="pager">
      <span>{{ query.trim() ? `本页匹配 ${matches.length} 条 · ` : '' }}共 {{ number(total) }} 条</span>
      <select v-model.number="size" class="obd-field" aria-label="每页条数" :disabled="loading" @change="go(1)">
        <option v-for="n in [10, 20, 50, 100]" :key="n" :value="n">{{ n }} 条 / 页</option>
      </select>
      <div>
        <button class="obd-button quiet" type="button" aria-label="上一页" :disabled="page <= 1 || loading" @click="go(page - 1)"><ChevronLeft class="ob-action-icon" aria-hidden="true"/></button>
        <span>{{ page }} / {{ pages }}</span>
        <button class="obd-button quiet" type="button" aria-label="下一页" :disabled="page >= pages || loading" @click="go(page + 1)"><ChevronRight class="ob-action-icon" aria-hidden="true"/></button>
      </div>
    </div>
    <PropertyDialog v-if="active" :open="detailOpen" :title="audit ? '审计日志详情' : '渲染日志详情'" @close="detailOpen = false" @closed="clearDetail">
      <template v-if="selected">
        <h3>{{ selected.name }}</h3>
        <p class="ledger-meta">#{{ selected.row.id }} · {{ selected.stamp }} · {{ selected.source }} · {{ selected.ip }} · {{ selected.meta }}<template v-if="detail"> · {{ number(detailTokens) }} tokens · {{ detail.ms ?? '—' }} ms</template></p>
        <pre v-if="audit">{{ JSON.stringify(selected.row.detail ?? {}, null, 2) }}</pre>
        <template v-else-if="detail">
          <div class="filters" role="group" aria-label="渲染内容">
            <button type="button" :aria-pressed="!showInput" @click="showInput = false">组装输出</button>
            <button type="button" :aria-pressed="showInput" @click="showInput = true">输入参数</button>
          </div>
          <pre :key="showInput">{{ showInput ? prettyParams(detail.params_json) : detail.output || '(此条日志无输出)' }}</pre>
        </template>
        <p v-else-if="detailError" class="detail-error" role="alert">{{ detailError }}</p>
        <p v-else role="status">正在读取完整日志…</p>
      </template>
    </PropertyDialog>
  </AdminPage>
</template>

<style scoped>
.ledger-stats { display: grid; grid-template-columns: repeat(4, minmax(0,1fr)); padding-block: 12px; font-variant-numeric: tabular-nums; }
.ledger-stats div { padding-inline: 15px; }
.ledger-stats div + div { border-left: 1px solid var(--ob-border); }
.ledger-stats dt, .ledger-row time, .ledger-row small, .flag, .pager, .ledger-meta { color: var(--ob-text-subtle); font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); }
.ledger-stats dd { padding-top: 3px; font-size: var(--ob-size-section); font-weight: var(--ob-weight-title); }
.filters { display: flex; align-items: center; gap: 4px; margin-block: 14px; }
.filters button { padding: 4px 13px; min-height: 32px; border-radius: 6px; color: var(--ob-text-subtle); font-size: var(--ob-size-control); line-height: var(--ob-line-control); }
.filters button:hover { background: var(--ob-hover); }
.filters button[aria-pressed=true] { color: var(--ob-text); background: var(--ob-chat-selected); font-weight: var(--ob-weight-title); }
.ledger-search { display: flex; gap: 10px; margin-bottom: 15px; }
.ledger-search label { position: relative; display: flex; align-items: center; min-width: 0; flex: 1; }
.ledger-search svg { position: absolute; left: 10px; color: var(--ob-text-muted); pointer-events: none; }
.ledger-search input { padding-left: 33px; background: var(--ob-surface-raised); border-color: var(--ob-border); }
.ledger-search select { width: min(40%, 230px); text-overflow: ellipsis; }
.ledger-rows { padding-inline: 15px; }
.ledger-row { display: grid; grid-template-columns: 139px minmax(0,1fr) auto 15px; grid-template-rows: auto auto; gap: 2px 12px; width: 100%; padding-block: 10px; align-items: center; text-align: left; font-size: var(--ob-size-body); line-height: var(--ob-line-control); }
.ledger-row + .ledger-row { border-top: 1px solid var(--ob-border-soft); }
.ledger-row:hover { background: var(--ob-hover); }
.ledger-row time { grid-row: 1 / 3; font-variant-numeric: tabular-nums; }
.ledger-row small { grid-column: 2; }
.flag { grid-area: 1 / 3 / 3; padding: 1px 6px; border-radius: 5px; background: var(--ob-surface-soft); white-space: nowrap; }
.ledger-row svg { grid-area: 1 / 4 / 3; color: var(--ob-text-muted); }
.pager, .pager > div { display: flex; align-items: center; gap: 6px; }
.pager { margin-top: 12px; flex-wrap: wrap; font-variant-numeric: tabular-nums; }
.pager > div { margin-left: auto; }
.pager select { width: auto; font-size: var(--ob-size-caption); padding-inline: 6px; }
h3 { font-size: var(--ob-size-body); font-weight: var(--ob-weight-title); }
.ledger-meta { margin-block: 6px 12px; }
pre { font-size: var(--ob-size-control); line-height: var(--ob-line-control); padding: 12px; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--ob-surface-soft); border-radius: 7px; user-select: text; }
.detail-error { color: var(--ob-danger); }
@container admin-content (max-width: 560px) {
  .ledger-stats div { padding-inline: 8px; }
  .ledger-rows { padding-inline: 11px; }
  .ledger-row { grid-template-columns: 80px minmax(0,1fr) auto 15px; column-gap: 8px; }
  .filters button { min-height: 36px; }
}
@container admin-content (max-width: 435px) {
  .ledger-stats div { padding-inline: 6px; }
  .ledger-stats dd { font-size: var(--ob-size-body); }
  .ledger-search { flex-direction: column; gap: 7px; }
  .ledger-search select { width: 100%; }
  .ledger-row { grid-template-columns: minmax(0,1fr) auto; }
  .ledger-row .subject { grid-area: 1 / 1; }
  .ledger-row time { grid-area: 2 / 1 / auto / -1; }
  .ledger-row small { grid-area: 3 / 1 / auto / -1; }
  .ledger-row .flag { grid-area: 1 / 2; }
  .ledger-row svg { display: none; }
  .pager, .pager > div { gap: 2px; }
}
@container admin-content (max-width: 338px) {
  .ledger-stats { grid-template-columns: repeat(2, minmax(0,1fr)); gap: 9px 0; }
  .ledger-stats div { padding-inline: 10px; }
  .ledger-stats div:nth-child(3) { border: none; }
}
@media (pointer: coarse) {
  .filters button, .obd-field { min-height: 40px; }
}
</style>
