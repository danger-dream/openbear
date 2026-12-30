<script setup>
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch } from "vue";
import { ArrowRight, ChartColumn, ChevronDown, CircleAlert, CircleArrowUp, Download, FolderPlus, Info, MessageSquareText, Moon as MoonIcon, PanelLeft, RotateCw, Search, Settings, SquarePen, Sun, SunMoon, X } from "@lucide/vue";
import { useAdminPhone } from "./adminViewport.js";
import ConsoleView from "./views/consoleView/ConsoleView.vue";
import {createAttachmentDraftStorage} from "./views/consoleView/attachmentDraftStorage.js";
import {forgetExtensionDraft} from "./views/consoleView/extensionDrafts.js";
import { defineLazyView } from "./lazyView.js";
import { installMobileViewport } from "./mobileViewport.js";
import {installPushNavigation, installPushPresence, pushNotice} from "./pwa/pushClient.js";
import { isInstalledMobile } from './pwa/install.js';
import NotificationOnboarding from "./pwa/NotificationOnboarding.vue";
import NotificationCenter from './notifications/NotificationCenter.vue';
import {noticeDestination} from './notifications/inbox.js';
import {clientUpdateLabel, desktopProfile, transferProgress, watchDesktopDownloads} from './desktopClient.js';
import {native} from './native/index.js';
import TransferProgress from './components/TransferProgress.vue';
import {desktopActivity} from './desktopActivity.js';
import LoginView from "./views/LoginView.vue";
import { authMode, loadAuthMode, canManageInstances } from './authMode.js';
import { applyFeatureSettings, featurePageListed, featurePageState, featureSettingsUnavailable } from './featureToggles.js';
import { requestDdns } from './ddns/ddnsLink.js';
import { userStorage } from './sessionBoundary.js';
import BearLogoPreview from "./components/BearLogoPreview.vue";
import BearLogo from "./components/BearLogo.vue";
import ConnectionNotice from "./components/ConnectionNotice.vue";
import { linkState, connectionTitle } from "./references/controllerLink.js";
import ClientInstallers from "./components/ClientInstallers.vue";
import ConversationTree from "./components/ConversationTree.vue";
import {cleanupPreviewExpired, confirmConversationDeletion, showDeletionResult} from './components/conversationDeletion.js';
import PendingConversations from "./components/PendingConversations.vue";
import ConversationPropertiesDialog from "./components/ConversationPropertiesDialog.vue";
import MobileSidebarResources from "./components/MobileSidebarResources.vue";
import "./components/sidebarResources.css";
import "../desktop/ui/conversation-rows.css";
import {activityInteractionTarget, pendingConversationRows} from "./conversationActivity.js";
import ConsoleMarkdown from "./views/consoleView/ConsoleMarkdown.vue";
import draggable from "vuedraggable";
import { ElMessage, ElMessageBox, ElNotification } from "element-plus";
import {
  Archive as Box, MessageSquareText as ChatLineRound, Check, X as Close, ChartColumn as DataAnalysis,
  Trash2 as Delete, Copy as DocumentCopy, SquarePen as EditPen, LoaderCircle as Loading,
  Ellipsis as MoreFilled, Plus, RefreshCw as Refresh, RotateCcw as RefreshLeft, Settings as Setting,
  Star,
} from "@lucide/vue";
import { Api, apiError } from "./api";
import {
  isLocalConversationRow as isLocalConversation,
  mergeConversationRows,
  normalizeConversationRows,
} from "./conversationOrdering.js";
import { dragAutoScrollOptions } from "./utils/dragScroll";
import {documentTitle as browserDocumentTitle} from "./pageTitle.js";
import {confirmControllerUpdate} from "./controllerUpdate.js";
import { FRONTEND_BUILD, frontendMismatch, watchFrontendBuild } from "./versionSync.js";
import FrontendRefreshBanner from './components/FrontendRefreshBanner.vue';
import {discardWorkspaceCache, forgetSnapshot, startWorkspaceCache, useWorkspaceRefresh, verifyWorkspace} from './workspaceCache.js';
import {reloadBlockReason, reloadReadiness} from './workspaceReload.js';
import {clearServerDirectory} from './references/servers.js';
import {clearMarkdownCache} from './views/consoleView/markdown.js';
import {appWindowOwner, discardAppDraft, hasAppWindows, openAppWindow, syncAppWindowOwner, trackAppDraft} from './innerApps/shell/appWindow.js';
import { getThemeState, setThemeMode, subscribeTheme } from "./theme.js";
import ReferencePicker from "./references/ReferencePicker.vue";
import SidebarDesktopNav from "./components/SidebarDesktopNav.vue";
import SidebarMore from './components/SidebarMore.vue';
import SidebarSites from './components/SidebarSites.vue';
import {useSidebarShortcuts} from './components/sidebarShortcuts.js';
import {conversationLayoutKey, createConversationLayout} from './conversationLayout.js';
import ReferenceInspector from "./references/ReferenceInspector.vue";
import ArtifactPreview from "./artifacts/ArtifactPreview.vue";
import NoteCaptureDialog from "./notes/NoteCaptureDialog.vue";
import AssistantDock from "./assistant/AssistantDock.vue";
import { setPageInfo } from "./assistant/pageRegistry.js";
import { referenceCatalog, referenceItem, reconnectReferenceCatalog, startReferenceCatalog, stopReferenceCatalog } from "./references/catalog.js";

const host = native();
const {desktopClient, macClient, shortcut} = desktopProfile(host);
const desktopNotifications = host.supports('notifications.post');
const THEME_OPTIONS = [
  { value: "light", label: "浅色", hint: "始终使用浅色", icon: Sun },
  { value: "dark", label: "深色", hint: "始终使用深色", icon: MoonIcon },
  { value: "auto", label: "自动", hint: "跟随系统外观", icon: SunMoon },
];
const themeState = ref(getThemeState());
const themeMode = computed(() => themeState.value.mode);
const themeModeMeta = computed(() => THEME_OPTIONS.find((item) => item.value === themeMode.value) || THEME_OPTIONS[2]);
const themeButtonTitle = computed(() => `主题：${themeModeMeta.value.label}${themeMode.value === "auto" ? `（当前${themeState.value.dark ? "深色" : "浅色"}）` : ""}。点击切换`);
const stopThemeSubscription = subscribeTheme((state) => { themeState.value = state; });
function chooseThemeMode(mode) {
  themeState.value = setThemeMode(mode);
  if (desktopClient) host.window.setAppearance?.(mode);
}

const MemoryView = defineLazyView(() => import("./views/MemoryView.vue"), "记忆管理");
const SecretsView = defineLazyView(() => import("./views/SecretsView.vue"), "凭证库");
const DocsView = defineLazyView(() => import("./views/DocsView.vue"), "文档库");
const NotesView = defineLazyView(() => import("./views/NotesView.vue"), "笔记");
const CronView = defineLazyView(() => import('./views/CronView.vue'), '定时任务');
const SkillsView = defineLazyView(() => import("./views/SkillsView.vue"), "Skills");
const McpView = defineLazyView(() => import("./views/McpView.vue"), "MCP 管理");
const SettingsHubView = defineLazyView(() => import("./views/SettingsHubView.vue"), "设置");
const StatisticsView = defineLazyView(() => import("./views/StatisticsView.vue"), "数据统计");
const WebhooksView = defineLazyView(() => import('./views/WebhooksView.vue'), '触发器总览');

const InstancesView = defineLazyView(() => import('./views/InstancesView.vue'), '实例管理');
// Kept alive while away, so open terminals survive a visit to a conversation.
const ServersView = defineLazyView(() => import('./views/ServersView.vue'), '服务器', 'ServersPage');
const DesktopPage = defineLazyView(() => import('./servers/DesktopPage.vue'), '远程桌面');
const FeatureDisabledView = defineLazyView(() => import('./views/FeatureDisabledView.vue'), '可选功能');
const AppCenter = defineAsyncComponent(() => import('./innerApps/AppCenter.vue'));
const appCenterTarget = shallowRef(null);
const AppLibrary = defineLazyView(() => import('./innerApps/AppLibrary.vue'), '内应用');
function openAppCenter(event) {
  closeSidebar();
  if (!event?.detail?.appId && !event?.detail?.file && !event?.detail?.section) return selectNav('innerApps');
  appCenterTarget.value = {...event.detail};
}
let savingTable = false;
async function saveMessageTable({target, detail}) {
  const timeline = target?.closest?.('[data-media-draft]');
  const owner = timeline?.closest('.console-page');
  const conversationUuid = detail?.conversationUuid;
  if (savingTable || !owner?.isConnected || !conversationUuid || timeline.dataset.mediaDraft !== conversationUuid
    || conversationUuid.startsWith('local:') || !timeline.getClientRects().length || timeline.closest('[inert]')) return;
  const assistant = owner.classList.contains('is-assistant-console');
  if (!assistant && (active.value !== 'console' || activeConversationUuid.value !== conversationUuid)) return;
  savingTable = true;
  try {
    const {display} = await Api.innerApp({action: 'save_table', conversationUuid, headers: detail.headers, rows: detail.rows});
    ElMessage.success('已保存到内应用');
    if (!assistant && active.value === 'console' && activeConversationUuid.value === conversationUuid) {
      window.dispatchEvent(new CustomEvent('openbear:app-open', {detail: {...display, conversationUuid}}));
    }
  } catch (error) { ElMessage.error(error.response?.data?.message || '无法保存表格，原文仍可查看'); }
  finally { savingTable = false; }
}
async function receiveAppWindow({type, appId, conversationUuid: target, version, stateRevision, snapshot, selection, text, edit, starred, lastOpenedAt}) {
  if (!appId) return;
  if (type === 'opened') {
    syncAppWindowOwner(appId); // Creation can finish before the new window subscribes.
    window.dispatchEvent(new CustomEvent('openbear:app-opened', {detail:{appId, lastOpenedAt}}));
  }
  if (type === 'changed') window.dispatchEvent(new CustomEvent('openbear:apps-changed', {detail:{appId, starred}}));
  if (type === 'saved') window.dispatchEvent(new CustomEvent('openbear:app-saved', {detail:{appId, version, stateRevision}}));
  if (type !== 'ask' || !Number.isSafeInteger(version) || !snapshot) return;
  const detail = {doc:{appId, version, snapshot}, selection, text, edit, mode:'fill'};
  if (!target) return askFromLibrary(detail);
  const conversationUuid = appWindowOwner(appId, target);
  if (!conversationUuid || (isLocalConversation(conversationUuid) && !currentDraftConversation())) {
    return ElMessage.warning('找不到原来的草稿，请从目标会话重新打开内应用。');
  }
  if (active.value !== 'console' || activeConversationUuid.value !== conversationUuid) await openConversation({conversationUuid});
  await nextTick();
  if (active.value !== 'console' || activeConversationUuid.value !== conversationUuid || appWindowOwner(appId, target) !== conversationUuid) return;
  window.dispatchEvent(new CustomEvent('openbear:app-ask', {detail:{...detail, conversationUuid}}));
}
async function askFromLibrary(detail) {
  appCenterTarget.value = null;
  await handleTreeNewConversation(currentDraftConversation()?.folderId ?? selectedFolderId.value);
  if (active.value !== 'console' || !isLocalConversation(activeConversationUuid.value)) return;
  await nextTick();
  window.dispatchEvent(new CustomEvent('openbear:app-ask', {detail: {...detail, conversationUuid: activeConversationUuid.value}}));
}
async function openSidebarApp(appId) {
  closeSidebar();
  if (hasAppWindows(host)) return useInnerApp({appId});
  // Reuse the current workspace, even when coming back from a settings page.
  if (active.value !== 'innerApps' && active.value !== 'console' && activeConversationUuid.value) {
    await selectNav('console');
    if (active.value !== 'console') return;
    await nextTick();
  }
  return useInnerApp({appId});
}
async function useInnerApp(detail, edit = false) {
  appCenterTarget.value = null;
  if (!edit && hasAppWindows(host)) {
    const conversation = active.value === 'innerApps' ? '' : activeConversationUuid.value;
    if (await openAppWindow(detail, conversation)) return;
    detail = {...detail, inPage:true};
  }
  if (active.value === 'innerApps') {
    if (edit) return askFromLibrary({doc: detail, edit: true, text: '请在这个内应用的当前版本上修改：', mode: 'fill'});
    window.dispatchEvent(new CustomEvent('openbear:app-open', {detail}));
    return;
  }
  if (edit || active.value !== 'console' || !activeConversationUuid.value) {
    await handleTreeNewConversation(currentDraftConversation()?.folderId ?? selectedFolderId.value);
  }
  if (active.value !== 'console') return;
  await nextTick();
  if (!edit || (!hasAppWindows(host) && document.querySelector('.console-workspace')?.clientWidth >= 920)) {
    window.dispatchEvent(new CustomEvent('openbear:app-open', {detail}));
  }
  if (edit) window.dispatchEvent(new CustomEvent('openbear:app-ask', {
    detail: {doc:detail, edit:true, text:'请在这个内应用的当前版本上修改：', mode:'fill'},
  }));
}
const allNav = [
  { key: "memory", label: "记忆管理", shortLabel: "记忆", icon: "Collection", component: MemoryView },
  { key: "secrets", label: "凭证库", shortLabel: "凭证", icon: "Key", component: SecretsView },
  { key: "docs", label: "文档库", shortLabel: "文档", icon: "Files", component: DocsView },
  { key: "notes", label: "笔记", shortLabel: "笔记", icon: "Notebook", component: NotesView },
  { key: 'innerApps', label: '内应用', icon: 'Box', component: AppLibrary },
  { key: 'cron', label: '定时任务', shortLabel: '定时', icon: 'Clock', component: CronView },
  { key: "skills", label: "Skills", shortLabel: "Skills", icon: "MagicStick", component: SkillsView },
  { key: "mcp", label: "MCP 管理", shortLabel: "MCP", icon: "Connection", component: McpView },
  { key: 'instances', label: '实例管理', shortLabel: '实例', icon: 'SetUp', component: InstancesView },
  { key: 'servers', label: '服务器', shortLabel: '主机', icon: 'Monitor', component: ServersView },
  { key: "settings", label: "设置", shortLabel: "设置", icon: "Setting", component: SettingsHubView },
  { key: "statistics", label: "数据统计", shortLabel: "统计", icon: "DataAnalysis", component: StatisticsView, headerOnly: true },
  { key: 'webhooks', label: '触发器总览', shortLabel: '触发器', icon: 'Connection', component: WebhooksView, headerOnly: true },
];
const nav = computed(() => allNav.filter(item => !CONTROLLER_PAGES.includes(item.key) || canManageInstances(authMode.value)));
function inRail(item) { return item.key !== 'settings' && !item.headerOnly; }
const railKeys = ['console', ...allNav.filter(inRail).map(item => item.key)];
const pageToPath = {
  instances: '/instances',
  servers: '/servers',
  console: "/chat",
  memory: "/memory",
  secrets: "/secrets",
  docs: "/docs",
  notes: "/notes",
  innerApps: "/",
  cron: '/cron',
  skills: "/skills",
  mcp: "/mcp",
  settings: "/settings",
  statistics: "/statistics",
  webhooks: '/webhooks',
};
const pathToPage = {
  '/instances': 'instances',
  '/servers': 'servers',
  // 动态域名 is a tab of the servers page; /ddns (reminders, older links) opens it there.
  '/ddns': 'servers',
  "/": "console",
  "/chat": "console",
  "/memory": "memory",
  "/secrets": "secrets",
  "/docs": "docs",
  "/notes": "notes",
  '/cron': 'cron',
  "/skills": "skills",
  "/mcp": "mcp",
  "/settings": "settings",
  "/statistics": "statistics",
  '/webhooks': 'webhooks',
};
// Pages that exist only on a controller, never on a managed child or behind the gateway.
const CONTROLLER_PAGES = ['instances', 'servers'];

// 实例/主机 stay routable when switched off (a direct link shows how to turn them on); only the menus hide them.
const listedNav = computed(() => nav.value.filter((item) => featurePageListed(item.key)));
const activeFeatureState = computed(() => featurePageState(active.value));
const mobileApp = isInstalledMobile(window);
const desktopPath = ref('');
const showingDesktop = computed(() => active.value === 'servers' && activeFeatureState.value === 'on' && !!desktopPath.value);
function openFeatureSettings(path) {
  navigateToUrl(`/settings?section=system-settings&setting=${encodeURIComponent(path)}`);
}
const desktopNav = computed(() => [
  {key: 'console', label: '会话', title: active.value !== 'console' ? '会话' : sidebarVisible.value ? '收起会话列表' : '展开会话列表'},
  ...listedNav.value.filter(inRail),
]);
function selectRailPage(key) {
  closeReferenceShelf();
  const site = shortcuts.sites.find(i => i.key === key);
  if (site && host.sites?.open) {
    closeSidebar();
    void host.sites.open({id:key, url:site.url, keep:site.keep}).catch(() => false).then(ok => {
      if (!ok) ElMessage.warning('站点未能打开，请检查网址或选择用外部浏览器打开。');
    });
    return;
  }
  if (key === 'console' && active.value === 'console') toggleConversationList();
  else selectNav(key);
}
const active = ref("console");
const moreMenu = ref(null), siteViews = ref(null);
const isLoginPath = window.location.pathname === '/login';
// main.js initializes the page session (including its storage boundary) before
// mounting App. Only a controller workspace with the new preload can opt in.
const syncPreferences = desktopClient && !isLoginPath && authMode.value === 'controller' ? host.panel.syncPreferences : undefined;
async function sendPreferences(type, data) {
  try {
    // No Vue proxies, callbacks or references to subsequently edited arrays in IPC.
    await syncPreferences(data ? {type, data:JSON.parse(JSON.stringify(data))} : {type});
  } catch { /* A disconnected host can request a fresh snapshot. Keep local edits. */ }
}
const preferencesChanged = syncPreferences && (data => sendPreferences('changed', data));
const shortcuts = useSidebarShortcuts(desktopNav, railKeys, {
  changed:preferencesChanged,
  warn: message => ElMessage.warning(message),
  forget(key) {
    siteViews.value?.reset(key);
    if (key === active.value) selectNav('console');
    host.sites?.forget?.(key)?.catch(() => ElMessage.warning('请手动关闭原站点窗口。'));
  },
});
const currentSite = computed(() => shortcuts.sites.find(i => i.key === active.value));
setPageInfo(() => {
  const item = allNav.find((x) => x.key === active.value);
  return {key: active.value, label: active.value === "console" ? "对话" : item?.label || active.value};
});
const referenceShelf = shallowRef({open:false,kind:'',anchor:null});
let referenceShelfTimer = null;
function closeReferenceShelf(){window.clearTimeout(referenceShelfTimer);referenceShelf.value={...referenceShelf.value,open:false};}
function keepReferenceShelf(){window.clearTimeout(referenceShelfTimer);}
function leaveReferenceShelf(){window.clearTimeout(referenceShelfTimer);referenceShelfTimer=window.setTimeout(closeReferenceShelf,200);}
function showReferenceShelf(event,key,keyboard=false){
  const kind={memory:'mem',secrets:'secret',docs:'doc',notes:'note'}[key];
  if(!kind||active.value!=='console'||(!keyboard&&!window.matchMedia('(hover: hover) and (pointer: fine)').matches))return;
  // Keep the shelf outside the entire launcher, not over the next grid column.
  const anchor=event.currentTarget.closest('.sidebar-desktop-nav')||event.currentTarget;window.clearTimeout(referenceShelfTimer);
  const delay = keyboard ? 0 : (referenceShelf.value.open && referenceShelf.value.kind !== kind ? 500 : 220);
  referenceShelfTimer=window.setTimeout(()=>{referenceShelf.value={open:true,kind,anchor};}, delay);
}
function referenceNavKey(event,key){if(event.key==='ArrowRight'&&['memory','secrets','docs','notes'].includes(key)){event.preventDefault();showReferenceShelf(event,key,true);}}
function insertShelfReference(reference){window.dispatchEvent(new CustomEvent('openbear:insert-reference',{detail:{reference}}));closeReferenceShelf();}
watch(active,closeReferenceShelf);
watch(active, (value) => {
  if (value !== 'servers') desktopPath.value = '';
  document.documentElement.toggleAttribute('data-openbear-console', value === 'console');
}, {immediate: true});
const channelStatsText = ref("系统就绪");
let channelStatsGeneration = 0;
async function refreshChannelStats() {
  const generation = ++channelStatsGeneration;
  try {
    const data = await Api.settings();
    if (generation !== channelStatsGeneration || versionDisposed) return;
    applyFeatureSettings(data?.values);
    const count = Number(data?.providerCount || 0);
    channelStatsText.value = count > 0 ? `${count} 渠道就绪` : '系统就绪';
  } catch {
    if (generation === channelStatsGeneration && !versionDisposed) featureSettingsUnavailable();
  }
}
const memoryType = ref("identity");
const settingsSection = ref("channels");
const cronFolderId = ref('');
const cronLeaveGuard = shallowRef(null);
const assetLeaveGuard = shallowRef(null);
provide('assetLeaveGuard', assetLeaveGuard);
function handleOpenCron(event) {
  cronFolderId.value = String(event?.detail?.folderId || '');
  selectNav('cron');
}
function handleOpenDdns(event) {
  requestDdns(event?.detail || {});
  selectNav('servers');
}
function handleCronFolderChanged(folderId) {
  cronFolderId.value = String(folderId || '');
  syncRoute();
}
function openCronConversation(conversationId) {
  if (conversationId) openConversation({conversationUuid:conversationId});
}
function showConversationSidebar() {
  if (sidebarInline.value) folded.value = false;
  else sidebarOpen.value = true;
}
async function openConversationFolder(folderId) {
  if (!folderId) return;
  showConversationSidebar();
  await nextTick();
  await conversationTreeRef.value?.revealFolder(folderId);
}
function handleOpenConversation(event) {
  const conversationUuid = String(event?.detail?.conversationUuid || '');
  if (conversationUuid) openConversation({conversationUuid});
}
function handleOpenKbNote(event) {
  const noteUuid = String(event?.detail?.noteUuid || event?.detail?.id || '');
  if (noteUuid) window.__openbearPendingKbNoteUuid = noteUuid;
  selectNav('notes');
}
// Another part of the app sends the user to a page by its path (the page assistant's "back to that page").
function handleOpenPage(event) {
  const path = String(event?.detail?.path || '');
  if (!path.startsWith('/') || path.startsWith('//')) return;
  if (routeToPreferences(path)) return true;
  return navigateFromCron(() => {
    closeSidebar();
    if (`${window.location.pathname}${window.location.search}` !== path) writeRoute(path);
    applyRouteFromLocation();
    return true;
  });
}
function handleLocateConversation(event) {
  const detail = event?.detail || {};
  const conversationUuid = String(detail.conversationUuid || '');
  if (!conversationUuid) return;
  if (active.value === 'console' && activeConversationUuid.value === conversationUuid) {
    if (detail.opId) window.dispatchEvent(new CustomEvent('openbear:locate-conversation-ready', { detail }));
    return;
  }
  if (detail.opId) window.__openbearPendingConversationLocate = { ...detail, conversationUuid };
  openConversation({ conversationUuid });
}
const pageHeaderReady = ref(false);
// Keep fallback navigation available while a newly selected lazy page loads.
watch(active, () => { pageHeaderReady.value = false; });
const appVersion = ref("");
const versionInfo = ref(null);
const versionDialogOpen = ref(false);
const versionBusy = ref(false);
const versionUpdating = ref(false);
const VERSION_POLL_MS = 30000;
let versionPollTimer = null;
let stopBuildWatch = null;
let versionRequestInFlight = null;
let refreshPromptOpen = false;
let lastPromptedFrontend = "";
let versionDisposed = false, versionVisit = 0;
const frontendRefreshRequired = ref(false);
const frontendResourceFailed = ref(false), refreshChecking = ref(false);
const stopWorkspaceCache = desktopClient && !isLoginPath ? startWorkspaceCache() : null;
useWorkspaceRefresh(refreshChannelStats, () => { clearServerDirectory(); clearMarkdownCache(); });
const releaseNotes = computed(() => {
  const raw = String(versionInfo.value?.latest?.body || "");
  return raw.replace(/^生效方式预告：[^\n]*\n*/u, "").trim();
});
const updateEffectLabel = computed(() => {
  if (['managed', 'gateway'].includes(authMode.value)) return '由主控通过容器维护更新';
  if (!versionInfo.value?.updateAvailable) return "";
  return versionInfo.value?.latest?.requiresRestart === false ? "预告：刷新即可" : "预告：可能需要重启";
});
function formatPublishedAt(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" });
}
const activeView = computed(() => nav.value.find((x) => x.key === active.value)?.component || ConsoleView);
const conversations = ref([]);
// A deleted, unpromoted draft must not be inherited by a new local:new, even in the same tick.
if (hasAppWindows(host)) watch(() => !!currentDraftConversation(), exists => {
  if (!exists) discardAppDraft();
}, {flush:'sync'});
const conversationsLoading = ref(false);
const conversationListRef = ref(null);
const conversationTreeRef = ref(null);
const consoleViewRef = ref(null);
const conversationPropertiesOpen = ref(false);
const conversationPropertiesRow = ref(null);
const conversationPropertiesTab = ref('context');
const conversationPropertiesRef = ref(null);
provide('openbear:property-run-config', (uuid, request) => {
  if (active.value === 'console' && activeConversationUuid.value === uuid && consoleViewRef.value?.savePropertyRunConfig) return consoleViewRef.value.savePropertyRunConfig(uuid, request);
  return request();
});
async function openConversationProperties(row, tab = 'context') {
  if (conversationPropertiesOpen.value && !await conversationPropertiesRef.value?.canLeave()) return;
  conversationPropertiesRow.value = {...row}; conversationPropertiesTab.value = tab; conversationPropertiesOpen.value = true;
}
async function openWebhookProperties(endpoint) {
  if (endpoint.scope.type === 'folder') await conversationTreeRef.value?.showProperties({kind:'folder',folderId:endpoint.scope.id,name:endpoint.name}, 'trigger');
  else await openConversationProperties({conversationUuid:endpoint.scope.id,title:endpoint.name}, 'trigger');
}
async function persistPropertyConversation() {
  try {
    const source = conversationPropertiesRow.value?.conversationUuid;
    if (!source?.startsWith('local:') || source !== activeConversationUuid.value || !consoleViewRef.value?.persistForProperties) throw new Error('请先打开此草稿会话，再保存为真实会话');
    const uuid = await consoleViewRef.value.persistForProperties();
    if (uuid) conversationPropertiesRow.value = {...conversationPropertiesRow.value,conversationUuid:uuid,local:false};
  } catch (error) { ElMessage.error(apiError(error)); }
}
const attachmentDrafts = createAttachmentDraftStorage();
const deletingConversations = new Set();
const activeConversationUuid = ref("");
const selectedFolderId = ref("");
const DRAFT_FOLDER_STORAGE_KEY = "openbear.console.draftFolder.v1";
function readDraftFolderId() {
  try {
    return String(userStorage(window.localStorage).getItem(DRAFT_FOLDER_STORAGE_KEY) || "");
  } catch {
    return "";
  }
}
const draftFolderId = ref(readDraftFolderId());
function setDraftFolderId(folderId = "") {
  draftFolderId.value = String(folderId || "");
  try {
    if (draftFolderId.value) userStorage(window.localStorage).setItem(DRAFT_FOLDER_STORAGE_KEY, draftFolderId.value);
    else userStorage(window.localStorage).removeItem(DRAFT_FOLDER_STORAGE_KEY);
  } catch { /* Storage denial must not discard the in-memory draft target. */ }
}
const sidebarOpen = ref(false);
const sidebar = ref(null);
let sidebarTrigger = null;
const sidebarHint = shallowRef(null);
let hintTimer;
function clearSidebarHint() {
  clearTimeout(hintTimer);
  const hint = sidebarHint.value;
  if (hint?.text && hint.anchor.title === '') hint.anchor.title = hint.text;
  sidebarHint.value = null;
}
function keepSidebarHint() {
  clearTimeout(hintTimer);
}
function leaveSidebarHint(event) {
  const hint = sidebarHint.value;
  if (!hint?.kind) return clearSidebarHint();
  const panel = railHintContent.value;
  if (hint.anchor.contains(event.relatedTarget) || panel?.contains(event.relatedTarget)) return;
  if (event.type === 'focusout') return clearSidebarHint();
  clearTimeout(hintTimer);
  if (!panel?.contains(document.activeElement)) hintTimer = setTimeout(clearSidebarHint, 180);
}
function sidebarHintKey(event) {
  if (sidebarHint.value?.kind && event.target === sidebarHint.value.anchor) {
    if (event.key === 'ArrowRight' || (event.key === 'Tab' && !event.shiftKey)) {
      const action = railHintContent.value?.querySelector('button');
      if (action) {
        event.preventDefault();
        action.focus({preventScroll:true});
        return;
      }
    }
    if (event.key === 'Escape') event.stopPropagation();
  }
  clearSidebarHint();
}
function railHintKey(event) {
  const actions = railHintContent.value.querySelectorAll('button');
  const tabOut = event.key === 'Tab' && event.target === (event.shiftKey ? actions[0] : actions[actions.length - 1]);
  if (!tabOut && event.key !== 'Escape' && event.key !== 'ArrowLeft') return;
  if (!tabOut || event.shiftKey) event.preventDefault();
  event.stopPropagation();
  sidebarHint.value.anchor.focus({preventScroll:true});
  clearSidebarHint();
}
function previewSidebarAction(event) {
  if (event.pointerType === 'touch' || event.buttons) return;
  const anchor = event.target.closest('.sidebar-rail button, .sidebar-heading button, .tree-tool');
  if (!anchor || anchor.contains(event.relatedTarget)) return;
  if (anchor === sidebarHint.value?.anchor) return keepSidebarHint();
  // Live transfers never use title: keep the anchor and popper mounted as the bytes change.
  const kind = anchor.dataset.railHint;
  if (isPhone.value && !(desktopClient && kind)) return;
  if (kind ? event.type === 'focusin' && !anchor.matches(':focus-visible') : !anchor.title) return;
  clearSidebarHint();
  hintTimer = setTimeout(() => {
    if (!anchor.isConnected || referenceShelf.value.open || !anchor.matches(':hover, :focus-visible')) return;
    if (anchor.matches('[aria-haspopup][aria-expanded="true"]')) return;
    if (kind) {
      // Let the rail own focus and expansion. A virtual element keeps Popper from binding a second trigger to the button.
      const reference = {contextElement:anchor, getBoundingClientRect:() => anchor.getBoundingClientRect()};
      sidebarHint.value = {anchor, kind, reference};
    } else if (anchor.title) {
      sidebarHint.value = {anchor, text: anchor.title};
      anchor.title = '';
    }
  }, 280);
}
watch(() => referenceShelf.value.open, clearSidebarHint);
onBeforeUnmount(clearSidebarHint);
const isPhone = useAdminPhone();
const folded = ref(false);
const sidebarInline = computed(() => !isPhone.value && active.value === 'console');
const sidebarVisible = computed(() => sidebarInline.value ? !folded.value : sidebarOpen.value);
function toggleConversationList() {
  if (sidebarInline.value) folded.value = !folded.value;
  else sidebarOpen.value = !sidebarOpen.value;
}
watch(isPhone, () => { clearSidebarHint(); closeSidebar(); });
watch(sidebarOpen, async (open) => {
  if (open) sidebarTrigger = document.activeElement?.closest?.('[aria-controls="openbear-sidebar"]');
  await nextTick();
  if (sidebarOpen.value !== open || !sidebar.value) return;
  if (open) {
    sidebar.value.querySelector('.sidebar-close')?.focus({preventScroll: true});
    return;
  }
  const focus = document.activeElement;
  if (focus === document.body || sidebar.value.contains(focus)) sidebarTrigger?.focus({preventScroll: true});
  sidebarTrigger = null;
});
function cycleSidebarFocus(event) {
  if (!sidebarOpen.value || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
  const nodes = [...event.currentTarget.querySelectorAll('button, input, a[href], select, textarea, [tabindex]')]
    .filter(el => el.tabIndex >= 0 && !el.disabled && !el.closest('[inert]') && el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
  const first = nodes[0], last = nodes.at(-1);
  if (first && event.target === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}
const treeActivityStatus = shallowRef(null);
const clientVersion = desktopClient && host.version;
const clientUpdate = shallowRef(null);
const clientHint = computed(() => clientUpdateLabel(clientUpdate.value));
const clientUpdateAction = desktopClient && (host.updates.open || host.window.openPreferences);
const versionIcons = {update: CircleArrowUp, transfer: Loading, restart: RotateCw, error: CircleAlert};
const versionRail = computed(() => {
  const client = clientHint.value;
  const info = versionInfo.value;
  const mode = client.mode || (info?.updateAvailable ? 'update' : undefined);
  const status = client.status || (mode ? desktopClient ? '主控有更新' : '有可用更新' : '版本与更新');
  const versions = [];
  function addVersion(label, current, target) {
    if (!current && !target) return;
    const from = current && target && current !== target ? `v${current}` : '';
    versions.push({label, from, to:`v${target || current}`});
  }
  if (client.mode && !client.progress) addVersion('', clientVersion, clientUpdate.value.target);
  if (info?.updateAvailable) addVersion(client.mode ? '主控' : '', appVersion.value, info.latest?.version);
  else if (!mode) {
    addVersion('客户端', clientVersion);
    addVersion(clientVersion ? '主控' : '', appVersion.value || '…');
  }
  const description = [mode && status, client.progress?.description,
    ...versions.map(({label, from, to}) => `${label}${from ? `${from} 到 ` : ''}${to}`)].filter(Boolean).join('，');
  const action = mode === 'restart' ? '查看重启选项' : mode === 'update' ? '查看更新' :
    !mode && desktopClient ? '客户端版本' : '查看详情';
  return {mode, status, versions, progress:client.progress, description, action};
});
const preferClientUpdate = computed(() => !!clientUpdateAction && (!!clientHint.value.mode || !versionInfo.value?.updateAvailable));
function openClientVersion() {
  clearSidebarHint();
  clientUpdateAction();
  versionDialogOpen.value = false;
}
const openDownloads = desktopClient && host.transfers.open;
const downloads = shallowRef(null);
const downloadRail = computed(() => {
  const count = downloads.value?.count || 0;
  const completed = !count && downloads.value?.completed === true;
  const status = count ? `正在下载 · ${count} 项` : completed ? '下载完成' : '下载记录';
  const progress = count ? transferProgress(downloads.value) : null;
  const key = downloads.value?.shortcut ? shortcut('Ctrl+J') : '';
  const description = [(count || completed) && status, progress?.description, key].filter(Boolean).join('，');
  return {count, completed, status, key, progress, description, action:count || completed ? '打开下载记录' : ''};
});
const railHint = computed(() => {
  const kind = sidebarHint.value?.kind;
  return kind === 'version' ? versionRail.value : kind === 'downloads' ? downloadRail.value : null;
});
function openRailAction() {
  if (sidebarHint.value?.kind === 'downloads') {
    clearSidebarHint();
    openDownloads();
  } else openVersionDialog();
}
// The content height changes when a transfer starts or stops. Recenter in place, not on each tick.
const sidebarTooltip = ref(null);
const railHintContent = ref(null);
watch(railHintContent, (el, _, onCleanup) => {
  if (!el) return;
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => sidebarTooltip.value?.updatePopper());
  observer?.observe(el);
  function outside(event) {
    if (!el.contains(event.target) && !sidebarHint.value?.anchor.contains(event.target)) clearSidebarHint();
  }
  function escape(event) {
    if (event.key === 'Escape' && !event.isComposing) outside(event);
  }
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', escape);
  window.addEventListener('blur', clearSidebarHint);
  onCleanup(() => {
    observer?.disconnect();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', escape);
    window.removeEventListener('blur', clearSidebarHint);
  });
});
async function navigateNotice(target) {
  if (!target) return false;
  if (target.update) { closeSidebar(); openControllerVersion(); return true; }
  if (target.path) return navigateToUrl(target.path);
  await openConversation(target);
  await nextTick();
  if (active.value !== 'console' || activeConversationUuid.value !== target.conversationUuid) return false;
  if (target.interactionId) consoleViewRef.value?.focusPendingInteraction(target);
  return true;
}
const newChatShortcut = shallowRef(null);
if (desktopClient && !isLoginPath) {
  if (desktopNotifications) watch(treeActivityStatus, desktopActivity(host.notifications.post, () => active.value === 'console' ? activeConversationUuid.value : ''));
  const openDesktopNotice = detail => void navigateNotice(noticeDestination(detail));
  const layout = syncPreferences && createConversationLayout(preferencesChanged);
  const snapshot = () => sendPreferences('snapshot', {...shortcuts.snapshot(), layout:layout.state});
  if (layout) {
    provide(conversationLayoutKey, layout);
    onMounted(snapshot);
  }
  const stopMessages = host.panel.onMessage?.(({name, value}) => {
    if (layout && name === 'preferences-request') void snapshot();
    else if (layout && name === 'preferences' && value?.data) {
      shortcuts.apply(value.data);
      layout.apply(value.data.layout);
    } else if (name === 'theme' && themeMode.value !== value) setThemeMode(value);
    else if (name === 'reconnect') reconnectReferenceCatalog();
    else if (name === 'version') void loadVersionInfo();
    else if (name === 'settings' || name === 'models') {
      void refreshChannelStats();
      if (name === 'models') void consoleViewRef.value?.refreshModelOptions();
    }
  });
  if (host.panel.publish) {
    watch([linkState, () => referenceCatalog.retryAt, versionInfo, versionUpdating, themeMode], () => {
      const info = versionInfo.value;
      host.panel.publish({state:linkState.value, retryAt:referenceCatalog.retryAt, theme:themeMode.value,
        version:appVersion.value, latest:info?.updateAvailable ? info.latest?.version : '',
        updating:versionUpdating.value || !!(info?.phase && !['done','idle'].includes(info.phase))});
    }, {immediate:true});
  }
  function syncClientUpdate() { clientUpdate.value = host.updates.read?.() || null; }
  function syncShortcut() {
    const keys = host.shortcuts.read?.();
    newChatShortcut.value = keys && Object.hasOwn(keys, 'newChat') ? keys.newChat :
      { code: 'KeyN', control: !macClient, meta: macClient, alt: false, shift: false, label: shortcut('Ctrl+N') };
  }
  async function desktopNewChat(event) {
    const key = newChatShortcut.value;
    if (!key || event.defaultPrevented || event.isComposing || event.repeat || event.code !== key.code ||
        event.altKey !== key.alt || event.shiftKey !== key.shift || event.ctrlKey !== key.control || event.metaKey !== key.meta) return;
    if (document.querySelector('dialog[open], .el-overlay:not([style*="display: none"]), .image-lightbox, .ia-pane.full') ||
        event.target?.closest?.('[data-assistant-root], .monaco-editor, .xterm, .sy-editor-shell')) return;
    event.preventDefault();
    await startConsoleNewSession();
    if (active.value === 'console' && activeConversationUuid.value === LOCAL_CONVERSATION_UUID) await consoleViewRef.value?.focusComposer();
  }
  const subscriptions = [stopMessages];
  onMounted(() => {
    syncClientUpdate();
    syncShortcut();
    subscriptions.push(host.updates.onChange?.(syncClientUpdate), host.shortcuts.onChange?.(syncShortcut),
      host.notifications.onAction?.(openDesktopNotice), watchDesktopDownloads(state => { downloads.value = state; }, host));
    window.addEventListener('keydown', desktopNewChat);
  });
  onBeforeUnmount(() => {
    for (const stop of subscriptions) stop?.();
    window.removeEventListener('keydown', desktopNewChat);
  });
}
const pendingConversationsOpen = ref(false);
const pendingConversations = computed(() => pendingConversationRows(treeActivityStatus.value || {}));
async function openPendingConversation({row, interactionId}) {
  const current = pendingConversations.value.find(item => item.conversationUuid === row.conversationUuid);
  if (!current || (interactionId && !current.activityPending?.some(item => item.interactionId === interactionId))) {
    ElMessage.info('该事项已处理或已过期');
    return;
  }
  await openConversation(current);
  await nextTick();
  if (interactionId && active.value === 'console' && activeConversationUuid.value === current.conversationUuid) {
    consoleViewRef.value?.focusPendingInteraction({conversationUuid:current.conversationUuid, interactionId});
  }
}
const showArchivedConversations = ref(false);
const conversationDragActive = ref(false);
const conversationOrderSaving = ref(false);
const conversationMenu = ref({ open: false, x: 0, y: 0, row: null });
const conversationSearchQuery = ref("");
const displayedConversations = computed(() => {
  const list = conversations.value || [];
  const q = String(conversationSearchQuery.value || "").trim().toLowerCase();
  if (!q) return list;
  return list.filter((row) => {
    const title = String(conversationTitle(row) || "").toLowerCase();
    return title.includes(q);
  });
});
const LOCAL_CONVERSATION_UUID = "local:new";
const CONVERSATION_REFRESH_ACTIVE_MS = 12000;
const CONVERSATION_REFRESH_IDLE_MS = 60000;
let conversationsRefreshTimer = null;
let conversationsRequestInFlight = false;
let conversationsReloadQueued = false;
let conversationsListEpoch = 0;
let conversationDragSnapshot = null;
let suppressConversationOpenUntil = 0;

function items(data) { return Array.isArray(data?.items) ? data.items : []; }
function localConversation(folderId = draftFolderId.value) {
  return {
    local: true,
    conversationUuid: LOCAL_CONVERSATION_UUID,
    title: "新会话",
    status: "draft",
    currentStatus: "未发送",
    running: false,
    folderId: String(folderId || ""),
    parentId: String(folderId || ""),
    createdAt: Math.floor(Date.now() / 1000),
    messageCount: 0,
    costUsd: 0,
  };
}
// Position metadata lets a cancelled Cron popstate restore the existing entry,
// without pushing a duplicate URL or replacing the page the user went back to.
const ROUTE_POSITION = 'openbearRoutePosition';
let routePosition = Number.isInteger(window.history.state?.[ROUTE_POSITION]) ? window.history.state[ROUTE_POSITION] : 0;
let routeLocation = `${window.location.pathname}${window.location.search}`;
let navigationSequence = 0, restoringPosition = null, historyNavigationPending = false;
function writeRoute(url, replace = false) {
  if (!replace) routePosition++;
  window.history[replace ? 'replaceState' : 'pushState']({...window.history.state, [ROUTE_POSITION]: routePosition}, '', url);
  routeLocation = url;
}
function navigateFromCron(commit, nextPage = '') {
  if (restoringPosition !== null || historyNavigationPending) return false;
  const sequence = ++navigationSequence;
  const guard = active.value === 'cron' ? cronLeaveGuard.value
    : ['memory', 'docs', 'secrets'].includes(active.value) ? assetLeaveGuard.value : null;
  if (!guard || nextPage === active.value) return commit();
  return Promise.resolve(guard()).then(allowed => {
    if (!allowed || sequence !== navigationSequence || restoringPosition !== null) return false;
    return commit();
  });
}
function currentRouteConversationUuid() {
  if (window.location.pathname !== "/chat") return "";
  return new URLSearchParams(window.location.search).get("id") || "";
}
function routeForCurrentState() {
  if (active.value === 'servers' && desktopPath.value) return desktopPath.value;
  if (active.value.startsWith('site-')) return `/?page=site&id=${encodeURIComponent(active.value)}`;
  const path = pageToPath[active.value] || "/chat";
  const params = new URLSearchParams();
  if (active.value === "innerApps") params.set("page", "apps");
  if (active.value === "console" && activeConversationUuid.value) params.set("id", activeConversationUuid.value);
  if (active.value === "memory") params.set("type", memoryType.value || "identity");
  if (active.value === 'cron' && cronFolderId.value) params.set('folderId', cronFolderId.value);
  if (active.value === "settings") {
    params.set("section", settingsSection.value || "channels");
    // Keep a system-setting deep link through the initial route normalization.
    if (settingsSection.value === "system-settings" && window.location.pathname === "/settings") {
      const setting = new URLSearchParams(window.location.search).get("setting");
      if (setting) params.set("setting", setting);
      if (new URLSearchParams(window.location.search).get("domain") === "notifications") params.set("domain", "notifications");
    }
  }
  const query = params.toString();
  return `${path}${query ? `?${query}` : ""}`;
}
function syncRoute(options = {}) {
  if (isLoginPath) return;
  const next = routeForCurrentState();
  const current = `${window.location.pathname}${window.location.search}`;
  if (next === current) {
    if (window.history.state?.[ROUTE_POSITION] !== routePosition) writeRoute(next, true);
    routeLocation = next;
    return;
  }
  writeRoute(next, Boolean(options.replace));
}
function routePage(url) {
  if (url.pathname === '/' && url.searchParams.get('page') === 'apps') return 'innerApps';
  if (url.pathname === '/' && url.searchParams.get('page') === 'site' && !host.sites?.open) {
    const item = shortcuts.sites.find(i => i.key === url.searchParams.get('id') && !i.external);
    if (item) return item.key;
  }
  return pathToPage[url.pathname] || 'console';
}
function applyRouteFromLocation(options = {}) {
  if (isLoginPath) return;
  const url = new URL(window.location.href);
  const requested = routePage(url);
  const page = CONTROLLER_PAGES.includes(requested) && ['managed', 'gateway'].includes(authMode.value) ? 'console' : requested;
  active.value = page;
  desktopPath.value = mobileApp && page === 'servers' && url.pathname === '/servers' && url.searchParams.has('desktop')
    ? url.pathname + url.search : '';
  if (options.replaceUnknown && desktopPath.value && !routePosition) {
    // A cold launch from a desktop link has no in-app entry for the system Back gesture.
    writeRoute('/servers', true);
    writeRoute(desktopPath.value);
  }
  if (page === "console") activeConversationUuid.value = url.searchParams.get("id") || activeConversationUuid.value || "";
  if (page === "memory") memoryType.value = url.searchParams.get("type") || "identity";
  if (page === 'cron') cronFolderId.value = url.searchParams.get('folderId') || '';
  if (page === "settings") settingsSection.value = url.searchParams.get("section") || "channels";
  const ddnsLink = page === 'servers' && url.pathname === '/ddns';
  if (ddnsLink) requestDdns({serverId: url.searchParams.get('server'), recordId: url.searchParams.get('record'), add: url.searchParams.get('add')});
  if (options.replaceUnknown || ddnsLink || !pathToPage[url.pathname]) syncRoute({ replace: true });
}
function closeSidebar() {
  sidebarOpen.value = false;
}
function handleHistoryNavigation() {
  const targetPosition = window.history.state?.[ROUTE_POSITION];
  if (restoringPosition !== null) {
    if (targetPosition === restoringPosition) restoringPosition = null;
    else if (Number.isInteger(targetPosition)) window.history.go(restoringPosition - targetPosition);
    return;
  }
  const sequence = ++navigationSequence;
  const apply = () => {
    historyNavigationPending = false;
    if (Number.isInteger(targetPosition)) routePosition = targetPosition;
    closeSidebar();
    closeConversationMenu();
    applyRouteFromLocation();
    routeLocation = `${window.location.pathname}${window.location.search}`;
  };
  const targetPage = routePage(new URL(window.location.href));
  const guard = active.value === 'cron' ? cronLeaveGuard.value
    : ['memory', 'docs', 'secrets'].includes(active.value) ? assetLeaveGuard.value : null;
  if (!guard || targetPage === active.value) return apply();
  historyNavigationPending = true;
  return Promise.resolve(guard()).then(allowed => {
    if (sequence !== navigationSequence) return;
    if (allowed) return apply();
    historyNavigationPending = false;
    if (Number.isInteger(targetPosition) && targetPosition !== routePosition) {
      restoringPosition = routePosition;
      window.history.go(routePosition - targetPosition);
    } else writeRoute(routeLocation, true);
  });
}
function preferencesLink(event) {
  const link = event.target?.closest?.('a[href]');
  if (!event.defaultPrevented && link && routeToPreferences(link.href)) {
    event.preventDefault();
    event.stopPropagation();
  }
}
function routeToPreferences(url) {
  if (!desktopClient || !host.panel.open) return false;
  const dest = new URL(url, window.location.href);
  if (dest.origin !== location.origin || dest.pathname !== '/settings') return false;
  const section = dest.searchParams.get('section') || 'channels';
  const path = dest.searchParams.get('setting') || '';
  if (!host.panel.open({section, setting:path})) return false;
  closeSidebar();
  return true;
}
function selectNav(key) {
  if (key === 'settings' && desktopClient && host.panel.open?.()) { closeSidebar(); return; }
  if (CONTROLLER_PAGES.includes(key) && !canManageInstances(authMode.value)) return;
  return navigateFromCron(() => {
    active.value = key;
    closeSidebar();
    syncRoute();
  }, key);
}
function navigateToUrl(url) {
  if (routeToPreferences(url)) return true;
  const page = routePage(new URL(url, window.location.href));
  return navigateFromCron(() => {
    writeRoute(url);
    closeSidebar();
    closeConversationMenu();
    applyRouteFromLocation();
  }, page);
}
function fmtTime(ts) {
  if (!ts) return "";
  const d = new Date(Number(ts) * 1000);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return d.toLocaleString("zh-CN", sameDay
    ? { hour: "2-digit", minute: "2-digit", hour12: false }
    : { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
}
function conversationTitle(row) {
  if (!row) return "新会话";
  if (!row.local && row.conversationUuid) {
    const catalog = referenceItem({kind: "chat", id: row.conversationUuid});
    if (catalog?.label) return catalog.label;
  }
  return row.title || "新会话";
}
const activeConversationPath = computed(() => conversationTreeRef.value?.conversationPath(activeConversationUuid.value) || "");
// Group members are not tree rows; their persisted title still comes from the reference catalog.
const activeConversationTitle = computed(() => {
  const uuid = activeConversationUuid.value;
  const row = conversations.value.find((item) => item.conversationUuid === uuid);
  // A direct link can precede the tree and catalog. Let ConsoleView use its loaded title in that case.
  if (!row && uuid && !isLocalConversation(uuid)) return referenceItem({kind: 'chat', id: uuid})?.label || '';
  return conversationTitle(row);
});
const pageDocumentTitle = computed(() => browserDocumentTitle({
  page: isLoginPath ? "login" : active.value,
  conversationTitle: activeConversationTitle.value,
  settingsSection: settingsSection.value,
}));
function isRunning(row) { return Boolean(row?.running || row?.status === "running"); }
function createdTime(row) { return isLocalConversation(row) ? "未发送" : fmtTime(row?.createdAt); }
function formatCost(value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n <= 0) return "$0";
  if (n < 0.0001) return "<$0.0001";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}
function conversationStats(row) {
  if (isLocalConversation(row)) return "待发送";
  const count = Number(row?.messageCount || 0);
  return `${count}条 · ${formatCost(row?.costUsd)}`;
}
function conversationRowSignature(row) {
  if (!row) return "";
  return [
    row.local ? "local" : "remote",
    row.conversationUuid || "",
    row.folderId || "",
    row.title || "",
    row.status || "",
    row.currentStatus || "",
    row.running ? "1" : "0",
    Number(row.createdAt || 0) || 0,
    Number(row.updatedAt || 0) || 0,
    Number(row.pinnedAt || 0) || 0,
    row.pinned ? "pinned" : "unpinned",
    row.archived ? "archived" : "active",
    Number(row.archivedAt || 0) || 0,
    row.displayOrder === null || row.displayOrder === undefined ? "" : Number(row.displayOrder),
    Number(row.messageCount || 0) || 0,
    Number(row.costUsd || 0) || 0,
  ].join("¦");
}
function conversationListSignature(list = []) {
  return (Array.isArray(list) ? list : []).map(conversationRowSignature).join("\n");
}
function setConversationsIfChanged(next) {
  const normalized = normalizeConversationRows(next);
  if (conversationListSignature(conversations.value) === conversationListSignature(normalized)) return false;
  conversations.value = normalized;
  return true;
}
async function scrollConversationRowIntoView(conversationUuid) {
  if (!conversationUuid) return;
  await nextTick();
  const list = conversationListRef.value;
  if (!list) return;
  const row = Array.from(list.querySelectorAll("[data-conversation-uuid]"))
    .find((element) => element.dataset.conversationUuid === conversationUuid);
  if (!row) return;

  const listBounds = list.getBoundingClientRect();
  const rowBounds = row.getBoundingClientRect();
  const rowTop = list.scrollTop + rowBounds.top - listBounds.top;
  const rowHeight = rowBounds.height || row.offsetHeight || 0;
  const maxScrollTop = Math.max(0, list.scrollHeight - list.clientHeight);
  const nextScrollTop = Math.min(
    maxScrollTop,
    Math.max(0, rowTop - Math.max(0, (list.clientHeight - rowHeight) / 2)),
  );
  const behavior = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ? "auto" : "smooth";
  list.scrollTo({ top: nextScrollTop, behavior });
}
function flushQueuedConversationsReload() {
  if (
    isLoginPath
    || !conversationsReloadQueued
    || conversationsRequestInFlight
    || conversationDragActive.value
    || conversationOrderSaving.value
  ) return;
  conversationsReloadQueued = false;
  void loadConversations({ silent: true });
}
function scheduleConversationsRefresh(delayMs = CONVERSATION_REFRESH_IDLE_MS) {
  if (conversationsRefreshTimer) window.clearTimeout(conversationsRefreshTimer);
  conversationsRefreshTimer = window.setTimeout(async () => {
    conversationsRefreshTimer = null;
    if (document.visibilityState === "visible") await loadConversations({ silent: true });
    scheduleConversationsRefresh(conversations.value.some((row) => isRunning(row)) ? CONVERSATION_REFRESH_ACTIVE_MS : CONVERSATION_REFRESH_IDLE_MS);
  }, Math.max(1000, Number(delayMs || 0)));
}
async function loadConversations(options = {}) {
  if (isLoginPath) return false;
  if (conversationTreeRef.value?.refresh) {
    await conversationTreeRef.value.refresh(options);
    return true;
  }
  return false;
}
function isSortableConversation(row) {
  return Boolean(row?.conversationUuid) && !isLocalConversation(row);
}
function canMoveConversation(event) {
  const dragged = event?.draggedContext?.element;
  const related = event?.relatedContext?.element;
  return Boolean(
    isSortableConversation(dragged)
    && isSortableConversation(related)
    && Boolean(dragged.pinned) === Boolean(related.pinned),
  );
}
function handleConversationDragStart() {
  closeConversationMenu();
  conversationDragSnapshot = conversations.value.slice();
  conversationDragActive.value = true;
  conversationsListEpoch += 1;
}
async function handleConversationDragEnd(event) {
  const snapshot = conversationDragSnapshot || conversations.value.slice();
  conversationDragSnapshot = null;
  conversationDragActive.value = false;
  const oldIndex = Number(event?.oldIndex);
  const newIndex = Number(event?.newIndex);
  if (!Number.isInteger(oldIndex) || !Number.isInteger(newIndex) || oldIndex === newIndex) {
    flushQueuedConversationsReload();
    return;
  }

  suppressConversationOpenUntil = Date.now() + 300;
  const row = conversations.value[newIndex];
  if (!isSortableConversation(row)) {
    conversations.value = snapshot;
    flushQueuedConversationsReload();
    return;
  }
  const group = conversations.value.filter(
    (candidate) => isSortableConversation(candidate) && Boolean(candidate.pinned) === Boolean(row.pinned),
  );
  const rowIndex = group.findIndex((candidate) => candidate.conversationUuid === row.conversationUuid);
  const before = rowIndex > 0 ? group[rowIndex - 1] : null;
  const after = rowIndex >= 0 && rowIndex < group.length - 1 ? group[rowIndex + 1] : null;
  if (!before && !after) {
    conversations.value = snapshot;
    flushQueuedConversationsReload();
    return;
  }

  conversationOrderSaving.value = true;
  try {
    await Api.reorderConversation(row.conversationUuid, {
      beforeConversationUuid: before?.conversationUuid || "",
      afterConversationUuid: after?.conversationUuid || "",
    });
  } catch (error) {
    conversations.value = snapshot;
    ElMessage.error(apiError(error));
  } finally {
    conversationOrderSaving.value = false;
    conversationsListEpoch += 1;
    await loadConversations({ silent: true });
    flushQueuedConversationsReload();
  }
}
async function toggleShowArchivedConversations() {
  showArchivedConversations.value = !showArchivedConversations.value;
  conversationsListEpoch += 1;
  await loadConversations();
}
function refreshConsole() { window.dispatchEvent(new CustomEvent("openbear:console-refresh")); }
async function refreshConsoleAfterPropSync() {
  await nextTick();
  refreshConsole();
}
function focusLocalConversation(folderId = draftFolderId.value, { revealInFolders = true } = {}) {
  const alreadyMountedLocal = active.value === "console" && activeConversationUuid.value === LOCAL_CONVERSATION_UUID;
  active.value = "console";
  const existing = conversations.value.find(isLocalConversation);
  const target = existing ? String(existing.folderId || "") : String(folderId || "");
  setDraftFolderId(target);
  setConversationsIfChanged([localConversation(target), ...conversations.value.filter((row) => !isLocalConversation(row))]);
  activeConversationUuid.value = LOCAL_CONVERSATION_UUID;
  closeSidebar();
  syncRoute();
  if (alreadyMountedLocal) void refreshConsoleAfterPropSync();
  if (revealInFolders) void nextTick().then(() => conversationTreeRef.value?.revealDraft(target));
}
async function startConsoleNewSession() {
  await handleTreeNewConversation(selectedFolderId.value);
}
async function handleTreeNewConversation(folderId = "", options = {}) {
  return navigateFromCron(async () => {
    const target = String(folderId || "");
    const existing = conversations.value.find(isLocalConversation);
    if (existing && String(existing.folderId || "") !== target) {
      try {
        await ElMessageBox.confirm(
          `当前未发送草稿属于「${existing.folderId ? '另一目录' : '临时会话'}」。是否明确把该草稿（含文字和附件）改到新的目标？`,
          "更改草稿归属",
          { confirmButtonText: "更改归属", cancelButtonText: "保持原归属", type: "warning" },
        );
        setDraftFolderId(target);
        setConversationsIfChanged(conversations.value.map((row) => isLocalConversation(row) ? { ...row, folderId: target, parentId: target } : row));
      } catch { /* Repeated new keeps the existing draft and its original folder. */ }
    } else if (!existing) setDraftFolderId(target);
    focusLocalConversation(draftFolderId.value, options);
    if (!desktopClient || existing) ElMessage.success(existing ? "已聚焦未发送的新会话" : "已开启新会话");
  });
}
function handleTreeRows(rows = []) {
  const draft = conversations.value.find(isLocalConversation);
  const next = [...(draft ? [draft] : []), ...(Array.isArray(rows) ? rows.filter((row) => !isLocalConversation(row)) : [])];
  setConversationsIfChanged(next);
}
function handleTreeSelectedFolder(folderId = "") { selectedFolderId.value = String(folderId || ""); }
function handleTreeFolderRemoved({ folderId, targetFolderId = "" }) {
  const target = String(targetFolderId || "");
  if (selectedFolderId.value === folderId) selectedFolderId.value = target;
  const draft = currentDraftConversation();
  if (draft && String(draft.folderId || "") === folderId) {
    setDraftFolderId(target);
    setConversationsIfChanged(conversations.value.map((row) => isLocalConversation(row) ? { ...row, folderId: target, parentId: target } : row));
    if (activeConversationUuid.value === draft.conversationUuid) void nextTick().then(() => conversationTreeRef.value?.revealDraft(target));
  }
}
async function handleTreeOpen(row) {
  if (!row?.conversationUuid) return;
  const target = activityInteractionTarget(row);
  await openConversation(row);
  await nextTick();
  if (target && activeConversationUuid.value === target.conversationUuid) {
    consoleViewRef.value?.focusPendingInteraction(target);
  }
}
async function viewConversationResources(row) {
  if (!row?.conversationUuid || isLocalConversation(row)) return;
  await openConversation(row);
  await nextTick();
  if (active.value === 'console' && activeConversationUuid.value === row.conversationUuid) consoleViewRef.value?.openResources();
}
function currentDraftConversation() { return conversations.value.find(isLocalConversation) || null; }
async function openConversation(row) {
  if (!row?.conversationUuid || Date.now() < suppressConversationOpenUntil) return;
  return navigateFromCron(() => {
    active.value = "console";
    try {
      activeConversationUuid.value = row.conversationUuid;
      closeSidebar();
      syncRoute();
    } catch (error) {
      ElMessage.error(apiError(error));
    }
  });
}
async function renameConversation(row) {
  if (!row?.conversationUuid) return;
  if (isLocalConversation(row)) {
    ElMessage.info("草稿会话发送后才能重命名");
    return;
  }
  try {
    const { value } = await ElMessageBox.prompt("请输入新的会话名称", "重命名会话", {
      inputValue: conversationTitle(row),
      inputPlaceholder: "会话名称",
      inputValidator: (value) => String(value || "").trim() ? true : "名称不能为空",
      confirmButtonText: "保存",
      cancelButtonText: "取消",
    });
    const title = String(value || "").trim();
    if (!title || title === conversationTitle(row)) return;
    await Api.updateConversation(row.conversationUuid, { title });
    await loadConversations();
    ElMessage.success("会话已重命名");
  } catch (error) {
    if (error === "cancel" || error === "close") return;
    ElMessage.error(apiError(error));
  }
}

async function duplicateConversation(row) {
  if (!row?.conversationUuid) return;
  if (isLocalConversation(row)) {
    ElMessage.info("草稿会话发送后才能复制");
    return;
  }
  if (isRunning(row)) {
    ElMessage.warning("运行中的会话暂不能复制，等当前任务结束后再试");
    return;
  }
  try {
    const data = await Api.duplicateConversation(row.conversationUuid);
    const uuid = data.conversation?.conversationUuid || data.state?.conversationUuid || "";
    if (uuid) {
      const opened = await navigateFromCron(() => {
        active.value = "console";
        activeConversationUuid.value = uuid;
        syncRoute();
        return true;
      });
      if (!opened) return;
      await nextTick();
      if (conversationTreeRef.value?.revealConversation) await conversationTreeRef.value.revealConversation(uuid);
      else await loadConversations({ conversationUuid: uuid, reveal: true });
      void refreshConsoleAfterPropSync();
    } else await loadConversations();
    ElMessage.success("会话已复制");
  } catch (error) {
    const code = apiError(error);
    if (code === "conversation_is_active") ElMessage.warning("运行中的会话暂不能复制");
    else ElMessage.error(code);
  }
}

async function togglePinConversation(row) {
  if (!row?.conversationUuid) return;
  if (isLocalConversation(row)) {
    ElMessage.info("草稿会话发送后才能置顶");
    return;
  }
  const pinning = !row.pinned;
  try {
    if (pinning) await Api.pinConversation(row.conversationUuid);
    else await Api.unpinConversation(row.conversationUuid);
    await loadConversations();
    await scrollConversationRowIntoView(row.conversationUuid);
    ElMessage.success(pinning ? "已置顶" : "已取消置顶");
  } catch (error) {
    ElMessage.error(apiError(error));
  }
}

async function toggleArchiveConversation(row) {
  if (!row?.conversationUuid) return;
  if (isLocalConversation(row)) {
    ElMessage.info("草稿会话发送后才能归档");
    return;
  }
  const archiving = !row.archived;
  try {
    await Api.setConversationArchived(row.conversationUuid, archiving);
    conversationsListEpoch += 1;
    await loadConversations();
    ElMessage.success(archiving ? "已归档" : "已取消归档");
  } catch (error) {
    ElMessage.error(apiError(error));
  }
}

function discardConversationDraft(conversationUuid) {
  if (!String(conversationUuid).startsWith('local:') && desktopClient) forgetSnapshot(`chat:${conversationUuid}`);
  if (consoleViewRef.value?.discardConversationDraft) {
    consoleViewRef.value.discardConversationDraft(conversationUuid);
    return;
  }
  forgetExtensionDraft(conversationUuid);
  // The console may be unmounted while a settings page is open. Remove only
  // this conversation's persisted text and files, leaving other drafts intact.
  try {
    const key = "openbear.console.drafts.v1";
    const drafts = JSON.parse(userStorage(window.localStorage).getItem(key) || "{}");
    if (drafts && typeof drafts === "object" && !Array.isArray(drafts) && Object.hasOwn(drafts, conversationUuid)) {
      delete drafts[conversationUuid];
      userStorage(window.localStorage).setItem(key, JSON.stringify(drafts));
    }
  } catch { /* Unavailable storage must not block an in-memory removal. */ }
  return attachmentDrafts.remove(conversationUuid);
}
async function conversationAfterRemoval(row) {
  const folderId = String(row.folderId || "");
  const eligible = (item) => item.conversationUuid !== row.conversationUuid && !isLocalConversation(item) && !item.archived;
  const siblings = conversations.value.filter((item) => !item.archived && !isLocalConversation(item) && String(item.folderId || "") === folderId);
  const index = siblings.findIndex((item) => item.conversationUuid === row.conversationUuid);
  const known = index >= 0 ? siblings[index + 1] || siblings[index - 1] : siblings.find(eligible);
  if (known && eligible(known)) return known;
  // Lazy branches may have other conversations beyond loaded pages. A local
  // deletion needs no DELETE request, but can still choose a persisted sibling.
  try {
    let cursor = "";
    do {
      const data = await Api.conversationTreeChildren({ ...(folderId ? { parentId: folderId } : { systemNode: "temporary" }), limit: 50, ...(cursor ? { cursor } : {}) });
      const candidate = (data.items || []).find((item) => item.kind === "conversation" && eligible(item));
      if (candidate) return candidate;
      const next = data.hasMore ? String(data.nextCursor || "") : "";
      if (!next || next === cursor) break;
      cursor = next;
    } while (cursor);
  } catch { /* Successful deletion stays successful if successor lookup fails. */ }
  return conversations.value.find(eligible) || null;
}
async function deleteConversation(row) {
  const uuid = row?.conversationUuid;
  if (!uuid || deletingConversations.has(uuid)) return;
  if (isRunning(row)) return ElMessage.warning("运行中的会话不能删除");
  deletingConversations.add(uuid);
  try {
    const local = isLocalConversation(row);
    let tokens, result;
    if (local) {
      try {
        await ElMessageBox.confirm("确定移除这个未发送的新会话吗？其中的草稿文字和待发送附件会一并清除。", "删除会话",
          { confirmButtonText: "删除", cancelButtonText: "取消", type: "warning" });
      } catch { return; }
      const current = conversations.value.find((item) => item.conversationUuid === uuid);
      if (!current) return; // It may have become a persisted conversation while the dialog was open.
      if (isRunning(current)) return ElMessage.warning("运行中的会话不能删除");
    } else {
      const titles = new Map([[uuid, conversationTitle(row)]]);
      for (;;) {
        try { tokens = await confirmConversationDeletion(titles, false, Boolean(tokens)); } catch { return; }
        const current = conversations.value.find((item) => item.conversationUuid === uuid);
        if (isRunning(current || row)) return ElMessage.warning("运行中的会话不能删除");
        try {
          result = await Api.deleteConversation(uuid, tokens?.[uuid]);
          break;
        } catch (error) {
          if (!tokens || !cleanupPreviewExpired(error)) throw error;
        }
      }
    }
    const wasActive = activeConversationUuid.value === uuid;
    const next = wasActive ? await conversationAfterRemoval(row) : null;
    // Clear the mounted editor before changing its prop; otherwise its navigation
    // watcher would save the deleted text back into local storage.
    // The unmounted fallback must finish deleting stored files before a fresh
    // local:new composer can mount and read that same key again.
    await discardConversationDraft(uuid);
    setConversationsIfChanged(conversations.value.filter((item) => item.conversationUuid !== uuid));
    if (local) setDraftFolderId("");
    await nextTick();
    conversationTreeRef.value?.forgetConversation(uuid);
    let revealed = false;
    if (activeConversationUuid.value === uuid) {
      if (next?.conversationUuid) {
        activeConversationUuid.value = next.conversationUuid;
        selectedFolderId.value = String(next.folderId || "");
        syncRoute({ replace: true });
        await nextTick();
        await conversationTreeRef.value?.revealConversation(next.conversationUuid);
        revealed = true;
      } else await navigateFromCron(() => focusLocalConversation());
    }
    if (!local && !revealed) await loadConversations({ trackActive: false });
    if (tokens) showDeletionResult({type: 'success', text: '会话已删除'}, [{ok: true, conversationUuid: uuid, cleanup: result?.cleanup}], tokens);
    else ElMessage.success(local ? "草稿会话已移除" : "会话已删除");
  } catch (error) {
    ElMessage.error(apiError(error));
  } finally { deletingConversations.delete(uuid); }
}
// The tree already deleted these on the server and forgot their rows.
async function handleTreeConversationsDeleted(uuids) {
  const removed = new Set(uuids);
  const activeUuid = activeConversationUuid.value;
  const activeRow = removed.has(activeUuid)
    ? conversations.value.find((item) => item.conversationUuid === activeUuid) || { conversationUuid: activeUuid, folderId: selectedFolderId.value }
    : null;
  for (const uuid of uuids) await discardConversationDraft(uuid);
  setConversationsIfChanged(conversations.value.filter((item) => !removed.has(item.conversationUuid)));
  if (activeRow && activeConversationUuid.value === activeUuid) {
    const next = await conversationAfterRemoval(activeRow);
    if (next?.conversationUuid && !removed.has(next.conversationUuid)) {
      activeConversationUuid.value = next.conversationUuid;
      selectedFolderId.value = String(next.folderId || "");
      syncRoute({ replace: true });
      await nextTick();
      await conversationTreeRef.value?.revealConversation(next.conversationUuid);
    } else await navigateFromCron(() => focusLocalConversation());
  }
  await loadConversations({ trackActive: false });
}
function closeConversationMenu() {
  if (!conversationMenu.value.open) return;
  conversationMenu.value = { open: false, x: 0, y: 0, row: null };
}
function openConversationMenu(event, row) {
  if (!row?.conversationUuid) return;
  event?.preventDefault?.();
  event?.stopPropagation?.();
  const width = 218;
  const rowIsLocal = isLocalConversation(row);
  const rowIsRunning = isRunning(row);
  const height = rowIsLocal ? 184 : rowIsRunning ? 212 : 224;
  const padding = 8;
  const x = Math.min(Math.max(padding, Number(event?.clientX || 0)), Math.max(padding, window.innerWidth - width - padding));
  const y = Math.min(Math.max(padding, Number(event?.clientY || 0)), Math.max(padding, window.innerHeight - height - padding));
  conversationMenu.value = { open: true, x, y, row };
}
async function runConversationMenuAction(action) {
  const row = conversationMenu.value.row;
  closeConversationMenu();
  if (!row) return;
  if (action === "rename") await renameConversation(row);
  else if (action === "duplicate") await duplicateConversation(row);
  else if (action === "pin") await togglePinConversation(row);
  else if (action === "archive") await toggleArchiveConversation(row);
  else if (action === "delete") await deleteConversation(row);
}
function handleConversationMenuKeydown(event) {
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
  closeConversationMenu();
  if (event.target === document.body || event.target === window) closeSidebar();
}
async function handleConsoleConversationCreated(uuid) {
  if (!uuid) return;
  if (isLocalConversation(uuid)) {
    await navigateFromCron(() => focusLocalConversation());
    return;
  }
  setConversationsIfChanged(conversations.value.filter((row) => !isLocalConversation(row)));
  setDraftFolderId("");
  activeConversationUuid.value = uuid;
  syncRoute({ replace: true });
  await nextTick();
  if (conversationTreeRef.value?.revealConversation) await conversationTreeRef.value.revealConversation(uuid);
  else await loadConversations({ conversationUuid: uuid, reveal: true });
}
function handleConsoleRefreshList() { void loadConversations(); }
function handleExternalConversationsRefresh() { handleConsoleRefreshList(); }
function handleMemoryTypeChanged(type) {
  memoryType.value = type || "identity";
  if (active.value === "memory") syncRoute();
}
function handleSettingsSectionChanged(section) {
  settingsSection.value = section || "channels";
  if (active.value === "settings") syncRoute();
}

function resultBanner(result) {
  if (!result || result.acked) return "";
  if (result.status === "success") return result.message || `已更新到 v${result.toVersion || ""}`;
  if (result.status === "rolled_back") return result.message || `更新失败，已回滚到 v${result.fromVersion || ""}`;
  if (result.status === "failed") return result.message || "更新失败";
  return "";
}

async function requestFrontendRefresh() {
  if (isLoginPath || refreshPromptOpen || document.hidden || versionDisposed || showingDesktop.value) return;
  refreshPromptOpen = true;
  const target = lastPromptedFrontend, href = window.location.href, visit = versionVisit;
  const current = () => !versionDisposed && !document.hidden && !showingDesktop.value && visit === versionVisit
    && href === window.location.href && target === lastPromptedFrontend && frontendRefreshRequired.value;
  const blocked = async () => {
    const reason = reloadBlockReason();
    if (!reason) return false;
    await ElMessageBox.alert(reason, '暂时不能重新载入', {customClass:'workspace-refresh-confirm', confirmButtonText:'返回编辑', closeOnClickModal:false});
    return true;
  };
  try {
    await nextTick();
    if (!current() || await blocked()) return;
    await ElMessageBox.confirm(
      desktopClient ? '只会重新载入当前工作区。已保存的聊天草稿和附件会保留，请先处理其他未提交的内容。' :
        '已保存的聊天草稿和附件会保留。请先保存其他未提交的内容，再刷新当前页面。',
      frontendResourceFailed.value ? '重新载入页面资源？' : '主控页面版本已变化',
      {customClass:'workspace-refresh-confirm', confirmButtonText:desktopClient ? '重新载入' : '刷新页面', cancelButtonText:'保留当前编辑', closeOnClickModal:false},
    );
    if (!current()) return;
    refreshChecking.value = true;
    if (desktopClient && !await verifyWorkspace()) {
      if (current()) ElMessage.warning('无法确认当前登录，请恢复连接后重试。');
      return;
    }
    if (!current()) return;
    const issue = await reloadReadiness(target, frontendResourceFailed.value);
    if (!current()) return;
    if (issue) { ElMessage.warning(issue); void loadVersionInfo(); return; }
    // The user may keep editing while the network checks run.
    await nextTick();
    if (!await blocked() && current()) window.location.reload();
  } catch { /* Dismissing the prompt leaves every editor in place. */ }
  finally { refreshChecking.value = false; refreshPromptOpen = false; }
}

function observeFrontendVersion(data) {
  const mismatch = frontendMismatch(data);
  if (mismatch === null) return;
  frontendRefreshRequired.value = Boolean(mismatch || frontendResourceFailed.value);
  if (mismatch === lastPromptedFrontend) return;
  lastPromptedFrontend = mismatch;
  if (desktopClient) discardWorkspaceCache();
  // Don't steal keyboard focus from a retained workspace, even on show().
  if (mismatch && !desktopClient) void requestFrontendRefresh();
}

function checkVersionOnResume() {
  if (isLoginPath || versionDisposed) return;
  if (document.hidden) {
    versionVisit++;
    versionRequestInFlight = null;
    window.clearTimeout(versionPollTimer);
    return;
  }
  void loadVersionInfo().finally(scheduleVersionPoll);
}

function handlePreloadError(event) {
  if (isLoginPath) return;
  event.preventDefault();
  // An equal version does not repair a rejected dynamic import in this realm.
  if (frontendResourceFailed.value) return;
  frontendResourceFailed.value = frontendRefreshRequired.value = true;
  if (!desktopClient) void requestFrontendRefresh();
}

let lastNotifiedVersionResult = "";
async function applyVersionInfo(data) {
  if (!data || isLoginPath || versionDisposed || document.hidden) return;
  versionInfo.value = {...(versionInfo.value || {}), ...data};
  appVersion.value = data.version || "";
  observeFrontendVersion(data);
  const banner = resultBanner(data.lastResult);
  const resultKey = JSON.stringify([data.lastResult?.status,data.lastResult?.toVersion,data.lastResult?.finishedAt]);
  if (banner && !versionUpdating.value && resultKey !== lastNotifiedVersionResult) {
    lastNotifiedVersionResult = resultKey;
    const status = data.lastResult?.status;
    ElNotification({title: status === "success" ? "更新完成" : "上次更新未成功", message: banner,
      type: status === "success" ? "success" : "warning", duration: 8000});
    if (authMode.value === 'controller') {
      try { await Api.ackSystemUpdate(); } catch { /* later refresh can acknowledge */ }
    }
  }
  if (versionUpdating.value) {
    const phase = data.phase || "idle";
    if (["idle", "done"].includes(phase) && data.lastResult?.status === "success" && data.lastResult.toVersion === data.version) {
      versionUpdating.value = false;
      ElMessage.success(data.lastResult.message || `已更新到 v${data.version}`);
    } else if (["idle", "done"].includes(phase) && data.lastResult && ["rolled_back", "failed"].includes(data.lastResult.status)) {
      versionUpdating.value = false;
      ElMessage.error(data.lastResult.message || "更新失败");
    }
  }
}
watch(() => referenceCatalog.version, data => { if (data) void applyVersionInfo(data); });
watch(() => referenceCatalog.connection, state => {
  if (!stopWorkspaceCache || state !== 'expired') return;
  discardWorkspaceCache();
  if (!document.hidden) void verifyWorkspace();
});
watch(() => [referenceCatalog.connected, referenceCatalog.ready], scheduleVersionPoll);
async function loadVersionInfo() {
  if (isLoginPath || versionRequestInFlight || document.hidden || versionDisposed) return;
  const request = versionRequestInFlight = {}, pushed = referenceCatalog.version;
  try {
    const snapshot = await Api.systemVersion();
    if (versionRequestInFlight === request && referenceCatalog.version === pushed) await applyVersionInfo(snapshot);
  } catch { /* A transient disconnect never clears a pending version change. */ }
  finally { if (versionRequestInFlight === request) versionRequestInFlight = null; }
}

function scheduleVersionPoll() {
  if (isLoginPath) return;
  if (versionPollTimer) window.clearTimeout(versionPollTimer);
  if (document.hidden || versionDisposed || (referenceCatalog.connected && referenceCatalog.ready)) return;
  const delay = versionUpdating.value ? 2000 : VERSION_POLL_MS;
  versionPollTimer = window.setTimeout(() => {
    void loadVersionInfo().finally(scheduleVersionPoll);
  }, delay);
}

function openVersionDialog() {
  if (preferClientUpdate.value) openClientVersion();
  else openControllerVersion();
}
function openControllerVersion() {
  clearSidebarHint();
  if (desktopClient && host.panel.open?.({section:'controller-version'})) return;
  versionDialogOpen.value = true;
  void loadVersionInfo();
}

async function startSystemUpdate() {
  if (authMode.value !== 'controller') return;
  const info = versionInfo.value;
  if (!info?.updateAvailable) return;
  const options = await confirmControllerUpdate(info);
  if (!options) return;
  versionBusy.value = true;
  try {
    const result = await Api.systemUpdate(options);
    versionUpdating.value = true;
    versionDialogOpen.value = false;
    ElMessage.info(result.previewRequiresRestart === false ? "正在更新前端，请稍候…" : "正在更新，服务可能即将重启，请稍候刷新。");
    scheduleVersionPoll();
  } catch (error) {
    const code = apiError(error);
    if (code === "system_busy") ElMessage.warning("当前有任务在运行，请选择强制更新或稍后再试");
    else if (code === "dirty_worktree") ElMessage.warning("工作区有未提交改动，已拒绝覆盖");
    else if (code === "update_in_progress") ElMessage.warning("已有更新在进行");
    else ElMessage.error(code);
  } finally {
    versionBusy.value = false;
    void loadVersionInfo();
  }
}

const notificationCenter = ref(null);
const initialPush = !isLoginPath && !desktopClient ? pushNotice(window) : null;
applyRouteFromLocation({ replaceUnknown: true });
if (isLocalConversation(activeConversationUuid.value)) {
  setConversationsIfChanged([localConversation(draftFolderId.value)]);
}

watch([pageDocumentTitle, showingDesktop], ([title, desktop]) => {
  if (!desktop && typeof document !== "undefined") document.title = title;
}, {immediate: true});

function startWorkspaceCatalog(event) {
  // Tell the host that this page can resume in place, without a legacy reload.
  event?.preventDefault();
  startReferenceCatalog({deferHiddenIndex:desktopClient,
    onPreferenceSync:syncPreferences ? () => sendPreferences('wake') : undefined});
}
function pauseWorkspaceCatalog() {
  stopReferenceCatalog();
  referenceCatalog.connection = 'offline';
  discardWorkspaceCache();
}
let stopMobileViewport = null, stopAppWindows;
let stopPushNavigation = null, pushPresence = null;
watch([active, activeConversationUuid], () => pushPresence?.update(), {flush: 'post'});
onMounted(() => {
  if (!isLoginPath) stopAppWindows = host.window.onInnerEvent?.(receiveAppWindow);
  window.addEventListener('openbear:table-save', saveMessageTable);
  window.addEventListener('openbear:apps-center', openAppCenter);
  void loadAuthMode().then(mode => {
    if (['managed', 'gateway'].includes(mode) && CONTROLLER_PAGES.includes(active.value)) { active.value = 'console'; syncRoute({replace: true}); }
  });
  if (!isLoginPath && !desktopNotifications) {
    stopPushNavigation = installPushNavigation(window, navigateToUrl, desktopClient ? null : notice => notificationCenter.value?.openPush(notice));
    pushPresence = installPushPresence(window, () => active.value === 'console' ? activeConversationUuid.value : '');
  }
  if (!isLoginPath) stopMobileViewport = installMobileViewport({
    beforeChange: () => consoleViewRef.value?.captureMobileViewportAnchor(),
    afterChange: anchor => consoleViewRef.value?.restoreMobileViewportAnchor(anchor),
  });
  if (desktopClient && host.panel.open) window.addEventListener('click', preferencesLink, true);
  window.addEventListener("popstate", handleHistoryNavigation);
  window.addEventListener('openbear:open-cron', handleOpenCron);
  window.addEventListener('openbear:open-ddns', handleOpenDdns);
  window.addEventListener('openbear:open-conversation', handleOpenConversation);
  window.addEventListener('openbear:open-kb-note', handleOpenKbNote);
  window.addEventListener('openbear:open-page', handleOpenPage);
  window.addEventListener('openbear:locate-conversation', handleLocateConversation);
  window.addEventListener("openbear:conversations-refresh", handleExternalConversationsRefresh);
  window.addEventListener("click", closeConversationMenu);
  window.addEventListener("scroll", closeConversationMenu, true);
  window.addEventListener("resize", closeConversationMenu);
  window.addEventListener("keydown", handleConversationMenuKeydown);
  if (!isLoginPath) {
    if (desktopClient) {
      window.addEventListener('obd:workspace-pause', pauseWorkspaceCatalog);
      window.addEventListener('obd:workspace-resume', startWorkspaceCatalog);
    }
    startWorkspaceCatalog();
    if (FRONTEND_BUILD.buildId) {
      stopBuildWatch = watchFrontendBuild(() => lastPromptedFrontend || FRONTEND_BUILD.buildId, loadVersionInfo, window, loadVersionInfo);
    }
    void loadVersionInfo().finally(scheduleVersionPoll);
    void refreshChannelStats();
    window.addEventListener("focus", checkVersionOnResume);
    window.addEventListener("pageshow", checkVersionOnResume);
    window.addEventListener("online", checkVersionOnResume);
    document.addEventListener("visibilitychange", checkVersionOnResume);
    window.addEventListener("vite:preloadError", handlePreloadError);
  }
});
onBeforeUnmount(() => {
  stopAppWindows?.();
  window.removeEventListener('openbear:table-save', saveMessageTable);
  window.removeEventListener('openbear:apps-center', openAppCenter);
  document.documentElement.removeAttribute('data-openbear-console');
  stopPushNavigation?.();
  pushPresence?.stop();
  stopMobileViewport?.();
  closeReferenceShelf();
  window.removeEventListener('obd:workspace-pause', pauseWorkspaceCatalog);
  window.removeEventListener('obd:workspace-resume', startWorkspaceCatalog);
  stopReferenceCatalog({clear:true});
  stopThemeSubscription();
  window.removeEventListener('click', preferencesLink, true);
  window.removeEventListener("popstate", handleHistoryNavigation);
  window.removeEventListener('openbear:open-cron', handleOpenCron);
  window.removeEventListener('openbear:open-ddns', handleOpenDdns);
  window.removeEventListener('openbear:open-conversation', handleOpenConversation);
  window.removeEventListener('openbear:open-kb-note', handleOpenKbNote);
  window.removeEventListener('openbear:open-page', handleOpenPage);
  window.removeEventListener('openbear:locate-conversation', handleLocateConversation);
  window.removeEventListener("openbear:conversations-refresh", handleExternalConversationsRefresh);
  window.removeEventListener("click", closeConversationMenu);
  window.removeEventListener("scroll", closeConversationMenu, true);
  window.removeEventListener("resize", closeConversationMenu);
  window.removeEventListener("keydown", handleConversationMenuKeydown);
  if (conversationsRefreshTimer) window.clearTimeout(conversationsRefreshTimer);
  if (versionPollTimer) window.clearTimeout(versionPollTimer);
  versionDisposed = true;
  stopBuildWatch?.();
  stopWorkspaceCache?.();
  window.removeEventListener("focus", checkVersionOnResume);
  window.removeEventListener("pageshow", checkVersionOnResume);
  window.removeEventListener("online", checkVersionOnResume);
  document.removeEventListener("visibilitychange", checkVersionOnResume);
  window.removeEventListener("vite:preloadError", handlePreloadError);
});
</script>

<template>
  <div v-if="showingDesktop" class="flex h-full flex-col">
    <DesktopPage :key="desktopPath" in-app />
  </div>
  <LoginView v-if="isLoginPath" />
  <div v-else v-show="!showingDesktop" class="app-shell h-full flex" :data-link="linkState" :class="{'is-console': active === 'console', 'is-settings': active === 'settings' && pageHeaderReady, 'is-admin': ['memory', 'secrets', 'docs', 'notes', 'innerApps', 'cron', 'skills', 'mcp', 'instances', 'servers'].includes(active) && pageHeaderReady}">
    <NotificationOnboarding v-if="!desktopNotifications" />
    <ConnectionNotice :state="linkState" :label="connectionTitle" :pending="pendingConversations.length > 0" />
    <AppCenter v-if="appCenterTarget" :target="appCenterTarget" @dismiss="appCenterTarget = null"
      @open="useInnerApp($event)" @edit="useInnerApp($event, true)"/>
    <div class="mobile-app-bar">
      <button
        type="button"
        class="mobile-sidebar-toggle"
        :aria-expanded="sidebarOpen"
        aria-controls="openbear-sidebar"
        aria-label="打开导航"
        title="打开导航"
        @click="sidebarOpen = true"
      >
        <span></span><span></span><span></span>
      </button>
      <div class="mobile-app-brand">
        <span class="mobile-brand-logo"><BearLogoPreview /></span>
        <strong>{{ currentSite?.label || nav.find(item => item.key === active)?.label || 'OpenBear' }}</strong>
      </div>
    </div>
    <Transition name="sidebar-shade">
      <button
        v-if="sidebarOpen"
        type="button"
        class="app-sidebar-backdrop"
        tabindex="-1"
        aria-label="关闭导航"
        @click="closeSidebar"
      ></button>
    </Transition>
    <aside
      id="openbear-sidebar"
      ref="sidebar"
      @keydown.tab="cycleSidebarFocus"
      @pointerover="previewSidebarAction" @pointerleave="leaveSidebarHint" @pointerout="!$event.target.closest('button')?.contains($event.relatedTarget) && leaveSidebarHint($event)"
      @focusin="previewSidebarAction" @focusout="leaveSidebarHint" @pointerdown.capture="clearSidebarHint" @keydown.capture="sidebarHintKey" @scroll.capture="sidebarHint && clearSidebarHint()"
      class="app-sidebar shrink-0 flex bg-ob-sidebar text-ob-strong"
      :class="{'is-open': sidebarOpen, 'is-folded': !sidebarVisible, 'is-inline': sidebarInline}"
      @keydown.esc="sidebarOpen && !$event.isComposing && !$event.defaultPrevented && closeSidebar()"
      @contextmenu.self="conversationTreeRef?.openRootMenu($event)"
    >
      <div class="sidebar-rail">
        <div class="sidebar-brand-logo"><BearLogo class="bear-logo-inline" /></div>
        <SidebarDesktopNav :items="desktopNav" :active="active" :all-keys="railKeys" :layout="shortcuts" @select="selectRailPage"
          @context="(event,item) => moreMenu?.show(event,item)"
          @shelf-enter="showReferenceShelf" @shelf-leave="leaveReferenceShelf" @shelf-key="referenceNavKey" @reorder-start="closeReferenceShelf(); clearSidebarHint()" />
        <SidebarMore ref="moreMenu" :layout="shortcuts" :active="active" :sidebar-open="sidebarOpen" @select="selectRailPage"
          @open="closeReferenceShelf(); clearSidebarHint()" />
        <button v-if="!isPhone && !sidebarVisible && pendingConversations.length" class="theme-entry rail-pending" type="button"
          :title="`待处理会话 · ${pendingConversations.length}`" :aria-label="`查看待处理会话，共 ${pendingConversations.length} 个`"
          @click="pendingConversationsOpen = true"><CircleAlert :size="16" /></button>
        <div class="rail-controls">
          <NotificationCenter v-if="!desktopClient" ref="notificationCenter" :initial-push="initialPush" :navigate="navigateNotice" :activity="treeActivityStatus" @open="clearSidebarHint(); closeReferenceShelf(); closeSidebar()" />
          <button v-if="openDownloads" type="button" class="theme-entry rail-downloads" data-rail-hint="downloads"
            :aria-expanded="sidebarHint?.kind === 'downloads'" aria-haspopup="dialog"
            :class="{'has-progress': downloadRail.count}" aria-label="下载记录" :aria-description="downloadRail.description" @click="openDownloads()">
            <Check v-if="downloadRail.completed" class="rail-download-done" :size="17" aria-hidden="true" />
            <Download v-else :size="17" aria-hidden="true" />
            <span v-if="downloadRail.count > 1" class="rail-download-count" aria-hidden="true">{{ downloadRail.count > 9 ? '9+' : downloadRail.count }}</span>
            <span v-else-if="downloadRail.count" class="version-dot" aria-hidden="true"></span>
            <TransferProgress v-if="downloadRail.progress" :progress="downloadRail.progress" compact />
          </button>
          <button type="button" class="theme-entry sidebar-version" data-rail-hint="version" :data-mode="versionRail.mode"
            :aria-expanded="sidebarHint?.kind === 'version'" aria-haspopup="dialog"
            :class="{'has-progress': versionRail.progress}" aria-label="版本与更新" :aria-description="versionRail.description" @click="openVersionDialog">
            <component :is="versionIcons[versionRail.mode] || Info" :size="17" aria-hidden="true" />
            <span v-if="versionRail.mode" class="version-dot" aria-hidden="true"></span>
            <TransferProgress v-if="versionRail.progress" :progress="versionRail.progress" compact />
          </button>
          <button
            type="button"
            class="theme-entry statistics-entry"
            :class="{'is-active': active === 'statistics'}"
            title="数据统计"
            aria-label="打开数据统计"
            :aria-current="active === 'statistics' ? 'page' : undefined"
            data-testid="statistics-entry"
            @click="selectNav('statistics')"
          >
            <ChartColumn :size="16" />
          </button>
          <el-dropdown trigger="click" placement="bottom-end" @command="chooseThemeMode">
            <button
              type="button"
              class="theme-entry"
              :title="themeButtonTitle"
              :aria-label="themeButtonTitle"
              aria-haspopup="menu"
              data-testid="theme-menu-trigger"
            >
              <component :is="themeModeMeta.icon" :size="16" />
            </button>
            <template #dropdown>
              <el-dropdown-menu class="theme-mode-menu" aria-label="选择主题模式">
                <el-dropdown-item
                  v-for="item in THEME_OPTIONS"
                  :key="item.value"
                  :command="item.value"
                  :class="{'is-theme-selected': themeMode === item.value}"
                  role="menuitemradio"
                  :aria-checked="themeMode === item.value ? 'true' : 'false'"
                  :data-theme-mode="item.value"
                >
                  <el-icon :size="15"><component :is="item.icon" /></el-icon>
                  <span class="theme-menu-copy"><strong>{{ item.label }}</strong><small>{{ item.hint }}</small></span>
                  <el-icon v-if="themeMode === item.value" class="theme-menu-check" :size="14"><Check /></el-icon>
                  <span v-else class="theme-menu-check-placeholder" aria-hidden="true"></span>
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <button
            type="button"
            class="sidebar-footer-settings"
            :class="{ 'is-active': active === 'settings' }"
            :aria-current="active === 'settings' ? 'page' : undefined"
            aria-label="系统设置" title="系统与通道设置"
            @click="closeReferenceShelf(); selectNav('settings')"
          >
            <Settings :size="16" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div class="sidebar-pane" :inert="!sidebarVisible">
        <div class="sidebar-heading flex items-center gap-2">
          <strong class="min-w-0 flex-1 truncate">OpenBear</strong>
          <div class="sidebar-meta-actions flex shrink-0 items-center gap-1">
            <button type="button" class="theme-entry" title="搜索会话" aria-label="搜索会话" @click="conversationTreeRef?.showSearch()"><Search :size="17" /></button>
            <div class="sidebar-create" role="group" aria-label="新建">
              <button type="button" class="theme-entry sidebar-new-session" :title="(selectedFolderId ? `新会话 · ${conversationTreeRef?.selectedTargetLabel || '所选目录'}` : '新会话') + (newChatShortcut ? `（${newChatShortcut.label}）` : '')" aria-label="新会话" @click="startConsoleNewSession"><SquarePen :size="17" /></button>
              <el-dropdown trigger="click" placement="bottom-end">
                <button type="button" class="theme-entry sidebar-create-options" title="其他新建选项" aria-label="其他新建选项"><ChevronDown :size="14" /></button>
                <template #dropdown>
                  <el-dropdown-menu>
                    <el-dropdown-item @click="conversationTreeRef?.createFolder()">
                      <FolderPlus :size="16" class="mr-2" />
                      <span class="create-folder-label">{{ selectedFolderId ? `新建目录 · ${conversationTreeRef?.selectedTargetLabel || '所选目录'}` : '新建根级目录' }}</span>
                    </el-dropdown-item>
                    <el-dropdown-item @click="handleTreeNewConversation('')"><MessageSquareText :size="16" class="mr-2" />新建临时会话</el-dropdown-item>
                  </el-dropdown-menu>
                </template>
              </el-dropdown>
            </div>
            <button type="button" class="sidebar-close theme-entry" aria-label="关闭导航" title="关闭导航" @click="closeSidebar"><X :size="17" /></button>
          </div>
        </div>

        <div class="sidebar-conversations flex min-h-0 flex-1 flex-col" @contextmenu.self="conversationTreeRef?.openRootMenu($event)">
          <ConversationTree
            ref="conversationTreeRef"
            @open-app="openSidebarApp"
            @show-sidebar="showConversationSidebar"
            :active-conversation-uuid="activeConversationUuid"
            :draft-conversation="currentDraftConversation()"
            :auto-open-selected="active === 'console'"
            @open="handleTreeOpen"
            @activity-status="treeActivityStatus = $event"
            @show-pending="pendingConversationsOpen = true"
            @new-conversation="handleTreeNewConversation"
            @rows="handleTreeRows"
            @selected-folder="handleTreeSelectedFolder"
            @refresh-list="handleConsoleRefreshList"
            @delete-conversation="deleteConversation"
            @conversations-deleted="handleTreeConversationsDeleted"
            @folder-removed="handleTreeFolderRemoved"
            @conversation-properties="openConversationProperties"
            @view-resources="viewConversationResources"
          />
          <!-- legacy flat-list implementation retained below only as source compatibility; hidden and not mounted -->
          <div v-if="false">
          <!-- 会话头部工具栏 -->
          <div class="mb-1.5 flex items-center justify-between px-4">
            <div class="flex items-center gap-1.5 text-xs font-semibold text-ob-subtle">
              <el-icon :size="14" class="text-ob-muted"><ChatLineRound /></el-icon>
              <span>会话</span>
              <span class="text-[11px] font-normal text-ob-muted">({{ conversations.length }})</span>
            </div>
            <div class="flex items-center gap-0.5">
              <button
                type="button"
                class="session-tool-btn"
                :class="showArchivedConversations ? 'is-active' : ''"
                :aria-pressed="showArchivedConversations"
                :title="showArchivedConversations ? '隐藏已归档会话' : '显示已归档会话'"
                @click="toggleShowArchivedConversations"
              >
                <el-icon :size="14"><Box /></el-icon>
              </button>
              <button
                type="button"
                class="session-tool-btn"
                :disabled="conversationsLoading"
                title="刷新会话列表"
                @click="loadConversations"
              >
                <el-icon :size="14" :class="conversationsLoading && 'animate-spin'"><Refresh /></el-icon>
              </button>
            </div>
          </div>

          <!-- 快速搜索会话栏 -->
          <div class="px-3 mb-2">
            <div class="relative flex items-center">
              <input
                v-model="conversationSearchQuery"
                class="session-search-input"
                placeholder="搜索会话标题…"
              />
              <span class="session-search-icon" aria-hidden="true">🔍</span>
              <button
                v-if="conversationSearchQuery"
                type="button"
                class="session-search-clear"
                title="清空搜索"
                @click="conversationSearchQuery = ''"
              >×</button>
            </div>
          </div>

          <div ref="conversationListRef" class="min-h-0 flex-1 overflow-y-auto px-2 py-1 space-y-1 scrollbar-none" :class="conversationDragActive && 'select-none'">
            <div v-if="conversationsLoading && !conversations.length" class="mx-2 rounded-xl bg-ob-soft/70 p-4 text-center text-xs text-ob-muted">加载中…</div>
            <div v-else-if="!conversations.length" class="mx-2 rounded-xl bg-ob-soft/70 p-4 text-center text-xs text-ob-muted">暂无会话</div>
            <div v-else-if="conversationSearchQuery && !displayedConversations.length" class="mx-2 rounded-xl bg-ob-soft/70 p-4 text-center text-xs text-ob-muted">未找到匹配「{{ conversationSearchQuery }}」的会话</div>
            <draggable
              v-else
              v-model="conversations"
              item-key="conversationUuid"
              class="space-y-1"
              :animation="160"
              :disabled="Boolean(conversationSearchQuery) || conversationsLoading || conversationOrderSaving"
              :move="canMoveConversation"
              :filter="'.conversation-menu-trigger, .session-hover-btn'"
              :prevent-on-filter="false"
              :delay="120"
              :delay-on-touch-only="true"
              ghost-class="conversation-drag-ghost"
              v-bind="dragAutoScrollOptions"
              :scroll="conversationListRef"
              @start="handleConversationDragStart"
              @end="handleConversationDragEnd"
            >
              <template #item="{ element: row }">
                <div
                  v-show="!conversationSearchQuery || displayedConversations.some(c => c.conversationUuid === row.conversationUuid)"
                  :data-conversation-uuid="row.conversationUuid"
                  class="session-card group relative rounded-xl transition-all"
                  :class="[
                    active === 'console' && activeConversationUuid === row.conversationUuid ? 'is-active' : 'is-inactive',
                    row.pinned ? 'is-pinned' : '',
                    isRunning(row) ? 'is-running' : '',
                  ]"
                  @contextmenu="openConversationMenu($event, row)"
                >
                  <!-- 激活态左侧指示条 -->
                  <span v-if="active === 'console' && activeConversationUuid === row.conversationUuid" class="session-active-bar" aria-hidden="true"></span>

                  <button class="block w-full min-w-0 overflow-hidden px-3 py-1.5 text-left" @click="openConversation(row)">
                    <!-- 标题行 -->
                    <div class="flex min-w-0 items-center gap-1.5 leading-tight">
                      <span v-if="row.pinned" class="session-pinned-star shrink-0" title="置顶会话">
                        <el-icon :size="12"><Star fill="currentColor" /></el-icon>
                      </span>
                      <span class="min-w-0 flex-1 truncate text-xs session-card-title font-medium leading-tight" :title="conversationTitle(row)">
                        {{ conversationTitle(row) }}
                      </span>
                      <!-- 运行中指示器：呼吸绿点 + 标签 -->
                      <span v-if="isRunning(row)" class="session-running-badge shrink-0" title="正在执行任务">
                        <span class="running-ping-dot"></span>
                        <span>运行中</span>
                      </span>
                    </div>

                    <!-- 第二行信息元数据：创建时间 + 统计指标 (消息数、花费) -->
                    <div class="mt-0.5 flex min-w-0 items-center justify-between text-[10.5px] leading-tight text-ob-muted">
                      <span class="shrink-0 session-date">{{ createdTime(row) }}</span>
                      <span class="session-metrics-pill shrink-0" :title="conversationStats(row)">
                        <span class="truncate">{{ conversationStats(row) }}</span>
                        <el-icon v-if="isRunning(row)" :size="11" class="shrink-0 animate-spin text-ob-success ml-0.5" title="正在运行"><Loading /></el-icon>
                      </span>
                    </div>
                  </button>

                  <!-- 悬停快捷操作组 -->
                  <div class="session-hover-actions absolute right-1.5 top-1 flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                    <button
                      type="button"
                      class="session-hover-btn"
                      :title="row.pinned ? '取消置顶' : '置顶会话'"
                      @click.stop="togglePinConversation(row)"
                    >
                      <el-icon :size="12"><Star :fill="row.pinned ? 'currentColor' : 'none'" /></el-icon>
                    </button>
                    <button
                      type="button"
                      class="session-hover-btn conversation-menu-trigger"
                      title="会话菜单"
                      @click.stop="openConversationMenu($event, row)"
                    >
                      <el-icon :size="13"><MoreFilled /></el-icon>
                    </button>
                  </div>
                </div>
              </template>
            </draggable>
          </div>
          </div>
        </div>
        <MobileSidebarResources :items="listedNav.filter(item => !item.headerOnly && item.key !== 'innerApps')" :active="active" :sidebar-open="sidebarOpen" @select="closeReferenceShelf(); selectNav($event)">
          <template #footer>
            <div class="sidebar-mobile-status"><span class="status-indicator-dot"></span>{{ linkState === 'online' ? channelStatsText : connectionTitle }}</div>
          </template>
        </MobileSidebarResources>
      </div>
    </aside>
    <el-tooltip v-if="sidebarHint" ref="sidebarTooltip" :visible="true" :virtual-ref="sidebarHint.reference || sidebarHint.anchor" virtual-triggering
      :popper-class="railHint ? 'rail-status-popper' : ''" :placement="sidebarHint.anchor.closest('.sidebar-rail') ? 'right' : 'bottom'"
      :show-arrow="false" :enterable="!!railHint" :role="railHint ? 'dialog' : 'tooltip'" :aria-label="railHint?.status" :offset="9">
      <template #content>
        <div v-if="railHint" ref="railHintContent" class="rail-status-hint" :class="{'has-progress': railHint.progress}" :data-kind="sidebarHint.kind"
          @pointerenter="keepSidebarHint" @pointerleave="leaveSidebarHint" @focusin="keepSidebarHint" @focusout="leaveSidebarHint" @keydown="railHintKey">
          <div v-if="railHint.action" class="rail-status-title"><strong>{{ railHint.status }}</strong><kbd v-if="railHint.key">{{ railHint.key }}</kbd></div>
          <TransferProgress v-if="railHint.progress" :progress="railHint.progress" :label="railHint.status" />
          <span v-for="line in railHint.versions" :key="line.label" class="rail-status-version">
            <span v-if="line.label">{{ line.label }}</span>
            <template v-if="line.from"><span>{{ line.from }}</span><ArrowRight class="ob-action-icon" aria-hidden="true" /><span class="sr-only">到</span></template>
            <span :class="{'rail-status-target': line.from}">{{ line.to }}</span>
          </span>
          <div :class="railHint.action ? 'rail-status-actions' : 'rail-status-shortcut'">
            <button type="button" class="rail-status-action" @click="openRailAction">
              <template v-if="railHint.action">{{ railHint.action }}<ArrowRight class="ob-action-icon" aria-hidden="true" /></template>
              <template v-else><strong>{{ railHint.status }}</strong><kbd v-if="railHint.key">{{ railHint.key }}</kbd></template>
            </button>
            <template v-if="sidebarHint.kind === 'version' && clientUpdateAction">
              <button v-if="preferClientUpdate" type="button" @click="openControllerVersion">{{ versionInfo?.updateAvailable ? '主控更新' : '主控版本' }}</button>
              <button v-else type="button" @click="openClientVersion">客户端版本</button>
            </template>
          </div>
        </div>
        <template v-else>{{ sidebarHint.text }}</template>
      </template>
    </el-tooltip>
    <ReferencePicker :open="referenceShelf.open" :anchor="referenceShelf.anchor" :kind="referenceShelf.kind" :current-conversation="activeConversationUuid" placement="right-start" searchable allow-drag @select="insertShelfReference" @close="closeReferenceShelf" @enter="keepReferenceShelf" @leave="leaveReferenceShelf"/>
    <ReferenceInspector :current-conversation="activeConversationUuid"/>
    <ArtifactPreview :navigation-key="`${active}:${activeConversationUuid}`"/>

    <Teleport v-if="false" to="body">
      <div
        v-if="conversationMenu.open"
        class="conversation-menu-backdrop"
        @contextmenu.prevent="closeConversationMenu"
      >
        <div
          class="conversation-context-menu"
          :style="{ left: `${conversationMenu.x}px`, top: `${conversationMenu.y}px` }"
          role="menu"
          @click.stop
          @contextmenu.prevent
        >
          <button
            class="context-menu-item"
            :disabled="isLocalConversation(conversationMenu.row)"
            role="menuitem"
            @click="runConversationMenuAction('rename')"
          >
            <el-icon><EditPen /></el-icon>
            <span>重命名</span>
            <span class="context-menu-shortcut">⌘R</span>
          </button>
          <button
            class="context-menu-item"
            :disabled="isLocalConversation(conversationMenu.row) || isRunning(conversationMenu.row)"
            role="menuitem"
            @click="runConversationMenuAction('duplicate')"
          >
            <el-icon><DocumentCopy /></el-icon>
            <span>复制会话</span>
            <span class="context-menu-shortcut">⌘D</span>
          </button>
          <button
            class="context-menu-item"
            :disabled="isLocalConversation(conversationMenu.row)"
            role="menuitem"
            @click="runConversationMenuAction('pin')"
          >
            <el-icon><Star :fill="conversationMenu.row?.pinned ? 'none' : 'currentColor'" /></el-icon>
            <span>{{ conversationMenu.row?.pinned ? '取消置顶' : '置顶' }}</span>
          </button>
          <button
            class="context-menu-item"
            :disabled="isLocalConversation(conversationMenu.row)"
            role="menuitem"
            @click="runConversationMenuAction('archive')"
          >
            <el-icon><component :is="conversationMenu.row?.archived ? RefreshLeft : Box" /></el-icon>
            <span>{{ conversationMenu.row?.archived ? '取消归档' : '归档' }}</span>
          </button>
          <div class="context-menu-separator"></div>
          <button
            class="context-menu-item danger"
            :disabled="isRunning(conversationMenu.row)"
            role="menuitem"
            @click="runConversationMenuAction('delete')"
          >
            <el-icon><Delete /></el-icon>
            <span>删除</span>
            <span class="context-menu-shortcut">⌫</span>
          </button>
        </div>
      </div>
    </Teleport>

    <main class="app-main flex-1 min-w-0 flex flex-col bg-macbg text-mactext" :class="{'has-mobile-pending': pendingConversations.length > 0 || frontendRefreshRequired}">
      <PendingConversations v-model:open="pendingConversationsOpen" :items="pendingConversations" :active-conversation-uuid="activeConversationUuid" @open-conversation="openPendingConversation" />
      <FrontendRefreshBanner v-if="frontendRefreshRequired" :failed="frontendResourceFailed" :desktop="desktopClient"
        :busy="refreshChecking" @refresh="requestFrontendRefresh" />
      <!-- Enclose every page: a KeepAlive inside one v-if branch would itself unmount, with its cache, on a visit to a conversation. -->
      <KeepAlive :include="['ServersPage']">
      <ConsoleView
        v-if="active === 'console'"
        ref="consoleViewRef"
        :conversation-uuid="activeConversationUuid"
        :canonical-title="activeConversationTitle"
        :title-menu="conversationTreeRef?.titleMenu"
        :conversation-path="activeConversationPath"
        :navigation-obscured="sidebarOpen || pendingConversationsOpen"
        :folder-id="isLocalConversation(activeConversationUuid) ? draftFolderId : selectedFolderId"
        :track-app-draft="hasAppWindows(host) ? trackAppDraft : null"
        @conversation-created="handleConsoleConversationCreated"
        @conversations-refresh="handleConsoleRefreshList"
      >
        <template #mobile-navigation>
          <button
            type="button"
            class="mobile-sidebar-toggle"
            :aria-expanded="sidebarVisible"
            aria-controls="openbear-sidebar"
            :aria-label="isPhone ? '打开导航' : sidebarVisible ? '收起会话列表' : '展开会话列表'"
            :title="isPhone ? '打开导航' : sidebarVisible ? '收起会话列表' : '展开会话列表'"
            @click="toggleConversationList"
          ><template v-if="isPhone"><span></span><span></span><span></span></template><PanelLeft v-else :size="18" /></button>
        </template>
      </ConsoleView>
      <MemoryView v-else-if="active === 'memory'" :active-type="memoryType" @type-changed="handleMemoryTypeChanged" @mobile-header-ready="pageHeaderReady = $event">
        <template #mobile-navigation>
          <button
            type="button"
            class="mobile-sidebar-toggle"
            :aria-expanded="sidebarVisible"
            aria-controls="openbear-sidebar"
            :aria-label="isPhone ? '打开导航' : sidebarVisible ? '收起会话列表' : '展开会话列表'"
            :title="isPhone ? '打开导航' : sidebarVisible ? '收起会话列表' : '展开会话列表'"
            @click="toggleConversationList"
          ><template v-if="isPhone"><span></span><span></span><span></span></template><PanelLeft v-else :size="18" /></button>
        </template>
      </MemoryView>
      <FeatureDisabledView
        v-else-if="activeFeatureState !== 'on'"
        :feature="active"
        :pending="activeFeatureState === 'pending'"
        @open-settings="openFeatureSettings"
        @mobile-header-ready="pageHeaderReady = $event"
      >
        <template #mobile-navigation>
          <button
            type="button"
            class="mobile-sidebar-toggle"
            :aria-expanded="sidebarVisible"
            aria-controls="openbear-sidebar"
            :aria-label="isPhone ? '打开导航' : sidebarVisible ? '收起会话列表' : '展开会话列表'"
            :title="isPhone ? '打开导航' : sidebarVisible ? '收起会话列表' : '展开会话列表'"
            @click="toggleConversationList"
          ><template v-if="isPhone"><span></span><span></span><span></span></template><PanelLeft v-else :size="18" /></button>
        </template>
      </FeatureDisabledView>
      <component
        v-else-if="!showingDesktop && !currentSite"
        :is="activeView"
        :section="settingsSection"
        :navigation-obscured="sidebarOpen || pendingConversationsOpen"
        :folder-id="active === 'cron' ? cronFolderId : undefined"
        @ask-from-library="askFromLibrary"
        @cron-leave-guard="cronLeaveGuard = $event"
        @folder-changed="handleCronFolderChanged"
        @open-conversation="openCronConversation"
        @open-folder="openConversationFolder"
        @section-changed="handleSettingsSectionChanged"
        @open-webhook-properties="openWebhookProperties"
        @mobile-header-ready="pageHeaderReady = $event"
      >
        <template #mobile-navigation>
          <button
            v-if="['settings', 'secrets', 'docs', 'notes', 'innerApps', 'cron', 'skills', 'mcp', 'instances', 'servers'].includes(active)"
            type="button"
            class="mobile-sidebar-toggle"
            :aria-expanded="sidebarVisible"
            aria-controls="openbear-sidebar"
            :aria-label="isPhone ? '打开导航' : sidebarVisible ? '收起会话列表' : '展开会话列表'"
            :title="isPhone ? '打开导航' : sidebarVisible ? '收起会话列表' : '展开会话列表'"
            @click="toggleConversationList"
          ><template v-if="isPhone"><span></span><span></span><span></span></template><PanelLeft v-else :size="18" /></button>
        </template>
      </component>
      </KeepAlive>
      <SidebarSites v-if="shortcuts.sites.length && !host.sites?.open" ref="siteViews" :sites="shortcuts.sites" :active="active" @close="selectNav('console')"/>
    </main>
    <AssistantDock :page="active" :composer-height="desktopClient && active === 'console' ? consoleViewRef?.composerHeight : 0"
                   :overview-width="active === 'console' ? consoleViewRef?.overviewWidth : 0" :class="{ 'behind-navigation': sidebarOpen }" />

    <ConversationPropertiesDialog ref="conversationPropertiesRef" v-model="conversationPropertiesOpen" :conversation="conversationPropertiesRow" :initial-tab="conversationPropertiesTab" @persist="persistPropertyConversation" />
    <NoteCaptureDialog />

    <el-dialog
      v-model="versionDialogOpen"
      width="720px"
      top="8vh"
      append-to-body
      class="version-dialog mobile-viewport-dialog"
      :show-close="true"
    >
      <template #header>
        <div class="version-dialog-head">
          <div>
            <div class="version-dialog-kicker">OpenBear · {{ connectionTitle }}</div>
            <h2 class="version-dialog-title">版本与更新</h2>
          </div>
          <span v-if="versionInfo?.updateAvailable" class="version-chip is-update">{{ desktopClient ? '主控有更新' : '有可用更新' }}</span>
          <span v-else-if="versionInfo && linkState === 'online'" class="version-chip">{{ desktopClient ? '主控已是最新' : '已是最新' }}</span>
        </div>
      </template>
      <div class="version-dialog-body">
        <section v-if="clientVersion" class="version-client" :data-mode="clientHint.mode" aria-label="本机客户端">
          <div>
            <strong>本机客户端 <span>v{{ clientVersion }}</span></strong>
            <div v-if="clientHint.text" role="status">{{ clientHint.text }}</div>
          </div>
          <button v-if="clientUpdateAction" class="version-btn" type="button" @click="openClientVersion">
            {{ clientHint.action || '关于与更新' }}<ArrowRight :size="15" aria-hidden="true" />
          </button>
          <TransferProgress v-if="clientHint.progress" :progress="clientHint.progress" label="客户端更新进度" />
        </section>
        <div class="version-hero" :class="{'is-current': !versionInfo?.updateAvailable}">
          <div class="version-hero-item">
            <span>{{ desktopClient ? '当前主控' : '当前版本' }}</span>
            <strong>v{{ versionInfo?.version || appVersion || "…" }}</strong>
          </div>
          <div v-if="versionInfo?.updateAvailable" class="version-hero-arrow" aria-hidden="true"><ArrowRight :size="18" /></div>
          <div v-if="versionInfo?.updateAvailable" class="version-hero-item">
            <span>{{ desktopClient ? '最新主控' : '最新发行版' }}</span>
            <strong>v{{ versionInfo?.latest?.version || versionInfo?.version || appVersion || "…" }}</strong>
          </div>
        </div>
        <div class="version-meta">
          <span v-if="versionInfo?.latest?.publishedAt">发布于 {{ formatPublishedAt(versionInfo.latest.publishedAt) }}</span>
          <span v-if="updateEffectLabel">{{ updateEffectLabel }}，现场以本机文件对比为准</span>
          <a v-if="versionInfo?.latest?.htmlUrl" :href="versionInfo.latest.htmlUrl" target="_blank" rel="noreferrer">在 GitHub 查看</a>
        </div>
        <ClientInstallers v-if="versionDialogOpen && !desktopClient && authMode === 'controller'"/>
        <div v-if="['managed', 'gateway'].includes(authMode)" class="version-callout">此受管实例不能自行升级或重启，请在主控实例的维护会话中操作容器，保留 /workspace 数据卷。</div>
        <div v-if="authMode === 'controller' && versionInfo?.dirtyWorktree" class="version-callout is-warn">
          当前是带未提交改动的 git 工作区，继续更新会用发行包覆盖这些文件。
        </div>
        <div v-if="versionInfo?.lastResult && !versionInfo.lastResult.acked" class="version-callout">
          上次结果：{{ versionInfo.lastResult.message }}
        </div>
        <section class="version-notes">
          <div class="version-notes-head">{{ desktopClient ? '主控更新说明' : '更新说明' }}</div>
          <div v-if="releaseNotes" class="version-notes-md">
            <ConsoleMarkdown :text="releaseNotes" />
          </div>
          <div v-else class="version-notes-empty">
            {{ versionInfo?.latest ? "这份发行版没有说明。" : "暂无发行说明。" }}
          </div>
        </section>
      </div>
      <template #footer>
        <div class="version-dialog-foot">
          <button type="button" class="version-btn" @click="versionDialogOpen = false">关闭</button>
          <button
            v-if="authMode === 'controller' && versionInfo?.updateAvailable"
            type="button"
            class="version-btn is-primary"
            :disabled="versionBusy || versionUpdating"
            @click="startSystemUpdate"
          >
            {{ versionBusy || versionUpdating ? "更新中…" : (desktopClient ? "更新主控到 v" : "更新到 v") + (versionInfo.latest?.version || "") }}
          </button>
        </div>
      </template>
    </el-dialog>
  </div>
</template>



<style scoped>
.app-shell {
  --rail-width: 60px;
  --pane-width: 256px;
  --connection-color: var(--ob-warning);
  --sidebar-ease: var(--ob-shift) var(--ob-ease-space);
  background: var(--ob-chat-sidebar);
}
.app-shell[data-link="online"] { --connection-color: var(--ob-success); }
.app-shell:is([data-link="offline"], [data-link="expired"]) { --connection-color: var(--ob-danger); }
.app-sidebar { position: relative; background: var(--ob-chat-sidebar); color: var(--ob-chat-text); }
.sidebar-rail {
  position: relative;
  z-index: 1;
  display: flex;
  flex: 0 0 var(--rail-width);
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 10px 0 8px;
  background: var(--ob-rail);
  border-right: 1px solid var(--ob-rail-divider);
  color: var(--ob-rail-text);
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: none;
}
.sidebar-brand-logo { flex: none; width: 28px; height: 28px; margin: 12px 0 10px; user-select: none; }
.sidebar-brand-logo img { pointer-events: none; }
.rail-controls { margin-top: auto; display: flex; flex: none; flex-direction: column; align-items: center; gap: 6px; }
.sidebar-rail :is(button.theme-entry, button.sidebar-footer-settings) {
  display: grid;
  place-items: center;
  flex: none;
  width: 36px;
  height: 36px;
  padding: 0;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: inherit;
  transition: color var(--ob-feedback), background-color var(--ob-feedback), box-shadow var(--ob-feedback), scale var(--ob-press);
}
@media (prefers-reduced-motion: no-preference) {
  .sidebar-rail button:not(:disabled):active { scale: .925; }
  .sidebar-rail button svg { transition: translate var(--ob-reveal) var(--ob-ease-out); }
  @media (hover: hover) { .sidebar-rail button:hover svg { translate: 0 -1px; } }
  .sidebar-shade-enter-active { transition: opacity var(--ob-reveal) ease; }
  .sidebar-shade-leave-active { transition: opacity var(--ob-fold) ease; pointer-events: none; }
  .sidebar-shade-enter-from, .sidebar-shade-leave-to { opacity: 0; }
}
.mobile-sidebar-toggle svg { stroke-width: 1.65; }
.sidebar-rail button:is(:hover, :focus-visible, [aria-expanded="true"]:where([data-rail-hint])) { background: var(--ob-chat-hover); color: var(--ob-chat-text); }
.sidebar-rail .rail-more.is-active, .sidebar-rail button[aria-current="page"] {
  background: var(--ob-chat-panel);
  color: var(--ob-chat-text);
  box-shadow: var(--ob-shadow-panel), 0 0 0 1px var(--ob-border);
}
.sidebar-pane {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  background: var(--ob-chat-sidebar);
  --sidebar-pane-padding: 12px;
  padding: 0 var(--sidebar-pane-padding);
}
.sidebar-heading { flex: none; height: 56px; padding-left: 10px; }
.sidebar-heading strong { font-size: 16px; font-weight: 600; letter-spacing: -.5px; }
.sidebar-heading .theme-entry { width: 32px; height: 32px; }
.theme-entry.sidebar-close { display: none; }
.create-folder-label { max-width: min(280px, calc(100vw - 96px)); white-space: normal; overflow-wrap: anywhere; }
.sidebar-create { display: flex; align-items: center; border-radius: 8px; }
.sidebar-create:is(:hover, :focus-within) { background: var(--ob-chat-hover); }
.sidebar-heading .sidebar-create-options { width: 21px; }
.sidebar-meta-actions svg, .sidebar-rail svg { stroke-width: 1.7; }
.sidebar-rail button.theme-entry.rail-pending { color: var(--ob-warning); }
.rail-controls [data-rail-hint] { position: relative; }
.rail-controls [data-rail-hint] > * { pointer-events: none; }
.rail-controls [data-rail-hint]:focus-visible { outline: 2px solid var(--ob-chat-subtle); box-shadow: none; }
/* Keep the number's outer edge part of the download button, even in the compact rail. */
.rail-downloads::after { content: ''; position: absolute; inset: 0 -6px 0 auto; width: 6px; }
.sidebar-rail button.sidebar-version[data-mode] { color: var(--ob-blue); }
.sidebar-rail button.sidebar-version[data-mode="restart"] { color: var(--ob-warning); }
.sidebar-rail button.sidebar-version[data-mode="error"] { color: var(--ob-danger); }
.rail-controls .has-progress svg { margin-bottom: 3px; }
.rail-controls .version-dot {
  position: absolute; top: calc(50% - 15px); left: calc(50% + 9px);
  width: 6px; height: 6px; border-radius: 50%; background: currentColor;
}
.rail-downloads, .rail-status-hint[data-kind="downloads"] { --transfer-accent: var(--ob-success); }
.rail-downloads .version-dot, .rail-downloads .rail-download-done { color: var(--transfer-accent); }
.rail-download-count {
  position: absolute; top: max(0px, 50% - 17px); left: calc(50% + 9px);
  min-width: 14px; padding-inline: 1.5px; border-radius: 8px;
  background: var(--transfer-accent); color: var(--ob-text-inverse);
  font-size: 10px; line-height: 14px; font-weight: var(--ob-weight-title); font-variant-numeric: tabular-nums;
}
@keyframes rail-transfer-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: no-preference) {
  .sidebar-version.has-progress svg { animation: rail-transfer-spin 1.2s linear infinite; }
}
.rail-status-hint {
  display: grid; gap: 4px; width: max-content; min-width: 160px; max-width: min(304px, 100vw - 76px); overflow-wrap: anywhere;
  padding: 10px 12px 4px;
  color: var(--ob-text-subtle); font-size: var(--ob-size-caption); line-height: var(--ob-line-caption);
}
.rail-status-hint.has-progress { min-width: 216px; gap: 6px; }
.rail-status-title, .rail-status-actions { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.rail-status-hint strong { color: var(--ob-text); font-size: var(--ob-size-control); font-weight: var(--ob-weight-title); line-height: var(--ob-line-control); }
.rail-status-version { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; font-variant-numeric: tabular-nums; }
.rail-status-target { color: var(--ob-text); font-weight: var(--ob-weight-medium); }
.rail-status-hint kbd { font: inherit; }
.rail-status-actions { margin: 3px -6px 0; padding-top: 4px; border-top: 1px solid var(--ob-border); }
.rail-status-hint button {
  display: inline-flex; align-items: center; gap: 5px; min-height: 32px; padding: 0 6px;
  font: inherit; font-weight: var(--ob-weight-medium); color: inherit; background: transparent;
  border: 0; border-radius: 6px; cursor: pointer;
}
.rail-status-actions .rail-status-action { color: var(--ob-blue); }
.rail-status-action:only-child { width: 100%; justify-content: space-between; }
.rail-status-shortcut { margin: -6px -6px 0; }
.rail-status-shortcut button { gap: 16px; }
.rail-status-hint button:is(:hover, :focus-visible) { background: var(--ob-hover); }
.rail-status-hint button:focus-visible { outline: 2px solid var(--ob-blue); outline-offset: -2px; }
.sidebar-mobile-status { display: flex; align-items: center; gap: 5px; padding-inline: 6px; color: var(--ob-chat-muted); font-size: 12px; }
.sidebar-mobile-status .status-indicator-dot { width: 6px; height: 6px; background: var(--connection-color); }
.app-shell:not([data-link="online"]) .sidebar-mobile-status { color: var(--ob-text); }
@media (min-width: 761px) {
  .app-sidebar { width: var(--rail-width); transition: width var(--sidebar-ease); }
  .app-sidebar.is-folded ~ .app-main,
  .app-sidebar:not(.is-inline) ~ .app-main { margin-left: 8px; }
  .sidebar-heading .theme-entry { border-radius: 8px; }
  .sidebar-pane { padding-block: 8px; padding-inline-end: 0; }
  .sidebar-heading,
  .sidebar-conversations :deep(:is(.tree-toolbar, .sidebar-activity, .tree-search, .selection-bar, .app-search, .app-sidebar-list > footer)) {
    margin-inline-end: var(--sidebar-pane-padding);
  }
  .sidebar-conversations :deep(:is(.tree-list, .app-scroll)) {
    padding-inline-end: var(--sidebar-pane-padding);
  }
  .app-sidebar.is-inline:not(.is-folded) { width: calc(var(--rail-width) + var(--pane-width)); }
  .sidebar-pane {
    position: absolute;
    inset: 0 auto 0 var(--rail-width);
    width: var(--pane-width);
    transition: transform var(--sidebar-ease), opacity var(--ob-reveal) ease, visibility 0s;
  }
  .app-sidebar.is-folded .sidebar-pane {
    pointer-events: none;
    opacity: 0;
    transform: translateX(-100%);
    visibility: hidden;
    transition-delay: 0s, 0s, var(--ob-shift);
  }
  .app-sidebar:not(.is-inline).is-open { z-index: 100; }
  .app-sidebar:not(.is-inline) .sidebar-pane { box-shadow: var(--ob-shadow-popover); border-right: 1px solid var(--ob-border); }
  .app-sidebar:not(.is-inline) .sidebar-close { display: grid; }
  .app-shell > .app-sidebar-backdrop { position: absolute; z-index: 90; inset: 0; display: block; background: var(--ob-hover); }
  .app-main {
    position: relative;
    margin: 8px 8px 8px 0;
    transition: margin-left var(--sidebar-ease);
    border: 1px solid var(--ob-chat-line);
    border-radius: 16px;
    background: var(--ob-chat-panel);
    box-shadow: var(--ob-shadow-panel);
    overflow: hidden;
  }
  .mobile-sidebar-toggle {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    flex: none;
    border-radius: 8px;
    color: var(--ob-chat-subtle);
    transition: background-color .15s ease, color .15s ease;
  }
  .mobile-sidebar-toggle:is(:hover,:focus-visible) { color: var(--ob-chat-text); background: var(--ob-chat-hover); }
}
@media (min-width:761px) and (max-height:660px) {
  html.obd .app-sidebar .sidebar-rail :deep(.sidebar-desktop-nav) {
    flex:0 1 auto; min-height:38px; width:100%; overflow-y:auto; overscroll-behavior:contain; scrollbar-width:none;
    gap:0; padding-block:2px;
  }
  html.obd .app-sidebar .sidebar-rail .sidebar-brand-logo { margin-block:4px 6px; }
}
@media (min-width: 761px) and (max-height: 660px) {
  .sidebar-rail, .rail-controls { gap: 2px; }
  .sidebar-rail { padding-block: 6px; }
  .sidebar-rail .sidebar-brand-logo { margin: 16px 0 10px; }
  .sidebar-rail :is(button.theme-entry, button.sidebar-footer-settings) { height: 32px; }
}
@media (min-width: 761px) and (max-width: 980px) {
  .app-shell { --rail-width: 52px; --pane-width: 230px; }
}

.theme-entry {
  display: grid;
  width: 26px;
  height: 26px;
  flex: 0 0 auto;
  place-items: center;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--ob-chat-subtle);
  box-shadow: none;
  cursor: pointer;
  transition: border-color .14s ease, background .14s ease, color .14s ease;
}
.theme-entry:hover,
.theme-entry:focus-visible {
  border-color: var(--ob-border-strong);
  background: var(--ob-surface);
  color: var(--ob-text);
  outline: none;
}
.theme-entry:focus-visible {
  box-shadow: 0 0 0 3px var(--ob-focus);
}
.statistics-entry.is-active {
  border-color: var(--ob-focus);
  background: var(--ob-selected);
  color: var(--ob-blue);
}
.conversation-drag-ghost {
  opacity: .45;
}

.conversation-menu-backdrop {
  position: fixed;
  inset: 0;
  z-index: 3200;
  background: transparent;
}

.conversation-context-menu {
  position: fixed;
  width: 218px;
  padding: 6px;
  border: 1px solid var(--ob-border-strong);
  border-radius: 12px;
  background:
    rgb(var(--ob-surface-raised-rgb) / .95);
  color: var(--ob-text);
  box-shadow:
    0 28px 70px rgb(var(--ob-shadow-rgb) / .24),
    0 8px 22px rgb(var(--ob-shadow-rgb) / .12),
    var(--ob-shadow-inset);
  backdrop-filter: blur(22px) saturate(1.55);
  -webkit-backdrop-filter: blur(22px) saturate(1.55);
  transform-origin: top left;
  animation: mac-context-in .11s cubic-bezier(.2,.8,.2,1);
}

.context-menu-item {
  display: grid;
  grid-template-columns: 20px 1fr auto;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 34px;
  padding: 6px 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--ob-text);
  font-size: 14px;
  line-height: 1.25;
  text-align: left;
  outline: none;
}

.context-menu-item :deep(.el-icon) {
  color: var(--ob-text-subtle);
  font-size: 15px;
}

.context-menu-item:hover:not(:disabled),
.context-menu-item:focus-visible:not(:disabled) {
  background: var(--ob-blue);
  color: var(--ob-text-inverse);
}

.context-menu-item:hover:not(:disabled) :deep(.el-icon),
.context-menu-item:focus-visible:not(:disabled) :deep(.el-icon),
.context-menu-item:hover:not(:disabled) .context-menu-shortcut,
.context-menu-item:focus-visible:not(:disabled) .context-menu-shortcut {
  color: rgb(var(--ob-text-inverse-rgb) / .84);
}

.context-menu-item.danger:hover:not(:disabled),
.context-menu-item.danger:focus-visible:not(:disabled) {
  background: var(--ob-danger);
}

.context-menu-item:disabled {
  color: var(--ob-text-disabled);
  cursor: default;
}

.context-menu-item:disabled :deep(.el-icon),
.context-menu-item:disabled .context-menu-shortcut {
  color: var(--ob-text-disabled);
}

.context-menu-shortcut {
  color: var(--ob-text-subtle);
  font-size: 13px;
  letter-spacing: .01em;
}

.context-menu-separator {
  height: 1px;
  margin: 5px 6px;
  background: var(--ob-border);
}

@keyframes mac-context-in {
  from {
    opacity: 0;
    transform: scale(.965) translateY(-2px);
  }
  to {
    opacity: 1;
    transform: scale(1) translateY(0);
  }
}

.behind-navigation :deep(.assistant-ball) { visibility: hidden; }
.mobile-app-bar,
.app-sidebar-backdrop {
  display: none;
}

@media (max-width: 760px) {
  .app-shell {
    position: relative;
    width: 100%;
    min-width: 0;
    overflow: hidden;
  }

  .mobile-app-bar {
    position: absolute;
    z-index: 80;
    top: 0;
    right: 0;
    left: 0;
    display: flex;
    height: calc(48px + env(safe-area-inset-top, 0px));
    align-items: center;
    gap: 10px;
    border-bottom: 1px solid var(--ob-border);
    background: rgb(var(--ob-header-rgb) / .92);
    padding: env(safe-area-inset-top, 0px) max(12px, env(safe-area-inset-right, 0px)) 0 max(12px, env(safe-area-inset-left, 0px));
    box-shadow: 0 1px 8px rgb(var(--ob-shadow-rgb) / .04);
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
  }

  .mobile-sidebar-toggle {
    display: grid;
    width: 44px;
    height: 44px;
    flex: 0 0 auto;
    place-content: center;
    gap: 4px;
    border: 1px solid var(--ob-border);
    border-radius: 11px;
    background: var(--ob-surface);
    color: var(--ob-text);
    box-shadow: 0 4px 14px var(--ob-border);
  }

  .mobile-sidebar-toggle span {
    width: 14px;
    height: 1.5px;
    border-radius: 999px;
    background: currentColor;
  }

  .mobile-app-brand {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: 7px;
    color: var(--ob-text);
    font-size: 13px;
  }

  .mobile-brand-logo {
    display: grid;
    width: 25px;
    height: 25px;
    place-items: center;
    border-radius: 8px;
    background: transparent;
    padding: 4px;
  }

  .app-main {
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    padding-top: calc(48px + env(safe-area-inset-top, 0px));
  }

  /* Mounted combined headers own navigation; lazy loading keeps the app bar. */
  .app-shell.is-console .mobile-app-bar,
  .app-shell.is-settings .mobile-app-bar,
  .app-shell.is-admin .mobile-app-bar { display: none; }
  .app-shell.is-console .app-main,
  .app-shell.is-settings .app-main,
  .app-shell.is-admin .app-main { padding-top: 0; }
  .app-shell.is-console .mobile-sidebar-toggle,
  .app-shell.is-settings .mobile-sidebar-toggle,
  .app-shell.is-admin .mobile-sidebar-toggle {
    border: 0;
    background: transparent;
    box-shadow: none;
  }

  .app-sidebar {
    position: absolute;
    z-index: 100;
    inset: 0 auto 0 0;
    --rail-width: 56px;
    width: min(360px, 94vw);
    max-width: calc(100vw - 20px);
    visibility: hidden;
    pointer-events: none;
    transform: translateX(-102%);
    box-shadow: 18px 0 52px rgb(var(--ob-shadow-rgb) / .18);
    transition: transform var(--ob-reveal) var(--ob-ease-out), visibility 0s linear var(--ob-reveal);
  }

  .sidebar-rail, .app-sidebar .sidebar-pane {
    padding-top: calc(8px + env(safe-area-inset-top, 0px));
    padding-bottom: calc(8px + env(safe-area-inset-bottom, 0px));
  }
  .sidebar-rail { gap: 2px; }
  .sidebar-meta-actions { gap: 0; }
  .sidebar-rail .sidebar-brand-logo { margin: 8px 0 8px; }
  .sidebar-rail :is(button.theme-entry, button.sidebar-footer-settings) { width: 44px; height: 44px; }
  .app-sidebar .sidebar-heading { flex: 0 0 44px; height: 44px; padding: 0 0 0 6px; gap: 0; }
  .app-sidebar .sidebar-pane { padding-inline: 10px; container: sidebar / size; }
  .app-sidebar .sidebar-new-session { flex: 0 0 44px; height: 44px; }
  .sidebar-heading .sidebar-create .sidebar-create-options { width: 32px; }
  .app-sidebar .theme-entry { width: 44px; height: 44px; border: 0; background: transparent; box-shadow: none; }
  .app-sidebar .sidebar-close { display: grid; }
  @media (max-width: 359px) {
    .app-sidebar .sidebar-heading { padding-left: 2px; }
    .app-sidebar .sidebar-heading strong { font-size: 14px; }
    .app-sidebar .sidebar-meta-actions > .theme-entry { width: 38px; }
    .sidebar-heading .sidebar-create .sidebar-create-options { width: 30px; }
  }

  @container sidebar (max-height: 460px) {
    .sidebar-pane:has(.is-searching) :deep(.mobile-sidebar-resources) { display: none; }
  }

  .app-sidebar.is-open {
    visibility: visible;
    pointer-events: auto;
    transform: translateX(0);
    transition-delay: 0s;
  }

  .app-sidebar-backdrop {
    position: absolute;
    z-index: 90;
    inset: 0;
    display: block;
    border: 0;
    background: var(--ob-mask);
    padding: 0;
    backdrop-filter: blur(2px);
    -webkit-backdrop-filter: blur(2px);
  }
}

@media (prefers-reduced-motion: reduce) {
  .app-main, .app-sidebar, .app-sidebar.is-folded .sidebar-pane, .sidebar-pane, .sidebar-rail button, .mobile-sidebar-toggle { transition: none; }
}

/* === 会话快速搜索栏 === */
.session-search-input {
  width: 100%;
  height: 28px;
  padding: 0 24px 0 26px;
  font-size: 11.5px;
  background: var(--ob-surface-soft);
  border: 1px solid transparent;
  border-radius: 8px;
  color: var(--ob-text);
  outline: none;
  transition: all 0.15s ease;
}
.session-search-input:focus {
  background: var(--ob-surface);
  border-color: var(--ob-border-strong);
  box-shadow: 0 1px 3px rgb(var(--ob-shadow-rgb) / .04), 0 0 0 2px var(--ob-focus);
}
.session-search-icon {
  position: absolute;
  left: 8px;
  font-size: 11px;
  color: var(--ob-text-muted);
  pointer-events: none;
}
.session-search-clear {
  position: absolute;
  right: 6px;
  display: grid;
  place-items: center;
  width: 16px;
  height: 16px;
  border: 0;
  background: transparent;
  color: var(--ob-text-muted);
  font-size: 12px;
  border-radius: 4px;
  cursor: pointer;
}
.session-search-clear:hover {
  color: var(--ob-text);
  background: var(--ob-hover);
}

/* === 会话卡片 === */
.session-card {
  position: relative;
  border: 1px solid transparent;
  transition: background-color 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
}
.session-card.is-inactive:hover {
  background: var(--ob-hover);
}
.session-card.is-active {
  background: var(--ob-surface);
  border-color: var(--ob-hover);
  box-shadow: 0 1px 3px rgb(var(--ob-shadow-rgb) / .04), 0 1px 2px rgb(var(--ob-shadow-rgb) / .02);
}
.session-card.is-active .session-card-title {
  color: var(--ob-text-strong);
  font-weight: 600;
}
.session-card.is-inactive .session-card-title {
  color: var(--ob-text);
}
.session-active-bar {
  position: absolute;
  left: 0;
  top: 5px;
  bottom: 5px;
  width: 3px;
  border-radius: 999px;
  background: var(--ob-text-strong);
}
.session-pinned-star {
  color: var(--ob-warning);
}
.session-card.is-running {
  background: var(--ob-success-soft);
  border-color: var(--ob-success);
}
.session-running-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 16px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--ob-success-soft);
  color: var(--ob-success);
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1;
}
.running-ping-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--ob-success);
}
.session-metrics-pill {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  font-size: 10.5px;
  color: var(--ob-text-subtle);
  font-variant-numeric: tabular-nums;
}
.session-tool-btn {
  display: grid;
  width: 26px;
  height: 26px;
  place-items: center;
  border-radius: 7px;
  border: 0;
  background: transparent;
  color: var(--ob-text-subtle);
  cursor: pointer;
  transition: all 0.14s ease;
}
.session-tool-btn:hover {
  background: var(--ob-hover);
  color: var(--ob-text-strong);
}
.session-tool-btn.is-active {
  background: var(--ob-hover);
  color: var(--ob-text-strong);
}
.session-hover-btn {
  display: grid;
  width: 20px;
  height: 20px;
  place-items: center;
  border: 0;
  border-radius: 5px;
  background: var(--ob-surface);
  color: var(--ob-text-subtle);
  box-shadow: 0 1px 3px rgb(var(--ob-shadow-rgb) / .08);
  cursor: pointer;
  transition: all 0.14s ease;
}
.session-hover-btn:hover {
  background: var(--ob-surface);
  color: var(--ob-text-strong);
  transform: scale(1.08);
}
</style>


<style>
.theme-mode-menu {
  min-width: 190px;
  padding: 5px;
}
.theme-mode-menu .el-dropdown-menu__item {
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr) 16px;
  gap: 9px;
  min-height: 42px;
  border-radius: 8px;
  padding: 6px 9px;
}
.theme-mode-menu .el-dropdown-menu__item.is-theme-selected {
  background: var(--ob-surface-soft);
  color: var(--ob-text-strong);
}
.theme-menu-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
  line-height: 1.15;
}
.theme-menu-copy strong {
  font-size: 13px;
  font-weight: 600;
}
.theme-menu-copy small {
  color: var(--ob-text-muted);
  font-size: 10px;
  font-weight: 400;
}
.theme-menu-check,
.theme-menu-check-placeholder {
  width: 14px;
  justify-self: end;
}
.theme-menu-check { color: var(--ob-blue); }
.el-popper.rail-status-popper { padding: 0; border-radius: 10px; pointer-events: auto; }
/* Span the popper offset so crossing slowly from the icon never leaves the hit area. */
.rail-status-popper[data-popper-placement^="right"] .rail-status-hint::before {
  content: ''; position: absolute; inset: 0 100% 0 auto; width: 10px;
}
.version-dialog.el-dialog {
  --el-dialog-padding-primary: 0;
  padding: 0 !important;
  overflow: hidden;
  border-radius: 20px;
  background: var(--ob-surface-raised);
  box-shadow: var(--ob-shadow-dialog);
}
.version-dialog .el-dialog__header {
  margin: 0;
  padding: 18px 22px 12px;
  border-bottom: 1px solid var(--ob-border);
}
.version-dialog .el-dialog__body {
  min-height: 0;
  overflow-y: auto;
  padding: 0;
}
.version-dialog.el-dialog { display: flex; flex-direction: column; max-height: 84dvh; }
.version-dialog :is(.el-dialog__header, .el-dialog__footer) { flex: none; }
.version-dialog .el-dialog__footer {
  padding: 12px 22px 16px;
  border-top: 1px solid var(--ob-border);
}
.version-dialog-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding-right: 28px;
}
.version-dialog-kicker {
  color: var(--ob-text-subtle);
  font-size: var(--ob-size-caption);
  font-weight: var(--ob-weight-medium);
}
.version-dialog-title {
  margin: 2px 0 0;
  color: var(--ob-text-strong);
  font-size: 17px;
  font-weight: 700;
  letter-spacing: -.02em;
}
.version-chip {
  display: inline-flex;
  align-items: center;
  height: 22px;
  border: 1px solid var(--ob-border);
  border-radius: 999px;
  background: var(--ob-surface);
  padding: 0 9px;
  color: var(--ob-text-subtle);
  font-size: var(--ob-size-caption);
  font-weight: var(--ob-weight-medium);
  flex: none;
}
.version-chip.is-update {
  border-color: var(--ob-warning);
  background: var(--ob-warning-soft);
  color: var(--ob-warning);
}
.version-dialog-body {
  padding: 16px 22px 8px;
}
.version-client {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap;
  gap: 8px 12px; padding: 12px; margin-bottom: 14px; border-radius: 14px;
  background: var(--ob-surface-soft); font-size: var(--ob-size-control); line-height: var(--ob-line-control);
  color: var(--ob-text-subtle); overflow-wrap: anywhere;
}
.version-client[data-mode="restart"] { background: var(--ob-warning-soft); color: var(--ob-warning); }
.version-client[data-mode="error"] { background: var(--ob-danger-soft); color: var(--ob-danger); }
.version-client .transfer-progress { flex-basis: 100%; }
.version-client > div > strong { color: var(--ob-text); font-size: var(--ob-size-body); font-weight: var(--ob-weight-title); }
.version-client strong span { font-family: var(--ob-font-mono); font-weight: var(--ob-weight-medium); }
.version-client .version-btn { display: inline-flex; align-items: center; gap: 6px; min-height: 36px; }
.version-hero {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  gap: 10px;
  align-items: center;
  margin-bottom: 12px;
}
.version-hero.is-current { grid-template-columns: minmax(0, 1fr); }
.version-hero.is-current .version-hero-item { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
.version-hero.is-current .version-hero-item span { flex: none; }
.version-hero.is-current .version-hero-item strong { margin: 0; text-align: right; font-size: var(--ob-size-section); }
.version-hero-item {
  min-width: 0;
  border: 1px solid var(--ob-border);
  border-radius: 14px;
  background: var(--ob-surface);
  padding: 10px 12px;
}
.version-hero-item span {
  display: block;
  color: var(--ob-text-subtle);
  font-size: var(--ob-size-caption);
}
.version-hero-item strong {
  display: block;
  margin-top: 3px;
  color: var(--ob-text-strong);
  font-family: var(--ob-font-mono);
  font-size: var(--ob-size-title);
  font-weight: var(--ob-weight-bold);
  overflow-wrap: anywhere;
  letter-spacing: -.03em;
}
.version-hero-arrow {
  color: var(--ob-text-muted);
  font-size: 16px;
}
.version-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  margin-bottom: 12px;
  color: var(--ob-text-subtle);
  font-size: 12px;
}
.version-meta:empty { display: none; }
.version-meta a {
  color: var(--ob-blue);
  text-decoration: none;
}
.version-meta a:hover {
  text-decoration: underline;
}
.version-callout {
  margin-bottom: 12px;
  border-radius: 12px;
  background: var(--ob-surface-soft);
  padding: 10px 12px;
  color: var(--ob-text);
  font-size: 13px;
  line-height: 1.5;
}
.version-callout.is-warn {
  background: var(--ob-warning-soft);
  color: var(--ob-warning);
}
.version-notes {
  overflow: hidden;
  border: 1px solid var(--ob-border);
  border-radius: 14px;
  background: var(--ob-surface);
}
.version-notes-head {
  padding: 10px 14px 8px;
  border-bottom: 1px solid var(--ob-border);
  color: var(--ob-text-subtle);
  font-size: 12px;
  font-weight: 600;
}
.version-notes-md {
  max-height: min(48vh, 420px);
  overflow: auto;
  padding: 12px 16px 16px;
  color: var(--ob-text);
  font-size: 14px;
  line-height: 1.65;
}
.version-notes-empty {
  padding: 28px 16px;
  color: var(--ob-text-muted);
  font-size: 13px;
  text-align: center;
}
.version-dialog-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.version-btn {
  height: 32px;
  border: 1px solid var(--ob-border-strong);
  border-radius: 10px;
  background: var(--ob-surface);
  padding: 0 14px;
  color: var(--ob-text);
  font-size: 13px;
}
.version-btn:hover:not(:disabled) {
  background: var(--ob-surface-soft);
}
.version-btn.is-primary {
  border-color: var(--ob-border-strong);
  background: var(--ob-text-strong);
  color: var(--ob-text-inverse);
}
.version-btn.is-primary:hover:not(:disabled) {
  background: var(--ob-text-strong);
}
@media (max-width: 480px) {
  .version-dialog .el-dialog__header, .version-dialog .el-dialog__body .version-dialog-body, .version-dialog .el-dialog__footer { padding-inline: 14px; }
  .version-hero { grid-template-columns: minmax(0, 1fr); gap: 6px; }
  .version-hero .version-hero-arrow { display: none; }
  .version-hero .version-hero-item { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
  .version-hero .version-hero-item span { flex: none; }
  .version-hero .version-hero-item strong { margin: 0; text-align: right; font-size: var(--ob-size-nav); }
  .version-dialog .version-btn { min-height: 40px; }
}
.version-btn:disabled {
  opacity: .55;
  cursor: default;
}

@media (min-width: 761px) {
  /* The refresh strip, not the page header below it, now shares the window controls. */
  html.obd-pc:not(.assistant-docked) .app-main > .frontend-refresh { min-height: var(--obd-bar); }
  html.obd-pc:not(.assistant-docked) .app-main > .frontend-refresh ~ * { --obd-right: 16px; }
}
@media (max-width: 760px) {
  /* When the top pending strip occupies the very top of a self-headed mobile page,
     it owns the status-bar safe area and the page header below must not add it a second time. */
  .app-shell.is-console .app-main.has-mobile-pending .mobile-pending-entry,
  .app-shell.is-settings .app-main.has-mobile-pending .mobile-pending-entry,
  .app-shell.is-admin .app-main.has-mobile-pending .mobile-pending-entry {
    box-sizing: border-box;
    min-height: calc(38px + env(safe-area-inset-top, 0px));
    padding: calc(5px + env(safe-area-inset-top, 0px)) max(14px, env(safe-area-inset-right, 0px)) 5px max(14px, env(safe-area-inset-left, 0px));
  }
  .workspace-refresh-confirm .el-message-box__btns .el-button { min-height: 40px; }
  .app-shell:is(.is-console, .is-settings, .is-admin) .app-main > .frontend-refresh:first-child {
    padding-top: calc(3px + env(safe-area-inset-top, 0px));
  }
  .app-shell.is-console .app-main.has-mobile-pending .console-page {
    --console-header-height: 60px;
  }
  .app-shell.is-console .app-main.has-mobile-pending .console-header {
    height: 60px;
    min-height: 60px;
    padding-top: 0;
  }
  .app-shell.is-settings .app-main.has-mobile-pending .admin-page-header,
  .app-shell.is-admin .app-main.has-mobile-pending .admin-page-header {
    height: 60px;
    padding-top: 0;
  }
}

</style>
