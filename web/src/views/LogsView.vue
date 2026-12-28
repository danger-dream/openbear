<script setup>
import { RefreshCw } from "@lucide/vue";
import zhCn from "element-plus/es/locale/lang/zh-cn";
import MobileAdminSummary from "../components/MobileAdminSummary.vue";
import { computed, onMounted, ref } from "vue";
import { encode } from "gpt-tokenizer";
import { Api, apiError } from "../api";
import { ElMessage } from "element-plus";

import Logbook from './desktopAdmin/Logbook.vue';

const props = defineProps({desktopSettings: {type: Boolean, default: false}});
const logs = ref([]);
const todayLogs = ref([]);
const auditLogs = ref([]);
const total = ref(0);
const page = ref(1);
const pageSize = ref(20);
const loading = ref(false);
const detail = ref(null);
const drawerOpen = ref(false);
const detailTab = ref("output");
const activeTab = ref("render");

function tokenCount(text) {
  if (!text) return 0;
  try { return encode(text).length; } catch { return Math.ceil(String(text).length / 2); }
}
function formatNum(n) { return Number(n || 0).toLocaleString(); }
function fmtTime(ts) { return ts ? new Date(Number(ts) * 1000).toLocaleString("zh-CN", { hour12: false }) : "—"; }
function isToday(ts) {
  if (!ts) return false;
  const d = new Date(Number(ts) * 1000);
  const now = new Date();
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}
function summarizeToday(items) {
  const rows = items.filter((r) => isToday(r.ts));
  const count = rows.length;
  const chars = rows.reduce((s, r) => s + Number(r.output_len || 0), 0);
  const avgMs = count ? Math.round(rows.reduce((s, r) => s + Number(r.ms || 0), 0) / count) : 0;
  return { count, chars, avgMs };
}
const todayStats = computed(() => summarizeToday(todayLogs.value));

async function load() {
  loading.value = true;
  try {
    const [list, stats, audit] = await Promise.all([
      Api.renderLogs({ page: page.value, pageSize: pageSize.value }),
      Api.renderLogs({ page: 1, pageSize: 200 }),
      Api.auditLogs({ page: 1, pageSize: 100 }),
    ]);
    logs.value = list.items || [];
    total.value = list.total || 0;
    todayLogs.value = stats.items || [];
    auditLogs.value = audit.items || [];
  } catch (error) {
    ElMessage.error(apiError(error));
  } finally { loading.value = false; }
}
if (!props.desktopSettings) onMounted(load);

async function viewDetail(row) {
  try {
    const data = await Api.renderLog(row.id);
    if (data?.ok === false) throw new Error(data.error || "日志不存在");
    detail.value = data.item || data;
    detailTab.value = "output";
    drawerOpen.value = true;
  } catch (error) { ElMessage.error(apiError(error)); }
}
function onPageChange(p) { page.value = p; load(); }
function onSizeChange(s) { pageSize.value = s; page.value = 1; load(); }
function prettyParams(s) { try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s; } }
function prettyJson(value) { try { return JSON.stringify(value, null, 2); } catch { return String(value || ""); } }
</script>

<template>
  <Logbook v-if="desktopSettings" class="settings-ui" :summarize="summarizeToday" :token-count="tokenCount" :pretty-params="prettyParams"/>
  <div v-else class="admin-page logs-page settings-ui h-full flex flex-col">
    <header class="settings-page-header h-14 shrink-0 flex items-center justify-between px-6 border-b border-macborder bg-ob-surface/70 backdrop-blur">
      <div class="admin-heading flex items-center gap-2">
        <h1 class="text-base font-semibold">系统日志</h1>
        <span class="text-xs text-macsub">提示词渲染记录 + Web 审计日志</span>
      </div>
      <MobileAdminSummary :items="[{ label: '今日组装', value: todayStats.count }, { label: '今日字符', value: formatNum(todayStats.chars) }, { label: '平均耗时', value: todayStats.avgMs + 'ms' }, { label: '日志总数', value: formatNum(total) }]">今日 {{ todayStats.count }} · 平均 {{ todayStats.avgMs }}ms · 共 {{ formatNum(total) }}</MobileAdminSummary>
      <el-button :icon="RefreshCw" @click="load" round :loading="loading">刷新</el-button>
    </header>

    <div class="admin-desktop-only admin-stats grid grid-cols-4 gap-3 px-6 pt-5 shrink-0">
      <div class="mac-panel px-4 py-3"><div class="text-xs text-macsub">今日组装</div><div class="text-lg font-semibold">{{ formatNum(todayStats.count) }}</div></div>
      <div class="mac-panel px-4 py-3"><div class="text-xs text-macsub">今日字符</div><div class="text-lg font-semibold">{{ formatNum(todayStats.chars) }}</div></div>
      <div class="mac-panel px-4 py-3"><div class="text-xs text-macsub">平均耗时</div><div class="text-lg font-semibold">{{ todayStats.avgMs }}ms</div></div>
      <div class="mac-panel px-4 py-3"><div class="text-xs text-macsub">日志总数</div><div class="text-lg font-semibold">{{ formatNum(total) }}</div></div>
    </div>

    <div class="logs-tabs px-6 pt-2 shrink-0">
      <el-tabs v-model="activeTab" class="mac-logs-tabs">
        <el-tab-pane label="渲染日志" name="render" />
        <el-tab-pane label="审计日志" name="audit" />
      </el-tabs>
    </div>

    <div class="admin-list flex-1 min-h-0 overflow-y-auto px-6 pt-3 pb-6">
      <template v-if="activeTab === 'render'">
        <div class="admin-mobile-only log-cards" v-loading="loading">
          <el-empty v-if="!logs.length" description="暂无渲染日志" />
          <button v-for="row in logs" :key="row.id" type="button" class="log-card mac-panel" @click="viewDetail(row)">
            <span class="log-card-heading"><strong>{{ row.template_name || '未命名模板' }}</strong><span class="text-macblue">详情<svg class="ob-action-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg></span></span>
            <span class="text-macsub">{{ fmtTime(row.ts) }}</span>
            <span class="log-card-meta"><span>来源 {{ row.source || '—' }}</span><span>IP {{ row.client_ip || '—' }}</span><span>{{ formatNum(row.output_len) }} 字符</span><span>{{ row.ms }}ms</span></span>
            <code class="line-clamp-2 text-macsub">{{ row.params_json?.slice(0, 140) }}</code>
          </button>
        </div>
        <el-config-provider :locale="zhCn">
          <el-table :data="logs" size="small" stripe class="admin-desktop-only mac-shadow rounded-xl overflow-hidden" @row-click="viewDetail" v-loading="loading">
            <el-table-column label="时间" width="170"><template #default="{ row }">{{ fmtTime(row.ts) }}</template></el-table-column>
            <el-table-column prop="source" label="来源" width="120" show-overflow-tooltip />
            <el-table-column prop="client_ip" label="调用 IP" width="130" show-overflow-tooltip />
            <el-table-column prop="template_name" label="模板" width="180" show-overflow-tooltip />
            <el-table-column prop="output_len" label="输出字符" width="100"><template #default="{ row }">{{ formatNum(row.output_len) }}</template></el-table-column>
            <el-table-column prop="ms" label="耗时 (ms)" width="90" />
            <el-table-column prop="params_json" label="参数摘要" show-overflow-tooltip><template #default="{ row }"><span class="text-xs text-macsub font-mono">{{ row.params_json?.slice(0, 140) }}</span></template></el-table-column>
            <el-table-column label="" width="70"><template #default="{ row }"><el-button size="small" text type="primary" @click.stop="viewDetail(row)">详情</el-button></template></el-table-column>
          </el-table>
          <div class="admin-desktop-only mt-4 flex justify-end">
            <el-pagination background layout="total, sizes, prev, pager, next, jumper" :total="total" :current-page="page" :page-size="pageSize" :page-sizes="[10, 20, 50, 100]" @current-change="onPageChange" @size-change="onSizeChange" />
          </div>
          <div class="admin-mobile-only log-pagination">
            <div class="log-page-size"><span>共 {{ formatNum(total) }} 条</span><select :value="pageSize" aria-label="每页日志数量" @change="onSizeChange(Number($event.target.value))"><option v-for="size in [10, 20, 50, 100]" :key="size" :value="size">{{ size }} 条 / 页</option></select></div>
            <el-pagination layout="prev, pager, next" :pager-count="5" :total="total" :current-page="page" :page-size="pageSize" @current-change="onPageChange" />
          </div>
        </el-config-provider>
      </template>

      <template v-else>
        <div class="admin-mobile-only log-cards" v-loading="loading">
          <el-empty v-if="!auditLogs.length" description="暂无审计日志" />
          <details v-for="row in auditLogs" :key="row.id" class="log-card mac-panel">
            <summary><strong>{{ row.kind || '审计记录' }}</strong><span class="text-macsub">{{ fmtTime(row.created_at) }}</span><span class="log-disclosure text-macblue"><span>展开详情</span><span>收起详情</span></span></summary>
            <div class="log-card-meta"><span>来源 {{ row.actor || '—' }}</span><span>会话 {{ row.chat_id || '—' }}</span><span>IP {{ row.ip || '—' }}</span></div>
            <pre>{{ prettyJson(row.detail || {}) }}</pre>
          </details>
        </div>
        <el-table empty-text="暂无审计日志" :data="auditLogs" size="small" stripe class="admin-desktop-only mac-shadow rounded-xl overflow-hidden" v-loading="loading">
          <el-table-column label="时间" width="170"><template #default="{ row }">{{ fmtTime(row.created_at) }}</template></el-table-column>
          <el-table-column prop="kind" label="动作" min-width="220" show-overflow-tooltip />
          <el-table-column prop="actor" label="来源" width="90" />
          <el-table-column prop="chat_id" label="会话" width="130" />
          <el-table-column prop="ip" label="IP" width="130" show-overflow-tooltip />
          <el-table-column label="详情" min-width="360" show-overflow-tooltip><template #default="{ row }"><code>{{ prettyJson(row.detail || {}) }}</code></template></el-table-column>
        </el-table>
      </template>
    </div>

    <el-drawer append-to-body class="settings-ui admin-drawer logs-drawer" v-model="drawerOpen" title="系统日志详情" size="60%">
      <div v-if="detail" class="h-full flex flex-col">
        <div class="flex gap-x-4 gap-y-1 text-xs text-macsub mb-3 flex-wrap">
          <span>#{{ detail.id }}</span>
          <span>{{ fmtTime(detail.ts) }}</span>
          <span>来源: {{ detail.source || '—' }}</span>
          <span>IP: {{ detail.client_ip || '—' }}</span>
          <span>模板: {{ detail.template_name || '—' }}</span>
          <span>输出: {{ formatNum(detail.output_len) }} 字符</span>
          <span>{{ formatNum(tokenCount(detail.output || '')) }} tokens</span>
          <span>耗时: {{ detail.ms }}ms</span>
        </div>
        <el-tabs v-model="detailTab" class="flex-1 min-h-0 flex flex-col mac-detail-tabs">
          <el-tab-pane label="组装输出 (完整提示词)" name="output" class="h-full">
            <pre class="h-full overflow-auto m-0 p-3 text-xs leading-relaxed whitespace-pre-wrap break-words font-mono bg-ob-soft rounded-lg">{{ detail.output || '(此条日志无输出)' }}</pre>
          </el-tab-pane>
          <el-tab-pane label="输入参数" name="params" class="h-full">
            <pre class="h-full overflow-auto m-0 p-3 text-xs leading-relaxed whitespace-pre-wrap break-words font-mono bg-ob-soft rounded-lg">{{ prettyParams(detail.params_json) }}</pre>
          </el-tab-pane>
        </el-tabs>
      </div>
    </el-drawer>
  </div>
</template>

<style>
.logs-drawer .mac-detail-tabs .el-tabs__content { flex: 1; min-height: 0; }
.logs-drawer .mac-detail-tabs .el-tab-pane { height: 100%; }
.logs-page .mac-logs-tabs .el-tabs__header { margin-bottom: 0; }
.logs-page .log-card[open] .log-disclosure > span:first-child,
.logs-page .log-card:not([open]) .log-disclosure > span:last-child { display: none; }
.logs-page .log-card summary strong { overflow-wrap: anywhere; }
.logs-page .log-card pre { padding: 12px; border-radius: 10px; background: var(--ob-surface-soft); }
</style>
