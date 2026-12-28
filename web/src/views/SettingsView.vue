<script setup>
import { computed, defineAsyncComponent, inject, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { ArrowUp, Bell, Bot, Brain, Check, ChevronRight, Globe, ListChecks, Paperclip, Plus, Puzzle, RefreshCw, Search, Shield, SlidersHorizontal, Sparkles, SquarePen, Webhook, Wrench, X } from "@lucide/vue";
import { Api, apiError } from "../api";
import { authMode } from '../authMode.js';
import SettingsValueDialog from "./SettingsValueDialog.vue";
import ModelOrderPicker from "../components/ModelOrderPicker.vue";
import {shortcut} from '../desktopClient.js';
import DeviceNotifications from "../pwa/DeviceNotifications.vue";
import SystemExtensionDefaults from "../components/SystemExtensionDefaults.vue";
import { settingDisplayValue, settingStorageValue, settingRangeLabel } from "./settingsDisplay.js";
import { applyFeatureSettings } from "../featureToggles.js";
import { mobileSelectOptions } from "../mobileSelect.js";
import { usePageSubject } from "../assistant/pageRegistry.js";
import { useResourceChanges } from "../assistant/resourceChanges.js";

const props = defineProps({desktopSettings: {type: Boolean, default: false}, desktopTarget: Object, restarting: Boolean});
const emit = defineEmits(['restart']);
const DesktopSystem = defineAsyncComponent(() => import('./desktopSystem/DesktopSystem.vue'));
const webhookEnvironment = ref(null);
const MdEditor = defineAsyncComponent(() => import("../components/AdaptiveMdEditor.vue"));
const PromptTemplateEditor = defineAsyncComponent(() => import("../components/PromptTemplateEditor.vue"));
const userMessageTemplateCompletionRoots = ['time', 'message', 'conversation', 'runtimeInfo.model', 'runtimeInfo.host', 'runtimeInfo.os', 'folderWorkspaceDir'];
function templateCompletionRoots(path) {
  if (path === 'userMessageTemplate.template') return userMessageTemplateCompletionRoots;
  return null;
}

function builtinPrompt(spec) {
  return spec?.defaultValue || "";
}

const loading = ref(false);
const loaded = ref(false);
const loadError = ref('');
const systemExtensions = ref(null);
const saving = reactive({});
const domains = ref([]);
const specs = ref({});
const values = ref({});
const masked = ref({});
const usingBuiltin = ref({});
const draft = reactive({});
const activeDomain = ref("agent");
async function loadWebhookEnvironment() {
  try { webhookEnvironment.value = await Api.webhookEnvironment(); } catch { webhookEnvironment.value = null; }
}
watch(activeDomain, domain => {
  if (domain === 'webhooks' && !props?.desktopSettings) void loadWebhookEnvironment();
});
const query = ref("");
const searchTerm = computed(() => query.value.trim());
const revision = ref(0);
const editingPath = ref("");
const editingSpec = computed(() => specs.value[editingPath.value]);
// Keep a scalar editor separate from the persisted row and any in-flight refresh of other fields.
const editorOpen = ref(false);
const editValue = ref("");
const editError = ref("");
let editOrigin;
const savedNotice = ref(null);
const editingPromptPath = ref("");
const promptPreviewOpen = ref(false);
const promptPreviewText = ref("");
const promptPreviewTitle = ref("");
const promptPreviewIsTemplate = ref(false);
const previewingPrompt = ref("");
const testingNotification = ref(false);
const testingBrowser = ref(false);
const changingNotices = ref(false);
const notices = props?.desktopSettings ? null : inject('desktopNotifications', null);
const setNotices = notices?.setEnabled;
async function toggleDesktopNotices(event) {
  if (!event.isTrusted || changingNotices.value) return;
  changingNotices.value = true;
  try {
    const updated = await setNotices(!desktopNotices.value);
    if (typeof updated !== 'boolean') throw new Error();
    desktopNotices.value = updated;
  } catch { ElMessage.error('未能保存桌面通知设置，请重试。'); }
  finally { changingNotices.value = false; }
}
const desktopNotices = ref(notices?.enabled?.());
if (notices?.enabled) {
  let stop;
  onMounted(() => { stop = notices.onChange?.(() => { desktopNotices.value = notices.enabled(); }); });
  onBeforeUnmount(() => stop?.());
}
const browserProbe = ref(null);
const browserEditResult = ref(null);
watch(browserEditResult, result => result?.scrollIntoView({block: 'nearest'}), {flush: 'post'});
const browserEndpoint = computed(() => String(editingPath.value === 'browser.mainEndpoint' ? editValue.value : draft['browser.mainEndpoint'] || '').trim());
const browserProbeState = computed(() => browserProbe.value?.endpoint === browserEndpoint.value ? browserProbe.value : null);
const compressionModels = ref([]);
const extensionOptions = ref([]);
const newConversationModel = ref("");
const assistantModelOptions = computed(() => [{value: "", label: "跟随新会话默认模型"},
  ...compressionModels.value.map((model) => ({value: model.key, label: model.label || model.model || model.key}))]);
// The model new assistant conversations get: the assistant's own default, else the new-conversation default.
const assistantModel = computed(() => {
  const key = draft["assistant.model"] || newConversationModel.value;
  return compressionModels.value.find((model) => model.key === key) || null;
});
function thinkingLabel(level) {
  return (specs.value?.["assistant.thinkingLevel"]?.choices || []).find((item) => item.value === level)?.label || level;
}
const assistantThinkingOptions = computed(() => {
  const model = assistantModel.value;
  const levels = model?.thinkingLevels || [];
  const fallback = model?.defaultThinkingLevel || levels[0] || "";
  return [{value: "", label: fallback ? `默认（${thinkingLabel(fallback)}）` : "默认"},
    ...(specs.value?.["assistant.thinkingLevel"]?.choices || []).filter((item) => item.value && levels.includes(item.value))];
});
// A stored level or Fast the model cannot use does not apply to new conversations; show what does.
const assistantThinkingValue = computed(() => {
  const value = draft["assistant.thinkingLevel"] || "";
  return assistantThinkingOptions.value.some((item) => item.value === value) ? value : "";
});
const assistantFastSupported = computed(() => Boolean(assistantModel.value?.supportsFast));
// The extension list is saved once its dropdown closes (or a tag is removed), not on every pick.
function setAssistantExtensions(spec, value) {
  const picked = new Set(value || []);
  draft[spec.path] = optionsFor(spec).map((item) => item.value).filter((item) => picked.has(item));
}
async function saveAssistantExtensions(spec) {
  await nextTick();
  if (isDirty(spec) && !saving[spec.path]) await save(spec);
}
async function selectAssistantModel(spec, value) {
  if (!(await selectOption(spec, value))) return false;
  const levelSpec = specs.value?.["assistant.thinkingLevel"], fastSpec = specs.value?.["assistant.fastMode"];
  if (levelSpec && draft[levelSpec.path] && assistantThinkingValue.value !== draft[levelSpec.path]) await selectOption(levelSpec, "");
  if (fastSpec && draft[fastSpec.path] && !assistantFastSupported.value) await toggleBool(fastSpec);
  return true;
}


const selectOptions = {
  "memory.provider": [
    { value: "builtin", label: "内置模式" },
    { value: "external", label: "外部服务" },
  ],
};

const domainIcons = computed(() => ({
  agent: Bot, tools: Wrench, work_items: ListChecks, assistant: Sparkles, features: Puzzle, updates: ArrowUp,
  browser: Globe, memory: Brain, media: Paperclip, notifications: Bell, web: Shield, webhooks: Webhook, interface: SlidersHorizontal,
}));
const refreshTarget = inject('settingsRefreshTarget', null);
const settingsContent = ref(null);
const expandedDetails = reactive(new Map());
// Short reading labels only. The full server text stays searchable and is shown in details.
const summaries = {
  'agent.maxRunWallSeconds': '设为 0 时不限制单轮时长。',
  'agent.noProgressRounds': '连续重复相同调用时先提醒，仍无进展再停止本轮。',
  'models.namingModels': '生成会话标题。默认优先用预计费用最低的计费模型。',
  'agent.namingTimeoutS': '单次生成会话标题的最长等待时间。',
  'agent.namingMaxRetries': '首次失败后额外尝试的次数。',
  'agent.namingMaxTurns': '用于命名的最近对话轮数。设为 0 时读取全部。',
  'agent.namingMaxChars': '命名时保留完整用户输入，优先裁剪助手输出。',
};
function detailsOpen(spec) {
  if (expandedDetails.has(spec.path)) return expandedDetails.get(spec.path);
  // Reveal hidden matches (including deep links) and live model-order feedback.
  const q = searchTerm.value.toLowerCase();
  if (q && !String(spec.title || "").toLowerCase().includes(q)) return true;
  return spec.path === 'models.namingModels' && Boolean(draft[spec.path]?.length || isDirty(spec));
}
watch([activeDomain, searchTerm], () => {
  expandedDetails.clear();
  settingsContent.value?.scrollTo?.({top: 0, behavior: 'instant'});
}, {flush: 'post'});

function okOrThrow(data) { if (data?.ok === false) throw new Error(data.error || "操作失败"); return data; }
function matchesQuery(spec) {
  const q = searchTerm.value.toLowerCase();
  if (!q) return true;
  return [spec?.path, spec?.title, spec?.desc, summaries[spec?.path], spec?.effect, spec?.unit]
    .some((x) => String(x || "").toLowerCase().includes(q));
}
const managedMaintenancePaths = new Set(['web.enabled', 'web.host', 'web.port', 'tools.skillsDir', 'mcp.installDir', 'media.downloadDir', 'web.loginRequestTtlSeconds']);
function settingAvailable(spec) {
  if (!spec) return false;
  if (authMode.value !== 'controller' && (spec.group === 'web_notifications' || spec.group === 'features' || spec.group === 'updates' || /^(telegram\.|web\.(taskNotifications|interactionNotifications)\.)/.test(spec.path))) return false;
  return !['managed', 'gateway'].includes(authMode.value) || !managedMaintenancePaths.has(spec.path);
}
function specsForSection(section) {
  return (section?.paths || []).map((path) => specs.value[path]).filter(settingAvailable).filter(matchesQuery);
}
function revealNotificationDomain() {
  if (props?.desktopSettings) return;
  const params = new URLSearchParams(window.location.search);
  if (window.location.pathname === '/settings' && params.get('section') === 'system-settings' && params.get('domain') === 'notifications') {
    activeDomain.value = 'notifications';
    query.value = '';
  }
}
onMounted(() => window.addEventListener('openbear:notification-navigated', revealNotificationDomain));
onBeforeUnmount(() => window.removeEventListener('openbear:notification-navigated', revealNotificationDomain));

function matchesDeviceNotificationQuery() {
  const q = searchTerm.value.toLowerCase();
  if (notices) return !q || '桌面通知 本设备 客户端 托盘 开启 关闭 notification'.includes(q);
  return !q || '通知 本设备系统通知 浏览器 pwa 安卓 android chrome 应用 权限 开启 关闭 测试 notification push'.includes(q);
}
function matchesExtensionDefaultsQuery() {
  const q = searchTerm.value.toLowerCase();
  return !q || '新会话默认扩展 系统默认 工具 自动允许模型开启扩展 extensions token'.includes(q);
}
function domainSettingCount(domain, filtered = false) {
  return (domain?.sections || []).reduce((total, section) => {
    if (filtered) return total + specsForSection(section).length;
    return total + (section.paths || []).filter((path) => settingAvailable(specs.value[path])).length;
  }, (domain?.key === 'notifications' && (!filtered || matchesDeviceNotificationQuery()) ? 1 : 0)
    + (domain?.key === 'tools' && (!filtered || matchesExtensionDefaultsQuery()) ? 1 : 0));
}
const activeDomainInfo = computed(() => {
  const domain = domains.value.find((domain) => domain.key === activeDomain.value) || domains.value[0] || {};
  return ['managed', 'gateway'].includes(authMode.value) && domain.key === 'notifications' ? {...domain, desc: '本设备系统通知；实例登录和健康事件由主控管理。'} : domain;
});
const visibleSections = computed(() => {
  const sourceDomains = searchTerm.value ? domains.value : [activeDomainInfo.value];
  return sourceDomains.flatMap((domain) => (domain?.sections || []).map((section) => ({
    ...section,
    domainKey: domain.key,
    domainTitle: domain.title,
    specs: specsForSection(section),
  }))).filter((section) => section.specs.length > 0);
});
const showDeviceNotifications = computed(() => domains.value.some(domain => domain.key === 'notifications') &&
  (searchTerm.value ? matchesDeviceNotificationQuery() : activeDomain.value === 'notifications'));
const showExtensionDefaults = computed(() => domains.value.some(domain => domain.key === 'tools') &&
  (searchTerm.value ? matchesExtensionDefaultsQuery() : activeDomain.value === 'tools'));
const totalSettings = computed(() => Object.values(specs.value || {}).filter(settingAvailable).length + Number(domains.value.some(domain => domain.key === 'notifications'))
  + Number(domains.value.some(domain => domain.key === 'tools')));
const restartCount = computed(() => Object.values(specs.value || {}).filter(settingAvailable).filter((s) => s.effect === "需要重启").length);
const dirtyCount = computed(() => Object.values(specs.value || {}).filter(settingAvailable).filter((spec) => isDirty(spec)).length);
const resultCount = computed(() => visibleSections.value.reduce((total, section) => total + section.specs.length, Number(showDeviceNotifications.value) + Number(showExtensionDefaults.value)));
function optionsFor(spec) {
  if (spec?.path === "assistant.extensions") return extensionOptions.value;
  if (Array.isArray(spec?.choices) && spec.choices.length) return spec.choices;
  return selectOptions[spec?.path] || [];
}
function hasOptions(spec) { return spec?.kind !== "multi" && optionsFor(spec).length > 0; }
function isMulti(spec) { return spec?.kind === "multi"; }
function isPromptEditorSpec(spec) { return spec?.editor === "prompt" || spec?.editor === "template"; }
function isPromptEditing(spec) { return editingPromptPath.value === spec?.path; }
function promptVariableLabel(name, spec) { return spec?.editor === 'template' ? `[[ ${name} ]]` : `{${name}}`; }
function isLongText(spec) { return spec?.kind === "str" && /prompt|提示词/i.test(`${spec.path} ${spec.title}`); }
function optionLabel(spec, value) {
  return optionsFor(spec).find((item) => item.value === value)?.label || value;
}
function namingCallPlan(candidates = draft["models.namingModels"]) {
  const configured = Array.isArray(candidates) ? candidates : [];
  const attempts = 1 + Math.max(0, Number(draft["agent.namingMaxRetries"] ?? values.value["agent.namingMaxRetries"] ?? 3) || 0);
  if (!configured.length) return `未配置候选时自动选择预计费用最低的可用计费模型；无计费模型时回退会话主模型。最多调用 ${attempts} 次。`;
  const names = new Map(compressionModels.value.map(model => [model.key, model.label || model.model || model.key]));
  const selected = configured.filter(key => names.has(key));
  if (!selected.length) return `当前候选均不可用；请重新选择命名模型。不可用候选不会占用调用次数。`;
  const order = Array.from({length: attempts}, (_, index) => names.get(selected[index % selected.length]));
  const unused = Math.max(0, selected.length - attempts);
  const unavailable = configured.length - selected.length;
  return `调用顺序：${order.join(" → ")}。${unused ? `当前有 ${selected.length} 个可用候选，但最多调用 ${attempts} 次，后 ${unused} 个不会被使用。` : ""}${unavailable ? `${unavailable} 个不可用候选会被跳过。` : ""}`;
}

// 实例/主机 switches: only an explicit false is off (null = not decided yet = on).
function isFeatureSwitch(spec) { return spec?.kind === "bool" && spec.group === "features"; }
function normalizeDraftValue(spec, value) {
  if (isFeatureSwitch(spec)) return value !== false;
  if (spec?.kind === "bool") return Boolean(value);
  if (spec?.kind === "multi") return Array.isArray(value) ? [...value] : [];
  if (isPromptEditorSpec(spec) && (value == null || (spec.editor === 'prompt' && value === ""))) return builtinPrompt(spec);
  if (value === undefined || value === null) return "";
  return settingDisplayValue(spec, value);
}
function hydrateDraft() {
  for (const [path, spec] of Object.entries(specs.value || {})) {
    draft[path] = normalizeDraftValue(spec, values.value[path]);
  }
}
function displayedValue(spec) {
  if (spec.sensitive && masked.value[spec.path]) return values.value[spec.path] || "已设置";
  const value = values.value[spec.path];
  if (spec.kind === "bool") return (isFeatureSwitch(spec) ? value !== false : value) ? "开" : "关";
  if (spec.kind === "multi") {
    const selected = Array.isArray(value) ? value : [];
    if (!selected.length) return "未选择事件";
    return selected.map((item) => optionLabel(spec, item)).join("、");
  }
  if (isPromptEditorSpec(spec) && (value == null || (spec.editor === 'prompt' && value === ""))) return builtinPrompt(spec);
  if (value === undefined || value === null || value === "") return spec.path.startsWith('webhooks.') ? (spec.path.includes('retention.') ? '不自动清理' : '使用服务器默认') : "未设置";
  if (hasOptions(spec)) return optionLabel(spec, value);
  if (spec.path === 'contextManagement.toolResultArtifactTokens' && Number(value) === 0) return '关闭（0 token）';
  const unit = spec.unit || "";
  return `${settingDisplayValue(spec, value)}${/^[秒分时小轮天次字]/.test(unit) ? " " : ""}${unit}`;
}
if (!props?.desktopSettings) usePageSubject(() => {
  const subject = editingSpec.value || specs.value?.[editingPromptPath.value];
  const shown = visibleSections.value.flatMap((section) => section.specs.map((spec) => spec.path));
  return [
    ...(subject ? [{kind: "setting", id: subject.path, label: subject.title, role: "正在编辑", details: {path: subject.path, desc: subject.desc}}] : []),
    {kind: "settings-section", id: activeDomainInfo.value?.key || "", label: searchTerm.value ? `搜索「${searchTerm.value}」` : activeDomainInfo.value?.title || "系统设置",
      details: {paths: shown.slice(0, 40)}},
  ];
});
// A setting the assistant changed: show its stored value; a draft the user is typing elsewhere stays.
useResourceChanges(["setting"], async (detail) => {
  const data = await Api.settings();
  values.value = data.values || values.value;
  applyFeatureSettings(values.value);
  const spec = specs.value?.[detail.id];
  if (spec && editingPromptPath.value !== detail.id) draft[detail.id] = normalizeDraftValue(spec, values.value[detail.id]);
}, {keys: (detail) => [`setting:${detail.id}`]});
function isDirty(spec) {
  if (!spec) return false;
  if (isPromptEditorSpec(spec)) {
    return String(draft[spec.path] || "") !== String(normalizeDraftValue(spec, values.value[spec.path]));
  }
  const original = spec.displayScale > 1 || spec.path.startsWith('webhooks.') || isFeatureSwitch(spec) ? normalizeDraftValue(spec, values.value[spec.path]) : values.value[spec.path];
  return JSON.stringify(draft[spec.path]) !== JSON.stringify(original);
}
function inputPlaceholder(spec) {
  if (spec.sensitive) return "留空不修改，输入新值后保存";
  if (spec.nullable) return spec.path.includes('retention.') ? '留空不自动清理' : '留空使用默认值';
  if (spec.displayScale > 1) return `输入数字（${spec.unit}）`;
  if (spec.path === 'contextManagement.toolResultArtifactTokens') return 'token 数，0 关闭';
  if (spec.kind === "int") return "整数";
  if (spec.kind === "float") return "数字";
  return "输入文本";
}
function isInterpreter(spec) { return ['webhooks.scripts.pythonPath', 'webhooks.scripts.nodePath'].includes(spec.path); }
function desktopReadOnly(spec) { return isInterpreter(spec) || spec.readOnly || spec.readonly; }
function interpreterPath(spec) {
  return webhookEnvironment.value?.runtimes?.find(item => item.runtime === (spec.path.includes('python') ? 'python' : 'node'))?.path || values.value[spec.path] || '未找到解释器';
}
function effectTagType(effect) {
  if (effect === "立即生效") return "success";
  if (effect === "需要重启") return "warning";
  return "info";
}
function setExtensions(data) {
  systemExtensions.value = data?.ok === false ? null : data;
  extensionOptions.value = (data?.extensions || []).map(item => ({value: item.key, label: item.label || item.key, tokens: Number(item.tokens || 0)}));
}

// The unified window keeps one inline editor. Give it only advertised, permitted
// fields and presentation values (never the contents of a sensitive setting).
const changedFrom = reactive(new Map());
function desktopField(spec) {
  const path = spec.path;
  const sensitive = Boolean(spec.sensitive || masked.value[path]);
  const options = path === 'assistant.model' ? assistantModelOptions.value
    : path === 'assistant.thinkingLevel' ? assistantThinkingOptions.value : optionsFor(spec);
  const value = sensitive ? '' : path === 'assistant.thinkingLevel' ? assistantThinkingValue.value
    : normalizeDraftValue(spec, values.value[path]);
  const label = sensitive ? (values.value[path] ? '已设置' : '未设置')
    : isInterpreter(spec) ? interpreterPath(spec) : displayedValue(spec);
  return {
    ...spec, sensitive, label, value, options, placeholder: inputPlaceholder(spec),
    readOnly: desktopReadOnly(spec),
    fastBlocked: path === 'assistant.fastMode' && !assistantFastSupported.value,
    builtin: usingBuiltin.value[path] || (spec.editor === 'template' && value === spec.defaultValue),
    completionRoots: templateCompletionRoots(path),
    modified: changedFrom.has(path),
  };
}
const desktopCatalog = computed(() => domains.value.map(domain => ({
  key: domain.key, title: domain.title, icon: domainIcons.value[domain.key] || SlidersHorizontal,
  sections: domain.sections.map(section => ({key: section.key, title: section.title,
    fields: (section.paths || []).map(path => specs.value[path]).filter(settingAvailable).map(desktopField),
  })),
})));
async function commitDesktop(path, value) {
  const spec = specs.value[path];
  if (loading.value || !settingAvailable(spec) || desktopReadOnly(spec)) return false;
  if (spec.kind === 'bool') return toggleBool(spec);
  if (path === 'assistant.model') return selectAssistantModel(spec, value);
  return save(spec, value);
}

// A kept-alive system page can outlive changes in the Channels tab. Refresh
// the catalog, not the settings or the user's draft, when it becomes visible.
let modelRequest = 0;
async function loadModels() {
  const request = ++modelRequest;
  const options = await Api.rathOptions().catch(() => null);
  if (request !== modelRequest) return;
  if (options?.models || !props?.desktopSettings) compressionModels.value = options?.models || [];
  const defaults = Promise.resolve().then(() => Api.conversationDefaults()).then(data => {
    if (request === modelRequest) newConversationModel.value = data?.defaults?.mainModel || '';
  }).catch(() => {});
  if (props?.desktopSettings) await defaults;
}
async function load() {
  if (loading.value) return;
  loading.value = true;
  loadError.value = '';
  try {
    const [specData, settingsData, extensionData] = await Promise.all([Api.settingsSpecs(), Api.settings(),
      Promise.resolve().then(() => Api.folderExtensions("__system")).catch(() => null), loadModels()]);
    okOrThrow(specData); okOrThrow(settingsData);
    setExtensions(extensionData);
    const apiDomains = (specData.domains || []).filter((domain) => (domain.sections || []).length > 0);
    domains.value = apiDomains.length
      ? apiDomains
      : (specData.groups || []).map((group) => ({ ...group, sections: [group] }));
    const visiblePaths = new Set(domains.value.flatMap((domain) =>
      (domain.sections || []).flatMap((section) => section.paths || [])));
    // Only render/save server-advertised fields: new compression settings must
    // not be sent to an older backend before its authorized restart.
    specs.value = Object.fromEntries(Object.entries(specData.specs || {}).filter(([path]) => visiblePaths.has(path)));
    // MCP 管理页的深链只定位真实可编辑的设置项，不猜测默认分区。
    const settingPath = typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("setting") || "";
    if (!props?.desktopSettings && settingPath && specs.value[settingPath]) {
      const domain = domains.value.find((item) => (item.sections || []).some((section) => (section.paths || []).includes(settingPath)));
      if (domain) activeDomain.value = domain.key;
      query.value = settingPath;
    }
    revealNotificationDomain();
    values.value = settingsData.values || {};
    applyFeatureSettings(values.value);
    masked.value = settingsData.masked || {};
    usingBuiltin.value = settingsData.usingBuiltin || {};
    revision.value = settingsData.revision || 0;
    if (!domains.value.some((domain) => domain.key === activeDomain.value)) activeDomain.value = domains.value[0]?.key || "";
    hydrateDraft();
    // Every desktop domain is visible at once, including the detected script interpreters.
    if (props?.desktopSettings && Object.values(specs.value).some(isInterpreter)) await loadWebhookEnvironment();
    loaded.value = true;
  } catch (error) {
    loadError.value = apiError(error);
    if (!props?.desktopSettings || loaded.value) ElMessage.error(loadError.value);
  } finally {
    loading.value = false;
  }
}
function isEditing(spec) {
  return Boolean(spec) && editingPath.value === spec.path;
}
function editorInitialValue(spec) {
  return spec.sensitive ? "" : String(normalizeDraftValue(spec, values.value[spec.path]));
}
function beginEdit(spec, origin) {
  if (!spec || saving[spec.path] || editingPath.value || spec.kind === "bool" || spec.kind === "multi") return;
  editOrigin = origin;
  editValue.value = editorInitialValue(spec);
  editError.value = "";
  editingPath.value = spec.path;
  editorOpen.value = true;
}
function finishEdit() {
  editingPath.value = "";
  editValue.value = "";
  editError.value = "";
  editOrigin?.focus({preventScroll: true});
  editOrigin = null;
}
function reset(spec) {
  if (spec) draft[spec.path] = normalizeDraftValue(spec, values.value[spec.path]);
}
async function save(spec, overrideValue = undefined) {
  if (!settingAvailable(spec) || saving[spec.path] || (props?.desktopSettings && desktopReadOnly(spec))) return false;
  const input = overrideValue === undefined ? draft[spec.path] : overrideValue;
  if (spec.sensitive && !String(input || "").trim()) {
    if (isEditing(spec)) editError.value = "敏感字段留空表示不修改";
    else { ElMessage.info("敏感字段留空表示不修改"); reset(spec); }
    return false;
  }
  saving[spec.path] = true;
  try {
    if (isEditing(spec)) editError.value = "";
    const previous = values.value[spec.path];
    const templateDrafts = props?.desktopSettings ? [] : Object.values(specs.value).filter(item => item.editor === 'template').map(item => ({path: item.path, value: draft[item.path], dirty: isDirty(item)}));
    const emptyWebhook = spec.path.startsWith('webhooks.') && (input == null || (typeof input === 'string' && !input.trim()));
    const data = await Api.updateSetting(spec.path, emptyWebhook ? null : settingStorageValue(spec, input));
    okOrThrow(data);
    const fresh = await Api.settings();
    okOrThrow(fresh);
    values.value = fresh.values || {};
    applyFeatureSettings(values.value);
    masked.value = fresh.masked || {};
    usingBuiltin.value = fresh.usingBuiltin || {};
    revision.value = fresh.revision || data.revision || revision.value;
    if (props?.desktopSettings) {
      // Compare with the first value we changed in this window, not a spec default.
      // The API may also return the original value (a masked echo is a no-op).
      const path = spec.path;
      if (spec.sensitive || masked.value[path]) {
        if (values.value[path] !== previous || masked.value[path]) changedFrom.set(path, true);
      } else {
        const original = changedFrom.get(path) ?? JSON.stringify(normalizeDraftValue(spec, previous));
        if (original === JSON.stringify(normalizeDraftValue(spec, values.value[path]))) changedFrom.delete(path);
        else changedFrom.set(path, original);
      }
      hydrateDraft();
    } else if (spec.path.startsWith('webhooks.')) draft[spec.path] = normalizeDraftValue(spec, values.value[spec.path]);
    else {
      const currentTemplates = Object.fromEntries(templateDrafts.map(item => [item.path, draft[item.path]]));
      hydrateDraft();
      for (const item of templateDrafts) {
        if ((item.path !== spec.path && item.dirty) || currentTemplates[item.path] !== item.value) draft[item.path] = currentTemplates[item.path];
      }
    }
    if (isEditing(spec)) editorOpen.value = false;
    if (isPromptEditorSpec(spec) && !isDirty(spec) && editingPromptPath.value === spec.path) editingPromptPath.value = "";
    savedNotice.value = {text: `${spec.title} 已保存`};
    return true;
  } catch (error) {
    if (props?.desktopSettings) { reset(spec); throw error; }
    if (isEditing(spec)) editError.value = `${apiError(error)}（草稿已保留）`;
    else {
      if (spec.editor !== 'template') draft[spec.path] = normalizeDraftValue(spec, values.value[spec.path]);
      ElMessage.error(apiError(error));
    }
    return false;
  } finally {
    saving[spec.path] = false;
  }
}
async function selectOption(spec, value) {
  draft[spec.path] = value;
  return save(spec);
}
async function toggleBool(spec) {
  if (!spec || saving[spec.path]) return;
  if (spec.path === 'webhooks.enabled' && draft[spec.path]) {
    try { await ElMessageBox.confirm('关闭后拒绝新事件，全部尚未开始阶段暂停；当前阶段可收尾，但不启动下一阶段，匹配事件不自动唤醒。历史与配置仍可查看。', '关闭外部触发服务？', {confirmButtonText:'关闭服务',cancelButtonText:'保持开启',type:'warning',closeOnClickModal:false,autofocus:false}); }
    catch { return; }
  }
  draft[spec.path] = !Boolean(draft[spec.path]);
  return save(spec);
}
async function toggleMulti(spec, value) {
  if (!spec || saving[spec.path]) return;
  const selected = new Set(Array.isArray(draft[spec.path]) ? draft[spec.path] : []);
  if (selected.has(value)) selected.delete(value);
  else selected.add(value);
  draft[spec.path] = optionsFor(spec).map((item) => item.value).filter((item) => selected.has(item));
  await save(spec);
}
async function useBuiltinPrompt(spec) {
  if (!spec || saving[spec.path]) return;
  draft[spec.path] = builtinPrompt(spec);
  await save(spec, spec.editor === 'template' ? builtinPrompt(spec) : "");
}
async function previewPrompt(spec) {
  if (!spec || previewingPrompt.value) return;
  previewingPrompt.value = spec.path;
  try {
    const data = okOrThrow(await Api.previewSettingPrompt(spec.path, draft[spec.path]));
    promptPreviewTitle.value = `${spec.title} · 渲染预览`;
    promptPreviewIsTemplate.value = spec.editor === 'template';
    promptPreviewText.value = data.rendered || "";
    promptPreviewOpen.value = true;
  } catch (error) {
    ElMessage.error(apiError(error));
  } finally {
    previewingPrompt.value = "";
  }
}
async function testBrowserConnection(candidate) {
  const endpoint = typeof candidate === 'string' ? candidate.trim() : browserEndpoint.value;
  if (testingBrowser.value || !endpoint) return;
  testingBrowser.value = true;
  browserProbe.value = null;
  try {
    const result = await Api.testBrowserConnection(endpoint);
    browserProbe.value = {endpoint, ok: Boolean(result?.ok), text: result?.ok
      ? `连接成功 · ${result.product || 'CDP'} · ${result.elapsedMs ?? 0} ms（仅验证，不保存或启用）`
      : result?.error || '连接验证失败'};
  } catch (error) {
    browserProbe.value = {endpoint, ok: false, text: apiError(error)};
  } finally {
    testingBrowser.value = false;
  }
}

async function testTaskNotification() {
  if (authMode.value !== 'controller' || testingNotification.value) return;
  testingNotification.value = true;
  try {
    okOrThrow(await Api.testWebTaskNotification());
    ElMessage.success("测试通知已发送到当前 Telegram 账号");
  } catch (error) {
    ElMessage.error(apiError(error));
  } finally {
    testingNotification.value = false;
  }
}

function guardSettingsEdit(event) {
  if (!event.isTrusted && (editorOpen.value || dirtyCount.value || Object.values(saving).some(Boolean))) event.preventDefault();
}
onBeforeUnmount(() => window.removeEventListener('beforeunload', guardSettingsEdit));
onMounted(() => {
  if (!props?.desktopSettings) window.addEventListener('beforeunload', guardSettingsEdit);
  watch(savedNotice, (notice, _, onCleanup) => {
    if (!notice) return;
    const timer = window.setTimeout(() => { savedNotice.value = null; }, 1800);
    onCleanup(() => window.clearTimeout(timer));
  });
  void load();
});
</script>

<template>
  <div class="settings-shell settings-ui h-full" :class="{'desktop-shell': desktopSettings}" v-loading="loading">
    <DesktopSystem v-if="desktopSettings" :catalog="desktopCatalog" :target="desktopTarget" :models="compressionModels"
      :loading="loading" :loaded="loaded" :load-error="loadError" :extensions="systemExtensions" :restarting="restarting"
      :commit="commitDesktop" :naming-plan="namingCallPlan" :browser-probe="browserProbe"
      :testing-browser="testingBrowser" :testing-notification="testingNotification"
      @refresh="load" @reactivate="loadModels" @restart="emit('restart')" @extensions="setExtensions"
      @probe="testBrowserConnection" @notify="testTaskNotification" />
    <div v-else class="settings-layout">
      <aside class="settings-sidebar">
        <div class="settings-sidebar__title">
          <h1 title="按使用场景管理 OpenBear，不必在配置文件里翻找参数。">系统设置</h1>
          <span class="settings-health-dot" title="配置白名单与原子写入已启用"></span>
          <Teleport :to="refreshTarget || 'body'" :disabled="!refreshTarget">
            <el-tooltip content="刷新设置" placement="bottom" :show-after="170" :hide-after="0" :show-arrow="false"
                        :offset="6" :enterable="false" :trigger="['hover', 'focus']" popper-class="settings-icon-tip">
              <button class="settings-refresh" type="button" :disabled="loading" aria-label="刷新设置" @click="load">
                <RefreshCw class="ob-action-icon" aria-hidden="true" />
              </button>
            </el-tooltip>
          </Teleport>
        </div>
        <label class="settings-domain-picker admin-mobile-only">
          <select :value="activeDomain" aria-label="切换设置领域" @change="activeDomain = $event.target.value; query = ''">
            <option v-for="domain in domains" :key="domain.key" :value="domain.key">{{ domain.title }} · {{ domainSettingCount(domain) }} 项</option>
          </select>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m6 8 4 4 4-4" /></svg>
        </label>
        <div class="settings-search">
          <Search :size="16" :stroke-width="1.7" aria-hidden="true" />
          <input v-model="query" type="search" placeholder="搜索全部设置" aria-label="搜索全部设置" />
          <button v-if="query" type="button" aria-label="清除搜索" @click="query = ''"><X class="ob-action-icon" aria-hidden="true" /></button>
        </div>
        <nav class="settings-domain-list" aria-label="设置领域">
          <button
            v-for="domain in domains"
            :key="domain.key"
            type="button"
            class="settings-domain"
            :class="activeDomain === domain.key && !searchTerm ? 'is-active' : ''"
            :aria-current="activeDomain === domain.key && !searchTerm ? 'page' : undefined"
            :title="['managed', 'gateway'].includes(authMode) && domain.key === 'notifications' ? '本设备系统通知与实例事件' : domain.desc"
            @click="activeDomain = domain.key; query = ''"
          >
            <component :is="domainIcons[domain.key] || SlidersHorizontal" :size="17" :stroke-width="1.7" aria-hidden="true" />
            <strong>{{ domain.title }}</strong>
            <span class="settings-domain__count">{{ domainSettingCount(domain) }}</span>
          </button>
        </nav>
        <div class="settings-sidebar__footer">
          <span>{{ totalSettings }} 项设置</span>
          <span>Revision {{ revision }}</span>
        </div>
      </aside>

      <main ref="settingsContent" class="settings-content">
        <section class="settings-intro">
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-2.5">
              <h2>{{ searchTerm ? '搜索结果' : activeDomainInfo.title }}</h2>
              <span class="settings-count-chip">{{ resultCount }} 项</span>
            </div>
            <p>{{ searchTerm ? '在全部设置中查找' : activeDomainInfo.desc }}</p>
          </div>
          <div class="settings-summary">
            <span v-if="restartCount"><b>{{ restartCount }}</b> 项需重启</span>
            <span v-if="dirtyCount" class="has-dirty"><b>{{ dirtyCount }}</b> 项未保存</span>
          </div>
        </section>

        <p v-if="['managed', 'gateway'].includes(authMode)" class="text-xs text-macsub mb-3">此实例不使用 Telegram。容器重启、升级和持久化目录由主控维护；其他业务设置仍可在此管理。</p>
        <section v-if="showDeviceNotifications && notices" class="settings-section settings-list" aria-label="桌面通知">
          <div class="settings-row">
            <div class="settings-row__main">
              <div class="settings-row__copy">
                <h4>桌面通知</h4>
                <p>任务结束或需要确认时，在这台电脑上提醒。退出客户端后停止提醒，不影响其他设备。</p>
                <p v-if="!setNotices">按 {{ shortcut('Ctrl+,') }}，在客户端菜单中开关「桌面通知」。</p>
              </div>
              <div v-if="setNotices" class="setting-control flex items-center justify-end gap-3">
                <span class="setting-state-text">{{ desktopNotices ? '开启' : '关闭' }}</span>
                <button type="button" class="mac-toggle" role="switch" aria-label="桌面通知" :class="{'is-on': desktopNotices}"
                  :aria-checked="!!desktopNotices" :disabled="changingNotices || typeof desktopNotices !== 'boolean'" @click="toggleDesktopNotices">
                  <span class="mac-toggle__knob"></span>
                </button>
              </div>
            </div>
          </div>
        </section>
        <DeviceNotifications v-else-if="showDeviceNotifications" />
        <SystemExtensionDefaults v-if="showExtensionDefaults" />

        <p v-if="!loading && !resultCount" class="settings-empty" role="status">未找到设置，请换个关键词或搜索配置路径。</p>

        <section v-for="section in visibleSections" :key="`${section.domainKey}:${section.key}`" class="settings-section">
          <header class="settings-section__header">
            <div>
              <div class="flex flex-wrap items-center gap-2">
                <h3>{{ section.title }}</h3>
                <span v-if="searchTerm" class="settings-domain-label">{{ section.domainTitle }}</span>
              </div>
              <p>{{ section.specs.length }} 项{{ searchTerm ? '匹配' : '设置' }}</p>
            </div>
            <button
              v-if="authMode === 'controller' && section.key === 'web_notifications'"
              type="button"
              class="mac-text-button"
              :class="testingNotification ? 'is-loading' : ''"
              :disabled="testingNotification"
              @click="testTaskNotification"
            >{{ testingNotification ? '发送中…' : '发送 Telegram 测试通知' }}</button>
          </header>

          <div class="settings-list">
            <article
              v-for="spec in section.specs"
              :key="spec.path"
              :data-ob-key="'setting:' + spec.path"
              class="settings-row"
              :class="[
                isDirty(spec) ? 'is-dirty' : '',
                isPromptEditorSpec(spec) ? 'is-prompt' : '',
              ]"
            >
              <div class="settings-row__main">
                <div class="settings-row__copy">
                  <div class="settings-caption">
                    <h4>
                      <button type="button" class="show-tech" :aria-expanded="detailsOpen(spec)" :aria-controls="`setting-details-${spec.path}`"
                              :title="detailsOpen(spec) ? '收起配置详情' : '查看配置详情'" @click="expandedDetails.set(spec.path, !detailsOpen(spec))">
                        {{ spec.title }}<ChevronRight class="ob-action-icon" aria-hidden="true" />
                      </button>
                    </h4>
                    <span v-if="spec.sensitive" class="settings-sensitive">敏感</span>
                    <span v-if="spec.effect === '需要重启'" class="settings-effect is-warning">{{ spec.effect }}</span>
                  </div>
                  <p>{{ summaries[spec.path] || spec.desc }}</p>
                  <div v-if="spec.path === 'browser.mainEndpoint'" class="browser-connection-test">
                    <button type="button" class="mac-text-button" :disabled="testingBrowser || saving[spec.path] || !browserEndpoint" @mousedown.prevent @click="testBrowserConnection">{{ testingBrowser ? '验证中…' : '测试连接' }}</button>
                    <span v-if="browserProbeState" role="status" :class="{'is-error': !browserProbeState.ok}">{{ browserProbeState.text }}</span>
                  </div>
                </div>

                <div class="setting-control min-w-0">
                  <div v-if="isPromptEditorSpec(spec)" class="settings-prompt-actions">
                    <template v-if="isPromptEditing(spec)">
                      <button class="mac-text-button" :class="previewingPrompt === spec.path ? 'is-loading' : ''" :disabled="Boolean(previewingPrompt)" @click="previewPrompt(spec)">{{ previewingPrompt === spec.path ? '渲染中…' : '预览' }}</button>
                      <button class="mac-text-button" :disabled="saving[spec.path]" @click="useBuiltinPrompt(spec)">恢复内置默认</button>
                      <button class="mac-text-button" :disabled="saving[spec.path]" @click="reset(spec); editingPromptPath = ''">关闭编辑器</button>
                      <button class="mac-text-button is-primary" :class="saving[spec.path] ? 'is-loading' : ''" :disabled="saving[spec.path] || !isDirty(spec)" @click="save(spec)">{{ saving[spec.path] ? '保存中…' : '保存' }}</button>
                    </template>
                    <button v-else class="mac-text-button is-secondary" @click="editingPromptPath = spec.path; expandedDetails.set(spec.path, true)">编辑提示词</button>
                  </div>
                  <template v-else-if="isInterpreter(spec)"><span class="value-pill value-pill--readonly" :title="interpreterPath(spec)"><span class="value-pill__label">{{ interpreterPath(spec) }}</span></span></template>
                  <template v-else-if="spec.path === 'assistant.fastMode'">
                    <div class="flex items-center justify-end gap-3">
                      <span class="setting-state-text" :class="{'is-unsupported': !assistantFastSupported}">{{ !assistantFastSupported ? `${assistantModel?.label || '所选模型'} 不支持` : draft[spec.path] ? '开启' : '关闭' }}</span>
                      <button type="button" class="mac-toggle" :class="draft[spec.path] && assistantFastSupported ? 'is-on' : ''"
                              :disabled="saving[spec.path] || (!assistantFastSupported && !draft[spec.path])" :aria-pressed="Boolean(draft[spec.path] && assistantFastSupported)" @click="toggleBool(spec)">
                        <span class="mac-toggle__knob">{{ saving[spec.path] ? '…' : '' }}</span>
                        <span class="sr-only">切换 {{ spec.title }}</span>
                      </button>
                    </div>
                  </template>
                  <template v-else-if="spec.kind === 'bool'">
                    <div class="flex items-center justify-end gap-3">
                      <span class="setting-state-text">{{ draft[spec.path] ? '开启' : '关闭' }}</span>
                      <button
                        type="button"
                        class="mac-toggle"
                        :class="draft[spec.path] ? 'is-on' : ''"
                        :disabled="saving[spec.path]"
                        :aria-pressed="Boolean(draft[spec.path])"
                        @click="toggleBool(spec)"
                      >
                        <span class="mac-toggle__knob">{{ saving[spec.path] ? '…' : '' }}</span>
                        <span class="sr-only">切换 {{ spec.title }}</span>
                      </button>
                    </div>
                  </template>
                  <template v-else-if="['models.compressionModels', 'models.namingModels', 'models.suggestionModels'].includes(spec.path)">
                    <div class="summary-model-setting">
                      <ModelOrderPicker v-model="draft[spec.path]" :models="compressionModels" :disabled="saving[spec.path]"
                        :label="{'models.namingModels': '命名模型', 'models.suggestionModels': '推荐模型'}[spec.path] || '摘要模型'"
                        :empty-label="spec.path === 'models.compressionModels' ? '使用当前执行模型' : '自动选择最便宜模型'"
                        :footer-text="{'models.namingModels': '按调用次数循环候选；配置候选后不追加隐藏模型。', 'models.suggestionModels': '按顺序尝试，前一个失败才换下一个；配置候选后不追加隐藏模型。'}[spec.path] || ''" />
                      <div v-if="isDirty(spec)" class="summary-model-save">
                        <button type="button" class="mac-text-button" :disabled="saving[spec.path]" @click="reset(spec)">取消更改</button>
                        <button type="button" class="mac-text-button is-primary" :disabled="saving[spec.path]" @click="save(spec)">{{ saving[spec.path] ? '保存中…' : '保存模型及顺序' }}</button>
                      </div>
                    </div>
                  </template>
                  <template v-else-if="spec.path === 'assistant.model'">
                    <el-select :model-value="draft[spec.path] || ''" filterable size="small" class="assistant-model-select" :disabled="saving[spec.path]" :popper-options="mobileSelectOptions()"
                               placeholder="跟随新会话默认模型" :aria-label="spec.title" @update:model-value="selectAssistantModel(spec, $event)">
                      <el-option v-for="option in assistantModelOptions" :key="option.value" :label="option.label" :value="option.value"/>
                    </el-select>
                  </template>
                  <template v-else-if="spec.path === 'assistant.thinkingLevel'">
                    <el-select :model-value="assistantThinkingValue" size="small" class="assistant-model-select" :popper-options="mobileSelectOptions()"
                               :disabled="saving[spec.path] || assistantThinkingOptions.length < 2" :placeholder="assistantThinkingOptions[0].label" :aria-label="spec.title" @update:model-value="selectOption(spec, $event)">
                      <el-option v-for="option in assistantThinkingOptions" :key="option.value" :label="option.label" :value="option.value"/>
                    </el-select>
                  </template>
                  <template v-else-if="spec.path === 'assistant.extensions'">
                    <el-select :model-value="draft[spec.path] || []" multiple collapse-tags collapse-tags-tooltip :max-collapse-tags="3" size="small"
                               class="assistant-model-select assistant-extension-select" :popper-options="mobileSelectOptions()" placeholder="不开启扩展" :aria-label="spec.title"
                               @update:model-value="setAssistantExtensions(spec, $event)" @visible-change="$event || saveAssistantExtensions(spec)" @remove-tag="saveAssistantExtensions(spec)">
                      <el-option v-for="option in optionsFor(spec)" :key="option.value" :label="option.label" :value="option.value">
                        <span class="assistant-extension-option"><span>{{ option.label }}</span><small>≈{{ option.tokens >= 1000 ? `${(option.tokens / 1000).toFixed(1)}K` : option.tokens }} tokens</small></span>
                      </el-option>
                    </el-select>
                  </template>
                  <template v-else-if="isMulti(spec)">
                    <div class="event-multi" :class="saving[spec.path] ? 'is-saving' : ''">
                      <button
                        v-for="option in optionsFor(spec)"
                        :key="option.value"
                        type="button"
                        :class="(draft[spec.path] || []).includes(option.value) ? 'is-active' : ''"
                        :disabled="saving[spec.path]"
                        :aria-pressed="(draft[spec.path] || []).includes(option.value)"
                        @click="toggleMulti(spec, option.value)"
                      ><Check v-if="(draft[spec.path] || []).includes(option.value)" class="ob-action-icon" aria-hidden="true" /><Plus v-else class="ob-action-icon" aria-hidden="true" />{{ option.label }}</button>
                    </div>
                  </template>
                  <template v-else-if="hasOptions(spec)">
                    <div class="mac-segmented" :class="saving[spec.path] ? 'is-saving' : ''">
                      <button
                        v-for="option in optionsFor(spec)"
                        :key="option.value"
                        type="button"
                        :class="values[spec.path] === option.value ? 'is-active' : ''"
                        :disabled="saving[spec.path] || values[spec.path] === option.value"
                        @click="selectOption(spec, option.value)"
                      >{{ option.label }}</button>
                    </div>
                  </template>
                  <template v-else>
                    <button type="button" class="value-pill" aria-haspopup="dialog" :aria-expanded="isEditing(spec)"
                            :title="displayedValue(spec)" :aria-label="`编辑${spec.title}：${displayedValue(spec)}`"
                            @click="beginEdit(spec, $event.currentTarget)">
                      <span class="value-pill__label">{{ displayedValue(spec) }}</span>
                      <SquarePen class="ob-action-icon value-pill__edit" aria-hidden="true" />
                    </button>
                  </template>
                </div>
              </div>

              <div v-if="isPromptEditing(spec)" class="settings-prompt-editor mt-4">
                <PromptTemplateEditor v-if="spec.editor === 'template'" mobile-flow v-model="draft[spec.path]" :completion-roots="templateCompletionRoots(spec.path)" square />
                <MdEditor v-else mobile-flow v-model="draft[spec.path]" completion-mode="none" square />
              </div>

              <Transition name="settings-reveal">
                <div v-show="detailsOpen(spec)" :id="`setting-details-${spec.path}`" class="settings-technical">
                  <span v-if="spec.effect !== '需要重启'" class="settings-effect" :class="`is-${effectTagType(spec.effect)}`">{{ spec.effect }}</span>
                  <code>{{ spec.path }}</code>
                  <span v-if="spec.unit">单位 {{ spec.unit }}</span>
                  <span v-if="spec.min != null || spec.max != null">{{ settingRangeLabel(spec) }}</span>
                  <template v-if="isPromptEditorSpec(spec)">
                    <span v-if="usingBuiltin[spec.path]" class="settings-builtin">跟随内置默认</span>
                    <span v-if="spec.variables?.length">变量：<code v-for="name in spec.variables" :key="name">{{ promptVariableLabel(name, spec) }} </code></span>
                    <span v-else-if="spec.editor === 'template'">输入 [[ 补全变量，行首 @ 补全模板指令</span>
                    <span v-else>无可用占位符</span>
                  </template>
                  <p v-if="summaries[spec.path]">{{ spec.desc }}</p>
                  <p v-if="spec.path === 'models.namingModels'" class="naming-model-plan">{{ namingCallPlan() }}</p>
                </div>
              </Transition>
            </article>
          </div>
        </section>
        <footer class="settings-mobile-info">
          <p v-if="!searchTerm">{{ activeDomainInfo.desc }}</p>
          <p v-else-if="resultCount">全部领域共 {{ resultCount }} 项匹配</p>
          <p v-if="dirtyCount" class="text-ob-warning">{{ dirtyCount }} 项未保存</p>
          <p>{{ totalSettings }} 项设置 · {{ restartCount }} 项需重启 · Revision {{ revision }}</p>
          <p>配置白名单与原子写入已启用</p>
        </footer>
      </main>
    </div>

    <SettingsValueDialog
      v-if="editingSpec" :spec="editingSpec" :open="editorOpen" :busy="saving[editingPath]"
      :summary="summaries[editingPath]" :placeholder="inputPlaceholder(editingSpec)" :multiline="isLongText(editingSpec)"
      :value="editValue" :changed="editValue !== editorInitialValue(editingSpec)" :error="editError"
      @input="editValue = $event; editError = ''" @save="save(editingSpec, editValue)"
      @cancel="editorOpen = false" @closed="finishEdit"
    >
      <div v-if="editingPath === 'browser.mainEndpoint'" class="browser-connection-test">
        <button type="button" :disabled="testingBrowser || saving[editingPath] || !browserEndpoint" @click="testBrowserConnection">{{ testingBrowser ? '验证中…' : '测试连接' }}</button>
        <span v-if="browserProbeState" ref="browserEditResult" role="status" :class="{'is-error': !browserProbeState.ok}">{{ browserProbeState.text }}</span>
      </div>
    </SettingsValueDialog>
    <Transition name="settings-notice">
      <div v-if="savedNotice" class="settings-toast" role="status">{{ savedNotice.text }}</div>
    </Transition>

    <el-dialog v-model="promptPreviewOpen" class="settings-ui admin-dialog mac-dialog" :title="promptPreviewTitle" width="860px" top="7vh" append-to-body>
      <div class="prompt-preview-note">{{ promptPreviewIsTemplate ? '使用模板引擎和示例参数渲染当前草稿；不保存、不运行模型。' : '使用示例变量渲染；保存时仍会再次执行相同的占位符校验。' }}</div>
      <pre class="prompt-preview-output">{{ promptPreviewText }}</pre>
      <template #footer>
        <button type="button" class="mac-text-button is-primary" @click="promptPreviewOpen = false">关闭</button>
      </template>
    </el-dialog>
  </div>
</template>


<style scoped>
.browser-connection-test { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }
.browser-connection-test span { color: var(--ob-text-subtle); font-size: 12px; overflow-wrap: anywhere; }
.browser-connection-test span.is-error { color: var(--ob-danger); }
.summary-model-setting { width: 100%; min-width: 0; }
.assistant-model-select { width: min(100%, 300px); }
.assistant-extension-option { display: flex; align-items: center; justify-content: space-between; gap: 16px; width: 100%; }
.assistant-extension-option small { color: var(--settings-muted); font-size: var(--ob-size-caption); }
.summary-model-save { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:8px; margin-top:10px; font-size:12px; }
.settings-shell {
  --settings-ink: var(--ob-chat-text);
  --settings-muted: var(--ob-chat-subtle);
  --settings-line: var(--ob-chat-line);
  display: flex;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
  color: var(--settings-ink);
  background: var(--ob-chat-bg);
}
.settings-shell.desktop-shell { width: 100%; min-width: 0; }
.settings-layout {
  display: grid;
  flex: 1;
  min-height: 0;
  grid-template-columns: 248px minmax(0, 1fr);
}
.settings-sidebar {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  padding: 24px 16px 0;
  border-right: 1px solid var(--settings-line);
}
.settings-sidebar__title { display: flex; align-items: center; gap: 8px; padding: 0 8px; margin-bottom: 16px; }
.settings-sidebar__title h1 { font-size: var(--ob-size-title); font-weight: var(--ob-weight-title); line-height: var(--ob-line-title); }
.settings-health-dot { width: 5px; height: 5px; border-radius: 50%; background: var(--ob-success); }
.settings-search {
  display: flex;
  flex: none;
  min-width: 0;
  min-height: 36px;
  align-items: center;
  gap: 8px;
  margin-bottom: 20px;
  padding: 0 12px;
  border-radius: 9px;
  background: var(--ob-surface-soft);
  color: var(--settings-muted);
  transition: box-shadow .16s ease;
}
.settings-search:focus-within { box-shadow: 0 0 0 2px var(--ob-focus); }
.settings-search input { min-width: 0; flex: 1; border: 0; outline: 0; background: transparent; color: var(--settings-ink); font-size: 13px; }
.settings-search input::-webkit-search-cancel-button { display: none; }
.settings-search button, .settings-refresh {
  display: grid;
  width: 32px;
  height: 32px;
  place-items: center;
  border-radius: 8px;
  color: var(--ob-chat-subtle);
  transition: background-color .15s ease, color .15s ease;
}
.settings-search button { margin-right: -8px; }
.settings-search button:hover, .settings-refresh:hover:not(:disabled) { background: var(--ob-chat-hover); color: var(--ob-chat-text); }
.settings-refresh:disabled { opacity: .45; cursor: wait; }
.settings-refresh:disabled svg { animation: settings-spin .8s linear infinite; }
@keyframes settings-spin { to { transform: rotate(360deg); } }
.settings-domain-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  scrollbar-width: none;
}
.settings-domain {
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
  min-height: 40px;
  padding: 0 12px;
  border-radius: 8px;
  color: var(--settings-muted);
  text-align: left;
  transition: background-color .15s ease, color .15s ease;
}
.settings-domain strong { font-size: 14px; line-height: 20px; font-weight: 400; }
.settings-domain:hover { background: var(--ob-sidebar); }
.settings-domain.is-active { background: var(--ob-surface-soft); color: var(--settings-ink); }
.settings-domain.is-active strong { font-weight: var(--ob-weight-title); }
.settings-domain__count, .settings-sidebar__footer { font-size: 12px; color: var(--settings-muted); font-variant-numeric: tabular-nums; }
.settings-sidebar__footer { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 4px; padding: 16px 8px; }
.settings-mobile-info, .settings-domain-picker { display: none; }
.settings-content {
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  padding: 36px max(40px, calc((100% - 852px) / 2)) 80px;
  scrollbar-gutter: stable;
  scroll-behavior: smooth;
  overflow-wrap: anywhere;
  container: settings-body / inline-size;
}
.settings-intro { display: flex; align-items: center; gap: 14px; margin-bottom: 24px; }
.settings-intro h2 { font-size: var(--ob-size-title); font-weight: var(--ob-weight-title); line-height: var(--ob-line-title); }
.settings-intro p { margin-top: 4px; color: var(--settings-muted); font-size: var(--ob-size-control); line-height: var(--ob-line-control); }
.settings-count-chip { color: var(--settings-muted); font-size: var(--ob-size-caption); }
.settings-summary { display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 12px; color: var(--settings-muted); }
.settings-summary b { color: var(--ob-text); }
.settings-summary .has-dirty, .settings-summary .has-dirty b { color: var(--ob-warning); }
.settings-section { margin-bottom: 36px; }
.settings-section__header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  margin-bottom: 12px;
}
.settings-section__header > div { display: flex; align-items: baseline; gap: 4px 12px; flex-wrap: wrap; }
.settings-content :deep(.device-notifications__heading h3),
.settings-content :deep(.system-extensions__heading h3),
.settings-section__header h3 { font-size: var(--ob-size-section); font-weight: var(--ob-weight-title); line-height: var(--ob-line-body); }
.settings-section__header p, .settings-domain-label { font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); color: var(--settings-muted); }
.settings-content :deep(.device-notifications__state),
.settings-content :deep(.device-notifications__footnote p),
.settings-content :deep(.system-extensions__state),
.settings-content :deep(.system-extensions__foot) { font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); }
.settings-domain-label { padding: 2px 6px; border-radius: 5px; background: var(--ob-surface-soft); }
.settings-list {
  --row-inset: 20px;
  padding: 0 var(--row-inset);
  border-radius: 16px;
  border: 1px solid var(--ob-border-soft);
  background: var(--ob-sidebar);
}
.settings-row {
  position: relative;
  padding: 16px 0;
  border-bottom: 1px solid var(--settings-line);
  transition: background-color .12s ease;
}
.settings-row:last-child { border-bottom: 0; }
.settings-row.is-dirty {
  margin-inline: calc(-1 * var(--row-inset));
  padding-inline: var(--row-inset);
  background: var(--ob-warning-soft);
  box-shadow: inset 2px 0 0 var(--ob-warning);
}
.settings-row:first-child { border-top-left-radius: 15px; border-top-right-radius: 15px; }
.settings-row:last-child { border-bottom-left-radius: 15px; border-bottom-right-radius: 15px; }
.settings-row__main {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(108px, 26%);
  align-items: center;
  gap: 20px;
}
.settings-row__main:has(.summary-model-setting, .mac-segmented, .event-multi, .assistant-model-select, .value-pill--readonly) {
  grid-template-columns: minmax(0, 1fr) minmax(210px, 36%);
}
.settings-row.is-prompt .settings-row__main { grid-template-columns: minmax(0, 1fr) auto; }
.settings-row:has(.settings-prompt-editor) .settings-row__main { display: block; }
.settings-row:has(.settings-prompt-editor) .setting-control { margin-top: 12px; }
.settings-row__copy { min-width: 0; }
.settings-caption { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.settings-row h4 { min-width: 0; font-size: 14px; font-weight: 500; line-height: 22px; }
.show-tech { display: flex; align-items: center; gap: 6px; min-height: 24px; text-align: left; border-radius: 6px; }
.show-tech svg { width: 24px; height: 24px; padding: 5px; border-radius: 50%; flex: none; color: var(--ob-text-muted); transition: transform .15s ease, background-color .15s ease; }
.show-tech[aria-expanded="true"] svg { transform: rotate(90deg); }
.show-tech:hover svg { color: var(--settings-ink); background: var(--ob-hover); }
.settings-row__copy > p { margin-top: 4px; color: var(--settings-muted); font-size: var(--ob-size-control); line-height: var(--ob-line-control); }
.settings-sensitive { padding: 2px 6px; border-radius: 4px; background: var(--ob-surface-soft); color: var(--settings-muted); font-size: var(--ob-size-caption); }
.settings-effect.is-warning { color: var(--ob-warning); font-size: 12px; }
.settings-technical {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-top: 12px;
  padding: 12px 16px;
  border-radius: 10px;
  background: var(--ob-surface-soft);
  color: var(--settings-muted);
  font-size: 12px;
  line-height: 1.6;
}
.settings-technical code { color: var(--settings-ink); white-space: normal; overflow-wrap: anywhere; }
.settings-technical > p { flex-basis: 100%; }
.settings-reveal-enter-active, .settings-reveal-leave-active {
  overflow: hidden;
  interpolate-size: allow-keywords;
  transition: opacity .15s ease, height .18s ease, padding-block .18s ease, margin-top .18s ease;
}
.settings-reveal-enter-from, .settings-reveal-leave-to { opacity: 0; height: 0; padding-block: 0; margin-top: 0; }
.settings-empty { padding: 24px; color: var(--settings-muted); font-size: 14px; }
.settings-toast {
  position: fixed;
  z-index: 100;
  top: max(16px, env(safe-area-inset-top, 0px));
  left: 50%;
  transform: translateX(-50%);
  width: max-content;
  max-width: 90%;
  padding: 9px 16px;
  border-radius: 12px;
  box-shadow: var(--ob-shadow-popover);
  font-size: 13px;
  line-height: 1.65;
  background: var(--ob-chat-button);
  color: var(--ob-chat-button-text);
  overflow-wrap: anywhere;
  pointer-events: none;
}
.settings-notice-enter-active, .settings-notice-leave-active { transition: opacity .16s ease; }
.settings-notice-enter-from, .settings-notice-leave-to { opacity: 0; }
.setting-control {
  display: flex;
  min-width: 0;
  max-width: 100%;
  align-items: center;
  justify-content: flex-end;
}
.settings-prompt-editor {
  height: min(58vh, 520px);
  min-height: 360px;
  overflow: hidden;
  border-radius: 0;
  background: var(--ob-surface);
  border: 1px solid var(--ob-border);
}
.mac-text-button {
  height: 30px;
  padding: 0 9px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--ob-chat-subtle);
  font-size: var(--ob-size-control);
  transition: background-color .15s ease, color .15s ease, opacity .15s ease;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  cursor: pointer;
  white-space: nowrap;
}
.mac-text-button:not(.is-primary):hover:not(:disabled) { background: var(--ob-chat-hover); color: var(--ob-chat-text);
}
.mac-text-button:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}
.mac-text-button.is-secondary { background: var(--ob-chat-selected); color: var(--ob-chat-text); }
.mac-text-button.is-primary {
  background: var(--ob-chat-button);
  color: var(--ob-chat-button-text);
  font-weight: 500;
}
.mac-text-button.is-primary:hover:not(:disabled) { opacity: .87; }
.mac-text-button.is-primary:disabled {
  border-color: transparent;
  background: var(--ob-chat-hover);
  color: var(--ob-text-disabled);
}
.setting-state-text {
  min-width: 2.25rem;
  color: var(--ob-text-subtle);
  font-size: 12px;
  letter-spacing: 0.01em;
}
.value-pill {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  min-width: 108px;
  max-width: 100%;
  min-height: 34px;
  gap: 12px;
  padding: 6px 12px;
  border: 1px solid rgb(var(--ob-text-strong-rgb) / .11);
  border-radius: 9px;
  background: var(--ob-surface);
  color: var(--settings-ink);
  box-shadow: var(--ob-shadow-panel);
  transition: border-color .15s ease, background-color .15s ease;
}
button.value-pill:hover { border-color: var(--ob-text-muted); }
.value-pill__label { min-width: 0; text-overflow: ellipsis; white-space: nowrap; overflow: hidden; font-size: 14px; font-weight: var(--ob-weight-medium); line-height: 20px; }
.value-pill--readonly { cursor: text; background: transparent; border: 0; box-shadow: none; }
.value-pill--readonly .value-pill__label { white-space: normal; font-size: 13px; }
.value-pill__edit { flex: none; color: var(--ob-text-muted); }
.mac-toggle {
  position: relative;
  flex: none;
  width: 40px;
  height: 22px;
  padding: 1px;
  border: 1px solid var(--ob-border);
  border-radius: 999px;
  background: rgb(var(--ob-text-subtle-rgb) / .35);
  transition: background-color .18s ease, border-color .18s ease;
  cursor: pointer;
}
.mac-toggle.is-on {
  border-color: transparent;
  background: var(--ob-success);
}
.mac-toggle:disabled {
  cursor: wait;
  opacity: 0.7;
}
.mac-toggle__knob {
  display: grid;
  width: 18px;
  height: 18px;
  place-items: center;
  border-radius: 999px;
  background: var(--ob-switch-thumb);
  color: var(--ob-info);
  font-size: var(--ob-size-caption);
  box-shadow: 0 1px 2px rgb(var(--ob-shadow-rgb) / .15);
  transform: translateX(0);
  transition: transform 0.18s cubic-bezier(.2,.8,.2,1);
}
.mac-toggle.is-on .mac-toggle__knob {
  transform: translateX(18px);
}

.mac-segmented {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  min-height: 34px;
  padding: 3px;
  border: 1px solid var(--ob-border);
  border-radius: 7px;
  background: var(--ob-surface-soft);
}
.mac-segmented button {
  min-width: 76px;
  min-height: 26px;
  padding: 0 11px;
  border-radius: 4px;
  color: var(--ob-text-subtle);
  font-size: var(--ob-size-control);
  transition: color .15s ease, background-color .15s ease;
  cursor: pointer;
}
.mac-segmented button:not(:disabled):hover {
  color: var(--ob-text);
}
.mac-segmented button.is-active {
  background: var(--ob-surface);
  color: var(--ob-text);
  box-shadow: var(--ob-shadow-panel);
  font-weight: 500;
}
.mac-segmented.is-saving {
  opacity: 0.72;
}
.event-multi {
  display: flex;
  max-width: 420px;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
}
.event-multi button {
  display: inline-flex;
  min-height: 30px;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border: 1px solid var(--ob-border);
  border-radius: 6px;
  background: transparent;
  color: var(--ob-text-subtle);
  font-size: var(--ob-size-control);
  transition: border-color .16s ease, background .16s ease, color .16s ease;
  cursor: pointer;
}
.event-multi button:hover:not(:disabled) { border-color: var(--ob-border-strong); color: var(--ob-text); background: var(--ob-chat-hover); }
.event-multi button.is-active {
  border-color: var(--ob-border-strong);
  background: var(--ob-chat-selected);
  color: var(--ob-chat-text);
}
.event-multi.is-saving { opacity: .65; }

.settings-builtin {
  border-radius: 4px;
  background: var(--ob-hover);
  padding: 2px 7px;
  color: var(--ob-text-subtle);
}
.prompt-preview-note {
  margin-bottom: 10px;
  color: var(--ob-text-subtle);
  font-size: 12px;
}
.prompt-preview-output {
  max-height: 68vh;
  overflow: auto;
  margin: 0;
  border: 1px solid var(--ob-border);
  border-radius: 12px;
  background: var(--ob-surface);
  padding: 14px;
  white-space: pre-wrap;
  color: var(--ob-text);
  font: var(--ob-size-caption)/var(--ob-line-control) var(--ob-font-mono);
}

/* Shared admin-control treatment, scoped to this page (including its dialog). */

.settings-shell button:focus-visible, .mac-text-button:focus-visible { outline: 2px solid var(--ob-focus); outline-offset: 2px; }

.settings-prompt-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }

.summary-model-setting :deep(.model-picker-trigger), .assistant-model-select :deep(.el-select__wrapper) {
  min-height: 36px;
  border-radius: 9px;
  background: var(--ob-surface);
  font-size: 13px;
}
.summary-model-setting :deep(.model-picker-trigger) { box-shadow: none; }
.event-multi button:disabled { cursor: wait; }

@media (max-width: 1120px) {
  .settings-layout { grid-template-columns: 212px minmax(0, 1fr); }
  .settings-sidebar { padding-inline: 12px; }
  .settings-content { padding: 28px 24px 48px; }
  .settings-row__main { gap: 16px; }
}
@container settings-body (max-width: 540px) {
  .settings-row .settings-row__main:has(.summary-model-setting, .mac-segmented, .event-multi, .assistant-model-select, .value-pill--readonly) { display: block; }
  .settings-row__main:has(.summary-model-setting, .mac-segmented, .event-multi, .assistant-model-select, .value-pill--readonly) .setting-control { margin-top: 8px; }
}
@media (max-width: 760px) {
  .settings-shell { min-width: 0; overflow: hidden; overflow-wrap: anywhere; }
  .settings-layout { display: flex; flex: 1 1 0%; min-height: 0; flex-direction: column; overflow: hidden; }
  .settings-sidebar {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    flex: none;
    gap: 12px;
    padding: 4px max(16px, env(safe-area-inset-right, 0px)) 12px max(16px, env(safe-area-inset-left, 0px));
    border: 0;
  }
  .settings-sidebar__title, .settings-sidebar__footer, .settings-sidebar .settings-domain-list { display: none; }
  .settings-domain-picker { display: flex; align-items: center; min-width: 0; position: relative; }
  .settings-domain-picker select { appearance: none; width: 100%; min-width: 0; min-height: 44px; padding: 0 26px 0 10px; border: 0; border-radius: 10px; background: var(--ob-surface-soft); color: inherit; font-size: 16px; text-overflow: ellipsis; }
  .settings-domain-picker svg { position: absolute; right: 8px; width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.5; pointer-events: none; }
  .settings-refresh { width: 44px; height: 44px; }
  .settings-sidebar__title:has(.settings-refresh) { display: flex; grid-column: 1 / -1; margin: 0; justify-content: space-between; }
  .settings-search { margin: 0; gap: 6px; min-height: 44px; }
  .settings-search input { font-size: 16px; }
  .settings-search button { width: 40px; height: 44px; flex: none; }
  .settings-content {
    flex: 1 1 0%;
    padding: 8px max(16px, env(safe-area-inset-right, 0px)) calc(44px + env(safe-area-inset-bottom, 0px)) max(16px, env(safe-area-inset-left, 0px));
    scrollbar-width: none;
    scrollbar-gutter: auto;
    -webkit-overflow-scrolling: touch;
  }
  .settings-content::-webkit-scrollbar { display: none; }
  .settings-intro { display: none; }
  .settings-content:has(.settings-empty) { display: flex; flex-direction: column; }
  .settings-empty + .settings-mobile-info { margin-top: auto; }
  .settings-toast { top: auto; bottom: max(24px, env(safe-area-inset-bottom, 0px)); }
  .settings-section { margin-bottom: 24px; }
  .settings-section__header { padding-inline: 4px; }
  .settings-list { --row-inset: 14px; }
  .settings-row { padding-block: 8px 14px; }
  .settings-row__main { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 4px; }
  .settings-row__copy { display: contents; }
  .settings-caption { grid-column: 1; grid-row: 1; min-height: 44px; }
  .show-tech { gap: 2px; min-height: 44px; }
  .show-tech svg { width: 22px; padding: 4px; }
  .settings-row h4 { font-size: 15px; font-weight: var(--ob-weight-title); }
  .settings-row__copy > p, .browser-connection-test { grid-column: 1 / -1; margin-top: 0; }
  .setting-control { grid-row: 1; grid-column: 2; }
  .setting-control > div { gap: 6px; }
  .setting-state-text:not(.is-unsupported) { display: none; }
  .mac-toggle::after { content: ""; position: absolute; inset: -12px -3px; }
  .value-pill { min-width: 0; max-width: 122px; gap: 8px; padding: 4px 0 4px 6px; border: 0; background: transparent; box-shadow: none; min-height: 44px; }
  .settings-row .settings-row__main:has(.summary-model-setting, .mac-segmented, .event-multi, .assistant-model-select, .value-pill--readonly, .is-unsupported) { display: block; }
  .settings-row__main:has(.summary-model-setting, .mac-segmented, .event-multi, .assistant-model-select, .is-unsupported) .setting-control { margin-top: 8px; }
  .value-pill--readonly, .assistant-model-select, .event-multi { width: 100%; max-width: none; }
  .event-multi { justify-content: flex-start; }
  .summary-model-setting :deep(.model-picker-trigger), .assistant-model-select :deep(.el-select__wrapper) { min-height: 40px; }
  .settings-technical { gap: 8px; padding-inline: 12px; }
  .settings-row.is-prompt .settings-row__main { display: block; }
  .settings-row.is-prompt .setting-control { margin-top: 12px; justify-content: flex-start; }
  .settings-row:has(.settings-prompt-editor) .settings-prompt-actions { justify-content: flex-end; }
  .settings-technical > code { width: 100%; }
  .mac-segmented { width: 100%; }
  .mac-segmented button { flex: 1; min-height: 40px; white-space: normal; }
  .mac-text-button, .event-multi button { min-height: 40px; }
  .settings-prompt-editor { min-height: 0; height: auto; max-width: 100%; }
  .settings-mobile-info { display: grid; gap: 4px; padding: 0 4px; color: var(--settings-muted); font-size: 12px; }
}
@media (prefers-reduced-motion: reduce) {
  .settings-content { scroll-behavior: auto; }
  .settings-refresh:disabled svg { animation: none; }
  .settings-notice-enter-active, .settings-notice-leave-active, .show-tech svg, .settings-reveal-enter-active, .settings-reveal-leave-active, .mac-toggle, .mac-toggle__knob { transition: none; }
}
</style>
