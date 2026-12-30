<script setup>
import {computed, markRaw, nextTick, onBeforeUnmount, onMounted, provide, ref, shallowRef, toRaw, triggerRef, watch} from "vue";
import {ClickOutside as vClickOutside, ElMessage, ElMessageBox} from "element-plus";
import {ArrowDown, Ellipsis, EyeOff as Hide, LoaderCircle as Loading, Lock, LockOpen as Unlock, PanelRightOpen, Search} from "@lucide/vue";
import {desktopClient} from '../../desktopClient.js';
import {forgetSnapshot, useWorkspaceRefresh, verifyingWorkspace, workspaceSnapshot} from '../../workspaceCache.js';
import {conversationPreview} from '../../workspacePreviews.js';
import {useReloadBlocker} from '../../workspaceReload.js';
import BearLogo from "../../components/BearLogo.vue";
import ConsoleComposer from "./ConsoleComposer.vue";
import WorkDevicePicker from '../../components/WorkDevicePicker.vue';
import {newConversationWorkDevice, workDeviceError, workDevicesEnabled} from '../../workDevice.js';
import {normalizeImageOneTurn} from "./imageOneTurn.js";
import {normalizePromptTemplate} from "./promptTemplate.js";
import {referenceErrorText, referenceDisplayText, referencesInText} from "../../references/codec.js";
import {referenceCatalog, acceptActivityReadReceipt, reconnectReferenceCatalog} from "../../references/catalog.js";
import {usePageSubject} from "../../assistant/pageRegistry.js";
import {createActivityReadTracker, withActivityReadVersion} from "../../conversationActivity.js";
import {initialConversationTitle} from "../../conversationTitle.js";
import ConsoleHeader from "./ConsoleHeader.vue";
import ConversationOverview from './ConversationOverview.vue';
import {useConversationOverview} from './conversationOverview.js';
import ConversationSheet from "./ConversationSheet.vue";
import MobileConversationTools from "./MobileConversationTools.vue";
import ConversationSearch from "./ConversationSearch.vue";
import TurnList from "./TurnList.vue";
import AppWorkspace from "../../innerApps/shell/AppWorkspace.vue";
import AppDock from "../../innerApps/shell/AppDock.vue";
import {WORK_MOTION} from './conversationWork.js';
import {useResumePlayback} from './resumePlayback.js';
import HiddenMessagesDrawer from "./HiddenMessagesDrawer.vue";
import MessageVisibilityBar from "./MessageVisibilityBar.vue";
import MessageVisibilityMobileMenu from "./MessageVisibilityMobileMenu.vue";
import {createMessageVisibility, MESSAGE_VISIBILITY} from "./messageVisibility.js";
import TurnMinimap from "./TurnMinimap.vue";
import {useTurnNavigation} from './turnNavigation.js';
import TaskMemoryDrawer from "./TaskMemoryDrawer.vue";
import WorkItemsDrawer from "./WorkItemsDrawer.vue";
import ConversationResources from './ConversationResources.vue';
import {WORK_ITEMS_KEY, createWorkItemsStore} from "./workItems.js";
import ConversationNotes from "./ConversationNotes.vue";
import ConversationNotesSelection from "./ConversationNotesSelection.vue";
import {createUserNotesStore} from "./notesStore.js";
import {notesSettings} from "../../notesSettings.js";
import {extensionDraft, forgetExtensionDraft} from "./extensionDrafts.js";
import ContextEditor from "./ContextEditor.vue";
import {chooseActiveTurnIndex} from "./activeTurn.js";
import {
	AGENT_LOCATOR,
	agentPanelDetailKey,
	decideAgentAutoOpen,
	isAgentPanelDetailKey,
	normalizeAgentPanelIntents,
} from "./agentPanelState.js";
import {
	answerContent,
	clearMarkdownCache,
	plainText,
} from "./markdown.js";
import {
	agentSummary,
	agentTasks,
	callName,
	cachePct,
	fmtUsageCost,
	fmtUsageDuration,
	fmtElapsedHoursClockMs,
	headerDurationParts,
	fmtTokens,
	isAgentEvent,
	tokenLine,
	modelDefaultThinking,
	modelThinkingLevels,
	thinkingLabel,
	toolBatchSize,
	toolCallIdOf,
	toolResultForIndex,
	toolResultItems,
	toolResultKey,
} from "./display.js";
import {Api, apiError, conversationWsUrl} from "../../api.js";
import { userStorage, contextWebSocket, pageSession } from '../../sessionBoundary.js';
import { authMode } from '../../authMode.js';
import {copyTextToClipboard} from "../../utils/clipboard.js";
import {
	createTerminalStateRefreshScheduler,
	runGuardedConversationStateRefresh,
} from "./terminalStateRefresh.js";
import {createConversationStateRequests} from "./conversationStateRequests.js";
import {createOperationFrameBuffer} from "./operationFrameBuffer.js";
import {
	applyLedgerUsageSnapshot,
	ledgerTokenParts,
	mergeLedgerRows,
	normalizeLedgerUsageBaseline,
	totalSessionDurationMs,
} from "./ledgerUsage.js";
import {
	invalidateContextUsage,
	mergeStatsContextUsage,
	resolveContextUsage,
} from "./contextUsage.js";
import {combineTimingStats, reconcileAgentTaskUsage, timingStatsFromRows} from "./turnStats.js";
import {
	applyLiveOperationUpdate,
	applyOperationFrame,
	convergeStoppedAcknowledgement,
	deriveOperationRunState,
	extendReasoningTail,
	isContextCompactionOperation,
	isRootRunTerminalFrame,
	isTerminalOperationFrame,
	normalizeOperations,
	preferNewerLiveOperations,
	projectOperationMessages as projectOperationMessagesFromOperations,
	shouldApplyOperationFrame,
	stableWaitingAgents,
	withTransientIdleThinking as projectTransientIdleThinking,
	findActiveTurnIndex,
} from "../../timelineProjection.js";
import {
	TASK_MEMORY_CHANGED_EVENT_KEY,
	taskMemoryChangedTransportEvent,
} from "./taskMemoryUiState.js";
import {
	interactionErrorCode,
	interactionRevision,
	isTerminalInteractionError,
} from "./userInteractionState.js";
import {
	capturePrependAnchor,
	findTurnIndexByIdentity,
	mergeOperationSnapshots,
	prependAnchoredScrollTop,
	sameTimelinePageRequest,
	settleTimelinePageRequest,
	shouldRequestEarlierPage,
	stableTurnIdentity,
	touchMovesTimelineUp,
} from "./timelinePagination.js";
import {
	createToolDetailCache,
	TOOL_DETAIL_CACHE_KEY,
} from "./toolDetailCache.js";
import {COLLAB_REQUESTS_KEY, createCollabRequestStore} from "./collabRequests.js";
import {
	createOutboundSendTracker,
	probeSocket,
	restoreOutboundDraft,
	waitForSocketOpen,
} from "./outboundSend.js";
import {
	createRunConfigSaveQueue,
	mayRetireRunConfigOverride,
	runConfigForDisplay,
} from "./runConfigState.js";
import {createAttachmentDraftStorage, planAttachmentDraftRecord} from "./attachmentDraftStorage.js";
import {createAttachmentDropHandlers} from "./attachmentDrop.js";
import {captureTranscriptContentAnchor, transcriptContentAnchorDelta} from "./transcriptContentAnchor.js";
import {createTimelineReuse} from "./timelineReuse.js";

const DEFAULT_NEW_CONVERSATION_THINKING = "";
const DRAFT_STORAGE_KEY = "openbear.console.drafts.v1";
const AGENT_PANEL_INTENT_STORAGE_KEY = "openbear.console.agentPanelIntents.v1";
const FRAME_DEBUG_STORAGE_KEY = "openbear.debug.frames";
const STREAM_UI_FRAME_MS = 34;
const ACTIVE_TURN_SCROLL_UPDATE_MS = 140;
const INITIAL_TIMELINE_LIMIT = 200;
const LOAD_EARLIER_SCROLL_THRESHOLD = 180;
const props = defineProps({
	conversationUuid: {type: String, default: ""},
	canonicalTitle: {type: String, default: ""},
	titleMenu: {type: Object, default: null},
	conversationPath: {type: String, default: ""},
	navigationObscured: {type: Boolean, default: false},
	// Immutable ownership for the current local draft. App changes it only after
	// an explicit reassignment confirmation; persisted conversations use it as the
	// target for cross-family "new conversation" creation.
	folderId: {type: String, default: ""},
	// "assistant": the page assistant panel. It hides page-level chrome, uses its own
	// local draft identity, sends pageContext() with each message and answers Page
	// tool requests through pageHost(request).
	variant: {type: String, default: "console"},
	pageContext: {type: Function, default: null},
	pageHost: {type: Function, default: null},
	// (localDraftUuid) => fields added when that draft becomes a conversation, e.g. the assistant's scope.
	createExtras: {type: Function, default: null},
	// Capture the inner-app owner before any navigation or asynchronous creation.
	trackAppDraft: {type: Function, default: null},
});
const isAssistant = computed(() => props.variant === "assistant");
const localDraftUuid = computed(() => isAssistant.value ? "local:assistant" : "local:new");
if (!isAssistant.value) {
	usePageSubject(() => isLocalConversation.value || !activeConversationUuid.value ? null
		: {kind: "chat", id: activeConversationUuid.value, label: conversationTitle.value || "当前会话", role: "主对话"});
}
const emit = defineEmits(["conversation-created", "conversations-refresh"]);

const loading = ref(false);
// A replacement state request must finish an outstanding entry scroll instead
// of replacing its bottom intent with the background refresh's preserve mode.
let pendingLoadBottomScroll = null;
let pendingLoadReplaceOperations = false;
const operationFrameBuffer = createOperationFrameBuffer();
const conversationStateRequests = createConversationStateRequests(async (uuid, signal) => {
	const runConfigVersionAtRequest = runConfigSaves.appliedVersion;
	const snapshot = !props.pageHost && workspaceSnapshot(`chat:${uuid}`);
	const data = await Api.conversationState(uuid, {timelineLimit: INITIAL_TIMELINE_LIMIT}, {signal});
	if (data?.conversationUuid && data.conversationUuid !== uuid) throw new Error('会话已变化，请重新读取');
	return {data, runConfigVersionAtRequest, snapshot};
});
const running = ref(false);
const sendPending = ref(false);
const foregroundRunning = ref(false);
const rootTurnRunning = ref(false);
const modelOutputProgress = ref(null);
// Set only from operation-derived run state; shown only while the root turn runs.
const runWaitingLabel = ref("");
const runWaitingAgents = shallowRef([]);
const activeRunTurnUuid = ref("");
const activeRunId = ref("");
const messages = ref([]);
const draftByConversation = ref(loadDraftStore());
const unsavedTextKeys = new Set();
// Bind persisted text before the first editable render, not after options/state
// HTTP completes. Subsequent edits are authoritative while initialization waits.
const draft = ref(String(draftByConversation.value[draftKey(props.conversationUuid)] || ""));
let draftEditRevision = 0;
watch(draft, () => { draftEditRevision += 1; }, {flush: 'sync'});
const status = ref("就绪");
const headerStatus = computed(() => {
	if (desktopClient && isLocalConversation.value && status.value === '未发送') return '草稿';
	if (!running.value && ['就绪', '已连接', '连接异常'].includes(status.value)) {
		const link = referenceCatalog.connection;
		if (link === 'offline' || link === 'expired') return '已断开';
		if (link === 'restarting' || link === 'retrying') return '重连中';
	}
	return status.value;
});
// Operation payloads are immutable snapshots. Mutations inside a frame batch
// become visible at flushProjectedMessages, not once per Map.set/token delta.
const operationsById = shallowRef(new Map());
const orderedOpIds = shallowRef([]);
const revisionByOpId = shallowRef(new Map());
const lastFrameSeq = ref(0);
const lastStats = ref(null);
const chatState = ref(null);
// Successful config saves update this display-only overlay. Keeping chatState,
// messages and operation refs untouched prevents an unrelated timeline rebuild.
const runConfigOverride = ref(null);
const scroller = ref(null);
const autoScrollLocked = ref(true);
const scrollLockLabel = computed(() => autoScrollLocked.value ? '已锁定到底部，点击停止跟随' : '未锁定，点击跟随最新消息');
const scrollerOverflow = ref(false);
const scrollerAwayFromBottom = ref(false);
const timelineContent = ref(null);
watch(timelineContent, (el, _, onCleanup) => {
	updateScrollerOverflow();
	if (!el || typeof ResizeObserver === 'undefined') return;
	const observer = new ResizeObserver(updateScrollerOverflow);
	observer.observe(el);
	onCleanup(() => observer.disconnect());
}, {flush: 'post'});
const activeTurnIndex = ref(0);
const taskMemoryDrawer = ref(null);
const turnUsage = ref(null);
const moreTrigger = ref(null);
const contextEntryTarget = ref(null);
const moreOpen = ref(false);
const usageOpen = ref(false);
function closeMore() { moreOpen.value = false; }
function showUsage(turn = null) {
	turnUsage.value = turn;
	usageOpen.value = true;
}
const resources = ref(null);
const contextEditor = ref(null);
const contextEditorOpen = ref(false);
const composer = ref(null);
const composerHeight = ref(135);
const pendingAttachments = ref([]);
const attachmentPreviews = ref({});
// Transient upload UI is keyed by the conversation owning the files, never by the visible tab.
const uploadProgressByConversation = ref({});
const activeUploadProgress = computed(() => uploadProgressByConversation.value[draftKey(props.conversationUuid)] || {});
function setUploadProgress(uuid, entries) {
	uploadProgressByConversation.value = {...uploadProgressByConversation.value, [draftKey(uuid)]: entries};
}
const modelMenuOpen = ref(false);
const optionsLoading = ref(false);
const modelOptions = ref([]);
const primaryModelKey = ref("");
const currentPrimaryModelKey = ref("");
const thinkLevels = ref([]);
const modelQuery = ref("");
const runStartedAt = ref(0);
// Attachments belong to their conversation just like the text draft. File objects
// cannot be written to localStorage next to it, so they are kept per conversation
// in this map plus an IndexedDB record. The map holds the conversations the user
// switched away from; the conversation on screen is always represented by
// pendingAttachments/attachmentPreviews, never by both at once.
const attachmentsByConversation = new Map();
const attachmentDrafts = createAttachmentDraftStorage();
let attachmentsLoadedKey = "";
const attachmentHydrations = new Map();
const attachmentRestoring = ref(false);
let conversationSwitchGeneration = 0;
const restoringDraft = ref(false);
const toolResultTabs = ref({});
const detailOpen = ref(loadAgentPanelIntents());
const pendingConfirmations = ref([]);
const pendingInteractionFocus = ref(null);
const confirmationSubmitting = ref({});
// Unlike the current queue, pending HTTP answers also outlive a conversation switch.
const pendingAnswers = new Set();
const confirmationErrors = ref({});
const pendingSteering = ref([]);
const promptSuggestions = ref({conversationUuid: "", items: []});
const visiblePromptSuggestions = computed(() => (
	promptSuggestions.value.conversationUuid === String(activeConversationUuid.value || "") ? promptSuggestions.value.items : []
));
const taskMemoryChangedEvent = ref(null);
provide(TASK_MEMORY_CHANGED_EVENT_KEY, taskMemoryChangedEvent);
const workItems = createWorkItemsStore();
provide(WORK_ITEMS_KEY, workItems);
const workItemReturn = ref(null);
const noteReturn = ref(null);
let pendingCrossConversationNoteLocate = null;
let noteHighlightTimer = 0;
const toolDetailCache = createToolDetailCache();
provide(TOOL_DETAIL_CACHE_KEY, toolDetailCache);
const collabRequests = createCollabRequestStore(Api);
provide(COLLAB_REQUESTS_KEY, collabRequests);
const hasMoreBefore = ref(false);
const nextBeforeDisplaySeq = ref(null);
const timelinePageInFlight = ref(null);
const searchOpen = ref(false);
const searchWindowActive = ref(false);
const searchLocating = ref(false);
let searchNavigationGeneration = 0;
const searchReturnPosition = ref(null);
const searchBaseOperationIds = new Set();
const searchAddedOperationIds = new Set();
let searchHighlightTimer = 0;
const retryActionPending = ref({});
const deletingTurnUuid = ref("");
let ws = null;
let wsConversationUuid = "";
let reconnectTimer = null;
let operationResyncTimer = null;
let operationResyncInFlight = null;
let timelinePageGeneration = 0;
let timelinePageRequestToken = 0;
let timelinePageConversationUuid = "";
let timelinePageInitialized = false;
let componentMounted = false;
let loadRequestGeneration = 0;
let scrollFrame = 0;
let activeTurnScrollFrame = 0;
let activeTurnScrollTimer = 0;
let lastActiveTurnScrollUpdateAt = 0;
let streamFlushTimer = 0;
let streamFlushFrame = 0;
let streamFlushPending = false;
let pendingProjectionOps = null;
let pendingScrollImpact = "none";
// Live progress is never stored; while an HTTP snapshot is loading it is held
// here and replayed on top of that snapshot (stale updates are ignored).
let pendingLiveUpdates = [];
let lastLiveResyncAt = 0;
let pendingPreserveAnchor = null;
let pendingTerminalFrame = null;
let programmaticScrollDepth = 0;
let userScrollIntentAt = 0;
let lastScrollerScrollTop = 0;
let touchScrollClientY = null;
let pinnedActiveTurnIndex = null;
let scrollerResizeObserver = null;
let scrollerReflowFrame = 0;
let observedScrollerWidth = 0;
// Reading position of the last settled scroll, in pre-reflow coordinates.
let readingAnchor = null;
let explicitUnlockAt = 0;
let visibleOutputSignature = "";
let lastVisibleOutputAt = 0;
const sentAttachmentPreviewUrls = new Set();
const localToServerTransitionUuid = ref("");
let defaultsRequestSeq = 0;
let localDefaultsFolderId = null;
let localFolderDefaults = {};
let localDefaultsOverrides = {};
let localDefaultsOverridesFolderId = null;
let localDefaultsLoading = null;
let localDefaultsSaveTail = Promise.resolve();
let optionsLoadPromise = null;
let optionsStale = false;
let agentAutoOpenBoundaryConversation = "";
let agentAutoOpenPendingConversation = "";
let sendAttemptGeneration = 0;
let connectionResumePromise = null;
const outboundSends = createOutboundSendTracker({
	onTimeout: (pending) => recoverUnconfirmedSend(pending),
});
const handleExternalRefresh = async () => {
	const shouldFocus = isLocalConversation.value;
	await load({
		scrollMode: "preserve",
		refreshDefaults: shouldFocus && localDefaultsFolderId !== String(props.folderId || ""),
	});
	if (shouldFocus) await focusComposer();
};

const quickPrompts = desktopClient ? [
	"帮我安排本周的工作优先级",
	"把会议记录整理成待办清单",
	"帮我对比两份文档的差异",
] : [
	"帮我梳理一下当前项目的下一步优先级",
	"检查一下最近一轮工具调用和模型统计是否异常",
	"把这个问题拆成可执行的 TODO，并直接开始处理",
];

const displayMessages = computed(() => [...messages.value]);

async function controlActiveRetry(event = {}, action = "cancel") {
	const retry = event?.retry && typeof event.retry === "object" ? event.retry : event;
	const waitId = String(retry?.waitId || "");
	if (!activeConversationUuid.value || !retry?.active || !waitId || retryActionPending.value.waitId === waitId) return;
	retryActionPending.value = {waitId, action};
	try {
		const taskUuid = String(retry.taskUuid || "");
		const data = action === "retry"
			? await Api.conversationRetryNow(activeConversationUuid.value, waitId, taskUuid)
			: await Api.conversationCancelRetry(activeConversationUuid.value, waitId, taskUuid);
		if (!data?.accepted) throw new Error("当前重试等待已结束或已收到操作");
		ElMessage.success(action === "retry"
			? "已请求立即重试"
			: taskUuid ? "已请求取消 Agent 重试；子任务会结束，主会话可能继续" : "已请求取消重试；本轮进度和统计会保留");
	} catch (error) {
		if (retryActionPending.value.waitId === waitId) retryActionPending.value = {};
		ElMessage.error(apiError(error));
	}
}

function hasOptimisticLocalTurn() {
	return foregroundRunning.value
		&& messages.value.some((msg) => String(msg?.id || "").startsWith("local-"));
}

function shouldPreserveOptimisticMessages(state) {
	const serverMessages = Array.isArray(state?.messages) ? state.messages : [];
	return hasOptimisticLocalTurn() && !serverMessages.length;
}

const latestStatsOperation = computed(() => {
	const ids = orderedOpIds.value;
	const operations = operationsById.value;
	for (let i = ids.length - 1; i >= 0; i--) {
		const op = operations.get(ids[i]);
		if (op?.opType === "stats" && op.payload) return op;
	}
	return null;
});
const latestStatsPayload = computed(() => latestStatsOperation.value?.payload || null);
// Only a live report describes the run in progress; a finished turn's stats must not stand in for it.
const liveRunStats = computed(() => (latestStatsPayload.value?.live ? latestStatsPayload.value : null));
// The run timer in this browser's own time. The server reports how long the run
// has gone on, so a browser clock set apart from the server's cannot freeze or
// inflate it. A late snapshot reports less time than has passed: keep the earliest start.
const liveClockStartedAt = ref(0);
watch(liveRunStats, (stats) => {
	const elapsed = Number(stats?.elapsedMs);
	if (stats?.elapsedMs == null || !Number.isFinite(elapsed) || elapsed < 0) return;
	const start = Date.now() - elapsed;
	if (!liveClockStartedAt.value || start < liveClockStartedAt.value) liveClockStartedAt.value = start;
});
watch(() => [running.value, activeRunId.value], ([isRunning, runId], [, previousRunId] = []) => {
	if (!isRunning || runId !== previousRunId) liveClockStartedAt.value = 0;
});
const runClockStartedAt = computed(() => liveClockStartedAt.value
	|| (runStartedAt.value ? Math.min(Number(runStartedAt.value), Date.now()) : 0));
const usage = computed(() => {
	const base = chatState.value?.usage || {};
	const stats = latestStatsPayload.value || lastStats.value || null;
	if (!stats) return base;
	const last = stats.lastUsage || {};
	const aggregate = stats.usage || {};
	const statsLastInput = Number(last.inputTokens || stats.contextTokens || 0);
	const statsLastCacheRead = Number(last.cacheReadTokens || 0);
	const statsLastCacheWrite = Number(last.cacheWriteTokens || 0);
	return {
		...base,
		input_tokens: Number(base.input_tokens || aggregate.inputTokens || 0),
		output_tokens: Number(base.output_tokens || aggregate.outputTokens || 0),
		cache_read_tokens: Number(base.cache_read_tokens || aggregate.cacheReadTokens || 0),
		cache_write_tokens: Number(base.cache_write_tokens || aggregate.cacheWriteTokens || 0),
		// “上下文”是最近一次模型 API 调用的 prompt 体积。
		// 有 live/operation stats 时它比持久化 session aggregate 更新，必须优先用 stats；
		// 否则刷新前会沿用上一轮 base.last_*，刷新后才跳回 DB 里的真实 last_*。
		last_input_tokens: Number(statsLastInput || base.last_input_tokens || 0),
		last_cache_read_tokens: Number(statsLastCacheRead || base.last_cache_read_tokens || 0),
		last_cache_write_tokens: Number(statsLastCacheWrite || base.last_cache_write_tokens || 0),
		cost_usd: Number(base.cost_usd || 0),
	};
});
const serverContextUsage = computed(() => {
	const value = chatState.value?.contextUsage;
	return value && typeof value.known === "boolean" ? value : null;
});
const legacyContextTokens = computed(() => Math.max(0,
	Number(usage.value.last_input_tokens || 0)
	+ Number(usage.value.last_cache_read_tokens || 0)
	+ Number(usage.value.last_cache_write_tokens || 0),
));
const baseContextUsage = computed(() => resolveContextUsage(
	serverContextUsage.value,
	legacyContextTokens.value,
));
const loadedCompactionCount = computed(() => {
	let count = 0;
	for (const op of operationsById.value.values()) {
		if (isContextCompactionOperation(op) && String(op?.status || "") === "completed") count += 1;
	}
	return count;
});
const compactionCount = computed(() => Math.max(
	Math.floor(Number(baseContextUsage.value?.compactionCount) || 0),
	loadedCompactionCount.value,
));
const contextUsage = computed(() => ({
	...baseContextUsage.value,
	compactionCount: compactionCount.value,
}));
const lastContextTokens = computed(() => contextUsage.value.known ? Number(contextUsage.value.tokens || 0) : 0);
const modelCallRows = computed(() => Array.isArray(chatState.value?.modelCalls) ? chatState.value.modelCalls : []);
const toolCallRows = computed(() => Array.isArray(chatState.value?.toolCalls) ? chatState.value.toolCalls : []);
const reuseTurns = createTimelineReuse();
const turns = computed(() => reuseTurns(withTransientIdleThinking(attachTurnStats(buildTurns(displayMessages.value), modelCallRows.value, toolCallRows.value))));
// Live counters belong to the run line and header. The transcript displays its
// footer only after the final (fully projected) stats have arrived.
const durationTurns = computed(() => {
	const list = turns.value;
	const last = list.at(-1);
	const stats = liveRunStats.value;
	if (!stats?.runId || last?.localStats?.runId !== stats.runId || !last.localStats.live
		|| last.localStats === stats || last.stats?.combinedControllerStats) return list;
	const updated = {...last, localStats: stats, stats: reconcileStatsWithAgentCards(last, stats)};
	return [...list.slice(0, -1), updated];
});
const activeRunTurnIndex = computed(() => findActiveTurnIndex(turns.value, {activeRootTurnId: activeRunTurnUuid.value, activeRunId: activeRunId.value}));
const activeTurn = computed(() => turns.value[Math.min(Math.max(0, activeTurnIndex.value), Math.max(0, turns.value.length - 1))] || null);
const activeConversationUuid = computed(() => props.conversationUuid || chatState.value?.conversationUuid || "");
const userNotes = createUserNotesStore(activeConversationUuid, {enabledRef: computed(() => notesSettings.enabled)});
const messageVisibility = createMessageVisibility({
	conversationUuid: activeConversationUuid, operations: operationsById, api: Api,
	preserveSelectionPosition: () => window.matchMedia('(max-width: 760px)').matches,
	beforeChange: () => ({uuid: activeConversationUuid.value, anchor: captureScrollAnchor()}),
	afterChange: async saved => { await nextTick(); if (saved?.uuid === activeConversationUuid.value) applyReadingAnchor(saved.anchor); },
	onError: error => ElMessage.error(apiError(error)),
});
const hiddenMessageCount = computed(() => messageVisibility.items.value.length);
const navigationPage = shallowRef(null);
const navigation = useTurnNavigation({
	page: navigationPage, turns, activeIndex: activeTurnIndex,
	operations: operationsById, visibility: messageVisibility, history: Api.referenceHistory,
});
const preview = shallowRef(null);
watch(() => props.conversationUuid, uuid => {
	preview.value = !isAssistant.value && uuid && !uuid.startsWith('local:') && workspaceSnapshot(`chat:${uuid}`)?.preview;
}, {immediate:true, flush:'sync'});
watch([running, sendPending, () => messageVisibility.snapshot.value.revision], () => {
	if (running.value || sendPending.value || messageVisibility.snapshot.value.revision >= 0) forgetSnapshot(`chat:${props.conversationUuid}`);
}, {flush:'sync'});
provide(MESSAGE_VISIBILITY, messageVisibility);
const {transcriptTurns, playing: replayingProgress, skip: skipPlayback} = useResumePlayback({
	turns, uuid: activeConversationUuid, state: chatState, hidden: messageVisibility.isHidden,
	eligible: () => autoScrollLocked.value && !isAssistant.value && !loading.value && !sendPending.value
		&& !pendingConfirmations.value.length && !contextEditorOpen.value && !searchWindowActive.value
		&& !searchOpen.value && !messageVisibility.selecting.value && !messageVisibility.managing.value
		&& !(props.navigationObscured && window.matchMedia('(max-width: 760px)').matches),
	follow: () => scheduleScrollBottom({cause: 'tail'}),
});
const appWorkspace = shallowRef(null);
const appDock = shallowRef(null);
provide('openbear.appWorkspace', appWorkspace);
const overviewFilesRevision = ref(0);
provide('openbear.overviewFilesRevision', overviewFilesRevision);
const {
	enabled: overviewEnabled, available: overviewAvailable, layout: overviewLayout, shown: overviewShown,
	floating: overviewFloating, dockWidth: overviewDock, folded: overviewFolded, toggle: overviewToggle,
	setOpen: setOverviewOpen, dismiss: dismissOverview,
} = useConversationOverview(appWorkspace, activeConversationUuid, computed(() => contextEditorOpen.value || isAssistant.value));
const overviewWidth = computed(() => overviewShown.value ? overviewLayout.value.width : 0);
const workspaceStyle = computed(() => {
	const width = appWorkspace.value?.splitWidth || overviewDock.value;
	return {
		'--overview-width': `${overviewLayout.value.width}px`,
		'--console-float-rail-right': width ? `${width + (overviewDock.value ? 2 : 12)}px` : undefined,
	};
});
function closeOverview() {
	setOverviewOpen(false);
	nextTick(() => overviewToggle.value?.focus({preventScroll: true}));
}
const workMotion = {capture: captureWorkMotion, restore: restoreWorkMotion, finish: finishWorkMotion, reveal: revealWorkSummary, read: unlockAutoScroll, instant: false};
provide(WORK_MOTION, workMotion);
const agentLocateRequest = ref({key: "", seq: 0});
provide(AGENT_LOCATOR, {request: agentLocateRequest, locate: locateAgent});
const isLocalConversation = computed(() => String(props.conversationUuid || "").startsWith("local:"));
const modelMutationCounts = ref(new Map());
function modelMutationKey(conversationUuid = activeConversationUuid.value, folderId = props.folderId) {
	return `${String(conversationUuid || "")}\u0000${String(folderId || "")}`;
}
const modelMutating = computed(() => Number(modelMutationCounts.value.get(modelMutationKey()) || 0) > 0);
let runConfigInteractionGeneration = 0;
const runConfigSaves = createRunConfigSaveQueue({
	captureScope: () => runConfigInteractionGeneration,
	isCurrent: (uuid, generation) => Boolean(componentMounted && generation === runConfigInteractionGeneration && !isLocalConversation.value && String(props.conversationUuid || "") === uuid),
	apply: (runConfig) => {
		runConfigOverride.value = runConfig;
	},
	onStaleSave: (uuid) => {
		// A save can commit after we leave and return. Never apply its old-visit
		// response, but refresh the current visit so it does not stay stale.
		if (componentMounted && !isLocalConversation.value && String(props.conversationUuid || '') === uuid) {
			void load({conversationUuid: uuid, scrollMode: 'preserve', manageLoading: false, fresh: true});
		}
	},
});
const displayedRunConfig = computed(() => runConfigForDisplay(
	chatState.value,
	runConfigOverride.value,
	activeConversationUuid.value,
));
const conversationTitle = computed(() => {
	const canonical = String(props.canonicalTitle || "").trim();
	if (canonical) return canonical;
	const title = String(chatState.value?.conversation?.title || "").trim();
	if (title) return title;
	return isLocalConversation.value ? "新会话" : "会话";
});
const localModel = ref("");
const localThinking = ref(DEFAULT_NEW_CONVERSATION_THINKING);
const localFast = ref(false);
const localAgentModel = ref("");
const localAgentThinking = ref("");
const localAgentFast = ref(null);
const localContextStrategy = ref("sliding_window");
const contextStrategy = computed(() => isLocalConversation.value ? localContextStrategy.value : (displayedRunConfig.value?.contextStrategy || "sliding_window"));
const strategySaving = ref(false);
const localImageOneTurn = ref(normalizeImageOneTurn());
const imageOneTurn = computed(() => isLocalConversation.value ? localImageOneTurn.value : normalizeImageOneTurn(displayedRunConfig.value?.imageOneTurn));
const imageOneTurnSaving = ref(false);
const localPromptTemplate = ref("");
const promptTemplate = computed(() => isLocalConversation.value ? localPromptTemplate.value : normalizePromptTemplate(displayedRunConfig.value?.promptTemplate));
const promptTemplateLocked = computed(() => sendPending.value || propertyPersisting.value || (!isLocalConversation.value && Boolean(displayedRunConfig.value?.promptTemplateLocked)));
const promptTemplateMissing = computed(() => !isLocalConversation.value && Boolean(displayedRunConfig.value?.promptTemplateMissing));
const promptTemplateSaving = ref(false), propertyPersisting = ref(false);
const compactingUuid = ref("");
const compacting = computed(() => compactingUuid.value === activeConversationUuid.value);
const currentModel = computed(() => (isLocalConversation.value && localModel.value) ? localModel.value : (displayedRunConfig.value?.model || ""));
const currentThinking = computed(() => (isLocalConversation.value && localThinking.value) ? localThinking.value : (displayedRunConfig.value?.thinkingLevel || ""));
const effectiveThinking = computed(() => displayedRunConfig.value?.effectiveThinkingLevel || currentThinking.value || "off");
const currentFast = computed(() => (isLocalConversation.value ? localFast.value : Boolean(displayedRunConfig.value?.fastMode || displayedRunConfig.value?.effectiveFastMode)));
const currentModelInfo = computed(() => modelOptions.value.find((m) => m.key === currentModel.value) || null);
const currentThinkLevels = computed(() => {
	const stateLevels = Array.isArray(displayedRunConfig.value?.thinkingLevels) ? displayedRunConfig.value.thinkingLevels.filter(Boolean) : [];
	if (!isLocalConversation.value && stateLevels.length) return stateLevels;
	return Array.isArray(currentModelInfo.value?.thinkingLevels) ? currentModelInfo.value.thinkingLevels.filter(Boolean) : [];
});
const supportsThinking = computed(() => currentThinkLevels.value.length > 0);
const fastSupported = computed(() => Boolean(currentModelInfo.value?.supportsFast || displayedRunConfig.value?.fastSupported));
const agentRunConfig = computed(() => displayedRunConfig.value?.agentRunConfig || null);
const agentModel = computed(() => {
	if (isLocalConversation.value) return localAgentModel.value || "";
	return String(agentRunConfig.value?.model || "");
});
const agentThinkLevel = computed(() => {
	if (isLocalConversation.value) return localAgentThinking.value || "";
	return String(agentRunConfig.value?.thinkLevel || "");
});
const agentFastMode = computed(() => {
	if (isLocalConversation.value) return localAgentFast.value;
	const raw = agentRunConfig.value?.fastMode;
	return raw === true || raw === false ? raw : null;
});
const agentEffective = computed(() => agentRunConfig.value?.effective || null);
const agentEffectiveModel = computed(() => {
	if (agentModel.value) return agentModel.value;
	return String(agentEffective.value?.model || currentModel.value || "");
});
const agentEffectiveModelInfo = computed(() => modelOptions.value.find((m) => m.key === agentEffectiveModel.value) || null);
const agentThinkLevels = computed(() => {
	const fromState = Array.isArray(agentEffective.value?.thinkingLevels) ? agentEffective.value.thinkingLevels.filter(Boolean) : [];
	if (fromState.length) return fromState;
	return Array.isArray(agentEffectiveModelInfo.value?.thinkingLevels) ? agentEffectiveModelInfo.value.thinkingLevels.filter(Boolean) : [];
});
const agentSupportsThinking = computed(() => agentThinkLevels.value.length > 0 || Boolean(agentEffective.value?.supportsThinking));
const agentDefaultThinkingLabel = computed(() => {
	const level = agentEffective.value?.defaultThinkingLevel || modelDefaultThinking(agentEffectiveModelInfo.value);
	return level ? thinkingLabel(level) : "模型默认";
});
const agentEffectiveThinking = computed(() => String(
	agentEffective.value?.thinkLevel || agentThinkLevel.value || agentEffective.value?.defaultThinkingLevel || "off",
));
const agentFastSupported = computed(() => Boolean(agentEffectiveModelInfo.value?.supportsFast || agentEffective.value?.fastSupported));
const agentEffectiveFast = computed(() => {
	if (agentFastMode.value === true) return agentFastSupported.value;
	if (agentFastMode.value === false) return false;
	return Boolean(agentEffective.value?.fastMode ?? (currentFast.value && agentFastSupported.value));
});
const contextWindow = computed(() => Number(currentModelInfo.value?.contextWindow || displayedRunConfig.value?.contextWindow || 0));
const rolloverTriggerTokens = computed(() => {
	const explicit = Number(currentModelInfo.value?.rolloverTriggerTokens || displayedRunConfig.value?.rolloverTriggerTokens || 0);
	if (explicit > 0) return explicit;
	const ratio = Number(currentModelInfo.value?.windowTriggerRatio || displayedRunConfig.value?.windowTriggerRatio || 0.7);
	return contextWindow.value ? Math.round(contextWindow.value * ratio) : 0;
});
const contextPercent = computed(() => rolloverTriggerTokens.value ? Math.min(999, lastContextTokens.value * 100 / rolloverTriggerTokens.value) : 0);
const canCompact = computed(() => !isLocalConversation.value && !running.value && !compacting.value && contextStrategy.value === "model_summary" && contextUsage.value.known && contextPercent.value >= Number(displayedRunConfig.value?.manualCompactMinPercent ?? 50));
const contextUsedDisplay = computed(() => contextUsage.value.known ? fmtTokens(lastContextTokens.value) : "待实测");
const contextThresholdDisplay = computed(() => rolloverTriggerTokens.value ? fmtTokens(rolloverTriggerTokens.value) : "∞");
const contextWindowDisplay = computed(() => contextWindow.value ? fmtTokens(contextWindow.value) : "∞");
const contextPercentDisplay = computed(() => contextUsage.value.known && rolloverTriggerTokens.value ? `${contextPercent.value.toFixed(1)}%` : "—");
const contextDisplay = computed(() => {
	if (!rolloverTriggerTokens.value) return `${contextUsedDisplay.value} / ∞`;
	return `${contextUsedDisplay.value} / ${contextThresholdDisplay.value}（${contextPercentDisplay.value}）`;
});
const sessionLedgerUsage = computed(() => normalizeLedgerUsageBaseline(chatState.value?.usage || {}));
const totalTokenParts = computed(() => ledgerTokenParts(sessionLedgerUsage.value));
const totalTokens = computed(() => totalTokenParts.value.input + totalTokenParts.value.output);
const totalTokensDisplay = computed(() => fmtTokens(totalTokens.value));
const totalTokensDetail = computed(() => `${totalTokens.value.toLocaleString("en-US")} Tokens（输入 + 输出，缓存已包含在输入中）\n${tokenLine(totalTokenParts.value)}`);
const totalDurationMs = computed(() => {
	const liveMs = latestStatsPayload.value?.durationMs || lastStats.value?.durationMs || 0;
	return totalSessionDurationMs({
		turns: durationTurns.value,
		modelCalls: modelCallRows.value,
		modelCallsMs: chatState.value?.modelCallsMs ?? null,
		liveMs,
		timelineTotalDurationMs: chatState.value?.timelineTotalDurationMs,
		ledgerUsage: sessionLedgerUsage.value,
	});
});
const totalDurationDisplay = computed(() => totalDurationMs.value >= 3_600_000
	? fmtElapsedHoursClockMs(totalDurationMs.value)
	: headerDurationParts(totalDurationMs.value).map(({value, unit}) => value + unit).join(''));
watch(activeConversationUuid, () => { closeMore(); usageOpen.value = false; turnUsage.value = null; });
// Session/model_calls is the durable per-request billing ledger used by the
// sidebar and backend statistics. Timeline stats are per-turn presentation
// snapshots and may be partial, compacted, or replayed; never sum them as the
// conversation total.
const totalCostUsd = computed(() => Number(sessionLedgerUsage.value.cost_usd || 0));
const totalCostDisplay = computed(() => fmtUsageCost(totalCostUsd.value));
// The session sheet follows ledger updates. A completed turn supplies its own
// projected snapshot; neither scope may fall back to the other's counters.
const usageDetail = computed(() => turnUsage.value || {
	parts: totalTokenParts.value, costUsd: totalCostUsd.value, durationMs: totalDurationMs.value,
});
const canSend = computed(() => {
	if (sendPending.value || modelMutating.value || compacting.value || attachmentRestoring.value) return false;
	// An interjection carries its attachments to the model like a new turn does.
	return Boolean(draft.value.trim() || pendingAttachments.value.length);
});
const modelGroups = computed(() => {
	const q = modelQuery.value.trim().toLowerCase();
	const groups = new Map();
	for (const model of modelOptions.value) {
		const hay = `${model.key || ""} ${model.label || ""} ${model.provider || ""} ${model.protocol || ""}`.toLowerCase();
		if (q && !hay.includes(q)) continue;
		const key = model.provider || "default";
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(model);
	}
	return Array.from(groups.entries()).map(([provider, models]) => ({provider, models}));
});

function loadDraftStore() {
	if (typeof window === "undefined") return {};
	try {
		const parsed = JSON.parse(userStorage(window.localStorage).getItem(DRAFT_STORAGE_KEY) || "{}");
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function loadAgentPanelIntents() {
	if (typeof window === "undefined") return {};
	try {
		return normalizeAgentPanelIntents(JSON.parse(userStorage(window.sessionStorage).getItem(AGENT_PANEL_INTENT_STORAGE_KEY) || "{}"));
	} catch {
		return {};
	}
}

function saveAgentPanelIntents() {
	if (typeof window === "undefined") return;
	try {
		userStorage(window.sessionStorage).setItem(AGENT_PANEL_INTENT_STORAGE_KEY, JSON.stringify(normalizeAgentPanelIntents(detailOpen.value)));
	} catch {
		// sessionStorage may be unavailable; in-memory intent remains authoritative for this mount.
	}
}

function saveDraftStore(next, key) {
	draftByConversation.value = next;
	if (typeof window === "undefined") return;
	try {
		// The page assistant and main chat have independent in-memory drafts.
		// Persist just this key against the latest store, never a stale snapshot.
		const stored = loadDraftStore();
		if (Object.hasOwn(next, key)) stored[key] = next[key];
		else delete stored[key];
		userStorage(window.localStorage).setItem(DRAFT_STORAGE_KEY, JSON.stringify(stored));
		unsavedTextKeys.delete(key);
	} catch {
		// localStorage may be unavailable or full; in-memory drafts still work for this tab.
		if (next[key]) unsavedTextKeys.add(key);
		else unsavedTextKeys.delete(key);
	}
}

function draftKey(uuid = props.conversationUuid || chatState.value?.conversationUuid || "local:new") {
	return String(uuid || "local:new");
}

function setDraftForConversation(uuid, text) {
	const key = draftKey(uuid);
	const value = String(text || "");
	const next = {...draftByConversation.value};
	if (value.trim()) next[key] = value;
	else delete next[key];
	saveDraftStore(next, key);
}

function persistComposerDraft(value) {
	const pending = outboundSends.current;
	const preparing = pending && !pending.storageReleased && draftKey(pending.conversationUuid) === draftKey(props.conversationUuid);
	if (pending && draftKey(pending.conversationUuid) === draftKey(props.conversationUuid)) pending.editorDraft = value;
	setDraftForConversation(props.conversationUuid, preparing ? restoreOutboundDraft(pending.draftText, value) : value);
}

function restoreDraftForConversation(uuid = props.conversationUuid) {
	if (!componentMounted || draftKey(uuid) !== draftKey(props.conversationUuid)) return;
	restoringDraft.value = true;
	const pending = outboundSends.current;
	draft.value = pending && draftKey(pending.conversationUuid) === draftKey(uuid)
		? String(pending.editorDraft || "") : String(draftByConversation.value[draftKey(uuid)] || "");
	void restoreAttachmentsForConversation(uuid);
	nextTick(() => {
		restoringDraft.value = false;
		adjustComposerHeight();
	});
}

function clearDraftForConversation(uuid = props.conversationUuid) {
	setDraftForConversation(uuid, "");
}

function clearDraftAndAttachments() {
	const key = activeAttachmentKey();
	clearDraftForConversation();
	const hydration = attachmentHydrations.get(key);
	if (hydration) { hydration.cleared = true; hydration.dirty = true; }
	clearAttachments();
	void attachmentDrafts.remove(key);
}

function discardConversationDraft(conversationUuid) {
	const key = String(conversationUuid || "");
	if (!key) return;
	clearDraftForConversation(key);
	forgetExtensionDraft(key);
	if (key.startsWith("local:")) forgetLocalDraftChoices();
	// Deleting a conversation invalidates the read even if it is still off screen.
	attachmentHydrations.delete(draftKey(key));
	if (activeAttachmentKey() === draftKey(key)) attachmentRestoring.value = false;
	releaseStashedAttachments(key);
	void attachmentDrafts.remove(draftKey(key));
	if (draftKey(props.conversationUuid) === key) {
		draft.value = "";
		clearAttachments();
		adjustComposerHeight();
	}
}
async function savePropertyRunConfig(uuid, request) {
	if (uuid !== activeConversationUuid.value || isLocalConversation.value) return request();
	const finishMutation = beginModelMutation();
	try { return (await runConfigSaves.enqueue(uuid, request)).response; }
	finally { finishMutation(); }
}
const workDevicePicker = ref(null);
async function saveConversationWorkDevice(override) {
	if (running.value || loading.value || sendPending.value || modelMutating.value || compacting.value) throw new Error('会话忙，请稍后再试');
	if (!workDevicesEnabled.value) throw new Error(workDeviceError('servers_disabled'));
	if (isLocalConversation.value) {
		if (!await persistForProperties(override)) throw new Error('草稿状态已变化，请重试');
		return;
	}
	const uuid = activeConversationUuid.value;
	if (!uuid || uuid !== props.conversationUuid || !componentMounted || running.value || sendPending.value || !workDevicesEnabled.value) {
		throw new Error('会话状态已变化，未切换工作设备');
	}
	// Keep the first send behind the same save barrier as the model controls.
	const finishMutation = beginModelMutation();
	try { return await Api.setWorkDevice({conversationUuid: uuid}, override); }
	finally { finishMutation(); }
}
let propertyPersistence = null;
async function persistForProperties(override) {
	if (!isLocalConversation.value) return activeConversationUuid.value;
	if (propertyPersistence) return propertyPersistence;
	if (modelMutating.value || outboundSends.current) return;
	const finishMutation = beginModelMutation();
	propertyPersisting.value = true;
	propertyPersistence = (async () => {
		const sourceUuid = String(props.conversationUuid || '');
		const promoteApps = props.trackAppDraft?.();
		const folderId = props.folderId || '';
		const workDevice = newConversationWorkDevice(sourceUuid, props.variant, override);
		await ensureLocalRunDefaults();
		if (props.conversationUuid !== sourceUuid || (props.folderId || '') !== folderId || outboundSends.current) throw new Error('草稿状态已变化，请重试');
		const extensions = extensionDraft(sourceUuid);
		const submittedRunConfig = completeLocalRunConfig();
		const created = await Api.createConversation({title:'新会话',runConfig:submittedRunConfig,folderId,...workDevice,...(extensions ? {extensions} : {}),...(props.createExtras?.(sourceUuid) || {})});
		const uuid = created.conversation?.conversationUuid || created.state?.conversationUuid;
		if (!uuid) throw new Error('conversation_create_failed');
		forgetLocalDraftChoices();
		forgetExtensionDraft(sourceUuid);
		migrateAttachmentDraft(sourceUuid, uuid);
		promoteApps?.(uuid);
		if (props.conversationUuid === sourceUuid) {
			// Applying a property before the first send must bring the unsent text along with the files.
			setDraftForConversation(uuid, draft.value);
			localToServerTransitionUuid.value = uuid;
			chatState.value = mergeCreatedConversationState(chatState.value, created, uuid, submittedRunConfig);
			emit('conversation-created',uuid);
			await nextTick();
			if (props.conversationUuid === uuid) clearDraftForConversation(sourceUuid);
		} else emit('conversations-refresh');
		await nextTick(); return uuid;
	})().finally(() => { propertyPersistence = null; propertyPersisting.value = false; finishMutation(); });
	return propertyPersistence;
}
defineExpose({composerHeight, overviewWidth, refreshModelOptions, discardConversationDraft, focusPendingInteraction, captureMobileViewportAnchor, restoreMobileViewportAnchor, savePropertyRunConfig, persistForProperties, applyQuickPrompt, openResources: () => resources.value?.open(), focusComposer: () => focusComposer()});

function primaryModelInfo() {
	const preferred = currentPrimaryModelKey.value || primaryModelKey.value;
	return modelOptions.value.find((m) => m.key === preferred)
		|| modelOptions.value.find((m) => m.primary)
		|| modelOptions.value[0]
		|| null;
}

function applyDefaultLocalModel() {
	const model = primaryModelInfo();
	if (!model) {
		localModel.value = "";
		localThinking.value = DEFAULT_NEW_CONVERSATION_THINKING;
		localFast.value = false;
		localAgentModel.value = "";
		localAgentThinking.value = "";
		localAgentFast.value = null;
		return null;
	}
	localModel.value = model.key;
	localThinking.value = modelDefaultThinking(model);
	localFast.value = false;
	localAgentModel.value = "";
	localAgentThinking.value = "";
	localAgentFast.value = null;
	return model;
}

function applyLocalRunDefaults(defaults = {}) {
	localContextStrategy.value = defaults.contextStrategy === "model_summary" ? "model_summary" : "sliding_window";
	localImageOneTurn.value = normalizeImageOneTurn(defaults.imageOneTurn);
	localPromptTemplate.value = normalizePromptTemplate(defaults.promptTemplate);
	const main = modelOptions.value.find((item) => item.key === String(defaults.mainModel || "")) || primaryModelInfo();
	if (!main) return applyDefaultLocalModel();
	const mainLevels = modelThinkingLevels(main);
	const requestedThinking = String(defaults.mainThinkingLevel || "");
	localModel.value = main.key;
	localThinking.value = mainLevels.includes(requestedThinking) ? requestedThinking : (modelDefaultThinking(main) || "off");
	localFast.value = defaults.mainFastMode === true && Boolean(main.supportsFast);

	const requestedAgentModel = String(defaults.agentModel || "");
	const agentInfo = modelOptions.value.find((item) => item.key === requestedAgentModel) || null;
	localAgentModel.value = agentInfo ? requestedAgentModel : "";
	const effectiveAgentInfo = agentInfo || main;
	const agentLevels = modelThinkingLevels(effectiveAgentInfo);
	const requestedAgentThinking = String(defaults.agentThinkLevel || "");
	localAgentThinking.value = agentLevels.includes(requestedAgentThinking) ? requestedAgentThinking : "";
	if (defaults.agentFastMode === false) localAgentFast.value = false;
	else if (defaults.agentFastMode === true && effectiveAgentInfo?.supportsFast) localAgentFast.value = true;
	else localAgentFast.value = null;
	return main;
}

function completeLocalRunConfig() {
	return {
		contextStrategy: localContextStrategy.value,
		imageOneTurn: {...localImageOneTurn.value},
		promptTemplate: localPromptTemplate.value,
		mainModel: localModel.value,
		mainThinkingLevel: localThinking.value || "off",
		mainFastMode: Boolean(localFast.value),
		agentModel: localAgentModel.value || "",
		agentThinkLevel: localAgentThinking.value || "",
		agentFastMode: localAgentFast.value === true || localAgentFast.value === false ? localAgentFast.value : null,
	};
}

// Explicit draft choices last until the draft is sent, deleted or retargeted;
// navigating away and back to the same draft must not reset them, except that
// a folder which sets the main model owns the model settings on every visit.
const LOCAL_MODEL_CHOICE_FIELDS = ["mainModel", "mainThinkingLevel", "mainFastMode", "agentModel", "agentThinkLevel", "agentFastMode"];
function forgetLocalDraftChoices() {
	localDefaultsOverrides = {};
	localDefaultsOverridesFolderId = null;
	localDefaultsFolderId = null;
	localFolderDefaults = {};
}

function rememberLocalDraftChoices(patch, folderId) {
	localDefaultsOverrides = {...localDefaultsOverrides, ...patch};
	localDefaultsOverridesFolderId = folderId;
}

function leaveLocalDraft() {
	const folderModel = String(localFolderDefaults.mainModel || "");
	// An unavailable folder model falls back to the remembered defaults on the server.
	if (!folderModel || !modelOptions.value.some((m) => m.key === folderModel)) return;
	localDefaultsOverrides = Object.fromEntries(Object.entries(localDefaultsOverrides)
		.filter(([key]) => !LOCAL_MODEL_CHOICE_FIELDS.includes(key)));
}

function localAgentRunConfigSnapshot(mainModelKey, mainThinkingLevel) {
	const model = localAgentModel.value || "";
	const thinkLevel = localAgentThinking.value || "";
	const fastMode = localAgentFast.value === true || localAgentFast.value === false ? localAgentFast.value : null;
	const effectiveModel = model || mainModelKey || "";
	const info = modelOptions.value.find((m) => m.key === effectiveModel) || null;
	const levels = modelThinkingLevels(info);
	const defaultThinking = modelDefaultThinking(info) || "";
	const requestedThink = thinkLevel || mainThinkingLevel || "off";
	const supportedThink = levels.includes(requestedThink);
	const effectiveThink = supportedThink ? requestedThink : (defaultThinking || "off");
	const mainFast = Boolean(localFast.value);
	const effectiveFast = Boolean(info?.supportsFast) && (fastMode === null ? mainFast : fastMode === true);
	return {
		model,
		thinkLevel,
		fastMode,
		effective: {
			model: effectiveModel,
			thinkLevel: effectiveThink,
			thinkingLevels: levels,
			defaultThinkingLevel: defaultThinking,
			supportsThinking: levels.length > 0,
			fastMode: effectiveFast,
			fastSupported: Boolean(info?.supportsFast),
		},
	};
}

function syncLocalChatStateRunConfig(uuid = props.conversationUuid || "local:new") {
	if (!chatState.value || typeof chatState.value !== "object") return;
	const model = modelOptions.value.find((m) => m.key === localModel.value) || primaryModelInfo();
	const modelKey = localModel.value || model?.key || "";
	const thinking = localThinking.value || modelDefaultThinking(model) || "";
	const effectiveThinkingLevel = thinking || "off";
	const fast = Boolean(localFast.value && model?.supportsFast);
	chatState.value = {
		...chatState.value,
		conversationUuid: String(uuid || chatState.value.conversationUuid || "local:new"),
		contextStrategy: localContextStrategy.value || "sliding_window",
		model: modelKey,
		thinkingLevel: thinking,
		effectiveThinkingLevel,
		thinkingLevels: modelThinkingLevels(model),
		defaultThinkingLevel: modelDefaultThinking(model),
		fastMode: fast,
		effectiveFastMode: fast,
		fastSupported: Boolean(model?.supportsFast),
		agentRunConfig: localAgentRunConfigSnapshot(modelKey, effectiveThinkingLevel),
		imageOneTurn: {...localImageOneTurn.value},
		promptTemplate: localPromptTemplate.value,
		promptTemplateLocked: false,
		contextWindow: Number(model?.contextWindow || 0),
		rolloverTriggerTokens: Number(model?.rolloverTriggerTokens || 0),
		windowTriggerRatio: Number(model?.windowTriggerRatio || 0.7),
	};
}

async function loadLocalRunDefaults(uuid = props.conversationUuid) {
	const requestSeq = ++defaultsRequestSeq;
	const expectedUuid = String(uuid || "");
	const folderId = String(props.folderId || "");
	if (localDefaultsOverridesFolderId !== folderId) {
		forgetLocalDraftChoices();
		applyDefaultLocalModel();
	}
	localDefaultsFolderId = null;
	const pending = {uuid: expectedUuid, folderId, promise: null};
	localDefaultsLoading = pending;
	pending.promise = (async () => {
		try {
			const data = await Api.conversationDefaults(folderId ? {folderId} : {});
			if (requestSeq !== defaultsRequestSeq || props.conversationUuid !== expectedUuid || String(props.folderId || "") !== folderId || !isLocalConversation.value) return false;
			const defaults = data?.defaults || {};
			localFolderDefaults = data?.folderDefaults || {};
			localDefaultsFolderId = folderId;
			applyLocalRunDefaults({...defaults, ...localDefaultsOverrides});
			if (!outboundSends.current) syncLocalChatStateRunConfig(expectedUuid);
			return true;
		} catch {
			// Both temporary and project drafts must load their scoped defaults
			// before sending, never silently use a previous group's cost tier.
			return false;
		} finally {
			if (localDefaultsLoading === pending) localDefaultsLoading = null;
		}
	})();
	return pending.promise;
}

async function ensureLocalRunDefaults() {
	const folderId = String(props.folderId || "");
	if (!isLocalConversation.value || localDefaultsFolderId === folderId) return;
	const pending = localDefaultsLoading;
	const loaded = await (pending?.folderId === folderId && pending.uuid === String(props.conversationUuid || "")
		? pending.promise : loadLocalRunDefaults());
	if (!loaded) throw new Error("无法读取会话默认配置，请检查连接后重试");
}

function patchLocalRunDefaults(patch) {
	const expectedUuid = String(props.conversationUuid || "");
	const folderId = String(props.folderId || "");
	const task = localDefaultsSaveTail.then(() => {
		if (props.conversationUuid !== expectedUuid || String(props.folderId || '') !== folderId || !isLocalConversation.value) return null;
		return saveLocalRunDefaults(patch, expectedUuid, folderId);
	});
	// Like persisted conversations, drafts must send mutations in click order.
	// A failed request must not prevent the next explicit choice from saving.
	localDefaultsSaveTail = task.catch(() => {});
	return task;
}

async function saveLocalRunDefaults(patch, expectedUuid, folderId) {
	await ensureLocalRunDefaults();
	if (props.conversationUuid !== expectedUuid || String(props.folderId || "") !== folderId || !isLocalConversation.value) return null;
	defaultsRequestSeq += 1;
	// A draft choice belongs to this draft only: it must not reset the other
	// fields inherited from the folder or change later conversations' defaults.
	const choice = withModelSwitchDefaults(patch);
	applyLocalRunDefaults({...completeLocalRunConfig(), ...choice});
	const applied = completeLocalRunConfig();
	rememberLocalDraftChoices(Object.fromEntries(Object.keys(choice).map((key) => [key, applied[key]])), folderId);
	resetLocalConversationState(expectedUuid || "local:new");
	return applied;
}

// A newly picked model starts at its own default thinking level, and an Agent
// that follows the main model follows the main level again.
function withModelSwitchDefaults(patch) {
	const next = {...patch};
	if (Object.hasOwn(patch, "mainModel") && patch.mainModel !== localModel.value && !Object.hasOwn(patch, "mainThinkingLevel")) {
		next.mainThinkingLevel = "";
		if (!localAgentModel.value && !Object.hasOwn(patch, "agentThinkLevel")) next.agentThinkLevel = "";
	}
	if (Object.hasOwn(patch, "agentModel") && (patch.agentModel || "") !== localAgentModel.value && !Object.hasOwn(patch, "agentThinkLevel")) {
		next.agentThinkLevel = modelDefaultThinking(modelOptions.value.find((m) => m.key === patch.agentModel)) || "";
	}
	return next;
}

async function refreshFolderRunDefaults() {
	if (!isLocalConversation.value || outboundSends.current) return;
	const uuid = String(props.conversationUuid || "");
	const folderId = String(props.folderId || "");
	await loadOptions();
	const loaded = await loadLocalRunDefaults(uuid);
	if (loaded && isLocalConversation.value && props.conversationUuid === uuid && String(props.folderId || "") === folderId && !outboundSends.current) resetLocalConversationState(uuid);
}

function handleFolderPropertiesChanged(event) {
	const temporary = event?.detail?.folderId === "__temporary";
	if (isLocalConversation.value && Boolean(props.folderId) !== temporary) void refreshFolderRunDefaults();
}

function statsUsageSnapshot(stats = {}) {
	const last = stats?.lastUsage || {};
	return {
		last_input_tokens: Number(last.inputTokens || stats?.contextTokens || 0),
		last_cache_read_tokens: Number(last.cacheReadTokens || 0),
		last_cache_write_tokens: Number(last.cacheWriteTokens || 0),
	};
}

function mergeLedgerUsageIntoState(ledgerUsage = null) {
	if (!chatState.value) return false;
	const result = applyLedgerUsageSnapshot(chatState.value.usage || {}, ledgerUsage);
	if (!result.applied) return false;
	chatState.value = {...chatState.value, usage: result.usage};
	return true;
}

function mergeStatsUsageIntoState(opId, stats = {}) {
	const key = String(opId || "");
	if (!key || !chatState.value || !stats || typeof stats !== "object") return;
	// Per-turn usage remains presentation/context data. Session totals are replaced
	// only from the revisioned absolute sessions ledger, never added to task/stats.
	const next = statsUsageSnapshot(stats);
	const base = chatState.value.usage || {};
	const hasLedgerUsage = Boolean(stats.ledgerUsage && typeof stats.ledgerUsage === "object");
	const ledger = applyLedgerUsageSnapshot(base, stats.ledgerUsage);
	const ledgerCost = Number(stats?.ledgerCostUsd);
	const usageBase = ledger.applied ? ledger.usage : base;
	const canApplyLegacyLedgerCost = Number(usageBase.ledger_revision || 0) <= 0;
	const nextContextUsage = mergeStatsContextUsage(
		chatState.value.contextUsage,
		stats.contextUsage,
		{
			rolloverTriggerTokens: Number(chatState.value.rolloverTriggerTokens || 0),
		},
	);
	const usage = {
		...usageBase,
		last_input_tokens: next.last_input_tokens || Number(usageBase.last_input_tokens || 0),
		last_cache_read_tokens: next.last_cache_read_tokens || Number(usageBase.last_cache_read_tokens || 0),
		last_cache_write_tokens: next.last_cache_write_tokens || Number(usageBase.last_cache_write_tokens || 0),
		cost_usd: canApplyLegacyLedgerCost && !hasLedgerUsage && !ledger.applied && Number.isFinite(ledgerCost) && ledgerCost >= 0
			? ledgerCost
			: Number(usageBase.cost_usd || 0),
	};
	if (sameStatsFields(base, usage) && sameStatsFields(chatState.value.contextUsage, nextContextUsage)) return;
	chatState.value = {...chatState.value, contextUsage: nextContextUsage, usage};
}

function sameStatsFields(previous, next) {
	return previous === next || (previous && next && Object.keys(previous).length === Object.keys(next).length
		&& Object.keys(next).every(key => Object.hasOwn(previous, key) && Object.is(previous[key], next[key])));
}

function resetTimelinePagination(conversationUuid = "") {
	navigationPage.value = null;
	searchNavigationGeneration += 1;
	searchWindowActive.value = false;
	searchReturnPosition.value = null;
	searchBaseOperationIds.clear();
	searchAddedOperationIds.clear();
	searchLocating.value = false;
	searchOpen.value = false;
	if (searchHighlightTimer) window.clearTimeout(searchHighlightTimer);
	searchHighlightTimer = 0;
	timelinePageGeneration += 1;
	timelinePageInFlight.value = null;
	timelinePageConversationUuid = String(conversationUuid || "");
	timelinePageInitialized = false;
	hasMoreBefore.value = false;
	nextBeforeDisplaySeq.value = null;
	userScrollIntentAt = 0;
	touchScrollClientY = null;
	lastScrollerScrollTop = Number(scroller.value?.scrollTop || 0);
	toolDetailCache.reset(conversationUuid);
}

function resetOperationStore(conversationUuid = "") {
	reasoningBase = null;
	conversationStateRequests.invalidate();
	operationFrameBuffer.reset();
	pendingLiveUpdates = [];
	pendingLoadReplaceOperations = false;
	operationsById.value = new Map();
	orderedOpIds.value = [];
	revisionByOpId.value = new Map();
	lastFrameSeq.value = 0;
	resetTimelinePagination(conversationUuid);
}

function applyCommittedTurnDeletion(conversationUuid, deletedRootTurns = []) {
	forgetSnapshot(`chat:${conversationUuid}`);
	overviewFilesRevision.value++;
	const deleted = new Set((Array.isArray(deletedRootTurns) ? deletedRootTurns : []).map(String));
	const survivors = deleted.size ? orderedOperationsList().filter((op) => (
		!deleted.has(String(op.turnId || op.turnUuid || ""))
		&& !deleted.has(String(op.runRootTurnId || op.runRootTurnUuid || ""))
	)) : [];
	closeWs();
	loadRequestGeneration += 1;
	resetOperationStore(conversationUuid);
	replaceOperationSnapshots(survivors);
	messages.value = projectOperationMessages(survivors);
	chatState.value = {...(chatState.value || {}), operations: survivors, running: false, backgroundRunning: false};
	running.value = false;
	foregroundRunning.value = false;
	rootTurnRunning.value = false;
	clearActiveRun();
	lastStats.value = null;
	runStartedAt.value = 0;
	status.value = "就绪";
}

function clearUiCaches() {
	clearMarkdownCache();
	toolResultTabs.value = {};
	detailOpen.value = loadAgentPanelIntents();
	pendingSteering.value = [];
	promptSuggestions.value = {conversationUuid: "", items: []};
	pendingConfirmations.value = [];
	pendingInteractionFocus.value = null;
	confirmationSubmitting.value = {};
	confirmationErrors.value = {};
}

function resetLocalConversationState(uuid = props.conversationUuid || "local:new") {
	pinnedActiveTurnIndex = null;
	readingAnchor = null;
	activeTurnIndex.value = 0;
	closeWs();
	clearUiCaches();
	resetOperationStore(uuid);
	messages.value = [];
	lastStats.value = null;
	running.value = false;
	foregroundRunning.value = false;
	rootTurnRunning.value = false;
	clearActiveRun();
	runStartedAt.value = 0;
	status.value = "未发送";
	const model = currentModelInfo.value || primaryModelInfo();
	chatState.value = {
		conversationUuid: uuid,
		sessionUuid: "",
		contextStrategy: localContextStrategy.value || "sliding_window",
		model: localModel.value || model?.key || "",
		thinkingLevel: localThinking.value || modelDefaultThinking(model) || "",
		effectiveThinkingLevel: localThinking.value || modelDefaultThinking(model) || "off",
		thinkingLevels: modelThinkingLevels(model),
		defaultThinkingLevel: modelDefaultThinking(model),
		fastMode: localFast.value && Boolean(model?.supportsFast),
		effectiveFastMode: localFast.value && Boolean(model?.supportsFast),
		fastSupported: Boolean(model?.supportsFast),
		agentRunConfig: buildLocalAgentRunConfig(),
		contextWindow: Number(model?.contextWindow || 0),
		rolloverTriggerTokens: Number(model?.rolloverTriggerTokens || 0),
		windowTriggerRatio: Number(model?.windowTriggerRatio || 0.7),
		usage: normalizeLedgerUsageBaseline({}),
		modelCalls: [],
		toolCalls: [],
		operations: [],
		frameSeq: 0,
		facts: {latestFrameSeq: 0, activeForegroundTurnIds: [], activeBackgroundTurnIds: []},
		conversation: {conversationUuid: uuid, title: "新会话", currentStatus: "未发送"},
	};
}

function detailKey(...parts) {
	return parts.map((part) => String(part ?? "").replace(/[:\s]+/g, "_")).join(":");
}

function isDetailOpen(key) {
	const value = detailOpen.value[key];
	return value === true || value === "open" || value === "auto";
}

function setAgentPanelIntent(key, intent) {
	if (!key || !isAgentPanelDetailKey(key) || !["auto", "open", "closed"].includes(intent)) return;
	if (detailOpen.value[key] === intent) return;
	detailOpen.value = {...detailOpen.value, [key]: intent};
	saveAgentPanelIntents();
}

const DETAILS_REVEAL_SELECTOR = "details.tool-event:not(.reasoning-card), details.agent-tool-event";
const DETAILS_REVEAL_MARGIN_PX = 24;

function revealExpandedDetails(details) {
	if (!details?.matches?.(DETAILS_REVEAL_SELECTOR)) return;
	void nextTick().then(() => {
		window.requestAnimationFrame(() => {
			const scrollContainer = scroller.value;
			if (!scrollContainer || !details.isConnected || !details.open || !scrollContainer.contains(details)) return;
			const scrollerRect = scrollerViewportRect(scrollContainer);
			const detailsRect = details.getBoundingClientRect();
			const availableHeight = Math.max(0, scrollerRect.height - DETAILS_REVEAL_MARGIN_PX);
			const reducedMotion = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
			runProgrammaticScroll(() => {
				details.scrollIntoView({
					behavior: reducedMotion ? "auto" : "smooth",
					block: detailsRect.height <= availableHeight ? "center" : "start",
					inline: "nearest",
				});
			}, reducedMotion ? 120 : 700);
		});
	});
}

function onDetailsToggle(event, key) {
	const details = event?.currentTarget;
	const open = Boolean(details?.open ?? event?.target?.open);
	const wasOpen = isDetailOpen(key);
	if (isAgentPanelDetailKey(key)) {
		const currentIntent = detailOpen.value[key];
		// Setting :open from an automatic hydration can emit an untrusted toggle;
		// keep its `auto` provenance until the user explicitly clicks the summary.
		if (event?.isTrusted === false && currentIntent === "auto") return;
		setAgentPanelIntent(key, open ? "open" : "closed");
		if (open && !wasOpen) revealExpandedDetails(details);
		return;
	}
	if (open) {
		if (detailOpen.value[key]) return;
		detailOpen.value = {...detailOpen.value, [key]: true};
		revealExpandedDetails(details);
		return;
	}
	if (!detailOpen.value[key]) return;
	const next = {...detailOpen.value};
	delete next[key];
	detailOpen.value = next;
}

function applyAgentAutoOpenDecision(decision, conversationUuid) {
	if (decision.action === "pending") {
		agentAutoOpenPendingConversation = conversationUuid;
		return;
	}
	agentAutoOpenPendingConversation = "";
	if (decision.action === "open") setAgentPanelIntent(decision.key, "auto");
}

function hydrateAgentAutoOpenBoundary(conversationUuid, operations = [], runState = null) {
	const uuid = String(conversationUuid || "").trim();
	if (!uuid || uuid.startsWith("local:") || agentAutoOpenBoundaryConversation === uuid) return;
	agentAutoOpenBoundaryConversation = uuid;
	applyAgentAutoOpenDecision(decideAgentAutoOpen({
		conversationUuid: uuid,
		operations,
		runState: runState || deriveOperationRunState(operations),
		intents: detailOpen.value,
	}), uuid);
}

function consumePendingAgentAutoOpen(operations = [], runState = null) {
	const uuid = String(activeConversationUuid.value || "").trim();
	if (!uuid || agentAutoOpenPendingConversation !== uuid) return;
	const decision = decideAgentAutoOpen({
		conversationUuid: uuid,
		operations,
		runState: runState || deriveOperationRunState(operations),
		intents: detailOpen.value,
	});
	if (decision.action !== "pending") applyAgentAutoOpenDecision(decision, uuid);
}

function resetAgentAutoOpenBoundary() {
	agentAutoOpenBoundaryConversation = "";
	agentAutoOpenPendingConversation = "";
}

function onReasoningDetailsToggle(event, key, active) {
	if (!key) return;
	if (active) {
		if (event?.target && !event.target.open) event.target.open = true;
		return;
	}
	onDetailsToggle(event, key);
}

function focusPendingInteraction(target) {
	if (!target?.interactionId || target.conversationUuid !== props.conversationUuid) return;
	pendingInteractionFocus.value = {...target};
	void nextTick(tryFocusPendingInteraction);
}
function tryFocusPendingInteraction() {
	const target = pendingInteractionFocus.value;
	if (!target) return;
	if (target.conversationUuid !== props.conversationUuid) {
		pendingInteractionFocus.value = null;
		return;
	}
	if (loading.value || chatState.value?.conversationUuid !== target.conversationUuid) return;
	if (!pendingConfirmations.value.some(item => item.confirmationId === target.interactionId)) return;
	if (composer.value?.focusInteraction(target.interactionId)) pendingInteractionFocus.value = null;
}
watch(() => [props.conversationUuid, loading.value, chatState.value, pendingConfirmations.value], tryFocusPendingInteraction, {flush: "post"});

function normalizeConfirmations(list = []) {
	return Array.isArray(list) ? list.filter((item) => item?.confirmationId) : [];
}

function updatePendingConfirmations(list = []) {
	pendingConfirmations.value = normalizeConfirmations(list);
}

async function answerPendingConfirmation(item, answer = {}) {
	const confirmationId = item?.confirmationId;
	const conversationUuid = activeConversationUuid.value;
	if (!confirmationId || !conversationUuid || isLocalConversation.value
		|| chatState.value?.conversationUuid !== conversationUuid
		|| !pendingConfirmations.value.some(pending => pending.confirmationId === confirmationId)
		|| confirmationSubmitting.value[confirmationId]) return;
	const generation = conversationSwitchGeneration;
	const isCurrent = () => componentMounted && generation === conversationSwitchGeneration
		&& conversationUuid === props.conversationUuid;
	const submission = {confirmationId};
	pendingAnswers.add(submission);
	confirmationSubmitting.value = {...confirmationSubmitting.value, [confirmationId]: true};
	const nextErrors = {...confirmationErrors.value};
	delete nextErrors[confirmationId];
	confirmationErrors.value = nextErrors;
	try {
		await Api.answerConversationConfirmation(conversationUuid, confirmationId, {
			...answer,
			revision: interactionRevision(item),
		});
		if (!isCurrent()) {
			composer.value?.releaseParkedInteraction?.(confirmationId);
			return;
		}
		pendingConfirmations.value = pendingConfirmations.value.filter((x) => x.confirmationId !== confirmationId);
	} catch (error) {
		if (!isCurrent()) {
			if (isTerminalInteractionError(error)) composer.value?.releaseParkedInteraction?.(confirmationId);
			return;
		}
		const statusCode = Number(error?.response?.status || 0);
		const errorCode = interactionErrorCode(error);
		if (isTerminalInteractionError(error)) {
			pendingConfirmations.value = pendingConfirmations.value.filter((x) => x.confirmationId !== confirmationId);
			await load({conversationUuid, scrollMode: "preserve", manageLoading: false, fresh: true});
			return;
		}
		const message = apiError(error);
		confirmationErrors.value = {
			...confirmationErrors.value,
			[confirmationId]: statusCode === 400
				? `回答未能提交：${message || "请检查输入后重试。"}`
				: (statusCode === 409 && errorCode
					? `提交冲突：${message || errorCode}`
					: `提交失败：${message || "请稍后重试。"}`),
		};
	} finally {
		pendingAnswers.delete(submission);
		if (isCurrent()) {
			const nextSubmitting = {...confirmationSubmitting.value};
			delete nextSubmitting[confirmationId];
			confirmationSubmitting.value = nextSubmitting;
		}
	}
}

const attachmentDragActive = ref(false);
const attachmentDropBlockedReason = computed(() => contextEditorOpen.value ? "请先关闭上下文编辑器再添加附件" : "");
const attachmentDrop = createAttachmentDropHandlers({
	onFiles(files) {
		files.forEach(addAttachment);
		void focusComposer();
	},
	onWarning: message => ElMessage.warning(message),
	setActive: active => { attachmentDragActive.value = active; },
	blockedReason: () => attachmentDropBlockedReason.value,
});
watch(() => props.conversationUuid, attachmentDrop.reset);

function addAttachment(file) {
	const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
	const item = {id, file};
	pendingAttachments.value.push(item);
	if (file.type?.startsWith("image/")) attachmentPreviews.value[id] = URL.createObjectURL(file);
	persistActiveAttachments();
}

function attachMedia({detail}) {
	if (!(detail?.file instanceof File) || detail.key !== draftKey() || detail.key !== activeAttachmentKey()) return;
	if (attachmentDropBlockedReason.value) { detail.error = attachmentDropBlockedReason.value; return; }
	if (sendPending.value) { detail.error = "请等当前消息发送完成后再添加附件"; return; }
	addAttachment(detail.file);
	detail.error = "";
}

const warnedMemoryOnlyDraftIds = new Map();
function warnMemoryOnlyDrafts(key, attachments) {
	const skipped = planAttachmentDraftRecord(key, attachments).skipped;
	if (!skipped.length) { warnedMemoryOnlyDraftIds.delete(key); return; }
	let warned = warnedMemoryOnlyDraftIds.get(key);
	if (!warned) warnedMemoryOnlyDraftIds.set(key, warned = new Set());
	const skippedIds = new Set(skipped.map(item => item.id));
	for (const id of warned) if (!skippedIds.has(id)) warned.delete(id);
	const newlySkipped = skipped.filter(item => !warned.has(item.id));
	if (!newlySkipped.length) return;
	for (const item of newlySkipped) warned.add(item.id);
	ElMessage.warning({
		message: `${newlySkipped.length} 个未发送附件超过草稿存储上限，仅在当前页面有效；刷新或系统回收页面后需重新选择：${newlySkipped.map(item => item.fileName).join("、")}`,
		duration: 8000,
	});
}

async function removeAttachment(id) {
	const key = activeAttachmentKey();
	const item = pendingAttachments.value.find((entry) => entry.id === id);
	try {
		await ElMessageBox.confirm(`确定移除附件「${item?.file?.name || '未命名附件'}」吗？`, "移除附件", {
			confirmButtonText: "移除",
			cancelButtonText: "取消",
			type: "warning",
		});
	} catch {
		return;
	}
	// The confirmation may outlive a conversation switch. Edit its original owner.
	const active = key === attachmentsLoadedKey;
	const stash = attachmentsByConversation.get(key);
	const files = active ? pendingAttachments.value : (stash?.attachments || []);
	const previews = active ? attachmentPreviews.value : (stash?.previews || {});
	if (previews[id]) URL.revokeObjectURL(previews[id]);
	const next = {...previews};
	delete next[id];
	const attachments = files.filter((entry) => entry.id !== id);
	const hydration = attachmentHydrations.get(key);
	if (hydration) hydration.removed.add(id);
	if (active) {
		attachmentPreviews.value = next;
		pendingAttachments.value = attachments;
	} else if (stash) attachmentsByConversation.set(key, {...stash, attachments, previews: next});
	persistAttachmentList(key, attachments);
}

function clearAttachments({revoke = true} = {}) {
	if (revoke) {
		for (const id of Object.keys(attachmentPreviews.value)) URL.revokeObjectURL(attachmentPreviews.value[id]);
	}
	attachmentPreviews.value = {};
	pendingAttachments.value = [];
}

function activeAttachmentKey() {
	return attachmentsLoadedKey || draftKey();
}

function hasUnstoredDraft() {
	if (sendPending.value || unsavedTextKeys.size || contextEditor.value?.hasUnstoredDraft?.()) return true;
	const atRisk = (key, files) => files.some(item => !attachmentDrafts.canRestore(key, item.id));
	if (atRisk(activeAttachmentKey(), pendingAttachments.value)) return true;
	for (const [key, stash] of attachmentsByConversation) {
		if (atRisk(key, stash.attachments)) return true;
	}
	return false;
}

function guardDesktopDraft(event) {
	if (!event.isTrusted && (pendingAnswers.size || composer.value?.interactionBlockReason?.() || hasUnstoredDraft())) event.preventDefault();
}

function persistAttachmentList(key, attachments) {
	const pending = outboundSends.current;
	const sent = pending?.storageReleased && draftKey(pending.conversationUuid) === key
		? new Set(pending.attachments.map(item => item.id)) : new Set();
	const unsent = attachments.filter(item => !sent.has(item.id));
	warnMemoryOnlyDrafts(key, unsent);
	const hydration = attachmentHydrations.get(key);
	if (hydration) {
		// Do not overwrite the durable files with a not-yet-hydrated partial list.
		hydration.dirty = true;
		return;
	}
	void attachmentDrafts.save(key, unsent);
}

function persistActiveAttachments() {
	persistAttachmentList(activeAttachmentKey(), pendingAttachments.value);
}

function ensureAttachmentPreviews() {
	let previews = attachmentPreviews.value;
	for (const item of pendingAttachments.value) {
		if (previews[item.id] || !item.file?.type?.startsWith("image/")) continue;
		if (previews === attachmentPreviews.value) previews = {...previews};
		previews[item.id] = URL.createObjectURL(item.file);
	}
	if (previews !== attachmentPreviews.value) attachmentPreviews.value = previews;
}

// Switching away parks the composer's files under the conversation they were
// chosen for. Their preview URLs travel with them: revoking here would leave
// empty thumbnails when the user comes back.
function stashAttachmentsForConversation(uuid) {
	const key = draftKey(uuid);
	if (pendingAttachments.value.length) attachmentsByConversation.set(key, {attachments: pendingAttachments.value, previews: attachmentPreviews.value});
	else attachmentsByConversation.delete(key);
	pendingAttachments.value = [];
	attachmentPreviews.value = {};
	attachmentsLoadedKey = "";
}

function warnSkippedAttachments(skipped = []) {
	if (!skipped.length) return;
	ElMessage.warning({
		message: `${skipped.length} 个较大的附件无法在刷新后保留，请重新选择：${skipped.map((item) => item.fileName).join("、")}`,
		duration: 8000,
	});
}

async function restoreAttachmentsForConversation(uuid = props.conversationUuid) {
	const key = draftKey(uuid);
	if (!componentMounted || key !== draftKey(props.conversationUuid)) return;
	if (attachmentsLoadedKey === key) return attachmentHydrations.get(key)?.promise;
	if (attachmentsLoadedKey) stashAttachmentsForConversation(attachmentsLoadedKey);
	attachmentsLoadedKey = key;
	const stash = attachmentsByConversation.get(key);
	if (stash) {
		attachmentsByConversation.delete(key);
		pendingAttachments.value = stash.attachments;
		attachmentPreviews.value = stash.previews;
		ensureAttachmentPreviews();
		warnSkippedAttachments(stash.skipped);
	}
	const existing = attachmentHydrations.get(key);
	attachmentRestoring.value = Boolean(existing || !stash);
	if (existing) return existing.promise;
	if (stash) return;
	// One hydration per owner, even across A -> B -> A. Edits made meanwhile
	// are an overlay, not a replacement for the unread durable files.
	const hydration = {cleared: false, dirty: false, removed: new Set()};
	attachmentHydrations.set(key, hydration);
	hydration.promise = (async () => {
		const stored = await attachmentDrafts.load(key);
		if (attachmentHydrations.get(key) !== hydration) return;
		const active = componentMounted && attachmentsLoadedKey === key;
		const parked = attachmentsByConversation.get(key);
		const current = hydration.detached || (active ? pendingAttachments.value : (parked?.attachments || []));
		const known = new Set(current.map(item => item.id));
		const restored = hydration.cleared ? [] : stored.items.filter(item => !known.has(item.id) && !hydration.removed.has(item.id));
		const merged = [...current, ...restored];
		const skipped = hydration.cleared ? [] : stored.skipped;
		attachmentHydrations.delete(key);
		if (active) {
			pendingAttachments.value = merged;
			ensureAttachmentPreviews();
			attachmentRestoring.value = false;
			adjustComposerHeight();
			warnSkippedAttachments(skipped);
		} else if (componentMounted) {
			attachmentsByConversation.set(key, {attachments: merged, previews: parked?.previews || {}, skipped});
		}
		// Include both restored files and edits. A clear/delete never revives an
		// old snapshot; skipped-file warnings are consumed once on this page.
		if (hydration.dirty || skipped.length) persistAttachmentList(key, merged);
	})();
	return hydration.promise;
}

function detachAttachmentHydrations() {
	// SPA unmount may precede an IDB read. Finish its persistence without touching
	// the detached composer or creating preview URLs after teardown.
	for (const [key, hydration] of attachmentHydrations) {
		hydration.detached = [...(key === attachmentsLoadedKey
			? pendingAttachments.value : (attachmentsByConversation.get(key)?.attachments || []))];
	}
}

// The local draft just became a real conversation: the same files are still in
// the composer, since only a send receipt releases them. Move their storage key
// instead of parking them under the retired local id.
function migrateAttachmentDraft(from, to) {
	const fromKey = draftKey(from);
	const toKey = draftKey(to);
	if (!fromKey || !toKey || fromKey === toKey) return;
	const stash = attachmentsByConversation.get(fromKey);
	if (stash) {
		attachmentsByConversation.delete(fromKey);
		attachmentsByConversation.set(toKey, stash);
	}
	if (attachmentsLoadedKey === fromKey) attachmentsLoadedKey = toKey;
	if (uploadProgressByConversation.value[fromKey]) {
		const entries = {...uploadProgressByConversation.value};
		entries[toKey] = entries[fromKey];
		delete entries[fromKey];
		uploadProgressByConversation.value = entries;
	}
	void attachmentDrafts.move(fromKey, toKey);
}

// A send receipt belongs to the conversation that was sent to, which may no
// longer be the one on screen. The persisted copy must lose the sent files too,
// or a reload would offer them again.
function releaseSentAttachments(uuid, sentIds) {
	if (!sentIds.size) return;
	const key = draftKey(uuid);
	const keepPreviews = (previews) => Object.fromEntries(Object.entries(previews).filter(([id]) => !sentIds.has(id)));
	if (key === attachmentsLoadedKey) {
		pendingAttachments.value = pendingAttachments.value.filter((item) => !sentIds.has(item.id));
		attachmentPreviews.value = keepPreviews(attachmentPreviews.value);
	} else {
		const stash = attachmentsByConversation.get(key);
		if (stash) {
			const attachments = stash.attachments.filter((item) => !sentIds.has(item.id));
			if (attachments.length) attachmentsByConversation.set(key, {attachments, previews: keepPreviews(stash.previews)});
			else attachmentsByConversation.delete(key);
		}
	}
	void attachmentDrafts.removeItems(key, sentIds);
}

// Files whose send was released return to their own conversation's draft, even
// when the user has already moved on to another one.
function restoreReleasedAttachments(uuid, attachments = []) {
	const key = draftKey(uuid);
	if (key === attachmentsLoadedKey) {
		const known = new Set(pendingAttachments.value.map((item) => item.id));
		const added = attachments.filter((item) => !known.has(item.id));
		if (added.length) {
			pendingAttachments.value = [...pendingAttachments.value, ...added];
			ensureAttachmentPreviews();
		}
		// These files are draft again, so they are stored again even when they never
		// left the composer: sending had cleared their stored copy.
		persistActiveAttachments();
		return;
	}
	const stash = attachmentsByConversation.get(key);
	const parked = stash?.attachments || [];
	const known = new Set(parked.map((item) => item.id));
	const merged = [...parked, ...attachments.filter((item) => !known.has(item.id))];
	if (!merged.length) return;
	// Previews are recreated when this conversation is opened again; a conversation
	// off screen has no thumbnail to keep alive.
	attachmentsByConversation.set(key, {attachments: merged, previews: stash?.previews || {}});
	persistAttachmentList(key, merged);
}

function releaseStashedAttachments(uuid) {
	const key = draftKey(uuid);
	const stash = attachmentsByConversation.get(key);
	if (!stash) return;
	for (const url of Object.values(stash.previews)) if (url) URL.revokeObjectURL(url);
	attachmentsByConversation.delete(key);
}

function releaseAllStashedAttachments() {
	for (const key of [...attachmentsByConversation.keys()]) releaseStashedAttachments(key);
}

function queueSentAttachmentPreviewRevokes(urls = []) {
	for (const url of urls) {
		if (url) sentAttachmentPreviewUrls.add(url);
	}
}

function revokeSentAttachmentPreviewUrls() {
	for (const url of sentAttachmentPreviewUrls) URL.revokeObjectURL(url);
	sentAttachmentPreviewUrls.clear();
}

function maybeRevokeSentAttachmentPreviews() {
	const stillShowingLocalAttachment = messages.value.some((msg) => String(msg?.id || "").startsWith("local-"));
	if (!stillShowingLocalAttachment) revokeSentAttachmentPreviewUrls();
}

function localAttachmentPayload(items = pendingAttachments.value) {
	return items.map((item) => ({
		id: item.id,
		kind: String(item.file?.type || "").startsWith("image/") ? "image" : "file",
		fileName: item.file?.name || "attachment",
		mimeType: item.file?.type || "application/octet-stream",
		sizeBytes: item.file?.size || 0,
		previewUrl: attachmentPreviews.value[item.id] || "",
		contentUrl: attachmentPreviews.value[item.id] || "",
		inlinePreview: Boolean(attachmentPreviews.value[item.id]),
		local: true,
	}));
}

function adjustComposerHeight() {
	composer.value?.adjustHeight?.();
}

function onComposerHeightChange(height) {
	const next = Math.ceil(Number(height || 0));
	if (!Number.isFinite(next) || next <= 0 || next === composerHeight.value) return;
	const grew = next > composerHeight.value;
	composerHeight.value = next;
	if (!componentMounted || !autoScrollLocked.value) return;
	// The mobile keyboard can settle late. On desktop only follow actual loss
	// of the tail when a taller draft or attachment shrinks the reading area.
	const el = scroller.value;
	if (window.matchMedia('(max-width: 760px), (hover: none) and (pointer: coarse)').matches
		|| (grew && props.variant !== 'assistant' && el && el.scrollTop + el.clientHeight < el.scrollHeight)) {
		scheduleScrollBottom();
	}
}

async function focusComposer() {
	await nextTick();
	await composer.value?.focus?.();
}

function closeComposerMenus() {
	modelMenuOpen.value = false;
}

async function onConsoleClick(event) {
	const target = event?.target;
	const button = target?.closest?.(".md-code-copy");
	if (!button) return;
	event.preventDefault();
	event.stopPropagation();
	const block = button.closest?.(".md-code-block");
	const code = block?.querySelector?.("pre code")?.innerText || "";
	if (!code) return;
	try {
		await copyTextToClipboard(code);
		const oldText = button.textContent || "复制";
		button.textContent = "已复制";
		button.classList.add("copied");
		window.setTimeout(() => {
			button.textContent = oldText;
			button.classList.remove("copied");
		}, 1200);
	} catch {
		ElMessage.error("复制失败");
	}
}

function refreshModelOptions() {
	optionsStale = true;
	return loadOptions();
}

async function loadOptions() {
	if (optionsLoadPromise) return optionsLoadPromise;
	if (!optionsStale && modelOptions.value.length) return;
	optionsLoading.value = true;
	optionsLoadPromise = (async () => {
		try {
			// A save in the settings window can overtake an in-flight read.
			let data;
			do {
				optionsStale = false;
				data = await Api.rathOptions();
			} while (optionsStale && componentMounted);
			modelOptions.value = Array.isArray(data.models) ? data.models : [];
			primaryModelKey.value = String(data.primaryModel || "");
			currentPrimaryModelKey.value = String(data.currentModel || data.primaryModel || "");
			if (Array.isArray(data.thinkLevels)) thinkLevels.value = data.thinkLevels.filter(Boolean);
			if (isLocalConversation.value && !localModel.value) {
				const model = applyDefaultLocalModel();
				if (model) {
					chatState.value = {
						...(chatState.value || {}),
						model: model.key,
						thinkingLevel: localThinking.value,
						effectiveThinkingLevel: localThinking.value || "off",
						thinkingLevels: modelThinkingLevels(model),
						defaultThinkingLevel: modelDefaultThinking(model),
						fastMode: false,
						effectiveFastMode: false,
						fastSupported: Boolean(model.supportsFast),
						rolloverTriggerTokens: Number(model.rolloverTriggerTokens || 0),
						windowTriggerRatio: Number(model.windowTriggerRatio || 0.7),
					};
				}
			}
		} catch (error) {
			optionsStale = true;
			ElMessage.error(apiError(error));
		} finally {
			optionsLoading.value = false;
			optionsLoadPromise = null;
		}
	})();
	return optionsLoadPromise;
}

async function toggleModelMenu() {
	modelMenuOpen.value = !modelMenuOpen.value;
	if (modelMenuOpen.value) await loadOptions();
}

function isRunConfigInteractionCurrent(conversationUuid, localAtRequest) {
	return Boolean(
		componentMounted
		&& String(props.conversationUuid || "") === String(conversationUuid || "")
		&& isLocalConversation.value === Boolean(localAtRequest)
	);
}

function beginModelMutation() {
	const key = modelMutationKey();
	const pending = modelMutationCounts.value;
	let finished = false;
	pending.set(key, Number(pending.get(key) || 0) + 1);
	return () => {
		if (finished) return;
		finished = true;
		const remaining = Math.max(0, Number(pending.get(key) || 0) - 1);
		if (remaining) pending.set(key, remaining);
		else pending.delete(key);
	};
}

async function selectContextStrategy(strategy) {
	if (strategySaving.value || !["sliding_window", "model_summary"].includes(strategy)) return;
	const uuid = String(activeConversationUuid.value || "");
	const local = isLocalConversation.value;
	strategySaving.value = true;
	try {
		if (local) await patchLocalRunDefaults({contextStrategy: strategy});
		else await runConfigSaves.enqueue(uuid, () => Api.conversationSetContextStrategy(uuid, strategy));
		if (isRunConfigInteractionCurrent(uuid, local)) ElMessage.success(`已切换${strategy === "model_summary" ? "模型摘要" : "滑动窗口"}${running.value ? "，下个安全边界生效" : ""}`);
	} catch (error) {
		if (isRunConfigInteractionCurrent(uuid, local)) ElMessage.error(apiError(error));
	} finally { strategySaving.value = false; }
}

async function selectImageOneTurn(patch) {
	if (imageOneTurnSaving.value || !patch || typeof patch !== "object") return;
	const uuid = String(activeConversationUuid.value || "");
	const local = isLocalConversation.value;
	imageOneTurnSaving.value = true;
	try {
		if (local) await patchLocalRunDefaults({imageOneTurn: {...imageOneTurn.value, ...patch}});
		else await runConfigSaves.enqueue(uuid, () => Api.conversationSetImageOneTurn(uuid, patch));
	} catch (error) {
		if (isRunConfigInteractionCurrent(uuid, local)) ElMessage.error(apiError(error));
	} finally { imageOneTurnSaving.value = false; }
}

async function selectPromptTemplate(value) {
	if (promptTemplateSaving.value || promptTemplateLocked.value || propertyPersistence || outboundSends.current) return;
	const uuid = String(activeConversationUuid.value || "");
	const local = isLocalConversation.value;
	const id = normalizePromptTemplate(value);
	const finishMutation = beginModelMutation();
	promptTemplateSaving.value = true;
	try {
		if (local) await patchLocalRunDefaults({promptTemplate: id});
		else await runConfigSaves.enqueue(uuid, () => Api.conversationSetPromptTemplate(uuid, id));
	} catch (error) {
		if (isRunConfigInteractionCurrent(uuid, local)) ElMessage.error(apiError(error));
	} finally { promptTemplateSaving.value = false; finishMutation(); }
}

async function compactContext() {
	if (!canCompact.value) return;
	const uuid = String(activeConversationUuid.value || "");
	compactingUuid.value = uuid;
	try {
		const data = await Api.conversationCompact(uuid);
		if (data?.ok === false) throw new Error(data.message || data.error || "压缩失败");
		if (!isRunConfigInteractionCurrent(uuid, false)) return;
		await load({fresh: true});
		ElMessage.success("上下文压缩完成");
	} catch (error) {
		if (isRunConfigInteractionCurrent(uuid, false)) ElMessage.error(apiError(error));
	} finally { if (compactingUuid.value === uuid) compactingUuid.value = ""; }
}

async function selectModel(model) {
	const wasRunning = running.value;
	const conversationUuid = String(activeConversationUuid.value || "");
	const localAtRequest = isLocalConversation.value;
	const finishMutation = beginModelMutation();
	const switchNow = async () => {
		let applied = true;
		let nextRun = wasRunning;
		if (localAtRequest) {
			await patchLocalRunDefaults({mainModel: model.key});
		} else if (conversationUuid) {
			const outcome = await runConfigSaves.enqueue(
				conversationUuid,
				() => Api.conversationSetModel(conversationUuid, model.key),
			);
			applied = outcome.applied;
			nextRun = outcome.response?.nextRun ?? wasRunning;
		} else throw new Error("conversation_required");
		if (!applied || !isRunConfigInteractionCurrent(conversationUuid, localAtRequest)) return;
		modelQuery.value = "";
		ElMessage.success(nextRun ? `已保存模型：${model.key}，下一轮运行生效` : `已切换模型：${model.key}`);
	};
	try {
		await switchNow();
	} catch (error) {
		if (!isRunConfigInteractionCurrent(conversationUuid, localAtRequest)) return;
		const code = apiError(error);
		if (code === "run_is_active") ElMessage.warning("当前有运行中的任务，结束后再切换模型");
		else ElMessage.error(code);
	} finally {
		finishMutation();
	}
}

async function selectThinking(level) {
	const wasRunning = running.value;
	if (!supportsThinking.value || !currentThinkLevels.value.includes(level)) return;
	const conversationUuid = String(activeConversationUuid.value || "");
	const localAtRequest = isLocalConversation.value;
	try {
		let applied = true;
		if (localAtRequest) {
			await patchLocalRunDefaults({mainThinkingLevel: level});
		} else if (conversationUuid) {
			const outcome = await runConfigSaves.enqueue(
				conversationUuid,
				() => Api.conversationSetThinking(conversationUuid, level),
			);
			applied = outcome.applied;
		} else {
			throw new Error("conversation_required");
		}
		if (!applied || !isRunConfigInteractionCurrent(conversationUuid, localAtRequest)) return;
		if (wasRunning) ElMessage.success("思考强度已保存，下一次调用生效");
	} catch (error) {
		if (isRunConfigInteractionCurrent(conversationUuid, localAtRequest)) ElMessage.error(apiError(error));
	}
}

async function toggleFastMode() {
	const wasRunning = running.value;
	if (!fastSupported.value) return;
	const next = !currentFast.value;
	const conversationUuid = String(activeConversationUuid.value || "");
	const localAtRequest = isLocalConversation.value;
	try {
		let applied = true;
		if (localAtRequest) {
			await patchLocalRunDefaults({mainFastMode: next});
		} else if (conversationUuid) {
			const outcome = await runConfigSaves.enqueue(
				conversationUuid,
				() => Api.conversationSetFast(conversationUuid, next),
			);
			applied = outcome.applied;
		} else throw new Error("conversation_required");
		if (!applied || !isRunConfigInteractionCurrent(conversationUuid, localAtRequest)) return;
		ElMessage.success(wasRunning ? "Fast 模式已保存，下一次调用生效" : (next ? "Fast 模式已开启" : "Fast 模式已关闭"));
	} catch (error) {
		if (isRunConfigInteractionCurrent(conversationUuid, localAtRequest)) ElMessage.error(apiError(error));
	}
}

function buildLocalAgentRunConfig(overrides = {}) {
	const model = overrides.model !== undefined ? overrides.model : localAgentModel.value;
	const thinkLevel = overrides.thinkLevel !== undefined ? overrides.thinkLevel : localAgentThinking.value;
	const fastMode = overrides.fastMode !== undefined ? overrides.fastMode : localAgentFast.value;
	const effectiveModel = model || currentModel.value || "";
	const info = modelOptions.value.find((m) => m.key === effectiveModel) || null;
	const levels = Array.isArray(info?.thinkingLevels) ? info.thinkingLevels.filter(Boolean) : [];
	const defaultThinking = modelDefaultThinking(info) || "";
	// Local refs are updated before resetLocalConversationState replaces chatState.
	// Do not inherit effectiveThinking here: it can still describe the previous state.
	const mainInfo = currentModelInfo.value;
	const mainLevels = modelThinkingLevels(mainInfo);
	const mainThinking = mainLevels.includes(localThinking.value)
		? localThinking.value : (modelDefaultThinking(mainInfo) || "off");
	const requestedThink = thinkLevel || mainThinking;
	const supportedThink = levels.includes(requestedThink);
	const resolvedThink = supportedThink ? requestedThink : (defaultThinking || "off");
	const supportsFast = Boolean(info?.supportsFast);
	const resolvedFast = fastMode === true ? supportsFast : (fastMode === false ? false : Boolean(currentFast.value && supportsFast));
	return {
		model: model || "",
		thinkLevel: thinkLevel || "",
		fastMode: fastMode === true || fastMode === false ? fastMode : null,
		effective: {
			model: effectiveModel,
			thinkLevel: resolvedThink,
			fastMode: resolvedFast,
			fastSupported: supportsFast,
			thinkingLevels: levels,
			defaultThinkingLevel: defaultThinking,
			supportsThinking: levels.length > 0,
			source: {
				model: model ? "conversation" : "main",
				thinkLevel: supportedThink ? (thinkLevel ? "conversation" : "main") : "model_default",
				fastMode: fastMode === true || fastMode === false ? "conversation" : "main",
			},
		},
	};
}

async function saveAgentRunConfig(patch, successText) {
	const wasRunning = running.value;
	const conversationUuid = String(activeConversationUuid.value || "");
	const localAtRequest = isLocalConversation.value;
	try {
		let applied = true;
		if (localAtRequest) {
			const defaultsPatch = {};
			if (patch.model !== undefined) defaultsPatch.agentModel = patch.model || "";
			if (patch.thinkLevel !== undefined) defaultsPatch.agentThinkLevel = patch.thinkLevel || "";
			if (patch.fastMode !== undefined) defaultsPatch.agentFastMode = patch.fastMode;
			await patchLocalRunDefaults(defaultsPatch);
		} else if (conversationUuid) {
			const outcome = await runConfigSaves.enqueue(
				conversationUuid,
				() => Api.conversationSetAgentRunConfig(conversationUuid, patch),
			);
			applied = outcome.applied;
		} else {
			throw new Error("conversation_required");
		}
		if (!applied || !isRunConfigInteractionCurrent(conversationUuid, localAtRequest)) return;
		ElMessage.success(wasRunning ? `${successText}，下一次新 Agent 生效` : successText);
	} catch (error) {
		if (isRunConfigInteractionCurrent(conversationUuid, localAtRequest)) ElMessage.error(apiError(error));
	}
}

async function selectAgentModel(modelKey) {
	await saveAgentRunConfig({model: modelKey || ""}, modelKey ? `Agent 模型已设为 ${modelKey}` : "Agent 模型已跟随主模型");
	if (modelQuery.value) modelQuery.value = "";
}

async function selectAgentThinking(level) {
	await saveAgentRunConfig({thinkLevel: level || ""}, level ? `Agent 思考已设为 ${level}` : "Agent 思考已跟随主会话");
}

async function selectAgentFast(mode) {
	if (mode === true && !agentFastSupported.value) return;
	const text = mode === true ? "Agent Fast 已开启" : (mode === false ? "Agent Fast 已关闭" : "Agent Fast 已跟随主会话");
	await saveAgentRunConfig({fastMode: mode}, text);
}

function applyQuickPrompt(text) {
	draft.value = draft.value ? `${draft.value}\n${text}` : text;
	adjustComposerHeight();
	void focusComposer();
}

function activeToolResultIndex(event) {
	const key = toolResultKey(event);
	const total = toolBatchSize(event);
	const idx = Number(toolResultTabs.value[key] || 0);
	return Math.min(Math.max(0, idx), Math.max(0, total - 1));
}

function activeToolResult(event) {
	return toolResultForIndex(event, activeToolResultIndex(event));
}

function selectToolResult(event, idx) {
	const key = toolResultKey(event);
	toolResultTabs.value = {...toolResultTabs.value, [key]: idx};
}

function msgTime(msg) {
	return Number(msg?.createdAt || msg?.created_at || 0);
}

function eventTime(event) {
	return msgTime(event.message) || msgTime(event.result) || 0;
}

function buildTurns(list) {
	const out = [];
	let current = null;
	
	function ensureTurn() {
		if (!current) current = {id: `orphan-${out.length}`, user: null, events: [], startAt: 0, endAt: 0};
		return current;
	}
	
	function flush() {
		if (current) {
			if (!current.startAt) current.startAt = current.events.map(eventTime).find(Boolean) || 0;
			out.push(current);
		}
		current = null;
	}
	
	for (const msg of list) {
		if (msg.role === "user") {
			flush();
			current = {
				id: msg.id || `turn-${out.length}`,
				turnUuid: String(msg.turnUuid || msg.turn_uuid || "").trim(),
				user: msg,
				events: [],
				startAt: msgTime(msg),
				endAt: 0,
				queuedSteering: Boolean(msg.queuedSteering)
			};
			continue;
		}
		const turn = ensureTurn();
		appendAssistantEvent(turn, msg);
	}
	flush();
	return out.map((turn, idx) => ({
		...turn,
		endAt: out[idx + 1]?.startAt || 0,
		isLatest: idx === out.length - 1,
	}));
}

function mergeTurnLocalStats(turn, stats) {
	if (!stats) return;
	turn.localStats = turn.localStats ? combineControllerAndAgentStats(turn.localStats, stats) : stats;
}

function appendAssistantEvent(turn, msg) {
	if (msg.continuedBySteering) turn.continuedBySteering = true;
	if (msg.queuedSteering) turn.queuedSteering = true;
	if (Array.isArray(msg.localTimeline) && msg.localTimeline.length) {
		for (const event of msg.localTimeline) turn.events.push(event);
		mergeTurnLocalStats(turn, msg.localStats);
		return;
	}
	mergeTurnLocalStats(turn, msg.localStats);
	const calls = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
	const content = answerContent(msg.content || "");
	const cleanMsg = content === String(msg.content || "") ? msg : {...msg, content};
	const text = String(content || "").trim();
	if (msg.role === "assistant" && calls.length) {
		// Assistant messages may legitimately contain visible text before the
		// model starts tool calls.  Keep that pre-tool text in the timeline so the
		// UI does not appear to "swallow" content when the following tool/reasoning
		// block arrives.  The tool_calls themselves are rendered as separate cards.
		if (text || msg.reasoning || msg.presentations?.length) turn.events.push({
			kind: "answer",
			message: {...cleanMsg, content: text, toolCalls: []}
		});
		for (const call of calls) {
			turn.events.push({
				kind: "tool",
				calls: [call],
				toolName: callName(call),
				message: msg,
				result: null,
				results: []
			});
		}
		return;
	}
	if (msg.role === "assistant" && !msg.presentations?.length && /^调用工具[:：]/.test(plainText(text))) {
		const name = plainText(text).replace(/^调用工具[:：]\s*/, "").split(/[\s,，、]/)[0] || "Tool";
		turn.events.push({
			kind: "tool",
			calls: [{name, arguments: ""}],
			toolName: name,
			message: msg,
			result: null,
			results: []
		});
		return;
	}
	if (msg.role === "tool") {
		const name = msg.name || "Tool";
		const toolCallId = msg.toolCallId || msg.tool_call_id || "";
		const pending = [...turn.events].reverse().find((event) => {
			if (event.kind !== "tool") return false;
			const results = toolResultItems(event);
			if (toolCallId) return event.calls.some((call) => toolCallIdOf(call) === String(toolCallId)) && !results.some((item) => toolCallIdOf(item) === String(toolCallId));
			return (!event.toolName || event.toolName === name || event.calls.some((call) => callName(call) === name)) && results.length < Math.max(1, event.calls.length);
		});
		if (pending) {
			pending.results = [...(pending.results || []), msg];
			pending.result = pending.results[0] || msg;
		} else {
			turn.events.push({
				kind: "tool",
				calls: [{id: toolCallId, name, arguments: ""}],
				toolName: name,
				message: null,
				result: msg,
				results: [msg]
			});
		}
		return;
	}
	if (text || msg.reasoning || msg.live || msg.presentations?.length) turn.events.push({kind: "answer", message: cleanMsg});
}

function usageSum(a = {}, b = {}) {
	return {
		inputTokens: Number(a.inputTokens || 0) + Number(b.inputTokens || 0),
		outputTokens: Number(a.outputTokens || 0) + Number(b.outputTokens || 0),
		cacheReadTokens: Number(a.cacheReadTokens || 0) + Number(b.cacheReadTokens || 0),
		cacheWriteTokens: Number(a.cacheWriteTokens || 0) + Number(b.cacheWriteTokens || 0),
		totalTokens: Number(a.totalTokens || 0) + Number(b.totalTokens || 0),
	};
}

function taskWallDurationMs(task = {}) {
	const direct = Number(task?.durationMs || task?.duration_ms || 0);
	if (direct > 0) return direct;
	const started = Number(task?.startedAtMs || task?.started_at_ms || 0);
	const finished = Number(task?.finishedAtMs || task?.finished_at_ms || 0);
	return started > 0 && finished > started ? finished - started : 0;
}

function maxAgentDurationForTurn(turn) {
	let maxMs = 0;
	for (const event of turn?.events || []) {
		for (const task of agentTasks(event)) {
			maxMs = Math.max(maxMs, taskWallDurationMs(task));
		}
	}
	return maxMs;
}

function reconcileStatsWithAgentCards(turn, stats) {
	if (!stats) return stats;
	const tasks = [];
	for (const event of turn?.events || []) tasks.push(...agentTasks(event));
	const reconciled = reconcileAgentTaskUsage(stats, tasks);
	const agentDurationMs = maxAgentDurationForTurn(turn);
	if (!agentDurationMs || agentDurationMs <= Number(reconciled.durationMs || 0)) return reconciled;
	return {
		...reconciled,
		durationMs: agentDurationMs,
		avgTps: agentDurationMs > 0
			? (Number(reconciled?.usage?.outputTokens || 0) + Number(reconciled?.expertUsage?.outputTokens || 0)) * 1000 / agentDurationMs
			: Number(reconciled.avgTps || 0),
		agentDurationReconciled: true,
	};
}

function combineControllerAndAgentStats(controller, current) {
	if (!controller || !current) return current || controller || null;
	const totalDuration = Number(controller.durationMs || 0) + Number(current.durationMs || 0);
	const usage = usageSum(controller.usage, current.usage);
	const expertUsage = usageSum(controller.expertUsage, current.expertUsage);
	const outputForTps = Number(usage.outputTokens || 0) + Number(expertUsage.outputTokens || 0);
	const positiveMin = [controller.minTps, current.minTps].map((n) => Number(n || 0)).filter((n) => n > 0);
	return {
		...controller,
		...current,
		durationMs: totalDuration,
		reasoningMs: Number(controller.reasoningMs || 0) + Number(current.reasoningMs || 0),
		modelCalls: Number(controller.modelCalls || 0) + Number(current.modelCalls || 0),
		modelOk: Number(controller.modelOk || 0) + Number(current.modelOk || 0),
		modelRetry: Number(controller.modelRetry || 0) + Number(current.modelRetry || 0),
		modelFail: Number(controller.modelFail || 0) + Number(current.modelFail || 0),
		toolCalls: Number(controller.toolCalls || 0) + Number(current.toolCalls || 0),
		expertModelCalls: Number(controller.expertModelCalls || 0) + Number(current.expertModelCalls || 0),
		expertToolCalls: Number(controller.expertToolCalls || 0) + Number(current.expertToolCalls || 0),
		expertTasks: Number(controller.expertTasks || 0) + Number(current.expertTasks || 0),
		contextTokens: Number(current.contextTokens || 0) || Number(controller.contextTokens || 0),
		contextWindow: Number(current.contextWindow || 0) || Number(controller.contextWindow || 0),
		usage,
		expertUsage,
		costUsd: Number(controller.costUsd || 0) + Number(current.costUsd || 0),
		...combineTimingStats(controller, current),
		avgTps: totalDuration > 0 ? outputForTps * 1000 / totalDuration : Number(current.avgTps || controller.avgTps || 0),
		peakTps: Math.max(Number(controller.peakTps || 0), Number(current.peakTps || 0)),
		minTps: positiveMin.length ? Math.min(...positiveMin) : 0,
		combinedControllerStats: true,
	};
}

function shouldCombineControllerStats(turn, prevTurn) {
	if (!turn?.stats || !prevTurn?.stats) return false;
	if (plainText(turn.user?.content || "") || turn.user?.continuation) return false;
	return Number(turn.stats.expertTasks || turn.stats.expertToolCalls || 0) > 0;
}

function attachTurnStats(turnList, modelRows, toolRows) {
	const modelBuckets = bucketRowsByTurn(turnList, modelRows);
	const toolBuckets = bucketRowsByTurn(turnList, toolRows);
	const withStats = turnList.map((turn, idx) => {
		const stats = turn.localStats || statsForTurn(turn, modelBuckets[idx] || [], toolBuckets[idx] || []);
		return {
			...turn,
			// No assistant content was produced: retain the user turn and stop state,
			// without projecting a duration-only assistant reply.
			stats: turn.events.length ? reconcileStatsWithAgentCards(turn, stats) : null,
		};
	});
	return withStats.map((turn, idx) => shouldCombineControllerStats(turn, withStats[idx - 1])
		? {...turn, stats: combineControllerAndAgentStats(withStats[idx - 1].stats, turn.stats)}
		: turn);
}

function inTurn(row, turn) {
	const ts = Number(row?.created_at || row?.createdAt || 0);
	if (!ts || !turn.startAt) return false;
	if (ts < turn.startAt) return false;
	return !turn.endAt || ts < turn.endAt;
}

function bucketRowsByTurn(turnList = [], rows = []) {
	const buckets = turnList.map(() => []);
	if (!turnList.length || !Array.isArray(rows) || !rows.length) return buckets;
	let idx = 0;
	for (const row of rows) {
		const ts = Number(row?.created_at || row?.createdAt || 0);
		if (!ts) continue;
		while (idx < turnList.length - 1 && turnList[idx]?.endAt && ts >= turnList[idx].endAt) idx += 1;
		for (let probe = idx; probe < turnList.length; probe += 1) {
			const turn = turnList[probe];
			if (inTurn(row, turn)) {
				buckets[probe].push(row);
				idx = probe;
				break;
			}
			if (turn?.startAt && ts < turn.startAt) break;
		}
	}
	return buckets;
}

function rowMetric(row, key, fallback = 0) {
	const value = row?.[key];
	if (value === undefined || value === null || value === "") return fallback;
	return Number(value || 0);
}

function statsForTurn(turn, modelRows, toolRows) {
	const models = modelRows.filter((row) => inTurn(row, turn));
	const tools = toolRows.filter((row) => inTurn(row, turn));
	if (!models.length && !tools.length) return null;
	const last = models.at(-1) || {};
	const usageRows = models.reduce((acc, row) => {
		acc.inputTokens += Number(row.input_tokens || 0);
		acc.outputTokens += Number(row.output_tokens || 0);
		acc.cacheReadTokens += Number(row.cache_read_tokens || 0);
		acc.cacheWriteTokens += Number(row.cache_write_tokens || 0);
		acc.totalTokens += Number(row.input_tokens || 0) + Number(row.output_tokens || 0) + Number(row.cache_read_tokens || 0) + Number(row.cache_write_tokens || 0);
		return acc;
	}, {inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0});
	const expertUsageRows = models.reduce((acc, row) => {
		acc.inputTokens += Number(row.expert_input_tokens || 0);
		acc.outputTokens += Number(row.expert_output_tokens || 0);
		acc.cacheReadTokens += Number(row.expert_cache_read_tokens || 0);
		acc.cacheWriteTokens += Number(row.expert_cache_write_tokens || 0);
		return acc;
	}, {inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0});
	const modelCalls = models.reduce((sum, row) => sum + rowMetric(row, "model_call_count", 1), 0);
	const modelOk = models.reduce((sum, row) => sum + rowMetric(row, "model_ok_count", row.status === "ok" ? 1 : 0), 0);
	const totalMs = models.reduce((sum, row) => sum + Number(row.total_time_ms || 0), 0);
	const positiveMinTps = models.map((row) => Number(row.min_tps || 0)).filter((n) => n > 0);
	const expertToolCalls = models.reduce((sum, row) => sum + Number(row.expert_tool_calls || 0), 0);
	const lastContext = Number(last.last_input_tokens || 0) + Number(last.last_cache_read_tokens || 0) + Number(last.last_cache_write_tokens || 0)
		|| (Number(last.model_call_count || 0) <= 1 ? Number(last.input_tokens || 0) + Number(last.cache_read_tokens || 0) + Number(last.cache_write_tokens || 0) : 0);
	const model = last.model || chatState.value?.model || "";
	const meta = modelOptions.value.find((m) => m.key === model) || null;
	return {
		model,
		protocol: last.protocol || meta?.protocol || "",
		thinkLevel: last.think_level || "",
		durationMs: totalMs,
		modelCalls,
		modelOk,
		modelRetry: models.reduce((sum, row) => sum + rowMetric(row, "model_retry_count", 0), 0),
		modelFail: models.reduce((sum, row) => sum + rowMetric(row, "model_fail_count", row.status !== "ok" ? 1 : 0), 0),
		toolCalls: tools.length + expertToolCalls,
		contextTokens: lastContext,
		contextWindow: Number(meta?.contextWindow || 0),
		...timingStatsFromRows(models),
		avgTps: totalMs > 0 ? usageRows.outputTokens * 1000 / totalMs : 0,
		peakTps: Math.max(0, ...models.map((row) => Number(row.peak_tps || 0))),
		minTps: positiveMinTps.length ? Math.min(...positiveMinTps) : 0,
		usage: usageRows,
		expertUsage: expertUsageRows,
		costUsd: models.reduce((sum, row) => sum + Number(row.cost_usd || 0), 0),
		haltedReason: last.error_type || (last.status === "cancelled" ? "cancelled" : ""),
		historical: true,
	};
}

function operationProjectionOptions() {
	return {
		answerContent,
		agentSummary,
	};
}

function orderedOperationsList() {
	return orderedOpIds.value.map((id) => operationsById.value.get(id)).filter(Boolean);
}

// Rendering reads one event at a time. Letting Vue deep-proxy every projected
// event turns each read into a dependency-tracked reactive traversal, which is
// what makes a long conversation freeze for a second per repaint. The timeline
// contract is already immutable — every projection and every operation frame
// produces new arrays/objects — so the event payload can be marked raw while the
// message list itself stays reactive for optimistic `push` and whole-list
// replacement.
function withRawTimeline(list) {
	for (const message of list) {
		if (!Array.isArray(message?.localTimeline)) continue;
		markRaw(message.localTimeline);
		for (const event of message.localTimeline) markRaw(event);
	}
	return list;
}

const reuseProjectedMessages = createTimelineReuse();
let reasoningBase = null;
function projectOperationMessages(operations = orderedOperationsList()) {
	const tail = operations.at(-1);
	const extended = reasoningBase && extendReasoningTail(reasoningBase, operations, toRaw(messages.value));
	reasoningBase = tail?.opType === "reasoning" && tail.lifecycle === "active" ? operations : null;
	if (extended) {
		const timeline = extended.at(-1).localTimeline;
		markRaw(timeline);
		markRaw(timeline.at(-1));
		return extended;
	}
	return withRawTimeline(reuseProjectedMessages(projectOperationMessagesFromOperations(operations, operationProjectionOptions())));
}

function clearActiveRun() {
	modelOutputProgress.value = null;
	activeRunTurnUuid.value = "";
	activeRunId.value = "";
}

function replaceOperationSnapshots(operations = [], {frameSeq = null} = {}) {
	const ops = normalizeOperations(operations).map(op => markRaw(toRaw(op)));
	const byId = new Map();
	const revisions = new Map();
	for (const op of ops) {
		byId.set(op.opId, op);
		revisions.set(op.opId, Number(op.revision || 0) || 0);
	}
	operationsById.value = byId;
	orderedOpIds.value = ops.map((op) => op.opId);
	revisionByOpId.value = revisions;
	if (frameSeq !== null) lastFrameSeq.value = Math.max(lastFrameSeq.value, Number(frameSeq || 0) || 0);
	return ops;
}

function loadOperationsFromState(state = {}, {merge = false, replace = false} = {}) {
	const incoming = normalizeOperations(Array.isArray(state.operations) ? state.operations : []);
	if (searchWindowActive.value && !replace) for (const op of incoming) searchBaseOperationIds.add(op.opId);
	// A recovery/bootstrap snapshot is authoritative for recent rows, but its
	// tail page cannot erase the searched historical window being read.
	const ops = (merge || (searchWindowActive.value && !replace))
		? mergeOperationSnapshots(orderedOperationsList(), incoming)
		: preferNewerLiveOperations(incoming, operationsById.value);
	// HTTP owns this baseline. Frames crossing the snapshot boundary are replayed
	// from the buffer, never acknowledged via an unrelated newer high-water mark.
	lastFrameSeq.value = Number(state.frameSeq || state.facts?.latestFrameSeq || 0) || 0;
	return replaceOperationSnapshots(ops, {frameSeq: lastFrameSeq.value});
}

function applyTimelinePageMetadata(data = {}, conversationUuid = "", {preserve = false} = {}) {
	const uuid = String(conversationUuid || "");
	if (timelinePageConversationUuid !== uuid) resetTimelinePagination(uuid);
	if (preserve && timelinePageInitialized) return;
	hasMoreBefore.value = Boolean(data.hasMoreBefore);
	const cursor = Number(data.nextBeforeDisplaySeq || 0) || 0;
	nextBeforeDisplaySeq.value = hasMoreBefore.value && cursor > 0 ? cursor : null;
	timelinePageInitialized = true;
}

function frameDebugEnabled() {
	if (typeof window === "undefined") return false;
	try {
		const params = new URLSearchParams(window.location.search || "");
		if (params.get("debugFrames") === "1") return true;
		return userStorage(window.localStorage).getItem(FRAME_DEBUG_STORAGE_KEY) === "1";
	} catch {
		return false;
	}
}

function operationDebugRow(op) {
	if (!op) return null;
	return {
		opId: op.opId,
		opType: op.opType,
		status: op.status || op.payload?.status || "",
		lifecycle: op.lifecycle || "",
		revision: Number(op.revision || 0) || 0,
		displaySeq: Number(op.displaySeq || 0) || 0,
		turnId: op.turnId || op.turnUuid || "",
		taskUuid: op.taskUuid || op.payload?.taskUuid || op.payload?.task?.taskUuid || "",
	};
}

function activeOperationDebugRows(operations = orderedOperationsList()) {
	return operations
		.filter((op) => {
			const lifecycle = String(op?.lifecycle || "");
			if (["terminal", "informational", "paused", "waiting_control"].includes(lifecycle)) return false;
			return ["active"].includes(lifecycle) || ["queued", "running", "pausing", "resuming", "stopping"].includes(String(op?.status || op?.payload?.status || ""));
		})
		.map(operationDebugRow)
		.filter(Boolean);
}

function debugFrames(label, detail = {}) {
	if (!frameDebugEnabled()) return;
	try {
		console.debug(`[OpenBear frames] ${label}`, {
			conversationUuid: activeConversationUuid.value,
			lastFrameSeq: lastFrameSeq.value,
			running: running.value,
			foregroundRunning: foregroundRunning.value,
			status: status.value,
			active: activeOperationDebugRows(),
			...detail,
		});
	} catch {
	}
}

function syncRunStateFromOperations(operations = orderedOperationsList(), stateFacts = null) {
	const derived = deriveOperationRunState(operations);
	const stateBackgroundRunning = Boolean(stateFacts?.backgroundRunning);
	const stateForegroundRunning = Boolean(stateFacts?.running && !stateBackgroundRunning);
	const stateBackgroundStatus = String(stateFacts?.backgroundStatus || "").trim();
	const stateConversationStatus = String((stateFacts?.live?.running ? stateFacts?.live?.currentStatus : "") || stateFacts?.conversation?.currentStatus || stateFacts?.live?.currentStatus || "").trim();
	const hasForeground = Boolean(derived.foregroundRunning || stateForegroundRunning);
	running.value = Boolean(derived.running || stateBackgroundRunning || stateForegroundRunning);
	foregroundRunning.value = hasForeground;
	rootTurnRunning.value = Boolean(derived.rootTurnRunning);
	modelOutputProgress.value = derived.modelOutput || null;
	runWaitingLabel.value = derived.waitingLabel || "";
	runWaitingAgents.value = stableWaitingAgents(runWaitingAgents.value, derived.waitingAgents);
	activeRunTurnUuid.value = derived.activeRootTurnId || "";
	activeRunId.value = derived.activeRunId || "";
	runStartedAt.value = Number(derived.activeStartedAtMs || 0)
		|| (stateForegroundRunning ? Number(stateFacts?.live?.startedAtMs || 0) : 0)
		|| (stateBackgroundRunning ? Number(stateFacts?.backgroundStartedAtMs || 0) : 0)
		|| (running.value ? runStartedAt.value || Date.now() : 0);
	status.value = hasForeground
		? (derived.statusLabel || stateConversationStatus || "运行中")
		: stateBackgroundRunning
			? (stateBackgroundStatus || "Agent 后台执行中")
			: (derived.statusLabel || (running.value ? (stateConversationStatus || "运行中") : "就绪"));
	consumePendingAgentAutoOpen(operations, derived);
	debugFrames("sync-run-state", {
		derived,
		stateFacts: stateFacts ? {
			running: Boolean(stateFacts.running),
			backgroundRunning: Boolean(stateFacts.backgroundRunning),
			backgroundStatus: stateFacts.backgroundStatus || "",
			backgroundStartedAtMs: Number(stateFacts.backgroundStartedAtMs || 0) || 0,
		} : null,
	});
	return {
		...derived,
		running: running.value,
		foregroundRunning: foregroundRunning.value,
		backgroundRunning: Boolean(derived.backgroundRunning || stateBackgroundRunning),
		statusLabel: status.value
	};
}

async function resyncOperationFrames(reason = {}) {
	if (!componentMounted || !props.conversationUuid || isLocalConversation.value) return;
	if (reason?.resetOperations) pendingLoadReplaceOperations = true;
	if (reason?.frameSeq && (reason?.requiresFullState || reason?.resyncMode === "full_state")) {
		operationFrameBuffer.requireSnapshotThrough(reason.frameSeq);
	}
	if (operationResyncInFlight) return;
	const recovery = {conversationUuid: String(props.conversationUuid), socket: ws};
	operationResyncInFlight = recovery;
	const isCurrent = () => componentMounted
		&& operationResyncInFlight === recovery
		&& recovery.conversationUuid === String(props.conversationUuid)
		&& recovery.socket === ws;
	let snapshotApplied = false, delivered = false;
	const refreshState = async () => {
		const result = await load({
			conversationUuid: recovery.conversationUuid,
			scrollMode: "preserve",
			manageLoading: false,
			replaceOperations: Boolean(reason?.resetOperations),
			fresh: true,
			isCurrent,
		});
		snapshotApplied ||= Boolean(result?.applied);
	};
	const finishReplay = async () => {
		if (!replayBufferedOperationFrames(lastFrameSeq.value)) await refreshState();
	};
	try {
		if (reason?.requiresFullState || reason?.resyncMode === "full_state") {
			debugFrames("frame-resync-full-state", {reason});
			await refreshState();
			return;
		}
		let after = Number(reason?.afterFrameSeq ?? lastFrameSeq.value) || 0;
		for (let i = 0; i < 8; i += 1) {
			const data = await Api.conversationFrames(recovery.conversationUuid, after, 1000);
			if (!isCurrent()) return;
			const frames = Array.isArray(data?.frames) ? data.frames : [];
			if (!frames.length) { await finishReplay(); return; }
			for (const frame of frames) {
				// Replay older revisions to repair a gap, but stop at the first frame
				// whose base was pruned. One snapshot replaces the unusable replay;
				// a page of 1000 missing bases must never launch 1000 HTTP requests.
				const result = applyOperationFrameMessage(frame, {resyncing: true});
				delivered ||= result?.applied && terminalDelivery(frame);
				if (result?.needsResync) {
					await refreshState();
					return;
				}
			}
			const nextAfter = Number(data?.frameSeq || frames.at(-1)?.frameSeq || after) || after;
			if (nextAfter <= after || frames.length < 1000) { await finishReplay(); return; }
			after = nextAfter;
		}
		// A bounded replay must converge instead of leaving a long backlog half applied.
		if (isCurrent()) await refreshState();
	} catch (error) {
		if (!isCurrent()) return;
		console.warn("operation frame resync failed", reason, error);
		await refreshState();
	} finally {
		if (operationResyncInFlight === recovery) {
			if (delivered && isCurrent() && !snapshotApplied) overviewFilesRevision.value++;
			operationResyncInFlight = null;
			if (snapshotApplied && operationFrameBuffer.blocked) scheduleOperationStateResync({requiresFullState: true});
		}
	}
}

function scheduleOperationStateResync(reason = {}) {
	if (!props.conversationUuid || isLocalConversation.value) return;
	if (operationResyncTimer || operationResyncInFlight) return;
	operationResyncTimer = window.setTimeout(async () => {
		operationResyncTimer = null;
		await resyncOperationFrames(reason);
	}, 0);
}

const terminalStateRefreshScheduler = createTerminalStateRefreshScheduler({
	delayMs: 650,
	getConversationUuid: () => activeConversationUuid.value,
	getSocket: () => ws,
	getSocketConversationUuid: () => wsConversationUuid,
	isComponentActive: () => componentMounted,
	isSocketActive: (socket) => socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING,
	scheduleTimeout: (callback, delay) => window.setTimeout(callback, delay),
	clearScheduledTimeout: (handle) => window.clearTimeout(handle),
	refresh: async ({conversationUuid, reason, isCurrent}) => {
		if (!isCurrent()) return;
		debugFrames("terminal-state-refresh", {reason, conversationUuid});
		await load({
			scrollMode: "preserve",
			conversationUuid,
			fresh: true,
			isCurrent,
			manageLoading: false,
		});
	},
	onError: (error, reason) => console.warn("terminal state refresh failed", reason, error),
});

function scheduleTerminalStateRefresh(reason = {}) {
	if (!props.conversationUuid || isLocalConversation.value) return false;
	return terminalStateRefreshScheduler.schedule(reason);
}

const AGENT_TOOL_NAMES = new Set(["Agent", "AgentMessage", "AgentStop"]);

function isAgentToolName(name) {
	return AGENT_TOOL_NAMES.has(String(name || ""));
}

function isAgentOperationLike(opType, payload = {}) {
	if (String(opType || "") === "agent" || String(payload?.opType || "") === "agent") return true;
	return [payload.toolName, payload.rootToolName, payload.name, payload.rootName]
		.some((name) => isAgentToolName(name));
}

function operationScrollImpact(frame = {}, op = null, {visibleChanged = false} = {}) {
	if (!visibleChanged) return "none";
	const opType = String(frame?.opType || op?.opType || "");
	const payload = (op?.payload && typeof op.payload === "object")
		? op.payload
		: (frame?.payload && typeof frame.payload === "object" ? frame.payload : {});
	if (["stats", "status", "run", "run_control"].includes(opType)) return "metadata";
	if (opType === "agent" || opType === "agent_control" || isAgentOperationLike(opType, payload)) return "panel";
	if (opType === "notice") {
		const taskUuid = String(payload.taskUuid || payload.task_uuid || "").trim();
		if (taskUuid || payload.agentNotice || payload.source === "task_notification" || payload.internal) return "panel";
		return "metadata";
	}
	if (opType === "user_message") {
		if (payload.internal || payload.hidden || payload.queued) return "metadata";
		return "tail";
	}
	if (["assistant_message", "reasoning", "tool"].includes(opType)) return "tail";
	return "tail";
}

function shouldScrollForImpact(impact) {
	return impact === "tail";
}

function mergeScrollImpact(left = "none", right = "none") {
	const rank = {none: 0, metadata: 1, panel: 2, tail: 3};
	return (rank[right] || 0) > (rank[left] || 0) ? right : left;
}

function flushProjectedMessages() {
	streamFlushPending = false;
	streamFlushFrame = 0;
	const ops = pendingProjectionOps || orderedOperationsList();
	pendingProjectionOps = null;
	operationsById.value = new Map(operationsById.value);
	orderedOpIds.value = [...orderedOpIds.value];
	revisionByOpId.value = new Map(revisionByOpId.value);
	const beforeSignature = visibleEventSignatureForMessages(messages.value);
	const projected = projectOperationMessages(ops);
	const shouldReplaceMessages = projected.length || !hasOptimisticLocalTurn();
	const nextMessages = shouldReplaceMessages ? projected : messages.value;
	const afterSignature = visibleEventSignatureForMessages(nextMessages);
	const visibleChanged = beforeSignature !== afterSignature;
	const scrollImpact = visibleChanged ? pendingScrollImpact : "none";
	pendingScrollImpact = "none";
	const preserveAnchor = pendingPreserveAnchor || (!autoScrollLocked.value && !shouldScrollForImpact(scrollImpact) ? captureScrollAnchor() : null);
	pendingPreserveAnchor = null;
	if (shouldReplaceMessages) messages.value = projected;
	syncRunStateFromOperations(ops);
	if (pendingTerminalFrame) {
		scheduleTerminalStateRefresh(pendingTerminalFrame);
		pendingTerminalFrame = null;
	}
	noteVisibleOutput(messages.value, {signature: afterSignature});
	if (shouldScrollForImpact(scrollImpact)) {
		if (autoScrollLocked.value && workMotion.instant) void scrollBottom();
		else scheduleScrollBottom({cause: scrollImpact});
	} else if (preserveAnchor) void restoreScrollAnchor(preserveAnchor);
}

function scheduleProjectedMessagesFlush(options = {}) {
	streamFlushPending = true;
	if (options?.force) {
		if (streamFlushTimer) window.clearTimeout(streamFlushTimer);
		if (streamFlushFrame) window.cancelAnimationFrame(streamFlushFrame);
		streamFlushTimer = 0;
		streamFlushFrame = 0;
		flushProjectedMessages();
		return;
	}
	if (streamFlushTimer || streamFlushFrame) return;
	streamFlushTimer = window.setTimeout(() => {
		streamFlushTimer = 0;
		streamFlushFrame = window.requestAnimationFrame(flushProjectedMessages);
	}, STREAM_UI_FRAME_MS);
}

function applyOperationFrameMessage(frame, options = {}) {
	debugFrames("frame-before-apply", {
		frame: {
			frameSeq: Number(frame?.frameSeq || 0) || 0,
			opId: frame?.opId || "",
			opType: frame?.opType || "",
			action: frame?.action || "",
			revision: Number(frame?.revision || 0) || 0,
			displaySeq: Number(frame?.displaySeq || 0) || 0,
			status: frame?.payload?.status || "",
			taskUuid: frame?.taskUuid || frame?.payload?.taskUuid || frame?.payload?.task?.taskUuid || "",
		},
		options,
	});
	const store = {
		operationsById: operationsById.value,
		orderedOpIds: orderedOpIds.value,
		revisionByOpId: revisionByOpId.value,
		lastFrameSeq: lastFrameSeq.value,
		needsResync: false,
		revisionGap: null,
	};
	const prevStatus = store.operationsById.get(frame.opId)?.status;
	const changed = applyOperationFrame(store, frame);
	if (store.needsResync) {
		debugFrames("frame-revision-gap", {revisionGap: store.revisionGap, frame});
		const previousFrameSeq = lastFrameSeq.value;
		operationFrameBuffer.block(frame);
		if (!options?.resyncing) {
			scheduleOperationStateResync({...(store.revisionGap || frame), afterFrameSeq: previousFrameSeq});
		}
		return {applied: false, scrollImpact: "none", needsResync: true};
	}
	operationsById.value = store.operationsById;
	orderedOpIds.value = store.orderedOpIds;
	revisionByOpId.value = store.revisionByOpId;
	if (changed && searchWindowActive.value && !searchAddedOperationIds.has(frame.opId)) searchBaseOperationIds.add(frame.opId);
	lastFrameSeq.value = Number(store.lastFrameSeq || 0) || lastFrameSeq.value;
	if (changed && frame.opType === "stats" && frame.payload) {
		mergeStatsUsageIntoState(frame.opId, operationsById.value.get(frame.opId)?.payload || frame.payload);
	}
	else if (changed) {
		const appliedOperation = operationsById.value.get(frame.opId);
		if (
			["context_window", "context_compaction"].includes(appliedOperation?.opType)
			&& appliedOperation?.lifecycle === "terminal"
			&& appliedOperation?.status === "completed"
			&& appliedOperation?.payload?.windowVersion
			&& chatState.value
		) {
			const added = appliedOperation.opType === "context_compaction" && prevStatus !== "completed" ? 1 : 0;
			const nextCompactions = Math.max(0, Math.floor(Number(chatState.value.contextUsage?.compactionCount) || 0)) + added;
			chatState.value = {
				...chatState.value,
				contextUsage: invalidateContextUsage(
					chatState.value.contextUsage,
					{...appliedOperation.payload, compactionCount: nextCompactions, rolloverTriggerTokens: Number(chatState.value.rolloverTriggerTokens || 0)},
				),
			};
		}
		mergeLedgerUsageIntoState(appliedOperation?.payload?.ledgerUsage || frame.payload?.ledgerUsage);
	}
	if (!changed && orderedOpIds.value.length) {
		debugFrames("frame-no-change", {frame});
		return {applied: false, scrollImpact: "none"};
	}
	const appliedOperation = operationsById.value.get(frame.opId);
	if (changed) workItems.noteOperationFrame(frame, appliedOperation);
	const scrollImpact = operationScrollImpact(frame, appliedOperation, {visibleChanged: changed});
	pendingScrollImpact = mergeScrollImpact(pendingScrollImpact, scrollImpact);
	if (!options?.resyncing && isRootRunTerminalFrame(frame)) {
		pendingTerminalFrame = {frame: operationDebugRow(appliedOperation), frameSeq: Number(frame.frameSeq || 0) || 0};
	}
	if (!options.replaying) {
		pendingProjectionOps = orderedOperationsList();
		scheduleProjectedMessagesFlush({force: isTerminalOperationFrame(frame)});
	}
	debugFrames("frame-after-apply", {changed, scrollImpact, applied: operationDebugRow(appliedOperation)});
	return {applied: true, scrollImpact, visibleChanged: changed};
}

function applyLiveOperationMessage(updates = []) {
	if (!updates.length) return;
	if (conversationStateRequests.pending || operationResyncInFlight || operationFrameBuffer.blocked) {
		// Dropping the oldest leaves a liveRev gap, which requests a live snapshot.
		pendingLiveUpdates = [...pendingLiveUpdates, ...updates].slice(-2000);
		return;
	}
	const store = {operationsById: operationsById.value};
	const single = updates.length === 1 ? updates[0] : null;
	const previous = single?.opType === "stats" && single.action === "patch" ? latestStatsOperation.value : null;
	let changed = false;
	let gap = false;
	let impact = "none";
	for (const update of updates) {
		const result = applyLiveOperationUpdate(store, update);
		if (result.gap) gap = true;
		if (!result.applied) continue;
		changed = true;
		const operation = store.operationsById.get(update.opId);
		if (operation?.opType === "stats") mergeStatsUsageIntoState(update.opId, operation.payload);
		else mergeLedgerUsageIntoState(operation?.payload?.ledgerUsage);
		impact = mergeScrollImpact(impact, operationScrollImpact(update, operation, {visibleChanged: true}));
	}
	operationsById.value = store.operationsById;
	if (gap && ws && ws.readyState === WebSocket.OPEN && Date.now() - lastLiveResyncAt > 1000) {
		lastLiveResyncAt = Date.now();
		ws.send(JSON.stringify({type: "live_resync"}));
	}
	if (!changed) return;
	// A progress patch cannot change operation order or the run lifecycle. Never
	// bypass a pending transcript batch, recovery snapshot or mixed update.
	if (previous?.payload?.live && previous.opId === single.opId && !streamFlushPending
		&& rootTurnRunning.value && previous.runId && previous.runId === activeRunId.value) {
		const stats = store.operationsById.get(single.opId).payload;
		const last = turns.value.at(-1);
		const sameTurn = last?.localStats?.live && last.localStats.runId === stats.runId;
		const beforeOutput = last?.turnUuid === activeRunTurnUuid.value && !last.localStats
			&& last.events.every(event => event.persistentRunIndicator);
		if (stats.live && stats.runId === previous.runId && !last?.stats?.combinedControllerStats && (sameTurn || beforeOutput)) {
			triggerRef(operationsById);
			return;
		}
	}
	pendingProjectionOps = orderedOperationsList();
	pendingScrollImpact = mergeScrollImpact(pendingScrollImpact, impact);
	scheduleProjectedMessagesFlush();
}

// A live update changes an operation without a new stored revision.
function operationVersionSignal(operation) {
	const revision = Number(operation?.revision || 0) || 0;
	const liveRev = Number(operation?.liveRev || 0) || 0;
	return revision ? (liveRev ? `${revision}.${liveRev}` : revision) : 0;
}

function textSignal(text) {
	const source = String(text || "");
	if (!source) return "";
	return `${source.length}:${source.slice(0, 16)}:${source.slice(-16)}`;
}

function resultTextLength(event, activeResult = null) {
	const item = activeResult || event?.result || null;
	return String(item?.content || event?.message?.content || "").length;
}

function visibleEventSignatureForMessages(list = []) {
	const parts = [];
	for (const msg of list || []) {
		if (msg?.role === "user") {
			parts.push(["user", msg.id || "", textSignal(msg.content || "")].join(":"));
			continue;
		}
		if (Array.isArray(msg?.localTimeline)) {
			for (const event of msg.localTimeline) {
				if (!event || event.kind === "live_status") continue;
				if (event.kind === "answer") {
					parts.push(["answer", event.id || event.eventKey || "", textSignal(event.message?.content || ""), textSignal(event.message?.reasoning || ""), event.reasoningActive ? "live" : "done"].join(":"));
				} else if (event.kind === "tool" || event.kind === "tool_group") {
					if (isAgentEvent(event)) continue;
					parts.push(["tool", event.id || toolResultKey(event) || "", event.live ? "live" : "done", resultTextLength(event, activeToolResult(event)), operationVersionSignal(event.operation) || ""].join(":"));
				} else {
					parts.push([event.kind || "event", event.id || "", operationVersionSignal(event.operation) || textSignal(event.status || event.preview || "")].join(":"));
				}
			}
			continue;
		}
		const text = [textSignal(msg?.content || ""), textSignal(msg?.reasoning || "")].filter(Boolean).join("\n");
		if (text) parts.push([msg?.role || "msg", msg?.id || "", text].join(":"));
	}
	return parts.join("|");
}

function noteVisibleOutput(list = messages.value, {force = false, signature} = {}) {
	const sig = signature ?? visibleEventSignatureForMessages(list);
	if (force || sig !== visibleOutputSignature) {
		visibleOutputSignature = sig;
		lastVisibleOutputAt = Date.now();
	}
}

function resetTransientThinking() {
	visibleOutputSignature = "";
	lastVisibleOutputAt = 0;
}

function withTransientIdleThinking(turnList = []) {
	return projectTransientIdleThinking(turnList, {
		rootTurnRunning: rootTurnRunning.value,
		activeRootTurnId: activeRunTurnUuid.value,
		activeRunId: activeRunId.value,
	}, {
		startedAtMs: runStartedAt.value,
		lastVisibleOutputAtMs: lastVisibleOutputAt,
		modelOutput: modelOutputProgress.value,
		waitingLabel: rootTurnRunning.value ? runWaitingLabel.value : "",
		waitingAgents: rootTurnRunning.value ? runWaitingAgents.value : [],
	});
}

const SCROLL_BOTTOM_THRESHOLD = 80;
const USER_SCROLL_INTENT_MS = 1200;
const EXPLICIT_UNLOCK_GRACE_MS = 450;

function scrollerDistanceFromBottom(el = scroller.value) {
	if (!el) return 0;
	return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

function scrollerAtBottom(el = scroller.value) {
	return scrollerDistanceFromBottom(el) <= SCROLL_BOTTOM_THRESHOLD;
}

function updateScrollerOverflow() {
	const el = scroller.value;
	scrollerOverflow.value = Boolean(el && el.scrollHeight > el.clientHeight + SCROLL_BOTTOM_THRESHOLD);
	scrollerAwayFromBottom.value = Boolean(el && !scrollerAtBottom(el));
}

function markUserScrollIntent() {
	userScrollIntentAt = Date.now();
}

function hasRecentUserScrollIntent(now = Date.now()) {
	return userScrollIntentAt > 0 && now - userScrollIntentAt <= USER_SCROLL_INTENT_MS;
}

function markProgrammaticScroll(durationMs = 120) {
	programmaticScrollDepth += 1;
	window.setTimeout(() => {
		programmaticScrollDepth = Math.max(0, programmaticScrollDepth - 1);
	}, Math.max(0, Number(durationMs || 0)));
}

function runProgrammaticScroll(fn, durationMs = 120) {
	markProgrammaticScroll(durationMs);
	try {
		fn?.();
	} catch {
	} finally {
		// Keep direction detection aligned even if the browser coalesces the
		// resulting scroll event until after the timed programmatic guard.
		lastScrollerScrollTop = Number(scroller.value?.scrollTop || 0);
	}
}

function lockAutoScroll() {
	pinnedActiveTurnIndex = null;
	autoScrollLocked.value = true;
	void scrollBottom({force: true, cause: "lock"});
}

function unlockAutoScroll() {
	pendingLoadBottomScroll = null;
	explicitUnlockAt = Date.now();
	autoScrollLocked.value = false;
	updateScrollerOverflow();
}

function toggleAutoScrollLock() {
	if (autoScrollLocked.value) unlockAutoScroll();
	else lockAutoScroll();
}

// App calls these around mobile shell geometry changes. Preserve both reading
// intents: keep a history anchor, or keep the latest content above the composer
// after the keyboard shrinks the viewport. Neither path changes the user's lock.
function captureMobileViewportAnchor() {
	const follow = autoScrollLocked.value;
	return {uuid: props.conversationUuid, generation: loadRequestGeneration, follow, anchor: follow ? null : captureScrollAnchor()};
}
async function restoreMobileViewportAnchor(snapshot) {
	if (!snapshot) return;
	const isCurrent = () => componentMounted && props.conversationUuid === snapshot.uuid
		&& loadRequestGeneration === snapshot.generation && autoScrollLocked.value === snapshot.follow;
	if (snapshot.follow) return scrollBottom({isCurrent});
	if (!snapshot.anchor) return;
	await restoreScrollAnchor(snapshot.anchor, {isCurrent});
	// The table focuses its search field without scrolling. Only move a toolbar
	// that the raised composer actually covers, after restoring the reading anchor.
	const doc = scroller.value?.ownerDocument;
	if (isCurrent() && doc?.documentElement.hasAttribute('data-openbear-keyboard')) {
		revealWorkSummary(doc.activeElement?.closest('.md-table-bar'));
	}
}

// Read every turn's viewport box once; the anchor policy and the active-turn
// policy both need the same geometry.
function scrollerViewportRect(el) {
	const rect = el.getBoundingClientRect();
	const column = el.closest?.('.conversation-column')?.getBoundingClientRect();
	const top = Math.max(rect.top, column?.top ?? rect.top);
	return {top, bottom: rect.bottom, height: rect.bottom - top, left: rect.left, right: rect.right, width: rect.width};
}

function scrollerTurnBoxes(el) {
	const scrollerRect = scrollerViewportRect(el);
	const nodes = Array.from(el.querySelectorAll(".turn-block[data-turn-index]"));
	const rows = nodes.map((node) => {
		const rect = node.getBoundingClientRect();
		return {node, index: Number(node.dataset.turnIndex || 0), top: rect.top, bottom: rect.bottom};
	});
	return {scrollerRect, rows};
}

function revealWorkSummary(element, {nearest = false} = {}) {
	const scroll = scroller.value;
	if (!scroll || !element || autoScrollLocked.value || !scroll.contains(element)) return;
	const viewport = scrollerViewportRect(scroll);
	const summary = element.getBoundingClientRect();
	if (summary.top >= viewport.top + 12 && summary.bottom <= viewport.bottom - 12) return;
	const toTop = summary.top - viewport.top - 12;
	const toBottom = summary.bottom - viewport.bottom + 12;
	const delta = nearest && toTop > 0 ? Math.min(toTop, toBottom) : toTop;
	runProgrammaticScroll(() => { scroll.scrollTop += delta; }, 400);
}

// Height animation preserves either the reading character or, when that
// character is being folded, the disclosure's stationary header.
function captureWorkMotion(element) {
	const scroll = scroller.value;
	if (!scroll) return null;
	const anchor = captureScrollAnchor();
	const marker = anchor?.content?.node && element.contains(anchor.content.node)
		? element.previousElementSibling : null;
	const saved = {uuid: activeConversationUuid.value, generation: loadRequestGeneration,
		anchor, marker, markerTop: marker?.getBoundingClientRect().top,
		follow: autoScrollLocked.value, scroll, cancelled: false};
	saved.cancel = () => { saved.cancelled = true; };
	scroll.addEventListener('wheel', saved.cancel, {passive: true});
	scroll.addEventListener('touchstart', saved.cancel, {passive: true});
	return saved;
}
function restoreWorkMotion(saved) {
	if (!saved || saved.cancelled || saved.uuid !== activeConversationUuid.value || saved.generation !== loadRequestGeneration) return;
	if (saved.follow && autoScrollLocked.value) {
		runProgrammaticScroll(() => { saved.scroll.scrollTop = saved.scroll.scrollHeight; }, 120);
	} else if (!saved.follow && !autoScrollLocked.value) {
		if (saved.marker?.isConnected) runProgrammaticScroll(() => {
			saved.scroll.scrollTop += saved.marker.getBoundingClientRect().top - saved.markerTop;
		}, 120);
		else applyReadingAnchor(saved.anchor);
	}
}
function finishWorkMotion(saved) {
	if (!saved) return;
	saved.scroll.removeEventListener('wheel', saved.cancel);
	saved.scroll.removeEventListener('touchstart', saved.cancel);
}

function captureScrollAnchor() {
	const el = scroller.value;
	if (!el) return null;
	const {scrollerRect, rows} = scrollerTurnBoxes(el);
	for (const row of rows) {
		if (row.bottom < scrollerRect.top) continue;
		if (row.top > scrollerRect.bottom) break;
		return {index: row.index, offset: row.top - scrollerRect.top, scrollTop: el.scrollTop,
			content: captureTranscriptContentAnchor(row.node, scrollerRect)};
	}
	return {index: -1, offset: 0, scrollTop: el.scrollTop};
}

// The single place that moves scrollTop back onto a captured reading anchor.
// Both the async restore paths and width-reflow compensation go through here so
// they share the programmatic-scroll guard and active-turn bookkeeping.
function applyReadingAnchor(anchor) {
	const el = scroller.value;
	if (!el || !anchor) return;
	runProgrammaticScroll(() => {
		if (Number(anchor.index) >= 0) {
			const node = el.querySelector(`.turn-block[data-turn-index="${Number(anchor.index)}"]`);
			if (node) {
				const scrollerRect = scrollerViewportRect(el);
				const rect = node.getBoundingClientRect();
				const contentDelta = transcriptContentAnchorDelta(anchor.content, node, scrollerRect);
				// Closing a phone drawer restores focus, so the viewport hook can run
				// even with identical geometry. A no-op scrollTop assignment cancels
				// the browser's pending smooth jump before its first scroll event.
				const delta = contentDelta ?? ((rect.top - scrollerRect.top) - Number(anchor.offset || 0));
				if (delta) el.scrollTop += delta;
				return;
			}
		}
		const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
		const target = Math.min(maxScrollTop, Math.max(0, Number(anchor.scrollTop || 0)));
		if (target !== el.scrollTop) el.scrollTop = target;
	}, 120);
	updateScrollerOverflow();
	scheduleActiveTurnFromScroll();
}

async function restoreScrollAnchor(anchor, options = {}) {
	if (!anchor || autoScrollLocked.value || (options?.isCurrent && !options.isCurrent())) return;
	await nextTick();
	if (options?.isCurrent && !options.isCurrent()) return;
	applyReadingAnchor(anchor);
}

// A width change re-wraps every turn without emitting a scroll event, so the
// transcript silently slides under the reader: the same scrollTop now sits
// above newer lines, and the work-detail panel keeps showing the turn the
// reader has already moved past. Re-apply the intent of each scroll state
// instead of leaving the stale pixel offset in place.
function compensateTranscriptReflow() {
	const el = scroller.value;
	if (!el) return;
	if (autoScrollLocked.value) {
		runProgrammaticScroll(() => {
			el.scrollTop = el.scrollHeight;
		}, 120);
	} else if (readingAnchor) {
		// ResizeObserver reports after the new layout exists, so the DOM cannot say
		// where the reader was. Restore the position this component observed while
		// the old layout was still on screen.
		applyReadingAnchor(readingAnchor);
	} else {
		// Without evidence of a reading position, guessing one would move the
		// transcript for no reason.
		return;
	}
	// Re-derive both the reading position and the active turn from the corrected
	// layout. The panel width animates, so the next frame of the same transition
	// starts from what the reader can actually see, and the panel never describes
	// a turn the correction has just scrolled past.
	updateActiveTurnFromScroll();
	updateScrollerOverflow();
}

function observeScrollerReflow() {
	if (typeof ResizeObserver === "undefined") return;
	const el = scroller.value;
	if (!el) return;
	scrollerResizeObserver = new ResizeObserver(() => {
		const target = scroller.value;
		if (!target) return;
		updateScrollerOverflow();
		const width = Math.round(target.clientWidth);
		// The first callback only establishes the baseline. Height-only changes
		// (composer growth, keyboard) already own their own restore paths.
		if (!observedScrollerWidth) {
			observedScrollerWidth = width;
			return;
		}
		if (width === observedScrollerWidth) return;
		observedScrollerWidth = width;
		// The panel width animates for 240 ms, so one width change arrives as a
		// burst of callbacks. Coalesce them into one compensation per frame that
		// reads the layout as it stands when it runs.
		if (scrollerReflowFrame) return;
		scrollerReflowFrame = window.requestAnimationFrame(() => {
			scrollerReflowFrame = 0;
			compensateTranscriptReflow();
		});
	});
	scrollerResizeObserver.observe(el);
}

function updateActiveTurnFromScroll() {
	activeTurnScrollFrame = 0;
	lastActiveTurnScrollUpdateAt = performance.now();
	const el = scroller.value;
	if (!el) return;
	const {scrollerRect, rows} = scrollerTurnBoxes(el);
	if (!rows.length) {
		pinnedActiveTurnIndex = null;
		readingAnchor = null;
		activeTurnIndex.value = 0;
		return;
	}
	const nextActiveTurnIndex = chooseActiveTurnIndex(rows, scrollerRect.top, scrollerRect.height, {
		atBottom: scrollerAtBottom(el),
		preferredIndex: pinnedActiveTurnIndex,
	});
	activeTurnIndex.value = nextActiveTurnIndex;
	// Record the reading position while the current layout is still observable.
	// It has to be the same turn this function just decided the panel describes:
	// a width change rewraps the transcript without emitting a scroll event, so
	// this anchor is the only evidence of what the reader was looking at.
	const activeRow = rows.find((row) => row.index === nextActiveTurnIndex);
	readingAnchor = activeRow
		? {index: activeRow.index, offset: activeRow.top - scrollerRect.top, scrollTop: Number(el.scrollTop || 0),
			content: autoScrollLocked.value ? null : captureTranscriptContentAnchor(activeRow.node, scrollerRect,
				readingAnchor?.index === activeRow.index ? readingAnchor.content : null)}
		: null;
}

function scheduleActiveTurnFromScroll({force = false} = {}) {
	if (force) {
		if (activeTurnScrollTimer) window.clearTimeout(activeTurnScrollTimer);
		if (activeTurnScrollFrame) window.cancelAnimationFrame(activeTurnScrollFrame);
		activeTurnScrollTimer = 0;
		activeTurnScrollFrame = window.requestAnimationFrame(updateActiveTurnFromScroll);
		return;
	}
	if (activeTurnScrollTimer || activeTurnScrollFrame) return;
	const wait = Math.max(0, ACTIVE_TURN_SCROLL_UPDATE_MS - (performance.now() - lastActiveTurnScrollUpdateAt));
	activeTurnScrollTimer = window.setTimeout(() => {
		activeTurnScrollTimer = 0;
		activeTurnScrollFrame = window.requestAnimationFrame(updateActiveTurnFromScroll);
	}, wait);
}

function scrollToTurnIndex(index) {
	const el = scroller.value;
	if (!el) return;
	const targetIndex = Number(index);
	const node = el.querySelector(`.turn-block[data-turn-index="${targetIndex}"]`);
	if (!node) return;
	// Short adjacent turns near the bottom cannot all reach the fixed reading
	// anchor. Treat an explicit minimap choice as authoritative until the user
	// genuinely scrolls again, rather than letting scroll clamping overwrite it.
	pinnedActiveTurnIndex = targetIndex;
	userScrollIntentAt = 0;
	activeTurnIndex.value = targetIndex;
	unlockAutoScroll();
	runProgrammaticScroll(() => {
		const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
		node.scrollIntoView({behavior: reduced ? 'instant' : 'smooth', block: 'start'});
	}, 700);
}

function navigateToTurn(index) {
	const target = navigation.rows.value[index];
	if (!target) return;
	if (target.localIndex != null && !searchLocating.value) return scrollToTurnIndex(target.localIndex);
	workItemReturn.value = null;
	noteReturn.value = null;
	void locateSearchResult({opId: target.id, fromMinimap: true});
}

function searchResultNode(opId, resource) {
	const direct = Array.from(scroller.value?.querySelectorAll('[data-search-op-id]') || [])
		.find(node => node.dataset.searchOpId === opId);
	if (direct || !resource) return direct || null;
	// Tool rows may be folded. Fall back to the visible source turn, also
	// after loading an older operation window; never expand hidden content.
	const op = operationsById.value.get(opId);
	if (resource.operationId && !op) return null;
	if (op?.internal || op?.payload?.internal || op?.payload?.hidden) return null;
	const turnId = op?.runRootTurnId || resource.turnUuid || op?.turnId || op?.turnUuid;
	if (!turnId) return null;
	const index = turns.value.findIndex(turn => (turn.user?.turnUuid || turn.turnUuid) === turnId);
	const block = scroller.value?.querySelector(`.turn-block[data-turn-index="${index}"]`);
	return block?.querySelector('[data-search-op-id]') || null;
}

async function locateFromResources(item) {
	const opId = item.operationId || (item.turnUuid && `run:${item.turnUuid}`);
	if (!opId) return;
	if (messageVisibility.hiddenIds.value.has(opId)) return ElMessage.info('这条消息已隐藏，请在隐藏内容中预览');
	workItemReturn.value = null;
	noteReturn.value = null;
	await locateSearchResult({opId, resource: item});
}

function releaseSearchWindow() {
	if (!searchAddedOperationIds.size) return;
	const retained = orderedOperationsList().filter(op => searchBaseOperationIds.has(op.opId));
	searchAddedOperationIds.clear();
	if (searchReturnPosition.value) {
		nextBeforeDisplaySeq.value = searchReturnPosition.value.savedBeforeDisplaySeq;
		hasMoreBefore.value = searchReturnPosition.value.savedHasMoreBefore;
	}
	replaceOperationSnapshots(retained);
	if (streamFlushPending) pendingProjectionOps = retained;
	messages.value = projectOperationMessages(retained);
	if (chatState.value) chatState.value = {...chatState.value, operations: retained};
}

function highlightSearchNode(node) {
	if (searchHighlightTimer) window.clearTimeout(searchHighlightTimer);
	scroller.value?.querySelector('.search-hit-highlight')?.classList.remove('search-hit-highlight');
	node.classList.add('search-hit-highlight');
	searchHighlightTimer = window.setTimeout(() => {
		node.classList.remove('search-hit-highlight');
		searchHighlightTimer = 0;
	}, 2600);
}

function agentNode(key) {
	return Array.from(scroller.value?.querySelectorAll('[data-agent-key]') || [])
		.find(node => node.dataset.agentKey === key) || null;
}

async function locateAgent(key) {
	const uuid = String(activeConversationUuid.value || '');
	const panelKey = agentPanelDetailKey(uuid, key);
	if (!panelKey) return;
	const rendered = Boolean(agentNode(key));
	agentLocateRequest.value = {key, seq: agentLocateRequest.value.seq + 1};
	setAgentPanelIntent(panelKey, 'open');
	unlockAutoScroll();
	pinnedActiveTurnIndex = null;
	await nextTick();
	// A folded work block mounts its rows first, then animates its height.
	if (!rendered) await new Promise(resolve => window.setTimeout(resolve, 320));
	const node = agentNode(key);
	if (!componentMounted || uuid !== String(activeConversationUuid.value || '') || !node) return;
	if (scrollFrame) window.cancelAnimationFrame(scrollFrame);
	scrollFrame = 0;
	runProgrammaticScroll(() => node.scrollIntoView({block: 'start', behavior: 'instant'}), 250);
	highlightSearchNode(node);
	scheduleActiveTurnFromScroll({force: true});
}

async function locateSearchResult(hit) {
	const uuid = String(activeConversationUuid.value || '');
	if (!hit?.opId || !uuid || uuid.startsWith('local:') || hit.hidden || messageVisibility.hiddenIds.value.has(hit.opId)) return false;
	const seq = ++searchNavigationGeneration;
	if (!searchReturnPosition.value) {
		const anchor = captureScrollAnchor();
		searchReturnPosition.value = {
			uuid, anchor, identity: stableTurnIdentity(turns.value[anchor?.index]),
			follow: autoScrollLocked.value,
			savedBeforeDisplaySeq: nextBeforeDisplaySeq.value,
			savedHasMoreBefore: hasMoreBefore.value,
		};
		searchBaseOperationIds.clear();
		for (const op of orderedOperationsList()) searchBaseOperationIds.add(op.opId);
		searchAddedOperationIds.clear();
	}
	searchWindowActive.value = true;
	unlockAutoScroll();
	searchLocating.value = true;
	const current = () => componentMounted && uuid === String(activeConversationUuid.value || '') && seq === searchNavigationGeneration;
	try {
		if (searchBaseOperationIds.has(hit.opId) && searchAddedOperationIds.size) {
			releaseSearchWindow();
			await nextTick();
		}
		let anchorId = hit.opId;
		if (!searchResultNode(hit.opId, hit.resource)) {
			const sourceTurn = hit.resource && !hit.resource.operationId ? hit.resource.turnUuid : undefined;
			const data = await Api.conversationOperationWindow(uuid, hit.opId, {sourceTurn});
			if (!current()) return false;
			const incoming = normalizeOperations(data?.operations || []);
			if (sourceTurn && data?.anchorOpId) anchorId = data.anchorOpId;
			if (!incoming.some(op => op.opId === anchorId)) throw new Error('目标消息已不存在');
			// Keep pre-search manual pages and all newer live frames, but replace
			// the previous seek window instead of accumulating every clicked hit.
			const baseline = orderedOperationsList().filter(op => searchBaseOperationIds.has(op.opId));
			const merged = mergeOperationSnapshots(baseline, incoming);
			searchAddedOperationIds.clear();
			for (const op of incoming) if (!searchBaseOperationIds.has(op.opId)) searchAddedOperationIds.add(op.opId);
			replaceOperationSnapshots(merged);
			if (streamFlushPending) pendingProjectionOps = merged;
			messages.value = projectOperationMessages(merged);
			if (chatState.value) chatState.value = {...chatState.value, operations: merged};
			const before = Number(data.nextBeforeDisplaySeq || 0);
			nextBeforeDisplaySeq.value = searchReturnPosition.value?.savedBeforeDisplaySeq ?? null;
			hasMoreBefore.value = Boolean(searchReturnPosition.value?.savedHasMoreBefore);
			if (before > 0 && (!nextBeforeDisplaySeq.value || before < nextBeforeDisplaySeq.value)) {
				nextBeforeDisplaySeq.value = before;
				hasMoreBefore.value = before > 1;
				timelinePageInitialized = true;
			}
			await nextTick();
		}
		if (!current()) return false;
		if (messageVisibility.hiddenIds.value.has(anchorId)) throw new Error('这条消息已隐藏，请在隐藏内容中预览');
		const node = searchResultNode(anchorId, hit.resource);
		if (!node) throw new Error('目标消息目前无法在历史记录中显示');
		if (scrollFrame) window.cancelAnimationFrame(scrollFrame);
		scrollFrame = 0;
		pinnedActiveTurnIndex = hit.fromMinimap ? turns.value.findIndex(turn => turn.user?.opId === hit.opId) : null;
		runProgrammaticScroll(() => {
			// A focused minimap stays open over the right-hand user bubble at
			// viewport center. Place the chosen prompt just below the return bar.
			const bar = hit.fromMinimap && scroller.value.parentElement?.querySelector('.search-return-bar');
			if (bar) scroller.value.scrollTop += node.getBoundingClientRect().top - bar.getBoundingClientRect().bottom - 12;
			else node.scrollIntoView({block: 'center', behavior: 'instant'});
		}, 250);
		highlightSearchNode(node);
		updateScrollerOverflow();
		scheduleActiveTurnFromScroll({force: true});
		return true;
	} catch (error) {
		if (current()) ElMessage.error(apiError(error));
		return false;
	} finally {
		if (current()) searchLocating.value = false;
	}
}

// The task panel closes itself before jumping; the return bar then offers the way back to that item.
async function locateFromWorkItems(target) {
	const located = await locateSearchResult({opId: target?.opId});
	workItemReturn.value = located ? {number: String(target.number || ""), label: String(target.label || "")} : null;
}
function returnToWorkItem() {
	const target = workItemReturn.value;
	void returnFromSearch();
	if (target) workItems.open(target.number);
}

function highlightNoteNode(node) {
	if (!node) return;
	window.clearTimeout(noteHighlightTimer);
	scroller.value?.querySelector('.note-hit-highlight')?.classList.remove('note-hit-highlight');
	node.classList.add('note-hit-highlight');
	noteHighlightTimer = window.setTimeout(() => {
		node.classList.remove('note-hit-highlight');
		noteHighlightTimer = 0;
	}, 2800);
}

async function locateFromNotes(target) {
	if (!target?.opId) return;
	const targetUuid = String(target.conversationUuid || activeConversationUuid.value || '');
	if (targetUuid && targetUuid !== String(activeConversationUuid.value || '')) {
		pendingCrossConversationNoteLocate = {...target, conversationUuid: targetUuid};
		window.dispatchEvent(new CustomEvent('openbear:open-conversation', {detail: {conversationUuid: targetUuid}}));
		return;
	}
	const located = await locateSearchResult({opId: target.opId});
	if (located) {
		highlightNoteNode(searchResultNode(target.opId));
		workItemReturn.value = null;
		noteReturn.value = {
			label: target.turnNumber ? `便签定位的第 ${target.turnNumber} 轮消息` : '便签定位的消息',
			reopenMobile: Boolean(target.reopenMobile),
		};
	} else {
		noteReturn.value = null;
	}
}

function returnToNotes() {
	const shouldReopen = Boolean(noteReturn.value?.reopenMobile);
	void returnFromSearch();
	if (shouldReopen) userNotes.openPanel({mobile: true});
}

async function handleCaptureTurnNote(payload) {
	if (!payload?.quote || !notesSettings.enabled) return;
	try {
		await userNotes.createNote({
			scope: 'session',
			opId: payload.opId,
			turnUuid: payload.turnUuid,
			turnNumber: payload.turnNumber,
			quote: payload.quote,
		});
		ElMessage.success('已记入本会话便签');
	} catch (error) {
		ElMessage.error(apiError(error));
	}
}

async function insertNoteTextToDraft(text) {
	const snippet = String(text || '').trim();
	if (!snippet) return;
	const current = String(draft.value || '');
	draft.value = current.trim() ? `${current.replace(/\s+$/, '')}\n\n${snippet}` : snippet;
	await focusComposer();
}

async function returnFromSearch() {
	const position = searchReturnPosition.value;
	if (!position || position.uuid !== String(activeConversationUuid.value || '')) return;
	const seq = ++searchNavigationGeneration;
	searchLocating.value = false;
	pinnedActiveTurnIndex = null;
	releaseSearchWindow();
	searchWindowActive.value = false;
	searchReturnPosition.value = null;
	searchBaseOperationIds.clear();
	nextBeforeDisplaySeq.value = position.savedBeforeDisplaySeq;
	hasMoreBefore.value = position.savedHasMoreBefore;
	if (position.follow) { lockAutoScroll(); return; }
	const anchor = position.anchor;
	if (anchor) {
		const index = findTurnIndexByIdentity(turns.value, position.identity);
		await restoreScrollAnchor(index >= 0 ? {...anchor, index} : anchor, {
			isCurrent: () => componentMounted && position.uuid === activeConversationUuid.value && seq === searchNavigationGeneration,
		});
	}
}

function returnToLatestFromSearch() {
	searchNavigationGeneration += 1;
	searchLocating.value = false;
	const position = searchReturnPosition.value;
	releaseSearchWindow();
	searchWindowActive.value = false;
	searchReturnPosition.value = null;
	searchBaseOperationIds.clear();
	if (position) {
		nextBeforeDisplaySeq.value = position.savedBeforeDisplaySeq;
		hasMoreBefore.value = position.savedHasMoreBefore;
	}
	lockAutoScroll();
}

async function loadEarlierOperations() {
	const conversationUuid = String(activeConversationUuid.value || "");
	const requestedCursor = Number(nextBeforeDisplaySeq.value || 0) || 0;
	if (
		!conversationUuid
		|| conversationUuid.startsWith("local:")
		|| !hasMoreBefore.value
		|| requestedCursor <= 0
		|| searchLocating.value
		|| timelinePageInFlight.value
	) return false;
	const seek = searchNavigationGeneration;
	const request = {
		generation: timelinePageGeneration,
		token: ++timelinePageRequestToken,
		conversationUuid,
	};
	timelinePageInFlight.value = request;
	try {
		const data = await Api.conversationOperations(conversationUuid, {
			timelineLimit: INITIAL_TIMELINE_LIMIT,
			beforeDisplaySeq: requestedCursor,
		});
		if (
			!sameTimelinePageRequest(timelinePageInFlight.value, request)
			|| request.generation !== timelinePageGeneration
			|| seek !== searchNavigationGeneration
			|| conversationUuid !== String(activeConversationUuid.value || "")
			|| timelinePageConversationUuid !== conversationUuid
			|| requestedCursor !== nextBeforeDisplaySeq.value
		) return false;
		const preservedActiveTurnIdentity = stableTurnIdentity(activeTurn.value);
		const activeTurnWasPinned = pinnedActiveTurnIndex !== null;
		const anchor = capturePrependAnchor(scroller.value);
		const incoming = normalizeOperations(Array.isArray(data?.operations) ? data.operations : []);
		// A page read above a distant seek is contiguous with that seek only.
		// Never promote it or its cursor into the reader's original timeline.
		const temporary = searchWindowActive.value && searchAddedOperationIds.size > 0;
		if (searchWindowActive.value) for (const op of incoming) {
			if (!temporary) searchBaseOperationIds.add(op.opId);
			else if (!searchBaseOperationIds.has(op.opId)) searchAddedOperationIds.add(op.opId);
		}
		const merged = mergeOperationSnapshots(orderedOperationsList(), incoming);
		replaceOperationSnapshots(merged);
		messages.value = projectOperationMessages(merged);
		if (chatState.value) chatState.value = {
			...chatState.value, operations: merged,
			modelCalls: mergeLedgerRows(chatState.value.modelCalls, data?.modelCalls),
			toolCalls: mergeLedgerRows(chatState.value.toolCalls, data?.toolCalls),
		};
		syncRunStateFromOperations(merged, chatState.value);
		const nextCursor = Number(data?.nextBeforeDisplaySeq || 0) || 0;
		const cursorProgressed = nextCursor > 0 && nextCursor < requestedCursor;
		hasMoreBefore.value = Boolean(data?.hasMoreBefore && cursorProgressed);
		nextBeforeDisplaySeq.value = hasMoreBefore.value ? nextCursor : null;
		if (searchReturnPosition.value && !temporary) {
			searchReturnPosition.value.savedBeforeDisplaySeq = nextBeforeDisplaySeq.value;
			searchReturnPosition.value.savedHasMoreBefore = hasMoreBefore.value;
		}
		timelinePageInitialized = true;
		const remappedActiveTurnIndex = findTurnIndexByIdentity(turns.value, preservedActiveTurnIdentity);
		if (remappedActiveTurnIndex >= 0) {
			activeTurnIndex.value = remappedActiveTurnIndex;
			if (activeTurnWasPinned) pinnedActiveTurnIndex = remappedActiveTurnIndex;
		}
		await nextTick();
		if (
			!sameTimelinePageRequest(timelinePageInFlight.value, request)
			|| request.generation !== timelinePageGeneration
			|| seek !== searchNavigationGeneration
			|| conversationUuid !== String(activeConversationUuid.value || "")
		) return false;
		const el = scroller.value;
		if (el && anchor) {
			runProgrammaticScroll(() => {
				el.scrollTop = prependAnchoredScrollTop(anchor, el.scrollHeight);
			}, 120);
			updateScrollerOverflow();
			scheduleActiveTurnFromScroll({force: true});
		}
		return true;
	} catch (error) {
		console.warn("earlier operation page load failed", error);
		return false;
	} finally {
		timelinePageInFlight.value = settleTimelinePageRequest(timelinePageInFlight.value, request);
	}
}

function requestEarlierPageFromUser({explicitUpward = false, previousScrollTop = null} = {}) {
	const currentScrollTop = Number(scroller.value?.scrollTop || 0);
	const shouldRequest = shouldRequestEarlierPage({
		programmaticScroll: programmaticScrollDepth > 0,
		userIntent: hasRecentUserScrollIntent(),
		explicitUpward,
		previousScrollTop,
		scrollTop: currentScrollTop,
		threshold: LOAD_EARLIER_SCROLL_THRESHOLD,
	});
	if (!shouldRequest) return false;
	// Consume this input direction before the async prepend. Its height
	// compensation and any delayed layout scroll therefore cannot request a
	// second page without a new wheel/touch/pointer gesture.
	userScrollIntentAt = 0;
	void loadEarlierOperations();
	return true;
}

function handleScrollerScroll() {
	scheduleActivityRead();
	const el = scroller.value;
	if (!el) return;
	const previousScrollTop = lastScrollerScrollTop;
	lastScrollerScrollTop = Number(el.scrollTop || 0);
	updateScrollerOverflow();
	const atBottom = scrollerAtBottom(el);
	const now = Date.now();
	const userIntent = hasRecentUserScrollIntent(now);
	// Pagination must be behind the programmatic guard. In particular, the
	// scrollTop adjustment after prepend is never interpreted as user movement.
	if (programmaticScrollDepth > 0) {
		scheduleActiveTurnFromScroll();
		return;
	}
	if (userIntent) {
		requestEarlierPageFromUser({previousScrollTop});
		pinnedActiveTurnIndex = null;
	}
	// Only user-driven movement changes the lock state. Programmatic scrolls and
	// layout reflows must not silently unlock/re-lock while the user is reading.
	if (autoScrollLocked.value && !atBottom && userIntent) {
		unlockAutoScroll();
	}
	if (!autoScrollLocked.value && atBottom && userIntent && now - explicitUnlockAt > EXPLICIT_UNLOCK_GRACE_MS) {
		autoScrollLocked.value = true;
	}
	scheduleActiveTurnFromScroll({force: userIntent});
}

function handleScrollerWheel(event) {
	pinnedActiveTurnIndex = null;
	markUserScrollIntent();
	const scrollingUp = Number(event?.deltaY || 0) < 0;
	lastScrollerScrollTop = Number(scroller.value?.scrollTop || 0);
	// When locked, an upward scroll means the user wants to read history:
	// unlock and let the browser scroll normally. At the loaded top, the same
	// gesture transparently prepends the previous SQL page.
	if (autoScrollLocked.value && scrollingUp) unlockAutoScroll();
	if (programmaticScrollDepth > 0) return;
	requestEarlierPageFromUser({explicitUpward: scrollingUp});
}

function handleScrollerTouchStart(event) {
	const touch = event?.touches?.[0];
	touchScrollClientY = touch ? Number(touch.clientY) : null;
	lastScrollerScrollTop = Number(scroller.value?.scrollTop || 0);
	markUserScrollIntent();
}

function handleScrollerTouchMove(event) {
	const touch = event?.touches?.[0];
	const currentClientY = touch ? Number(touch.clientY) : null;
	const scrollingUp = touchMovesTimelineUp(touchScrollClientY, currentClientY);
	touchScrollClientY = currentClientY;
	pinnedActiveTurnIndex = null;
	markUserScrollIntent();
	if (autoScrollLocked.value && scrollingUp) unlockAutoScroll();
	if (programmaticScrollDepth > 0) return;
	requestEarlierPageFromUser({explicitUpward: scrollingUp});
}

function handleScrollerTouchEnd() {
	touchScrollClientY = null;
}

// Following the last token while the reader is interacting moves the next
// row underneath the pointer. The normal send path re-enables following.
function readInteractiveAnswer(event) {
	if (!event?.target?.closest?.('.ia-answer, .md-table-shell')) return;
	const el = scroller.value, content = timelineContent.value;
	if (!el || !content) return;
	unlockAutoScroll();
	// If filtering shortens the last answer, only keep the space needed for
	// the current scroll position, after the transcript, not inside the table.
	const room = el.getBoundingClientRect().bottom - content.getBoundingClientRect().top;
	content.style.minHeight = el.scrollTop > 0 ? `${Math.ceil(room)}px` : '';
	readingAnchor = captureScrollAnchor();
}
watch([autoScrollLocked, activeConversationUuid], ([locked, uuid], [, previous]) => {
	if (timelineContent.value && (locked || uuid !== previous)) timelineContent.value.style.minHeight = '';
}, {flush:'sync'});

function handleScrollerPointerDown(event) {
	readInteractiveAnswer(event);
	lastScrollerScrollTop = Number(scroller.value?.scrollTop || 0);
	markUserScrollIntent();
}

async function scrollBottom(options = {}) {
	const force = Boolean(options?.force);
	if ((!force && !autoScrollLocked.value) || (options?.isCurrent && !options.isCurrent())) return;
	await nextTick();
	if (options?.isCurrent && !options.isCurrent()) return;
	if (scroller.value) {
		runProgrammaticScroll(() => {
			scroller.value.scrollTop = scroller.value.scrollHeight;
		}, Number(options?.durationMs || 120));
		updateScrollerOverflow();
		scheduleActiveTurnFromScroll({force: true});
	}
}

function scheduleScrollBottom(options = {}) {
	const force = Boolean(options?.force);
	if (!force && !autoScrollLocked.value) return;
	if (scrollFrame) return;
	scrollFrame = window.requestAnimationFrame(async () => {
		scrollFrame = 0;
		await nextTick();
		if ((force || autoScrollLocked.value) && scroller.value) {
			const el = scroller.value;
			const height = el.scrollHeight;
			// A collapsed reasoning strip can grow horizontally without moving the tail.
			if (!force && options.cause === "tail" && el.scrollTop + el.clientHeight >= height) return;
			runProgrammaticScroll(() => {
				el.scrollTop = height;
			}, Number(options?.durationMs || 120));
			updateScrollerOverflow();
			scheduleActiveTurnFromScroll({force: true});
		}
	});
}

// Media dimensions can arrive after the last timeline frame. Treat only media
// as tail growth, not an Agent panel or a reader opening a disclosure.
function onTranscriptMediaLoad(event) {
	if (!autoScrollLocked.value) return;
	const tag = event.target?.tagName;
	if (tag === 'VIDEO' || tag === 'IMG') scheduleScrollBottom({cause: 'tail'});
}

function cancelScheduledUiWork() {
	if (scrollFrame) window.cancelAnimationFrame(scrollFrame);
	if (activeTurnScrollFrame) window.cancelAnimationFrame(activeTurnScrollFrame);
	if (activeTurnScrollTimer) window.clearTimeout(activeTurnScrollTimer);
	if (scrollerReflowFrame) window.cancelAnimationFrame(scrollerReflowFrame);
	if (streamFlushFrame) window.cancelAnimationFrame(streamFlushFrame);
	if (streamFlushTimer) window.clearTimeout(streamFlushTimer);
	scrollFrame = 0;
	activeTurnScrollFrame = 0;
	activeTurnScrollTimer = 0;
	scrollerReflowFrame = 0;
	streamFlushFrame = 0;
	streamFlushTimer = 0;
	streamFlushPending = false;
	pendingProjectionOps = null;
	pendingScrollImpact = "none";
	pendingPreserveAnchor = null;
	pendingTerminalFrame = null;
	if (operationResyncTimer) {
		window.clearTimeout(operationResyncTimer);
		operationResyncTimer = null;
	}
	operationResyncInFlight = null;
}

function closeWs() {
	terminalStateRefreshScheduler.invalidate();
	cancelScheduledUiWork();
	if (reconnectTimer) {
		window.clearTimeout(reconnectTimer);
		reconnectTimer = null;
	}
	if (ws) {
		try {
			ws.onclose = null;
			ws.onerror = null;
			ws.onmessage = null;
			ws.close();
		} catch { /* ignore */
		}
	}
	ws = null;
	wsConversationUuid = "";
}

function normalizePendingSteering(items = []) {
	return (Array.isArray(items) ? items : [])
		.map((item) => ({
			id: String(item?.id || item?.messageUuid || item?.turnUuid || `${Date.now()}-${Math.random()}`),
			text: String(item?.visibleText || item?.text || item?.content || "").trim(),
			...(item?.referenceBundleId ? {referenceBundleId: item.referenceBundleId, references: item.references || []} : {}),
			attachments: (Array.isArray(item?.attachments) ? item.attachments : [])
				.map((attachment) => String(attachment?.fileName || attachment?.name || attachment?.file_name || "").trim()).filter(Boolean),
			submittedAtMs: Number(item?.submittedAtMs || 0) || Date.now(),
		}))
		.filter((item) => item.text);
}

function updatePendingSteering(items = []) {
	pendingSteering.value = normalizePendingSteering(items);
}

// Offered under the latest reply only while nothing else is running or waiting for the user.
// One shared empty list keeps run-state churn from re-rendering the transcript.
const NO_PROMPT_SUGGESTIONS = Object.freeze([]);
const transcriptPromptSuggestions = computed(() => (
	running.value || pendingConfirmations.value.length || pendingSteering.value.length || replayingProgress.value || !visiblePromptSuggestions.value.length
		? NO_PROMPT_SUGGESTIONS : visiblePromptSuggestions.value
));
watch(() => transcriptPromptSuggestions.value.join("\n"), (items) => {
	if (items) void scrollBottom();
}, {flush: "post"});

function updatePromptSuggestions(data, conversationUuid = activeConversationUuid.value) {
	const items = (Array.isArray(data?.items) ? data.items : []).map((item) => String(item || "").trim()).filter(Boolean);
	promptSuggestions.value = {conversationUuid: String(conversationUuid || ""), items};
}

async function pickPromptSuggestion(text) {
	draft.value = String(text || "");
	await focusComposer();
}

async function dismissPromptSuggestions() {
	const uuid = String(activeConversationUuid.value || "");
	updatePromptSuggestions(null, uuid);
	try {
		await Api.dismissPromptSuggestions(uuid);
	} catch (error) {
		ElMessage.error(apiError(error) || "关闭推荐失败");
	}
}

function applyPendingSteeringEvent(data = {}) {
	const action = String(data.action || "snapshot");
	if (action === "drain" || action === "clear") {
		const ids = new Set((Array.isArray(data.itemIds) ? data.itemIds : []).map((x) => String(x)).filter(Boolean));
		pendingSteering.value = ids.size ? pendingSteering.value.filter((item) => !ids.has(String(item.id))) : [];
		return;
	}
	updatePendingSteering(data.items || []);
}

function finishPendingOutboundSend(requestId) {
	const pending = outboundSends.take(String(requestId || ""));
	if (!pending) return false;
	closeOutboundSocket(pending);
	setUploadProgress(pending.conversationUuid, {});
	sendPending.value = false;
	// Only release attachments belonging to this request. The user may already
	// have added files for their next message while this ACK was in flight.
	const sentIds = new Set(pending.attachments.map((item) => item.id));
	queueSentAttachmentPreviewRevokes(pending.previewUrls || []);
	releaseSentAttachments(pending.conversationUuid, sentIds);
	return true;
}

function restoreReleasedOutboundSend(pending, error = "send_failed", {uncertain = false} = {}) {
	if (!pending) return false;
	pending.uploadController?.abort();
	closeOutboundSocket(pending);
	if (pending.attachments.length) setUploadProgress(pending.conversationUuid, Object.fromEntries(pending.attachments.map(item => [item.id, {phase: "failed", percent: 0}])));
	sendPending.value = Boolean(outboundSends.current);
	const uuid = pending.conversationUuid;
	const isActive = uuid === activeConversationUuid.value;
	const currentDraft = isActive ? draft.value : (pending.editorDraft || "");
	const restoredDraft = restoreOutboundDraft(pending.draftText, currentDraft);
	setDraftForConversation(uuid, restoredDraft);
	// Retain the original files as well as any new draft attachments. Recreate
	// previews if a file was removed while awaiting its acceptance receipt.
	restoreReleasedAttachments(uuid, pending.attachments);
	if (!isActive) return true;
	if (error === 'work_device_changed') workDevicePicker.value?.refresh();
	if (pending.optimisticId) {
		messages.value = messages.value.filter((message) => String(message?.id || "") !== pending.optimisticId);
	}
	draft.value = restoredDraft;
	adjustComposerHeight();
	// Do not turn off a real run whose frames arrived before a lost ACK.
	const operations = orderedOperationsList();
	syncRunStateFromOperations(operations, operations.length ? null : chatState.value);
	status.value = uncertain ? "发送结果未确认" : (["busy", "conversation_compacting"].includes(error) ? "会话正在处理其他操作" : "发送失败");
	return true;
}

function restorePendingOutboundSend(requestId, error = "send_failed") {
	return restoreReleasedOutboundSend(outboundSends.take(String(requestId || "")), error);
}

function recoverUnconfirmedSend(pending) {
	if (!pending) return;
	const uncertain = pending.phase === "sent";
	restoreReleasedOutboundSend(pending, "send_timeout", {uncertain});
	ElMessage.warning({
		message: uncertain
			? "发送结果未确认，草稿和附件已保留。请先核对会话再重试；不会自动重发。"
			: "消息未能发送，草稿和附件已恢复，请检查连接后重试。",
		duration: 8000,
	});
	const uuid = pending.conversationUuid;
	const generation = sendAttemptGeneration;
	const isCurrent = () => componentMounted && uuid === activeConversationUuid.value && generation === sendAttemptGeneration;
	if (!isCurrent() || String(uuid).startsWith("local:")) return;
	// The UI is already unlocked. A failed HTTP refresh must not lock it again.
	closeWs();
	void connectWs(uuid);
	void load({conversationUuid: uuid, scrollMode: "preserve", manageLoading: false, isCurrent}).then(() => {
		if (isCurrent() && uncertain && !running.value) status.value = "发送结果未确认，请核对会话";
	});
}

function closeOutboundSocket(pending) {
	if (!pending?.sendSocket) return;
	const socket = pending.sendSocket;
	pending.sendSocket = null;
	socket.onmessage = null;
	socket.onclose = null;
	socket.onerror = null;
	socket.close();
}

// A send owns its socket for the entire ACK window. Navigation may close the
// visible timeline socket but cannot redirect or drop an in-flight send.
async function responsiveOutboundSocket(pending, isCurrent) {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		if (!isCurrent()) throw new Error("send_cancelled");
		// Reuse the last known cursor of this send's own conversation. The
		// timeline may now show B, so its current lastFrameSeq is not A's cursor.
		const cursor = timelinePageInitialized && timelinePageConversationUuid === pending.conversationUuid
			? lastFrameSeq.value : pending.sendFrameSeq;
		const socket = contextWebSocket(conversationWsUrl(pending.conversationUuid, cursor, {bootstrap: "incremental"}));
		pending.sendSocket = socket;
		socket.onmessage = (event) => {
			let data;
			try { data = JSON.parse(event.data || "{}"); } catch { return; }
			if (data.requestId !== pending.requestId) return;
			if (data.type === "ack") finishPendingOutboundSend(data.requestId);
			else if (data.type === "error") {
				const restored = restorePendingOutboundSend(data.requestId, data.error);
				if (restored) ElMessage.error(workDeviceError(String(data.error || "发送失败")));
			}
		};
		const recoverSendSocket = () => {
			if (pending.sendSocket !== socket || pending.phase !== "sent") return;
			recoverUnconfirmedSend(outboundSends.take(pending.requestId));
		};
		socket.onerror = recoverSendSocket;
		socket.onclose = recoverSendSocket;
		try {
			await waitForSocketOpen(socket);
			if (!isCurrent()) throw new Error("send_cancelled");
			await probeSocket(socket);
			if (!isCurrent()) throw new Error("send_cancelled");
			return socket;
		} catch (error) {
			if (pending.sendSocket === socket) closeOutboundSocket(pending);
			if (!isCurrent() || attempt === 1) throw error;
		}
	}
}

function leavePendingSend() {
	sendAttemptGeneration += 1;
	const pending = outboundSends.current;
	if (pending) restoreReleasedOutboundSend(outboundSends.take(pending.requestId));
}

function handleWsMessage(raw, source = {}) {
	if (source.socket && (source.socket !== ws || source.conversationUuid !== wsConversationUuid
		|| source.conversationUuid !== props.conversationUuid)) return;
	let data = null;
	try {
		data = JSON.parse(raw?.data || raw || "{}");
	} catch {
		return;
	}
	// A pong or live update also proves the writer has finished its handshake,
	// even when an older peer omits an empty bootstrap.
	if (source.replay && (data.type === 'pong' || data.type === 'live' || data.type === 'live_snapshot')) {
		finishTimelineReplay(source, data.frameSeq);
	}
	if (data.type === "page_request") {
		const socket = source.socket || ws;
		if (!props.pageHost || !socket) return;
		Promise.resolve().then(() => props.pageHost(data)).catch((error) => ({ok: false, error: "page_action_failed", message: String(error?.message || error)}))
			.then((result) => { if (socket.readyState === 1) socket.send(JSON.stringify({type: "page_result", requestId: data.requestId, result})); });
		return;
	}
	if (data.type === "task_memory.changed") {
		const event = taskMemoryChangedTransportEvent(data, {
			activeConversationUuid: activeConversationUuid.value,
			sourceConversationUuid: source.conversationUuid,
			socketConversationUuid: wsConversationUuid,
			sourceIsActive: !source.socket || source.socket === ws,
		});
		if (event) taskMemoryChangedEvent.value = event;
		return;
	}
	if (data.type === "work_items.changed") {
		workItems.changed(data);
		return;
	}
	if (data.type === "message_visibility.changed") {
		messageVisibility.apply(data.visibility);
		return;
	}
	if (data.type === "collab_requests") {
		collabRequests.changed(String(data.conversationUuid || ""));
		return;
	}
	if (data.type === "bootstrap") {
		messageVisibility.apply(data.messageVisibility);
		finishTimelineReplay(source, data.frameSeq);
		updatePendingConfirmations(data.pendingConfirmations || []);
		updatePendingSteering(data.pendingSteering || []);
		if (data.promptSuggestions) updatePromptSuggestions(data.promptSuggestions, source.conversationUuid);
		return;
	}
	if (data.type === "resync_required") {
		source.replay = null;
		debugFrames("ws-resync-required", data);
		void resyncOperationFrames({...data, requiresFullState: true});
		return;
	}
	if (data.type === "state") {
		source.replay = null;
		debugFrames("ws-state", {state: data.state});
		const state = data.state || {};
		messageVisibility.apply(state.messageVisibility, false);
		const beforeSignature = visibleEventSignatureForMessages(messages.value);
		const preserveAnchor = !autoScrollLocked.value ? captureScrollAnchor() : null;
		const ops = loadOperationsFromState(state);
		const preserveOptimisticMessages = shouldPreserveOptimisticMessages(state) && !ops.length;
		if (!preserveOptimisticMessages)
			messages.value = ops.length ? projectOperationMessages(ops) : (Array.isArray(state.messages) ? state.messages : []);
		chatState.value = {
			...state,
			usage: normalizeLedgerUsageBaseline(state.usage || {}),
		};
		updatePendingConfirmations(state.pendingConfirmations || []);
		updatePendingSteering(state.pendingSteering || []);
		if (state.promptSuggestions) updatePromptSuggestions(state.promptSuggestions, source.conversationUuid);
		lastStats.value = null;
		if (ops.length) syncRunStateFromOperations(ops, state);
		else {
			running.value = Boolean(state.running);
			foregroundRunning.value = Boolean(state.running && !state.backgroundRunning);
			rootTurnRunning.value = false;
			clearActiveRun();
			status.value = state.backgroundRunning ? (state.backgroundStatus || "Agent 后台执行中") : (state.conversation?.currentStatus || (running.value ? "运行中" : "就绪"));
			if (!running.value) runStartedAt.value = 0;
		}
		replayBufferedOperationFrames(Number(state.frameSeq || state.facts?.latestFrameSeq || 0));
		if (operationFrameBuffer.blocked) scheduleOperationStateResync({requiresFullState: true});
		workItems.schedule();
		const afterSignature = visibleEventSignatureForMessages(messages.value);
		noteVisibleOutput(messages.value, {force: true});
		if (autoScrollLocked.value && beforeSignature !== afterSignature) scrollBottom();
		else if (preserveAnchor) void restoreScrollAnchor(preserveAnchor);
		return;
	}
	if (data.type === "conversation_reset") {
		applyCommittedTurnDeletion(activeConversationUuid.value, data.deletedRootTurns);
		void load({scrollMode: "preserve", replaceOperations: true});
		return;
	}
	if (data.type === "stopped") {
		convergeStoppedAcknowledgement({
			message: data,
			sourceSocket: source.socket,
			activeSocket: ws,
			sourceConversationUuid: source.conversationUuid,
			socketConversationUuid: wsConversationUuid,
			activeConversationUuid: activeConversationUuid.value,
			setStatus: (nextStatus) => {
				status.value = nextStatus;
			},
			refreshCurrentState: (reason) => scheduleTerminalStateRefresh(reason),
			refreshConversationList: () => emit("conversations-refresh"),
		});
		return;
	}
	if (data.type === "live" || data.type === "live_snapshot") {
		const ops = Array.isArray(data.ops) ? data.ops : [];
		// Snapshot entries replace the payload whatever action they were serialized with.
		applyLiveOperationMessage(data.type === "live_snapshot" ? ops.map((op) => ({...op, action: "snapshot"})) : ops);
		return;
	}
	if (data.type === "frame") {
		const frame = data.frame || {};
		if (source.replay) source.replay.add(frame);
		else receiveTimelineFrame(frame);
		return;
	}
	if (data.type === "event") return;
	if (data.type === "web_confirmation") {
		updatePendingConfirmations(data.confirmations || data.confirmation || []);
		return;
	}
	if (data.type === "prompt_suggestions") {
		updatePromptSuggestions(data, source.conversationUuid);
		return;
	}
	if (data.type === "pending_steering") {
		const anchor = !autoScrollLocked.value ? captureScrollAnchor() : null;
		applyPendingSteeringEvent(data);
		if (anchor) void restoreScrollAnchor(anchor);
		return;
	}
	if (data.type === "ack") {
		finishPendingOutboundSend(data.requestId);
		return;
	}
	if (data.type === "error") {
		const error = String(data.error || "WebSocket 错误");
		const restored = restorePendingOutboundSend(data.requestId, error);
		if (restored && ["busy", "conversation_compacting"].includes(error)) {
			ElMessage.warning("会话正在处理其他操作，消息未发送，草稿已恢复");
		} else {
			ElMessage.error(data.referenceError ? `${referenceErrorText(error)}${data.referenceError.label ? '：' + data.referenceError.label : ''}` : workDeviceError(error));
		}
	}
}

function receiveTimelineFrame(frame, replaying = false) {
	if (conversationStateRequests.pending || operationResyncInFlight || operationFrameBuffer.blocked) operationFrameBuffer.add(frame);
	if (operationFrameBuffer.blocked) return false;
	const shouldApply = shouldApplyOperationFrame(frame, {
		operationsById: operationsById.value,
		revisionByOpId: revisionByOpId.value,
		lastFrameSeq: lastFrameSeq.value,
	});
	debugFrames("ws-frame", {shouldApply, frame});
	return shouldApply && applyOperationFrameMessage(frame, {replaying}).applied;
}

function terminalDelivery(op) {
	return isRootRunTerminalFrame(op)
		|| (['tool', 'agent', 'assistant_message'].includes(op.opType) && isTerminalOperationFrame(op));
}

function finishTimelineReplay(source, highWater) {
	// The incremental bootstrap closes the durable gap, before any live events.
	// An interrupted socket takes its uncommitted frames with it, not the cursor.
	const replay = source.replay;
	source.replay = null;
	if (!replay) return;
	if (replay.blocked) {
		operationFrameBuffer.requireSnapshotThrough(highWater);
		scheduleOperationStateResync({requiresFullState: true});
		return;
	}
	navigation.retry();
	let changed = false, delivered = false;
	replay.replayAfter(0, frame => {
		if (!receiveTimelineFrame(frame, true)) return;
		changed = true;
		delivered ||= terminalDelivery(frame);
	});
	if (!changed || operationFrameBuffer.blocked) return;
	pendingProjectionOps = orderedOperationsList();
	workMotion.instant = true;
	scheduleProjectedMessagesFlush({force: true});
	// The entire run can start and finish inside one paint (idle -> idle).
	// The revision and a real running -> idle transition share one Vue tick.
	if (delivered) overviewFilesRevision.value++;
	nextTick(() => { workMotion.instant = false; });
}

async function connectWs(conversationUuid = props.conversationUuid, {recover = false} = {}) {
	if (pageSession.blocked || (globalThis.document?.hidden && desktopClient && !props.pageHost)) return null;
	const uuid = conversationUuid;
	if (!uuid || String(uuid).startsWith("local:")) return null;
	if (ws && wsConversationUuid === uuid && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return ws;
	closeWs();
	wsConversationUuid = uuid;
	const socket = contextWebSocket(conversationWsUrl(uuid, lastFrameSeq.value, {bootstrap: "incremental"}));
	ws = socket;
	const source = {socket, conversationUuid: uuid, replay: recover ? createOperationFrameBuffer() : null};
	socket.onmessage = (event) => handleWsMessage(event, source);
	// Keep the baseline user-visible connection acknowledgement even though the
	// transport now bootstraps incrementally instead of sending a second state.
	socket.onopen = () => {
		if (ws !== socket || wsConversationUuid !== uuid || !componentMounted) return;
		if (props.pageHost) socket.send(JSON.stringify({type: "page_host"}));
		if (referenceCatalog.retryAt) reconnectReferenceCatalog();
		status.value = running.value ? status.value : "已连接";
		workItems.socketOpened(uuid);
		if (recover) taskMemoryChangedEvent.value = {type: 'task_memory.refresh', conversationUuid: uuid, reconnect: true};
		if (operationFrameBuffer.blocked) scheduleOperationStateResync({requiresFullState: true});
	};
	socket.onerror = () => {
		if (ws !== socket || wsConversationUuid !== uuid) return;
		status.value = "连接异常";
		// The timeline socket is not the send's ACK socket.
	};
	socket.onclose = () => {
		if (ws !== socket || wsConversationUuid !== uuid) return;
		terminalStateRefreshScheduler.invalidate();
		if (!reconnectTimer) reconnectTimer = window.setTimeout(() => {
			reconnectTimer = null;
			if (!['offline', 'expired', 'restarting', 'retrying'].includes(referenceCatalog.connection)) void connectWs(uuid, {recover: true});
		}, 1200);
	};
	return socket;
}

function checkConnectionOnResume() {
	if (!componentMounted) return;
	if (document.visibilityState !== "visible") {
		// A suspended HTTP/probe chain cannot own the next foreground visit.
		// Its result remains guarded; no send socket or upload is cancelled.
		connectionResumePromise = null;
		return;
	}
	outboundSends.checkDeadline();
	if (connectionResumePromise || isLocalConversation.value) return;
	const uuid = activeConversationUuid.value;
	// pageshow/focus may arrive before the first HTTP snapshot (or mid-switch).
	// Connecting here with the reset cursor would replay all retained history.
	if (!uuid || !timelinePageInitialized || timelinePageConversationUuid !== uuid) return;
	const generation = sendAttemptGeneration;
	const isCurrent = () => componentMounted && uuid === activeConversationUuid.value
		&& generation === sendAttemptGeneration && connectionResumePromise === promise;
	const promise = (async () => {
		let socket = null;
		try {
			socket = await connectWs(uuid, {recover: true});
			await waitForSocketOpen(socket);
			if (!isCurrent() || socket !== ws) return;
			await probeSocket(socket);
		} catch {
			if (!isCurrent() || !socket || socket !== ws) return;
			closeWs();
			socket = await connectWs(uuid, {recover: true});
		}
		if (!isCurrent() || socket !== ws) return;
		// A pong proves transport liveness, not that the suspended page received
		// every message/terminal frame. Always read a fresh authoritative state.
		await load({conversationUuid: uuid, scrollMode: "preserve", manageLoading: false, fresh: true, isCurrent});
	})().finally(() => {
		if (connectionResumePromise === promise) connectionResumePromise = null;
	});
	connectionResumePromise = promise;
}

async function ensureServerConversationForSend(firstText, pending) {
	// A navigation during the first scroll/async preparation must not retarget A to B.
	if (!String(pending.conversationUuid).startsWith("local:")) return pending.conversationUuid;
	if (pending.localRunConfig === null && props.conversationUuid !== pending.conversationUuid)
		throw new Error("本地会话默认配置尚未读取完成，草稿和附件已保留");
	if (props.conversationUuid === pending.conversationUuid) await ensureLocalRunDefaults();
	if (!outboundSends.isCurrent(pending)) return "";
	if (pending.localRunConfig === null && props.conversationUuid !== pending.conversationUuid)
		throw new Error("本地会话默认配置尚未读取完成，草稿和附件已保留");
	const title = initialConversationTitle(referenceDisplayText(firstText || "新会话"));
	const extensions = extensionDraft(pending.conversationUuid);
	const submittedRunConfig = pending.localRunConfig || completeLocalRunConfig();
	const created = await Api.createConversation({title, runConfig: submittedRunConfig, folderId: pending.localFolderId, ...pending.localWorkDevice, ...(extensions ? {extensions} : {}),
		...(props.createExtras?.(pending.conversationUuid) || {})});
	if (!outboundSends.isCurrent(pending)) return "";
	const uuid = created.conversation?.conversationUuid || created.state?.conversationUuid || "";
	if (!uuid) throw new Error("conversation_create_failed");
	forgetLocalDraftChoices();
	forgetExtensionDraft(pending.conversationUuid);
	const sourceUuid = pending.conversationUuid;
	pending.conversationUuid = uuid;
	const stillViewingSource = props.conversationUuid === sourceUuid;
	if (stillViewingSource) localToServerTransitionUuid.value = uuid;
	// The composer keeps these files until a receipt releases them, so they must
	// follow the conversation to its server id before any receipt can arrive.
	migrateAttachmentDraft(sourceUuid, uuid);
	pending.promoteApps?.(uuid);
	if (stillViewingSource) {
		chatState.value = mergeCreatedConversationState(chatState.value, created, uuid, submittedRunConfig);
		emit("conversation-created", uuid);
	} else {
		clearDraftForConversation(sourceUuid);
		emit("conversations-refresh");
	}
	await nextTick();
	return uuid;
}

function mergeCreatedConversationState(previousState, created, uuid, submittedRunConfig = null) {
	const prev = previousState && typeof previousState === "object" ? previousState : {};
	const serverState = created?.state && typeof created.state === "object" ? created.state : null;
	if (serverState) {
		const {
			messages: _messages,
			operations: _operations,
			running: _running,
			backgroundRunning: _backgroundRunning,
			live: _live,
			...authoritative
		} = serverState;
		return {
			...prev,
			...authoritative,
			conversationUuid: uuid,
			conversation: created?.conversation && typeof created.conversation === "object"
				? {...(serverState.conversation || {}), ...created.conversation, conversationUuid: uuid}
				: {...(serverState.conversation || prev.conversation || {}), conversationUuid: uuid},
		};
	}
	const fallback = {...prev, conversationUuid: uuid};
	if (created?.conversation && typeof created.conversation === "object") {
		fallback.conversation = {...(prev.conversation || {}), ...created.conversation, conversationUuid: uuid};
	}
	if (submittedRunConfig && typeof submittedRunConfig === "object") {
		if (submittedRunConfig.contextStrategy) fallback.contextStrategy = submittedRunConfig.contextStrategy;
		if (submittedRunConfig.imageOneTurn) fallback.imageOneTurn = normalizeImageOneTurn(submittedRunConfig.imageOneTurn);
		if (Object.hasOwn(submittedRunConfig, "promptTemplate")) fallback.promptTemplate = normalizePromptTemplate(submittedRunConfig.promptTemplate);
		if (submittedRunConfig.mainModel) fallback.model = submittedRunConfig.mainModel;
		if (submittedRunConfig.mainThinkingLevel) {
			fallback.thinkingLevel = submittedRunConfig.mainThinkingLevel;
			fallback.effectiveThinkingLevel = submittedRunConfig.mainThinkingLevel;
		}
		if (typeof submittedRunConfig.mainFastMode === "boolean") {
			fallback.fastMode = submittedRunConfig.mainFastMode;
			fallback.effectiveFastMode = submittedRunConfig.mainFastMode;
		}
		if (
			Object.hasOwn(submittedRunConfig, "agentModel")
			|| Object.hasOwn(submittedRunConfig, "agentThinkLevel")
			|| Object.hasOwn(submittedRunConfig, "agentFastMode")
		) {
			const prevAgent = prev.agentRunConfig && typeof prev.agentRunConfig === "object" ? prev.agentRunConfig : {};
			const agentModel = String(submittedRunConfig.agentModel || "");
			const effectiveAgentModel = agentModel || String(fallback.model || "");
			fallback.agentRunConfig = {
				...prevAgent,
				model: agentModel,
				thinkLevel: String(submittedRunConfig.agentThinkLevel || ""),
				fastMode: submittedRunConfig.agentFastMode === true || submittedRunConfig.agentFastMode === false
					? submittedRunConfig.agentFastMode : null,
				effective: {
					...(prevAgent.effective || {}),
					model: effectiveAgentModel,
				},
			};
		}
	}
	return fallback;
}

function applyLoadedConversationState(data, conversationUuid, {replaceOperations = false, runConfigVersionAtRequest = null, snapshot} = {}) {
	if (replaceOperations && searchWindowActive.value) {
		// Explicit mutation/reset may have deleted the sought turn. Only normal
		// recovery snapshots preserve historical search windows.
		searchNavigationGeneration += 1;
		searchWindowActive.value = false;
		searchReturnPosition.value = null;
		searchBaseOperationIds.clear();
		searchAddedOperationIds.clear();
		searchLocating.value = false;
	}
	messageVisibility.apply(data.messageVisibility, false);
	const mergeExisting = !replaceOperations
		&& timelinePageConversationUuid === String(conversationUuid || "")
		&& operationsById.value.size > 0;
	const incoming = Array.isArray(data.operations) ? data.operations : [];
	const boundary = Number(data.nextBeforeDisplaySeq);
	// Active turns may be included as extras below the true page boundary.
	// Only overlap with the continuous tail proves that no gap was skipped.
	const gap = mergeExisting && data.hasMoreBefore && boundary > 0 && !incoming.some(op =>
		Number(op.displaySeq) === boundary && operationsById.value.has(op.opId) && !searchAddedOperationIds.has(op.opId));
	const recovery = mergeExisting && (gap || operationFrameBuffer.blocked);
	if (recovery || (mergeExisting && incoming.some(op => terminalDelivery(op)
		&& (!operationsById.value.has(op.opId) || op.revision > operationsById.value.get(op.opId).revision)))) {
		overviewFilesRevision.value++;
	}
	const ops = loadOperationsFromState(data, {merge: mergeExisting, replace: replaceOperations});
	if (gap && searchReturnPosition.value) {
		// Retain the current seek, but return to the new continuous cursor.
		searchReturnPosition.value.savedBeforeDisplaySeq = boundary;
		searchReturnPosition.value.savedHasMoreBefore = true;
	}
	applyTimelinePageMetadata(data, conversationUuid, {preserve: mergeExisting && (!gap || searchAddedOperationIds.size > 0)});
	if (!mergeExisting || recovery || !navigationPage.value) {
		navigationPage.value = data.hasMoreBefore && !isAssistant.value && !data.conversation?.assistant
			? {uuid: conversationUuid} : null;
	} else navigation.retry();
	const preserveOptimisticMessages = shouldPreserveOptimisticMessages(data) && !ops.length;
	if (!preserveOptimisticMessages) messages.value = ops.length ? projectOperationMessages(ops) : (Array.isArray(data.messages) ? data.messages : []);
	chatState.value = {
		...data,
		operations: ops,
		usage: normalizeLedgerUsageBaseline(data.usage || {}),
	};
	if (
		runConfigVersionAtRequest !== null
		&& runConfigOverride.value?.conversationUuid === String(conversationUuid || "")
		&& mayRetireRunConfigOverride(runConfigVersionAtRequest, runConfigSaves.appliedVersion)
	) runConfigOverride.value = null;
	updatePendingSteering(data.pendingSteering || []);
	updatePromptSuggestions(data.promptSuggestions, conversationUuid);
	lastStats.value = null;
	let operationRunState = null;
	if (ops.length) operationRunState = syncRunStateFromOperations(ops, data);
	else {
		running.value = Boolean(data.running);
		foregroundRunning.value = Boolean(data.running && !data.backgroundRunning);
		rootTurnRunning.value = false;
		clearActiveRun();
		runStartedAt.value = running.value
			? Number(data.live?.startedAtMs || data.backgroundStartedAtMs || 0) || runStartedAt.value || Date.now()
			: 0;
		status.value = data.backgroundRunning ? (data.backgroundStatus || "Agent 后台执行中") : (data.conversation?.currentStatus || (running.value ? "运行中" : "就绪"));
	}
	hydrateAgentAutoOpenBoundary(conversationUuid, ops, operationRunState);
	noteVisibleOutput(messages.value, {force: true});
	replayBufferedOperationFrames(Number(data.frameSeq || data.facts?.latestFrameSeq || 0));
	preview.value = null;
	if (snapshot) snapshot.save(!running.value && !sendPending.value && !searchWindowActive.value
		? conversationPreview(turns.value, messageVisibility) : null);
}

function replayBufferedOperationFrames(cursor) {
	let delivered = false;
	const replayed = operationFrameBuffer.replayAfter(cursor, frame => {
		const result = applyOperationFrameMessage(frame, {resyncing: true});
		delivered ||= result.applied && terminalDelivery(frame);
		return result;
	});
	if (delivered && replayed) overviewFilesRevision.value++;
	if (replayed && pendingLiveUpdates.length) {
		const updates = pendingLiveUpdates;
		pendingLiveUpdates = [];
		applyLiveOperationMessage(updates);
	}
	return replayed;
}

async function load(options = {}) {
	const conversationUuid = String(options?.conversationUuid || props.conversationUuid || "").trim();
	const externalIsCurrent = typeof options?.isCurrent === "function" ? options.isCurrent : null;
	// A stale caller must not invalidate the selected conversation's valid request.
	if (!componentMounted || !conversationUuid || conversationUuid !== String(props.conversationUuid || "").trim()
		|| (externalIsCurrent && !externalIsCurrent())) return;
	const requestGeneration = ++loadRequestGeneration;
	const searchNavigationAtRequest = searchNavigationGeneration;
	let runConfigVersionAtRequest = runConfigSaves.appliedVersion, snapshot;
	if (options?.replaceOperations) pendingLoadReplaceOperations = true;
	const isCurrent = () => Boolean(
		componentMounted
		&& requestGeneration === loadRequestGeneration
		&& conversationUuid === String(props.conversationUuid || "").trim()
		&& (!externalIsCurrent || externalIsCurrent())
	);
	const requestedScrollMode = String(options?.scrollMode || "preserve");
	if (requestedScrollMode === "bottom") {
		pendingLoadBottomScroll = {conversationUuid, lock: options?.lock !== false};
	}
	const bottomScroll = pendingLoadBottomScroll?.conversationUuid === conversationUuid ? pendingLoadBottomScroll : null;
	const scrollMode = bottomScroll ? "bottom" : requestedScrollMode;
	const lockOnBottom = bottomScroll ? bottomScroll.lock : options?.lock !== false;
	const preserveAnchor = scrollMode === "preserve" && !autoScrollLocked.value ? captureScrollAnchor() : null;
	// A search jump made after this HTTP request started owns the reader's new
	// position; its old pre-request anchor must not drag the reader back.
	const anchorIsCurrent = () => isCurrent() && searchNavigationAtRequest === searchNavigationGeneration;
	if (conversationUuid.startsWith("local:")) {
		if (!modelOptions.value.length) await loadOptions();
		if (!isCurrent()) return;
		if (!localModel.value) applyDefaultLocalModel();
		if (options?.refreshDefaults) await loadLocalRunDefaults(conversationUuid);
		if (!isCurrent()) return;
		resetLocalConversationState(conversationUuid);
		// Initial setup and navigation already own the composer draft. A late
		// defaults/state load must not restore text over edits made meanwhile.
		resetTransientThinking();
		if (scrollMode === "bottom" && bottomScroll === pendingLoadBottomScroll) {
			if (lockOnBottom) autoScrollLocked.value = true;
			await scrollBottom({force: true, cause: "load-local", isCurrent});
			if (isCurrent() && bottomScroll === pendingLoadBottomScroll) pendingLoadBottomScroll = null;
		} else if (preserveAnchor) {
			await restoreScrollAnchor(preserveAnchor, {isCurrent: anchorIsCurrent});
		} else {
			await nextTick();
			if (!isCurrent()) return;
			updateScrollerOverflow();
			scheduleActiveTurnFromScroll({force: true});
		}
		return;
	}
	const manageLoading = options?.manageLoading !== false || loading.value;
	if (manageLoading && isCurrent()) loading.value = true;
	try {
		const outcome = await runGuardedConversationStateRefresh({
			conversationUuid,
			isCurrent,
			requestState: async (uuid) => {
				const result = await conversationStateRequests.request(uuid, {fresh: Boolean(options?.fresh || options?.replaceOperations)});
				runConfigVersionAtRequest = result.runConfigVersionAtRequest;
				snapshot = result.snapshot;
				return result.data;
			},
			applyState: (data, uuid) => {
				applyLoadedConversationState(data, uuid, {
					replaceOperations: pendingLoadReplaceOperations,
					runConfigVersionAtRequest, snapshot,
				});
				pendingLoadReplaceOperations = false;
			},
			connectState: (uuid) => connectWs(uuid),
		});
		if (outcome.stage !== "complete" || !isCurrent()) return;
		if (options?.fresh || options?.replaceOperations) workItems.schedule();
		if (operationFrameBuffer.blocked && !operationResyncInFlight) scheduleOperationStateResync({requiresFullState: true});
		if (scrollMode === "bottom" && bottomScroll === pendingLoadBottomScroll) {
			if (lockOnBottom) autoScrollLocked.value = true;
			await scrollBottom({force: true, cause: "load", isCurrent});
			if (isCurrent() && bottomScroll === pendingLoadBottomScroll) pendingLoadBottomScroll = null;
		} else if (preserveAnchor) {
			await restoreScrollAnchor(preserveAnchor, {isCurrent: anchorIsCurrent});
		} else {
			await nextTick();
			if (!isCurrent()) return;
			updateScrollerOverflow();
			scheduleActiveTurnFromScroll({force: true});
		}
		return {applied: true};
	} catch (error) {
		if (isCurrent()) {
			preview.value = null;
			forgetSnapshot(`chat:${conversationUuid}`);
			ElMessage.error(apiError(error));
		}
		return {applied: false};
	} finally {
		if (manageLoading && requestGeneration === loadRequestGeneration && componentMounted && conversationUuid === String(props.conversationUuid || "").trim()) {
			loading.value = false;
		}
	}
}

function onContextEditorSaved(_conversation, meta = {}) {
	if (meta?.visibility) messageVisibility.apply(meta.visibility);
	load({fresh: true, replaceOperations: true});
	emit("conversations-refresh");
}

async function deleteTurnSuffix(turn) {
	const conversationUuid = activeConversationUuid.value;
	const turnUuid = String(turn?.user?.turnUuid || "").trim();
	if (!conversationUuid || isLocalConversation.value || !turnUuid || deletingTurnUuid.value) return;
	if (running.value) {
		ElMessage.warning("请先停止当前运行并等待收尾，再删除历史轮次");
		return;
	}
	// Canonical reference tokens retain exact IDs/scopes through this same
	// durable draft path; the rich editor restores them as inline nodes.
	const originalUserText = String(turn?.user?.content || "");
	const stillHere = () => componentMounted && activeConversationUuid.value === conversationUuid;
	const originalAttachments = Array.isArray(turn?.user?.attachments) ? turn.user.attachments : [];
	const preview = plainText(originalUserText).replace(/\s+/g, " ").trim().slice(0, 72);
	// The timeline may contain a seek window, a gap and the tail. Only the
	// server can count the roots that the destructive transaction will remove.
	let scope;
	deletingTurnUuid.value = turnUuid;
	try {
		scope = await Api.previewConversationTurnSuffix(conversationUuid, turnUuid);
		if (!scope?.ok || !Number.isSafeInteger(scope.turnCount) || scope.turnCount < 1
			|| typeof scope.version !== 'string' || !scope.version) throw new Error('无法确认待删除的历史范围');
	} catch (error) {
		// Old controllers have DELETE but no GET. Never fall back after a
		// missing turn, a conflict, or a transient failure on a new server.
		if (error.response?.status !== 405) {
			if (stillHere()) ElMessage.error(error.response?.data?.message || apiError(error));
			return;
		}
	} finally {
		deletingTurnUuid.value = "";
	}
	if (!stillHere()) return;
	const range = scope ? `本轮及全部后续内容（共 ${scope.turnCount} 轮，含未加载或已隐藏的轮次）`
		: '本轮及全部后续内容（包括未加载或已隐藏的轮次；旧版主控无法核对数量或检测确认期间的变化）';
	try {
		await ElMessageBox.confirm(
			`将永久删除${range}。相关回答、工具/Agent 过程、附件引用和覆盖删除点的模型摘要会一起移除，Agent 仅能从可靠的存活检查点续接，之后可从删除点之前继续对话。会话/实例便笺仍保留当前版本；这不会撤销已发生的文件修改、配置变更、发送或其他现实副作用。${preview ? `\n\n起点：${preview}${preview.length >= 72 ? "…" : ""}` : ""}`,
			"从此处重新开始？",
			{
				type: "warning",
				confirmButtonText: "删除本轮及之后",
				cancelButtonText: "取消",
				distinguishCancelAndClose: true,
			},
		);
	} catch {
		return;
	}
	const preserveExistingDraft = Boolean(draft.value.trim());
	if (preserveExistingDraft) {
		try {
			await ElMessageBox.confirm(
				"当前输入框已有内容。继续删除会保留现有输入内容，不会把被删除的原消息覆盖到输入框。是否继续？",
				"输入框已有内容",
				{
					type: "warning",
					confirmButtonText: "保留现有内容并继续",
					cancelButtonText: "取消",
					distinguishCancelAndClose: true,
				},
			);
		} catch {
			return;
		}
	}
	if (!stillHere()) return;
	const draftRevisionAtDelete = draftEditRevision;
	deletingTurnUuid.value = turnUuid;
	try {
		const result = await Api.deleteConversationTurnSuffix(conversationUuid, turnUuid, scope?.version);
		if (!stillHere()) { emit("conversations-refresh"); return; }
		// DELETE committed: remove only server-confirmed roots immediately. Keep
		// surviving turns visible even when the fresh HTTP request is still pending.
		applyCommittedTurnDeletion(conversationUuid, result?.deletedRootTurns);
		await load({scrollMode: "bottom", replaceOperations: true});
		emit("conversations-refresh");
		if (!stillHere()) return;
		let restoredOriginalText = false;
		if (!preserveExistingDraft && originalUserText && !draft.value.trim() && draftRevisionAtDelete === draftEditRevision) {
			draft.value = originalUserText;
			setDraftForConversation(conversationUuid, originalUserText);
			adjustComposerHeight();
			await focusComposer();
			restoredOriginalText = true;
		}
		const deletedTurns = Array.isArray(result?.deletedRootTurns) ? result.deletedRootTurns.length : scope?.turnCount;
		ElMessage.success(`已删除${deletedTurns ? ` ${deletedTurns} 轮` : '本轮及后续'}内容，${restoredOriginalText ? '原消息已放回输入框' : '可以从这里继续'}`);
		if (originalAttachments.length) ElMessage.warning("原消息包含附件，附件需要重新上传");
	} catch (error) {
		if (stillHere()) ElMessage.error(error.response?.data?.message || apiError(error));
	} finally {
		deletingTurnUuid.value = "";
	}
}



// A composed message (an assistant-panel follow-up) is sent as its own text and
// never touches the user's draft or pending attachments.
async function send({text: composed = null} = {}) {
	// Enter and click must share the same single-flight guard. A model-source save
	// must commit before WebSocket send refreshes and freezes the next run model.
	if (sendPending.value || outboundSends.current || modelMutating.value || attachmentRestoring.value) return false;
	const isComposed = typeof composed === "string";
	const text = isComposed ? composed.trim() : draft.value.trim();
	const referenceOrder = isComposed ? [] : composer.value?.getReferenceOrder?.() || [];
	if (!text && (isComposed || !pendingAttachments.value.length)) return false;
	if (referencesInText(text).length && (!referenceCatalog.ready || !referenceCatalog.connected)) {
		ElMessage.warning(isComposed ? "引用目录尚未连接，请稍后再试" : "引用目录尚未连接，请稍后发送；草稿已保留");
		return false;
	}
	// Only a live controller takes input as an interjection. With background
	// Agents alone the server starts a new turn, so show it as one.
	const wasRunning = rootTurnRunning.value || foregroundRunning.value;
	let expectedWorkDevice;
	try { expectedWorkDevice = workDevicePicker.value?.captureForSend(); }
	catch (error) { ElMessage.warning(error.message); return false; }
	// The server clears them when the run starts; hide them now so they do not flash back.
	updatePromptSuggestions(null);
	const requestId = globalThis.crypto?.randomUUID?.() || `send-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	// Taken before any await: it describes the screen the user was looking at when sending.
	let pageContext = null;
	try { pageContext = props.pageContext?.() || null; } catch { pageContext = null; }
	const attachments = isComposed ? [] : [...pendingAttachments.value];
	const files = attachments.map((item) => item.file);
	const sentPreviewUrls = Object.values(attachmentPreviews.value).filter(Boolean);
	const optimisticAttachments = localAttachmentPayload(attachments);
	const finalText = text || (files.length ? "请根据我发送的附件内容回答。" : "");
	const pending = outboundSends.begin({
		requestId,
		conversationUuid: activeConversationUuid.value,
		draftText: isComposed ? "" : draft.value,
		attachments,
		previewUrls: isComposed ? [] : sentPreviewUrls,
		wasRunning,
		editorDraft: isComposed ? draft.value : "",
		localFolderId: props.folderId || "",
		promoteApps: isLocalConversation.value ? props.trackAppDraft?.() : null,
		localWorkDevice: isLocalConversation.value ? newConversationWorkDevice(activeConversationUuid.value, props.variant) : null,
		localRunConfig: isLocalConversation.value && localDefaultsFolderId === String(props.folderId || "") ? completeLocalRunConfig() : null,
		sendFrameSeq: timelinePageInitialized && timelinePageConversationUuid === activeConversationUuid.value ? lastFrameSeq.value : 0,
		optimisticId: "",
	});
	if (!pending) return false;
	const generation = ++sendAttemptGeneration;
	const isCurrent = () => componentMounted && outboundSends.isCurrent(pending) && generation === sendAttemptGeneration;
	setUploadProgress(pending.conversationUuid, Object.fromEntries(attachments.map(item => [item.id, {phase: "preparing", percent: 0}])));
	sendPending.value = true;
	if (!isComposed) {
		// The editor can clear immediately, but preparation is still safely unsent.
		setDraftForConversation(pending.conversationUuid, pending.draftText);
		draft.value = "";
		adjustComposerHeight();
	}
	closeComposerMenus();
	if (!wasRunning) {
		pending.optimisticId = `local-${Date.now()}`;
		messages.value.push({
			id: pending.optimisticId,
			role: "user",
			content: finalText,
			attachments: optimisticAttachments,
			...(pageContext?.label ? {pageContextLabel: pageContext.label} : {}),
			createdAt: Math.floor(Date.now() / 1000)
		});
		noteVisibleOutput(messages.value, {force: true});
		lastStats.value = null;
		running.value = true;
		foregroundRunning.value = true;
		rootTurnRunning.value = false;
		clearActiveRun();
		runStartedAt.value = Date.now();
	}
	lockAutoScroll();
	status.value = wasRunning ? "插话排队中" : "提交中";
	try {
		await scrollBottom({force: true, isCurrent});
		if (!isCurrent()) return;
		const conversationUuid = await ensureServerConversationForSend(finalText, pending);
		if (!isCurrent()) return false;
		// Do not read B's editor when preparation finishes offscreen. Keep A's
		// reloadable recovery text even across local draft -> server ID migration.
		if (!isComposed) setDraftForConversation(conversationUuid, restoreOutboundDraft(pending.draftText,
			conversationUuid === activeConversationUuid.value ? draft.value : pending.editorDraft));
		let uploadedFiles = [];
		if (files.length) {
			pending.uploadController = new AbortController();
			outboundSends.markUploading(pending);
			if (conversationUuid === activeConversationUuid.value) status.value = "上传附件中";
			uploadedFiles = await Api.uploadConversationFiles(conversationUuid, files, {
				signal: pending.uploadController.signal,
				onProgress: ({loaded, total, fileIndex, fileCount, fileLoaded, fileSize, phase}) => {
					if (!isCurrent()) return;
					const percent = fileSize ? Math.min(100, Math.floor(fileLoaded * 100 / fileSize)) : 100;
					const progress = {...(uploadProgressByConversation.value[draftKey(conversationUuid)] || {})};
					progress[attachments[fileIndex].id] = {phase, percent};
					setUploadProgress(conversationUuid, progress);
					if (conversationUuid === activeConversationUuid.value) {
						const overall = total ? Math.min(100, Math.floor(loaded * 100 / total)) : 100;
						status.value = `上传附件 ${fileIndex + 1}/${fileCount} · ${overall}%${phase === "finalizing" ? " · 保存中" : ""}`;
					}
				},
			});
			if (!isCurrent()) return;
			outboundSends.markPrepared(pending);
			if (conversationUuid === activeConversationUuid.value) status.value = "提交中";
		}
		if (!isCurrent()) return;
		const sock = await responsiveOutboundSocket(pending, isCurrent);
		if (!isCurrent()) return;
		pending.storageReleased = true;
		if (attachments.length) {
			// Upload/preparation is definitely unsent: retain its reloadable files.
			// Fence storage just before send, not at ACK (which may never arrive).
			const cleared = await attachmentDrafts.removeItems(conversationUuid, new Set(attachments.map(item => item.id)));
			if (!isCurrent()) return;
			if (!cleared) throw new Error("attachment_draft_clear_failed");
		}
		// The preparation copy was kept for recovery; release only its own text.
		if (!isComposed) {
			const ownDraft = conversationUuid === activeConversationUuid.value ? draft.value : pending.editorDraft;
			setDraftForConversation(conversationUuid, ownDraft);
		}
		sock.send(JSON.stringify({type: "send", requestId, text, files: uploadedFiles, referenceOrder, expectedWorkDevice, ...(pageContext ? {pageContext} : {})}));
		outboundSends.markSent(pending);
		emit("conversations-refresh");
		return true;
	} catch (error) {
		if (!isCurrent()) return false;
		if (pending.conversationUuid === activeConversationUuid.value) localToServerTransitionUuid.value = "";
		restorePendingOutboundSend(requestId, "send_failed");
		ElMessage.error(workDeviceError(apiError(error)));
		await load({
			conversationUuid: pending.conversationUuid,
			scrollMode: "preserve",
			manageLoading: false,
			isCurrent: () => componentMounted && generation === sendAttemptGeneration && pending.conversationUuid === activeConversationUuid.value,
		});
	}
}

async function stop() {
	if (outboundSends.current?.phase === "uploading" && outboundSends.current.conversationUuid === activeConversationUuid.value) {
		leavePendingSend();
		status.value = "上传已取消，草稿和附件已保留";
		return;
	}
	try {
		await ElMessageBox.confirm(
			"停止后会中断当前正在执行的模型请求和工具任务，已产生的对话与统计会尽量保留。确定要停止吗？",
			"确认停止当前任务",
			{
				confirmButtonText: "停止",
				cancelButtonText: "取消",
				type: "warning",
				confirmButtonClass: "el-button--danger",
			},
		);
		if (ws && ws.readyState === WebSocket.OPEN) {
			ws.send(JSON.stringify({type: "stop"}));
			status.value = "已请求停止";
			ElMessage.success(status.value);
			return;
		}
		const data = activeConversationUuid.value ? await Api.conversationStop(activeConversationUuid.value) : {stoppedRun: false, stoppedTasks: false};
		status.value = data.stoppedRun || data.stoppedTasks ? "已请求停止" : "没有运行中的任务";
		ElMessage.success(status.value);
	} catch (error) {
		if (error === "cancel" || error === "close") return;
		ElMessage.error(apiError(error));
	}
}

async function newSession() {
	await loadOptions();
	applyDefaultLocalModel();
	const local = localDraftUuid.value;
	emit("conversation-created", local);
	await nextTick();
	await loadLocalRunDefaults(local);
	resetLocalConversationState(local);
	restoreDraftForConversation(local);
	resetTransientThinking();
	if (!desktopClient) ElMessage.success(isLocalConversation.value ? "已聚焦未发送的新会话" : "已开启新会话");
	await focusComposer();
}

async function switchConversation(next, prev) {
	const generation = ++conversationSwitchGeneration;
	// The width baseline tracks the scroller element itself, not the
	// conversation, so it stays valid across a switch. Only the reading position
	// belongs to the conversation being left.
	readingAnchor = null;
	pendingLoadBottomScroll = null;
	runConfigInteractionGeneration += 1;
	if (prev) {
		const pending = outboundSends.current;
		if (pending && draftKey(pending.conversationUuid) === draftKey(prev)) {
			pending.editorDraft = draft.value;
			setDraftForConversation(prev, restoreOutboundDraft(pending.draftText, draft.value));
		} else setDraftForConversation(prev, draft.value);
	}
	if (String(prev || "").startsWith("local:")) leaveLocalDraft();
	resetAgentAutoOpenBoundary();
	const isLocalToServerSend = String(prev || "").startsWith("local:")
		&& next
		&& next === localToServerTransitionUuid.value
		&& outboundSends.current?.conversationUuid === next
		&& hasOptimisticLocalTurn();
	// This marker belongs only to the id change just emitted by the pending
	// send. Consume it on navigation, never reuse it for a later local draft.
	localToServerTransitionUuid.value = "";
	if (isLocalToServerSend) {
		// Same conversation under a new id: the draft attachments already moved with
		// it in ensureServerConversationForSend and stay in the composer.
		clearDraftForConversation(prev);
		runConfigOverride.value = null;
		chatState.value = {...(chatState.value || {}), conversationUuid: next};
		agentAutoOpenBoundaryConversation = String(next || "");
		// The new conversation has an empty timeline baseline. The send owns a
		// separate ACK-only socket, so this id migration must also subscribe the
		// visible timeline without clearing the optimistic turn or its attachments.
		applyTimelinePageMetadata({}, next);
		await connectWs(next);
		return;
	}
	// Park this conversation's files without interrupting its upload/send.
	if (attachmentsLoadedKey) stashAttachmentsForConversation(attachmentsLoadedKey);
	// Keep the outgoing send alive; it retains its own conversation and socket.
	runConfigOverride.value = null;
	pinnedActiveTurnIndex = null;
	readingAnchor = null;
	activeTurnIndex.value = 0;
	closeWs();
	clearUiCaches();
	resetOperationStore(next);
	messages.value = [];
	runStartedAt.value = 0;
	lastStats.value = null;
	// Bind the draft immediately, before any HTTP await. A stale load must never
	// resurrect its files in the next conversation's composer.
	restoreDraftForConversation(next);
	await load({scrollMode: "bottom", refreshDefaults: String(next || "").startsWith("local:")});
	if (!componentMounted || generation !== conversationSwitchGeneration || props.conversationUuid !== next) return;
	if (isLocalConversation.value) await focusComposer();
}

watch(() => props.conversationUuid, async (next, prev) => {
	if (next === prev) return;
	await switchConversation(next, prev);
}, {immediate: false});
watch(() => props.conversationUuid, next => collabRequests.reset(next), {immediate: true});
watch(() => referenceCatalog.connection, (state, previous) => {
	if (state !== 'online' || !['offline', 'restarting', 'retrying'].includes(previous)) return;
	const uuid = activeConversationUuid.value;
	if (!componentMounted || !uuid || isLocalConversation.value || !timelinePageInitialized || timelinePageConversationUuid !== uuid) return;
	// Resume the timeline at its cursor, never the independent send/ACK socket.
	void connectWs(uuid, {recover: true});
});
watch(activeConversationUuid, next => workItems.setConversation(next), {immediate: true});
// Only an initial running snapshot can reuse the task read made on entry.
watch(running, active => {
	const restoredTurn = active && loading.value && !sendPending.value ? activeRunTurnUuid.value : "";
	workItems.schedule(300, restoredTurn);
});
watch(searchReturnPosition, value => { if (!value) { workItemReturn.value = null; noteReturn.value = null; } });
watch([activeConversationUuid, loading], ([uuid, busy]) => {
	if (!busy && window.__openbearPendingConversationLocate && window.__openbearPendingConversationLocate.conversationUuid === uuid) {
		const extTarget = window.__openbearPendingConversationLocate;
		window.__openbearPendingConversationLocate = null;
		if (extTarget.opId) void locateFromNotes(extTarget);
		return;
	}
	if (!busy && pendingCrossConversationNoteLocate && pendingCrossConversationNoteLocate.conversationUuid === uuid) {
		const pendingTarget = pendingCrossConversationNoteLocate;
		pendingCrossConversationNoteLocate = null;
		void locateFromNotes(pendingTarget);
	}
});

function handleExternalLocateConversation(event) {
	const detail = event?.detail || {};
	if (!detail.conversationUuid) return;
	if (detail.opId) void locateFromNotes(detail);
}


watch(() => props.folderId, (next, prev) => {
	if (next === prev || !isLocalConversation.value) return;
	if (outboundSends.current?.conversationUuid === activeConversationUuid.value) leavePendingSend();
	localDefaultsFolderId = null;
	localFolderDefaults = {};
	// Returning from another conversation's folder keeps this draft's choices.
	if (localDefaultsOverridesFolderId !== String(next || "")) {
		forgetLocalDraftChoices();
		applyDefaultLocalModel();
	}
	void refreshFolderRunDefaults();
});

watch(() => draft.value, (value) => {
	if (restoringDraft.value) return;
	persistComposerDraft(value);
});

watch(() => turns.value.length, async (length) => {
	if (pinnedActiveTurnIndex !== null && pinnedActiveTurnIndex >= Number(length || 0)) {
		pinnedActiveTurnIndex = null;
	}
	await nextTick();
	updateScrollerOverflow();
	scheduleActiveTurnFromScroll({force: true});
});

watch(messages, () => {
	maybeRevokeSentAttachmentPreviews();
});

let activityReadTracker = null;
function activityReadSnapshot() {
	const uuid = String(activeConversationUuid.value || "");
	const catalogItems = referenceCatalog.treeStatus?.activityItems;
	const raw = Array.isArray(catalogItems)
		? catalogItems.find(item => item.conversationUuid === uuid)
		: chatState.value?.conversation;
	const item = raw ? withActivityReadVersion(raw, referenceCatalog.activityReadVersions?.get(uuid)) : null;
	const el = scroller.value;
	return {
		item, conversationUuid: uuid, loadedConversationUuid: String(chatState.value?.conversationUuid || ""),
		visible: document.visibilityState === "visible"
			&& !(props.navigationObscured && window.matchMedia("(max-width: 760px)").matches),
		focused: document.hasFocus(),
		ready: componentMounted && !loading.value && !streamFlushPending && !replayingProgress.value && turns.value.length > 0 && !turns.value.at(-1)?.stats?.live,
		get atLatest() { return Boolean(el && el.clientHeight > 0 && scrollerDistanceFromBottom(el) <= 12); },
		running: running.value || sendPending.value,
		operation: operationsById.value.get(item?.activityResult?.opId),
	};
}
function scheduleActivityRead() { activityReadTracker?.schedule(); }
useReloadBlocker(() => {
	if (pendingAnswers.size) return '交互回答正在提交，请等待提交结果。';
	if (sendPending.value || outboundSends.current) return '消息或附件还在发送，请等待发送结果。';
	if (unsavedTextKeys.size) return '聊天草稿无法保存到本机，请先复制或发送。';
	if (contextEditor.value?.hasUnstoredDraft?.()) return '上下文有未保存的编辑，请先保存。';
	if (hasUnstoredDraft()) return '有未发送的附件尚未保存到本机。请先发送或移除这些附件。';
	return '';
});
useWorkspaceRefresh(checkConnectionOnResume, () => {
	preview.value = null;
	toolDetailCache.reset(activeConversationUuid.value);
});
function connectionOnFocus() {
	// A show() is usually followed immediately by a focus event. While the
	// owner is being revalidated the verified resume hook owns recovery.
	if (!verifyingWorkspace()) checkConnectionOnResume();
}
function syncWorkspaceVisibility() {
	if (desktopClient && document.hidden && !props.pageHost) {
		// A read-only timeline has a replay cursor. Its socket is never the
		// upload/send ACK socket, and is not the page assistant's host channel.
		closeWs();
	}
	if (document.hidden || !desktopClient) checkConnectionOnResume();
}
watch(() => [props.conversationUuid, props.navigationObscured, chatState.value, referenceCatalog.treeStatus, referenceCatalog.activityReadVersions,
	running.value, loading.value, messages.value, operationsById.value, replayingProgress.value], scheduleActivityRead, {flush: "post"});

onMounted(async () => {
	componentMounted = true;
	if (desktopClient) window.addEventListener('beforeunload', guardDesktopDraft);
	void attachmentDrafts.prune();
	void restoreAttachmentsForConversation(props.conversationUuid);
	activityReadTracker = createActivityReadTracker({snapshot: activityReadSnapshot, send: items => Api.readConversationActivity(items), accepted: acceptActivityReadReceipt});
	window.addEventListener("focus", scheduleActivityRead);
	window.addEventListener("blur", scheduleActivityRead);
	window.addEventListener("resize", scheduleActivityRead);
	document.addEventListener("visibilitychange", scheduleActivityRead);
	window.addEventListener("openbear:console-refresh", handleExternalRefresh);
	window.addEventListener("openbear:folder-properties-changed", handleFolderPropertiesChanged);
	window.addEventListener("openbear:locate-conversation-ready", handleExternalLocateConversation);
	window.addEventListener("focus", connectionOnFocus);
	window.addEventListener("pageshow", connectionOnFocus);
	window.addEventListener("online", connectionOnFocus);
	document.addEventListener("visibilitychange", syncWorkspaceVisibility);
	// Preserve the baseline visible initialization order: model options are
	// applied before remote state, so no temporary model placeholder can render.
	await loadOptions();
	await load({scrollMode: "bottom", refreshDefaults: isLocalConversation.value});
	adjustComposerHeight();
	observeScrollerReflow();
	await nextTick();
	scheduleActiveTurnFromScroll({force: true});
});
onBeforeUnmount(() => {
	if (desktopClient) window.removeEventListener('beforeunload', guardDesktopDraft);
	detachAttachmentHydrations();
	attachmentRestoring.value = false;
	conversationSwitchGeneration += 1;
	scrollerResizeObserver?.disconnect();
	scrollerResizeObserver = null;
	scrollerReflowFrame = 0;
	observedScrollerWidth = 0;
	readingAnchor = null;
	activityReadTracker?.dispose();
	workItems.setConversation("");
	window.removeEventListener("focus", scheduleActivityRead);
	window.removeEventListener("blur", scheduleActivityRead);
	window.removeEventListener("resize", scheduleActivityRead);
	document.removeEventListener("visibilitychange", scheduleActivityRead);
	leavePendingSend();
	pendingLoadBottomScroll = null;
	componentMounted = false;
	searchNavigationGeneration += 1;
	if (searchHighlightTimer) window.clearTimeout(searchHighlightTimer);
	conversationStateRequests.invalidate();
	operationFrameBuffer.reset();
	toolDetailCache.reset("");
	terminalStateRefreshScheduler.dispose();
	window.removeEventListener("openbear:console-refresh", handleExternalRefresh);
	window.removeEventListener("openbear:folder-properties-changed", handleFolderPropertiesChanged);
	window.removeEventListener("openbear:locate-conversation-ready", handleExternalLocateConversation);
	defaultsRequestSeq += 1;
	window.removeEventListener("focus", connectionOnFocus);
	window.removeEventListener("pageshow", connectionOnFocus);
	window.removeEventListener("online", connectionOnFocus);
	document.removeEventListener("visibilitychange", syncWorkspaceVisibility);
	closeWs();
	clearAttachments();
	releaseAllStashedAttachments();
	revokeSentAttachmentPreviewUrls();
});
</script>

<template>
	<section class="console-page h-full min-h-0 flex bg-ob-bg text-ob-text" :data-native-draft-guard="desktopClient || undefined" :class="{'visibility-overlay-active': messageVisibility.selecting.value || messageVisibility.undoIds.value.length, 'is-assistant-console': isAssistant}" :style="{'--console-composer-height': `${composerHeight}px`}" @click="onConsoleClick" @keydown.esc="skipPlayback">
		<div class="console-main min-w-0 flex flex-1 flex-col" :class="{'app-split': appWorkspace?.splitWidth, 'has-app-dock': appWorkspace?.dock?.length, 'with-overview': overviewDock}"
		     :style="workspaceStyle">
			<ConsoleHeader
				v-if="!isAssistant"
				:inert="appWorkspace?.full || overviewFloating"
				:title="conversationTitle"
				:title-identity="activeConversationUuid"
				:title-menu="props.titleMenu"
				:conversation-path="props.conversationPath"
				:running="running"
				:run-started-at="runClockStartedAt"
				:status="headerStatus"
				@open-usage="showUsage"
			>
				<template #mobile-navigation><slot name="mobile-navigation"/></template>
				<template #conversation-actions>
					<aside class="console-controls" v-show="!contextEditorOpen" :inert="contextEditorOpen" aria-label="会话工具">
						<el-tooltip v-if="!isLocalConversation" content="搜索此会话" placement="bottom" :show-after="260" :disabled="searchOpen" :enterable="false">
							<button type="button" class="search-content-toggle" aria-label="搜索此会话" aria-haspopup="dialog" :aria-expanded="searchOpen" @click="searchOpen = true"><Search :stroke-width="1.65"/></button>
						</el-tooltip>
						<ConversationNotes @locate="locateFromNotes" @insert-text="insertNoteTextToDraft"/>
						<WorkItemsDrawer :conversation-uuid="activeConversationUuid" @locate="locateFromWorkItems"/>
						<ConversationResources v-if="activeConversationUuid && !isLocalConversation" :key="activeConversationUuid" ref="resources"
							:conversation-uuid="activeConversationUuid" :title="conversationTitle" :turns="turns" @locate="locateFromResources" @insert-text="insertNoteTextToDraft"/>
						<div v-if="!isLocalConversation" v-click-outside="closeMore" class="conversation-more" @keydown.esc.stop="closeMore(); moreTrigger?.focus()" @focusout="!$event.currentTarget.contains($event.relatedTarget) && closeMore()">
							<el-tooltip content="更多会话操作" placement="bottom-end" :show-after="260" :disabled="moreOpen" :enterable="false">
								<button ref="moreTrigger" type="button" class="more-trigger" aria-label="更多会话操作" :aria-expanded="moreOpen" @click="moreOpen = !moreOpen">
									<Ellipsis :stroke-width="2"/><i v-if="hiddenMessageCount" aria-hidden="true"></i>
								</button>
							</el-tooltip>
							<Transition name="conversation-tools">
								<div v-show="moreOpen" class="conversation-more-panel" @click="closeMore">
									<el-tooltip :content="hiddenMessageCount ? `隐藏内容 · ${hiddenMessageCount} 条` : '隐藏内容'" placement="left" :show-after="260">
										<button type="button" class="hidden-content-toggle" :class="{populated: hiddenMessageCount > 0}" :aria-label="`管理隐藏内容，${hiddenMessageCount} 条`" @click="messageVisibility.managing.value = true">
											<Hide/>隐藏内容<span v-if="hiddenMessageCount" class="hidden-content-count">{{ hiddenMessageCount > 99 ? '99+' : hiddenMessageCount }}</span>
										</button>
									</el-tooltip>
									<TaskMemoryDrawer ref="taskMemoryDrawer" :conversation-uuid="activeConversationUuid"/>
									<div ref="contextEntryTarget"></div>
								</div>
							</Transition>
						</div>
						<button v-if="overviewAvailable && !overviewShown" ref="overviewToggle" type="button" class="overview-toggle" title="展开会话概览" aria-label="展开会话概览"
						        aria-expanded="false" @click="setOverviewOpen(true)"><PanelRightOpen :size="17" :stroke-width="1.7"/></button>
					</aside>
				</template>
				<template #mobile-actions>
					<MobileConversationTools
						@open-usage="showUsage"
						:app-count="appWorkspace?.dock?.length || 0"
						@open-apps="appDock?.showList()"
						:conversation-uuid="activeConversationUuid"
						:conversation-path="props.conversationPath"
						:running="running"
						:tokens-text="totalTokensDisplay"
						:turns="turns"
						:active-turn-index="activeTurnIndex"
						:auto-scroll-locked="autoScrollLocked"
						:hidden-count="hiddenMessageCount"
						:notes-enabled="notesSettings.enabled"
						:notes-count="userNotes.badgeCount.value"
						@open-hidden="messageVisibility.managing.value = true"
						@open-search="searchOpen = true"
						@open-memory="taskMemoryDrawer?.open()"
						@open-work-items="workItems.open()"
						@open-resources="resources?.open()"
						@open-notes="userNotes.openPanel({mobile: true})"
						@open-context="contextEditor?.open()"
						@toggle-scroll-lock="toggleAutoScrollLock"
						@scroll-to-turn="scrollToTurnIndex"
					/>
				</template>
			</ConsoleHeader>

			<div class="console-workspace min-h-0 flex-1">
				<div class="conversation-column min-w-0" :inert="appWorkspace?.full || overviewFloating"
					@dragenter.capture="attachmentDrop.dragEnter"
					@dragover.capture="attachmentDrop.dragOver"
					@dragleave.capture="attachmentDrop.dragLeave"
					@drop.capture="attachmentDrop.drop"
					@dragend.capture="attachmentDrop.reset">
					<div v-if="attachmentDragActive" class="attachment-drop-hint" :class="{'is-blocked': attachmentDropBlockedReason}" role="status" aria-live="polite">
						<div class="attachment-drop-label">
							<strong>{{ attachmentDropBlockedReason || '松开以添加附件' }}</strong>
							<span v-if="!attachmentDropBlockedReason">图片和文件将加入待发送列表</span>
						</div>
					</div>
					<div v-if="searchReturnPosition" class="search-return-bar" role="status">
					<span>{{ searchLocating ? '正在定位历史消息…' : workItemReturn?.label ? `正在查看${workItemReturn.label}` : noteReturn?.label ? `正在查看${noteReturn.label}` : '正在查看定位的历史消息' }}</span>
					<button v-if="workItemReturn" type="button" @click="returnToWorkItem">返回任务</button>
					<button v-else-if="noteReturn?.reopenMobile" type="button" @click="returnToNotes">返回便签</button>
					<button v-else type="button" @click="returnFromSearch">返回原位置</button>
					<button type="button" @click="returnToLatestFromSearch">最新消息</button>
				</div>
				<div
						v-if="timelinePageInFlight"
						class="timeline-page-loading"
						role="status"
						aria-live="polite"
					>
						<el-icon class="timeline-page-loading-icon"><Loading/></el-icon>
						<span>正在加载更早内容…</span>
					</div>

			<div ref="scroller" :inert="contextEditorOpen" class="min-h-0 flex-1 overflow-y-auto console-scroll"
			     @scroll.passive="handleScrollerScroll"
			     @wheel="handleScrollerWheel"
			     @touchstart.passive="handleScrollerTouchStart"
			     @touchmove.passive="handleScrollerTouchMove"
			     @touchend.passive="handleScrollerTouchEnd"
			     @touchcancel.passive="handleScrollerTouchEnd"
			     @focusin="readInteractiveAnswer" @pointerdown="handleScrollerPointerDown" @beforeinput.capture="readInteractiveAnswer">
				<div v-if="preview && !messages.length" class="conversation-timeline-shell mx-auto conversation-preview" aria-busy="true">
					<span role="status">上次查看 · 正在更新…</span>
					<p v-for="(line, index) in preview" :key="index" :class="{'preview-user':line.user}">{{ line.text }}</p>
				</div>
				<div v-else-if="loading && !messages.length" class="grid h-full place-items-center text-sm text-ob-subtle" role="status">
					<span class="conversation-loading">正在读取会话…</span>
				</div>
				
				<div v-else-if="!turns.length && isAssistant" class="assistant-empty">
					<slot name="assistant-empty"/>
				</div>
				<div v-else-if="!turns.length"
				     class="mx-auto flex h-full max-w-3xl flex-col items-center justify-center px-6 text-center">
					<div class="empty-mark" aria-hidden="true">
						<BearLogo/>
					</div>
					<h2 class="mt-5 text-xl font-semibold tracking-tight">今天想让 OpenBear 做什么？</h2>
					<p v-if="desktopClient" class="mt-2 max-w-lg text-sm leading-6 text-ob-subtle">输入问题，或将文件拖到这里。</p>
					<p v-else-if="authMode === 'controller'" class="mt-2 max-w-lg text-sm leading-6 text-ob-subtle">浏览器负责长对话、富文本和过程可视化；Telegram
						继续保留熟悉的模型、思考、工具和本轮统计交互语义。</p>
					<p v-else class="mt-2 max-w-lg text-sm leading-6 text-ob-subtle">在这里开始对话，管理模型、工具与任务；聊天、记忆和文件属于此实例。</p>
					<div class="mt-5 grid w-full max-w-2xl gap-2 sm:grid-cols-3">
						<button v-for="prompt in quickPrompts" :key="prompt" type="button" class="quick-prompt"
						        @click="applyQuickPrompt(prompt)">{{ prompt }}
						</button>
					</div>
				</div>
				
				<div v-else ref="timelineContent" class="conversation-timeline-shell mx-auto" :class="{'is-catching-up': replayingProgress}"
				     :data-media-draft="draftKey()" @attach-media.stop="attachMedia"
				     @load.capture="onTranscriptMediaLoad" @loadedmetadata.capture="onTranscriptMediaLoad" @resize.capture="onTranscriptMediaLoad">
					<TurnList
						:turns="transcriptTurns"
						:conversation-uuid="activeConversationUuid"
						:running="running"
						:controller-running="rootTurnRunning || foregroundRunning"
						:active-turn-index="activeRunTurnIndex"
						:deleting-turn-uuid="deletingTurnUuid"
						:auto-scroll-locked="autoScrollLocked"
						:retry-action-pending="retryActionPending"
						:detail-key="detailKey"
						:is-detail-open="isDetailOpen"
						:active-tool-result-index="activeToolResultIndex"
						:prompt-suggestions="transcriptPromptSuggestions"
						:prompt-suggestions-collapsed="Boolean(String(draft || '').trim())"
						:notes-enabled="notesSettings.enabled && !isLocalConversation"
						@pick-suggestion="pickPromptSuggestion"
						@dismiss-suggestions="dismissPromptSuggestions"
						@note-turn="handleCaptureTurnNote"
						@open-usage="showUsage"
						@details-toggle="onDetailsToggle"
						@reasoning-toggle="onReasoningDetailsToggle"
						@locate-turn="opId => locateSearchResult({opId})"
						@select-tool-result="selectToolResult"
						@cancel-retry="controlActiveRetry($event, 'cancel')"
						@retry-now="controlActiveRetry($event, 'retry')"
						@delete-suffix="deleteTurnSuffix"
					/>
				</div>
			</div>
			
			<div v-if="!contextEditorOpen && (replayingProgress || (isAssistant ? scrollerAwayFromBottom : scrollerOverflow))"
			     class="scroll-bottom-dock" :class="{'scroll-controls': !isAssistant}" role="group" aria-label="消息滚动">
				<Transition name="scroll-jump">
					<button v-if="replayingProgress || scrollerAwayFromBottom" type="button" class="scroll-bottom-button" aria-label="回到最新消息" title="回到最新消息" @click.stop="replayingProgress ? skipPlayback() : returnToLatestFromSearch()"><ArrowDown aria-hidden="true"/></button>
				</Transition>
				<el-tooltip v-if="!isAssistant" :content="scrollLockLabel" placement="top" :show-after="260" :enterable="false">
					<button type="button" class="scroll-lock-toggle" :class="{locked: autoScrollLocked}"
					        :aria-label="scrollLockLabel" :aria-pressed="autoScrollLocked" @click.stop="toggleAutoScrollLock">
						<Lock v-if="autoScrollLocked" aria-hidden="true"/>
						<Unlock v-else aria-hidden="true"/>
					</button>
				</el-tooltip>
			</div>
			<MessageVisibilityBar v-show="!contextEditorOpen"/>
			<ConversationNotesSelection v-if="!contextEditorOpen" :scroller="scroller"/>
			<ConversationSearch :conversation-uuid="activeConversationUuid" v-model:open="searchOpen" @locate="locateSearchResult"/>
			<ContextEditor v-if="!isLocalConversation && !isAssistant" :entry-target="contextEntryTarget" ref="contextEditor" :conversation-uuid="activeConversationUuid" :busy="running" @open-change="contextEditorOpen = $event" @saved="onContextEditorSaved"/>
			<aside class="console-navigation" v-show="!contextEditorOpen" :inert="contextEditorOpen" v-if="!isAssistant" aria-label="会话工具与导航">
				<AppDock ref="appDock"/>
				<TurnMinimap v-if="!chatState?.conversation?.assistant" :key="activeConversationUuid"
					:turns="navigation.rows.value"
					:active-turn-index="navigation.current.value"
					:partial="navigation.partial.value"
					:loading="navigation.loading.value"
					:running="running"
					@scroll-to-turn="navigateToTurn"
				/>
			</aside>
			
			<ConsoleComposer
				v-show="!contextEditorOpen"
				:inert="contextEditorOpen"
				ref="composer"
				v-model:draft="draft"
				:conversation-uuid="activeConversationUuid"
				:folder-id="props.folderId || ''"
				:persona-available="!isAssistant"
				:compact="isAssistant"
				v-model:model-query="modelQuery"
				:pending-attachments="pendingAttachments"
				:attachment-previews="attachmentPreviews"
				:upload-progress="activeUploadProgress"
				:pending-confirmations="pendingConfirmations"
				:confirmation-submitting="confirmationSubmitting"
				:confirmation-errors="confirmationErrors"
				:pending-steering="pendingSteering"
				:model-menu-open="modelMenuOpen"
				:all-models="modelOptions"
				:model-groups="modelGroups"
				:current-model="currentModel"
				:current-model-info="currentModelInfo"
				:current-think-levels="currentThinkLevels"
				:effective-thinking="effectiveThinking"
				:supports-thinking="supportsThinking"
				:current-fast="currentFast"
				:fast-supported="fastSupported"
				:agent-model="agentModel"
				:agent-think-level="agentThinkLevel"
				:agent-fast-mode="agentFastMode"
				:agent-effective-model="agentEffectiveModel"
				:agent-effective-thinking="agentEffectiveThinking"
				:agent-effective-fast="agentEffectiveFast"
				:agent-think-levels="agentThinkLevels"
				:agent-supports-thinking="agentSupportsThinking"
				:agent-fast-supported="agentFastSupported"
				:agent-default-thinking-label="agentDefaultThinkingLabel"
				:run-started-at="runClockStartedAt"
				:run-stats="liveRunStats"
				:running="running"
				:can-send="canSend"
				:context-strategy="contextStrategy"
				:strategy-saving="strategySaving"
				:image-one-turn="imageOneTurn"
				:image-one-turn-saving="imageOneTurnSaving"
				:prompt-template="promptTemplate"
				:prompt-template-locked="promptTemplateLocked"
				:prompt-template-missing="promptTemplateMissing"
				:prompt-template-saving="promptTemplateSaving"
				:can-compact="canCompact"
				:compacting="compacting"
				:context-display="contextDisplay"
				:context-usage="contextUsage"
				:context-window-tokens="contextWindow"
				:context-threshold-tokens="rolloverTriggerTokens"
				:context-used-display="contextUsedDisplay"
				:context-threshold-display="contextThresholdDisplay"
				:context-window-display="contextWindowDisplay"
				:context-percent-display="contextPercentDisplay"
				:token-parts="totalTokenParts"
				:tokens-text="totalTokensDisplay"
				:tokens-detail="totalTokensDetail"
				@open-usage="showUsage"
				:cache-percent-text="cachePct(totalTokenParts.cache, totalTokenParts.input)"
				:duration-text="totalDurationDisplay"
				:cost-text="totalCostDisplay"
				:duration-ms="totalDurationMs"
				:cost-usd="totalCostUsd"
				@attachment-change="$event.forEach(addAttachment)"
				@remove-attachment="removeAttachment"
				@clear-draft="clearDraftAndAttachments"
				@new-session="newSession"
				@toggle-model-menu="toggleModelMenu"
				@select-model="selectModel"
				@select-context-strategy="selectContextStrategy"
				@update-image-one-turn="selectImageOneTurn"
				@update-prompt-template="selectPromptTemplate"
				@compact="compactContext"
				@select-thinking="selectThinking"
				@toggle-fast-mode="toggleFastMode"
				@select-agent-model="selectAgentModel"
				@select-agent-thinking="selectAgentThinking"
				@select-agent-fast="selectAgentFast"
				@send="send"
				@stop="stop"
				@answer-confirmation="answerPendingConfirmation"
				@close-menus="closeComposerMenus"
				@height-change="onComposerHeightChange"
			>
				<template #work-device>
					<WorkDevicePicker v-if="workDevicesEnabled && !isAssistant && activeConversationUuid" ref="workDevicePicker"
					                  :conversation-uuid="activeConversationUuid" :folder-id="props.folderId" :running="running"
					                  :busy="loading || sendPending || modelMutating || compacting || attachmentRestoring"
					                  :save-conversation="saveConversationWorkDevice" />
				</template>
			</ConsoleComposer>
				</div>
				<AppWorkspace v-if="!isAssistant" ref="appWorkspace" :key="activeConversationUuid"
					:pinned-apps="chatState?.conversationUuid === activeConversationUuid ? (chatState.pinnedApps ?? null) : undefined"
					:conversation-uuid="activeConversationUuid" @reflow="compensateTranscriptReflow"/>
			</div>
			<div v-if="overviewFloating" class="overview-mask" aria-hidden="true" @click="closeOverview"></div>
			<Transition v-if="overviewEnabled" :key="activeConversationUuid" name="overview-slide">
				<ConversationOverview v-show="overviewShown" v-model:folded="overviewFolded"
				                      :conversation-uuid="activeConversationUuid" :turns="turns" :running="running" :visible="overviewShown" :floating="overviewFloating"
				                      @close="closeOverview" @manage-memory="taskMemoryDrawer?.open()" @edit-memory="taskMemoryDrawer?.overviewEdit($event)"
				                      @delete-memory="taskMemoryDrawer?.overviewDelete($event)"
				                      @manage-notes="dismissOverview(); userNotes.openPanel({pin: true})" @manage-files="resources?.open()"
				                      @locate-note="dismissOverview(); locateFromNotes($event)" @locate-file="dismissOverview(); locateFromResources($event)"
				                      @locate-task="dismissOverview(); locateFromWorkItems($event)" @opening="dismissOverview"
				                      @reply="dismissOverview(); insertNoteTextToDraft($event)" @insert-text="dismissOverview(); insertNoteTextToDraft($event)"/>
			</Transition>
		</div>
		<ConversationSheet v-model="usageOpen" :title="turnUsage ? '本轮用量' : '会话累计用量'" panel-class="usage-sheet">
			<dl class="session-usage-detail">
				<div><dt>总 Tokens</dt><dd>{{ (usageDetail.parts.input + usageDetail.parts.output).toLocaleString('en-US') }}</dd></div>
				<div><dt>完整输入</dt><dd>{{ usageDetail.parts.input.toLocaleString('en-US') }}</dd></div>
				<div><dt>输出</dt><dd>{{ usageDetail.parts.output.toLocaleString('en-US') }}</dd></div>
				<div><dt>读取缓存</dt><dd>{{ usageDetail.parts.cache.toLocaleString('en-US') }}</dd></div>
				<div><dt>缓存命中率</dt><dd>{{ cachePct(usageDetail.parts.cache, usageDetail.parts.input) }}</dd></div>
				<div v-if="!turnUsage"><dt>已压缩</dt><dd>{{ compactionCount }} 次</dd></div>
				<div v-if="turnUsage?.timestamp"><dt>回复时间</dt><dd>{{ turnUsage.timestamp }}</dd></div>
				<div><dt>耗时</dt><dd>{{ fmtUsageDuration(usageDetail.durationMs) }}</dd></div>
				<div><dt>费用</dt><dd>{{ fmtUsageCost(usageDetail.costUsd, true) }}</dd></div>
			</dl>
			<p class="session-usage-note">总量为输入与输出之和。输入已含读缓存与写缓存；命中率为读缓存占完整输入的比例。</p>
		</ConversationSheet>
		<MessageVisibilityMobileMenu/>
		<HiddenMessagesDrawer :conversation-uuid="activeConversationUuid"/>
	</section>
</template>

<style scoped>
.console-controls { display: flex; align-items: center; gap: 4px; flex: none; }
.overview-toggle { flex: none; display: grid; place-items: center; width: var(--console-float-control-size); height: var(--console-float-control-size); border-radius: 8px; color: var(--ob-text-subtle); cursor: pointer; }
.overview-toggle:hover { color: var(--ob-text-strong); background: var(--ob-hover); }
.overview-toggle:focus-visible { outline: 2px solid var(--ob-focus); }
.overview-mask { position: absolute; inset: 0; z-index: 55; background: rgb(var(--ob-shadow-rgb) / .12); }
.overview-slide-enter-active, .overview-slide-leave-active { transition: opacity var(--ob-reveal), clip-path var(--ob-reveal) var(--ob-ease-out); clip-path: inset(0); }
.overview-slide-enter-from, .overview-slide-leave-to { opacity: 0; clip-path: inset(0 0 0 100%); pointer-events: none; }
/* Release the reserved space in the resize frame, before the workspace observer runs. */
@container console (min-width: 1104px) {
	.with-overview :deep(.console-header), .with-overview .conversation-column { margin-right: var(--overview-width); }
	.with-overview :deep(.console-header) { --obd-right: 16px; }
	.with-overview .console-controls :deep(:is(.work-items-entry-wrap, .notes-entry-wrap)) { display: none; }
	.with-overview { --console-content-gutter: 34px; }
}
@container console (max-width: 510px) {
	.console-controls { gap: 0; }
}
.conversation-more { position: relative; }
.search-content-toggle, .more-trigger {
	position: relative; display: grid; place-items: center; width: var(--console-float-control-size); height: var(--console-float-control-size);
	border: 0; border-radius: 8px; background: transparent; color: var(--ob-text-subtle); cursor: pointer; transition: background-color .15s, color .15s;
}
.search-content-toggle:hover, .more-trigger:is(:hover, [aria-expanded=true]) { color: var(--ob-chat-text); background: var(--ob-hover); }
.search-content-toggle:focus-visible, .more-trigger:focus-visible { outline: 2px solid var(--ob-focus); }
.search-content-toggle svg, .more-trigger svg { width: 17px; height: 17px; }
.more-trigger i { position: absolute; width: 5px; height: 5px; top: 4px; right: 4px; background: var(--ob-text-subtle); border-radius: 50%; }
.conversation-more-panel { position: absolute; top: calc(100% + 6px); right: 0; width: 174px; padding: 5px; border: 1px solid var(--ob-border); border-radius: 12px; background: var(--ob-chat-panel); box-shadow: var(--ob-shadow-popover); transform-origin: top right; }
@media (prefers-reduced-motion: no-preference) {
	.conversation-tools-enter-active, .conversation-tools-leave-active { transition: transform var(--ob-reveal) var(--ob-ease-out), opacity var(--ob-feedback) ease; }
	.conversation-tools-enter-from, .conversation-tools-leave-to { transform: translateY(-3px) scale(.98); opacity: 0; }
}
.session-usage-detail { display: grid; gap: 12px; margin: 4px 0 0; line-height: 20px; font-size: 13px; color: var(--ob-text-subtle); }
.session-usage-detail > div { display: flex; justify-content: space-between; gap: 12px; }
.session-usage-detail dt { flex: none; }
.session-usage-detail dd { min-width: 0; overflow-wrap: anywhere; text-align: right; font-weight: 500; color: var(--ob-chat-text); font-variant-numeric: tabular-nums; }
.session-usage-detail > div:first-child { font-weight: 600; color: var(--ob-chat-text); }
.session-usage-note { margin: 12px 0 0; border-top: 1px solid var(--ob-border); padding-top: 10px; color: var(--ob-text-subtle); font-size: 12px; line-height: 1.65; }
.search-return-bar { position: absolute; z-index: 25; top: 10px; left: 50%; transform: translateX(-50%); display: flex; align-items: center; gap: 8px; max-width: calc(100% - 16px); padding: 6px 9px; border: 1px solid var(--ob-chat-line); border-radius: 9px; box-shadow: var(--ob-shadow-panel); background: var(--ob-chat-bg); color: var(--ob-chat-muted); font-size: 12px; white-space: nowrap; }
.search-return-bar span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.search-return-bar button { flex: none; min-height: 32px; padding: 0 7px; border: 0; border-radius: 6px; background: var(--ob-chat-selected); color: var(--ob-chat-text); cursor: pointer; }
.console-scroll :deep(.search-hit-highlight) { outline: 2px solid var(--ob-blue); outline-offset: 3px; border-radius: 8px; }
.console-scroll :deep(.note-hit-highlight) { outline: 2px solid rgb(var(--ob-warning-rgb) / .78); outline-offset: 4px; border-radius: 8px; background: rgb(var(--ob-warning-rgb) / .08); transition: background-color .3s ease, outline-color .3s ease; }
@media (max-width: 760px) { .search-return-bar { top: 6px; gap: 3px; font-size: 11px; } .search-return-bar button { padding-inline: 5px; } }
.hidden-content-toggle {
	position: relative; display: flex; align-items: center; gap: 10px; width: 100%; min-height: 36px; padding: 0 10px;
	border: 0; border-radius: 7px; background: var(--ob-chat-bg); color: var(--ob-chat-subtle); font-size: 13px; cursor: pointer;
}
.hidden-content-toggle:hover { color: var(--ob-chat-text); background: var(--ob-chat-hover); }
.hidden-content-toggle:focus-visible { outline: 2px solid var(--ob-focus); }
.hidden-content-toggle > svg { width: 17px; height: 17px; }
.hidden-content-count { margin-left: auto; font-size: 12px; font-variant-numeric: tabular-nums; }
.console-page {
	--bear-accent: var(--ob-blue);
	--bear-accent-soft: var(--ob-blue-soft);
	--bear-ink: var(--ob-text);
	--bear-muted: var(--ob-text-subtle);
	--bear-paper: var(--ob-surface);
	--bear-line: var(--ob-border);
	--console-header-height: 56px;
	--console-content-max-width: 752px;
	--console-content-gutter: 44px;
	--console-float-rail-right: 12px;
	--console-float-control-size: 32px;
	--console-float-control-gap: 8px;
	--console-float-minimap-max-height: clamp(32px, calc(100vh - 300px), 128px);
	--console-float-minimap-top: max(110px, calc(48vh - 80px));
	container: console / inline-size;
}

.console-main {
	position: relative;
	background: var(--ob-chat-bg);
}

.console-workspace {
	position: relative;
	display: flex;
	min-width: 0;
	margin-top: calc(-1 * var(--console-header-height));
	padding-top: var(--console-header-height);
	overflow: hidden;
}

.console-navigation { display: contents; }
@media (min-width: 761px) {
	/* Keep the assistant clear of the editor and the rail outside long replies, even in split view. */
	.console-page:not(.is-assistant-console) :deep(.composer-shell) {
		padding-right: clamp(var(--console-content-gutter), calc(64px - (100% - var(--console-content-max-width)) / 2), 64px);
	}
	.console-page:not(.is-assistant-console) .with-overview :deep(.composer-shell) {
		padding-inline: var(--console-content-gutter);
	}
	html:has(.assistant-ball) .console-page:not(.is-assistant-console) .with-overview :deep(.composer-shell) {
		padding-right: 60px;
		padding-left: clamp(12px, calc(100% - var(--console-content-max-width) - 60px), 60px);
	}
}

.conversation-column {
	container: transcript / inline-size;
	position: relative;
	display: flex;
	min-height: 0;
	flex: 1 1 auto;
	flex-direction: column;
	background: var(--ob-chat-bg);
	transition: width .24s cubic-bezier(.22, 1, .36, 1);
}

.attachment-drop-hint {
	position: absolute;
	inset: .75rem;
	z-index: 45;
	display: grid;
	place-items: center;
	pointer-events: none;
	border: 2px dashed rgb(var(--ob-blue-rgb) / .65);
	border-radius: 16px;
	background: rgb(var(--ob-blue-rgb) / .06);
}

.attachment-drop-label {
	display: grid;
	gap: .35rem;
	max-width: calc(100% - 2rem);
	padding: 1rem 1.5rem;
	border: 1px solid var(--ob-border);
	border-radius: 12px;
	background: var(--ob-surface-raised);
	box-shadow: var(--ob-shadow-panel);
	text-align: center;
	color: var(--ob-text);
	font-size: 14px;
}

.attachment-drop-label span { color: var(--ob-text-subtle); font-size: 12px; }
.attachment-drop-hint.is-blocked { border-color: var(--ob-text-muted); }

html.obd .console-page:not(.is-assistant-console) .console-scroll {
	clip-path: inset(calc(var(--console-header-height) + 3px) 0 0);
}

.console-scroll {
	margin-top: calc(-1 * var(--console-header-height));
	padding-top: var(--console-header-height);
	scroll-padding-top: calc(var(--console-header-height) + 12px);
	background: var(--ob-chat-bg);
	overflow-x: hidden;
}

.timeline-page-loading {
	position: absolute;
	top: .75rem;
	left: 50%;
	z-index: 20;
	display: flex;
	align-items: center;
	gap: .45rem;
	transform: translateX(-50%);
	pointer-events: none;
	border: 1px solid rgb(var(--ob-blue-rgb) / 0.16);
	border-radius: 999px;
	background: var(--ob-surface-raised);
	padding: .48rem .78rem;
	color: var(--ob-text);
	font-size: 12px;
	line-height: 1;
	white-space: nowrap;
	box-shadow: var(--ob-shadow-panel);
	backdrop-filter: blur(10px);
}

.timeline-page-loading-icon {
	color: var(--ob-blue);
	animation: timeline-page-loading-spin .9s linear infinite;
}

@keyframes timeline-page-loading-spin {
	to { transform: rotate(360deg); }
}

.conversation-timeline-shell {
	padding: 24px 0 28px;
	width: min(var(--console-content-max-width), calc(100% - var(--console-content-gutter) - var(--console-content-gutter)));
	max-width: var(--console-content-max-width);
	overflow: visible;
}

.conversation-preview {
	display: grid; gap: 18px; padding-top: 18px; color: var(--ob-text);
	font-size: var(--ob-size-nav); line-height: 27px; overflow-wrap: anywhere;
}
.conversation-preview span { text-align: center; font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); color: var(--ob-text-subtle); }
.conversation-preview p { margin: 0; white-space: pre-wrap; }
.conversation-preview .preview-user { justify-self: end; max-width: 85%; padding: 8px 14px; border-radius: 16px; background: var(--ob-chat-selected); }
.conversation-loading { display: grid; justify-items: center; gap: 12px; }
.conversation-loading::before {
	content: "";
	width: 82px;
	height: 3px;
	border-radius: 4px;
	background: var(--ob-border);
}
@media (prefers-reduced-motion: no-preference) {
	.conversation-loading { position: relative; animation: load-appear var(--ob-feedback) .12s backwards; }
	.conversation-loading::after {
		content: "";
		position: absolute;
		width: 24px;
		height: 3px;
		background: var(--ob-text-muted);
		border-radius: 4px;
		animation: load-travel 1.1s ease-in-out infinite alternate;
	}
	.conversation-timeline-shell { transition: opacity var(--ob-feedback) ease-out; }
	@starting-style { .conversation-timeline-shell { opacity: .38; } }
}
@keyframes load-appear { from { opacity: 0; } }
@keyframes load-travel { from { transform: translateX(-29px); } to { transform: translateX(29px); } }

/* The rightmost lock never moves when the jump button appears. In a narrow
   chat column (including split view) use a short row outside the scroller. */
.scroll-bottom-dock { position: relative; z-index: 24; pointer-events: none; }
.scroll-controls {
	align-self: flex-end;
	flex: none;
	display: flex;
	align-items: center;
	margin: 6px max(64px, (100% - var(--console-content-max-width)) / 2) 0 0;
	padding: 2px;
	border: 1px solid var(--ob-chat-border);
	border-radius: 10px;
	background: var(--ob-chat-bg);
	box-shadow: 0 2px 8px rgb(var(--ob-shadow-rgb) / .07);
}
/* A tall draft must not push the controls under the header in a short window. */
@media (min-width: 761px) and (max-height: 620px) {
	.scroll-controls ~ :deep(.composer-shell) {
		max-height: calc(100% - var(--console-float-control-size) - 68px);
		overflow-y: auto;
		pointer-events: auto;
	}
}
/* Wide columns have room beside the text, inside the minimap/assistant rail.
   Anchor to the chat column, never to the window or its scrollbar. */
@container transcript (min-width: 1104px) {
	.console-main:not(.app-split) .scroll-controls {
		position: absolute;
		right: calc((100% - var(--console-content-max-width)) / 2 - 2 * var(--console-float-control-size) - 24px);
		bottom: calc(var(--console-composer-height, 135px) + 8px);
		margin: 0;
	}
}
.scroll-bottom-button, .scroll-lock-toggle {
	display: grid;
	width: var(--console-float-control-size);
	height: var(--console-float-control-size);
	place-items: center;
	padding: 0;
	border: 1px solid transparent;
	border-radius: 7px;
	background: var(--ob-chat-bg);
	color: var(--ob-chat-subtle);
	cursor: pointer;
	pointer-events: auto;
	transition: border-color .16s ease, color .16s ease, background .16s ease;
}
.scroll-controls button svg { transition: transform .16s ease; }
.scroll-controls button:hover svg { transform: translateY(-1px); }
.scroll-controls button:hover {
	border-color: var(--ob-chat-line);
	background: var(--ob-chat-hover);
	color: var(--ob-chat-text);
}
.scroll-controls button:focus-visible, .is-assistant-console .scroll-bottom-button:focus-visible { outline: 2px solid var(--ob-focus); outline-offset: 1px; }
.scroll-lock-toggle.locked {
	background: var(--ob-chat-selected);
	border-color: var(--ob-chat-line);
	color: var(--ob-chat-text);
}
.scroll-lock-toggle svg { width: 16px; height: 16px; }
.scroll-bottom-button svg { width: 17px; height: 17px; }
.scroll-controls .scroll-jump-enter-active, .scroll-controls .scroll-jump-leave-active {
	transition: width .16s ease, opacity .14s ease;
	overflow: hidden;
}
.scroll-controls .scroll-jump-leave-active { pointer-events: none; }
.scroll-controls .scroll-jump-enter-from, .scroll-controls .scroll-jump-leave-to { width: 0; opacity: 0; }
.console-page.visibility-overlay-active .scroll-bottom-dock,
.conversation-column :deep(.console-scroll:has(.md-table-filter-input:focus, .chart-host:focus-within) + .scroll-bottom-dock) { display: none; }

.quick-prompt {
	border: 1px solid var(--ob-border);
	border-radius: 12px;
	background: var(--ob-chat-panel);
	padding: .72rem .82rem;
	color: var(--ob-text);
	font-size: 13px;
	line-height: 1.55;
	text-align: left;
	transition: transform .16s ease, border-color .16s ease;
}

.quick-prompt:hover {
	transform: translateY(-1px);
	border-color: var(--ob-border-strong);
	background: var(--ob-hover);
	color: var(--ob-chat-text);
}

.empty-mark { width: 42px; height: 42px; }
@media (prefers-reduced-motion: reduce) {
	.quick-prompt, .conversation-column, .scroll-controls button, .scroll-controls button svg,
	.scroll-controls .scroll-jump-enter-active, .scroll-controls .scroll-jump-leave-active { transition: none; }
}

/* The page assistant panel has no page header and little width. */
.console-page.is-assistant-console { --console-header-height: 0px; }
.is-assistant-console .conversation-timeline-shell { width: calc(100% - 1.5rem); padding-bottom: 16px; }
@media (min-width: 761px) {
	.is-assistant-console .conversation-timeline-shell:has(.message-visibility-action.placement-gutter) { padding-left: 20px; }
}
/* A narrow panel: a smaller "back to latest" at the right edge, clear of the messages' own actions. */
.is-assistant-console .scroll-bottom-dock { position: absolute; right: 12px; bottom: calc(var(--console-composer-height, 135px) + 8px); }
.is-assistant-console .scroll-bottom-button {
	width: 30px; height: 30px; border: 1px solid var(--ob-chat-border); border-radius: 50%; background: rgb(var(--ob-surface-rgb) / .88);
	color: var(--ob-chat-text); box-shadow: 0 4px 18px rgb(var(--ob-shadow-rgb) / .12); -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px);
}
.is-assistant-console .scroll-bottom-button:hover { background: var(--ob-surface); }
.is-assistant-console .scroll-bottom-button svg { width: 15px; height: 15px; }
/* No gutter for the hover time beside a message; the reply footer still shows it. */
.is-assistant-console :deep(.time-float) { display: none; }

@media (max-width: 760px) {
	.console-page { --console-header-height: calc(52px + env(safe-area-inset-top, 0px)); --console-content-gutter: 1rem; }
	.conversation-timeline-shell { padding: 12px 0 32px; }
	.conversation-timeline-shell.is-catching-up { padding-bottom: calc(var(--console-float-control-size) + 12px); }
	.is-assistant-console .conversation-timeline-shell { padding-bottom: 24px; }
	/* Selection adds scroll clearance; a scrollbar must not rewrap the text. */
	.console-scroll { scrollbar-gutter: stable; }
	.console-page.visibility-overlay-active .conversation-timeline-shell { padding-bottom: 96px; }
	/* The lock stays in the phone tools sheet. Anchor the jump at the seam
	   between transcript and composer, without adding a row or tracking the keyboard. */
	.console-controls, .console-navigation, .scroll-controls .scroll-lock-toggle { display: none; }
	.scroll-controls {
		align-self: center;
		width: var(--console-float-control-size);
		height: 0;
		margin: 0;
		padding: 0;
		border: 0;
		background: none;
		box-shadow: none;
	}
	.scroll-controls .scroll-bottom-button {
		position: absolute;
		bottom: 4px;
		left: 0;
		width: var(--console-float-control-size);
		border: 0;
		border-radius: 50%;
		background: transparent;
		color: var(--ob-chat-text);
		transition: opacity .14s ease;
	}
	.scroll-controls .scroll-bottom-button::before {
		content: "";
		position: absolute;
		inset: 3px;
		border: 1px solid var(--ob-chat-border);
		border-radius: inherit;
		background: var(--ob-floating-control);
		box-shadow: 0 2px 10px rgb(var(--ob-shadow-rgb) / .12);
	}
	.scroll-controls .scroll-bottom-button:active::before { background: var(--ob-chat-selected); }
	.scroll-controls .scroll-bottom-button svg { position: relative; width: 20px; height: 20px; transform: none; }
}
@media (max-width: 760px), (hover: none) and (pointer: coarse) {
	.console-page { --console-float-control-size: 44px; }
}
</style>
