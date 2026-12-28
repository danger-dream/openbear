<script setup>
import { ArrowRight, ArrowRightLeft, ChevronDown, ClipboardPaste, Copy, GripVertical, Plus, RefreshCw, Search, SquarePen, Trash2, X, Zap } from "@lucide/vue";
import { computed, h, markRaw, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, reactive, ref, watch } from "vue";
import DesktopChannels from './desktopChannels/DesktopChannels.vue';
import DesktopModelFields from './desktopChannels/ModelFields.vue';
import { priceTable, readChannelGroups } from './desktopChannels/channelData.js';
import draggable from "vuedraggable";
import { ElMessage, ElMessageBox } from "element-plus";
import { Api, apiError } from "../api";
import { userStorage } from '../sessionBoundary.js';
import { copyTextToClipboard } from "../utils/clipboard.js";
import { mobileSelectOptions } from "../mobileSelect.js";
import { scrollModelListAbove } from "../components/modelDragAutoScroll.js";
import { usePageSubject } from "../assistant/pageRegistry.js";
import { useResourceChanges } from "../assistant/resourceChanges.js";

const props = defineProps({ desktopSettings: { type: Boolean, default: false } });
const desktopHost = ref(null);
const desktopWorkspace = ref(null);
const desktopFields = ref(null);
const desktopActive = ref(true);
const desktopFast = reactive({ body: '', headers: '' });
const desktopError = ref("");
const desktopActionPending = ref(false);
const desktopProbe = reactive({ visible: false, running: false, total: 0, results: [] });
let desktopRead = 0;
let disposed = false;
const loading = ref(false);
const detailLoading = ref(false);
const providers = ref([]);
const overview = ref({ stats: {} });
const primaryModel = ref("");
const selectedName = ref("");
const detail = ref(null);
const providerDialog = ref(false);
const providerMode = ref("create");
const modelDialog = ref(false);
const modelMode = ref("create");
const providerSaving = ref(false);
const modelSaving = ref(false);
const fetchingModels = ref(false);
const testing = reactive({});
const defaultThinkingUpdating = reactive({});
const channelTestPollers = new Map();
const testDialog = ref(false);
const testTitle = ref("");
const testResults = ref([]);
const copiedModelMetadata = ref(null);
const copiedModelMetadataSource = ref("");
const modelsDev = ref({ available: false, refreshing: false });
const modelsDevProviders = ref([]);
const modelsDevModels = ref([]);
const modelsDevLoading = ref(false);
const modelsDevRefreshing = ref(false);
const modelsDevSyncing = ref(false);
const modelsDevMatchesLoading = ref(false);
const modelsDevMatchItems = ref([]);
const modelsDevSourceMode = ref("same-id");
const batchModelsDevDialog = ref(false);
const batchModelsDevItems = ref([]);
const batchPage = ref(0);
const batchPageSize = 30;
const batchPageCount = computed(() => Math.ceil(batchModelsDevItems.value.length / batchPageSize));
const desktopBatchPage = computed(() => batchModelsDevItems.value.slice(batchPage.value * batchPageSize, (batchPage.value + 1) * batchPageSize));
const batchModelsDevPreview = ref({ items: [] });
const batchModelsDevLoading = ref(false);
const batchModelsDevPreviewing = ref(false);
const batchModelsDevSyncing = ref(false);
let batchModelsDevPreviewRequest = 0;

// 渠道弹窗：模型勾选清单与主力切换守护
const providerModelItems = ref([]);
const providerModelSearch = ref("");
const providerTextMode = ref(false);
const providerFetchHint = ref("");
const providerNewPrimary = ref("");

// 单模型弹窗：实时匹配与全目录搜索
const modelCatalogQuery = ref("");
const modelCatalogResults = ref([]);
const modelCatalogSearching = ref(false);
const modelCatalogDropdownOpen = ref(false);
const modelMatchLoading = ref(false);
const modelMatchSuggestion = ref(null);
const modelSelectedSource = ref(null);
const desktopCatalogOffline = computed(() => props.desktopSettings && !modelsDev.value?.available);
let modelIdMatchTimer = 0;
let modelCatalogSearchTimer = 0;
let modelIdMatchSeq = 0;
let modelCatalogSearchSeq = 0;

// 批量同步弹窗：行内全目录搜索
const batchRowSearchResults = reactive({});
const batchRowSearching = reactive({});
const batchRowSearchTimers = new Map();
let batchRowSearchSeq = 0;
const THINKING_SUFFIX_RE = /-(minimal|low|medium|med|high|xhigh|max|thinking|reasoning|think)$/i;

// Presentation state only: desktop keeps all existing panels visible.
const channelToolsOpen = ref(false);
const channelOverviewOpen = ref(false);
const providerDetailsOpen = ref(false);
const modelSectionOpen = reactive({});
function modelSectionId(row, section) {
  return `channel-model-${section}-${encodeURIComponent(row.fullname || `${selectedName.value}/${row.id}`)}`;
}
const modelSearchQuery = ref("");
const modelSearchInput = ref(null);
const channelDetailStack = ref(null);
const modelSearchMode = ref(false);
let searchViewportTimer = 0;
let modelSearchNormalHeight = 0;
let modelSearchMinimumHeight = 0;
let modelSearchViewportShrunk = false;
let modelSearchScroll = {stack: 0, list: 0};
function modelSearchViewportHeight() {
  return window.visualViewport?.height || window.innerHeight;
}
function beginModelSearch(normalHeight = modelSearchViewportHeight()) {
  if (!window.matchMedia('(max-width: 760px)').matches ||
      Math.abs((window.visualViewport?.scale || 1) - 1) > .01 || modelSearchMode.value) return;
  modelSearchScroll = {stack: channelDetailStack.value?.scrollTop || 0, list: modelScrollList.value?.$el?.scrollTop || 0};
  modelSearchNormalHeight = normalHeight;
  modelSearchMinimumHeight = modelSearchViewportHeight();
  modelSearchViewportShrunk = modelSearchMinimumHeight < normalHeight - 80;
  modelSearchMode.value = true;
  // Leave the input mounted and focused. Only the surrounding presentation
  // changes; channel details, queries and user-expanded sections stay intact.
}
function restoreModelSearchLayout() {
  if (!modelSearchMode.value) return;
  const saved = modelSearchScroll;
  modelSearchMode.value = false;
  modelSearchViewportShrunk = false;
  nextTick(() => {
    if (modelSearchMode.value) return;
    if (channelDetailStack.value) channelDetailStack.value.scrollTop = saved.stack;
    if (modelScrollList.value?.$el) modelScrollList.value.$el.scrollTop = saved.list;
  });
}
function finishModelSearch() {
  modelSearchInput.value?.blur?.();
  restoreModelSearchLayout();
}
function syncModelSearchViewport() {
  searchViewportTimer = 0;
  if (!window.matchMedia('(max-width: 760px)').matches) {
    restoreModelSearchLayout();
    return;
  }
  if (Math.abs((window.visualViewport?.scale || 1) - 1) > .01) return;
  const height = modelSearchViewportHeight();
  if (!modelSearchMode.value) {
    // Back can dismiss Android's keyboard without blurring the input. A later
    // tap can summon it again without another focus event.
    if (document.activeElement === modelSearchInput.value && modelSearchNormalHeight && height < modelSearchNormalHeight - 80) {
      beginModelSearch(modelSearchNormalHeight);
    } else modelSearchNormalHeight = height;
    return;
  }
  modelSearchMinimumHeight = Math.min(modelSearchMinimumHeight, height);
  if (height < modelSearchNormalHeight - 80) modelSearchViewportShrunk = true;
  // Wait for a real height recovery, not blur (which precedes button clicks),
  // and ignore small address-bar changes. No outer scrollTop correction.
  if (modelSearchViewportShrunk && height > modelSearchMinimumHeight + 80) {
    modelSearchNormalHeight = height;
    restoreModelSearchLayout();
  }
}
function scheduleModelSearchViewport() {
  if (searchViewportTimer) window.clearTimeout(searchViewportTimer);
  searchViewportTimer = window.setTimeout(syncModelSearchViewport, 120);
}
const modelScrollList = ref(null);
let stopModelScroll = () => {};
function startModelScroll() {
  stopModelScroll();
  stopModelScroll = scrollModelListAbove(modelScrollList.value?.$el);
}
function finishModelScroll() {
  stopModelScroll();
  stopModelScroll = () => {};
}
function scrollModelsWithinStack(_x, _y, _event, _touch, container) {
  // Reach the short-screen stack, never the settings page/window behind it.
  // Sortable supplies the actual scroll layer as its fifth argument.
  if (container && (container === modelScrollList.value?.$el || container === channelDetailStack.value)) return 'continue';
}
const filteredModels = computed(() => {
  const list = selectedProvider.value?.models || [];
  const q = String(modelSearchQuery.value || "").trim().toLowerCase();
  if (!q) return list;
  return list.filter((m) => {
    const id = String(m?.id || "").toLowerCase();
    const name = String(m?.name || "").toLowerCase();
    return id.includes(q) || name.includes(q);
  });
});



function overviewTokenMetric(target) {
  const stats = target?.stats || {};
  const totals = tokenTotals(stats);
  return {
    total: fmtCompact(totals.input + totals.output),
    input: fmtCompact(totals.input),
    output: fmtCompact(totals.output),
    cache: fmtCompact(totals.cache),
    pct: totals.pct,
  };
}

const MODEL_METADATA_CLIPBOARD_KEY = "openbear:model-metadata:v1";

const providerForm = reactive({ name: "", baseUrl: "", apiKey: "", protocol: "chat", enabled: true, modelsText: "", modelsDevProviderId: "" });
const modelForm = reactive({
  id: "",
  oldId: "",
  name: "",
  capText: true,
  capImage: false,
  otherInputs: [],
  reasoning: false,
  reasoningOptions: [],
  thinkingLevels: "",
  defaultThinkingLevel: "",
  supportsFast: false,
  fastCost: {},
  fastRequest: null,
  rolloverTriggerTokens: 0,
  contextWindow: 128000,
  maxTokens: 8192,
  modelsDevProviderId: "",
  modelsDevModelId: "",
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tiers: [] },
});

const selectedProvider = computed(() => detail.value?.provider || null);
usePageSubject(() => [
  ...(modelDialog.value ? [{kind: modelMode.value === "create" ? "model-draft" : "model", id: modelMode.value === "create" ? "" : `${selectedName.value}/${modelForm.oldId || modelForm.id}`,
    label: modelMode.value === "create" ? `添加模型到 ${selectedName.value}` : (modelForm.name || modelForm.id), role: modelMode.value === "create" ? "添加模型对话框" : "编辑模型对话框",
    details: {provider: selectedName.value, id: modelForm.id, contextWindow: modelForm.contextWindow, maxTokens: modelForm.maxTokens}}] : []),
  ...(selectedProvider.value ? [{kind: "provider", id: selectedName.value, label: selectedName.value, role: "当前渠道",
    details: {protocol: selectedProvider.value.protocol, models: (selectedProvider.value.models || []).map((m) => m.id).slice(0, 60), primary: primaryModel.value}}] : []),
]);
useResourceChanges(["model"], () => loadList(selectedName.value), {keys: (detail) => [`model:${detail.id}`]});
const totalModels = computed(() => providers.value.reduce((sum, p) => sum + Number(p.modelCount || 0), 0));
const overviewStats = computed(() => overview.value?.stats || {});
const overviewCards = computed(() => {
  const stats = overviewStats.value;
  const calls = Number(stats.calls || 0);
  return [
    { label: "模型数量", value: fmtNum(totalModels.value), sub: "已配置" },
    buildTokenMetric(stats),
    { label: "成功率", value: successRate(stats), sub: `${fmtNum(calls)} 次调用` },
    { label: "TPS", value: fmtTps(stats.avg_tps), sub: `峰值 ${fmtTps(stats.peak_tps)}` },
    { label: "总花费", value: fmtMoney(stats.cost_usd), sub: "累计" },
  ];
});
const modelThinkingLevelOptions = computed(() => modelForm.reasoning ? parseThinkingLevelsText(modelForm.thinkingLevels) : []);
const modelSourceMatch = computed(() => {
  const id = String(modelForm.id || "").trim();
  return modelsDevMatchItems.value.find((item) => item?.modelId === id) || null;
});
const modelSourceCandidates = computed(() => {
  const candidates = modelSourceMatch.value?.candidates;
  return Array.isArray(candidates) ? candidates : [];
});
const modelDefaultSourceCandidate = computed(() => defaultSourceCandidate(
  modelSourceCandidates.value,
  modelSourceMatch.value?.defaultProviderId,
));
const batchModelsDevSelectedCount = computed(() => batchModelsDevItems.value.filter((item) => (!props.desktopSettings || item.checked) && batchSourceFor(item)).length);
const batchModelsDevUnresolvedCount = computed(() => batchModelsDevItems.value.filter((item) => !batchSourceFor(item)).length);
const unboundModels = computed(() => (selectedProvider.value?.models || []).filter((m) => !m?.modelsDev?.bound));
function isPlaceholderDefaultModel(row) {
  if (!row || row.modelsDev?.bound) return false;
  const ctx = Number(row.contextWindow || 128000);
  const maxOut = Number(row.maxTokens || 8192);
  const cost = row.cost || {};
  const hasCost = ["input", "output", "cacheRead", "cacheWrite"].some((k) => Number(cost[k] || 0) > 0);
  return ctx === 128000 && maxOut === 8192 && !row.reasoning && !hasCost;
}
const placeholderDefaultModels = computed(() => (selectedProvider.value?.models || []).filter((m) => isPlaceholderDefaultModel(m)));
const providerCheckedItems = computed(() => providerModelItems.value.filter((item) => item.checked));
const providerVisibleModelItems = computed(() => {
  const q = String(providerModelSearch.value || "").trim().toLowerCase();
  if (!q) return providerModelItems.value;
  return providerModelItems.value.filter((item) => (
    String(item.id || "").toLowerCase().includes(q)
    || String(item.name || "").toLowerCase().includes(q)
  ));
});
const providerAutoMatchCount = computed(() => providerCheckedItems.value.filter((item) => !item.existing && (item.upstreamMetadata || item.match?.source)).length);
const providerCurrentPrimaryId = computed(() => {
  if (providerMode.value !== "edit" || !selectedName.value) return "";
  const prefix = `${selectedName.value}/`;
  return primaryModel.value.startsWith(prefix) ? primaryModel.value.slice(prefix.length) : "";
});
function parseModelsTextLocal(text) {
  const rows = [];
  let id = "", label = "", inLabel = false;
  for (const token of `${text || ""}\n`.match(/\\[\\:,;]|[\s\S]/g)) {
    if (/^[,;\n]$/.test(token)) {
      if (id.trim()) rows.push({id: id.trim(), name: label.trim() || id.trim()});
      id = label = "";
      inLabel = false;
    } else if (token === ":" && !inLabel) inLabel = true;
    else if (inLabel) label += token.at(-1);
    else id += token.at(-1);
  }
  return rows;
}
function modelsTextFromFetched(rows = []) {
  const escape = value => String(value).replace(/[\\:,;]/g, "\\$&").replace(/[\r\n]+/g, " ");
  return rows.map(m => `${escape(m.id)}:${escape(m.name || m.id)}`).join("\n");
}
const providerActiveModelsForPrimary = computed(() => {
  if (!providerForm.enabled) return [];
  if (providerTextMode.value) return parseModelsTextLocal(providerForm.modelsText);
  return providerCheckedItems.value.map((item) => ({ id: item.id, name: item.name || item.id }));
});
const providerPrimaryMissing = computed(() => {
  const oldId = providerCurrentPrimaryId.value;
  if (!oldId) return false;
  if (!providerForm.enabled) return true;
  return !providerActiveModelsForPrimary.value.some((item) => item.id === oldId);
});
const providerPrimaryFallbackOptions = computed(() => {
  const targetName = String(providerForm.name || selectedName.value || "").trim() || selectedName.value;
  const opts = [];
  if (providerForm.enabled) {
    for (const item of providerActiveModelsForPrimary.value) {
      opts.push({
        value: `${targetName}/${item.id}`,
        label: `${targetName}/${item.id}${item.name && item.name !== item.id ? ` (${item.name})` : ""}`,
      });
    }
  }
  for (const p of providers.value) {
    if (!p?.enabled || p.name === selectedName.value) continue;
    for (const m of (p.models || [])) {
      opts.push({
        value: `${p.name}/${m.id}`,
        label: `${p.name}/${m.id}（其他渠道）`,
      });
    }
  }
  return opts;
});
function ensureProviderNewPrimary() {
  if (!providerPrimaryMissing.value) {
    providerNewPrimary.value = "";
    return;
  }
  const opts = providerPrimaryFallbackOptions.value;
  if (opts.some((o) => o.value === providerNewPrimary.value)) return;
  const baseId = providerCurrentPrimaryId.value.toLowerCase().replace(THINKING_SUFFIX_RE, "");
  const targetPrefix = `${String(providerForm.name || selectedName.value || "").trim().toLowerCase()}/`;
  const best = opts.find((o) => o.value.toLowerCase() === `${targetPrefix}${baseId}`)
    || opts.find((o) => o.value.toLowerCase().endsWith(`/${baseId}`))
    || opts[0];
  providerNewPrimary.value = best ? best.value : "";
}
const modelsDevStatusText = computed(() => {
  if (modelsDevRefreshing.value || modelsDev.value?.refreshing) return "刷新中";
  if (modelsDev.value?.available) return "已缓存";
  return "等待目录";
});

function items(data) { return Array.isArray(data?.providers) ? data.providers : []; }
function listedProviderDetail(name) {
  const provider = providers.value.find((item) => item?.name === name);
  if (!provider || !Array.isArray(provider.models)) return null;
  return { ok: true, provider, primaryModel: primaryModel.value, modelsDev: modelsDev.value };
}


function okOrThrow(data) { if (data?.ok === false) throw new Error(data.error || "操作失败"); return data; }
function fmtMoney(value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n <= 0) return "$0";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function fmtNum(value) { return Number(value || 0).toLocaleString(); }
function fmtCompact(value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n < 1_000) return String(Math.round(n));

  const units = [
    { size: 1_000, suffix: "K" },
    { size: 1_000_000, suffix: "M" },
    { size: 1_000_000_000, suffix: "B" },
    { size: 1_000_000_000_000, suffix: "T" },
  ];
  const decimalsFor = (index, amount) => index === 0
    ? (amount >= 100 ? 0 : 1)
    : (amount >= 100 ? 0 : amount >= 10 ? 1 : 2);
  let unitIndex = units.findLastIndex((unit) => n >= unit.size);
  let scaled = n / units[unitIndex].size;
  let decimals = decimalsFor(unitIndex, scaled);

  if (Number(scaled.toFixed(decimals)) >= 1_000 && unitIndex < units.length - 1) {
    unitIndex += 1;
    scaled = n / units[unitIndex].size;
    decimals = decimalsFor(unitIndex, scaled);
  }
  return `${scaled.toFixed(decimals)}${units[unitIndex].suffix}`;
}
function fmtExactTokens(value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n <= 0) return "0";
  return Math.round(n).toLocaleString("en-US");
}
function tokenDisplay(label, value) {
  return {
    compact: fmtCompact(value),
    title: `${label}：${fmtExactTokens(value)}`,
  };
}
function buildTokenMetric(stats = {}) {
  const totals = tokenTotals(stats);
  return {
    kind: "tokens",
    label: "Tokens",
    total: tokenDisplay("总 Tokens", totals.input + totals.output),
    input: tokenDisplay("输入 Tokens", totals.input),
    output: tokenDisplay("输出 Tokens", totals.output),
    cache: tokenDisplay("缓存 Tokens", totals.cache),
    pct: totals.pct,
  };
}
function fmtTps(value) {
  const n = Number(value || 0);
  if (!n) return "—";
  const formatted = n >= 100 ? n.toFixed(0) : n.toFixed(1);
  return `${formatted} t/s`;
}
function protocolLabel(value) {
  return ({ chat: "OpenAI Chat", responses: "OpenAI Responses", anthropic: "Anthropic" })[value] || value || "—";
}
function successRate(stats = {}) {
  const ok = Number(stats.ok_count || 0);
  const fail = Number(stats.fail_count || 0);
  const total = ok + fail;
  return total ? `${(ok / total * 100).toFixed(1)}%` : "—";
}
function tokenTotals(stats = {}) {
  const input = Number(stats.input_tokens || 0) + Number(stats.cache_read_tokens || 0) + Number(stats.cache_write_tokens || 0);
  const output = Number(stats.output_tokens || 0);
  // 缓存仅计读缓存(命中)，写缓存计入完整 prompt 但不算命中，与 parrot 口径一致。
  const cache = Number(stats.cache_read_tokens || 0);
  const pct = input ? `${(cache / input * 100).toFixed(1)}%` : "—";
  return { input, output, cache, pct };
}
function providerMetrics(provider) {
  const stats = provider?.stats || {};
  return [
    buildTokenMetric(stats),
    { label: "成功率", value: successRate(stats), sub: `${fmtNum(stats.calls || 0)} 次调用` },
    { label: "TPS", value: fmtTps(stats.avg_tps), sub: `峰值 ${fmtTps(stats.peak_tps)}` },
    { label: "总花费", value: fmtMoney(stats.cost_usd), sub: "累计" },
  ];
}
function modelMetrics(model) {
  const stats = model?.stats || {};
  return [
    buildTokenMetric(stats),
    { label: "成功率", value: successRate(stats), sub: `${fmtNum(stats.calls || 0)} 次` },
    { label: "TPS", value: fmtTps(stats.avg_tps), sub: `峰值 ${fmtTps(stats.peak_tps)}` },
    { label: "花费", value: fmtMoney(stats.cost_usd), sub: "模型累计" },
  ];
}
function modelCost(model) {
  const c = model?.cost || {};
  return [
    { label: "输入", value: Number(c.input || 0) },
    { label: "输出", value: Number(c.output || 0) },
    { label: "缓存读", value: Number(c.cacheRead || 0) },
    { label: "缓存写", value: Number(c.cacheWrite || 0) },
  ];
}
function modelTiers(model) {
  const tiers = model?.cost?.tiers;
  return Array.isArray(tiers) ? tiers.slice().sort((a, b) => Number(a?.contextTokens || 0) - Number(b?.contextTokens || 0)) : [];
}
function tierRate(tier) {
  const parts = [];
  if (tier?.input !== undefined) parts.push(`入 $${Number(tier.input)}/1M`);
  if (tier?.output !== undefined) parts.push(`出 $${Number(tier.output)}/1M`);
  if (tier?.cacheRead !== undefined) parts.push(`读 $${Number(tier.cacheRead)}/1M`);
  if (tier?.cacheWrite !== undefined) parts.push(`写 $${Number(tier.cacheWrite)}/1M`);
  return parts.join(" · ");
}
const MODALITY_LABELS = { text: "文本", image: "图片", audio: "音频", video: "视频", pdf: "PDF" };
const THINKING_LEVEL_LABELS = { off: "关闭", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大" };
function fmtTokenValue(value, fallback = "未设置") {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? fmtCompact(n) : fallback;
}
function formatModalities(value) {
  if (!Array.isArray(value) || !value.length) return "未设置";
  return value.map((item) => MODALITY_LABELS[String(item || "").toLowerCase()] || String(item)).join("、");
}
function formatThinking(value) {
  if (!Array.isArray(value) || !value.length) return "无可选档位";
  return value.map((item) => THINKING_LEVEL_LABELS[String(item || "").toLowerCase()] || String(item)).join("、");
}
function thinkingLevelLabel(value) {
  const normalized = normalizeThinkingLevel(value);
  return THINKING_LEVEL_LABELS[normalized] || String(value || "");
}
function formatReasoning(metadata = {}) {
  const enabled = Boolean(metadata?.reasoning);
  if (!enabled) return "不支持";
  return `支持（${formatThinking(metadata?.thinkingLevels)}）`;
}
function formatRate(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `$${n}/1M` : "未设置";
}
function formatCost(value) {
  if (!value || typeof value !== "object") return "未设置";
  const labels = [["input", "输入"], ["output", "输出"], ["cacheRead", "缓存读"], ["cacheWrite", "缓存写"]];
  const base = labels
    .filter(([key]) => value[key] !== undefined)
    .map(([key, label]) => `${label} ${formatRate(value[key])}`);
  const tiers = Array.isArray(value.tiers) ? value.tiers : [];
  const tierText = tiers.map((tier) => {
    const rates = labels
      .filter(([key]) => tier?.[key] !== undefined)
      .map(([key, label]) => `${label} ${formatRate(tier[key])}`);
    return rates.length ? `超过 ${fmtTokenValue(tier?.contextTokens)}：${rates.join(" · ")}` : "";
  }).filter(Boolean);
  return [base.length ? base.join(" · ") : "基础费率未提供", ...tierText].join("；");
}
function formatFastRequest(request) {
  if (!request || typeof request !== "object") return "";
  const briefValue = (value) => {
    if (value === null) return "null";
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
    return "已设置";
  };
  const body = request.body && typeof request.body === "object" ? request.body : {};
  const headers = request.headers && typeof request.headers === "object" ? request.headers : {};
  const bodyItems = Object.entries(body).map(([key, value]) => `参数 ${key}=${briefValue(value)}`);
  const headerItems = Object.entries(headers).map(([key, value]) => `请求头 ${key}=${briefValue(value)}`);
  return [...bodyItems, ...headerItems].join(" · ");
}
function formatFastMode(metadata = {}) {
  if (!metadata?.supportsFast) return "不支持";
  const parts = ["支持"];
  const request = formatFastRequest(metadata?.fastRequest);
  const cost = formatCost(metadata?.fastCost);
  if (request) parts.push(request);
  if (cost !== "未设置") parts.push(cost);
  return parts.join("；");
}
function humanPreviewRows(preview = {}) {
  const current = preview?.current || {};
  const proposed = preview?.metadata || {};
  const changed = new Set((preview?.changes || []).map((item) => item?.field));
  const rows = [];
  if (["reasoning", "reasoningOptions", "thinkingLevels"].some((field) => changed.has(field))) {
    rows.push({ label: "推理与思考档位", current: formatReasoning(current), proposed: formatReasoning(proposed) });
  }
  if (["supportsFast", "fastCost", "fastRequest"].some((field) => changed.has(field))) {
    rows.push({ label: "Fast 模式", current: formatFastMode(current), proposed: formatFastMode(proposed) });
  }
  const formatters = {
    name: (value) => String(value || "未设置"),
    input: formatModalities,
    contextWindow: (value) => fmtTokenValue(value),
    maxTokens: (value) => fmtTokenValue(value),
    rolloverTriggerTokens: (value) => fmtTokenValue(value, "按全局比例"),
    cost: formatCost,
  };
  const labels = {
    name: "显示名称",
    input: "输入能力",
    contextWindow: "上下文窗口",
    maxTokens: "最大输出",
    rolloverTriggerTokens: "压缩触发 Token",
    cost: "费率与阶梯价",
  };
  for (const field of ["name", "input", "contextWindow", "maxTokens", "rolloverTriggerTokens", "cost"]) {
    if (!changed.has(field)) continue;
    rows.push({ label: labels[field], current: formatters[field](current[field]), proposed: formatters[field](proposed[field]) });
  }
  return rows;
}
function modelsDevPreviewNode(preview) {
  const source = preview?.source || {};
  const rows = humanPreviewRows(preview);
  const nodeRows = rows.length
    ? rows.map((item) => h("li", { class: "models-dev-preview-row" }, [
      h("strong", item.label),
      h("span", `${item.current} → ${item.proposed}`),
    ]))
    : [h("li", { class: "models-dev-preview-row" }, "公共字段与当前配置无差异；本次仅记录来源绑定。")];
  return h("div", { class: "models-dev-preview" }, [
    h("p", [h("strong", "来源 · "), `${source.providerId || ""} · ${source.name || source.modelId || ""}`]),
    h("ul", nodeRows),
    h("p", { class: "models-dev-preview-note" }, "首个价格阶梯会同步为压缩触发 Token；Fast 会同步来源给出的请求参数、请求头和有效费率，但不会自动开启当前会话的 Fast。不会修改上游模型 ID、Base URL、主力模型。"),
  ]);
}
function modelDisplayName(model) {
  const name = String(model?.name || "").trim();
  const id = String(model?.id || "").trim();
  return name || id;
}
function hasCustomModelName(model) {
  const name = String(model?.name || "").trim();
  const id = String(model?.id || "").trim();
  return Boolean(name && id && name !== id);
}
function modelFeatures(model) {
  const rows = [];
  if (Array.isArray(model?.input) && model.input.some((x) => String(x).toLowerCase() !== "text")) rows.push({ kind: "multimodal", label: "多模态" });
  if (model?.supportsFast) rows.push({ kind: "fast", label: "支持 Fast" });
  return rows;
}
function canPasteMetadataTo(row) {
  return Boolean(copiedModelMetadata.value && row?.fullname && copiedModelMetadataSource.value !== row.fullname);
}
function providerInitial(provider) {
  return String(provider?.name || "?").slice(0, 2).toUpperCase();
}
function providerTone(provider) {
  if (!provider?.enabled) return "is-disabled";
  if (provider?.primary) return "is-primary";
  return "is-enabled";
}
function normalizeThinkingLevel(raw) {
  const key = String(raw || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  const map = {
    off: "off", false: "off", disabled: "off", disable: "off", no: "off", 0: "off",
    min: "minimal", minimal: "minimal",
    low: "low", thinkhard: "low",
    mid: "medium", med: "medium", medium: "medium", thinkharder: "medium", harder: "medium",
    high: "high", ultra: "high", ultrathink: "high", thinkhardest: "high", highest: "high",
    xhigh: "xhigh", extrahigh: "xhigh",
    max: "max", maximum: "max", maxeffort: "max",
  };
  return map[key] || "";
}
function parseThinkingLevelsText(text) {
  const out = [];
  const seen = new Set();
  String(text || "").split(/[,;，；\n\r\t ]+/).forEach((part) => {
    const lv = normalizeThinkingLevel(part);
    if (lv && !seen.has(lv)) {
      seen.add(lv);
      out.push(lv);
    }
  });
  return out;
}
function syncThinkingLevelsFromText({ forceLast = false } = {}) {
  if (!modelForm.reasoning) {
    modelForm.thinkingLevels = "";
    modelForm.defaultThinkingLevel = "";
    return [];
  }
  const levels = parseThinkingLevelsText(modelForm.thinkingLevels);
  modelForm.thinkingLevels = levels.join(",");
  if (!levels.length) {
    modelForm.defaultThinkingLevel = "";
  } else if (forceLast || !levels.includes(modelForm.defaultThinkingLevel)) {
    modelForm.defaultThinkingLevel = levels[levels.length - 1];
  }
  return levels;
}
function onReasoningChanged() {
  if (!modelForm.reasoning) {
    modelForm.thinkingLevels = "";
    modelForm.defaultThinkingLevel = "";
  } else {
    syncThinkingLevelsFromText({ forceLast: true });
  }
}
function numericValue(label, value, { min = 0, integer = false } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`${label} 必须是数字`);
  if (n < min) throw new Error(`${label} 不能小于 ${min}`);
  if (integer && !Number.isInteger(n)) throw new Error(`${label} 必须是整数`);
  return n;
}
function validateModelForm() {
  if (!String(modelForm.id || "").trim()) throw new Error("模型 ID 不能为空");
  if (!modelForm.capText && !modelForm.capImage && !modelForm.otherInputs.length) throw new Error(props.desktopSettings ? '请至少选择一种输入能力' : '模型能力至少选择文本或图片之一');
  const contextWindow = numericValue("上下文窗口", modelForm.contextWindow, { min: 1, integer: true });
  const maxTokens = numericValue("最大输出", modelForm.maxTokens, { min: 1, integer: true });
  const rolloverTriggerTokens = numericValue("压缩触发 Token", modelForm.rolloverTriggerTokens, { min: 0, integer: true });
  const cost = props.desktopSettings ? priceTable(modelForm.cost, '标准费率') : {
    input: numericValue("输入费用", modelForm.cost.input, { min: 0 }),
    output: numericValue("输出费用", modelForm.cost.output, { min: 0 }),
    cacheRead: numericValue("缓存读费用", modelForm.cost.cacheRead, { min: 0 }),
    cacheWrite: numericValue("缓存写费用", modelForm.cost.cacheWrite, { min: 0 }),
    tiers: Array.isArray(modelForm.cost?.tiers) ? modelForm.cost.tiers.map((tier) => ({ ...tier })) : [],
  };
  const levels = modelForm.reasoning ? syncThinkingLevelsFromText({ forceLast: false }) : [];
  if (modelForm.reasoning && modelForm.defaultThinkingLevel && !levels.includes(modelForm.defaultThinkingLevel)) throw new Error("默认思考强度必须来自支持思考强度列表");
  return { contextWindow, maxTokens, rolloverTriggerTokens, cost, thinkingLevels: levels.join(","), defaultThinkingLevel: modelForm.reasoning ? (modelForm.defaultThinkingLevel || "") : "" };
}
function cloneCostTable(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const cloned = { ...value };
  if (Array.isArray(value.tiers)) cloned.tiers = value.tiers.map((tier) => ({ ...tier }));
  return cloned;
}
function cloneFastRequest(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) return null;
  let body = {};
  if (value.body && typeof value.body === "object" && !Array.isArray(value.body)) {
    try { body = JSON.parse(JSON.stringify(value.body)); } catch { body = {}; }
  }
  const headers = value.headers && typeof value.headers === "object" && !Array.isArray(value.headers)
    ? { ...value.headers }
    : {};
  return { body, headers };
}
function hasCompleteFastMetadata(data) {
  const own = (key) => Object.prototype.hasOwnProperty.call(data, key);
  const request = data?.fastRequest;
  return Boolean(
    data && typeof data === "object"
    && own("supportsFast")
    && own("fastCost")
    && own("fastRequest")
    && data.fastCost && typeof data.fastCost === "object" && !Array.isArray(data.fastCost)
    && (request === null || (typeof request === "object" && !Array.isArray(request))),
  );
}
function metadataFromModel(row) {
  const inputs = Array.isArray(row?.input) ? row.input.map((x) => String(x).toLowerCase()) : ["text"];
  return {
    version: 2,
    metadata: {
      capText: inputs.includes("text") || inputs.length === 0,
      capImage: inputs.includes("image"),
      otherInputs: inputs.filter((x) => x !== "text" && x !== "image"),
      reasoning: Boolean(row?.reasoning),
      reasoningOptions: Array.isArray(row?.reasoningOptions) ? row.reasoningOptions : [],
      thinkingLevels: Array.isArray(row?.thinkingLevels) ? row.thinkingLevels.join(",") : "",
      defaultThinkingLevel: row?.defaultThinkingLevel || "",
      supportsFast: Boolean(row?.supportsFast),
      fastCost: cloneCostTable(row?.fastCost),
      fastRequest: cloneFastRequest(row?.fastRequest),
      rolloverTriggerTokens: Number(row?.rolloverTriggerTokens || 0),
      contextWindow: Number(row?.contextWindow || 128000),
      maxTokens: Number(row?.maxTokens || 8192),
      cost: { input: row?.cost?.input || 0, output: row?.cost?.output || 0, cacheRead: row?.cost?.cacheRead || 0, cacheWrite: row?.cost?.cacheWrite || 0, tiers: Array.isArray(row?.cost?.tiers) ? row.cost.tiers.map((tier) => ({ ...tier })) : [] },
    },
  };
}
function applyModelMetadata(meta) {
  cancelModelMatch();
  const data = meta?.metadata || meta || {};
  const patch = {
    capText: Boolean(data.capText ?? true),
    capImage: Boolean(data.capImage ?? false),
    otherInputs: Array.isArray(data.otherInputs) ? data.otherInputs : modelForm.otherInputs,
    reasoning: Boolean(data.reasoning),
    reasoningOptions: Array.isArray(data.reasoningOptions) ? data.reasoningOptions : [],
    thinkingLevels: String(data.thinkingLevels || ""),
    defaultThinkingLevel: String(data.defaultThinkingLevel || ""),
    rolloverTriggerTokens: Number(data.rolloverTriggerTokens || 0),
    contextWindow: Number(data.contextWindow || 128000),
    maxTokens: Number(data.maxTokens || 8192),
    cost: { input: data.cost?.input || 0, output: data.cost?.output || 0, cacheRead: data.cost?.cacheRead || 0, cacheWrite: data.cost?.cacheWrite || 0, tiers: Array.isArray(data.cost?.tiers) ? data.cost.tiers.map((tier) => ({ ...tier })) : [] },
  };
  // Fast support, request additions, and effective cost are one atomic unit.
  // Old clipboard payloads did not include fastRequest, so preserve the target's
  // complete Fast configuration rather than applying only two of the three.
  if (hasCompleteFastMetadata(data)) {
    patch.supportsFast = Boolean(data.supportsFast);
    patch.fastCost = cloneCostTable(data.fastCost);
    patch.fastRequest = cloneFastRequest(data.fastRequest);
  }
  Object.assign(modelForm, patch);
  syncThinkingLevelsFromText({ forceLast: !modelForm.defaultThinkingLevel });
}
async function copyModelMetadata(row) {
  const payload = metadataFromModel(row);
  const text = JSON.stringify(payload, null, 2);
  copiedModelMetadata.value = payload;
  copiedModelMetadataSource.value = row?.fullname || "";
  let stored = false, copied = false;
  try { userStorage(localStorage).setItem(MODEL_METADATA_CLIPBOARD_KEY, text); stored = true; } catch { /* memory copy still works in this page */ }
  try { copied = await copyTextToClipboard(text); } catch { /* browser clipboard may be blocked */ }
  if (copied) ElMessage.success("模型元数据已复制");
  else ElMessage.warning(stored
    ? "系统剪贴板不可用，模型元数据仍可在站内粘贴"
    : "系统剪贴板与本地存储不可用，模型元数据仅在当前页面可用");
}
function payloadWithMetadataForRow(row, meta) {
  const data = meta?.metadata || meta || {};
  const input = [];
  if (data.capText ?? true) input.push("text");
  if (data.capImage) input.push("image");
  input.push(...(Array.isArray(data.otherInputs) ? data.otherInputs : (row.input || []).filter((v) => !["text", "image"].includes(v))));
  const reasoning = Boolean(data.reasoning);
  const fast = hasCompleteFastMetadata(data) ? data : row;
  return {
    id: row.id,
    name: row.name || row.id,
    reasoning,
    reasoningOptions: Array.isArray(data.reasoningOptions) ? data.reasoningOptions : [],
    thinkingLevels: reasoning ? String(data.thinkingLevels || "") : "",
    defaultThinkingLevel: reasoning ? String(data.defaultThinkingLevel || "") : "",
    supportsFast: Boolean(fast?.supportsFast),
    fastCost: cloneCostTable(fast?.fastCost),
    fastRequest: cloneFastRequest(fast?.fastRequest),
    rolloverTriggerTokens: Number(data.rolloverTriggerTokens || 0),
    input: input.length ? input : ["text"],
    contextWindow: Number(data.contextWindow || 128000),
    maxTokens: Number(data.maxTokens || 8192),
    cost: { input: data.cost?.input || 0, output: data.cost?.output || 0, cacheRead: data.cost?.cacheRead || 0, cacheWrite: data.cost?.cacheWrite || 0, tiers: Array.isArray(data.cost?.tiers) ? data.cost.tiers.map((tier) => ({ ...tier })) : [] },
  };
}
async function pasteCopiedMetadataToModel(row) {
  const provider = selectedName.value;
  if (!selectedName.value || !row?.id || !copiedModelMetadata.value || copiedModelMetadataSource.value === row.fullname) return;
  await ElMessageBox.confirm(
    `把已复制的模型元数据粘贴到「${modelDisplayName(row)}」？不会修改模型 ID 和显示名称。`,
    "确认粘贴元数据",
    { type: "warning", confirmButtonText: "确认粘贴", cancelButtonText: "取消" },
  );
  try {
    okOrThrow(await Api.updateChannelModel(provider, row.id, payloadWithMetadataForRow(row, copiedModelMetadata.value)));
    await loadList(selectedName.value);
    ElMessage.success("模型元数据已粘贴");
  } catch (error) { ElMessage.error(apiError(error)); }
}
async function pasteModelMetadata() {
  let text = "";
  try { text = await navigator.clipboard?.readText?.() || ""; } catch { text = ""; }
  if (!text.trim()) {
    try { text = userStorage(localStorage).getItem(MODEL_METADATA_CLIPBOARD_KEY) || ""; } catch { /* private storage can reject reads */ }
  }
  if (!text.trim() && copiedModelMetadata.value) text = JSON.stringify(copiedModelMetadata.value);
  if (!text.trim()) {
    ElMessage.warning("没有可粘贴的模型元数据");
    return;
  }
  try {
    applyModelMetadata(JSON.parse(text));
    ElMessage.success("模型元数据已粘贴");
  } catch {
    ElMessage.error("剪贴板内容不是有效的模型元数据");
  }
}

async function loadModelsDevProviders() {
  modelsDevLoading.value = true;
  try {
    const data = okOrThrow(await Api.modelsDevProviders());
    modelsDevProviders.value = Array.isArray(data.items) ? data.items : [];
    if (data.catalog) modelsDev.value = data.catalog;
  } catch { /* catalog status remains visible; do not block normal channel editing */ }
  finally { modelsDevLoading.value = false; }
}
async function loadModelsDevModels(providerId = modelForm.modelsDevProviderId) {
  const id = String(providerId || "").trim();
  if (!id) { modelsDevModels.value = []; return; }
  modelsDevLoading.value = true;
  try {
    const data = okOrThrow(await Api.modelsDevProviderModels(id));
    modelsDevModels.value = Array.isArray(data.items) ? data.items : [];
    if (data.catalog) modelsDev.value = data.catalog;
  } catch (error) { ElMessage.error(apiError(error)); }
  finally { modelsDevLoading.value = false; }
}
async function loadModelsDevMatches() {
  if (!selectedName.value) return;
  modelsDevMatchesLoading.value = true;
  try {
    const data = okOrThrow(await Api.channelModelsDevMatches(selectedName.value));
    modelsDevMatchItems.value = Array.isArray(data.items) ? data.items : [];
    if (data.catalog) modelsDev.value = data.catalog;
    if (modelDialog.value && modelsDevSourceMode.value === "same-id") {
      const id = String(modelForm.id || "").trim();
      const match = modelsDevMatchItems.value.find((item) => item?.modelId === id) || null;
      const candidates = Array.isArray(match?.candidates) ? match.candidates : [];
      const automatic = candidates.length === 1
        ? candidates[0]
        : defaultSourceCandidate(candidates, match?.defaultProviderId);
      if (!modelForm.modelsDevProviderId && automatic) {
        modelForm.modelsDevProviderId = automatic.providerId;
        modelForm.modelsDevModelId = id;
      }
    }
  } catch (error) { ElMessage.error(apiError(error)); }
  finally { modelsDevMatchesLoading.value = false; }
}
function sourceCandidateForProvider(providerId) {
  const id = String(providerId || "").trim();
  return modelSourceCandidates.value.find((candidate) => candidate?.providerId === id) || null;
}
async function onSameIdSourceProviderChanged() {
  const candidate = sourceCandidateForProvider(modelForm.modelsDevProviderId);
  modelForm.modelsDevModelId = candidate ? String(modelForm.id || "").trim() : "";
  // Choosing a same-ID provider is the complete source decision.  Go straight
  // to the readable confirmation instead of making the user find a second
  // unrelated footer action.
  if (candidate && modelMode.value === "edit" && !modelsDevSyncing.value) await syncModelFormModelsDev();
}
function useSameIdSourceMode() {
  modelsDevSourceMode.value = "same-id";
  const candidate = sourceCandidateForProvider(modelForm.modelsDevProviderId);
  if (!candidate) {
    modelForm.modelsDevProviderId = "";
    modelForm.modelsDevModelId = "";
  } else {
    modelForm.modelsDevModelId = String(modelForm.id || "").trim();
  }
}
function useManualSourceMode() {
  modelsDevSourceMode.value = "manual";
  if (modelForm.modelsDevProviderId) void loadModelsDevModels(modelForm.modelsDevProviderId);
}
async function onManualSourceProviderChanged() {
  modelForm.modelsDevModelId = "";
  await loadModelsDevModels(modelForm.modelsDevProviderId);
}
async function onManualSourceModelChanged() {
  if (modelMode.value === "edit" && modelFormSource() && !modelsDevSyncing.value) await syncModelFormModelsDev();
}
function batchSourceFor(item) {
  if (!item) return null;
  if (item.manualSource?.providerId && item.manualSource?.modelId) {
    return { providerId: item.manualSource.providerId, modelId: item.manualSource.modelId };
  }
  if (item.currentSource && item.currentSource.modelId !== item.modelId) return { ...item.currentSource };
  const providerId = String(item.selectedProviderId || "").trim();
  const candidate = Array.isArray(item.candidates)
    ? item.candidates.find((entry) => entry?.providerId === providerId)
    : null;
  if (candidate) return { providerId: candidate.providerId, modelId: candidate.modelId };
  if (item.suggestedSource?.providerId && item.suggestedSource?.modelId && providerId === item.suggestedSource.providerId) {
    return { providerId: item.suggestedSource.providerId, modelId: item.suggestedSource.modelId };
  }
  return null;
}
function batchMatchKindFor(item) {
  if (!item) return "";
  if (item.manualSource?.providerId) return "manual";
  if (item.currentSource) return "";
  if (item.matchConfidence === "suggested") return "suggested";
  return "";
}
const desktopPreviewMap = computed(() => new Map((batchModelsDevPreview.value?.items || []).map(item => [item.localModelId, { item, rows: humanPreviewRows(item) }])));
function batchPreviewFor(modelId) {
  if (props.desktopSettings) return desktopPreviewMap.value.get(modelId)?.item || null;
  return (batchModelsDevPreview.value?.items || []).find((item) => item?.localModelId === modelId) || null;
}
function batchPreviewRows(item) {
  if (props.desktopSettings) return desktopPreviewMap.value.get(item.modelId)?.rows || [];
  return humanPreviewRows(batchPreviewFor(item?.modelId));
}
function modelsDevProviderLabel(provider) {
  return String(provider?.name || provider?.id || "").trim();
}
function batchCandidateLabel(candidate) {
  return String(candidate?.providerName || candidate?.providerId || "").trim();
}
function defaultSourceCandidate(candidates, defaultProviderId = "") {
  const entries = Array.isArray(candidates) ? candidates : [];
  const id = String(defaultProviderId || "").trim();
  return entries.find((candidate) => candidate?.providerId === id)
    || entries.find((candidate) => Boolean(candidate?.isDefault))
    || null;
}
function batchDefaultCandidateFor(item) {
  return defaultSourceCandidate(item?.candidates, item?.defaultProviderId);
}
function batchSourceUsesDefault(item) {
  const source = batchSourceFor(item);
  const defaultCandidate = batchDefaultCandidateFor(item);
  return Boolean(source && defaultCandidate && source.providerId === defaultCandidate.providerId);
}
function batchSourceLabel(item) {
  const source = batchSourceFor(item);
  if (!source) return item?.candidates?.length ? "请选择提供者" : "未匹配，可直接在上方搜索目录";
  if (item.manualSource?.providerName) return `${item.manualSource.providerName} · ${item.manualSource.modelName || source.modelId}`;
  const candidate = (item?.candidates || []).find((entry) => entry?.providerId === source.providerId && entry?.modelId === source.modelId);
  if (candidate) return `${batchCandidateLabel(candidate)} · ${candidate.modelName || candidate.modelId}`;
  return `${source.providerId} · ${source.modelId}`;
}
function batchPreviewPayload() {
  return batchModelsDevItems.value
    .filter(item => !props.desktopSettings || item.checked)
    .map((item) => ({ item, source: batchSourceFor(item), matchKind: batchMatchKindFor(item) }))
    .filter(({ source }) => source)
    .map(({ item, source, matchKind }) => ({
      localModelId: item.modelId,
      source,
      ...(matchKind ? { matchKind } : {}),
    }));
}
function catalogSourceKey(providerId, modelId) {
  const p = String(providerId || "").trim();
  const m = String(modelId || "").trim();
  return p && m ? `${p}\u0000${m}` : "";
}
function parseCatalogSourceKey(key) {
  const raw = String(key || "");
  const idx = raw.indexOf("\u0000");
  if (idx <= 0) return null;
  const providerId = raw.slice(0, idx).trim();
  const modelId = raw.slice(idx + 1).trim();
  return providerId && modelId ? { providerId, modelId } : null;
}
function catalogOptionDisplayLabel(item) {
  if (!item) return "";
  const prov = String(item.providerName || item.providerId || "").trim();
  const name = String(item.name || item.modelName || item.modelId || "").trim();
  const id = String(item.modelId || "").trim();
  return name && id && name !== id ? `${prov} · ${name} (${id})` : `${prov} · ${name || id}`;
}
function batchRowSelectKey(item) {
  const source = batchSourceFor(item);
  return source ? catalogSourceKey(source.providerId, source.modelId) : "";
}
function batchRowSelectOptions(item) {
  if (!item) return [];
  const list = [];
  const seen = new Set();
  const pushOption = (opt) => {
    const key = catalogSourceKey(opt?.providerId, opt?.modelId);
    if (!key || seen.has(key)) return;
    seen.add(key);
    list.push({
      key,
      providerId: opt.providerId,
      providerName: opt.providerName || opt.providerId,
      modelId: opt.modelId,
      name: opt.name || opt.modelName || opt.modelId,
      isDefault: Boolean(opt.isDefault),
      contextWindow: Number(opt.contextWindow || 0),
      maxTokens: Number(opt.maxTokens || 0),
      label: catalogOptionDisplayLabel(opt),
    });
  };
  const current = batchSourceFor(item);
  if (current) {
    const fromManual = item.manualSource?.providerId === current.providerId && item.manualSource?.modelId === current.modelId
      ? item.manualSource
      : null;
    const fromCand = (item.candidates || []).find((c) => c?.providerId === current.providerId && c?.modelId === current.modelId);
    const fromSuggested = item.suggestedSource?.providerId === current.providerId && item.suggestedSource?.modelId === current.modelId
      ? item.suggestedSource
      : null;
    pushOption(fromManual || fromCand || fromSuggested || current);
  }
  const searched = Array.isArray(batchRowSearchResults[item.modelId]) ? batchRowSearchResults[item.modelId] : [];
  const q = String(item.searchQuery || "").trim().toLowerCase();
  if (q) {
    const terms = q.split(/\s+/).filter(Boolean);
    searched.filter((opt) => {
      const hay = `${opt?.providerId || ""} ${opt?.providerName || ""} ${opt?.modelId || ""} ${opt?.name || ""}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    }).forEach(pushOption);
  } else {
    (item.candidates || []).forEach(pushOption);
    if (item.suggestedSource) pushOption(item.suggestedSource);
    searched.forEach(pushOption);
  }
  return list;
}
function remoteSearchBatchRow(item, query = "") {
  if (!item) return;
  item.searchQuery = String(query || "").trim();
  void runBatchRowSearch(item);
}
function onBatchRowDropdownVisible(item, visible) {
  if (!item || !visible) return;
  if (!batchRowSearchResults[item.modelId]) {
    item.searchQuery = "";
    void runBatchRowSearch(item);
  }
}
function onBatchRowSelectChanged(item, key) {
  if (!item) return;
  if (!key) {
    clearBatchRowSource(item);
    return;
  }
  const parsed = parseCatalogSourceKey(key);
  if (!parsed) return;
  if (props.desktopSettings && (parsed.providerId !== item.currentSource?.providerId || parsed.modelId !== item.currentSource?.modelId)) item.currentSource = null;
  const cand = (item.candidates || []).find((c) => c?.providerId === parsed.providerId && c?.modelId === parsed.modelId);
  const searched = (batchRowSearchResults[item.modelId] || []).find((c) => c?.providerId === parsed.providerId && c?.modelId === parsed.modelId);
  if (cand && (!item.suggestedSource || item.matchConfidence === "exact")) {
    item.manualSource = null;
    item.selectedProviderId = cand.providerId;
  } else if (item.suggestedSource && item.suggestedSource.providerId === parsed.providerId && item.suggestedSource.modelId === parsed.modelId) {
    item.manualSource = null;
    item.selectedProviderId = parsed.providerId;
  } else {
    const picked = searched || cand || parsed;
    item.manualSource = {
      providerId: parsed.providerId,
      providerName: picked.providerName || parsed.providerId,
      modelId: parsed.modelId,
      modelName: picked.name || picked.modelName || parsed.modelId,
      contextWindow: Number(picked.contextWindow || 0),
      maxTokens: Number(picked.maxTokens || 0),
    };
    item.selectedProviderId = parsed.providerId;
  }
  item.searchQuery = "";
  if (props.desktopSettings) item.checked = true;
  void refreshBatchModelsDevPreview();
}
async function runBatchRowSearch(item) {
  if (!item) return;
  const key = item.modelId;
  const seq = ++batchRowSearchSeq;
  const session = batchSession;
  if (props.desktopSettings) batchSearches.set(key, seq);
  batchRowSearching[key] = true;
  try {
    const data = okOrThrow(await Api.modelsDevSearch({ q: item.searchQuery || "", limit: 20 }));
    if (props.desktopSettings && (session !== batchSession || batchSearches.get(key) !== seq)) return;
    if (data.catalog) modelsDev.value = data.catalog;
    if (props.desktopSettings || seq === batchRowSearchSeq || !batchRowSearchResults[key]) {
      batchRowSearchResults[key] = Array.isArray(data.items) ? data.items : [];
    }
  } catch { /* keep silent during incremental search */ }
  finally { if (!props.desktopSettings || batchSearches.get(key) === seq) batchRowSearching[key] = false; }
}
function clearBatchRowSource(item) {
  if (!item) return;
  item.manualSource = null;
  item.currentSource = null;
  if (props.desktopSettings) item.checked = false;
  item.selectedProviderId = "";
  item.searchQuery = "";
  void refreshBatchModelsDevPreview();
}
async function refreshBatchModelsDevPreview() {
  const requestId = ++batchModelsDevPreviewRequest;
  const items = batchPreviewPayload();
  if (!items.length) {
    if (props.desktopSettings) batchModelsDevPreviewing.value = false;
    batchModelsDevPreview.value = { items: [] };
    return;
  }
  batchModelsDevPreviewing.value = true;
  try {
    const data = okOrThrow(await Api.previewChannelModelsDevBatch(selectedName.value, { items }));
    if (requestId === batchModelsDevPreviewRequest) batchModelsDevPreview.value = data;
  } catch (error) {
    if (requestId === batchModelsDevPreviewRequest) {
      batchModelsDevPreview.value = { items: [] };
      ElMessage.error(apiError(error));
    }
  } finally {
    if (requestId === batchModelsDevPreviewRequest) batchModelsDevPreviewing.value = false;
  }
}
function onBatchSourceProviderChanged() {
  void refreshBatchModelsDevPreview();
}
let batchSession = 0;
const batchSearches = new Map();
function selectBatchRows(mode) {
  for (const row of batchModelsDevItems.value) {
    row.checked = !!batchSourceFor(row) && (mode === 'all' || (mode === 'new' && !row.wasBound));
  }
  void refreshBatchModelsDevPreview();
}
async function openModelsDevBatch() {
  if (!selectedName.value) return;
  const session = ++batchSession;
  if (props.desktopSettings) {
    batchModelsDevItems.value = [];
    batchPage.value = 0;
    batchModelsDevPreviewing.value = false;
    batchSearches.clear();
    for (const key of Object.keys(batchRowSearchResults)) delete batchRowSearchResults[key];
    for (const key of Object.keys(batchRowSearching)) delete batchRowSearching[key];
  }
  batchModelsDevDialog.value = true;
  batchModelsDevLoading.value = true;
  batchModelsDevPreview.value = { items: [] };
  try {
    const data = okOrThrow(await Api.channelModelsDevMatches(selectedName.value));
    if (props.desktopSettings && session !== batchSession) return;
    if (data.catalog) modelsDev.value = data.catalog;
    batchModelsDevItems.value = (Array.isArray(data.items) ? data.items : []).map((item) => {
      const candidates = Array.isArray(item.candidates) ? item.candidates : [];
      const currentSource = item.currentSource || null;
      const sameIdCurrent = currentSource?.modelId === item.modelId ? currentSource : null;
      const suggested = !currentSource && item.matchConfidence === "suggested" ? item.suggestedSource : null;
      const automatic = !currentSource
        ? (candidates.length === 1 ? candidates[0] : defaultSourceCandidate(candidates, item.defaultProviderId))
        : null;
      const row = {
        ...item,
        candidates,
        currentSource,
        suggestedSource: suggested,
        manualSource: null,
        searchQuery: "",
        searchOpen: false,
        selectedProviderId: sameIdCurrent?.providerId || suggested?.providerId || automatic?.providerId || "",
      };
      if (props.desktopSettings) {
        row.wasBound = !!currentSource;
        row.checked = !!batchSourceFor(row);
      }
      row.remoteSearch = (q) => remoteSearchBatchRow(row, q);
      return row;
    });
    await refreshBatchModelsDevPreview();
  } catch (error) {
    if (props.desktopSettings && session !== batchSession) return;
    ElMessage.error(apiError(error));
    batchModelsDevDialog.value = false;
  } finally { if (!props.desktopSettings || session === batchSession) batchModelsDevLoading.value = false; }
}
async function syncBatchModelsDev() {
  const selections = batchPreviewPayload();
  if (!selections.length) {
    ElMessage.warning("请至少选择一个同名元数据来源");
    return;
  }
  if (batchModelsDevPreviewing.value || (batchModelsDevPreview.value?.items || []).length !== selections.length) {
    ElMessage.warning("正在生成最新预览，请稍后确认同步");
    return;
  }
  const previewById = new Map((batchModelsDevPreview.value?.items || []).map((item) => [item.localModelId, item]));
  const items = selections.map((selection) => {
    const preview = previewById.get(selection.localModelId);
    return { ...selection, metadataSha256: preview?.metadataSha256 || "" };
  });
  if (items.some((item) => !item.metadataSha256)) {
    ElMessage.warning("有模型缺少最新预览，请重新选择来源");
    return;
  }
  batchModelsDevSyncing.value = true;
  try {
    okOrThrow(await Api.syncChannelModelsDevBatch(selectedName.value, { items }));
    batchModelsDevDialog.value = false;
    await loadList(selectedName.value);
    ElMessage.success(`已同步 ${items.length} 个模型的元数据`);
  } catch (error) {
    if (error?.response?.status === 409) {
      ElMessage.warning("公共目录刚刚更新，已重新生成预览，请再次确认");
      await refreshBatchModelsDevPreview();
    } else {
      ElMessage.error(apiError(error));
    }
  } finally { batchModelsDevSyncing.value = false; }
}

async function refreshModelsDev() {
  modelsDevRefreshing.value = true;
  try {
    modelsDev.value = okOrThrow(await Api.refreshModelsDev());
    await loadModelsDevProviders();
    if (modelForm.modelsDevProviderId) await loadModelsDevModels();
    ElMessage.success(modelsDev.value.status === "not_modified" ? "公共模型目录已是最新" : "公共模型目录已更新");
  } catch (error) { ElMessage.error(apiError(error)); }
  finally { modelsDevRefreshing.value = false; }
}
async function loadList(preferred = selectedName.value) {
  if (props.desktopSettings) return loadDesktopChannels();
  loading.value = true;
  try {
    const data = okOrThrow(await Api.channels());
    providers.value = items(data);
    overview.value = data.overview || { stats: {} };
    primaryModel.value = data.primaryModel || "";
    if (data.modelsDev) modelsDev.value = data.modelsDev;
    const next = preferred && providers.value.some((p) => p.name === preferred) ? preferred : providers.value[0]?.name || "";
    if (next) await loadProvider(next);
    else { selectedName.value = ""; detail.value = null; }
  } catch (error) {
    ElMessage.error(apiError(error));
  } finally { loading.value = false; }
}
async function loadProvider(name) {
  if (!name) return;
  selectedName.value = name;
  const listedDetail = listedProviderDetail(name);
  if (listedDetail) {
    detail.value = listedDetail;
    return;
  }
  detailLoading.value = true;
  try {
    const data = okOrThrow(await Api.channel(name));
    detail.value = data;
    primaryModel.value = data.primaryModel || primaryModel.value;
    if (data.modelsDev) modelsDev.value = data.modelsDev;
  } catch (error) {
    ElMessage.error(apiError(error));
  } finally { detailLoading.value = false; }
}
let providerFetchSeq = 0;
// Between upstreams retain only checkbox choices, never the previous candidate objects.
const providerCandidateChecks = new Map();
function invalidateProviderFetch() {
  providerFetchSeq++;
  fetchingModels.value = false;
}
function openCreateProvider() {
  invalidateProviderFetch();
  providerCandidateChecks.clear();
  providerMode.value = "create";
  Object.assign(providerForm, { name: "", baseUrl: "", apiKey: "", protocol: "chat", enabled: true, modelsText: "", modelsDevProviderId: "" });
  providerModelItems.value = [];
  providerModelSearch.value = "";
  providerTextMode.value = false;
  providerFetchHint.value = "";
  providerNewPrimary.value = "";
  providerDialog.value = true;
}
function existingProviderModelRow(m, extra = {}) {
  return {
    id: m.id,
    name: m.name || m.id,
    checked: true,
    existing: true,
    existingBound: Boolean(m.modelsDev?.bound),
    existingSource: m.modelsDev?.bound
      ? { providerId: m.modelsDev.providerId, modelId: m.modelsDev.modelId }
      : null,
    existingSummary: {
      contextWindow: Number(m.contextWindow || 0),
      maxTokens: Number(m.maxTokens || 0),
      reasoning: Boolean(m.reasoning),
      placeholder: isPlaceholderDefaultModel(m),
    },
    status: "existing",
    upstreamMetadata: null,
    match: null,
    ...extra,
  };
}
function openEditProvider() {
  invalidateProviderFetch();
  providerCandidateChecks.clear();
  const p = selectedProvider.value;
  if (!p) return;
  providerMode.value = "edit";
  Object.assign(providerForm, { name: p.name, baseUrl: p.baseUrl, apiKey: "", protocol: p.protocol, enabled: p.enabled, modelsText: modelsTextFromFetched(p.models || []), modelsDevProviderId: p.modelsDevProviderId || "" });
  providerModelItems.value = (p.models || []).map((m) => existingProviderModelRow(m));
  providerModelSearch.value = "";
  providerTextMode.value = false;
  providerFetchHint.value = "";
  providerNewPrimary.value = "";
  providerDialog.value = true;
}
function checkAllProviderModels(checked, list = providerModelItems.value) {
  for (const item of list) {
    if (item.status === 'removed') continue;
    item.checked = checked;
  }
  ensureProviderNewPrimary();
}
function onProviderItemChecked() {
  ensureProviderNewPrimary();
}
function providerRowsFromText() {
  const previous = new Map(providerModelItems.value.map(item => [item.id, item]));
  const rows = parseModelsTextLocal(providerForm.modelsText).map(entry => {
    const prev = previous.get(entry.id);
    if (!prev) return {...entry, checked: true, existing: false, manual: true, status: "new"};
    // Opening text mode alone must not turn every checked suggestion into a manual row.
    const edited = !prev.existing && (!prev.checked || entry.name !== prev.name);
    return {...prev, name: entry.name, checked: true, manual: prev.manual || edited};
  });
  // The textarea shows only checked rows. Keep the others in place and treat deleting
  // a configured model from the text as unchecking it, not forgetting its saved specs.
  const typed = new Set(rows.map(item => item.id));
  for (const [index, item] of providerModelItems.value.entries()) {
    if (typed.has(item.id) || (item.manual && item.checked)) continue;
    rows.splice(index, 0, {...item, checked: false});
  }
  return rows;
}
function toggleProviderTextMode() {
  invalidateProviderFetch();
  if (!providerTextMode.value) {
    providerForm.modelsText = modelsTextFromFetched(providerCheckedItems.value);
    providerTextMode.value = true;
  } else {
    providerModelItems.value = providerRowsFromText();
    providerTextMode.value = false;
    void hydrateProviderItemMatches();
  }
  ensureProviderNewPrimary();
}
// null means the source changed, not a successful lookup with an empty list.
function replaceProviderCandidates(fetched, autoCheck = false) {
  const incoming = new Map((fetched || []).map(m => [m.id, m]));
  const next = [];
  const draft = providerTextMode.value ? providerRowsFromText() : providerModelItems.value;
  for (const item of draft) {
    if (!item.existing && !item.manual) {
      providerCandidateChecks.set(item.id, item.checked);
      continue;
    }
    const upstream = incoming.get(item.id);
    if (item.existing) {
      next.push({...item, status: fetched && !upstream ? "removed" : "existing"});
    } else {
      next.push({...item, upstreamMetadata: upstream?.upstreamMetadata || null, match: upstream?.match || null});
    }
    incoming.delete(item.id);
  }
  for (const m of incoming.values()) {
    next.push({
      id: m.id, name: m.name || m.id, checked: providerCandidateChecks.get(m.id) ?? autoCheck,
      existing: false, status: "new", upstreamMetadata: m.upstreamMetadata || null, match: m.match || null,
    });
  }
  if (fetched) providerCandidateChecks.clear();
  providerModelItems.value = next;
  providerForm.modelsText = modelsTextFromFetched(providerCheckedItems.value);
  return incoming.size;
}
watch(() => [providerForm.baseUrl, providerForm.protocol, providerForm.apiKey], () => {
  if (!providerDialog.value) return;
  invalidateProviderFetch();
  // Retire the last result on the first edit, even if the next request fails or never starts.
  if (!providerFetchHint.value) return;
  providerFetchHint.value = "";
  replaceProviderCandidates(null);
  ensureProviderNewPrimary();
}, {flush: "sync"});
async function hydrateProviderItemMatches() {
  const seq = providerFetchSeq;
  const pending = providerModelItems.value.filter((item) => !item.existing && !item.match);
  if (!pending.length || !modelsDev.value?.available) return;
  try {
    const data = okOrThrow(await Api.modelsDevMatch({ modelIds: pending.map((item) => item.id) }));
    if (seq !== providerFetchSeq || !providerDialog.value) return;
    const byId = new Map((data.items || []).map((entry) => [entry.modelId, entry]));
    for (const item of pending) {
      const matched = byId.get(item.id);
      if (matched?.source) {
        const meta = matched.metadata || {};
        item.match = {
          confidence: matched.confidence,
          reason: matched.reason,
          source: matched.source,
          summary: {
            contextWindow: Number(meta.contextWindow || 0),
            maxTokens: Number(meta.maxTokens || 0),
            reasoning: Boolean(meta.reasoning),
          },
        };
      }
    }
  } catch { /* non-blocking hint */ }
}
async function fetchProviderModels() {
  const seq = ++providerFetchSeq;
  const {baseUrl, protocol, apiKey} = providerForm;
  const provider = selectedName.value;
  const current = () => seq === providerFetchSeq && providerDialog.value && provider === selectedName.value
    && baseUrl === providerForm.baseUrl && protocol === providerForm.protocol && apiKey === providerForm.apiKey;
  fetchingModels.value = true;
  try {
    const data = okOrThrow(await Api.fetchChannelModels({
      name: providerMode.value === "edit" ? selectedName.value : "",
      baseUrl: providerForm.baseUrl,
      apiKey: providerForm.apiKey,
      protocol: providerForm.protocol,
    }));
    if (!current()) return;
    const fetched = Array.isArray(data.models) ? data.models : [];
    const autoCheck = providerMode.value === "create" && fetched.length <= 15;
    const added = replaceProviderCandidates(fetched, autoCheck);
    if (providerMode.value === "create") {
      providerFetchHint.value = autoCheck
        ? `已获取 ${fetched.length} 个模型（≤15 个时默认勾选新发现的模型），保存时将优先采用上游元数据并用目录补全费率。`
        : `上游返回 ${fetched.length} 个模型（超过 15 个默认不勾选，避免模型列表杂乱），请勾选要用的模型或点「全选」。`;
    } else {
      const removed = providerModelItems.value.filter((x) => x.status === "removed").length;
      providerFetchHint.value = added
        ? `已获取 ${fetched.length} 个上游模型：${added} 个新模型排在末尾（首次出现默认不勾选，重复获取保留勾选状态），原有模型顺序与规格不变${removed ? `；${removed} 个模型上游本次未返回，已保留` : ""}。`
        : `已获取 ${fetched.length} 个上游模型：没有新模型，原有模型顺序保持不变${removed ? `（${removed} 个上游本次未返回，已保留）` : ""}。`;
    }
    providerTextMode.value = false;
    ensureProviderNewPrimary();
    ElMessage.success(`已获取 ${data.count ?? fetched.length} 个模型`);
  } catch (error) {
    if (current()) ElMessage.error(apiError(error));
  } finally {
    if (seq === providerFetchSeq) fetchingModels.value = false;
  }
}
async function saveProvider() {
  ensureProviderNewPrimary();
  let modelsPayload;
  if (providerTextMode.value) {
    const previous = new Map(providerModelItems.value.map(item => [item.id, item]));
    modelsPayload = parseModelsTextLocal(providerForm.modelsText).map(item => {
      const metadata = previous.get(item.id)?.upstreamMetadata;
      return metadata ? {...item, upstreamMetadata: metadata} : item;
    });
  } else {
    const chosen = providerCheckedItems.value;
    if (!chosen.length) {
      ElMessage.warning("请至少勾选一个模型，或切换到文本模式输入");
      return;
    }
    modelsPayload = chosen.map((item) => ({
      id: item.id,
      name: item.name || item.id,
      ...(item.upstreamMetadata ? { upstreamMetadata: item.upstreamMetadata } : {}),
    }));
  }
  if (!modelsPayload.length) {
    ElMessage.warning("模型列表不能为空");
    return;
  }
  if (new Set(modelsPayload.map(item => item.id)).size !== modelsPayload.length) {
    ElMessage.warning("请移除重复的模型 ID");
    return;
  }
  if (providerPrimaryMissing.value && !providerNewPrimary.value) {
    ElMessage.warning("请先选择一个替代主力模型再保存");
    return;
  }
  invalidateProviderFetch();
  providerSaving.value = true;
  try {
    if (providerMode.value === "create") {
      const data = okOrThrow(await Api.createChannel({
        name: providerForm.name,
        baseUrl: providerForm.baseUrl,
        apiKey: providerForm.apiKey,
        protocol: providerForm.protocol,
        enabled: providerForm.enabled,
        models: modelsPayload,
        autoBindMetadata: true,
      }));
      providerDialog.value = false;
      await loadList(data.provider?.name || providerForm.name);
      ElMessage.success("渠道已创建，已为匹配到的模型自动补全元数据");
    } else {
      const body = {
        name: providerForm.name,
        baseUrl: providerForm.baseUrl,
        protocol: providerForm.protocol,
        enabled: providerForm.enabled,
        models: modelsPayload,
        autoBindMetadata: true,
      };
      if (providerForm.apiKey) body.apiKey = providerForm.apiKey;
      if (providerPrimaryMissing.value && providerNewPrimary.value) body.newPrimary = providerNewPrimary.value;
      okOrThrow(await Api.updateChannel(selectedName.value, body));
      providerDialog.value = false;
      await loadList(providerForm.name);
      ElMessage.success(providerPrimaryMissing.value ? "渠道已保存，主力模型已平滑切换" : "渠道已保存");
    }
  } catch (error) { ElMessage.error(apiError(error)); }
  finally { providerSaving.value = false; }
}
async function removeProvider() {
  const name = selectedName.value;
  if (!name) return;
  await ElMessageBox.confirm(`删除渠道 ${name}？如果它承载主力模型会被后端拒绝。`, "确认删除", { type: "warning", confirmButtonText: "删除", cancelButtonText: "取消" });
  try {
    okOrThrow(await Api.deleteChannel(name));
    ElMessage.success("渠道已删除");
    await loadList("");
  } catch (error) { ElMessage.error(apiError(error)); }
}
function applyCatalogMetadataToModelForm(metadata, source, { matchKind = "manual", reason = "", preserveName = false } = {}) {
  if (!metadata || typeof metadata !== "object") return;
  const inputs = Array.isArray(metadata.input) ? metadata.input.map((x) => String(x).toLowerCase()) : ["text"];
  if (!preserveName && metadata.name && (!modelForm.name || modelForm.name === modelForm.id)) {
    modelForm.name = String(metadata.name);
  }
  modelForm.capText = inputs.includes("text") || inputs.length === 0;
  modelForm.capImage = inputs.includes("image");
  modelForm.otherInputs = inputs.filter((x) => x !== "text" && x !== "image");
  modelForm.reasoning = Boolean(metadata.reasoning);
  modelForm.reasoningOptions = Array.isArray(metadata.reasoningOptions) ? metadata.reasoningOptions : [];
  modelForm.thinkingLevels = Array.isArray(metadata.thinkingLevels) ? metadata.thinkingLevels.join(",") : "";
  modelForm.defaultThinkingLevel = Array.isArray(metadata.thinkingLevels) && metadata.thinkingLevels.length
    ? metadata.thinkingLevels[metadata.thinkingLevels.length - 1]
    : "";
  modelForm.supportsFast = Boolean(metadata.supportsFast);
  modelForm.fastCost = cloneCostTable(metadata.fastCost);
  modelForm.fastRequest = cloneFastRequest(metadata.fastRequest);
  if (Number(metadata.contextWindow) > 0) modelForm.contextWindow = Number(metadata.contextWindow);
  if (Number(metadata.maxTokens) > 0) modelForm.maxTokens = Number(metadata.maxTokens);
  if (metadata.rolloverTriggerTokens !== undefined) modelForm.rolloverTriggerTokens = Number(metadata.rolloverTriggerTokens || 0);
  if (metadata.cost && typeof metadata.cost === "object") {
    modelForm.cost = {
      input: Number(metadata.cost.input || 0),
      output: Number(metadata.cost.output || 0),
      cacheRead: Number(metadata.cost.cacheRead || 0),
      cacheWrite: Number(metadata.cost.cacheWrite || 0),
      tiers: Array.isArray(metadata.cost.tiers) ? metadata.cost.tiers.map((t) => ({ ...t })) : [],
    };
  }
  if (source?.providerId && source?.modelId) {
    modelSelectedSource.value = {
      providerId: source.providerId,
      providerName: source.providerName || source.providerId,
      modelId: source.modelId,
      modelName: source.modelName || source.name || source.modelId,
      matchKind,
      reason,
    };
    modelForm.modelsDevProviderId = source.providerId;
    modelForm.modelsDevModelId = source.modelId;
  }
  syncThinkingLevelsFromText({ forceLast: false });
}
function cancelModelMatch() {
  ++modelIdMatchSeq;
  if (modelIdMatchTimer) window.clearTimeout(modelIdMatchTimer);
  modelIdMatchTimer = 0;
  modelMatchLoading.value = false;
  modelMatchSuggestion.value = null;
}
function scheduleModelIdAutoMatch() {
  cancelModelMatch();
  if (modelMode.value === "create") clearModelSelectedSource();
  const id = String(modelForm.id || "").trim();
  if (!id || !modelsDev.value?.available) {
    modelMatchSuggestion.value = null;
    if (modelMode.value === "create") modelSelectedSource.value = null;
    return;
  }
  const draft = JSON.stringify(modelForm);
  modelIdMatchTimer = window.setTimeout(() => {
    void runModelIdMatch(id, { autoApply: modelMode.value === "create" && draft === JSON.stringify(modelForm) });
  }, 220);
}
async function runModelIdMatch(id, { autoApply = false } = {}) {
  const targetId = String(id || "").trim();
  if (!targetId || !modelsDev.value?.available) return;
  const seq = ++modelIdMatchSeq;
  const draft = JSON.stringify(modelForm);
  modelMatchLoading.value = true;
  try {
    const data = okOrThrow(await Api.modelsDevMatch({ modelId: targetId }));
    if (seq !== modelIdMatchSeq || !modelDialog.value || targetId !== String(modelForm.id || "").trim()) return;
    autoApply &&= draft === JSON.stringify(modelForm);
    const matched = data.match || (Array.isArray(data.items) ? data.items[0] : null);
    if (matched?.source && matched?.metadata) {
      modelMatchSuggestion.value = matched;
      if (autoApply) {
        applyCatalogMetadataToModelForm(matched.metadata, matched.source, {
          matchKind: matched.confidence || "exact",
          reason: matched.reason || "",
        });
      }
    } else {
      modelMatchSuggestion.value = null;
      if (autoApply) modelSelectedSource.value = null;
    }
  } catch { /* ignore transient lookup error */ }
  finally {
    if (seq === modelIdMatchSeq) modelMatchLoading.value = false;
  }
}
function applyModelMatchSuggestion() {
  const matched = modelMatchSuggestion.value;
  if (!matched?.source || !matched?.metadata) return;
  cancelModelMatch();
  applyCatalogMetadataToModelForm(matched.metadata, matched.source, {
    matchKind: matched.confidence || "exact",
    reason: matched.reason || "",
    preserveName: modelMode.value === "edit",
  });
  ElMessage.success("已填入推荐元数据，点保存即可生效");
}
const modelCatalogSelectValue = computed(() => (
  modelSelectedSource.value?.providerId && modelSelectedSource.value?.modelId
    ? catalogSourceKey(modelSelectedSource.value.providerId, modelSelectedSource.value.modelId)
    : ""
));
const modelCatalogSelectOptions = computed(() => {
  const list = [];
  const seen = new Set();
  const pushOption = (opt) => {
    const key = catalogSourceKey(opt?.providerId, opt?.modelId);
    if (!key || seen.has(key)) return;
    seen.add(key);
    list.push({
      ...opt,
      key,
      label: catalogOptionDisplayLabel(opt),
    });
  };
  if (modelSelectedSource.value?.providerId && modelSelectedSource.value?.modelId) {
    pushOption(modelSelectedSource.value);
  }
  for (const item of modelCatalogResults.value) pushOption(item);
  return list;
});
function onModelCatalogVisibleChange(visible) {
  if (!visible) return;
  if (!modelCatalogResults.value.length) void runModelCatalogSearch("");
}
function remoteSearchModelCatalog(query = "") {
  modelCatalogQuery.value = String(query || "");
  void runModelCatalogSearch(modelCatalogQuery.value);
}
async function runModelCatalogSearch(query = "") {
  if (!modelsDev.value?.available) return;
  const seq = ++modelCatalogSearchSeq;
  modelCatalogSearching.value = true;
  try {
    const data = okOrThrow(await Api.modelsDevSearch({ q: query, limit: 25 }));
    if (data.catalog) modelsDev.value = data.catalog;
    if (seq === modelCatalogSearchSeq) {
      modelCatalogResults.value = Array.isArray(data.items) ? data.items : [];
    }
  } catch { /* ignore */ }
  finally {
    if (seq === modelCatalogSearchSeq) modelCatalogSearching.value = false;
  }
}
function onModelCatalogSelectChanged(key) {
  if (!key) {
    clearModelSelectedSource();
    return;
  }
  const found = modelCatalogResults.value.find((item) => catalogSourceKey(item.providerId, item.modelId) === key);
  if (found) pickModelCatalogItem(found);
}
function pickModelCatalogItem(item) {
  cancelModelMatch();
  if (!item) return;
  applyCatalogMetadataToModelForm(item.metadata, {
    providerId: item.providerId,
    providerName: item.providerName,
    modelId: item.modelId,
    modelName: item.name,
  }, {
    matchKind: "manual",
    reason: "全目录搜索选择",
    preserveName: modelMode.value === "edit",
  });
  modelCatalogQuery.value = "";
}
function clearModelSelectedSource() {
  cancelModelMatch();
  modelSelectedSource.value = null;
  modelForm.modelsDevProviderId = "";
  modelForm.modelsDevModelId = "";
}
function openCreateModel() {
  cancelModelMatch();
  modelMode.value = "create";
  modelSelectedSource.value = null;
  modelMatchSuggestion.value = null;
  modelCatalogQuery.value = "";
  modelCatalogDropdownOpen.value = false;
  Object.assign(modelForm, { id: "", oldId: "", name: "", capText: true, capImage: false, otherInputs: [], reasoning: false, reasoningOptions: [], thinkingLevels: "", defaultThinkingLevel: "", supportsFast: false, fastCost: {}, fastRequest: null, rolloverTriggerTokens: 0, contextWindow: 128000, maxTokens: 8192, modelsDevProviderId: "", modelsDevModelId: "", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tiers: [] } });
  modelDialog.value = true;
}
function openEditModel(row) {
  cancelModelMatch();
  modelMode.value = "edit";
  const inputs = Array.isArray(row.input) ? row.input.map((x) => String(x).toLowerCase()) : ["text"];
  const source = row.modelsDev?.bound ? row.modelsDev : null;
  modelSelectedSource.value = source
    ? {
        providerId: source.providerId,
        providerName: source.providerId,
        modelId: source.modelId,
        modelName: source.name || source.modelId,
        matchKind: "bound",
        reason: "",
      }
    : null;
  modelMatchSuggestion.value = null;
  modelCatalogQuery.value = "";
  modelCatalogDropdownOpen.value = false;
  Object.assign(modelForm, {
    id: row.id,
    oldId: row.id,
    name: row.name || row.id,
    capText: inputs.includes("text") || inputs.length === 0,
    capImage: inputs.includes("image"),
    otherInputs: inputs.filter((x) => x !== "text" && x !== "image"),
    reasoning: Boolean(row.reasoning),
    reasoningOptions: Array.isArray(row.reasoningOptions) ? row.reasoningOptions : [],
    thinkingLevels: Array.isArray(row.thinkingLevels) ? row.thinkingLevels.join(",") : "",
    defaultThinkingLevel: row.defaultThinkingLevel || "",
    supportsFast: Boolean(row.supportsFast),
    fastCost: cloneCostTable(row.fastCost),
    fastRequest: cloneFastRequest(row.fastRequest),
    rolloverTriggerTokens: Number(row.rolloverTriggerTokens || 0),
    contextWindow: row.contextWindow || 128000,
    maxTokens: row.maxTokens || 8192,
    modelsDevProviderId: source?.providerId || "",
    modelsDevModelId: source?.modelId || "",
    cost: { input: row.cost?.input || 0, output: row.cost?.output || 0, cacheRead: row.cost?.cacheRead || 0, cacheWrite: row.cost?.cacheWrite || 0, tiers: Array.isArray(row.cost?.tiers) ? row.cost.tiers.map((tier) => ({ ...tier })) : [] },
  });
  syncThinkingLevelsFromText({ forceLast: false });
  modelDialog.value = true;
  if (!source && modelsDev.value?.available) void runModelIdMatch(row.id, { autoApply: false });
}
function modelPayload(validated = validateModelForm()) {
  const input = [];
  if (modelForm.capText) input.push("text");
  if (modelForm.capImage) input.push("image");
  input.push(...modelForm.otherInputs);
  const payload = {
    id: modelForm.id,
    name: modelForm.name || modelForm.id,
    reasoning: Boolean(modelForm.reasoning),
    reasoningOptions: Array.isArray(modelForm.reasoningOptions) ? modelForm.reasoningOptions : [],
    thinkingLevels: validated.thinkingLevels,
    defaultThinkingLevel: validated.defaultThinkingLevel,
    supportsFast: Boolean(modelForm.supportsFast),
    fastCost: cloneCostTable(modelForm.fastCost),
    fastRequest: cloneFastRequest(modelForm.fastRequest),
    rolloverTriggerTokens: validated.rolloverTriggerTokens,
    input: input.length ? input : ["text"],
    contextWindow: validated.contextWindow,
    maxTokens: validated.maxTokens,
    cost: validated.cost,
  };
  if (modelSelectedSource.value?.providerId && modelSelectedSource.value?.modelId) {
    payload.modelsDev = {
      providerId: modelSelectedSource.value.providerId,
      modelId: modelSelectedSource.value.modelId,
    };
    payload.bindMetadata = true;
    if (modelSelectedSource.value.matchKind) payload.matchKind = modelSelectedSource.value.matchKind;
  } else if (modelMode.value === "edit") {
    payload.modelsDev = null;
  }
  return payload;
}
function modelFormSource() {
  const providerId = String(modelForm.modelsDevProviderId || "").trim();
  if (modelsDevSourceMode.value === "same-id") {
    const candidate = sourceCandidateForProvider(providerId);
    const localModelId = String(modelForm.id || "").trim();
    return candidate && localModelId ? { providerId: candidate.providerId, modelId: localModelId } : null;
  }
  const modelId = String(modelForm.modelsDevModelId || "").trim();
  return providerId && modelId ? { providerId, modelId } : null;
}
async function syncModelFromModelsDev(row, source = row?.modelsDev?.bound ? { providerId: row.modelsDev.providerId, modelId: row.modelsDev.modelId } : null) {
  if (!selectedName.value || !row?.id) return;
  if (!source) {
    ElMessage.warning("请先在模型编辑页选择元数据来源");
    openEditModel(row);
    return;
  }
  const provider = selectedName.value;
  modelsDevSyncing.value = true;
  try {
    const preview = okOrThrow(await Api.previewChannelModelModelsDev(provider, row.id, source));
    await ElMessageBox.confirm(
      modelsDevPreviewNode(preview),
      "应用元数据",
      { type: "warning", confirmButtonText: "应用并同步", cancelButtonText: "取消" },
    );
    const metadataSha256 = String(preview.metadataSha256 || "").trim();
    if (!metadataSha256) throw new Error("元数据预览缺少版本标识，请重新预览");
    okOrThrow(await Api.syncChannelModelModelsDev(provider, row.id, { ...source, metadataSha256 }));
    modelDialog.value = false;
    await loadList(selectedName.value);
    ElMessage.success("元数据已同步");
  } catch (error) {
    if (error !== "cancel" && error !== "close") ElMessage.error(apiError(error));
  } finally { modelsDevSyncing.value = false; }
}
async function syncModelFormModelsDev() {
  if (modelMode.value !== "edit") {
    ElMessage.warning("请先保存新模型，再确认同步公共元数据");
    return;
  }
  await syncModelFromModelsDev({ id: modelForm.oldId, modelsDev: { bound: true, ...modelFormSource() } }, modelFormSource());
}
async function saveModel() {
  if (!selectedName.value) return;
  modelSaving.value = true;
  try {
    const validated = validateModelForm();
    const body = modelPayload(validated);
    const provider = selectedName.value;
    if (props.desktopSettings) {
      Object.assign(body, desktopFields.value.validate());
      body.id = body.id.trim();
      if (selectedProvider.value?.models.some(m => m.id === body.id && m.id !== modelForm.oldId)) throw new Error('当前渠道已有此模型 ID');
    }
    if (modelMode.value === "create") okOrThrow(await Api.createChannelModel(selectedName.value, body));
    else okOrThrow(await Api.updateChannelModel(selectedName.value, modelForm.oldId, body));
    modelDialog.value = false;
    await loadList(selectedName.value);
    if (props.desktopSettings) desktopWorkspace.value?.saved(provider, body.id);
    ElMessage.success("模型已保存");
  } catch (error) { ElMessage.error(apiError(error)); }
  finally { modelSaving.value = false; }
}
function defaultThinkingUpdateKey(row) {
  return String(row?.fullname || `${selectedName.value}/${row?.id || ""}`);
}
function isDefaultThinkingLevel(row, level) {
  const normalized = normalizeThinkingLevel(level);
  return Boolean(normalized && normalized === normalizeThinkingLevel(row?.defaultThinkingLevel));
}
function isDefaultThinkingUpdating(row) {
  return Boolean(defaultThinkingUpdating[defaultThinkingUpdateKey(row)]);
}
async function confirmSetDefaultThinkingLevel(row, rawLevel) {
  const level = normalizeThinkingLevel(rawLevel);
  const supportedLevels = Array.isArray(row?.thinkingLevels)
    ? row.thinkingLevels.map((item) => normalizeThinkingLevel(item)).filter(Boolean)
    : [];
  if (!selectedName.value || !row?.id || !level || !supportedLevels.includes(level) || isDefaultThinkingLevel(row, level)) return;

  const key = defaultThinkingUpdateKey(row);
  const provider = selectedName.value;
  if (defaultThinkingUpdating[key]) return;
  defaultThinkingUpdating[key] = true;
  try {
    await ElMessageBox.confirm(
      `将「${modelDisplayName(row)}」的默认思考档位设为「${thinkingLevelLabel(level)}」？未在会话中手动选择档位时，会使用这个默认值。`,
      "确认默认思考档位",
      { type: "warning", confirmButtonText: "设为默认", cancelButtonText: "取消" },
    );
    okOrThrow(await Api.updateChannelModel(provider, row.id, { defaultThinkingLevel: level }));
    await loadList(selectedName.value);
    ElMessage.success(`已将默认思考档位设为「${thinkingLevelLabel(level)}」`);
  } catch (error) {
    if (error !== "cancel" && error !== "close") ElMessage.error(apiError(error));
  } finally {
    delete defaultThinkingUpdating[key];
  }
}
async function removeModel(row) {
  const provider = selectedName.value;
  await ElMessageBox.confirm(
    `确认删除模型「${row.fullname}」？这个操作会修改渠道配置。`,
    "确认删除模型",
    { type: "warning", confirmButtonText: "确认删除", cancelButtonText: "取消" },
  );
  try {
    okOrThrow(await Api.deleteChannelModel(provider, row.id));
    await loadList(selectedName.value);
    ElMessage.success("模型已删除");
  } catch (error) { ElMessage.error(apiError(error)); }
}
async function setPrimary(row) {
  try { okOrThrow(await Api.setPrimaryModel(row.fullname)); await loadList(selectedName.value); ElMessage.success(props.desktopSettings ? "全局默认模型已更新" : "主力模型已更新"); }
  catch (error) { ElMessage.error(apiError(error)); }
}
async function confirmSetPrimary(row) {
  if (row?.primary) return;
  if (props.desktopSettings) {
    await ElMessageBox.confirm(`将「${row.fullname}」设为全局默认模型？`, "确认设置全局默认模型", { type: "warning", confirmButtonText: "设为全局默认", cancelButtonText: "取消" });
  } else {
    await ElMessageBox.confirm(`将「${modelDisplayName(row)}」设为主力模型？`, "确认设置主力", { type: "warning", confirmButtonText: "设为主力", cancelButtonText: "取消" });
  }
  await setPrimary(row);
}






async function testModel(row) {
  if (!selectedName.value || !row?.id) return;
  const key = `model:${row.fullname}`;
  testing[key] = true;
  try {
    const data = okOrThrow(await Api.testChannelModel(selectedName.value, row.id));
    testTitle.value = `模型测试：${row.fullname}`;
    testResults.value = data.result ? [data.result] : [];
    if (props.desktopSettings) desktopProbe.results = testResults.value;
    else testDialog.value = true;
    ElMessage[data.result?.ok ? 'success' : 'warning'](data.result?.ok ? '模型测试通过' : '模型测试返回异常');
  } catch (error) { ElMessage.error(apiError(error)); }
  finally { testing[key] = false; }
}
function clearChannelTestPoller(key) {
  const timer = channelTestPollers.get(key);
  if (timer) window.clearTimeout(timer);
  channelTestPollers.delete(key);
}
function scheduleChannelTestPoll(provider, jobUuid, key) {
  clearChannelTestPoller(key);
  channelTestPollers.set(key, window.setTimeout(async () => {
    try {
      const data = okOrThrow(await Api.channelTestStatus(provider, jobUuid));
      if (disposed) return;
      testResults.value = data.results || [];
      if (props.desktopSettings) desktopProbe.results = testResults.value;
      const done = data.status === "completed" || data.status === "failed" || data.status === "cancelled";
      if (!done) {
        scheduleChannelTestPoll(provider, jobUuid, key);
        return;
      }
      testing[key] = false;
      clearChannelTestPoller(key);
      if (props.desktopSettings) desktopProbe.running = false;
      ElMessage[data.okAll ? 'success' : 'warning'](data.okAll ? '渠道全部模型测试通过' : '渠道测试存在异常');
    } catch (error) {
      testing[key] = false;
      clearChannelTestPoller(key);
      if (props.desktopSettings) Object.assign(desktopProbe, { running: false, error: apiError(error) });
      ElMessage.error(apiError(error));
    }
  }, 1200));
}
async function testChannel() {
  if (!selectedName.value) return;
  const provider = selectedName.value;
  const key = `channel:${provider}`;
  testing[key] = true;
  clearChannelTestPoller(key);
  try {
    const data = okOrThrow(await Api.testChannel(provider));
    testTitle.value = `渠道测试：${provider}`;
    testResults.value = [];
    if (disposed) return;
    if (props.desktopSettings) desktopProbe.total = data.total || desktopProbe.total;
    else testDialog.value = true;
    ElMessage.success(`渠道测试已开始（0/${data.total || 0}）`);
    scheduleChannelTestPoll(provider, data.jobUuid, key);
  } catch (error) {
    testing[key] = false;
    ElMessage.error(apiError(error));
  }
}
async function persistProviderOrder() {
  try { okOrThrow(await Api.reorderChannels(providers.value.map((p) => p.name))); await loadList(selectedName.value); }
  catch (error) { ElMessage.error(apiError(error)); await loadList(selectedName.value); }
}
function endModelScroll() {
  finishModelScroll();
  return persistModelOrder();
}
async function persistModelOrder() {
  const models = selectedProvider.value?.models || [];
  try { okOrThrow(await Api.reorderChannelModels(selectedName.value, models.map((m) => m.id))); await loadList(selectedName.value); }
  catch (error) { ElMessage.error(apiError(error)); await loadList(selectedName.value); }
}
// Independent desktop settings reuse the same API, payloads, validation and
// dialogs. The grid owns browsing state; actions use the exact provider/model
// that launched them, including a nonselected group's context menu.
const desktopFormat = {
  num: fmtNum, money: fmtMoney, compact: fmtCompact, rate: successRate, tokens: tokenTotals, tps: fmtTps,
  protocol: protocolLabel, tiers: modelTiers, placeholder: isPlaceholderDefaultModel, modalities: formatModalities,
  cost: formatCost, level: thinkingLevelLabel, isDefault: isDefaultThinkingLevel, thinkingBusy: isDefaultThinkingUpdating,
};
const desktopDialog = computed(() => providerDialog.value || modelDialog.value || batchModelsDevDialog.value);
const desktopSaving = computed(() => modelSaving.value || providerSaving.value || batchModelsDevSyncing.value);
const desktopBusy = computed(() => loading.value || desktopSaving.value || desktopActionPending.value);
const desktopDialogAttrs = computed(() => props.desktopSettings ? {
  appendToBody: false, modalClass: 'cw-overlay', lockScroll: false, destroyOnClose: true,
  closeOnClickModal: false, beforeClose: closeDesktopDialog, onClosed: () => desktopWorkspace.value?.restoreFocus(),
} : {});
function desktopSelect(provider) {
  if (desktopDialog.value) return;
  selectedName.value = provider?.name || '';
  detail.value = provider ? { provider: markRaw(provider) } : null;
}
async function loadDesktopChannels() {
  const request = ++desktopRead;
  const current = () => !disposed && request === desktopRead;
  loading.value = true;
  desktopError.value = '';
  try {
    const data = okOrThrow(await Api.channels());
    if (!current()) return;
    overview.value = data.overview || { stats: {} };
    primaryModel.value = data.primaryModel || '';
    if (data.modelsDev) modelsDev.value = data.modelsDev;
    await readChannelGroups(items(data), primaryModel.value, current, snapshot => {
      // Desktop snapshots are immutable. Do not deeply proxy thousands of price tables.
      providers.value = markRaw(snapshot);
      loading.value = false;
    });
  } catch (error) {
    if (!current()) return;
    desktopError.value = apiError(error);
    ElMessage.error(desktopError.value);
  } finally { if (current()) loading.value = false; }
}
let desktopDraft = '';
function draftText() {
  if (providerDialog.value) return JSON.stringify([providerForm, providerModelItems.value.map(m => [m.id, m.name, m.checked]), providerNewPrimary.value]);
  if (modelDialog.value) return JSON.stringify([modelForm, desktopFast]);
  return '';
}
function hasDesktopEdits() {
  return (modelDialog.value || providerDialog.value) && desktopDraft && desktopDraft !== draftText();
}
function guardDesktopUnload(event) {
  if (props.desktopSettings ? hasDesktopEdits() : !event.isTrusted && (providerDialog.value || modelDialog.value || modelSaving.value || providerSaving.value)) event.preventDefault();
}
async function closeDesktopDialog(done) {
  if (desktopSaving.value) return;
  if (hasDesktopEdits()) {
    try {
      await ElMessageBox.confirm('尚未保存的表单内容将丢失。', '放弃本次编辑？', { type:'warning', confirmButtonText:'放弃编辑', cancelButtonText:'继续编辑' });
    } catch { return; }
  }
  if (done) done();
  else providerDialog.value = modelDialog.value = batchModelsDevDialog.value = false;
}
async function saveDesktopProvider() {
  const name = providerForm.name.trim();
  const rows = providerTextMode.value ? parseModelsTextLocal(providerForm.modelsText) : providerCheckedItems.value;
  if (providerMode.value === 'edit' && rows.length) {
    const keep = new Set(rows.map(m => m.id));
    const removed = selectedProvider.value.models.filter(m => !keep.has(m.id));
    if (removed.length) {
      try {
        await ElMessageBox.confirm(`将移除 ${removed.length} 个模型：${removed.slice(0,3).map(m => m.id).join('、')}${removed.length > 3 ? ' 等' : ''}。`,
          '确认移除未选模型？', { type:'warning', confirmButtonText:'保存并移除', cancelButtonText:'取消' });
      } catch { return; }
    }
  }
  await saveProvider();
  if (!providerDialog.value) desktopWorkspace.value?.saved(name);
}
async function runDesktopAction(action, provider, row, value) {
  if (desktopDialog.value || desktopBusy.value) return;
  if (provider && (!providers.value.includes(provider) || provider.pending || provider.readError || (row && !provider.models.includes(row)))) {
    ElMessage.warning('渠道已变化或尚未就绪，请重新选择');
    return;
  }
  if (provider) desktopSelect(provider);
  if (action === 'probe' || action === 'test-channel') {
    if (desktopProbe.running) return;
    Object.assign(desktopProbe, { title: row?.fullname || provider.name, visible: true, running: true, total: row ? 1 : provider.models.length, results: [], error: '' });
    if (row) await testModel(row); else await testChannel();
    if (row || !testing[`channel:${provider.name}`]) {
      desktopProbe.running = false;
      if (!desktopProbe.results.length) desktopProbe.error = '未获得测试结果';
    }
    return;
  }
  desktopActionPending.value = true;
  desktopDraft = '';
  try {
    switch (action) {
      case 'new-channel': openCreateProvider(); break;
      case 'edit-channel': case 'pull': openEditProvider(); break;
      case 'delete-channel': if (!provider.primary) await removeProvider(); break;
      case 'new-model': openCreateModel(); break;
      case 'edit-model': case 'sync':
        if (action === 'sync' && row.modelsDev?.bound) await syncModelFromModelsDev(row);
        else {
          openEditModel(row);
          modelForm.cost = cloneCostTable(row.cost);
        }
        break;
      case 'batch': void openModelsDevBatch(); break;
      case 'copy': await copyModelMetadata(row); break;
      case 'paste': if (canPasteMetadataTo(row)) await pasteCopiedMetadataToModel(row); break;
      case 'delete-model': if (!row.primary) await removeModel(row); break;
      case 'primary': if (provider.enabled) await confirmSetPrimary(row); break;
      case 'level': await confirmSetDefaultThinkingLevel(row, value); break;
      case 'refresh': await loadList(); break;
      case 'catalog': await refreshModelsDev(); await loadList(); break;
      case 'reorder':
        if (provider) okOrThrow(await Api.reorderChannelModels(provider.name, value));
        else okOrThrow(await Api.reorderChannels(value));
        await loadList();
        break;
    }
    if (modelDialog.value || providerDialog.value) {
      await nextTick();
      desktopDraft = draftText();
      if (action === 'pull') {
        void fetchProviderModels();
        desktopHost.value?.querySelector('.provider-model-toolbar')?.scrollIntoView({block:'start'});
      }
    }
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') ElMessage.error(apiError(error));
  } finally { desktopActionPending.value = false; }
}
if (props.desktopSettings) {
  // Keep the actual draft (including invalid JSON text) here, not inside an
  // active focus trap or a teleported select panel on a hidden settings tab.
  let dialogScroll = 0, focusIndex = -1;
  const fields = body => [...body.querySelectorAll('input,textarea,select')];
  function rememberDialog(event) {
    if (!desktopActive.value || !desktopDialog.value) return;
    const body = event.target.closest('.channels-dialog .el-dialog__body');
    if (!body) return;
    dialogScroll = body.scrollTop;
    if (event.type === 'focusin') focusIndex = fields(body).indexOf(event.target);
  }
  watch(desktopDialog, () => { dialogScroll = 0; focusIndex = -1; });
  onMounted(() => {
    desktopHost.value.addEventListener('scroll', rememberDialog, true);
    desktopHost.value.addEventListener('focusin', rememberDialog);
  });
  onBeforeUnmount(() => {
    desktopHost.value?.removeEventListener('scroll', rememberDialog, true);
    desktopHost.value?.removeEventListener('focusin', rememberDialog);
  });
  onDeactivated(() => { desktopActive.value = false; });
  onActivated(async () => {
    desktopActive.value = true;
    if (!desktopDialog.value) return;
    await nextTick();
    requestAnimationFrame(() => {
      const body = desktopHost.value?.querySelector('.channels-dialog .el-dialog__body');
      if (!body || !desktopActive.value) return;
      body.scrollTop = dialogScroll;
      fields(body)[focusIndex]?.focus({ preventScroll:true });
    });
  });
  // null means legacy Fast; an explicitly empty overlay is different from null.
  watch([modelDialog, () => modelForm.fastRequest], ([open, request]) => {
    if (!open) return;
    desktopFast.body = request ? JSON.stringify(request.body || {}, null, 2) : '';
    desktopFast.headers = request ? JSON.stringify(request.headers || {}, null, 2) : '';
  });
  watch(batchModelsDevDialog, open => {
    if (open) return;
    ++batchSession;
    ++batchModelsDevPreviewRequest;
    batchModelsDevLoading.value = false;
  });
  watch(modelDialog, open => {
    if (!open) cancelModelMatch();
    ++modelCatalogSearchSeq;
    modelCatalogSearching.value = false;
    modelCatalogResults.value = [];
  });
}
onMounted(() => {
  window.addEventListener('beforeunload', guardDesktopUnload);
  if (props.desktopSettings) {
    void loadList();
    return;
  }
  void loadModelsDevProviders(); void loadList();
  window.addEventListener('resize', scheduleModelSearchViewport);
  window.visualViewport?.addEventListener('resize', scheduleModelSearchViewport);
  window.visualViewport?.addEventListener('scroll', scheduleModelSearchViewport);
});
onBeforeUnmount(() => {
  disposed = true;
  window.removeEventListener('beforeunload', guardDesktopUnload);
  ++desktopRead;
  invalidateProviderFetch();
  window.removeEventListener('resize', scheduleModelSearchViewport);
  window.visualViewport?.removeEventListener('resize', scheduleModelSearchViewport);
  window.visualViewport?.removeEventListener('scroll', scheduleModelSearchViewport);
  if (searchViewportTimer) window.clearTimeout(searchViewportTimer);
  if (modelIdMatchTimer) window.clearTimeout(modelIdMatchTimer);
  if (modelCatalogSearchTimer) window.clearTimeout(modelCatalogSearchTimer);
  for (const timer of batchRowSearchTimers.values()) window.clearTimeout(timer);
  batchRowSearchTimers.clear();
  finishModelScroll();
  for (const key of channelTestPollers.keys()) clearChannelTestPoller(key);
});
</script>

<template>
  <div ref="desktopHost" class="channels-view settings-ui h-full flex flex-col bg-macbg" :class="{'is-model-search': modelSearchMode, 'channels-window':props.desktopSettings}" v-loading="loading">
    <component v-if="props.desktopSettings" :is="DesktopChannels" ref="desktopWorkspace"
      :providers="providers" :primary="primaryModel" :overview="overviewStats" :catalog="modelsDev" :refreshing="modelsDevRefreshing"
      :format="desktopFormat" :run="runDesktopAction" :busy="desktopBusy" :dialog="desktopDialog" :error="desktopError" :probe="desktopProbe"
      :copied="copiedModelMetadataSource" @select="desktopSelect" @dismiss-probe="desktopProbe.visible = false" />
    <template v-else>
    <header class="settings-page-header channels-header h-14 shrink-0 flex items-center justify-between px-3 sm:px-6 border-b border-macborder bg-ob-surface/75 backdrop-blur">
      <div class="channels-heading flex items-center gap-2 min-w-0">
        <h1 class="text-base font-semibold whitespace-nowrap">渠道管理</h1>
        <span class="hidden md:inline text-xs text-macsub truncate">模型渠道、默认模型、连通性测试与费用配置</span>
      </div>
      <div class="channels-mobile-header-actions mobile-channel-only">
        <button type="button" class="channel-quiet-control text-xs" :class="{ 'is-selected': channelOverviewOpen }" :aria-expanded="channelOverviewOpen" aria-controls="channels-cumulative-stats" @click="channelOverviewOpen = !channelOverviewOpen">统计</button>
        <button type="button" class="channel-quiet-control text-xs" :class="{ 'is-selected': channelToolsOpen }" :aria-expanded="channelToolsOpen" aria-controls="channels-management-tools" @click="channelToolsOpen = !channelToolsOpen">管理<ChevronDown class="channel-chevron ob-action-icon" :class="{ 'is-open': channelToolsOpen }" aria-hidden="true" /></button>
      </div>
      <div id="channels-management-tools" class="channels-toolbar flex items-center gap-1.5 sm:gap-2 shrink-0" :class="{ 'is-open': channelToolsOpen }">
        <!-- 元数据状态与刷新一体化：去歧义，状态清晰 -->
        <button
          class="channels-metadata mac-toolbar-button flex items-center gap-1.5 text-xs"
          :class="{ 'is-muted': !modelsDev.available }"
          :disabled="modelsDevRefreshing"
          :title="modelsDev.lastError || '点击立即刷新公共模型元数据目录'"
          @click="refreshModelsDev"
        >
          <span class="inline-block w-1.5 h-1.5 rounded-full" :class="modelsDev.available ? 'bg-ob-success' : 'bg-ob-muted'"></span>
          <span>元数据 · {{ modelsDevStatusText }}</span>
          <RefreshCw class="ob-action-icon" :class="{ 'animate-spin': modelsDevRefreshing }" aria-hidden="true" />
        </button>
        <!-- 刷新渠道数据按钮：带明确文字 -->
        <button
          class="channels-refresh mac-toolbar-button flex items-center gap-1 text-xs"
          aria-label="刷新渠道"
          :disabled="loading"
          title="重新加载渠道配置与调用统计"
          @click="loadList()"
        >
          <RefreshCw class="ob-action-icon" :class="{ 'animate-spin': loading }" aria-hidden="true" />
          <span class="channels-refresh-label hidden sm:inline">刷新渠道</span>
        </button>
        <!-- 添加渠道主按钮 -->
        <button class="channels-add mac-toolbar-button mac-primary-button" @click="openCreateProvider"><Plus class="ob-action-icon" aria-hidden="true" />添加渠道</button>
      </div>
    </header>

    <!-- 累计统计概览：扁平精简单行条，高度仅38px，极大释放主视区空间 -->
    <section id="channels-cumulative-stats" class="channels-overview px-3 sm:px-6 shrink-0" :class="{ 'is-open': channelOverviewOpen }" aria-label="渠道累计统计">
      <div class="channels-overview-panel mac-panel mac-shadow px-3 sm:px-4 py-2 flex items-center justify-between gap-3 overflow-x-auto text-xs scrollbar-none bg-ob-surface/80">
        <div class="channels-overview-grid flex items-center gap-4 sm:gap-7 shrink-0 divide-x divide-ob-border/80">
          <div class="flex items-center gap-2">
            <span class="text-macsub text-xs">模型总数</span>
            <strong class="font-semibold text-ob-strong">{{ fmtNum(totalModels) }}</strong>
          </div>
          <div class="flex items-center gap-2 pl-4 sm:pl-7">
            <span class="text-macsub text-xs">调用质量</span>
            <strong class="font-semibold text-ob-strong">{{ successRate(overviewStats) }}</strong>
            <span class="text-ob-muted text-xs">({{ fmtNum(overviewStats.calls || 0) }}次)</span>
          </div>
          <div class="flex items-center gap-2 pl-4 sm:pl-7">
            <span class="text-macsub text-xs">Tokens</span>
            <strong class="font-semibold text-ob-strong" :title="overviewCards[1]?.total?.title">{{ overviewCards[1]?.total?.compact || '0' }}</strong>
            <span class="text-ob-muted text-xs hidden sm:inline">(入 {{ overviewCards[1]?.input?.compact }} · 缓 {{ overviewCards[1]?.pct }})</span>
          </div>
          <div class="flex items-center gap-2 pl-4 sm:pl-7">
            <span class="text-macsub text-xs">吞吐速度</span>
            <strong class="font-semibold text-ob-strong">{{ fmtTps(overviewStats.avg_tps) }}</strong>
            <span class="text-ob-muted text-xs hidden sm:inline">(峰值 {{ fmtTps(overviewStats.peak_tps) }})</span>
          </div>
          <div class="flex items-center gap-2 pl-4 sm:pl-7">
            <span class="text-macsub text-xs">总花费</span>
            <strong class="font-semibold text-ob-success">{{ fmtMoney(overviewStats.cost_usd) }}</strong>
          </div>
        </div>
        <div class="text-xs text-ob-muted shrink-0 hidden lg:block">全渠道累计</div>
      </div>
    </section>


    <!-- 移动端渠道横向快捷切换栏 (仅在 lg:hidden 窄屏显示) -->
    <div class="channels-switcher lg:hidden flex items-center gap-2 overflow-x-auto px-3 py-2 border-b border-macborder bg-ob-surface/70 backdrop-blur shrink-0">
      <button
        v-for="p in providers"
        :key="p.name"
        type="button"
        class="mobile-channel-pill"
        :class="{ 'is-active': selectedName === p.name }"
        @click="loadProvider(p.name)"
      >
        <span class="provider-avatar-mini" :class="providerTone(p)">{{ providerInitial(p) }}</span>
        <span class="mobile-pill-name">{{ p.name }}</span>
        <span v-if="p.primary" class="role-badge-dot is-primary" title="主力">主</span>

        <span v-if="!p.enabled" class="role-badge-dot is-muted" title="停用">停</span>
      </button>
      <button class="mobile-channel-pill-add" title="添加渠道" aria-label="添加渠道" @click="openCreateProvider"><Plus class="ob-action-icon" aria-hidden="true" />渠道</button>
    </div>

    <!-- 主工作区 -->
    <div class="channels-workspace flex-1 min-h-0 flex flex-col lg:grid lg:grid-cols-[248px_minmax(0,1fr)] xl:grid-cols-[270px_minmax(0,1fr)] gap-4 p-3 sm:p-4 lg:px-6 pb-6">
      <!-- 左侧渠道列表 -->
      <aside class="mac-panel mac-shadow min-h-0 overflow-hidden hidden lg:flex flex-col">
        <div class="p-3 border-b border-macborder/70 flex items-center justify-between text-xs font-semibold text-ob-text bg-ob-surface/50">
          <span>渠道列表 ({{ providers.length }})</span>
          <span class="text-xs font-normal text-ob-muted">拖动排序</span>
        </div>
        <div v-if="!providers.length" class="flex-1 min-h-0 p-6 text-center text-sm text-macsub">暂无渠道</div>
        <draggable v-else :list="providers" item-key="name" handle=".drag-handle" ghost-class="drag-ghost" class="channel-list-scroll" @end="persistProviderOrder">
          <template #item="{ element: p }">
            <div class="provider-row mb-1 rounded-xl transition-colors" :class="selectedName === p.name ? 'is-active' : ''">
              <button class="drag-handle" title="拖动排序" aria-label="拖动排序"><GripVertical class="ob-action-icon" aria-hidden="true" /></button>
              <button class="provider-main" @click="loadProvider(p.name)">
                <span class="provider-avatar" :class="providerTone(p)"><span>{{ providerInitial(p) }}</span></span>
                <span class="min-w-0 flex-1">
                  <span class="flex min-w-0 items-center gap-1.5">
                    <span class="truncate text-sm font-medium text-ob-strong">{{ p.name }}</span>
                    <span v-if="!p.enabled" class="mini-chip is-muted">停用</span>
                    <span v-if="p.primary" class="mini-chip is-highlight-primary">主力</span>

                  </span>
                  <span class="mt-0.5 block truncate text-xs text-ob-subtle">{{ protocolLabel(p.protocol) }} · {{ p.modelCount }} 模型</span>
                  <span class="mt-1 flex items-center justify-between gap-2 text-xs text-ob-muted">
                    <span>{{ p.stats?.calls || 0 }} 调用 · {{ successRate(p.stats) }}</span>
                    <span>{{ fmtMoney(p.stats?.cost_usd) }}</span>
                  </span>
                </span>
              </button>
            </div>
          </template>
        </draggable>
      </aside>

      <!-- 右侧详情与模型列表 -->
      <section class="channel-detail min-h-0 flex-1 flex flex-col" v-loading="detailLoading">
        <div v-if="!selectedProvider" class="mac-panel p-10 text-center text-sm text-macsub">
          选择渠道查看详情
          <div class="channel-empty-actions mobile-channel-only">
            <select v-if="providers.length" class="mac-input" aria-label="切换渠道" :value="selectedName" @change="loadProvider($event.target.value)"><option value="" disabled>选择渠道</option><option v-for="p in providers" :key="p.name" :value="p.name">{{ p.name }}{{ !p.enabled ? '（停用）' : '' }}</option></select>
            <button class="mac-small-button mac-primary-button" @click="openCreateProvider"><Plus class="ob-action-icon" aria-hidden="true" />添加渠道</button>
          </div>
        </div>
        <div v-else ref="channelDetailStack" class="channel-detail-stack h-full min-h-0 flex flex-col gap-3 sm:gap-4">
          <!-- 渠道基本信息卡片：URL与Key并排，4项统计严格等高 -->
          <div class="channel-overview-card mac-panel mac-shadow p-4 sm:p-5 shrink-0" :class="{ 'is-open': providerDetailsOpen }">
            <div class="channel-overview-layout flex flex-col sm:flex-row sm:items-start justify-between gap-4">
              <div class="min-w-0 flex-1">
                <div class="channel-identity flex flex-wrap items-center gap-2">
                  <span class="provider-avatar provider-avatar--lg" :class="providerTone(selectedProvider)"><span>{{ providerInitial(selectedProvider) }}</span></span>
                  <h2 class="channel-desktop-name text-base font-semibold text-ob-strong break-all">{{ selectedProvider.name }}</h2>
                  <div class="channel-mobile-picker mobile-channel-only">
                    <span class="text-xs text-macsub">当前渠道 · {{ providers.length }}</span>
                    <label class="channel-provider-select">
                      <select class="text-sm font-semibold" aria-label="切换渠道" :value="selectedName" @change="loadProvider($event.target.value)">
                        <option v-for="p in providers" :key="p.name" :value="p.name">{{ p.name }}{{ !p.enabled ? '（停用）' : '' }}</option>
                      </select>
                      <ArrowRightLeft class="ob-action-icon channel-switch-icon" aria-hidden="true" />
                    </label>
                  </div>
                  <button type="button" class="channel-provider-toggle channel-quiet-control mobile-channel-only text-xs" :aria-expanded="providerDetailsOpen" aria-controls="channel-provider-details channel-provider-actions" @click="providerDetailsOpen = !providerDetailsOpen">详情<ChevronDown class="channel-chevron ob-action-icon" :class="{ 'is-open': providerDetailsOpen }" aria-hidden="true" /></button>
                  <div class="channel-identity-badges">
                    <span class="mini-chip" :class="selectedProvider.enabled ? 'is-enabled' : 'is-muted'">{{ selectedProvider.enabled ? '已启用' : '已停用' }}</span>
                    <span class="mini-chip">{{ protocolLabel(selectedProvider.protocol) }}</span>
                    <span v-if="selectedProvider.primary" class="role-badge role-badge--primary">★ 承载主力模型</span>
                  </div>
                </div>
                <div id="channel-provider-details" class="channel-provider-details">
                <!-- URL与Key并排在同一行，告别空旷 -->
                <div class="channel-connection mt-2.5 grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-1 text-xs text-ob-subtle">
                  <div class="channel-kv truncate"><span>URL</span><code :title="selectedProvider.baseUrl">{{ selectedProvider.baseUrl }}</code></div>
                  <div class="channel-kv truncate"><span>Key</span><code :title="selectedProvider.apiKeyMasked">{{ selectedProvider.apiKeyMasked || '未配置' }}</code></div>
                </div>
                <!-- 渠道统计4块完全等高对齐 -->
                <div class="metric-strip provider-metrics mt-3">
                  <div class="metric-card metric-card--unified">
                    <span>TOKENS</span>
                    <strong>{{ overviewTokenMetric(selectedProvider).total }}</strong>
                    <em>入 {{ overviewTokenMetric(selectedProvider).input }} · 缓 {{ overviewTokenMetric(selectedProvider).pct }}</em>
                  </div>
                  <div class="metric-card metric-card--unified">
                    <span>调用质量</span>
                    <strong>{{ successRate(selectedProvider.stats) }}</strong>
                    <em>{{ (selectedProvider.stats?.calls || 0) }} 次调用</em>
                  </div>
                  <div class="metric-card metric-card--unified">
                    <span>吞吐速度</span>
                    <strong>{{ fmtTps(selectedProvider.stats?.avg_tps) }}</strong>
                    <em>峰值 {{ fmtTps(selectedProvider.stats?.peak_tps) }}</em>
                  </div>
                  <div class="metric-card metric-card--unified">
                    <span>累计消费</span>
                    <strong>{{ fmtMoney(selectedProvider.stats?.cost_usd) }}</strong>
                    <em>渠道累计</em>
                  </div>
                </div>
              </div>
              </div>
              <div id="channel-provider-actions" class="channel-actions flex flex-wrap sm:flex-nowrap justify-start sm:justify-end gap-2 shrink-0 pt-1">
                <button class="mac-small-button" :disabled="testing[`channel:${selectedName}`]" @click="testChannel"><Zap class="ob-action-icon" aria-hidden="true" />{{ testing[`channel:${selectedName}`] ? '测试中…' : '测试渠道' }}</button>
                <button class="mac-small-button" @click="openEditProvider"><SquarePen class="ob-action-icon" aria-hidden="true" />编辑</button>
                <button class="mac-small-button is-danger" @click="removeProvider"><Trash2 class="ob-action-icon" aria-hidden="true" />删除</button>
              </div>
            </div>
          </div>

          <!-- 模型列表区：自适应 3~4 列网格，分组结构清晰 -->
          <div class="channel-models-panel mac-panel mac-shadow overflow-hidden flex flex-col min-h-0 flex-1">
            <div v-if="modelSearchMode" class="channel-search-context">
              <div><strong>{{ selectedProvider.name }}</strong><span>{{ filteredModels.length }} 个匹配模型</span></div>
              <button type="button" class="channel-quiet-control" @click="finishModelSearch">完成</button>
            </div>
            <div class="channel-models-header flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 border-b border-macborder px-4 sm:px-5 py-3 shrink-0">
              <div class="channel-models-heading flex items-center gap-2.5 flex-wrap">
                <div class="channel-models-title">
                  <h3 class="text-base font-semibold whitespace-nowrap">模型列表</h3>
                  <span class="mini-chip">{{ (selectedProvider.models || []).length }} 个模型</span>
                </div>
                <div class="channel-model-search relative min-w-[140px] sm:min-w-[190px]">
                  <input
                    ref="modelSearchInput"
                    v-model="modelSearchQuery"
                    @focus="beginModelSearch()"
                    @keydown.esc="finishModelSearch"
                    class="mac-input h-7 text-xs pl-7 pr-6"
                    placeholder="搜索模型 ID / 名称…"
                    aria-label="搜索模型 ID / 名称"
                  />
                  <span class="absolute left-2.5 top-1/2 -translate-y-1/2 text-ob-muted text-xs pointer-events-none"><Search class="ob-action-icon" aria-hidden="true" /></span>
                  <button
                    v-if="modelSearchQuery"
                    aria-label="清空模型搜索"
                    class="absolute right-2 top-1/2 -translate-y-1/2 text-ob-muted hover:text-ob-subtle text-xs px-1"
                    @click="modelSearchQuery = ''"
                  ><X class="ob-action-icon" aria-hidden="true" /></button>
                </div>
              </div>
              <div class="channel-models-actions flex items-center gap-2 flex-wrap">
                <button class="channel-batch-sync mac-small-button" :class="{ 'is-highlight-sync': unboundModels.length }" :disabled="!modelsDev.available || batchModelsDevLoading" title="一键补全或批量同步元数据" aria-label="批量同步元数据" @click="openModelsDevBatch"><RefreshCw class="ob-action-icon" aria-hidden="true" /><span class="channel-batch-desktop-label">{{ batchModelsDevLoading ? '匹配中…' : (unboundModels.length ? `一键补全元数据 (${unboundModels.length})` : '批量同步元数据') }}</span><span class="mobile-channel-only">{{ batchModelsDevLoading ? '匹配中…' : (unboundModels.length ? `补全元数据 (${unboundModels.length})` : '同步元数据') }}</span></button>

                <button class="mac-small-button mac-primary-button" @click="openCreateModel"><Plus class="ob-action-icon" aria-hidden="true" />添加模型</button>
              </div>
            </div>

            <div v-if="placeholderDefaultModels.length && modelsDev.available" class="default-spec-banner">
              <span class="default-spec-banner-text">当前有 <strong>{{ placeholderDefaultModels.length }}</strong> 个模型正在使用默认规格（128K / 8.2K），可能影响长上下文与计费显示。</span>
              <button type="button" class="default-spec-banner-btn" :disabled="batchModelsDevLoading" @click="openModelsDevBatch">去一键补全<ArrowRight class="ob-action-icon" aria-hidden="true" /></button>
            </div>

            <div v-if="!(selectedProvider.models || []).length" class="channel-model-empty flex-1 min-h-0 p-8 text-center text-sm text-macsub">该渠道暂无模型，点击右上角「添加模型」添加。</div>
            <div v-else-if="!filteredModels.length" class="channel-model-empty flex-1 min-h-0 p-8 text-center text-sm text-macsub">未找到匹配「{{ modelSearchQuery }}」的模型</div>
            <draggable
              v-else
              ref="modelScrollList"
              :list="modelSearchQuery ? filteredModels : selectedProvider.models"
              item-key="id"
              handle=".model-drag"
              ghost-class="drag-ghost"
              chosen-class="model-sort-chosen"
              class="model-list-scroll model-grid-responsive p-3 sm:p-4"
              :disabled="Boolean(modelSearchQuery)"
              :scroll="true"
              :force-auto-scroll-fallback="true"
              :scroll-sensitivity="80"
              :scroll-speed="18"
              :bubble-scroll="true"
              :scroll-fn="scrollModelsWithinStack"
              @start="startModelScroll"
              @end="endModelScroll"
            >
              <template #item="{ element: row }">
                <article class="model-card" :data-ob-key="'model:' + (row.fullname || `${selectedName}/${row.id}`)" :class="{ 'is-primary-card': row.primary }">
                  <!-- 1. 头部：把手 + 显示名与ID同行 + 状态药丸 -->
                  <div class="model-head">
                    <button type="button" class="model-drag" :disabled="Boolean(modelSearchQuery)" :aria-label="`拖动排序：${modelDisplayName(row)}`" :title="modelSearchQuery ? '搜索状态下暂停拖动' : '拖动排序'"><GripVertical class="ob-action-icon model-drag-grip" aria-hidden="true" /></button>
                    <div class="model-title-block">
                      <div class="model-title-row">
                        <div class="min-w-0 flex-1 pr-2">
                          <button class="model-title model-title-button truncate block" :title="hasCustomModelName(row) ? `ID: ${row.id}` : modelDisplayName(row)" @click="openEditModel(row)">
                            {{ modelDisplayName(row) }}
                          </button>
                        </div>
                        <!-- 核心功能点高亮区域：主力设置 -->
                        <div class="model-role-actions shrink-0" aria-label="模型角色管理">
                          <button
                            type="button"
                            class="role-pill role-pill--primary"
                            :class="{ 'is-active': row.primary }"
                            :title="row.primary ? '当前为全局主力模型' : '点击设为系统全局主力模型'"
                            @click="confirmSetPrimary(row)"
                          >
                            <svg viewBox="0 0 24 24" class="svg-icon-sm"><path d="M12 3.2l2.5 5.1 5.6.8-4 3.9.9 5.5-5-2.6-5 2.6.9-5.5-4-3.9 5.6-.8L12 3.2z"/></svg>
                            <span>{{ row.primary ? '主力模型' : '设为主力' }}</span>
                          </button>

                        </div>
                      </div>

                      <!-- 能力特征标签 -->
                      <div class="model-feature-strip mt-1.5">
                        <span v-for="feature in modelFeatures(row)" :key="feature.kind" class="feature-tag" :class="`feature-${feature.kind}`" :title="feature.label">
                          <svg v-if="feature.kind === 'multimodal'" viewBox="0 0 24 24" class="svg-icon-xs"><path d="M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zm1 2v8.3l3.2-3.1 2.4 2.2 3.8-4.4L19 14.2V7H6z"/></svg>
                          <svg v-else viewBox="0 0 24 24" class="svg-icon-xs"><path d="M13.4 2.8 5.2 13h5.5l-1 8.2 8.1-10.6h-5.4l1-7.8z"/></svg>
                          <span>{{ feature.label }}</span>
                        </span>
                        <span v-if="row.modelsDev?.bound" class="feature-tag feature-meta" :class="{ 'is-update': row.modelsDev.updateAvailable }" :title="`元数据: ${row.modelsDev.providerId}/${row.modelsDev.modelId}`">
                          <span>{{ row.modelsDev.providerId }}</span>
                        </span>
                        <button v-else-if="isPlaceholderDefaultModel(row)" type="button" class="feature-tag feature-default-spec" title="当前使用默认规格，点击匹配官方元数据" @click="openEditModel(row)">
                          <span>默认规格 · 点此匹配</span>
                        </button>
                        <button v-else type="button" class="feature-tag feature-unbound-meta" title="已有模型规格，可点击绑定目录补全费率" @click="openEditModel(row)">
                          <span>未绑目录 · 补费率</span>
                        </button>
                      </div>
                    </div>
                  </div>

                  <!-- 2. 分组一：【规格与费率】 (纯配置参数集中呈现，不再穿插) -->
                  <div class="model-group-block model-specs-group mt-3" :class="{ 'is-open': modelSectionOpen[modelSectionId(row, 'specs')] }">
                    <button type="button" class="model-section-toggle mobile-channel-only" :aria-expanded="Boolean(modelSectionOpen[modelSectionId(row, 'specs')])" :aria-controls="modelSectionId(row, 'specs')" @click="modelSectionOpen[modelSectionId(row, 'specs')] = !modelSectionOpen[modelSectionId(row, 'specs')]">
                      <span class="model-specs-summary text-xs"><span>上下文 <strong>{{ fmtCompact(row.contextWindow) }}</strong></span><span>输出 <strong>{{ fmtCompact(row.maxTokens) }}</strong></span></span>
                      <span class="model-section-label text-xs">规格与费率<ChevronDown class="channel-chevron ob-action-icon" :class="{ 'is-open': modelSectionOpen[modelSectionId(row, 'specs')] }" aria-hidden="true" /></span>
                    </button>
                    <div :id="modelSectionId(row, 'specs')" class="model-section-body">
                    <div class="group-header">规格与费率</div>
                    <div class="grid grid-cols-3 gap-1.5 text-xs">
                      <div class="soft-stat"><span>上下文</span><strong>{{ fmtCompact(row.contextWindow) }}</strong></div>
                      <div class="soft-stat"><span>最大输出</span><strong>{{ fmtCompact(row.maxTokens) }}</strong></div>
                      <div class="soft-stat"><span>压缩触发</span><strong>{{ row.rolloverTriggerTokens ? fmtCompact(row.rolloverTriggerTokens) : '按比例' }}</strong></div>
                    </div>
                    <div class="rate-row mt-2">
                      <span v-for="cost in modelCost(row)" :key="cost.label"><em>{{ cost.label }}</em><strong>${{ cost.value }}/1M</strong></span>
                    </div>
                    <div v-if="modelTiers(row).length" class="tier-row mt-1.5">
                      <span>阶梯价</span>
                      <em v-for="tier in modelTiers(row)" :key="tier.contextTokens">&gt;{{ fmtCompact(tier.contextTokens) }}：{{ tierRate(tier) }}</em>
                    </div>
                    <div v-if="(row.thinkingLevels || []).length" class="thinking-row mt-2">
                      <span>思考档位</span>
                      <div>
                        <button
                          v-for="lv in row.thinkingLevels"
                          :key="lv"
                          type="button"
                          class="thinking-level-chip"
                          :class="{ 'is-default': isDefaultThinkingLevel(row, lv) }"
                          :disabled="isDefaultThinkingUpdating(row)"
                          :title="isDefaultThinkingLevel(row, lv) ? '当前默认思考档位' : `设为默认思考档位：${thinkingLevelLabel(lv)}`"
                          @click="confirmSetDefaultThinkingLevel(row, lv)"
                        >{{ lv }}<b v-if="isDefaultThinkingLevel(row, lv)">默认</b></button>
                      </div>
                    </div>
                  </div>

                  </div>
                  <!-- Runtime totals are secondary to model identity and configuration on phones. -->
                  <div class="model-group-block model-runtime-group mt-2.5" :class="{ 'is-open': modelSectionOpen[modelSectionId(row, 'runtime')] }">
                    <button type="button" class="model-section-toggle mobile-channel-only" :aria-expanded="Boolean(modelSectionOpen[modelSectionId(row, 'runtime')])" :aria-controls="modelSectionId(row, 'runtime')" @click="modelSectionOpen[modelSectionId(row, 'runtime')] = !modelSectionOpen[modelSectionId(row, 'runtime')]">
                      <span class="model-runtime-summary text-xs">{{ fmtNum(row.stats?.calls || 0) }} 次调用<span aria-hidden="true">·</span><strong>{{ fmtMoney(row.stats?.cost_usd) }}</strong></span>
                      <span class="model-section-label text-xs">运行数据<ChevronDown class="channel-chevron ob-action-icon" :class="{ 'is-open': modelSectionOpen[modelSectionId(row, 'runtime')] }" aria-hidden="true" /></span>
                    </button>
                    <div :id="modelSectionId(row, 'runtime')" class="model-section-body">
                    <div class="group-header">运行数据</div>
                    <div class="grid grid-cols-2 gap-2">
                      <div class="model-stat-tile">
                        <span class="stat-k">调用量</span>
                        <div class="stat-v-row">
                          <strong class="stat-v">{{ fmtNum(row.stats?.calls || 0) }} 次</strong>
                          <span class="stat-tag">{{ successRate(row.stats) }}</span>
                        </div>
                      </div>
                      <div class="model-stat-tile">
                        <span class="stat-k">吞吐速度</span>
                        <div class="stat-v-row">
                          <strong class="stat-v">{{ fmtTps(row.stats?.avg_tps) }}</strong>
                          <span class="stat-sub">峰值 {{ fmtTps(row.stats?.peak_tps) }}</span>
                        </div>
                      </div>
                      <div class="model-stat-tile">
                        <span class="stat-k">Tokens 消耗</span>
                        <div class="stat-v-row">
                          <strong class="stat-v">{{ buildTokenMetric(row.stats).total.compact }}</strong>
                          <span class="stat-sub">入 {{ buildTokenMetric(row.stats).input.compact }} · 缓 {{ tokenTotals(row.stats).pct }}</span>
                        </div>
                      </div>
                      <div class="model-stat-tile">
                        <span class="stat-k">累计消费</span>
                        <div class="stat-v-row">
                          <strong class="stat-v stat-v--money">{{ fmtMoney(row.stats?.cost_usd) }}</strong>
                          <span class="stat-sub">模型累计</span>
                        </div>
                      </div>
                    </div>
                  </div>

                  <!-- 4. 底部操作栏：单行不折行，文案精炼对齐 -->
                  </div>
                  <div class="model-action-row mt-3" :class="{ 'has-sync': row.modelsDev?.bound }">
                    <div class="model-action-group">
                      <button class="model-action is-primary-action" :disabled="testing[`model:${row.fullname}`]" title="测试模型连通性" @click="testModel(row)"><Zap class="ob-action-icon" aria-hidden="true" />{{ testing[`model:${row.fullname}`] ? '测试中…' : '测试' }}</button>
                      <button class="model-action model-edit-action" title="编辑模型参数" @click="openEditModel(row)"><SquarePen class="ob-action-icon" aria-hidden="true" />编辑</button>
                      <button :id="modelSectionId(row, 'delete')" class="model-action is-danger" title="删除该模型" @click="removeModel(row)"><Trash2 class="ob-action-icon" aria-hidden="true" />删除</button>
                    </div>
                    <div :id="modelSectionId(row, 'actions')" class="model-action-group is-meta">
                      <button v-if="row.modelsDev?.bound" class="model-action model-sync-action" :disabled="modelsDevSyncing" title="从元数据目录同步配置" @click="syncModelFromModelsDev(row)">
                        <RefreshCw class="ob-action-icon" aria-hidden="true" />
                        {{ row.modelsDev.needsSync ? '首次同步' : (row.modelsDev.updateAvailable ? '同步更新' : '同步') }}
                      </button>
                      <button class="model-action model-copy-action" title="复制模型配置元数据" @click="copyModelMetadata(row)"><Copy class="ob-action-icon" aria-hidden="true" />复制</button>
                      <button v-if="canPasteMetadataTo(row)" :id="modelSectionId(row, 'paste')" class="model-action model-paste-action" title="粘贴元数据到该模型" @click="pasteCopiedMetadataToModel(row)"><ClipboardPaste class="ob-action-icon" aria-hidden="true" />粘贴</button>
                    </div>
                  </div>
                </article>
              </template>
            </draggable>
          </div>
        </div>
      </section>
    </div>
    </template>
    <template v-if="desktopActive">
    <el-dialog append-to-body v-bind="desktopDialogAttrs" v-model="providerDialog" @close="invalidateProviderFetch" top="6vh" class="settings-ui channels-dialog mac-dialog admin-dialog provider-editor-dialog" :title="providerMode === 'create' ? '添加渠道' : props.desktopSettings ? `${selectedName} 渠道属性` : '编辑渠道'" width="760px">
      <div class="dialog-grid">
        <label class="mac-field"><span>渠道名称</span><input v-model="providerForm.name" class="mac-input" placeholder="openai" @input="ensureProviderNewPrimary" /></label>
        <label class="mac-field"><span>协议</span><select v-model="providerForm.protocol" class="mac-input"><option value="chat">OpenAI Chat</option><option value="responses">OpenAI Responses</option><option value="anthropic">Anthropic</option></select></label>
        <label class="mac-field span-2"><span>Base URL</span><input v-model="providerForm.baseUrl" class="mac-input" placeholder="https://api.example.com/v1" /></label>
        <label class="mac-field span-2"><span>API Key</span><input v-model="providerForm.apiKey" class="mac-input" type="password" :placeholder="providerMode === 'edit' ? '留空表示不修改；获取模型时会复用已保存 Key' : '可留空'" /></label>
        <div class="mac-field span-2">
          <div class="field-row">
            <span>模型列表<template v-if="!providerTextMode && providerModelItems.length">（已选 {{ providerCheckedItems.length }} 个<template v-if="providerAutoMatchCount"> · {{ providerAutoMatchCount }} 个新增将自动写入元数据</template>）</template></span>
            <div class="provider-model-toolbar">
              <button type="button" class="mac-inline-button is-accent-inline" :disabled="fetchingModels" @click="fetchProviderModels">{{ fetchingModels ? '获取中…' : '获取模型列表' }}</button>
              <button type="button" class="mac-inline-button" @click="toggleProviderTextMode">{{ providerTextMode ? '返回勾选列表' : '文本模式' }}</button>
            </div>
          </div>
          <template v-if="providerTextMode">
            <textarea v-model="providerForm.modelsText" class="mac-textarea" rows="7" placeholder="gpt-5.4:GPT-5.4&#10;claude-sonnet-4-6:Claude Sonnet 4.6" @input="ensureProviderNewPrimary"></textarea>
            <p class="field-help">每行一个模型，格式：<code>id:显示名</code>，ID 中的冒号写成 <code>\:</code>；保存时会自动为新增模型匹配官方元数据。</p>
          </template>
          <template v-else>
            <div v-if="providerModelItems.length" class="provider-checklist-bar">
              <input v-model="providerModelSearch" class="mac-input provider-checklist-search" placeholder="筛选模型 ID / 名称…" />
              <button type="button" class="mac-inline-button" @click="checkAllProviderModels(true, props.desktopSettings ? providerVisibleModelItems : providerModelItems)">全选</button>
              <button type="button" class="mac-inline-button" @click="checkAllProviderModels(false, props.desktopSettings ? providerVisibleModelItems : providerModelItems)">清空</button>
            </div>
            <p v-if="props.desktopSettings && providerModelItems.length" class="field-help">只保存勾选项。全选和清空仅作用于筛选结果，不含上游本次未返回的项。</p>
            <p v-if="providerFetchHint" class="provider-fetch-hint">{{ providerFetchHint }}</p>
            <div v-if="providerVisibleModelItems.length" class="provider-checklist">
              <label v-for="item in providerVisibleModelItems" :key="item.id" class="provider-check-row" :class="{ 'is-removed': item.status === 'removed' }">
                <span class="provider-check-left">
                  <input v-model="item.checked" type="checkbox" @change="onProviderItemChecked" />
                  <span class="provider-check-info">
                    <span class="provider-check-title">
                      <strong>{{ item.name || item.id }}</strong>
                      <span v-if="item.status === 'new'" class="mini-chip is-info">{{ item.manual ? '手填' : '新增' }}</span>
                      <span v-else-if="item.status === 'removed'" class="mini-chip is-danger-chip">本次未返回</span>
                      <span v-if="providerCurrentPrimaryId && item.id === providerCurrentPrimaryId" class="mini-chip is-highlight-primary">当前主力</span>
                    </span>
                    <code class="provider-check-id">{{ item.id }}</code>
                  </span>
                </span>
                <span class="provider-check-meta">
                  <template v-if="item.existing && item.existingBound">
                    <span class="mini-chip is-enabled" :title="item.existingSource ? `已绑定 ${item.existingSource.providerId}/${item.existingSource.modelId}` : '已绑定元数据'">
                      已绑定 {{ item.existingSource ? (item.existingSource.modelId === item.id ? item.existingSource.providerId : `${item.existingSource.providerId}/${item.existingSource.modelId}`) : '目录' }}
                    </span>
                    <em v-if="item.existingSummary?.contextWindow">{{ fmtCompact(item.existingSummary.contextWindow) }} / {{ fmtCompact(item.existingSummary.maxTokens) }}<template v-if="item.existingSummary.reasoning"> · 推理</template></em>
                  </template>
                  <template v-else-if="item.existing">
                    <span class="mini-chip" :class="{ 'is-warn-chip': item.existingSummary?.placeholder }">{{ item.existingSummary?.placeholder ? '默认规格 · 未绑目录' : '已有规格 · 未绑目录' }}</span>
                    <em v-if="item.existingSummary?.contextWindow">{{ fmtCompact(item.existingSummary.contextWindow) }} / {{ fmtCompact(item.existingSummary.maxTokens) }}<template v-if="item.existingSummary.reasoning"> · 推理</template></em>
                  </template>
                  <template v-else-if="item.upstreamMetadata && item.match?.source">
                    <span class="mini-chip is-enabled">上游规格 + {{ item.match.source.providerName || item.match.source.providerId }}</span>
                    <em v-if="item.upstreamMetadata.contextWindow || item.match.summary?.contextWindow">{{ fmtCompact(item.upstreamMetadata.contextWindow || item.match.summary?.contextWindow) }} / {{ fmtCompact(item.upstreamMetadata.maxTokens || item.match.summary?.maxTokens) }}</em>
                  </template>
                  <template v-else-if="item.upstreamMetadata">
                    <span class="mini-chip is-enabled">上游自带规格</span>
                    <em v-if="item.upstreamMetadata.contextWindow">{{ fmtCompact(item.upstreamMetadata.contextWindow) }} / {{ fmtCompact(item.upstreamMetadata.maxTokens) }}</em>
                  </template>
                  <template v-else-if="item.match?.confidence === 'exact'">
                    <span class="mini-chip is-enabled">自动匹配 {{ item.match.source?.providerName || item.match.source?.providerId }}</span>
                    <em v-if="item.match.summary?.contextWindow">{{ fmtCompact(item.match.summary.contextWindow) }} / {{ fmtCompact(item.match.summary.maxTokens) }}</em>
                  </template>
                  <template v-else-if="item.match?.confidence === 'suggested'">
                    <span class="mini-chip is-info">建议 {{ item.match.source?.providerName || item.match.source?.providerId }} · 去后缀</span>
                    <em v-if="item.match.summary?.contextWindow">{{ fmtCompact(item.match.summary.contextWindow) }} / {{ fmtCompact(item.match.summary.maxTokens) }}</em>
                  </template>
                  <template v-else>
                    <span class="mini-chip is-warn-chip">未匹配 · 默认规格</span>
                  </template>
                </span>
              </label>
            </div>
            <div v-else class="provider-checklist-empty">
              {{ providerModelItems.length ? '没有符合筛选条件的模型' : '点击右上角「获取模型列表」拉取上游模型，或切换到「文本模式」手动输入。' }}
            </div>
          </template>
        </div>
      </div>
      <div v-if="providerPrimaryMissing" class="provider-primary-guard">
        <div class="provider-primary-guard-title">原主力模型 <code>{{ providerCurrentPrimaryId }}</code> {{ providerForm.enabled ? '不在本次保留的列表中' : '所在渠道将被停用' }}</div>
        <div class="provider-primary-guard-row">
          <span>保存时自动切换主力为：</span>
          <select v-model="providerNewPrimary" class="mac-input">
            <option value="" disabled>请选择替代主力模型</option>
            <option v-for="opt in providerPrimaryFallbackOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
        </div>
      </div>
      <template #footer>
        <div class="dialog-footer">
          <label class="mac-checkbox"><input v-model="providerForm.enabled" type="checkbox" @change="ensureProviderNewPrimary" /><span>启用渠道</span></label>
          <div class="dialog-actions">
            <button class="mac-dialog-button" @click="props.desktopSettings ? closeDesktopDialog() : providerDialog = false">取消</button>
            <button class="mac-dialog-button is-primary" :disabled="providerSaving || (props.desktopSettings && fetchingModels)" @click="props.desktopSettings ? saveDesktopProvider() : saveProvider()">{{ providerSaving ? '保存中…' : (providerMode === 'create' ? '创建并应用元数据' : '保存') }}</button>
          </div>
        </div>
      </template>
    </el-dialog>

    <el-dialog append-to-body v-model="testDialog" class="settings-ui channels-dialog mac-dialog admin-dialog" :title="testTitle" width="720px">
      <div class="space-y-3">
        <div v-for="result in testResults" :key="result.model" class="test-result" :class="result.ok ? 'is-ok' : 'is-bad'">
          <div class="flex items-center justify-between gap-3">
            <div class="font-mono text-sm font-semibold">{{ result.ok ? '通过' : '失败' }} · {{ result.model }}</div>
            <div class="text-xs opacity-70">{{ result.elapsedMs }}ms</div>
          </div>
          <div v-if="result.snippet" class="mt-2 rounded bg-ob-surface/60 p-2 text-xs">回复：{{ result.snippet }}</div>
          <div v-if="result.error" class="mt-2 rounded bg-ob-surface/60 p-2 text-xs font-mono break-all">{{ result.error }}</div>
        </div>
        <div v-if="!testResults.length" class="text-sm text-macsub">暂无测试结果。</div>
      </div>
      <template #footer><div class="dialog-footer is-right"><div class="dialog-actions"><button class="mac-dialog-button is-primary" @click="testDialog = false">知道了</button></div></div></template>
    </el-dialog>

    <el-dialog append-to-body v-bind="desktopDialogAttrs" v-model="modelDialog" class="settings-ui channels-dialog mac-dialog admin-dialog" :title="props.desktopSettings ? `${modelMode === 'create' ? '添加模型' : (modelForm.name || modelForm.oldId) + ' 属性'} — ${selectedName}` : modelMode === 'create' ? '添加模型' : '编辑模型'" width="820px">
      <div class="dialog-grid">
        <label class="mac-field"><span>模型 ID</span><input v-model="modelForm.id" class="mac-input" placeholder="gpt-5.4 或 gemini-4-neon-low" @input="scheduleModelIdAutoMatch" /></label>
        <label class="mac-field"><span>显示名</span><input v-model="modelForm.name" class="mac-input" placeholder="留空则自动填充或同 ID" /></label>
        <div v-if="!props.desktopSettings" class="mac-field span-2"><span>模型能力</span><div class="capability-row"><label><input v-model="modelForm.capText" type="checkbox" />文本</label><label><input v-model="modelForm.capImage" type="checkbox" />图片</label><label><input v-model="modelForm.reasoning" type="checkbox" @change="onReasoningChanged" />推理</label><label><input v-model="modelForm.supportsFast" type="checkbox" />Fast</label></div></div>
        <div class="mac-field span-2 models-dev-source-field">
          <div class="field-row">
            <span v-if="desktopCatalogOffline">公共模型目录暂不可用，可手动填写参数</span>
            <span v-else>元数据匹配与全目录搜索</span>
            <div class="source-toolbar">
              <button v-if="modelSelectedSource" type="button" class="mac-inline-button" @click="clearModelSelectedSource">解除绑定</button>
            </div>
          </div>
          <div v-if="modelSelectedSource" class="catalog-match-status" :class="modelSelectedSource.matchKind === 'suggested' ? 'is-suggested' : 'is-matched'">
            <span>
              <strong>{{ modelSelectedSource.matchKind === 'suggested' ? '建议匹配' : '已选来源' }}：</strong>
              {{ modelSelectedSource.providerName || modelSelectedSource.providerId }} · <code>{{ modelSelectedSource.modelId }}</code>
              <template v-if="modelSelectedSource.reason">（{{ modelSelectedSource.reason }}）</template>
            </span>
          </div>
          <div v-else-if="!desktopCatalogOffline && modelMatchSuggestion?.source" class="catalog-match-status is-suggested">
            <span>
              <strong>发现推荐来源：</strong>
              {{ modelMatchSuggestion.source.providerName || modelMatchSuggestion.source.providerId }} · <code>{{ modelMatchSuggestion.source.modelId }}</code>
              <template v-if="modelMatchSuggestion.reason">（{{ modelMatchSuggestion.reason }}）</template>
            </span>
            <button type="button" class="mac-inline-button is-accent-inline" @click="applyModelMatchSuggestion">一键填入</button>
          </div>
          <div v-else-if="!desktopCatalogOffline" class="catalog-match-status is-empty">
            <span>{{ modelMatchLoading ? '正在自动匹配元数据…' : '未匹配到目录来源；可在下方下拉框输入关键词（如 neon、sonnet、glm）选择。' }}</span>
          </div>
          <el-select
            v-if="!desktopCatalogOffline"
            :model-value="modelCatalogSelectValue"
            class="catalog-el-select"
            popper-class="catalog-select-popper"
            :popper-options="mobileSelectOptions()"
            filterable
            remote
            clearable
            remote-show-suffix
            :loading="modelCatalogSearching"
            :disabled="!modelsDev.available"
            :debounce="120"
            :remote-method="remoteSearchModelCatalog"
            :placeholder="modelsDev.available ? '点击选择或输入关键词跨提供者搜索（如 neon / claude / glm）…' : '公共模型目录暂不可用'"
            @visible-change="onModelCatalogVisibleChange"
            @update:model-value="onModelCatalogSelectChanged"
          >
            <el-option
              v-for="item in modelCatalogSelectOptions"
              :key="item.key"
              :label="item.label"
              :value="item.key"
            >
              <div class="catalog-popper-option">
                <div class="catalog-popper-main">
                  <span class="catalog-popper-title">
                    <strong>{{ item.name || item.modelName || item.modelId }}</strong>
                    <em v-if="item.isDefault" class="catalog-popper-badge">官方</em>
                  </span>
                  <span class="catalog-popper-sub">{{ item.providerName || item.providerId }} · {{ item.modelId }}</span>
                </div>
                <span v-if="item.contextWindow" class="catalog-popper-specs">{{ fmtCompact(item.contextWindow) }} / {{ fmtCompact(item.maxTokens) }}</span>
              </div>
            </el-option>
          </el-select>
          <p v-if="!desktopCatalogOffline" class="field-help">选定目录条目会立即把上下文、输出、推理、多模态与费率填入下方表单；点击「保存」将一次完成模型保存与来源绑定，不会改变你的上游模型 ID。</p>
        </div>
        <component v-if="props.desktopSettings" :is="DesktopModelFields" ref="desktopFields" :form="modelForm" :overlay="desktopFast" :level-labels="THINKING_LEVEL_LABELS" :modalities="MODALITY_LABELS" />
        <template v-else>
        <div v-if="modelForm.reasoning" class="dialog-grid span-2 compact-grid">
          <label class="mac-field"><span>支持思考强度</span><input v-model="modelForm.thinkingLevels" class="mac-input" placeholder="high,xhigh,max" @blur="syncThinkingLevelsFromText({ forceLast: true })" /></label>
          <label class="mac-field"><span>默认思考强度</span><select v-model="modelForm.defaultThinkingLevel" class="mac-input" :disabled="!modelThinkingLevelOptions.length"><option value="">{{ modelThinkingLevelOptions.length ? '自动=最后一档' : '先填写支持思考强度' }}</option><option v-for="lv in modelThinkingLevelOptions" :key="lv" :value="lv">{{ lv }}</option></select></label>
        </div>
        <div class="dialog-grid span-2 triple-grid">
          <label class="mac-field"><span>上下文窗口</span><input v-model.number="modelForm.contextWindow" class="mac-input" type="number" min="1" /></label>
          <label class="mac-field"><span>压缩触发 Token</span><input v-model.number="modelForm.rolloverTriggerTokens" class="mac-input" type="number" min="0" placeholder="0=按全局比例" /></label>
          <label class="mac-field"><span>最大输出</span><input v-model.number="modelForm.maxTokens" class="mac-input" type="number" min="1" /></label>
        </div>
        <div class="mac-field span-2"><span>费用 / 1M tokens</span><div class="price-grid"><label><em>输入</em><input v-model.number="modelForm.cost.input" type="number" min="0" step="0.0001" /></label><label><em>输出</em><input v-model.number="modelForm.cost.output" type="number" min="0" step="0.0001" /></label><label><em>缓存读</em><input v-model.number="modelForm.cost.cacheRead" type="number" min="0" step="0.0001" /></label><label><em>缓存写</em><input v-model.number="modelForm.cost.cacheWrite" type="number" min="0" step="0.0001" /></label></div></div>
        </template>
      </div>
      <template #footer>
        <div class="dialog-footer">
          <div class="dialog-actions">
            <button v-if="copiedModelMetadata && copiedModelMetadataSource !== `${selectedName}/${modelForm.oldId || modelForm.id}`" class="mac-dialog-button" @click="pasteModelMetadata">粘贴元数据</button>
          </div>
          <div class="dialog-actions">
            <button class="mac-dialog-button" @click="props.desktopSettings ? closeDesktopDialog() : modelDialog = false">取消</button>
            <button class="mac-dialog-button is-primary" :disabled="modelSaving" @click="saveModel">{{ modelSaving ? '保存中…' : (modelSelectedSource && modelMode === 'create' ? '保存并绑定' : '保存') }}</button>
          </div>
        </div>
      </template>
    </el-dialog>

    <el-dialog append-to-body v-bind="desktopDialogAttrs" v-model="batchModelsDevDialog" class="settings-ui channels-dialog mac-dialog admin-dialog batch-models-dev-dialog" width="1060px" :show-close="false">
      <template #header="{ close, titleId, titleClass }">
        <div class="batch-dialog-header">
          <div class="batch-dialog-title-group">
            <span class="batch-dialog-mark" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 6.5 12 3l8 3.5-8 3.5-8-3.5Z"/><path d="M4 12 12 15.5 20 12M4 17.5 12 21l8-3.5"/></svg>
            </span>
            <div>
              <h2 :id="titleId" :class="titleClass">{{ props.desktopSettings ? `批量同步 · ${selectedName}` : '一键补全与批量同步元数据' }}</h2>
              <p>精确匹配与去后缀建议已自动预选；未匹配项可直接在行内搜索全目录指定来源。</p>
            </div>
          </div>
          <div class="batch-dialog-header-state">
            <span class="batch-dialog-ready-count">{{ batchModelsDevSelectedCount }} 项已就绪<span v-if="batchModelsDevUnresolvedCount"> · 待选 {{ batchModelsDevUnresolvedCount }} 项</span></span>
            <button class="batch-dialog-close" type="button" title="关闭" aria-label="关闭" @click="close"><X class="ob-action-icon" aria-hidden="true" /></button>
          </div>
        </div>
      </template>
      <div class="batch-sync-shell" v-loading="batchModelsDevLoading">
        <div v-if="props.desktopSettings" class="cw-batch-tools">
          <button type="button" class="mac-inline-button" @click="selectBatchRows('all')">全选已匹配</button>
          <button type="button" class="mac-inline-button" @click="selectBatchRows('new')">仅选未绑定</button>
          <button type="button" class="mac-inline-button" @click="selectBatchRows('none')">清空</button>
          <span v-if="batchModelsDevPreviewing">正在更新预览…</span>
          <template v-if="batchPageCount > 1">
            <button type="button" class="mac-inline-button" :disabled="!batchPage" @click="batchPage--">上一页</button>
            <span>{{ batchPage + 1 }} / {{ batchPageCount }}</span>
            <button type="button" class="mac-inline-button" :disabled="batchPage + 1 >= batchPageCount" @click="batchPage++">下一页</button>
          </template>
        </div>
        <div v-else class="batch-sync-quiet-intro">
          <span><strong>一键同步当前预览。</strong> 唯一匹配与官方默认已自动选好。</span>
          <span class="batch-sync-fresh" :class="{ 'is-loading': batchModelsDevPreviewing }"><i></i>{{ batchModelsDevPreviewing ? '正在更新预览' : '预览已是最新' }}</span>
        </div>
        <div v-if="!batchModelsDevItems.length && !batchModelsDevLoading" class="batch-empty">该渠道暂无可匹配的模型。</div>
        <div v-else class="batch-sync-list">
          <article v-for="item in props.desktopSettings ? desktopBatchPage : batchModelsDevItems" :key="item.modelId" class="batch-sync-card">
            <div class="batch-sync-card-top">
              <div class="batch-sync-model">
                <label v-if="props.desktopSettings" class="cw-include"><input v-model="item.checked" type="checkbox" :disabled="!batchSourceFor(item)" @change="refreshBatchModelsDevPreview" />同步</label>
                <span v-else class="batch-sync-model-label">本地模型</span>
                <strong>{{ item.name || item.modelId }}</strong>
                <code>{{ item.modelId }}</code>
              </div>
              <div class="batch-source-panel">
                <div class="batch-source-panel-head">
                  <span class="batch-source-label">元数据来源</span>
                  <span v-if="item.manualSource" class="batch-source-tag is-unique">已搜索选定</span>
                  <span v-else-if="item.currentSource && item.currentSource.modelId !== item.modelId" class="batch-source-tag is-manual">手动映射</span>
                  <span v-else-if="item.matchConfidence === 'suggested' && batchSourceFor(item)" class="batch-source-tag">{{ item.matchReason || '去后缀建议' }}</span>
                  <span v-else-if="item.candidates.length === 1" class="batch-source-tag is-unique">唯一匹配</span>
                  <span v-else-if="item.candidates.length > 1 && batchSourceUsesDefault(item)" class="batch-source-tag">官方默认</span>
                  <span v-else-if="!batchSourceFor(item)" class="batch-source-tag is-warn">未匹配 · 可搜索</span>
                </div>
                <div class="batch-source-control">
                  <el-select
                    :model-value="batchRowSelectKey(item)"
                    class="batch-source-select catalog-el-select"
                    popper-class="catalog-select-popper"
                    :popper-options="mobileSelectOptions()"
                    filterable
                    remote
                    clearable
                    remote-show-suffix
                    :loading="Boolean(batchRowSearching[item.modelId])"
                    :debounce="120"
                    :remote-method="item.remoteSearch"
                    placeholder="点击选择或输入关键词搜索目录（如 neon / sonnet / glm）…"
                    @visible-change="(v) => onBatchRowDropdownVisible(item, v)"
                    @update:model-value="(val) => onBatchRowSelectChanged(item, val)"
                  >
                    <el-option
                      v-for="cand in batchRowSelectOptions(item)"
                      :key="cand.key"
                      :label="cand.label"
                      :value="cand.key"
                    >
                      <div class="catalog-popper-option">
                        <div class="catalog-popper-main">
                          <span class="catalog-popper-title">
                            <strong>{{ cand.name }}</strong>
                            <em v-if="cand.isDefault" class="catalog-popper-badge">官方</em>
                          </span>
                          <span class="catalog-popper-sub">{{ cand.providerName }} · {{ cand.modelId }}</span>
                        </div>
                        <span v-if="cand.contextWindow" class="catalog-popper-specs">{{ fmtCompact(cand.contextWindow) }} / {{ fmtCompact(cand.maxTokens) }}</span>
                      </div>
                    </el-option>
                  </el-select>
                </div>
              </div>
            </div>
            <div class="batch-sync-change-block">
              <div v-if="props.desktopSettings && !item.checked" class="batch-sync-no-change">本次跳过</div>
              <template v-else-if="batchPreviewFor(item.modelId)">
                <div class="batch-sync-change-heading">
                  {{ batchPreviewRows(item).length ? '将同步' : '来源已就绪' }}
                  <span>{{ batchPreviewRows(item).length ? `${batchPreviewRows(item).length} 项公共元数据` : '本次不改公共字段' }}</span>
                </div>
                <div v-if="batchPreviewRows(item).length" class="batch-sync-change-grid">
                  <div v-for="change in batchPreviewRows(item)" :key="change.label" class="batch-sync-change">
                    <span class="batch-sync-change-name">{{ change.label }}</span>
                    <span class="batch-sync-change-value"><span class="old" :title="change.current">{{ change.current }}</span><ArrowRight class="ob-action-icon arrow" aria-hidden="true" /><span class="new" :title="change.proposed">{{ change.proposed }}</span></span>
                  </div>
                </div>
                <div v-else class="batch-sync-no-change">将只记录来源绑定，不会覆盖现有配置。</div>
              </template>
              <template v-else>
                <div class="batch-sync-change-heading">变更预览<span>{{ batchModelsDevPreviewing && batchSourceFor(item) ? '正在更新元数据预览' : '等待选择来源' }}</span></div>
                <div class="batch-sync-no-change">{{ batchModelsDevPreviewing && batchSourceFor(item) ? '正在根据已选提供者生成差异。' : batchSourceLabel(item) }}</div>
              </template>
            </div>
          </article>
        </div>
        <p class="batch-sync-note"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z"/><path d="M12 10v5M12 7h.01"/></svg>同步会写入本次预览的公共元数据，包括 Fast 支持、请求配置与有效费率；不会修改上游模型 ID、渠道地址或主力模型。首个价格阶梯的 Token 阈值会同步为压缩触发 Token。</p>
      </div>
      <template #footer>
        <div class="dialog-footer">
          <span class="batch-footer-status">{{ batchModelsDevPreviewing ? '正在更新预览…' : `将同步 ${batchModelsDevSelectedCount} 项；未选择的模型不会改动` }}</span>
          <div class="dialog-actions"><button class="mac-dialog-button" :disabled="props.desktopSettings && batchModelsDevSyncing" @click="batchModelsDevDialog = false">取消</button><button class="mac-dialog-button is-primary" :disabled="batchModelsDevSyncing || batchModelsDevPreviewing || !batchModelsDevSelectedCount || (batchModelsDevPreview.items || []).length !== batchModelsDevSelectedCount" @click="syncBatchModelsDev">{{ batchModelsDevSyncing ? '同步中…' : `确认同步 ${batchModelsDevSelectedCount} 项` }}</button></div>
        </div>
      </template>
    </el-dialog>
    </template>
  </div>
</template>

<style scoped>
.mac-circle-button,
.mac-toolbar-button,
.mac-small-button,
.model-action,
.mac-dialog-button,
.mac-inline-button {
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--ob-chat-subtle);
  font-size: 13px;
  font-weight: 400;
  transition: background-color .15s ease, color .15s ease, opacity .15s ease;
}
.mac-circle-button { width: 32px; height: 32px; }
.mac-toolbar-button { height: 32px; padding: 0 13px; }
.mac-toolbar-button, .mac-small-button, .mobile-channel-pill-add, .default-spec-banner-btn, .model-action {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
}
.mac-small-button { height: 32px; padding: 0 9px; }
.mac-inline-button { height: 28px; padding: 0 9px; font-size: var(--ob-size-caption); }
.mac-dialog-button { height: 30px; padding: 0 15px; }
.mac-circle-button:hover:not(:disabled),
.mac-toolbar-button:hover:not(:disabled),
.mac-small-button:hover:not(:disabled),
.model-action:hover:not(:disabled),
.mac-dialog-button:hover:not(:disabled),
.mac-inline-button:hover:not(:disabled) {
  background: var(--ob-chat-hover);
  color: var(--ob-chat-text); }
.mac-dialog-button.is-primary, .channels-view .channels-toolbar .channels-add { border-color: transparent; background: var(--ob-chat-button); color: var(--ob-chat-button-text); font-weight: 500; }
.mac-dialog-button.is-primary:hover:not(:disabled), .channels-view .channels-toolbar .channels-add:hover:not(:disabled) { background: var(--ob-chat-button); color: var(--ob-chat-button-text); opacity: .87; }
.channels-view .channel-model-search .mac-input { border-radius: 9px; text-overflow: ellipsis; }
.is-danger { color: var(--ob-danger); border-color: transparent; background: var(--ob-danger-soft); }
.is-danger:hover:not(:disabled) { color: var(--ob-danger); background: var(--ob-danger-soft); border-color: var(--ob-danger); }
button:focus-visible { outline: 2px solid var(--ob-focus); outline-offset: 2px; }
button:disabled { cursor: not-allowed; opacity: .48; }
.fallback-chip { background: var(--ob-violet-soft); color: var(--ob-violet); border: 1px solid var(--ob-violet-soft); font-weight: 600; }
.provider-row { display: flex; align-items: stretch; gap: 3px; }
.provider-row:hover { background: var(--ob-chat-hover); }
.provider-row.is-active { background: var(--ob-chat-selected); }
.provider-main { display: flex; flex: 1; min-width: 0; overflow-wrap: anywhere; align-items: center; gap: 12px; padding: 10px 9px 10px 3px; text-align: left; }
.drag-handle,
.model-drag { width: 25px; flex: 0 0 auto; display: grid; place-items: center; color: var(--ob-text-subtle); cursor: grab; }
.drag-handle:active,
.model-drag:active { cursor: grabbing; }
.drag-ghost { opacity: .45; }
.provider-avatar { position: relative; display: grid; width: 36px; height: 36px; flex: 0 0 auto; place-items: center; border-radius: 8px; background: var(--ob-hover); color: var(--ob-text); font-size: var(--ob-size-caption); font-weight: 600; letter-spacing: .03em; }
.provider-avatar::after { content: ""; position: absolute; right: -1px; bottom: -1px; width: 10px; height: 10px; border: 2px solid var(--ob-surface); border-radius: 999px; background: var(--ob-text-muted); }
.provider-avatar.is-enabled::after { background: var(--ob-success); }
.provider-avatar.is-primary::after { background: var(--ob-blue); }
.provider-avatar.is-disabled { opacity: .62; }
.provider-avatar.is-disabled::after { background: var(--ob-danger); }
.provider-avatar--lg { width: 38px; height: 38px; border-radius: 8px; }
.mini-chip { display: inline-flex; align-items: center; height: 19px; padding: 0 7px; border-radius: 4px; background: var(--ob-hover); color: var(--ob-text); font-size: var(--ob-size-caption); }
.mini-chip.is-muted { color: var(--ob-text-muted); }
.channel-kv { display: flex; min-width: 0; gap: 8px; align-items: baseline; }
.channel-kv > span { width: 48px; flex: 0 0 auto; color: var(--ob-text-muted); font-size: var(--ob-size-caption); letter-spacing: .02em; }
.channel-kv > code { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ob-text); }
.overview-token-value { margin-top: 4px; color: var(--ob-text-strong); font-size: 20px; font-weight: var(--ob-weight-title); font-variant-numeric: tabular-nums; }
.overview-token-lines { display: grid; gap: 1px; margin-top: 3px; color: var(--ob-text-muted); font-size: var(--ob-size-caption); font-variant-numeric: tabular-nums; }
.overview-token-line { display: flex; min-width: 0; align-items: center; gap: 5px; white-space: nowrap; }
.overview-token-line span { min-width: 0; }
.overview-token-line b { color: var(--ob-text-subtle); font-weight: var(--ob-weight-title); }
.overview-token-line i { color: var(--ob-border); font-style: normal; }
.metric-strip { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.provider-metrics { grid-template-columns: minmax(0, 1.4fr) repeat(3, minmax(0, 1fr)); }
.metric-card { min-width: 0; border: 1px solid var(--ob-border); border-radius: 8px; background: var(--ob-surface); padding: 9px 10px; }
.metric-card span { display: block; color: var(--ob-text-muted); font-size: var(--ob-size-caption); letter-spacing: .04em; text-transform: uppercase; }
.metric-card strong { display: block; margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ob-text); font-size: 14px; font-weight: var(--ob-weight-title); }
.metric-card em { display: block; margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ob-text-muted); font-size: var(--ob-size-caption); font-style: normal; }
.provider-token-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin-top: 5px; }
.provider-token-value { min-width: 0; }
.provider-token-value em { margin: 0; color: var(--ob-text-muted); font-size: 9px; letter-spacing: .03em; }
.provider-token-value strong { margin-top: 1px; color: var(--ob-text); font-size: 14px; font-weight: var(--ob-weight-title); font-variant-numeric: tabular-nums; }
.provider-token-cache { display: flex; min-width: 0; align-items: baseline; gap: 4px; margin-top: 4px; border-top: 1px solid var(--ob-border-strong); padding-top: 4px; white-space: nowrap; }
.provider-token-cache em { display: inline; margin: 0; overflow: visible; color: var(--ob-text-muted); font-size: 9px; }
.provider-token-cache strong { display: inline; margin: 0; overflow: visible; color: var(--ob-text-subtle); font-size: var(--ob-size-caption); font-weight: var(--ob-weight-title); font-variant-numeric: tabular-nums; }
.provider-token-cache i { color: var(--ob-border); font-size: 9px; font-style: normal; }
@media (min-width: 761px) {
  .channels-view.settings-ui .channels-overview-panel { border-radius: 10px; }
  .channels-overview-grid { flex-wrap: wrap; gap: 6px 16px; flex-shrink: 1; }
  .channels-overview-grid > div + div { padding-left: 16px; }
  .channels-view.settings-ui .channel-models-panel { border: 0; background: transparent; border-radius: 0; }
  .channel-models-panel .channel-models-header { flex-wrap: wrap; padding: 0 0 12px; border: 0; }
  .channel-models-heading h3 { font-size: 16px; }
  .channel-models-heading .mini-chip { color: var(--ob-text-subtle); padding: 0; background: transparent; font-size: 12px; }
  .model-list-scroll { padding: 0 0 48px; }
  .channels-view .channel-detail-stack { overflow-y: auto; }
  .channels-view .channel-models-panel { flex-basis: 260px; flex-shrink: 0; }
  .channels-view .channel-overview-card { padding: 16px 18px; }
  .channel-overview-layout { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 10px; }
  .channel-overview-layout > div:first-child { display: contents; }
  .channel-overview-layout .channel-actions { grid-area: 1 / 2; padding: 0; }
  .channel-connection, .provider-metrics { grid-column: 1 / -1; margin: 0; }
  .channel-kv > span { width: auto; }
  .channels-view .channel-model-search input { background: var(--ob-surface-soft); border-color: transparent; }
  .channels-view .channel-model-search input:focus { border-color: var(--ob-border-strong); box-shadow: 0 0 0 2px var(--ob-focus); }
  .channels-view .default-spec-banner { margin: 0 0 12px; }
  .channels-overview-panel .channels-overview-grid span { font-size: 12px; }
  .channels-view .channel-overview-layout .provider-avatar { width: 32px; height: 32px; }
}

.channel-list-scroll,
.model-list-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; }
.channel-list-scroll { padding: 8px; }
.model-list-scroll { align-content: start; }
.model-card { container: channel-model / inline-size; min-width: 0; border: 1px solid var(--ob-border-soft); border-radius: 16px; background: var(--ob-sidebar); padding: 16px; transition: border-color .15s ease; }
.model-card:hover { border-color: var(--ob-border-strong); }
.model-head { display: flex; min-width: 0; align-items: flex-start; gap: 9px; }
.model-title-block { min-width: 0; flex: 1; }
.model-title-row { display: flex; min-width: 0; align-items: flex-start; justify-content: space-between; gap: 12px; }
.model-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ob-text-strong); font-size: 14px; font-weight: 600; letter-spacing: -.01em; }
.model-title-button { display: block; max-width: 100%; border: 0; background: transparent; padding: 0; text-align: left; cursor: pointer; transition: color .14s ease, text-decoration-color .14s ease; }
.model-title-button:hover { color: var(--ob-blue); text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 3px; }
.model-badges { display: inline-flex; flex: 0 0 auto; align-items: center; gap: 6px; padding-top: 1px; }
.feature-icon { display: inline-grid; width: 23px; height: 23px; place-items: center; border: 0; border-radius: 999px; }
.feature-icon svg { width: 13px; height: 13px; fill: currentColor; }
.status-icon { cursor: pointer; transition: transform .14s ease, filter .14s ease, box-shadow .14s ease; }
.status-icon:hover { }
.status-icon.is-inactive { color: var(--ob-text-muted); background: var(--ob-hover); }
.feature-primary:not(.is-inactive) { color: var(--ob-blue); background: var(--ob-blue-soft); }
.feature-multimodal { color: var(--ob-success); background: var(--ob-success-soft); }
.feature-fast { color: var(--ob-warning); background: var(--ob-warning-soft); }
.thinking-row { display: flex; min-width: 0; align-items: center; gap: 8px; margin-top: 8px; color: var(--ob-text-subtle); font-size: var(--ob-size-caption); }
.thinking-row-bottom { margin-top: 12px; }
.thinking-row > span { flex: 0 0 auto; color: var(--ob-text-muted); letter-spacing: .04em; }
.thinking-row > div { display: flex; min-width: 0; flex-wrap: wrap; gap: 5px; }
.thinking-level-chip { display: inline-flex; align-items: center; gap: 4px; border: 0; border-radius: 5px; background: var(--ob-chat-hover); padding: 2px 7px; color: var(--ob-text); font: inherit; font-style: normal; line-height: 1.35; cursor: pointer; transition: background .14s ease, box-shadow .14s ease, color .14s ease, transform .14s ease; }
.thinking-level-chip:hover:not(:disabled):not(.is-default) { background: var(--ob-chat-selected); color: var(--ob-text); }
.thinking-level-chip:focus-visible { outline: 2px solid rgb(var(--ob-blue-rgb) / .45); outline-offset: 2px; }
.thinking-level-chip.is-default { background: var(--ob-chat-selected); color: var(--ob-chat-text); cursor: default; box-shadow: inset 0 0 0 1px var(--ob-border-strong); }
.thinking-level-chip:disabled { cursor: wait; }
.thinking-level-chip b { border-radius: 999px; background: rgb(var(--ob-surface-rgb) / .7); padding: 0 4px; font-size: var(--ob-size-caption); font-weight: 700; letter-spacing: .04em; }
.soft-stat { min-width: 0; overflow-wrap: anywhere; border-radius: 8px; background: var(--ob-surface); padding: 8px 10px; }
.soft-stat span { display: block; color: var(--ob-text-muted); font-size: var(--ob-size-caption); }
.soft-stat strong { display: block; margin-top: 2px; color: var(--ob-text); font-family: var(--ob-font-mono); }
.model-metrics { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
.model-metrics .metric-card { border-radius: 11px; padding: 6px 7px; background: var(--ob-hover); }
.model-metrics .metric-card span { font-size: 9px; letter-spacing: .035em; }
.model-metrics .metric-card strong { margin-top: 2px; font-size: var(--ob-size-caption); font-weight: var(--ob-weight-title); }
.model-metrics .metric-card em { margin-top: 1px; font-size: 9px; }
.model-metrics .metric-card--tokens { display: grid; grid-column: 1 / -1; grid-template-columns: 50px repeat(3, minmax(0, 1fr)); align-items: center; gap: 0; padding: 7px 9px; }
.model-metrics .model-token-label { color: var(--ob-text-muted); font-size: 9px; letter-spacing: .035em; }
.model-token-value { min-width: 0; border-left: 1px solid var(--ob-border); padding-left: 9px; }
.model-metrics .model-token-value em { display: block; margin: 0; color: var(--ob-text-muted); font-size: 8.5px; letter-spacing: .02em; }
.model-metrics .model-token-value strong { display: inline; margin: 0; overflow: visible; color: var(--ob-text); font-size: var(--ob-size-caption); font-weight: var(--ob-weight-title); font-variant-numeric: tabular-nums; }
.model-token-value small { margin-left: 3px; color: var(--ob-text-muted); font-size: 8.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.model-action-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px 12px; margin-top: 12px; border-top: 1px solid var(--ob-border); padding-top: 12px; }
.model-action-group { display: inline-flex; flex-wrap: wrap; gap: 8px; }
.model-action-group.is-meta { margin-left: auto; justify-content: flex-end; }
.rate-row { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
.rate-row span { min-width: 0; border-radius: 6px; background: var(--ob-surface-soft); padding: 6px 7px; }
.rate-row em { display: block; color: var(--ob-text-muted); font-size: var(--ob-size-caption); font-style: normal; }
.rate-row strong { display: block; overflow-wrap: anywhere; color: var(--ob-text); font-size: var(--ob-size-caption); font-weight: 600; }
.tier-row { overflow-wrap: anywhere; display: flex; flex-wrap: wrap; gap: 5px 8px; margin-top: 8px; color: var(--ob-text-subtle); font-size: var(--ob-size-caption); }
.tier-row > span { color: var(--ob-text-muted); letter-spacing: .04em; }
.tier-row em { border-radius: 999px; background: rgb(var(--ob-surface-rgb) / .88); padding: 3px 7px; color: var(--ob-warning); font-style: normal; box-shadow: inset 0 0 0 1px rgb(var(--ob-orange-rgb) / .18); }
.models-dev-row { display: flex; min-width: 0; align-items: center; justify-content: space-between; gap: 8px; margin-top: 10px; border-radius: 10px; background: var(--ob-hover); padding: 6px 7px; color: var(--ob-text-subtle); font-size: var(--ob-size-caption); border: 1px solid var(--ob-border); }
.models-dev-row > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.models-dev-row > span.is-update { color: var(--ob-warning); font-weight: var(--ob-weight-title); }
:deep(.models-dev-preview) { display: grid; gap: 10px; color: var(--ob-text); font-size: 13px; line-height: 1.45; }
:deep(.models-dev-preview p) { margin: 0; }
:deep(.models-dev-preview ul) { display: grid; max-height: 240px; gap: 7px; overflow: auto; margin: 0; padding: 0; list-style: none; }
:deep(.models-dev-preview-row) { display: grid; gap: 3px; border-radius: 8px; background: rgb(var(--ob-surface-rgb) / .82); padding: 7px 8px; }
:deep(.models-dev-preview-row strong) { color: var(--ob-text); font-size: 12px; }
:deep(.models-dev-preview-row span) { overflow-wrap: anywhere; color: var(--ob-text-subtle); font-family: var(--ob-font-mono); font-size: var(--ob-size-caption); }
:deep(.models-dev-preview-note) { color: var(--ob-text-subtle); font-size: var(--ob-size-caption); }
:global(.channels-dialog.mac-dialog.el-dialog) { --el-dialog-padding-primary: 0; padding: 0 !important; border-radius: 12px; background: var(--ob-surface-raised); box-shadow: var(--ob-shadow-dialog); overflow: hidden; }
:global(.channels-dialog.mac-dialog .el-dialog__header) { margin: 0; border-bottom: 1px solid var(--ob-border); }
:global(.channels-dialog.mac-dialog .el-dialog__title) { color: var(--ob-text-strong); font-size: var(--ob-size-section); font-weight: var(--ob-weight-title); }
:global(.channels-dialog.mac-dialog .el-dialog__footer) { border-top: 1px solid var(--ob-border); }
:global(.channels-dialog.batch-models-dev-dialog.el-dialog) { max-width: calc(100vw - 32px); border-radius: 12px; }
:global(.channels-dialog.batch-models-dev-dialog .el-dialog__header) { border-bottom: 1px solid var(--ob-border); }
:global(.channels-dialog.batch-models-dev-dialog .el-dialog__title) { color: var(--ob-text-strong); font-size: var(--ob-size-section); font-weight: var(--ob-weight-title); letter-spacing: -.015em; }
:global(.channels-dialog.batch-models-dev-dialog .el-dialog__footer) { background: rgb(var(--ob-surface-rgb) / .74); }
@media (min-width: 761px) {
  :global(.channels-dialog.mac-dialog .el-dialog__header) { padding: 18px 20px 12px; }
  :global(.channels-dialog.mac-dialog .el-dialog__body) { padding: 16px 20px; }
  :global(.channels-dialog.mac-dialog .el-dialog__footer) { padding: 12px 20px 16px; }
  :global(.channels-dialog.batch-models-dev-dialog .el-dialog__header) { padding: 0; }
  :global(.channels-dialog.batch-models-dev-dialog .el-dialog__body) { padding: 18px 26px 14px; }
  :global(.channels-dialog.batch-models-dev-dialog .el-dialog__footer) { padding: 15px 26px 18px; }
}
.dialog-footer { display: flex; align-items: center; justify-content: space-between; gap: 14px; width: 100%; }
.dialog-footer.is-right { justify-content: flex-end; }
.dialog-actions { display: inline-flex; align-items: center; justify-content: flex-end; gap: 10px; }
.dialog-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.compact-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.triple-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.span-2 { grid-column: span 2 / span 2; }
.mac-field { display: flex; flex-direction: column; gap: 7px; border: 1px solid var(--ob-border); border-radius: 8px; background: var(--ob-surface); padding: 9px 10px; }
.mac-field > span, .field-row > span { color: var(--ob-text-subtle); font-size: 12px; font-weight: var(--ob-weight-medium); }
.mac-field .dialog-grid > label { display: flex; min-width: 0; flex-direction: column; gap: 5px; }
.mac-field .dialog-grid > label em { color: var(--ob-text-muted); font-size: var(--ob-size-caption); font-style: normal; }
.field-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.mac-input, .mac-textarea, .price-grid input { width: 100%; border: 1px solid var(--ob-border-strong); border-radius: 9px; background: var(--ob-surface); color: var(--ob-text); outline: none; }
.mac-input { height: 34px; padding: 0 10px; }
/* Desktop only: keep the search icon in its own gutter; the generic .mac-input
   padding is later in the cascade than this input's Tailwind utility classes. */
@media (min-width: 761px) {
  .channel-model-search .mac-input { padding-left: 1.75rem; padding-right: 1.5rem; }
}
.mac-textarea { padding: 9px 10px; resize: vertical; font-family: var(--ob-font-mono); font-size: 12px; }
.mac-input:focus, .mac-textarea:focus, .price-grid input:focus { border-color: rgb(var(--ob-blue-rgb) / .38); background: var(--ob-surface); box-shadow: 0 0 0 3px rgb(var(--ob-blue-rgb) / .08); }
.mac-checkbox, .capability-row label { display: inline-flex; align-items: center; gap: 8px; color: var(--ob-text); font-size: 12px; }
.mac-checkbox { min-height: 30px; }
.field-help { margin-top: 6px; color: var(--ob-text-muted); font-size: var(--ob-size-caption); }
.models-dev-source-field { background: var(--ob-surface); }
.source-toolbar { display: inline-flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px; }
.source-match-grid { display: grid; grid-template-columns: minmax(0,.8fr) minmax(0,1.2fr); gap: 9px; }
.source-match-grid > label, .source-manual-grid > label { display: flex; min-width: 0; flex-direction: column; gap: 5px; }
.source-match-grid em, .source-manual-grid em, .source-model-lock em { color: var(--ob-text-subtle); font-size: var(--ob-size-caption); font-style: normal; }
.source-model-lock { display: flex; min-width: 0; flex-direction: column; justify-content: center; gap: 4px; border: 1px dashed var(--ob-border-strong); border-radius: 6px; background: var(--ob-hover); padding: 7px 10px; }
.source-model-lock strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ob-text-strong); font-family: var(--ob-font-mono); font-size: 12px; font-weight: 600; }
.source-action-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; border-top: 1px solid var(--ob-border); padding-top: 9px; }
.source-action-row > span { color: var(--ob-text-subtle); font-size: var(--ob-size-caption); line-height: 1.4; }
.batch-dialog-header { display: flex; align-items: center; justify-content: space-between; gap: 24px; padding: 20px 26px 18px; }
.batch-dialog-title-group { display: flex; min-width: 0; align-items: center; gap: 12px; }
.batch-dialog-mark { display: grid; width: 31px; height: 31px; flex: 0 0 auto; place-items: center; border: 1px solid transparent; border-radius: 6px; color: var(--ob-chat-subtle); background: var(--ob-chat-hover); }
.batch-dialog-mark svg { width: 17px; height: 17px; }
.batch-dialog-title-group h2 { margin: 0; color: var(--ob-text-strong); font-size: var(--ob-size-section); font-weight: var(--ob-weight-title); letter-spacing: -.015em; }
.batch-dialog-title-group p { margin: 3px 0 0; color: var(--ob-text-subtle); font-size: 12px; line-height: 1.45; }
.batch-dialog-header-state { display: inline-flex; flex: 0 0 auto; align-items: center; gap: 10px; }
.batch-dialog-ready-count { border: 1px solid var(--ob-success-soft); border-radius: 999px; background: var(--ob-success-soft); padding: 7px 11px; color: var(--ob-success); font-size: 12px; font-weight: var(--ob-weight-title); font-variant-numeric: tabular-nums; white-space: nowrap; }
.batch-dialog-close { display: grid; width: 28px; height: 28px; place-items: center; border: 0; border-radius: 8px; color: var(--ob-text-muted); background: transparent; font-size: 19px; line-height: 1; transition: color .14s ease, background .14s ease; }
.batch-dialog-close:hover { color: var(--ob-text); background: rgb(var(--ob-surface-rgb) / .9); }
.batch-sync-shell { display: grid; gap: 14px; }
.batch-sync-quiet-intro { display: flex; align-items: center; justify-content: space-between; gap: 16px; color: var(--ob-text-subtle); font-size: 12px; line-height: 1.5; }
.batch-sync-quiet-intro strong { color: var(--ob-text); font-weight: var(--ob-weight-title); }
.batch-sync-fresh { display: inline-flex; flex: 0 0 auto; align-items: center; gap: 7px; color: var(--ob-text-subtle); white-space: nowrap; }
.batch-sync-fresh i { width: 6px; height: 6px; border-radius: 50%; background: var(--ob-success); box-shadow: 0 0 0 3px rgb(var(--ob-success-rgb) / .13); }
.batch-sync-fresh.is-loading i { background: var(--ob-warning); box-shadow: 0 0 0 3px rgb(var(--ob-warning-rgb) / .14); }
.batch-empty { padding: 34px; color: var(--ob-text-subtle); font-size: 14px; text-align: center; }
.batch-sync-list { display: grid; grid-auto-rows: max-content; align-content: start; max-height: min(58vh, 620px); gap: 10px; overflow: auto; padding-right: 3px; }
.batch-sync-card { overflow: hidden; border: 1px solid var(--ob-border); border-radius: 14px; background: var(--ob-surface); box-shadow: 0 1px 2px rgb(var(--ob-shadow-rgb) / .025); }
.batch-sync-card-top { display: grid; grid-template-columns: minmax(248px,.82fr) minmax(340px,1.18fr); align-items: stretch; gap: 30px; min-height: 118px; padding: 18px 20px; background: var(--ob-surface); }
.batch-sync-model { display: grid; min-width: 0; align-content: center; gap: 5px; border-right: 1px solid var(--ob-border); padding: 3px 30px 3px 2px; }
.batch-sync-model-label { color: var(--ob-text-muted); font-size: var(--ob-size-caption); font-weight: var(--ob-weight-title); letter-spacing: .07em; line-height: 1.2; text-transform: uppercase; }
.batch-sync-model strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ob-text-strong); font-size: 15px; font-weight: var(--ob-weight-title); letter-spacing: -.012em; line-height: 1.35; }
.batch-sync-model code { overflow: hidden; color: var(--ob-text-subtle); font-family: var(--ob-font-mono); font-size: var(--ob-size-caption); line-height: 1.35; text-overflow: ellipsis; white-space: nowrap; }
.batch-source-panel { display: grid; min-width: 0; align-content: center; gap: 9px; padding: 2px 0; }
.batch-source-panel-head { display: flex; min-width: 0; align-items: center; justify-content: space-between; gap: 12px; }
.batch-source-control { display: block; min-width: 0; }
.batch-source-label { min-width: 0; color: var(--ob-text-subtle); font-size: 12px; font-weight: var(--ob-weight-title); letter-spacing: .01em; }
.batch-source-select { display: block; width: 100%; max-width: none; }
:deep(.batch-source-select .el-select__wrapper) { min-height: 42px; border-radius: 11px; background: var(--ob-surface); box-shadow: 0 0 0 1px var(--ob-border) inset, 0 1px 2px rgb(var(--ob-shadow-rgb) / .025) !important; }
:deep(.batch-source-select .el-select__wrapper:hover) { box-shadow: 0 0 0 1px var(--ob-border) inset, 0 1px 2px rgb(var(--ob-shadow-rgb) / .03) !important; }
:deep(.batch-source-select .el-select__wrapper.is-focused) { box-shadow: 0 0 0 1px var(--ob-blue) inset, 0 0 0 3px rgb(var(--ob-blue-rgb) / .10) !important; }
:deep(.batch-source-select .el-select__selected-item) { font-size: 13px; font-weight: var(--ob-weight-title); }
.batch-source-static { display: inline-flex; width: 100%; min-height: 42px; min-width: 0; max-width: 100%; align-items: center; gap: 9px; overflow: hidden; border: 1px solid var(--ob-border); border-radius: 11px; background: var(--ob-surface); padding: 8px 12px; color: var(--ob-text); font-size: 13px; font-weight: var(--ob-weight-title); line-height: 1.35; white-space: nowrap; text-overflow: ellipsis; }
.batch-source-static.is-manual { color: var(--ob-text); }
.batch-source-static-mark { display: grid; width: 17px; height: 17px; flex: 0 0 auto; place-items: center; border-radius: 50%; background: var(--ob-success-soft); color: var(--ob-success); font-size: var(--ob-size-caption); font-style: normal; font-weight: var(--ob-weight-bold); }
.batch-source-static.is-manual .batch-source-static-mark { background: var(--ob-surface-soft); color: var(--ob-text-subtle); }
.batch-source-tag { display: inline-flex; flex: 0 0 auto; align-items: center; border: 1px solid var(--ob-blue-soft); border-radius: 999px; background: var(--ob-blue-soft); padding: 4px 9px; color: var(--ob-blue); font-size: var(--ob-size-caption); font-weight: var(--ob-weight-title); line-height: 1.25; white-space: nowrap; }
.batch-source-tag.is-unique { border-color: var(--ob-success-soft); background: var(--ob-success-soft); color: var(--ob-success); }
.batch-source-tag.is-manual { border-color: var(--ob-border); background: var(--ob-surface-soft); color: var(--ob-text-subtle); }
.batch-source-missing { display: flex; min-height: 42px; align-items: center; border: 1px dashed var(--ob-border); border-radius: 11px; background: var(--ob-surface-soft); padding: 8px 12px; color: var(--ob-text-subtle); font-size: 12px; line-height: 1.45; }
.batch-sync-change-block { display: grid; grid-template-columns: 122px minmax(0,1fr); gap: 12px; border-top: 1px solid var(--ob-border); background: var(--ob-hover); padding: 12px 16px 13px; }
.batch-sync-change-heading { padding-top: 4px; color: var(--ob-text-subtle); font-size: var(--ob-size-caption); font-weight: var(--ob-weight-title); letter-spacing: .04em; text-transform: uppercase; }
.batch-sync-change-heading span { display: block; margin-top: 4px; color: var(--ob-text-muted); font-size: var(--ob-size-caption); font-weight: var(--ob-weight-medium); letter-spacing: 0; text-transform: none; }
.batch-sync-change-grid { display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); gap: 7px 10px; }
.batch-sync-change { display: grid; grid-template-columns: 82px minmax(0,1fr); align-items: center; gap: 8px; min-width: 0; border-radius: 9px; background: rgb(var(--ob-surface-rgb) / .82); padding: 7px 9px; }
.batch-sync-change-name { color: var(--ob-text-subtle); font-size: var(--ob-size-caption); white-space: nowrap; }
.batch-sync-change-value { display: flex; min-width: 0; align-items: center; gap: 7px; color: var(--ob-text); font-size: 12px; white-space: nowrap; }
.batch-sync-change-value .old, .batch-sync-change-value .new { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.batch-sync-change-value .old { color: var(--ob-text-muted); text-decoration: line-through; }
.batch-sync-change-value .arrow { flex: 0 0 auto; color: var(--ob-text-muted); font-size: 13px; }
.batch-sync-change-value .new { color: var(--ob-blue); font-weight: var(--ob-weight-title); }
.batch-sync-no-change { display: flex; align-items: center; gap: 7px; color: var(--ob-text-subtle); font-size: 12px; line-height: 1.45; }
.batch-sync-no-change::before { width: 6px; height: 6px; flex: 0 0 auto; border-radius: 50%; background: var(--ob-text-muted); content: ""; }
.batch-sync-note { display: flex; align-items: flex-start; gap: 8px; margin: 1px 0 0; color: var(--ob-text-muted); font-size: var(--ob-size-caption); line-height: 1.5; }
.batch-sync-note svg { width: 14px; height: 14px; flex: 0 0 auto; margin-top: 1px; color: var(--ob-text-muted); }
.batch-footer-status { color: var(--ob-text-subtle); font-size: 12px; }
@media (max-width: 780px) { .source-match-grid, .batch-sync-card-top, .batch-sync-change-block { grid-template-columns: 1fr; } .batch-dialog-header, .batch-sync-quiet-intro, .source-action-row { align-items: flex-start; flex-direction: column; } .batch-dialog-header-state { width: 100%; justify-content: space-between; } .batch-sync-card-top > .batch-source-tag { justify-self: start; } .batch-sync-change-heading { padding-top: 0; } .batch-sync-change-grid { grid-template-columns: 1fr; } .batch-sync-list { max-height: 52vh; } }
.capability-row { display: flex; flex-wrap: wrap; gap: 8px; }
.capability-row label { height: 30px; padding: 0 11px; border: 1px solid var(--ob-border); border-radius: 999px; background: rgb(var(--ob-surface-rgb) / .72); }
.price-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.price-grid label { display: flex; flex-direction: column; gap: 5px; }
.price-grid em { color: var(--ob-text-muted); font-size: var(--ob-size-caption); font-style: normal; }
.price-grid input { height: 32px; padding: 0 8px; }
.test-result { border: 1px solid var(--ob-border); border-radius: 15px; padding: 12px; background: rgb(var(--ob-surface-rgb) / .72); }
.test-result.is-ok { box-shadow: inset 3px 0 0 rgb(var(--ob-success-rgb) / .68); }
.test-result.is-bad { box-shadow: inset 3px 0 0 rgb(var(--ob-danger-rgb) / .68); }

.model-grid-responsive {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
  gap: 12px;
  align-content: start;
}
@media (max-width: 640px) {
  .model-grid-responsive {
    grid-template-columns: 1fr !important;
    gap: 10px;
  }
}
.is-primary-card {
  border-color: var(--ob-border-strong);
}
.model-role-actions {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.role-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 23px;
  padding: 0 8px;
  border-radius: 5px;
  font-size: var(--ob-size-caption);
  font-weight: 600;
  border: 1px solid transparent;
  cursor: pointer;
  transition: all .15s ease;
  white-space: nowrap;
}
.role-pill svg { width: 11px; height: 11px; fill: currentColor; }
.role-pill--primary {
  color: var(--ob-text-subtle);
  background: var(--ob-chat-hover);
  border-color: var(--ob-border);
}
.role-pill--primary:hover {
  color: var(--ob-blue);
  background: var(--ob-blue-soft);
  border-color: var(--ob-blue-soft);
}
.role-pill--primary.is-active {
  color: var(--ob-blue);
  background: var(--ob-blue-soft);
  border-color: transparent;
}
.role-badge {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 8px;
  border-radius: 4px;
  font-size: var(--ob-size-caption);
  font-weight: 600;
}
.role-badge--primary {
  background: var(--ob-blue-soft);
  color: var(--ob-blue);
  border: 1px solid var(--ob-blue-soft);
}
.model-sub-id {
  margin-top: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.model-sub-id code {
  color: var(--ob-text-subtle);
  font-family: var(--ob-font-mono);
  font-size: var(--ob-size-caption);
  background: rgb(var(--ob-surface-rgb) / 0.8);
  padding: 1px 5px;
  border-radius: 4px;
}
.model-feature-strip {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.feature-tag {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 18px;
  padding: 0 6px;
  border-radius: 4px;
  font-size: var(--ob-size-caption);
  font-weight: 500;
}
.feature-tag svg { width: 10px; height: 10px; fill: currentColor; }
.feature-tag.feature-multimodal { background: var(--ob-success-soft); color: var(--ob-success); }
.feature-tag.feature-fast { background: var(--ob-warning-soft); color: var(--ob-warning); }
.feature-tag.feature-meta { background: var(--ob-blue-soft); color: var(--ob-blue); border: 1px solid var(--ob-blue-soft); }
.mac-primary-button {
  background: var(--ob-chat-selected);
  color: var(--ob-chat-text);
  border-color: transparent;
  font-weight: 500;
}
.mac-primary-button:hover:not(:disabled) {
  background: var(--ob-chat-hover);
  color: var(--ob-chat-text);
}
.is-primary-action {
  color: var(--ob-chat-text);
  border-color: transparent;
  background: var(--ob-chat-selected);
  font-weight: 500;
}
.is-primary-action:hover:not(:disabled) {
  background: var(--ob-chat-hover);
  color: var(--ob-chat-text);
}
.is-highlight-primary {
  background: var(--ob-chat-selected);
  color: var(--ob-chat-text);
  border: 1px solid var(--ob-border);
  font-weight: 500;
}
.mobile-channel-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 9px;
  border-radius: 6px;
  background: var(--ob-surface);
  border: 1px solid var(--ob-border);
  color: var(--ob-text);
  font-size: 12px;
  flex-shrink: 0;
  transition: all .15s ease;
}
.mobile-channel-pill.is-active {
  background: var(--ob-chat-selected);
  border-color: var(--ob-border-strong);
  color: var(--ob-chat-text);
}
.mobile-channel-pill-add {
  display: inline-flex;
  align-items: center;
  height: 28px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px dashed var(--ob-border);
  background: transparent;
  color: var(--ob-text-subtle);
  font-size: var(--ob-size-caption);
  flex-shrink: 0;
  white-space: nowrap;
}
.role-badge-dot {
  display: inline-grid;
  place-items: center;
  width: 14px;
  height: 14px;
  border-radius: 999px;
  font-size: 8.5px;
  font-weight: 700;
}
.role-badge-dot.is-primary { background: var(--ob-blue); color: var(--ob-text-inverse); }
.role-badge-dot.is-muted { background: var(--ob-surface-soft); color: var(--ob-text-subtle); }
.provider-avatar-mini {
  min-width: 20px;
  height: 20px;
  white-space: nowrap;
  border-radius: 6px;
  font-size: var(--ob-size-caption);
  display: grid;
  place-items: center;
  font-weight: bold;
}
:global(.channels-dialog.mac-dialog.el-dialog) {
  width: min(94vw, 760px) !important;
  max-width: calc(100vw - 20px) !important;
  margin: 16px auto !important;
  border-radius: 12px;
  background: var(--ob-surface-raised);
  box-shadow: var(--ob-shadow-dialog);
}
@media (max-width: 760px) {
  /* Dialogs are teleported to body: scoped descendants cannot select their root. */
  :global(.channels-dialog.mac-dialog.admin-dialog.el-dialog) {
    width: 100% !important;
    max-width: none !important;
    margin: calc(var(--mobile-viewport-top, 0px) + env(safe-area-inset-top, 0px)) 0 0 !important;
    height: calc(var(--mobile-viewport-height, 100dvh) - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
    max-height: calc(var(--mobile-viewport-height, 100dvh) - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border-radius: 10px 10px 0 0;
  }
  :global(.channels-dialog.mac-dialog.admin-dialog .el-dialog__header) { flex: none; padding-block: 12px 10px; }
  :global(.channels-dialog.mac-dialog.admin-dialog.batch-models-dev-dialog .el-dialog__header) { height: auto; min-height: 46px; padding: 0; }
  :global(.channels-dialog.mac-dialog.admin-dialog .el-dialog__body) { flex: 1 1 0%; min-height: 0; overflow-y: auto; overflow-x: hidden; padding-block: 12px; -webkit-overflow-scrolling: touch; }
  :global(.channels-dialog.mac-dialog.admin-dialog .el-dialog__footer) { flex: none; padding-block: 8px; }
  .batch-dialog-header { flex-direction: row; align-items: center; gap: 8px; padding: 10px max(14px, env(safe-area-inset-right, 0px)) 10px max(14px, env(safe-area-inset-left, 0px)); }
  .batch-dialog-mark, .batch-dialog-title-group p { display: none; }
  .batch-dialog-close { width: 40px; height: 40px; }
  .batch-dialog-header-state { width: auto; gap: 6px; }
  .dialog-footer { gap: 8px; }
  .dialog-actions { gap: 6px; }
  .dialog-footer .mac-dialog-button { flex: none; padding-inline: 9px; }
  .provider-editor-dialog .field-row { flex-wrap: wrap; gap: 6px; }
  .provider-model-toolbar .mac-inline-button, .provider-checklist-bar .mac-inline-button { min-height: 36px; }
  .batch-footer-status { display: none; }
  .batch-sync-list { max-height: none; overflow: visible; }
}
@media (max-width: 640px) {
  :global(.channels-dialog.mac-dialog.admin-dialog .el-dialog__body) { padding-block: 14px !important; }
  .dialog-grid { grid-template-columns: 1fr !important; }
  .span-2 { grid-column: span 1 !important; }
  .triple-grid { grid-template-columns: 1fr !important; }
  .price-grid { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; }
  .rate-row { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; }
}


/* === 彻底规范 SVG 尺寸，避免渲染过大 === */
.svg-icon-sm {
  width: 13px !important;
  height: 13px !important;
  max-width: 13px !important;
  max-height: 13px !important;
  flex-shrink: 0;
}
.svg-icon-xs {
  width: 10.5px !important;
  height: 10.5px !important;
  max-width: 10.5px !important;
  max-height: 10.5px !important;
  flex-shrink: 0;
}

/* === 统一 4 块指标卡片：绝对等高对齐，无拉伸 === */
.metric-card--unified {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  min-height: 58px;
  padding: 7px 10px;
  border-radius: 10px;
  background: var(--ob-surface);
  border: 0;
}
.metric-card--unified span {
  display: block;
  color: var(--ob-text-subtle);
  font-size: var(--ob-size-caption);
  font-weight: 600;
  letter-spacing: .05em;
  text-transform: uppercase;
  line-height: 1;
}
.metric-card--unified strong, .metric-card--unified em { white-space: normal; overflow-wrap: anywhere; }
.metric-card--unified strong {
  display: block;
  margin-top: 2px;
  color: var(--ob-text-strong);
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
}
.metric-card--unified em {
  display: block;
  margin-top: 1px;
  color: var(--ob-text-subtle);
  font-size: var(--ob-size-caption);
  font-style: normal;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}

/* === 单模型卡片运行数据：2列空间充裕，自然不挤压截断 === */
.model-stat-tile {
  min-width: 0;
  overflow-wrap: anywhere;
  border-radius: 8px;
  background: var(--ob-surface);
  border: 0;
  padding: 5px 8px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  min-height: 40px;
}
.stat-k {
  display: block;
  color: var(--ob-text-subtle);
  font-size: var(--ob-size-caption);
  font-weight: var(--ob-weight-title);
  letter-spacing: .02em;
  line-height: 1.1;
}
.stat-v-row {
  flex-wrap: wrap;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 5px;
  margin-top: 2px;
}
.stat-v {
  color: var(--ob-text);
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
  white-space: normal;
}
.stat-v--money {
  color: var(--ob-success);
}
.stat-tag {
  font-size: var(--ob-size-caption);
  color: var(--ob-success);
  font-weight: 600;
  background: var(--ob-success-soft);
  padding: 0 4px;
  border-radius: 4px;
  line-height: 1.3;
  white-space: normal;
}
.stat-sub {
  font-size: var(--ob-size-caption);
  color: var(--ob-text-subtle);
  font-weight: var(--ob-weight-medium);
  white-space: normal;
  font-variant-numeric: tabular-nums;
}

/* === 模型操作栏：强制单行不折行，对齐优雅 === */
.model-action-row {
  display: flex !important;
  align-items: center !important;
  justify-content: space-between !important;
  flex-wrap: nowrap !important;
  gap: 6px !important;
  border-top: 1px solid var(--ob-border) !important;
  padding-top: 9px !important;
  margin-top: 10px !important;
}
.model-action-group {
  display: flex !important;
  align-items: center !important;
  gap: 5px !important;
  flex-shrink: 0 !important;
  flex-wrap: nowrap !important;
}
.model-action {
  min-height: 32px;
  gap: 3px;
  padding: 0 4px;
  font-size: var(--ob-size-control);
  line-height: var(--ob-line-caption);
  font-weight: var(--ob-weight-medium);
  flex-shrink: 0 !important;
  white-space: nowrap !important;
}

/* Preserve the entire action row, even with sync and paste on a narrow card. */
@container channel-model (max-width: 410px) {
  .model-action { flex-direction: column; gap: 1px; min-height: 40px; }
}

/* === 模型 ID 药丸：同行显示，不浪费一整行 === */
.model-id-pill {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 6px;
  background: rgb(var(--ob-surface-rgb) / 0.88);
  border: 1px solid var(--ob-border);
  color: var(--ob-text-subtle);
  font-family: var(--ob-font-mono);
  font-size: var(--ob-size-caption);
  line-height: 1.35;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* === 模型卡片分组：清晰归纳【配置】与【数据】 === */
.model-group-block {
  border-top: 1px solid var(--ob-border);
  padding-top: 10px;
}
.group-header {
  font-size: 12px;
  font-weight: var(--ob-weight-title);
  color: var(--ob-text-muted);
  letter-spacing: .05em;
  text-transform: uppercase;
  margin-bottom: 6px;
  display: flex;
  align-items: center;
  gap: 4px;
}
/* These wrappers are layout-neutral on desktop; only phone disclosures collapse. */
.channels-view .mobile-channel-only { display: none; }
.channel-provider-details, .model-section-body, .channel-models-title, .channel-identity-badges { display: contents; }
.channel-search-context { display: none; }

/* Phone: a quiet macOS inspector above a model-first list, with a single page
   scroller. Secondary data expands in flow, never in a clipped floating layer. */
@media (max-width: 760px) {
  .channels-view {
    --channel-surface: var(--ob-sidebar);
    --channel-inset: var(--ob-surface-soft);
    --channel-line: var(--ob-border);
    --channel-ink: var(--ob-text);
    --channel-muted: var(--ob-text-subtle);
    --channel-accent: var(--ob-chat-text);
    --channel-accent-wash: var(--ob-chat-selected);
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    overscroll-behavior-y: contain;
    touch-action: pan-y pinch-zoom;
  }
  .channels-workspace, .channel-detail, .channel-detail-stack, .channel-models-panel {
    display: flex;
    flex-direction: column;
    flex: 1 1 0%;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }
  .channels-workspace { padding: 0 16px calc(8px + env(safe-area-inset-bottom, 0px)); }
  /* Keep the full channel card and a usable minimum model panel. A fixed
     flex basis (not auto/content height) leaves long lists scrolling inside
     the panel; only insufficient viewport space overflows the outer stack. */
  .channel-detail-stack { height: 100%; gap: 8px; overflow-y: auto; overscroll-behavior: contain; }
  .channel-models-panel { flex: 1 0 240px; min-height: 240px; }
  .channels-heading { display: none; }
  .channel-models-header { flex: none; }
  .channels-overview { flex: none; max-height: 120px; overflow-y: auto; }
  .channels-view .channel-overview-card { flex: none; max-height: none; overflow: visible; }
  .channels-mobile-header-actions { grid-column: 1 / -1; justify-self: end; }
  .model-list-scroll {
    flex: 1 1 0%; min-height: 0; min-width: 0; overflow-y: auto; scrollbar-width: none;
    grid-template-columns: minmax(0, 1fr) !important;
    grid-auto-rows: max-content;
    overscroll-behavior: auto;
    scrollbar-gutter: auto;
    padding: 12px 0 0;
    gap: 12px;
  }
  .channels-view .mobile-channel-only { display: inline-flex; }
  .channel-chevron {
    width: 16px; height: 16px; flex: 0 0 auto; fill: none;
    stroke: currentColor; stroke-width: var(--ob-icon-stroke); stroke-linecap: round; stroke-linejoin: round;
  }
  .channel-chevron { transition: transform .16s ease; }
  .channel-chevron.is-open { transform: rotate(180deg); }
  .channel-quiet-control {
    display: inline-flex; align-items: center; justify-content: center; gap: 2px;
    min-height: 44px; min-width: 44px; padding: 0 8px; border-radius: 9px;
    color: var(--channel-muted); background: transparent;
  }
  .channel-quiet-control.is-selected { color: var(--channel-accent); background: var(--channel-accent-wash); }
  .channels-header {
    display: grid; grid-template-columns: minmax(0, 1fr) auto;
    gap: 0 8px; height: auto; padding: 8px 14px;
    border: 0; background: transparent; backdrop-filter: none;
  }
  .channels-mobile-header-actions { align-items: center; gap: 2px; }
  .channels-toolbar { display: none; }
  .channels-toolbar.is-open {
    display: flex; grid-column: 1 / -1; flex-wrap: wrap; gap: 4px;
    padding: 6px; margin-top: 6px; border: 1px solid var(--channel-line);
    border-radius: 12px; background: var(--channel-surface);
  }
  .channels-refresh-label { display: inline; }
  .channels-view .mac-toolbar-button, .channels-view .mac-small-button {
    min-height: 44px; height: auto; padding: 0 10px;
    border: 1px solid transparent; border-radius: 10px;
    background: transparent; box-shadow: none;
  }
  .channels-view .channels-add { margin-left: auto; }
  .channels-view .mac-primary-button {
    background: var(--ob-chat-selected); border-color: transparent;
    border-radius: 9px; color: var(--ob-chat-text);
  }
  .channels-view .mac-toolbar-button:hover:not(:disabled),
  .channels-view .mac-small-button:hover:not(:disabled),
  .channels-view .model-action:hover:not(:disabled) { transform: none; box-shadow: none; }
  .channels-view button:focus-visible, .channels-view select:focus-visible {
    outline: 2px solid var(--channel-accent); outline-offset: -2px;
  }
  .channels-overview { display: none; padding: 0 14px 12px; }
  .channels-overview.is-open { display: block; }
  .channels-view .channels-overview-panel {
    display: block; overflow: visible; padding: 12px;
    border: 1px solid var(--channel-line); border-radius: 14px;
    background: var(--channel-surface); box-shadow: none;
  }
  .channels-overview-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .channels-view .channels-overview-grid > div {
    min-width: 0; flex-wrap: wrap; gap: 2px 6px; padding: 0; border: 0; overflow-wrap: anywhere;
  }
  .channels-overview-grid > div:last-child { grid-column: 1 / -1; padding-top: 10px; border-top: 1px solid var(--channel-line); }
  .channels-switcher { display: none; }
  /* Empty channels still expose creation immediately, not behind an unexplained blank state. */
  .channels-view .channel-empty-actions { display: flex; flex-direction: column; align-items: stretch; gap: 8px; margin-top: 12px; }
  .channel-empty-actions select { min-height: 44px; }
  .channels-view .channel-overview-card {
    padding: 12px 14px; border: 1px solid var(--channel-line); border-radius: 16px;
    background: var(--channel-surface); box-shadow: none;
  }
  .channel-overview-layout { flex-direction: column; gap: 0; }
  .channel-overview-layout > div { width: 100%; }
  .channel-identity { display: grid; grid-template-columns: 34px minmax(0, 1fr) auto; gap: 6px 10px; }
  .channel-identity-badges { display: flex; grid-column: 2 / -1; flex-wrap: wrap; gap: 4px; min-width: 0; }
  .channel-identity .channel-desktop-name { display: none; }
  .channel-identity .provider-avatar--lg { width: 34px; height: 34px; border-radius: 11px; margin: 0 4px 5px 0; align-self: end; }
  .channels-view .channel-mobile-picker { flex-direction: column; flex: 1 1 0; min-width: 0; gap: 5px; }
  .channel-provider-select { position: relative; display: block; min-width: 0; }
  .channel-mobile-picker select {
    appearance: none; -webkit-appearance: none; background-image: none;
    width: 100%; min-width: 0; min-height: 44px; margin: 0;
    padding: 0 34px 0 10px; border: 1px solid var(--channel-line); border-radius: 9px;
    background-color: var(--channel-inset); color: var(--channel-ink); cursor: pointer;
  }
  .channel-switch-icon { position: absolute; right: 10px; top: calc(50% - 8px); width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: var(--ob-icon-stroke); stroke-linecap: round; stroke-linejoin: round; pointer-events: none; color: var(--channel-muted); }
  .channel-provider-toggle { align-self: end; height: 44px; }
  .channel-identity .mini-chip { box-shadow: none; background: var(--channel-inset); color: var(--channel-muted); }
  .channel-identity .role-badge { margin: 0; }
  .channel-identity .mini-chip.is-enabled::before {
    content: ''; width: 5px; height: 5px; margin-right: 4px; border-radius: 50%; background: var(--ob-success);
  }
  .channel-provider-details { display: block; }
  .channel-overview-card:not(.is-open) .channel-provider-details,
  .channel-overview-card:not(.is-open) .channel-actions { display: none; }
  .channel-connection { margin-top: 12px; gap: 6px; border-top: 1px solid var(--channel-line); padding-top: 12px; }
  .channel-kv { overflow: visible; }
  .channel-kv > span { width: 28px; }
  .channel-kv > code { overflow: visible; white-space: normal; overflow-wrap: anywhere; }
  .provider-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 12px; }
  .provider-metrics .metric-card--unified {
    height: auto; padding: 8px 10px; border: 0; border-radius: 10px;
    background: var(--channel-inset); box-shadow: none;
  }
  .provider-metrics .metric-card strong, .provider-metrics .metric-card em {
    overflow: visible; white-space: normal; overflow-wrap: anywhere;
  }
  .channel-actions { padding: 8px 0 0; margin-top: 10px; gap: 4px; border-top: 1px solid var(--channel-line); }
  .channels-view .channel-actions .mac-small-button { padding-inline: 6px; }
  .channels-view .channel-batch-sync { padding-inline: 6px; }
  .channels-view button.feature-tag { min-height: 32px; }
  .channel-actions .is-danger { margin-left: auto; }
  .channels-view .channel-models-panel { border: 0; border-radius: 0; background: transparent; box-shadow: none; }
  .channel-models-header {
    display: grid; grid-template-columns: minmax(0, 1fr) auto;
    align-items: center; padding: 0; gap: 10px 8px; border: 0;
  }
  .channel-models-heading, .channel-models-actions { display: contents; }
  .channel-models-title { display: flex; align-items: center; gap: 6px; min-width: 0; grid-area: 1 / 1; }
  .channel-models-title .mini-chip { background: transparent; box-shadow: none; padding: 0; color: var(--channel-muted); }
  .channel-models-actions .mac-primary-button { grid-area: 1 / 2; }
  .channel-model-search { grid-area: 2 / 1; min-width: 0; }
  .channel-model-search input { min-height: 44px; border-radius: 10px; background: var(--channel-inset); border-color: transparent; padding-left: 30px; padding-right: 36px; font-size: 16px; }
  .channel-model-search input:placeholder-shown { padding-right: 8px; }
  .channel-model-search button { min-width: 44px; min-height: 44px; right: 0; }
  .channel-batch-sync { grid-area: 2 / 2; }
  /* Search is a local workspace, not another scrollable page around the list.
     The original detail DOM and expansion flags are preserved for restoration. */
  .channels-view.is-model-search .channels-header,
  .channels-view.is-model-search .channels-overview,
  .channels-view.is-model-search .channel-overview-card,
  .channels-view.is-model-search .channel-models-title,
  .channels-view.is-model-search .channel-models-actions { display: none; }
  .channels-view.is-model-search .channel-detail-stack { overflow: hidden; overflow-y: hidden; gap: 0; }
  .channels-view.is-model-search .channel-models-panel { flex: 1 1 0%; min-height: 0; }
  .channels-view.is-model-search .channel-models-header { display: block; }
  .channels-view.is-model-search .channel-search-context { display: flex; flex: 0 0 auto; align-items: center; justify-content: space-between; gap: 8px; min-height: 44px; padding-bottom: 6px; }
  .channel-search-context > div { display: flex; flex: 1 1 0; align-items: baseline; min-width: 0; gap: 8px; }
  .channel-search-context strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--channel-ink); font-size: 13px; font-weight: 500; }
  .channel-search-context span { flex: 0 0 auto; color: var(--channel-muted); font-size: 12px; }
  .channel-search-context > button { flex: 0 0 auto; color: var(--channel-accent); }
  .channels-view.is-model-search .channel-model-empty { overflow-y: auto; padding: 16px; }
  .channels-view.is-model-search .model-list-scroll { overscroll-behavior: contain; }
  .channel-batch-desktop-label { display: none; }
  .channels-view .model-card {
    min-width: 0; padding: 12px 14px 6px; border: 1px solid var(--ob-border-soft); border-radius: 16px;
    background: var(--channel-surface);
  }
  .channels-view .model-card.is-primary-card {
    border-color: var(--ob-border-strong);
  }
  .channels-view .model-card:hover { transform: none; }
  .model-head { display: grid; grid-template-columns: minmax(0, 1fr) 44px; position: relative; gap: 4px; }
  .model-title-block { grid-area: 1 / 1; padding-right: 0; }
  /* A real grid cell, not an absolute button beneath the following title's
     padding box. Only this target captures sorting; the card scrolls normally. */
  .channels-view .model-drag { display: grid; place-items: center; grid-area: 1 / 2; position: relative; z-index: 1; align-self: start; width: 44px; min-height: 44px; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; border-radius: 8px; }
  .channels-view .model-drag-grip { width: var(--ob-icon-touch); height: var(--ob-icon-touch); pointer-events: none; }
  .channels-view .model-sort-chosen .model-drag { color: var(--channel-accent); background: var(--channel-accent-wash); }
  .channels-view .model-drag:disabled { touch-action: pan-y pinch-zoom; }
  .model-title-row { flex-wrap: wrap; gap: 0 8px; }
  .model-title-row > .min-w-0 { flex: 1 1 120px; padding-right: 0; }
  .channels-view .model-title { min-height: 44px; white-space: normal; overflow-wrap: anywhere; text-align: left; }
  .channels-view .role-pill { min-height: 44px; padding: 0; border: 0; background: transparent; border-radius: 6px; box-shadow: none; }
  .channels-view .role-pill.is-active { background: transparent; }
  .model-feature-strip { margin-top: 0; gap: 4px; }
  .channels-view .feature-tag { height: auto; min-height: 18px; max-width: 100%; overflow-wrap: anywhere; }
  .channels-view .model-group-block { padding: 0; margin-top: 0; border: 0; border-radius: 0; background: transparent; }
  .channels-view .model-specs-group { margin-top: 12px; border-top: 1px solid var(--channel-line); }
  .channels-view .model-section-toggle {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    width: 100%; min-height: 44px; padding: 5px 0; border-radius: 6px; text-align: left;
  }
  .model-specs-summary { display: flex; flex-wrap: wrap; gap: 2px 12px; min-width: 0; color: var(--channel-muted); }
  .model-specs-summary strong { color: var(--channel-ink); font-weight: 600; font-variant-numeric: tabular-nums; }
  .model-section-label { display: inline-flex; align-items: center; gap: 1px; flex: 0 0 auto; color: var(--channel-muted); }
  .model-runtime-summary { display: flex; flex-wrap: wrap; gap: 2px 6px; min-width: 0; color: var(--channel-muted); overflow-wrap: anywhere; }
  .model-runtime-summary strong { font-weight: 500; }
  .model-section-body { display: block; padding: 8px; margin: 0 0 8px; border-radius: 10px; background: var(--channel-inset); }
  .model-group-block:not(.is-open) .model-section-body { display: none; }
  .model-section-body > .group-header { display: none; }
  .channels-view .soft-stat { min-width: 0; padding: 6px; border-radius: 6px; overflow-wrap: anywhere; }
  .channels-view .rate-row span { padding: 4px 6px; border-radius: 6px; box-shadow: none; }
  .channels-view .rate-row strong { overflow: visible; white-space: normal; overflow-wrap: anywhere; }
  .channels-view .model-stat-tile { min-width: 0; border: 0; border-radius: 6px; padding: 5px 6px; }
  .stat-v-row { flex-wrap: wrap; gap: 2px 5px; }
  .channels-view .stat-v, .channels-view .stat-sub, .channels-view .stat-tag { min-width: 0; white-space: normal; overflow-wrap: anywhere; }
  .channels-view .thinking-level-chip { min-height: 44px; border-radius: 8px; }
  /* Legacy desktop groups use display:flex !important. Flatten them explicitly
     on phones so the four everyday actions share one row, in both disclosure states. */
  .channels-view .model-action-row { display: grid !important; grid-template-columns: repeat(3, minmax(0, 1fr)) 44px; gap: 2px !important; margin-top: 4px; padding-top: 6px !important; border-top-color: var(--channel-line) !important; }
  .channels-view .model-action-row.has-sync { grid-template-columns: minmax(0, 1fr) minmax(0, .8fr) minmax(0, 1.1fr) minmax(0, .8fr) 44px; }
  .channels-view .model-action-row .model-action-group { display: contents !important; }
  .channels-view .model-action { display: inline-flex; align-items: center; min-width: 0; min-height: 44px; height: auto !important; justify-content: center; margin: 0; padding: 0 !important; border: 0; border-radius: 9px; background: transparent; box-shadow: none; }
  .channels-view .model-action.is-primary-action { order: 0; color: var(--ob-chat-text); background: var(--ob-chat-selected); }
  .model-edit-action { order: 1; }
  .model-sync-action { order: 2; }
  .model-copy-action { order: 3; }
  /* Do not hide a lone delete action behind an empty-looking overflow menu.
     Paste remains conditional on a compatible copied configuration. */
  .model-action-row .is-danger { order: 4; grid-column: -2 / -1; }
  .model-paste-action { order: 5; grid-column: 1 / -1; justify-self: end; }
  .channels-view .model-paste-action { min-width: 88px; flex-direction: row; gap: 5px; background: var(--ob-surface-soft); }
  .channels-view.is-model-search .default-spec-banner { display: none; }
}

/* 新增：默认规格提示条、渠道模型勾选清单、主力切换保护与全目录搜索 */
.channel-batch-sync.is-highlight-sync {
  background: var(--ob-blue-soft);
  color: var(--ob-blue);
  border-color: rgb(var(--ob-blue-rgb) / .24);
  font-weight: var(--ob-weight-title);
}
.default-spec-banner {
  margin: 10px 16px 0;
  padding: 9px 12px;
  border-radius: 9px;
  background: var(--ob-warning-soft);
  border: 1px solid rgb(var(--ob-warning-rgb) / .24);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  flex-shrink: 0;
}
.default-spec-banner-text { color: var(--ob-text); font-size: 12px; line-height: 1.45; }
.default-spec-banner-text strong { color: var(--ob-warning); font-weight: var(--ob-weight-title); }
.default-spec-banner-btn {
  border: 1px solid rgb(var(--ob-blue-rgb) / .24);
  border-radius: 6px;
  background: var(--ob-blue-soft);
  color: var(--ob-blue);
  font-size: var(--ob-size-caption);
  font-weight: var(--ob-weight-title);
  padding: 4px 10px;
  white-space: nowrap;
}
.default-spec-banner-btn:hover:not(:disabled) { filter: brightness(.95); }
.feature-default-spec {
  border: 1px solid rgb(var(--ob-warning-rgb) / .26);
  background: var(--ob-warning-soft);
  color: var(--ob-warning);
  cursor: pointer;
}
.feature-default-spec:hover { filter: brightness(.95); }
.feature-unbound-meta {
  border: 1px solid var(--ob-border);
  background: var(--ob-hover);
  color: var(--ob-text-subtle);
  cursor: pointer;
}
.feature-unbound-meta:hover { color: var(--ob-text); background: var(--ob-chat-hover); }

.provider-model-toolbar { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.mac-inline-button.is-accent-inline {
  background: var(--ob-blue-soft);
  color: var(--ob-blue);
  border-color: rgb(var(--ob-blue-rgb) / .22);
  font-weight: var(--ob-weight-title);
}
.provider-checklist-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.provider-checklist-search { flex: 1; min-width: 140px; height: 30px; font-size: 12px; }
.provider-fetch-hint {
  margin: 0;
  padding: 6px 9px;
  border-radius: 7px;
  background: var(--ob-blue-soft);
  color: var(--ob-blue);
  font-size: var(--ob-size-caption);
  line-height: 1.45;
}
.provider-checklist {
  max-height: min(210px, 30vh);
  overflow: auto;
  border: 1px solid var(--ob-border);
  border-radius: 8px;
  background: var(--ob-bg);
}
.provider-checklist-empty {
  padding: 18px 12px;
  border: 1px dashed var(--ob-border);
  border-radius: 8px;
  text-align: center;
  color: var(--ob-text-muted);
  font-size: 12px;
}
.provider-check-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--ob-border);
  cursor: pointer;
}
.provider-check-row:last-child { border-bottom: 0; }
.provider-check-row:hover { background: var(--ob-chat-hover); }
.provider-check-row.is-removed { opacity: .66; background: var(--ob-danger-soft); }
.provider-check-left { display: flex; align-items: flex-start; gap: 8px; min-width: 0; flex: 1; }
.provider-check-left input[type="checkbox"] { margin-top: 3px; flex-shrink: 0; }
.provider-check-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.provider-check-title { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: var(--ob-size-control); color: var(--ob-text-strong); }
.provider-check-id { font-size: var(--ob-size-caption); color: var(--ob-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.provider-check-meta { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; flex-shrink: 0; }
.provider-check-meta em { font-style: normal; font-size: var(--ob-size-caption); color: var(--ob-text-subtle); font-family: var(--ob-font-mono); }
.mini-chip.is-info { background: var(--ob-blue-soft); color: var(--ob-blue); }
.mini-chip.is-warn-chip { background: var(--ob-warning-soft); color: var(--ob-warning); }
.mini-chip.is-danger-chip { background: var(--ob-danger-soft); color: var(--ob-danger); }

.provider-primary-guard {
  margin-top: 12px;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid rgb(var(--ob-warning-rgb) / .32);
  background: var(--ob-warning-soft);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.provider-primary-guard-title { color: var(--ob-warning); font-size: 12px; font-weight: var(--ob-weight-title); }
.provider-primary-guard-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--ob-text); }
.provider-primary-guard-row select { flex: 1; min-width: 180px; height: 32px; font-size: 12px; }

.catalog-match-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px solid var(--ob-border);
  font-size: 12px;
  line-height: 1.45;
}
.catalog-match-status.is-matched { background: var(--ob-success-soft); border-color: rgb(var(--ob-success-rgb) / .24); }
.catalog-match-status.is-suggested { background: var(--ob-blue-soft); border-color: rgb(var(--ob-blue-rgb) / .24); }
.catalog-match-status.is-empty { background: var(--ob-warning-soft); border-color: rgb(var(--ob-warning-rgb) / .24); }
.catalog-el-select { width: 100%; }
:global(.catalog-select-popper .el-select-dropdown__item) {
  height: auto;
  min-height: 44px;
  padding: 6px 12px;
  line-height: 1.35;
}
:global(.catalog-popper-option) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  min-width: 0;
}
:global(.catalog-popper-main) {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
:global(.catalog-popper-title) {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: var(--ob-size-control);
  color: var(--ob-text-strong);
}
:global(.catalog-popper-title strong) {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}
:global(.catalog-popper-badge) {
  flex: 0 0 auto;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--ob-blue-soft);
  color: var(--ob-blue);
  font-size: var(--ob-size-caption);
  font-style: normal;
  font-weight: 600;
}
:global(.catalog-popper-sub) {
  font-size: var(--ob-size-caption);
  color: var(--ob-text-subtle);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
:global(.catalog-popper-specs) {
  flex: 0 0 auto;
  font-size: var(--ob-size-caption);
  color: var(--ob-text-subtle);
  font-family: var(--ob-font-mono);
  white-space: nowrap;
}
.batch-source-tag.is-warn { border-color: rgb(var(--ob-warning-rgb) / .24); background: var(--ob-warning-soft); color: var(--ob-warning); }

@media (max-width: 760px) {
  .default-spec-banner { margin: 8px 0 4px; padding: 9px 11px; flex-direction: column; align-items: stretch; }
  .default-spec-banner-btn { align-self: flex-start; min-height: 36px; }
  .provider-check-row { flex-direction: column; align-items: stretch; gap: 6px; }
  .provider-check-meta { align-items: flex-start; padding-left: 22px; }
  .provider-primary-guard-row { flex-direction: column; align-items: stretch; }
  .provider-primary-guard-row select { width: 100%; }
  .batch-source-row-inline { flex-wrap: wrap; }
}

@media (prefers-reduced-motion: reduce) { .channel-chevron { transition: none; } }

@media (prefers-reduced-motion: reduce) {
  .channel-chevron, .model-card, .thinking-level-chip, .status-icon { transition: none; }
}
</style>
