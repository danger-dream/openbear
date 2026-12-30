<script setup>
import {computed, nextTick, onBeforeUnmount, onMounted, ref, watch} from "vue";
import {ElMessage} from "element-plus";
import {request as requestApp} from "../../innerApps/api.js";
import {selectionDraft} from "../../innerApps/selection.js";
import {referenceErrorText} from "../../references/codec.js";
import ReferenceEditor from "../../references/ReferenceEditor.vue";
import ReferencePlainText from "../../references/ReferencePlainText.vue";
import PendingInteractionSheet from "./PendingInteractionSheet.vue";
import WorkItemsDock from "./WorkItemsDock.vue";
import RunStatusLine from "./RunStatusLine.vue";
import ContextCompactionIcon from "./legacy/ContextCompactionIcon.vue";
import ModelFeatureIcon from "./ModelFeatureIcon.vue";
import ContextUsageMeter from './ContextUsageMeter.vue';
import DesktopUsageBar from './DesktopUsageBar.vue';
import {MOBILE_VIEWPORT_QUERY} from '../../mobileViewport.js';
import ExtensionsMenu from './ExtensionsMenu.vue';
import ImageOneTurnMenu from './ImageOneTurnMenu.vue';
import PersonaMenu from './PersonaMenu.vue';
import ComposerToolsMenu from './ComposerToolsMenu.vue';
import RunConfigMenu from './RunConfigMenu.vue';
import {Blocks, Eraser, ImageIcon, Paperclip as PaperclipIcon, Plus as PlusIcon, UserRound} from "@lucide/vue";
import {desktopClient, shortcut} from '../../desktopClient.js';
import { userStorage } from '../../sessionBoundary.js';
import {ChevronDown as ArrowDown, FileText as Document, Timer, X as Close} from "@lucide/vue";
import {
	fmtBytes,
	fmtTokens,
	modelShortLabel,
} from "./display.js";

const props = defineProps({
	draft: {type: String, default: ""},
	conversationUuid: {type: String, default: ""},
	folderId: {type: String, default: ""},
	// The page assistant has its own system prompt, so a persona does not apply.
	personaAvailable: {type: Boolean, default: true},
	// A narrow panel: the actions keep their room and the run chip shortens.
	compact: {type: Boolean, default: false},
	pendingAttachments: {type: Array, default: () => []},
	attachmentPreviews: {type: Object, default: () => ({})},
	uploadProgress: {type: Object, default: () => ({})},
	pendingConfirmations: {type: Array, default: () => []},
	confirmationSubmitting: {type: Object, default: () => ({})},
	confirmationErrors: {type: Object, default: () => ({})},
	pendingSteering: {type: Array, default: () => []},
	modelMenuOpen: {type: Boolean, default: false},
	allModels: {type: Array, default: () => []},
	modelGroups: {type: Array, default: () => []},
	currentModel: {type: String, default: ""},
	currentModelInfo: {type: Object, default: null},
	currentThinkLevels: {type: Array, default: () => []},
	effectiveThinking: {type: String, default: "off"},
	supportsThinking: {type: Boolean, default: false},
	currentFast: {type: Boolean, default: false},
	fastSupported: {type: Boolean, default: false},
	agentModel: {type: String, default: ""},
	agentThinkLevel: {type: String, default: ""},
	agentFastMode: {default: null},
	agentEffectiveModel: {type: String, default: ""},
	agentEffectiveThinking: {type: String, default: "off"},
	agentEffectiveFast: {type: Boolean, default: false},
	agentThinkLevels: {type: Array, default: () => []},
	agentSupportsThinking: {type: Boolean, default: false},
	agentFastSupported: {type: Boolean, default: false},
	agentDefaultThinkingLabel: {type: String, default: "模型默认"},
	running: {type: Boolean, default: false},
	runStartedAt: {type: Number, default: 0},
	runStats: {type: Object, default: null},
	canSend: {type: Boolean, default: false},
	modelQuery: {type: String, default: ""},
	contextStrategy: {type: String, default: "sliding_window"},
	strategySaving: {type: Boolean, default: false},
	imageOneTurn: {type: Object, default: () => ({})},
	imageOneTurnSaving: {type: Boolean, default: false},
	promptTemplate: {type: String, default: ""},
	promptTemplateLocked: {type: Boolean, default: false},
	promptTemplateMissing: {type: Boolean, default: false},
	promptTemplateSaving: {type: Boolean, default: false},
	canCompact: {type: Boolean, default: false},
	compacting: {type: Boolean, default: false},
	contextDisplay: {type: String, default: "—"},
	contextUsage: {type: Object, default: () => ({known: false})},
	contextWindowTokens: {type: Number, default: 0},
	contextThresholdTokens: {type: Number, default: 0},
	contextUsedDisplay: {type: String, default: "—"},
	contextThresholdDisplay: {type: String, default: "—"},
	contextWindowDisplay: {type: String, default: "—"},
	contextPercentDisplay: {type: String, default: "—"},
	tokenParts: {type: Object, default: () => ({})},
	tokensDetail: {type: String, default: ""},
	tokensText: {type: String, default: "0"},
	cachePercentText: {type: String, default: "—"},
	durationText: {type: String, default: "—"},
	costText: {type: String, default: "$0.0000"},
	durationMs: Number,
	costUsd: Number,
});
const emit = defineEmits([
	"open-usage",
	"update:draft",
	"update:modelQuery",
	"attachment-change",
	"remove-attachment",
	"clear-draft",
	"new-session",
	"toggle-model-menu",
	"select-model",
	"select-context-strategy",
	"update-image-one-turn",
	"update-prompt-template",
	"compact",
	"select-thinking",
	"toggle-fast-mode",
	"select-agent-model",
	"select-agent-thinking",
	"select-agent-fast",
	"send",
	"stop",
	"answer-confirmation",
	"close-menus",
	"height-change",
]);

function onComposerFocusOut() {
	scheduleRunConfigPosition();
}

const fileInput = ref(null);
const composerShell = ref(null);
const composerTextarea = ref(null);
const runConfigPopover = ref(null);
const runConfigPopperOptions = ref({});
const runConfigContent = ref(null);
let composerResizeObserver = null;
let runConfigPositionFrame = 0;
const interactionSheet = ref(null);
const runConfigPopoverVisible = computed({
	get: () => props.modelMenuOpen,
	set: (value) => {
		if (value && !props.modelMenuOpen) emit("toggle-model-menu");
		else if (!value && props.modelMenuOpen) emit("close-menus");
	},
});
const runConfigDesktopVisible = computed({
	get: () => !phone.value && props.modelMenuOpen,
	set: (value) => { runConfigPopoverVisible.value = value; },
});
const runConfigMobileVisible = computed({
	get: () => phone.value && props.modelMenuOpen,
	set: (value) => { runConfigPopoverVisible.value = value; },
});
const runConfigPopoverWidth = computed(() => props.compact ? "min(24rem, calc(100vw - 2rem))" : "min(41.25rem, calc(100vw - 2rem))");
const emptyUsage = computed(() => desktopClient && props.tokensText === '0' && !props.contextUsage?.compactionCount
	&& props.durationText === '—' && props.costText === '—');
const runConfigModelText = computed(() => props.currentModelInfo ? modelShortLabel(props.currentModelInfo) : "模型");
const runConfigStrategyText = computed(() => props.contextStrategy === 'model_summary' ? '模型摘要' : '滑动窗口');
const runConfigMetaParts = computed(() => {
	const parts = [];
	if (props.supportsThinking) parts.push({key: 'thinking', text: compactThinkingLabel(props.effectiveThinking)});
	if (props.currentFast) parts.push({key: 'fast', text: 'Fast'});
	if (props.contextDisplay && props.contextDisplay !== "—" && (!desktopClient || props.contextUsage?.known)) parts.push({key: 'context', text: props.contextDisplay});
	return parts;
});
const runConfigMetaText = computed(() => runConfigMetaParts.value.map(part => part.text).join(" · "));
const runConfigThinkingBadge = computed(() => props.supportsThinking && props.effectiveThinking && props.effectiveThinking !== 'off'
	? compactThinkingLabel(props.effectiveThinking) : '');
const runConfigStatusLabel = computed(() => [
	runConfigThinkingBadge.value && `思考强度：${runConfigThinkingBadge.value}`,
	props.currentFast && 'Fast 模式已开启',
].filter(Boolean).join('，'));
function compactThinkingLabel(level) {
	return {off: '关闭', minimal: '极简', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高'}[level] || level || '默认';
}

const contextPercentNumber = computed(() => {
	const value = Number(String(props.contextPercentDisplay || "").replace("%", ""));
	return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
});
const runConfigContextRingClass = computed(() => ({
	'is-unknown': !Number.isFinite(Number.parseFloat(props.contextPercentDisplay)),
	'is-warning': contextPercentNumber.value >= 85 && contextPercentNumber.value < 100,
	'is-danger': contextPercentNumber.value >= 100,
}));

// Mobile bottom sheet drag-to-dismiss, matching ComposerToolsMenu's gesture feel.
const runSheetOffset = ref(0), runSheetDragging = ref(false), runSheetClosing = ref(false);
let runSheetGesture = null;
const runSheetStyle = computed(() => runSheetOffset.value
	? {"--rc-drag-y": `${runSheetOffset.value}px`, transform: runSheetClosing.value ? undefined : `translateY(${runSheetOffset.value}px)`}
	: undefined);
function runSheetDragStart(event) {
	if (runSheetClosing.value || event.button > 0 || event.target.closest("button, input, a")) return;
	runSheetGesture = {id: event.pointerId, x: event.clientX, y: event.clientY, lastY: event.clientY, lastT: event.timeStamp, speed: 0};
	event.currentTarget.setPointerCapture?.(event.pointerId);
}
function runSheetDragMove(event) {
	if (!runSheetGesture || event.pointerId !== runSheetGesture.id) return;
	const dx = event.clientX - runSheetGesture.x, dy = event.clientY - runSheetGesture.y;
	if (!runSheetDragging.value) {
		if (Math.hypot(dx, dy) < 4) return;
		if (dy < 0 || Math.abs(dx) > Math.abs(dy)) { runSheetDragCancel(); return; }
		runSheetDragging.value = true;
	}
	runSheetGesture.speed = (event.clientY - runSheetGesture.lastY) / Math.max(1, event.timeStamp - runSheetGesture.lastT);
	runSheetGesture.lastY = event.clientY; runSheetGesture.lastT = event.timeStamp;
	runSheetOffset.value = Math.max(0, dy);
}
function runSheetDragCancel() { runSheetGesture = null; runSheetDragging.value = false; runSheetOffset.value = 0; }
function runSheetDragEnd() {
	if (!runSheetGesture) return;
	if (runSheetOffset.value >= 88 || (runSheetOffset.value > 24 && runSheetGesture.speed > 0.5)) {
		runSheetGesture = null; runSheetDragging.value = false; runSheetClosing.value = true; runConfigMobileVisible.value = false;
	} else runSheetDragCancel();
}
function runSheetClosed() { runSheetClosing.value = false; runSheetOffset.value = 0; }

function openFilePicker() {
	fileInput.value?.click?.();
}

function onAttachmentChange(event) {
	const files = Array.from(event.target?.files || []);
	if (files.length) emit("attachment-change", files);
	if (event.target) event.target.value = "";
}

function attachmentPreviewUrl(item) {
	return props.attachmentPreviews?.[item?.id] || "";
}

function pendingImagePreviewList() {
	return props.pendingAttachments
		.map((item) => attachmentPreviewUrl(item))
		.filter(Boolean);
}

function pendingImagePreviewIndex(item) {
	const src = attachmentPreviewUrl(item);
	return Math.max(0, pendingImagePreviewList().indexOf(src));
}

function openPendingImagePreview(item) {
	const urlList = pendingImagePreviewList();
	if (!urlList.length) return;
	window.dispatchEvent?.(new CustomEvent("openbear:preview-images", {
		detail: {urlList, initialIndex: pendingImagePreviewIndex(item)},
	}));
}

function extensionFromMime(type = "") {
	const subtype = String(type || "").split("/")[1] || "";
	if (!subtype) return "bin";
	return subtype.split(";")[0].replace(/^svg\+xml$/, "svg").replace(/[^a-z0-9.+-]/gi, "") || "bin";
}

function normalizePastedFile(file, index) {
	if (!file) return null;
	if (file.name) return file;
	const prefix = String(file.type || "").startsWith("image/") ? "pasted-image" : "pasted-file";
	const name = `${prefix}-${Date.now()}-${index + 1}.${extensionFromMime(file.type)}`;
	return new File([file], name, {type: file.type || "application/octet-stream", lastModified: file.lastModified || Date.now()});
}

function clipboardFiles(event) {
	const clipboard = event.clipboardData;
	if (!clipboard) return [];
	const fromItems = Array.from(clipboard.items || [])
		.filter((item) => item.kind === "file")
		.map((item) => item.getAsFile?.())
		.filter(Boolean)
		.map(normalizePastedFile)
		.filter(Boolean);
	if (fromItems.length) return fromItems;
	return Array.from(clipboard.files || []).map(normalizePastedFile).filter(Boolean);
}

function insertPlainTextFromPaste(event) {
	const text = event.clipboardData?.getData?.("text/plain") || "";
	if (!text) return;
	const el = composerTextarea.value;
	if (typeof el?.insertText === "function") { el.insertText(text); return; }
	const value = String(props.draft || "");
	const start = Number(el?.selectionStart ?? value.length);
	const end = Number(el?.selectionEnd ?? start);
	const next = `${value.slice(0, start)}${text}${value.slice(end)}`;
	emit("update:draft", next);
	nextTick(() => {
		try {
			el?.setSelectionRange?.(start + text.length, start + text.length);
		} catch {
		}
		adjustHeight();
	});
}

function onPaste(event) {
	const files = clipboardFiles(event);
	if (!files.length) return;
	event.preventDefault();
	emit("attachment-change", files);
	insertPlainTextFromPaste(event);
}

function adjustHeight() {
	nextTick(() => {
		const el = composerTextarea.value;
		if (!el) return;
		if (typeof el.adjustHeight === "function") { el.adjustHeight(); return; }
		el.style.height = "auto";
		el.style.height = `${Math.min(el.scrollHeight, 216)}px`;
	});
}

async function focus() {
	await nextTick();
	const el = composerTextarea.value;
	if (!el) return;
	try {
		el.focus({preventScroll: true});
	} catch {
		el.focus?.();
	}
	const end = String(el.value || "").length;
	try {
		el.setSelectionRange(end, end);
	} catch {
	}
}

function onDraftInput(event) {
	emit("update:draft", event.target?.value || "");
	adjustHeight();
}

function clearDraft() {
	emit("update:draft", "");
	emit("clear-draft");
	adjustHeight();
}

function onAnswerConfirmation(item, payload) {
	emit("answer-confirmation", item, payload);
}

// A phone gets one tools button instead of the row of actions, so the model keeps its room.
const phone = ref(false);
let phoneMedia = null;
function updatePhone() { phone.value = Boolean(phoneMedia?.matches); }
// A narrow PC window is still a desktop; a landscape phone keeps the existing sheet.
const mobileUsageMedia = desktopClient ? null : globalThis.matchMedia?.(MOBILE_VIEWPORT_QUERY);
const desktopUsage = ref(!mobileUsageMedia?.matches);
function updateUsageLayout() { desktopUsage.value = !mobileUsageMedia?.matches; }
const imageMenu = ref(null), extensionsMenu = ref(null), personaMenu = ref(null);
const composerStatus = ref(null), composerDevice = ref(null);

// The slot can change after the model loads. Measure the room left by the actual
// device and tools, not the viewport (the sidebar can resize independently).
function fitRunConfig() {
	const status = composerStatus.value;
	if (!status || props.compact) return;
	status.removeAttribute('data-fit');
	const model = status.querySelector('.run-config-chip-model');
	if (!model || !status.clientWidth) return;
	const clipped = () => model.scrollWidth > model.clientWidth;
	if (!phone.value && clipped()) status.dataset.fit = 'percent';
	if (props.contextStrategy === 'model_summary' && clipped()) status.dataset.fit = 'brief';
	if (clipped()) status.dataset.fit = 'essential';
}
watch([composerStatus, composerDevice], ([status, device], _, onCleanup) => {
	if (!status || props.compact || typeof ResizeObserver === 'undefined') return;
	const observer = new ResizeObserver(fitRunConfig);
	observer.observe(status);
	if (device) observer.observe(device);
	onCleanup(() => observer.disconnect());
}, {flush: 'post'});
watch([phone, runConfigModelText, runConfigMetaText, runConfigStrategyText], fitRunConfig, {flush: 'post'});

const hasDraft = computed(() => Boolean(props.draft || props.pendingAttachments.length));
const toolItems = computed(() => {
	return [
		{key: "new", label: "新话题", icon: PlusIcon},
		{key: "attach", label: "上传图片或附件", icon: PaperclipIcon},
		{key: "image", label: "图片只看一轮", hint: imageMenu.value?.summary || "", icon: ImageIcon, on: Boolean(props.imageOneTurn?.enabled), more: true},
		{key: "extensions", label: "扩展", hint: extensionsMenu.value?.summary || "", icon: Blocks, more: true},
		...(props.personaAvailable ? [{key: "persona", label: "人设", hint: personaMenu.value?.summary || "", icon: UserRound, on: Boolean(props.promptTemplate), attention: Boolean(props.promptTemplateMissing || personaMenu.value?.attention), more: true}] : []),
		...(props.contextStrategy === "model_summary"
			? [{key: "compact", label: props.compacting ? "正在压缩上下文…" : "手动压缩上下文", icon: ContextCompactionIcon, disabled: !props.canCompact || props.compacting}] : []),
		...(props.running || !hasDraft.value || props.compact ? [] : [{key: "clear", label: "清空草稿", icon: Eraser}]),
	];
});
const toolsMarked = computed(() => Boolean(props.imageOneTurn?.enabled || props.promptTemplate));
function onToolSelect(key) {
	if (key === "new") emit("new-session");
	else if (key === "attach") openFilePicker();
	else if (key === "compact") emit("compact");
	else if (key === "clear") clearDraft();
	else {
		const menu = {image: imageMenu, extensions: extensionsMenu, persona: personaMenu}[key];
		nextTick(() => menu?.value?.show());
	}
}

function handleKeydown(event) {
	if (event.key !== "Enter") return;
	if (event.shiftKey) return;
	if (event.isComposing) return;
	event.preventDefault();
	if (!props.canSend) return;
	emit("send");
}

function onComposerKeydownCapture(event) {
	// ReferenceEditor normally sends on Enter. Intercept only touch-keyboard Enter
	// before its ProseMirror handler; keep desktop shortcuts and IME untouched.
	if (desktopClient || event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey ||
		event.isComposing || event.keyCode === 229 ||
		!window.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches) return;
	const editor = composerTextarea.value?.editor;
	if (!editor || editor.view?.composing || !event.target?.closest?.(".reference-editor-content")) return;
	// Let the editor handle Enter when choosing an inline reference suggestion.
	if (document.querySelector('.reference-floating-panel[aria-label="选择引用内容"]')) return;
	event.preventDefault();
	event.stopPropagation();
	editor.commands.insertContent({type: "hardBreak"});
	revealComposerCaret();
}

// The viewport can shrink without a text transaction. Scroll only the editor,
// never its ancestors or the conversation the user is reading.
function revealComposerCaret() {
	const view = composerTextarea.value?.editor?.view;
	if (!view?.dom || view.dom !== document.activeElement || view.composing || !view.state.selection.empty) return;
	const el = view.dom;
	if (el.scrollHeight <= el.clientHeight) return;
	const caret = view.coordsAtPos(view.state.selection.head);
	const box = el.getBoundingClientRect();
	if (caret.bottom > box.bottom) el.scrollTop += Math.ceil(caret.bottom - box.bottom) + 4;
	else if (caret.top < box.top) el.scrollTop -= Math.ceil(box.top - caret.top) + 4;
}

function scheduleRunConfigPosition() {
	if (!runConfigDesktopVisible.value || runConfigPositionFrame) return;
	runConfigPositionFrame = window.requestAnimationFrame(() => {
		runConfigPositionFrame = 0;
		if (!runConfigDesktopVisible.value) return;
		if (runConfigPopperOptions.value.strategy !== 'absolute') {
			runConfigPopperOptions.value = {
				strategy: 'absolute',
				modifiers: [
					{name: 'preventOverflow', options: {altAxis: true, tether: false, padding: 12}},
				],
			};
		}
		nextTick(() => {
			if (runConfigDesktopVisible.value) runConfigPopover.value?.popperRef?.popperInstanceRef?.update?.();
		});
	});
}

watch(runConfigContent, (content, _, onCleanup) => {
	if (!content || typeof ResizeObserver === 'undefined') return;
	const observer = new ResizeObserver(scheduleRunConfigPosition);
	observer.observe(content);
	onCleanup(() => observer.disconnect());
	nextTick(scheduleRunConfigPosition);
});

watch(() => props.modelMenuOpen, (open, _, onCleanup) => {
	if (!open || typeof window === "undefined") return;
	const viewport = window.visualViewport;
	for (const target of [window, viewport]) {
		target?.addEventListener("resize", scheduleRunConfigPosition);
		target?.addEventListener("scroll", scheduleRunConfigPosition);
	}
	nextTick(scheduleRunConfigPosition);
	onCleanup(() => {
		for (const target of [window, viewport]) {
			target?.removeEventListener("resize", scheduleRunConfigPosition);
			target?.removeEventListener("scroll", scheduleRunConfigPosition);
		}
		if (runConfigPositionFrame) window.cancelAnimationFrame(runConfigPositionFrame);
		runConfigPositionFrame = 0;
	});
}, {flush: "post", immediate: true});

let appAskGeneration = 0;
watch(() => props.conversationUuid, () => { appAskGeneration++; });
watch(() => props.draft, value => { if (!value) appAskGeneration++; });
// A table belongs to its own column, even if the same conversation is open in
// both the assistant and the main console. Never resolve a draft from window.
watch(composerShell, (el, _, onCleanup) => {
	const column = el?.closest('.conversation-column');
	if (!column) return;
	column.addEventListener('openbear:table-draft', onTableDraft);
	onCleanup(() => column.removeEventListener('openbear:table-draft', onTableDraft));
});
function onTableDraft(event) {
	const {target, detail, currentTarget} = event;
	const timeline = target.closest?.('[data-media-draft]');
	const editor = composerShell.value;
	if (!props.conversationUuid || detail?.conversationUuid !== props.conversationUuid
		|| timeline?.dataset.mediaDraft !== props.conversationUuid || timeline.closest('.conversation-column') !== currentTarget
		|| !editor?.isConnected || editor.closest('[inert]') || !editor.getClientRects().length) return;
	event.stopPropagation();
	const text = detail?.text;
	if (typeof text !== 'string' || !text.trim()) return;
	const draft = props.draft || '';
	if (draft.trimEnd().endsWith(text)) { void focus(); return; }
	if (/openbear:\/\/ref\//i.test(text)) { ElMessage.warning('所选行包含其他引用，请直接复制需要的文字'); return; }
	emit('update:draft', `${draft}${draft && !draft.endsWith('\n') ? '\n' : ''}${text}\n`);
	void focus();
}
async function onAppAsk({detail}) {
	if (!detail?.doc || props.compact || composerShell.value?.inert) return;
	if (detail.conversationUuid && detail.conversationUuid !== props.conversationUuid) return;
	const generation = ++appAskGeneration;
	try {
		const fill = await selectionDraft(detail, requestApp);
		if (generation !== appAskGeneration || composerShell.value?.inert) return;
		// Even `submit` is a proposal. Only our existing user controls can send.
		emit('update:draft', fill(props.draft));
		void focus();
		if (!detail.edit && (detail.text || detail.mode === 'submit')) ElMessage.info('已带入输入框，核对后请手动发送');
	} catch (err) {
		if (generation !== appAskGeneration) return;
		ElMessage.warning(['invalid_selection', 'selection_expired'].includes(err.code)
			? referenceErrorText(err.code) : err.message || '带入聊天失败，请重新选择');
	}
}

onMounted(() => {
	window.addEventListener('openbear:app-ask', onAppAsk);
	phoneMedia = window.matchMedia?.("(max-width: 760px)") || null;
	updatePhone();
	phoneMedia?.addEventListener?.("change", updatePhone);
	mobileUsageMedia?.addEventListener?.('change', updateUsageLayout);
	const el = composerShell.value;
	if (!el) return;
	let lastHeight = 0;
	const notifyHeight = () => {
		const height = Math.ceil(el.getBoundingClientRect().height);
		if (height < lastHeight && phone.value) revealComposerCaret();
		lastHeight = height;
		emit("height-change", height);
		scheduleRunConfigPosition();
	};
	notifyHeight();
	if (typeof ResizeObserver !== "undefined") {
		composerResizeObserver = new ResizeObserver(notifyHeight);
		composerResizeObserver.observe(el);
	}
});

onBeforeUnmount(() => {
	cancelStopShapePress();
	appAskGeneration++;
	window.removeEventListener('openbear:app-ask', onAppAsk);
	phoneMedia?.removeEventListener?.("change", updatePhone);
	mobileUsageMedia?.removeEventListener?.('change', updateUsageLayout);
	composerResizeObserver?.disconnect();
	composerResizeObserver = null;
});

const STOP_BUTTON_SHAPE_KEY = 'openbear.console.stopButtonShape.v1';
function readStopButtonShape() {
	try { return userStorage(window.localStorage).getItem(STOP_BUTTON_SHAPE_KEY) === 'square' ? 'square' : 'circle'; }
	catch { return 'circle'; }
}
// Read before the first render; send and stop share the same persisted shape,
// including the idle frame before the conversation's running state is restored.
const stopButtonShape = ref(readStopButtonShape());
let stopShapePress = null;
let stopShapeTimer = null;
let suppressStopClick = false;
function toggleStopButtonShape() {
	stopButtonShape.value = stopButtonShape.value === 'circle' ? 'square' : 'circle';
	try { userStorage(window.localStorage).setItem(STOP_BUTTON_SHAPE_KEY, stopButtonShape.value); } catch { /* Private-mode storage can be unavailable. */ }
}
function cancelStopShapePress() {
	if (stopShapeTimer !== null) window.clearTimeout(stopShapeTimer);
	stopShapeTimer = null;
	stopShapePress = null;
}
function startStopShapePress(event) {
	// A secondary finger must not reset an already-consumed long press. Desktop
	// right-click still starts a fresh gesture before its contextmenu event.
	if (event.isPrimary === false || (event.button > 0 && !(event.pointerType === 'mouse' && event.button === 2))) return;
	cancelStopShapePress();
	suppressStopClick = false;
	if (event.pointerType !== 'touch' || event.button > 0) return;
	stopShapePress = {id: event.pointerId, x: event.clientX, y: event.clientY};
	stopShapeTimer = window.setTimeout(() => {
		stopShapeTimer = null;
		if (!stopShapePress || suppressStopClick) return;
		suppressStopClick = true;
		toggleStopButtonShape();
	}, 550);
}
function moveStopShapePress(event) {
	if (!stopShapePress || stopShapePress.id !== event.pointerId) return;
	if (Math.hypot(event.clientX - stopShapePress.x, event.clientY - stopShapePress.y) > 10) {
		suppressStopClick = true;
		cancelStopShapePress();
	}
}
function endStopShapePress(event) {
	if (stopShapePress && stopShapePress.id !== event.pointerId) return;
	cancelStopShapePress();
}
function stopButtonContextMenu() {
	// Some touch browsers dispatch contextmenu before or after our long-press
	// timer. Whichever arrives first owns the single toggle, never a stop.
	if (!suppressStopClick) toggleStopButtonShape();
	suppressStopClick = true;
	cancelStopShapePress();
}
function consumeShapeClick(event) {
	if (!suppressStopClick) return false;
	// Touch-generated clicks can have detail=0 and omit pointerType. A shape
	// gesture consumes that click too; real keyboard activation resets below.
	suppressStopClick = false;
	event.preventDefault();
	return true;
}
function clickStopButton(event) {
	if (!consumeShapeClick(event)) emit('stop');
}
function clickSendButton(event) {
	if (!consumeShapeClick(event) && props.canSend) emit('send');
}
function buttonShapeKeydown(event) {
	if (event.key !== 'Enter' && event.key !== ' ') return;
	cancelStopShapePress();
	suppressStopClick = false;
}
function cancelButtonShapeInteraction(event) {
	if (event && stopShapePress && event.pointerId !== stopShapePress.id) return;
	if (stopShapePress) suppressStopClick = true;
	cancelStopShapePress();
}
watch(() => [props.conversationUuid, props.running, Boolean(props.draft.trim()), props.canSend], () => cancelButtonShapeInteraction());

function focusInteraction(interactionId) {
	return Boolean(interactionSheet.value?.focusInteraction?.(interactionId));
}

function getReferenceOrder() { return composerTextarea.value?.getReferenceOrder?.() || []; }
defineExpose({focus, adjustHeight, openFilePicker, focusInteraction, getReferenceOrder,
	interactionBlockReason: () => interactionSheet.value?.interactionBlockReason(),
	releaseParkedInteraction: id => interactionSheet.value?.releaseParked(id),
});
</script>

<template>
	<footer ref="composerShell" class="composer-shell shrink-0" :class="{'is-compact': props.compact}">
		<div class="composer-content pointer-events-auto relative mx-auto">
			<div v-if="props.pendingSteering.length" class="steering-queue-card">
				<div class="steering-queue-title">
					<Timer/>
					待处理插话队列
				</div>
				<div class="steering-queue-hint">当前运行到轮次边界后，后端会取走这些内容并作为一条 user message 注入模型。</div>
				<div class="steering-queue-items">
					<div v-for="item in props.pendingSteering" :key="item.id" class="steering-queue-item"><ReferencePlainText :text="item.text" :references="item.references || []" :bundle-id="item.referenceBundleId || ''"/><div v-if="item.attachments?.length" class="steering-queue-attachments">附件：{{ item.attachments.join("、") }}</div></div>
				</div>
			</div>

			<PendingInteractionSheet
				ref="interactionSheet"
				:conversation-uuid="props.conversationUuid"
				:items="props.pendingConfirmations"
				:submitting="props.confirmationSubmitting"
				:errors="props.confirmationErrors"
				:phone="phone"
				:compact="props.compact"
				@answer="onAnswerConfirmation"
			/>

			<RunStatusLine v-if="props.running" :started-at="props.runStartedAt" :stats="props.runStats"/>

			<div class="composer-box">
				<input ref="fileInput" type="file" multiple class="hidden" @change="onAttachmentChange"/>
				<WorkItemsDock/>
				<div v-if="props.pendingAttachments.length" class="attachment-strip">
					<div v-for="item in props.pendingAttachments" :key="item.id" class="attachment-card group">
						<el-image v-if="attachmentPreviewUrl(item)" class="attachment-thumb"
						          :src="attachmentPreviewUrl(item)"
						          :alt="item.file.name"
						          fit="cover"
						          @click="openPendingImagePreview(item)"/>
						<div v-else class="attachment-file-tile">
							<Document class="file-preview-icon"/>
							<span>{{ item.file.name }}</span>
							<small>{{ fmtBytes(item.file.size) }}</small>
						</div>
						<div v-if="props.uploadProgress[item.id]" class="attachment-upload-state"
						     :class="`is-${props.uploadProgress[item.id].phase}`"
						     role="status" :aria-label="`${item.file.name}：${props.uploadProgress[item.id].phase === 'failed' ? '上传失败，附件已保留' : props.uploadProgress[item.id].phase === 'finalizing' ? '保存中' : props.uploadProgress[item.id].phase === 'complete' ? '上传完成，等待发送确认' : `上传 ${props.uploadProgress[item.id].percent}%`}`">
							<span>{{ props.uploadProgress[item.id].phase === 'failed' ? '失败 · 已保留' : props.uploadProgress[item.id].phase === 'finalizing' ? '保存中' : props.uploadProgress[item.id].phase === 'complete' ? '待确认' : `${props.uploadProgress[item.id].percent}%` }}</span>
							<div class="attachment-upload-track"><div :style="{width: `${props.uploadProgress[item.id].percent}%`}"/></div>
						</div>
						<el-tooltip content="移除附件" placement="top" :show-after="260">
							<button type="button" class="attachment-remove" :aria-label="`移除附件：${item.file.name}`"
							        @click.stop="emit('remove-attachment', item.id)">
								<Close/>
							</button>
						</el-tooltip>
					</div>
				</div>
				<ReferenceEditor
					ref="composerTextarea"
					:model-value="props.draft"
					:current-conversation="props.conversationUuid"
					:placeholder="props.compact ? '在这里输入消息' : desktopClient && props.conversationUuid.startsWith('local:') ? '输入消息…' : '继续对话…'"
					@update:model-value="emit('update:draft', $event)"
					@send="props.canSend && emit('send')"
					@keydown.capture="onComposerKeydownCapture"
					@focusout="onComposerFocusOut"
					@paste="onPaste"
				/>
				<div class="composer-toolbar">
					<div class="composer-actions relative flex min-w-0 flex-1 items-center gap-1.5">
						<ComposerToolsMenu v-if="phone" :items="toolItems" :conversation-uuid="props.conversationUuid" @select="onToolSelect">
							<template #trigger="{open}">
								<button type="button" class="tool-btn composer-tools-trigger" :class="{'tool-btn-active': open}" aria-label="功能" aria-haspopup="dialog" :aria-expanded="open">
									<PlusIcon :stroke-width="1.65"/>
									<span v-if="toolsMarked" class="persona-menu-mark composer-tools-mark" aria-hidden="true"></span>
								</button>
							</template>
						</ComposerToolsMenu>
						<template v-else>
							<el-tooltip :content="shortcut('新话题（Ctrl+N）')" placement="top" :show-after="260">
								<button type="button" class="tool-btn" :aria-label="shortcut('新话题（Ctrl+N）')" @click="emit('new-session')">
									<PlusIcon :stroke-width="1.65"/>
								</button>
							</el-tooltip>
							<el-tooltip content="上传图片或附件 · 图片/文本附件会随本轮发送" placement="top" :show-after="260">
								<button type="button" class="tool-btn tool-btn-accent" aria-label="上传图片或附件"
								        @click="openFilePicker">
									<PaperclipIcon :stroke-width="1.7"/>
								</button>
							</el-tooltip>
						</template>
						<ImageOneTurnMenu ref="imageMenu" :value="props.imageOneTurn" :saving="props.imageOneTurnSaving" :draft="String(props.conversationUuid || '').startsWith('local:')"
						                  :conversation-uuid="props.conversationUuid" @change="emit('update-image-one-turn', $event)">
							<template #trigger="{label, open, on}">
								<el-tooltip v-if="!phone" :content="label" placement="top" :show-after="260" :disabled="open">
									<button type="button" class="tool-btn image-one-turn-trigger" :class="{'tool-btn-active': open, 'is-on': on}" :aria-label="label" aria-haspopup="dialog" :aria-expanded="open">
										<ImageIcon :stroke-width="2"/>
										<span v-if="on" class="image-one-turn-mark" aria-hidden="true">1</span>
									</button>
								</el-tooltip>
							</template>
						</ImageOneTurnMenu>
						<ExtensionsMenu ref="extensionsMenu" :conversation-uuid="props.conversationUuid" :folder-id="props.folderId" :running="props.running">
							<template #trigger="{label, open}">
								<el-tooltip v-if="!phone" :content="label" placement="top" :show-after="260" :disabled="open">
									<button type="button" class="tool-btn" :class="{'tool-btn-active': open}" :aria-label="label" aria-haspopup="dialog" :aria-expanded="open"><Blocks :stroke-width="1.5"/></button>
								</el-tooltip>
							</template>
						</ExtensionsMenu>
						<PersonaMenu v-if="props.personaAvailable" ref="personaMenu" :value="props.promptTemplate" :locked="props.promptTemplateLocked" :missing="props.promptTemplateMissing" :saving="props.promptTemplateSaving"
						             :draft="String(props.conversationUuid || '').startsWith('local:')" :conversation-uuid="props.conversationUuid"
						             @change="emit('update-prompt-template', $event)">
							<template #trigger="{label, open, on, attention}">
								<el-tooltip v-if="!phone" :content="label" placement="top" :show-after="260" :disabled="open">
									<button type="button" class="tool-btn persona-menu-trigger" :class="{'tool-btn-active': open, 'is-on': on}" :aria-label="label" aria-haspopup="dialog" :aria-expanded="open">
										<UserRound :stroke-width="1.5"/>
										<span v-if="on || attention" class="persona-menu-mark" :class="{'is-attention': attention}" aria-hidden="true">{{ attention ? "!" : "" }}</span>
									</button>
								</el-tooltip>
							</template>
						</PersonaMenu>

						<el-tooltip v-if="!phone && props.contextStrategy === 'model_summary'" :content="props.compacting ? '正在压缩上下文…' : '手动压缩上下文'" placement="top" :show-after="260">
							<button type="button" class="tool-btn" aria-label="手动压缩上下文" :disabled="!props.canCompact || props.compacting" @click="emit('compact')"><ContextCompactionIcon :class="{'context-compacting-icon': props.compacting}" /></button>
						</el-tooltip>
						<template v-if="!phone && !props.compact">
							<el-tooltip v-if="hasDraft" :content="props.pendingAttachments.length ? '清空草稿和附件' : '清空草稿'" placement="top" :show-after="260">
								<button type="button" class="tool-btn composer-clear" aria-label="清空草稿" :disabled="props.running" @click="clearDraft">
									<Eraser/>
								</button>
							</el-tooltip>
							<!-- Keep the run controls in place when the first character is typed. -->
							<span v-else class="tool-btn invisible" aria-hidden="true"/>
						</template>
					</div>
					<div ref="composerStatus" class="composer-status">
						<div v-if="$slots['work-device']" ref="composerDevice" class="composer-device"><slot name="work-device"/></div>
						<button v-if="phone" type="button" class="status-chip run-config-chip" aria-label="运行配置" :aria-description="[`上下文压缩：${runConfigStrategyText}`, runConfigStatusLabel].filter(Boolean).join('，')"
						        :class="props.modelMenuOpen ? 'status-chip-active' : ''" @click="runConfigMobileVisible = !runConfigMobileVisible">
							<span class="run-config-chip-main">
								<span class="run-config-chip-model">{{ runConfigModelText }}</span>
								<span v-if="runConfigStatusLabel" class="run-config-chip-status" aria-hidden="true">
									<span v-if="runConfigThinkingBadge" class="run-config-status-thinking">{{ runConfigThinkingBadge }}</span>
									<span v-if="props.currentFast" class="run-config-status-fast"><ModelFeatureIcon name="zap"/></span>
								</span>
								<span v-if="runConfigMetaParts.length" class="run-config-chip-meta"><span v-for="part in runConfigMetaParts" :key="part.key" class="run-config-meta-part" :class="part.key === 'fast' ? 'run-config-meta-fast' : ''" :title="part.key === 'fast' ? 'Fast 模式' : undefined"><ModelFeatureIcon v-if="part.key === 'fast'" name="zap"/><template v-else><svg v-if="part.key === 'context'" class="run-config-context-ring" :class="runConfigContextRingClass" viewBox="0 0 24 24" aria-hidden="true"><circle class="run-config-context-ring-track" cx="12" cy="12" r="9"/><circle class="run-config-context-ring-fill" cx="12" cy="12" r="9" pathLength="100" :stroke-dasharray="`${contextPercentNumber} 100`"/></svg>{{ part.text }}</template></span></span>
							</span>
							<span v-if="props.contextStrategy === 'model_summary'" class="run-config-chip-strategy" :aria-label="`上下文压缩：${runConfigStrategyText}`">摘要压缩</span>
							<ArrowDown class="chip-caret"/>
						</button>
						<el-popover v-else ref="runConfigPopover" v-model:visible="runConfigDesktopVisible"
						            popper-class="composer-menu-popper run-config-menu-popper"
						            placement="top-end"
						            :popper-options="runConfigPopperOptions"
						            trigger="click"
						            :width="runConfigPopoverWidth"
						            :show-arrow="false"
						            :hide-after="0">
							<template #reference>
								<button type="button" class="status-chip run-config-chip" aria-label="运行配置" :aria-description="[`上下文压缩：${runConfigStrategyText}`, runConfigStatusLabel].filter(Boolean).join('，')"
								        :class="props.modelMenuOpen ? 'status-chip-active' : ''">
									<span class="run-config-chip-main">
										<span class="run-config-chip-model">{{ runConfigModelText }}</span>
										<span v-if="runConfigStatusLabel" class="run-config-chip-status" aria-hidden="true">
											<span v-if="runConfigThinkingBadge" class="run-config-status-thinking">{{ runConfigThinkingBadge }}</span>
											<span v-if="props.currentFast" class="run-config-status-fast"><ModelFeatureIcon name="zap"/></span>
										</span>
										<span v-if="runConfigMetaParts.length" class="run-config-chip-meta">
											<span v-for="part in runConfigMetaParts" :key="part.key" class="run-config-meta-part" :class="`run-config-meta-${part.key}`">
												<ModelFeatureIcon v-if="part.key === 'fast'" name="zap" title="Fast 模式"/>
												<template v-else-if="part.key === 'context'">
													<svg class="run-config-context-ring" :class="runConfigContextRingClass" viewBox="0 0 24 24" aria-hidden="true">
														<circle class="run-config-context-ring-track" cx="12" cy="12" r="9"/>
														<circle class="run-config-context-ring-fill" cx="12" cy="12" r="9" pathLength="100" :stroke-dasharray="`${contextPercentNumber} 100`"/>
													</svg>
													<span class="run-context-full">{{ part.text }}</span>
													<span class="run-context-short" :title="part.text">{{ props.contextPercentDisplay === '—' ? props.contextUsedDisplay : props.contextPercentDisplay }}</span>
												</template>
												<template v-else>{{ part.text }}</template>
											</span>
										</span>
									</span>
									<span v-if="props.contextStrategy === 'model_summary'" class="run-config-chip-strategy" :aria-label="`上下文压缩：${runConfigStrategyText}`">摘要压缩</span>
									<ArrowDown class="chip-caret"/>
								</button>
							</template>
							<div ref="runConfigContent" class="popover-menu-content run-config-popover">
								<RunConfigMenu
									:open="runConfigDesktopVisible"
									:models="props.allModels"
									:model-groups="props.modelGroups"
									:model-query="props.modelQuery"
									:current-model="props.currentModel"
									:current-model-info="props.currentModelInfo"
									:current-think-levels="props.currentThinkLevels"
									:effective-thinking="props.effectiveThinking"
									:supports-thinking="props.supportsThinking"
									:current-fast="props.currentFast"
									:fast-supported="props.fastSupported"
									:agent-model="props.agentModel"
									:agent-think-level="props.agentThinkLevel"
									:agent-fast-mode="props.agentFastMode"
									:agent-effective-model="props.agentEffectiveModel"
									:agent-effective-thinking="props.agentEffectiveThinking"
									:agent-effective-fast="props.agentEffectiveFast"
									:agent-think-levels="props.agentThinkLevels"
									:agent-supports-thinking="props.agentSupportsThinking"
									:agent-fast-supported="props.agentFastSupported"
									:agent-default-thinking-label="props.agentDefaultThinkingLabel"
									:running="props.running"
									:context-strategy="props.contextStrategy"
									:context-used-display="props.contextUsedDisplay"
									:strategy-saving="props.strategySaving"
									:stacked="props.compact"
									@update:model-query="emit('update:modelQuery', $event)"
									@select-model="emit('select-model', $event)"
									@select-thinking="emit('select-thinking', $event)"
									@toggle-fast-mode="emit('toggle-fast-mode')"
									@select-agent-model="emit('select-agent-model', $event)"
									@select-agent-thinking="emit('select-agent-thinking', $event)"
									@select-agent-fast="emit('select-agent-fast', $event)"
									@select-context-strategy="emit('select-context-strategy', $event)"
									@close="emit('close-menus')"
								/>
							</div>
						</el-popover>
						<el-drawer v-if="phone" v-model="runConfigMobileVisible" direction="btt" size="auto" append-to-body :with-header="false"
						           :class="['run-config-sheet', 'mobile-viewport-sheet', {'is-dragging': runSheetDragging}]" :style="runSheetStyle"
						           modal-class="run-config-overlay" aria-label="模型与运行配置" @closed="runSheetClosed">
							<div class="run-config-sheet-panel">
								<div class="run-config-sheet-grip-bar" @pointerdown="runSheetDragStart" @pointermove="runSheetDragMove" @pointerup="runSheetDragEnd" @pointercancel="runSheetDragCancel">
									<div class="run-config-sheet-grip" aria-hidden="true"></div>
								</div>
								<RunConfigMenu
									:open="runConfigMobileVisible"
									:models="props.allModels"
									:model-groups="props.modelGroups"
									:model-query="props.modelQuery"
									:current-model="props.currentModel"
									:current-model-info="props.currentModelInfo"
									:current-think-levels="props.currentThinkLevels"
									:effective-thinking="props.effectiveThinking"
									:supports-thinking="props.supportsThinking"
									:current-fast="props.currentFast"
									:fast-supported="props.fastSupported"
									:agent-model="props.agentModel"
									:agent-think-level="props.agentThinkLevel"
									:agent-fast-mode="props.agentFastMode"
									:agent-effective-model="props.agentEffectiveModel"
									:agent-effective-thinking="props.agentEffectiveThinking"
									:agent-effective-fast="props.agentEffectiveFast"
									:agent-think-levels="props.agentThinkLevels"
									:agent-supports-thinking="props.agentSupportsThinking"
									:agent-fast-supported="props.agentFastSupported"
									:agent-default-thinking-label="props.agentDefaultThinkingLabel"
									:running="props.running"
									:context-strategy="props.contextStrategy"
									:context-used-display="props.contextUsedDisplay"
									:strategy-saving="props.strategySaving"
									:stacked="true"
									:show-close="true"
									@update:model-query="emit('update:modelQuery', $event)"
									@select-model="emit('select-model', $event)"
									@select-thinking="emit('select-thinking', $event)"
									@toggle-fast-mode="emit('toggle-fast-mode')"
									@select-agent-model="emit('select-agent-model', $event)"
									@select-agent-thinking="emit('select-agent-thinking', $event)"
									@select-agent-fast="emit('select-agent-fast', $event)"
									@select-context-strategy="emit('select-context-strategy', $event)"
									@close="emit('close-menus')"
								/>
							</div>
						</el-drawer>
						<el-tooltip v-if="props.running && !props.draft.trim() && !props.pendingAttachments.length" content="停止生成（右键或长按切换按钮形状）" placement="top" :show-after="260">
							<button type="button" class="send-button stop-button" :class="{'is-round': stopButtonShape === 'circle'}" aria-label="停止生成" aria-description="右键单击或长按切换方形与圆形，偏好保存在当前设备" @click="clickStopButton" @contextmenu.prevent="stopButtonContextMenu" @pointerdown="startStopShapePress" @pointermove="moveStopShapePress" @pointerup="endStopShapePress" @pointercancel="cancelButtonShapeInteraction" @pointerleave="cancelButtonShapeInteraction" @keydown="buttonShapeKeydown">
								<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
									<rect x="5" y="5" width="14" height="14" rx="2"/>
								</svg>
							</button>
						</el-tooltip>
						<el-tooltip v-else placement="top-end" :show-after="260">
							<template #content>
								<span v-if="desktopClient">Enter 发送 · Shift+Enter 换行</span>
								<span v-else class="composer-hints">Enter 发送 · Ctrl/⌘+Enter 也可发送</span>
								<span v-if="!desktopClient" class="composer-touch-shortcut">Enter 换行 · Ctrl/⌘+Enter 发送</span>
							</template>
							<button type="button" class="send-button" :class="{'is-round': stopButtonShape === 'circle'}" aria-label="发送消息（桌面 Enter；触屏 Ctrl 或 Command 加 Enter）" aria-description="右键单击或长按切换方形与圆形，空输入也可切换；偏好保存在当前设备" :aria-disabled="!props.canSend"
							        @click="clickSendButton" @contextmenu.prevent="stopButtonContextMenu" @pointerdown="startStopShapePress" @pointermove="moveStopShapePress" @pointerup="endStopShapePress" @pointercancel="cancelButtonShapeInteraction" @pointerleave="cancelButtonShapeInteraction" @keydown="buttonShapeKeydown">
								<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20V4M5 11l7-7 7 7"/></svg>
							</button>
						</el-tooltip>
					</div>
				</div>
			</div>
			<div class="composer-usage-summary" aria-label="上下文与会话累计统计">
				<ContextUsageMeter v-if="phone" :usage="props.contextUsage" :context-window="props.contextWindowTokens" :threshold="props.contextThresholdTokens" :strategy="props.contextStrategy" :conversation-uuid="props.conversationUuid"/>
				<DesktopUsageBar v-if="desktopUsage && !props.compact" :conversation-uuid="props.conversationUuid"
				                 :parts="props.tokenParts" :tokens="props.tokensText" :tokens-detail="props.tokensDetail" :empty="emptyUsage"
				                 :compactions="props.contextUsage?.compactionCount || 0" :cache="props.cachePercentText"
				                 :duration="props.durationText" :duration-ms="props.durationMs" :cost="props.costText" :cost-usd="props.costUsd"/>
				<button v-else type="button" class="composer-totals" aria-haspopup="dialog" :aria-label="`查看会话累计用量：总 Tokens ${props.tokensText}；缓存命中率 ${props.cachePercentText}；总耗时 ${props.durationText}；总花费 ${props.costText}`" @click="emit('open-usage')">
					<span v-if="emptyUsage">暂无用量统计</span>
					<template v-else>
					<span class="composer-total" :title="props.tokensDetail">用量 <b>{{ props.tokensText }}<span class="usage-unit"> Tokens</span></b></span>
					<span class="composer-total usage-wide" title="完整输入，已含读缓存与写缓存">输入 <b>{{ fmtTokens(props.tokenParts.input) }}</b></span>
					<span class="composer-total usage-wide" title="输出 Tokens">输出 <b>{{ fmtTokens(props.tokenParts.output) }}</b></span>
					<span class="composer-total usage-cache" :title="`读取缓存 ${props.tokenParts.cache?.toLocaleString('en-US')} Tokens · 会话累计读缓存 Tokens / 累计完整输入 Tokens（含读缓存与写缓存）`">缓存 <b>{{ props.cachePercentText }}</b></span>
					<span class="composer-total usage-wide" title="当前会话累计完成的上下文压缩次数">压缩 <b>{{ props.contextUsage?.compactionCount || 0 }} 次</b></span>
					<span class="composer-total usage-time" :title="`总耗时 ${props.durationText}`">耗时 <b>{{ props.durationText }}</b></span>
					<span class="composer-total" :title="`总花费 ${props.costText}`">费用 <b>{{ props.costText }}</b></span>
					</template>
				</button>
			</div>
		</div>
	</footer>
</template>

<style scoped>
.context-compacting-icon { animation: context-compress-spin 1.5s linear infinite; }
@keyframes context-compress-spin { to { transform: rotate(360deg); } }

.composer-shell {
	pointer-events: none;
	background: var(--ob-chat-bg);
	padding-block: 8px;
	padding-right: var(--console-content-gutter, 1rem);
	padding-left: var(--console-content-gutter, 1rem);
}

.composer-content {
	width: min(100%, var(--console-content-max-width, 752px));
	container: composer / inline-size;
}

.composer-shell > div {
	pointer-events: auto;
}

.steering-queue-card {
	display: grid;
	gap: 0.55rem;
	margin-bottom: 0.75rem;
	border: 1px solid rgb(var(--ob-blue-rgb) / 0.22);
	border-radius: 1rem;
	background: linear-gradient(180deg, var(--ob-blue-soft), rgb(var(--ob-surface-rgb) / 0.96));
	box-shadow: 0 16px 40px rgb(var(--ob-blue-rgb) / 0.1);
	padding: 0.85rem;
}

.steering-queue-title {
	display: flex;
	align-items: center;
	gap: 0.45rem;
	font-size: 0.82rem;
	font-weight: 800;
	color: var(--ob-blue);
}

.steering-queue-title svg {
	width: 1rem;
	height: 1rem;
}

.steering-queue-hint {
	font-size: 0.73rem;
	line-height: 1.45;
	color: var(--ob-text-subtle);
}

.steering-queue-items {
	display: grid;
	grid-auto-rows: max-content;
	gap: 0.42rem;
	min-width: 0;
	max-height: min(32vh, 16rem);
	max-height: min(32dvh, 16rem);
	overflow-y: auto;
	overscroll-behavior: contain;
}

.steering-queue-item {
	min-width: 0;
	white-space: pre-wrap;
	overflow-wrap: anywhere;
	border: 1px solid rgb(var(--ob-blue-rgb) / 0.16);
	border-radius: 0.78rem;
	background: rgb(var(--ob-surface-rgb) / 0.82);
	padding: 0.55rem 0.65rem;
	font-size: 0.8rem;
	line-height: 1.45;
	color: var(--ob-text);
}

.steering-queue-attachments {
	margin-top: 0.25rem;
	color: var(--ob-text-subtle);
	font-size: 0.74rem;
}

.composer-box {
	position: relative;
	z-index: 40;
	border: 1px solid rgb(var(--ob-border-rgb) / .065);
	border-radius: 22px;
	background: var(--ob-chat-panel);
	padding: 12px 16px;
	box-shadow: 0 1px 3px rgb(var(--ob-shadow-rgb) / .045), 0 6px 20px -8px rgb(var(--ob-shadow-rgb) / .095);
	transition: border-color var(--ob-feedback) ease-out, box-shadow var(--ob-reveal) var(--ob-ease-out);
}
@media (hover: hover) {
	.composer-box:hover { border-color: rgb(var(--ob-border-rgb) / .13); }
}
.composer-box:focus-within {
	border-color: rgb(var(--ob-text-strong-rgb) / .27);
	box-shadow: 0 1px 3px rgb(var(--ob-shadow-rgb) / .04), 0 8px 26px -8px rgb(var(--ob-shadow-rgb) / .14);
}
@media (forced-colors: active) {
	.composer-box:focus-within { outline: 2px solid Highlight; }
}

.attachment-strip {
	display: flex;
	gap: 0.62rem;
	overflow-x: auto;
	padding: 0.2rem 0.25rem 0.45rem;
	scrollbar-width: thin;
}

.attachment-card {
	position: relative;
	flex: 0 0 auto;
	width: 82px;
	height: 82px;
	overflow: hidden;
	border: 1px solid var(--ob-border);
	border-radius: 18px;
	background: linear-gradient(180deg, var(--ob-surface), var(--ob-surface));
	box-shadow: var(--ob-shadow-panel);
}

.attachment-upload-state {
	position: absolute;
	inset: auto 0 0;
	padding: 0.18rem 0.3rem 0.24rem;
	background: rgb(var(--ob-text-strong-rgb) / 0.84);
	color: var(--ob-text-inverse);
	font-size: 0.66rem;
	font-weight: 700;
	text-align: center;
	pointer-events: none;
}
.attachment-upload-state.is-failed { background: rgb(var(--ob-danger-rgb) / 0.92); }
.attachment-upload-track { height: 3px; margin-top: 0.15rem; border-radius: 3px; background: rgb(255 255 255 / 0.35); }
.attachment-upload-track div { height: 100%; border-radius: inherit; background: currentColor; }
.attachment-upload-track div { transition: width var(--ob-feedback) linear; }
.attachment-upload-state.is-finalizing .attachment-upload-track div { opacity: 0.65; }

.attachment-thumb {
	display: block;
	width: 100%;
	height: 100%;
	cursor: zoom-in;
}

.attachment-thumb :deep(.el-image__inner) {
	width: 100%;
	height: 100%;
	object-fit: cover;
}

.attachment-file-tile {
	display: grid;
	height: 100%;
	place-items: center;
	padding: 0.45rem;
	text-align: center;
	color: var(--ob-text);
	font-size: 10px;
	line-height: 1.2;
}

.attachment-file-tile span {
	max-width: 100%;
	overflow: hidden;
	display: -webkit-box;
	-webkit-line-clamp: 2;
	-webkit-box-orient: vertical;
	word-break: break-all;
	font-weight: 700;
}

.attachment-file-tile small {
	color: var(--ob-text-muted);
}

.attachment-remove {
	position: absolute;
	top: 0.35rem;
	right: 0.35rem;
	display: grid;
	width: 1.35rem;
	height: 1.35rem;
	place-items: center;
	border: 0;
	border-radius: 999px;
	background: rgb(var(--ob-text-strong-rgb) / 0.76);
	color: var(--ob-text-inverse);
	cursor: pointer;
	opacity: 0;
	transform: scale(0.88);
	transition: opacity .16s ease, transform .16s ease, background .16s ease;
}

.attachment-card:hover .attachment-remove,
.attachment-remove:focus-visible {
	opacity: 1;
	transform: scale(1);
}

.attachment-remove:hover {
	background: rgb(var(--ob-danger-rgb) / 0.92);
}

.attachment-remove svg {
	width: 0.82rem;
	height: 0.82rem;
}

.file-preview-icon {
	width: 1.45rem;
	height: 1.45rem;
	color: var(--ob-text-subtle);
}

.composer-textarea {
	display: block;
	width: 100%;
	min-height: 3.4rem;
	max-height: 13.5rem;
	resize: none;
	overflow-y: auto;
	border: 0;
	outline: 0;
	background: transparent;
	padding: 0.45rem 0.75rem;
	color: var(--ob-text-strong);
	font-size: 14px;
	line-height: 1.65;
}

.composer-textarea::placeholder {
	color: var(--ob-placeholder);
}

.composer-toolbar {
	display: grid;
	grid-template-columns: max-content minmax(0, 1fr);
	align-items: center;
	gap: 0.6rem;
	padding: 8px 2px 0;
}

.tool-btn {
	display: grid;
	width: 2rem;
	height: 2rem;
	place-items: center;
	border: 0;
	border-radius: 999px;
	background: transparent;
	color: var(--ob-text-subtle);
	cursor: pointer;
}

.tool-btn svg {
	width: var(--ob-icon-toolbar);
	height: var(--ob-icon-toolbar);
	stroke-width: var(--ob-icon-stroke);
}

.tool-btn-accent {
	color: var(--ob-chat-subtle);
}

.tool-btn:hover, .tool-btn-active {
	background: var(--ob-hover);
	color: var(--ob-text-strong);
}

.tool-btn:disabled {
	opacity: .38;
	cursor: not-allowed;
}

.image-one-turn-trigger {
	position: relative;
}

.image-one-turn-trigger.is-on {
	color: var(--ob-text-strong);
}

.persona-menu-trigger {
	position: relative;
}

.persona-menu-trigger.is-on {
	color: var(--ob-text-strong);
}

/* The dot says this conversation renders a persona, not the default template. */
.persona-menu-mark {
	position: absolute;
	top: 5px;
	right: 5px;
	width: 6px;
	height: 6px;
	border-radius: 50%;
	background: var(--ob-text-strong);
	box-shadow: 0 0 0 1.5px var(--ob-chat-panel);
	pointer-events: none;
}

.persona-menu-mark.is-attention { display: grid; place-items: center; width: 11px; height: 11px; top: 2px; right: 2px; background: var(--ob-warning); color: var(--ob-surface); font-size: 9px; font-weight: 700; line-height: 1; }

/* The "1" says this conversation shows each image for one round only. */
.image-one-turn-mark {
	position: absolute;
	top: 3px;
	right: 2px;
	display: grid;
	min-width: 12px;
	height: 12px;
	place-items: center;
	padding: 0 2px;
	border-radius: 6px;
	background: var(--ob-text-strong);
	color: var(--ob-text-inverse);
	font-size: 8.5px;
	font-weight: 700;
	line-height: 1;
	font-variant-numeric: tabular-nums;
	box-shadow: 0 0 0 1.5px var(--ob-chat-panel);
	pointer-events: none;
}

.composer-status {
	display: flex;
	justify-content: flex-end;
	min-width: 0;
	align-items: center;
	gap: 0.35rem;
	container: run-controls / inline-size;
}

.composer-device {
	display: flex;
	align-items: center;
	flex: none;
	max-width: clamp(96px, 100cqw - 228px, 178px);
	gap: 6px;
}
.composer-device:not(:has(.work-device-trigger)) { display: none; }
.composer-device::after {
	content: '';
	flex: none;
	width: 1px;
	height: 14px;
	background: var(--ob-border-strong);
}

.status-chip {
	display: inline-flex;
	max-width: 11rem;
	height: 2rem;
	align-items: center;
	gap: 0.28rem;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	border: 0;
	border-radius: 999px;
	background: transparent;
	padding: 0 0.5rem;
	color: var(--ob-text);
	font-size: 12px;
}

.chip-icon {
	width: 0.9rem;
	height: 0.9rem;
	flex: 0 0 auto;
}

.run-config-chip {
	max-width: 100%;
	min-width: 0;
	flex: 0 1 auto;
	height: 1.78rem;
	gap: 0.34rem;
	background: transparent;
	padding: 0 0.34rem 0 0.48rem;
	color: var(--ob-text-subtle);
	font-size: var(--ob-size-caption);
}

.run-config-chip:hover,
.run-config-chip.status-chip-active {
	background: var(--ob-hover);
	color: var(--ob-text);
}

.run-config-chip-main {
	display: inline-flex;
	min-width: 0;
	align-items: center;
	gap: 0.28rem;
	overflow: hidden;
}

.run-config-chip-status {
	display: none;
	flex: 0 0 auto;
	align-items: center;
	color: var(--ob-text-muted);
	font-weight: 500;
	white-space: nowrap;
}

.run-config-chip-status > span {
	display: inline-flex;
	align-items: center;
}

/* Keep separators between active status items only. */
.run-config-chip-status::before,
.run-config-chip-status > span + span::before {
	content: "·";
	margin: 0 0.28rem;
	color: var(--ob-text-muted);
}
.run-config-chip-status::before { margin-left: 0; }

.run-config-chip-status .model-feature-icon {
	width: 1.15em;
	height: 1.15em;
}

.run-config-chip-model {
	max-width: 100%;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-weight: 500;
}

.run-config-chip-strategy {
	flex: 0 0 auto;
	white-space: nowrap;
	color: var(--ob-text-muted);
	font-weight: 500;
	font-variant-numeric: tabular-nums;
}

.run-config-chip-meta {
	flex: none;
	white-space: nowrap;
	color: var(--ob-text-muted);
	font-weight: 500;
}

.run-context-short, .composer-status[data-fit] .run-context-full { display: none; }
.composer-status[data-fit] .run-context-short { display: inline; }
.composer-status[data-fit="brief"] .run-config-chip-strategy,
.composer-status[data-fit="essential"] :is(.run-config-chip-status, .run-config-chip-strategy, .run-config-meta-thinking, .run-config-meta-fast),
.composer-status[data-fit="essential"] .run-config-chip-meta:not(:has(.run-config-meta-context)),
.composer-status[data-fit="essential"] .run-config-meta-context::before { display: none; }

.run-config-meta-part + .run-config-meta-part::before {
	content: " · ";
	color: var(--ob-text-muted);
}

/* Override Tailwind's block SVG reset so the ring stays beside the usage text. */
.run-config-context-ring { display: inline-block; width: 12px; height: 12px; margin-right: 5px; vertical-align: -2px; transform: rotate(-90deg); }
.run-config-context-ring-track, .run-config-context-ring-fill { fill: none; stroke: currentColor; stroke-width: 3; }
.run-config-context-ring-track { opacity: .22; }
.run-config-context-ring-fill { stroke-linecap: round; opacity: .85; transition: stroke-dasharray 250ms ease; }
.run-config-context-ring.is-unknown .run-config-context-ring-track { stroke-dasharray: 3 3; }
.run-config-context-ring.is-warning { color: var(--ob-warning); }
.run-config-context-ring.is-danger { color: var(--ob-danger); }
@media (prefers-reduced-motion: reduce) { .run-config-context-ring-fill { transition: none; } }

.run-config-meta-fast .model-feature-icon {
	width: 1.15em;
	height: 1.15em;
	vertical-align: -0.2em;
}

.run-config-chip-meta::before, .run-config-chip-strategy::before {
	content: "·";
	margin-right: 0.28rem;
	color: var(--ob-text-muted);
}

.chip-caret {
	width: 0.72rem;
	height: 0.72rem;
	flex: 0 0 auto;
	color: var(--ob-text-muted);
	transition: transform .14s ease, color .14s ease;
}

.run-config-chip.status-chip-active .chip-caret {
	transform: rotate(180deg);
	color: var(--ob-text-subtle);
}

.status-chip strong {
	color: var(--ob-text);
	font-weight: 600;
}

button.status-chip {
	cursor: pointer;
}

button.status-chip:hover, .status-chip-active {
	background: var(--ob-hover);
	color: var(--ob-text-strong);
}

/* Model picker shell (desktop popover & compact stacked mode). */
.popover-menu-content { overflow: hidden; border-radius: 14px; }
.run-config-popover {
	position: relative;
	display: flex;
	flex-direction: column;
	width: 100%;
	max-height: min(78vh, 540px);
	max-height: min(78dvh, 540px);
	overflow: hidden;
}
@media (max-height: 620px) {
	.run-config-popover {
		max-height: calc(100vh - 88px);
		max-height: calc(100dvh - 88px);
	}
}

.send-button {
	width: 36px;
	height: 36px;
	flex: 0 0 auto;
	display: grid;
	place-items: center;
	background: transparent;
	border: 0;
	border-radius: 8px;
	padding: 0;
	color: var(--ob-chat-button-text);
	line-height: 1;
	cursor: pointer;
	-webkit-touch-callout: none;
	user-select: none;
}

.send-button::before,
.send-button svg {
	grid-area: 1 / 1;
	pointer-events: none;
}

.send-button::before {
	content: "";
	width: 28px;
	height: 28px;
	border-radius: inherit;
	background: var(--ob-chat-button);
}

.send-button.is-round { border-radius: 50%; }
.send-button svg {
	width: 1rem;
	height: 1rem;
	position: relative;
}

.send-button:disabled,
.send-button[aria-disabled="true"] {
	opacity: .42;
	cursor: not-allowed;
}

@media (prefers-reduced-motion: no-preference) {
	.tool-btn, .run-config-chip, .send-button {
		transition: background-color var(--ob-feedback), color var(--ob-feedback), opacity var(--ob-feedback), scale var(--ob-press), border-radius var(--ob-reveal) var(--ob-ease-out);
	}
	.tool-btn:active:not(:disabled), .send-button:active:not([aria-disabled="true"]) { scale: .91; }
	.run-config-chip:active { scale: .982; }
	.send-button svg { transition: translate var(--ob-reveal) var(--ob-ease-out), scale var(--ob-reveal) var(--ob-ease-out); }
	.send-button[aria-disabled="true"] svg { translate: 0 1px; scale: .88; }
	@media (hover: hover) {
		.send-button:not(.stop-button):not([aria-disabled="true"]):hover svg { translate: 0 -1.5px; }
	}
	.attachment-card { animation: file-arrival var(--ob-reveal) var(--ob-ease-out); }
	@starting-style { .send-button svg { scale: .75; } }
}
@keyframes file-arrival { from { opacity: 0; transform: translateY(5px) scale(.97); } }

/* The page assistant's panel is narrow on any screen. */
.is-compact .composer-box { padding: 8px; border-radius: 15px; }
.composer-shell.is-compact { padding: .4rem .6rem .5rem; }
.is-compact .composer-toolbar { grid-template-columns: auto minmax(0, 1fr); gap: .25rem; }
.is-compact .composer-actions { gap: 0; }
.is-compact .composer-status { justify-content: flex-end; }
.is-compact .run-config-chip { max-width: 100%; }
.is-compact .run-config-chip-meta { display: none; }
.is-compact .run-config-chip-status { display: inline-flex; }

.composer-usage-summary { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 0 4px; padding-top: 4px; color: var(--ob-text-subtle); font-size: 12px; font-variant-numeric: tabular-nums; }
.composer-totals { display: flex; flex-wrap: wrap; justify-content: center; align-items: center; gap: 0 14px; min-height: 28px; max-width: 100%; padding: 0 4px; border-radius: 7px; line-height: 20px; color: inherit; cursor: pointer; }
.composer-totals:hover { color: var(--ob-chat-text); }
.composer-totals:focus-visible { outline: 2px solid var(--ob-focus); }
.composer-total { display: inline-flex; align-items: baseline; gap: 4px; white-space: nowrap; }
.composer-total b { color: var(--ob-chat-text); font-weight: 500; }
.composer-touch-shortcut { display: none; }
@media (min-width: 761px) {
	.is-compact .composer-usage-summary { display: none; }
	.composer-shell:not(.is-compact) :deep(.reference-editor-content) { min-height: 44px; padding: 4px; font-size: 15px; }
	.composer-shell:not(.is-compact) :deep(.reference-editor-placeholder) { padding: 4px; font-size: 15px; color: var(--ob-text-subtle); }
}
@container composer (max-width: 590px) {
	.composer-totals { gap: 0 8px; }
}
@media (min-width: 761px) {
	/* Installed desktop shells can still hide all metadata in a narrow pane. */
	.composer-shell:not(.is-compact) .run-config-chip-main > .run-config-chip-meta { display: inline; }
	@container composer (max-width: 646px) {
		.composer-actions { gap: 1px; }
		.composer-toolbar { gap: 6px; }
		.composer-status { gap: 3px; }
		.composer-device { gap: 3px; }
		.run-config-chip { padding-inline: 4px; gap: 3px; }
	}
	@container run-controls (max-width: 300px) {
		.run-config-chip .chip-caret { display: none; }
		.run-config-chip { padding-inline: 2px; }
		.run-config-chip-main { gap: 2px; }
	}
	@container run-controls (max-width: 292px) {
		.run-config-meta-context .run-config-context-ring { display: none; }
	}
	@container composer (max-width: 558px) {
		.composer-shell:not(.is-compact) .composer-box .composer-actions { gap: 0; }
		.composer-toolbar { padding-inline: 0; }
	}
	@container composer (max-width: 510px) {
		.composer-shell:not(.is-compact) .composer-box .composer-toolbar { grid-template-columns: minmax(0, 1fr); gap: 2px; }
	}
	@container composer (max-width: 539px) {
		.composer-shell:not(.is-compact) .composer-toolbar:has(.run-config-chip-strategy) { grid-template-columns: minmax(0, 1fr); gap: 2px; }
	}
}
@container composer (max-width: 650px) {
	.usage-unit { display: none; }
}
@container composer (max-width: 580px) {
	.usage-wide { display: none; }
}
@media (max-width: 760px), (hover: none) and (pointer: coarse) {
	.composer-touch-shortcut { display: inline; }
}
@media (max-width: 760px) {
	.composer-shell { padding: 8px 12px 2px; }
	.composer-box { padding: 10px 12px 8px; }
	.composer-usage-summary { display: flex; flex-wrap: wrap; padding-top: 1px; gap: 0 4px; font-size: var(--ob-size-caption); }
	.composer-totals { flex: 1 1 0; justify-content: space-around; min-width: 0; min-height: 32px; gap: 0 5px; padding: 0; container: totals / inline-size; }
	.composer-total { gap: 3px; }
	.usage-wide, .usage-unit { display: none; }
	/* Use the width left by the context meter, not the screen. */
	@container totals (max-width: 288px) {
		.usage-time { display: none; }
	}
	@container totals (max-width: 202px) {
		.usage-cache { display: none; }
	}
	.composer-status .run-config-chip-strategy { display: inline; font-size: 11px; }
	.composer-toolbar {
		display: flex;
		flex-wrap: nowrap;
		gap: 0;
		padding: 4px 0 0;
	}
	/* Move the complete controls (including their hit areas and feedback)
	   left, and give the reclaimed 12px to the model instead of just painting
	   translated icons. The 44px controls remain separate and reachable. */
	.composer-actions { flex: 0 0 auto; gap: 0; margin-left: -9px; }
	/* Tighten the icon pitch without shrinking the 44px touch height. The 3px
	   group offset difference keeps the first icon at its current position. */
	.composer-actions .tool-btn { width: 38px; }
	.image-one-turn-mark { top: 8px; right: 6px; }
	.persona-menu-mark { top: 10px; right: 10px; }
	.composer-tools-trigger { position: relative; }
	.composer-actions .tool-btn:hover, .composer-actions .tool-btn-active {
		background: radial-gradient(circle at center, var(--ob-hover) 0 16px, transparent 16.5px);
	}
	.composer-status {
		flex: 1 1 0;
		min-width: 0;
		justify-content: flex-end;
		flex-wrap: nowrap;
		gap: 0;
	}
	.composer-device { max-width: clamp(84px, 100cqw - 144px, 172px); gap: 4px; margin-right: 2px; }
	/* The hit area stays generous; the model is a quiet text link, not a pill.
	   Scope above the global dark .status-chip rule from interaction cards. */
	.composer-toolbar button.run-config-chip {
		flex: 0 1 auto;
		min-width: 0;
		max-width: 100%;
		appearance: none;
		border: 0;
		border-radius: 6px;
		background: transparent;
		box-shadow: none;
		padding-inline: .375rem;
	}
	.run-config-chip-model { font-weight: 500; }
	.run-config-chip-status { display: inline-flex; font-size: 11px; }
	/* Phone uses the text itself as the menu affordance; the caret space is
	   returned to the right-aligned model/status group. */
	.composer-toolbar button.run-config-chip .chip-caret { display: none; }
	.composer-clear:disabled { display: none; }
	.composer-toolbar button.run-config-chip:focus-visible { outline: 2px solid var(--bear-accent); outline-offset: -2px; }
	.run-config-chip-meta { display: none; }
	:deep(.reference-editor-content) { min-height: min(36px, calc(var(--mobile-viewport-height, 100dvh) * .22)); padding: 4px; }
	:deep(.reference-editor-placeholder) { padding: 4px; color: var(--ob-text-subtle); }
	/* The editor is width:100%, so a margin alone cannot clear the assistant. */
	body:has([data-assistant-root] .assistant-ball) .composer-shell:not(.is-compact) :deep(.reference-editor) { max-width: calc(100% - 42px); }
}

@media (max-width: 350px) {
	.composer-usage-summary { margin-inline: -5px; gap: 0; }
	.composer-totals { gap: 0 4px; }
}

@media (max-width: 760px), (hover: none) and (pointer: coarse) {
	.composer-hints { display: none; }
	/* In an exceptionally short landscape/keyboard viewport, keep every input
	   action reachable inside the composer rather than overflowing the page. */
	.composer-shell { max-height: 100%; overflow-y: auto; pointer-events: auto; }
	/* Larger hit areas, not larger glyphs or global control typography. */
	.tool-btn, .send-button {
		width: 44px;
		height: 44px;
		flex: 0 0 auto;
	}
	.run-config-chip { min-height: 44px; }
	@media (min-width: 761px) {
		@container composer (max-width: 634px) {
			.composer-shell:not(.is-compact) .composer-box .composer-toolbar { grid-template-columns: minmax(0, 1fr); gap: 2px; }
		}
	}
	.attachment-remove {
		top: 0;
		right: 0;
		width: 44px;
		height: 44px;
		opacity: 1;
		transform: none;
		/* Keep the small macOS remove badge inside its 44px tap target. */
		background: radial-gradient(circle, rgb(var(--ob-text-strong-rgb) / 0.8) 0 12px, transparent 13px);
	}
	:deep(.reference-editor-content) { max-height: min(13.5rem, calc(var(--mobile-viewport-height, 100dvh) * .28)); }
}
</style>

<style>
.run-config-menu-popper.el-popper {
	padding: 0;
	border: 1px solid var(--ob-border-strong);
	border-radius: 15px;
	background: var(--ob-surface);
	box-shadow: var(--ob-shadow-popover);
	overflow: hidden;
}
html.dark .run-config-menu-popper.el-popper {
	border-color: var(--ob-border-strong);
}
.run-config-sheet.el-drawer.btt {
	border-radius: 18px 18px 0 0;
	background: var(--ob-surface);
	transition: transform 280ms cubic-bezier(.22, .68, 0, 1);
	overflow: hidden;
}
html .run-config-sheet.mobile-viewport-sheet > .el-drawer__body {
	padding: 0;
	overflow: hidden;
	display: flex;
	flex-direction: column;
}
.run-config-sheet.is-dragging { transition: none; user-select: none; }
.run-config-overlay.el-drawer-fade-leave-active { transition: background-color 280ms linear; }
.run-config-overlay.el-drawer-fade-leave-from .run-config-sheet { transform: translateY(var(--rc-drag-y, 0px)); }
.run-config-overlay.el-drawer-fade-leave-active .run-config-sheet { pointer-events: none; }
.run-config-sheet-panel {
	display: flex;
	flex-direction: column;
	min-width: 0;
	min-height: 0;
	max-height: min(86vh, calc(var(--mobile-viewport-height, 100vh) - 24px - env(safe-area-inset-top, 0px)));
	max-height: min(86dvh, calc(var(--mobile-viewport-height, 100dvh) - 24px - env(safe-area-inset-top, 0px)));
	background: var(--ob-surface);
	overflow: hidden;
}
.run-config-sheet-grip-bar {
	display: flex;
	justify-content: center;
	padding: 8px 0 4px;
	background: var(--ob-surface-raised);
	touch-action: none;
	flex: 0 0 auto;
}
.run-config-sheet-grip {
	width: 34px;
	height: 4px;
	border-radius: 2px;
	background: var(--ob-border-strong);
}
/* OpenBear system dark theme */
html.dark .interaction-expired-notice,
html.dark .interaction-submit-error {
		border: 1px solid rgb(var(--ob-danger-rgb) / 0.52);
	}
html.dark .recommendation-badge {
		border: 1px solid var(--ob-border);
	}
html.dark .recommendation-reason {
		border-left: 2px solid rgb(var(--ob-blue-rgb) / 0.52);
	}
</style>
