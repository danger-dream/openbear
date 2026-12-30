<script setup>
import {computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch} from "vue";
import {
	Check,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	ChevronUp,
	ClipboardList,
	Clock3,
	Eye,
	EyeOff,
	FileText,
	Layers,
	ListChecks,
	LockKeyhole,
	MessageSquareText,
	RotateCcw,
	ShieldAlert,
	ShieldCheck,
	SquarePen,
	TextCursorInput,
	X,
} from "@lucide/vue";
import {useReloadBlocker} from '../../workspaceReload.js';
import RestartImpact from "./RestartImpact.vue";
import {interactionHeading, remainingTime} from "./interactionHeading.js";
import InteractionMarkdown from "./InteractionMarkdown.vue";
import GroupProposalCard from "./GroupProposalCard.vue";
import {
	buildQuestionnaireAnswer,
	clearQuestionChoice,
	createQuestionnaireDraft,
	ensureQuestionAnswer,
	hasLongQuestionnaireBody,
	isQuestionChoiceSelected,
	questionnaireProgress,
	toggleQuestionChoice,
	validateQuestionnaire,
} from "./questionnaireState.js";
import {
	buildInteractionAnswer,
	clearInteractionSelection,
	createInteractionDraft,
	hasSubmittedInteractionText,
	interactionExpiryLabel,
	interactionPrimaryActionLabel,
	interactionRejectActionLabel,
	isInteractionExpired,
	toggleInteractionOption,
	validateInteractionDraft,
} from "./userInteractionState.js";

const props = defineProps({
	conversationUuid: {type: String, default: ""},
	items: {type: Array, default: () => []},
	submitting: {type: Object, default: () => ({})},
	errors: {type: Object, default: () => ({})},
	phone: {type: Boolean, default: false},
	compact: {type: Boolean, default: false},
});

const emit = defineEmits(["answer"]);

const rootEl = ref(null);
const sheetEl = ref(null);
const bodyEl = ref(null);
const collapsed = ref(false);
const activeId = ref("");
const nowMs = ref(Date.now());
let clockTimer = null;

// Horizontal swipe-to-switch-step state for questionnaire body on touch screens.
const swipeOffsetX = ref(0);
const swipeAnimating = ref(false);
let swipeGesture = null;

// Per-interaction drafts and UI view state (survive collapse/expand and queue switching).
const interactionDrafts = reactive({});
const questionnaireDrafts = reactive({});
const localErrors = reactive({});
const questionnaireErrors = reactive({});
const uiStates = reactive({});
function edited(item) {
	const id = item.confirmationId;
	const changed = interactionDrafts[id] && JSON.stringify(interactionDrafts[id]) !== JSON.stringify(createInteractionDraft(item));
	const answered = Object.values(questionnaireDrafts[id]?.answers || {}).some(answer => answer.text || answer.selectedValues.length);
	return Boolean(changed || answered || uiStates[id]?.overallText);
}

// The form cache survives switching conversations. Keep only the identities
// of dirty inactive forms until their owner's next authoritative queue arrives.
const parked = new Map();
watch([() => props.conversationUuid, () => props.items], ([uuid, items], [previous, old]) => {
	if (uuid !== previous) {
		for (const item of old) if (edited(item)) parked.set(item.confirmationId, previous);
	}
	if (uuid === previous || items.length) {
		for (const [id, owner] of parked) if (owner === uuid) parked.delete(id);
	}
});
function releaseParked(id) { parked.delete(id); }
function interactionBlockReason() {
	if (props.items.some(isSubmitting)) return '交互回答正在提交，请等待提交结果。';
	if (props.items.some(edited)) return '还有未提交的交互回答，请先提交或清空回答。';
	return parked.size ? '其他会话还有未提交的交互回答，请先返回处理。' : '';
}
useReloadBlocker(interactionBlockReason);

// Desktop drag-resize height (px, null means CSS default).
const desktopMaxHeight = ref(null);

// Phone bottom-sheet drag state.
const sheetOffset = ref(0);
const sheetDragging = ref(false);
const sheetClosing = ref(false);
let sheetGesture = null;
let sheetCloseTimer = null;
let desktopResizeGesture = null;

const isPhoneSheet = computed(() => props.phone && !props.compact);

const activeIndex = computed(() => {
	if (!props.items.length) return -1;
	const idx = props.items.findIndex((item) => item?.confirmationId === activeId.value);
	return idx >= 0 ? idx : 0;
});

const activeItem = computed(() => (activeIndex.value >= 0 ? props.items[activeIndex.value] : null));
const action = computed(() => actionOf(activeItem.value));
const heading = computed(() => interactionHeading(activeItem.value || {}));
const humanTitle = computed(() => heading.value.title || kindLabelOf(activeItem.value));
const urgent = computed(() => toneOf(activeItem.value) === "danger" || heading.value.restart?.busy === true);
const ui = computed(() => ensureUiState(activeItem.value));
const draft = computed(() => ensureInteractionDraft(activeItem.value));
const questions = computed(() => questionsOf(activeItem.value));
const hasProposal = computed(() => action.value === "questionnaire" && hasLongQuestionnaireBody(activeItem.value?.body));
const overview = computed(() => ui.value.listView && !ui.value.proposalOpen);
const singleQuestion = computed(() => action.value === "questionnaire" && !overview.value && !ui.value.proposalOpen);
const progress = computed(() => qProgress(activeItem.value));
const proposalReturnLabel = computed(() => !ui.value.listView && !ui.value.questionIndex && !progress.value.answered ? "开始答题" : "返回答题");
const hasOverall = computed(() => Boolean(ui.value.overallText.trim()));
const hasNote = computed(() => hasSubmittedInteractionText(draft.value.text));
const kindIcon = computed(() => {
	if (toneOf(activeItem.value) === "danger" || activeItem.value?.sensitive) return ShieldAlert;
	if (action.value === "questionnaire" || action.value === "group_proposal") return ClipboardList;
	if (action.value === "select") return ListChecks;
	if (action.value === "prompt") return TextCursorInput;
	return ShieldCheck;
});

function actionOf(item) {
	return String(item?.action || "confirm").trim().toLowerCase();
}

function toneOf(item) {
	const raw = String(item?.type || item?.tone || "").trim().toLowerCase();
	if (raw === "danger" || raw === "warning" || raw === "success") return raw;
	if (item?.sensitive) return "warning";
	return "info";
}

function kindLabelOf(item) {
	const action = actionOf(item);
	const tone = toneOf(item);
	if (action === "group_proposal") return "小组方案";
	if (action === "questionnaire") return hasLongQuestionnaireBody(item?.body) ? "方案与问卷" : "需要决定";
	if (action === "select") return item?.requiresAuthorization ? "授权选择" : (item?.multiple ? "多项选择" : "单项选择");
	if (action === "prompt") return item?.sensitive ? "敏感输入" : "需要输入";
	if (tone === "danger") return "高风险确认";
	if (tone === "warning" || item?.requiresAuthorization) return "操作确认";
	return "请确认";
}

function optionLabel(option) {
	if (option && typeof option === "object") return String(option.label || option.text || option.value || "");
	return String(option || "");
}

function optionDescription(option) {
	return option && typeof option === "object" ? String(option.description || "") : "";
}

function questionId(question) {
	return String(question?.questionId ?? question?.id ?? "").trim();
}

function questionText(question, index) {
	return String(question?.prompt || question?.question || question?.title || question?.label || `问题 ${index + 1}`);
}

function questionsOf(item) {
	return Array.isArray(item?.questions) ? item.questions : [];
}

function optionValue(option) {
	if (option && typeof option === "object") return option.value ?? option.label ?? "";
	return option ?? "";
}

function ensureUiState(item) {
	const id = String(item?.confirmationId || "");
	if (id && uiStates[id]) return uiStates[id];
	const state = {
		questionIndex: 0,
		listView: false,
		proposalOpen: actionOf(item) === "questionnaire" && hasLongQuestionnaireBody(item?.body),
		answerScrollTop: 0,
		overallText: "",
		secretVisible: false,
	};
	if (!id) return state;
	uiStates[id] = state;
	return uiStates[id];
}

function ensureInteractionDraft(item) {
	const id = String(item?.confirmationId || "");
	if (!id) return createInteractionDraft(item);
	if (!interactionDrafts[id]) interactionDrafts[id] = createInteractionDraft(item);
	return interactionDrafts[id];
}

function ensureQuestionnaireDraft(item) {
	const id = String(item?.confirmationId || "");
	if (!id) return createQuestionnaireDraft(questionsOf(item));
	if (!questionnaireDrafts[id]) questionnaireDrafts[id] = createQuestionnaireDraft(questionsOf(item));
	return questionnaireDrafts[id];
}

function isExpired(item) {
	return isInteractionExpired(item, nowMs.value);
}

function isSubmitting(item) {
	return Boolean(props.submitting?.[item?.confirmationId]);
}

function isDisabled(item) {
	return Boolean(isSubmitting(item) || isExpired(item));
}

function expiryText(item) {
	return interactionExpiryLabel(item, nowMs.value);
}

function itemError(item) {
	const id = item?.confirmationId;
	return localErrors[id] || props.errors?.[id] || "";
}

function clearLocalError(item) {
	const id = item?.confirmationId;
	if (id && localErrors[id]) delete localErrors[id];
}

// Keep activeId valid and auto-open when fresh interactions arrive after an empty state.
// Drafts are deliberately kept across conversation switches so returning to a pending form restores unsent input.
watch(
	() => props.items.map((item) => item?.confirmationId).filter(Boolean),
	(nextIds, prevIds = []) => {
		const valid = new Set(nextIds);
		for (const map of [interactionDrafts, questionnaireDrafts, localErrors, questionnaireErrors, uiStates]) {
			const keys = Object.keys(map);
			if (keys.length > 60) {
				for (const key of keys) {
					if (!valid.has(key) && !parked.has(key) && Object.keys(map).length > 40) delete map[key];
				}
			}
		}
		if (!nextIds.length) {
			activeId.value = "";
			collapsed.value = false;
			sheetOffset.value = 0;
			sheetClosing.value = false;
			return;
		}
		if (!valid.has(activeId.value)) activeId.value = nextIds[0];
		if (!prevIds.length) collapsed.value = false;
	},
	{immediate: true},
);

// A software keyboard can shrink the scroll area after the browser's focus scroll.
watch([bodyEl, isPhoneSheet], ([body, phone], _, onCleanup) => {
	if (!body || !phone || typeof ResizeObserver === "undefined") return;
	const observer = new ResizeObserver(() => {
		const input = document.activeElement;
		if (body.contains(input) && input?.matches("textarea, input")) {
			input.scrollIntoView?.({block: "nearest", inline: "nearest"});
		}
	});
	observer.observe(body);
	onCleanup(() => observer.disconnect());
});

// Only take an idle desktop focus. Arriving while someone is editing the
// chat, following a notification, or reading a long proposal must not steal it.
function focusReply(scope = sheetEl.value) {
	if (!scope || props.phone || !window.matchMedia?.("(pointer: fine)").matches || !document.hasFocus()) return;
	if (activeItem.value?.sensitive || action.value === "group_proposal" || ui.value.proposalOpen || collapsed.value) return;
	const input = scope.querySelector(".pi-note-editor textarea:not(:disabled)");
	if (!input) return;
	const field = input.getBoundingClientRect();
	const body = bodyEl.value?.getBoundingClientRect();
	if (body && field.top >= body.top && field.bottom <= body.bottom) input.focus({preventScroll: true});
}

watch([bodyEl, () => ui.value.questionIndex, () => ui.value.proposalOpen], () => {
	if (document.activeElement === document.body) focusReply();
}, {flush: "post"});

function focusChoice(event) {
	if (event.detail && !props.phone) {
		const scope = event.currentTarget.closest(".pi-q-block") || bodyEl.value;
		nextTick(() => focusReply(scope));
	}
}

// Safari versions without field-sizing need the same one-row starting height.
function fitReply(el) {
	if (window.CSS?.supports?.("field-sizing", "content")) return;
	const top = el.scrollTop;
	el.style.height = "auto";
	el.style.height = `${el.scrollHeight}px`;
	el.scrollTop = top;
}
const vFitReply = {
	mounted: fitReply,
	updated(el, binding) {
		if (binding.value !== binding.oldValue) fitReply(el);
	},
};

// Keyboard Escape collapses the sheet so user can read transcript.
function onDocumentKeydown(event) {
	if (!props.items.length || collapsed.value || event.isComposing) return;
	if (event.target === sheetEl.value && !event.metaKey && !event.ctrlKey && !event.altKey && (event.key.length === 1 || event.key === "Process")) {
		focusReply();
	}
	if (event.key !== "Escape") return;
	const target = event.target;
	if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT") && target.closest?.("[data-interaction-id]")) {
		target.blur?.();
		return;
	}
	collapsePanel();
}

onMounted(() => {
	nowMs.value = Date.now();
	clockTimer = window.setInterval(() => {
		if (!document.hidden) nowMs.value = Date.now();
	}, 1000);
	document.addEventListener("keydown", onDocumentKeydown);
});

onBeforeUnmount(() => {
	if (clockTimer) window.clearInterval(clockTimer);
	if (sheetCloseTimer) window.clearTimeout(sheetCloseTimer);
	clockTimer = null;
	sheetCloseTimer = null;
	document.removeEventListener("keydown", onDocumentKeydown);
	endDesktopResize();
});

function collapsePanel() {
	if (collapsed.value) return;
	if (isPhoneSheet.value) {
		sheetClosing.value = true;
		sheetOffset.value = Math.max(sheetOffset.value, 16);
		if (sheetCloseTimer) window.clearTimeout(sheetCloseTimer);
		sheetCloseTimer = window.setTimeout(() => {
			sheetCloseTimer = null;
			sheetClosing.value = false;
			sheetOffset.value = 0;
			collapsed.value = true;
		}, 200);
	} else {
		collapsed.value = true;
	}
}

function expandPanel() {
	if (sheetCloseTimer) {
		window.clearTimeout(sheetCloseTimer);
		sheetCloseTimer = null;
	}
	sheetClosing.value = false;
	sheetOffset.value = 0;
	collapsed.value = false;
}

// ---------- Phone pull-down to collapse ----------
const phoneSheetStyle = computed(() => {
	if (!isPhoneSheet.value) return undefined;
	if (sheetClosing.value) {
		return {
			transform: "translateY(104%)",
			transition: "transform 200ms cubic-bezier(.22, .68, 0, 1)",
		};
	}
	if (sheetOffset.value > 0) {
		return {
			transform: `translateY(${sheetOffset.value}px)`,
			transition: sheetDragging.value ? "none" : "transform 220ms cubic-bezier(.22, .68, 0, 1)",
		};
	}
	return undefined;
});

const backdropStyle = computed(() => {
	if (!isPhoneSheet.value) return undefined;
	if (sheetClosing.value) return {opacity: 0, transition: "opacity 200ms ease"};
	if (sheetOffset.value > 0) {
		const ratio = Math.max(0.12, 1 - sheetOffset.value / 320);
		return {opacity: ratio, transition: sheetDragging.value ? "none" : "opacity 220ms ease"};
	}
	return undefined;
});

function onPhoneDragStart(event) {
	if (!isPhoneSheet.value || sheetClosing.value || event.button > 0) return;
	if (event.target?.closest?.("button, input, textarea, a")) return;
	const title = event.target?.closest?.(".pi-title");
	if (title && title.scrollHeight > title.clientHeight) return;
	sheetGesture = {
		id: event.pointerId,
		x: event.clientX,
		y: event.clientY,
		lastY: event.clientY,
		lastT: event.timeStamp,
		speed: 0,
	};
	event.currentTarget?.setPointerCapture?.(event.pointerId);
}

function onPhoneDragMove(event) {
	if (!sheetGesture || event.pointerId !== sheetGesture.id) return;
	const dx = event.clientX - sheetGesture.x;
	const dy = event.clientY - sheetGesture.y;
	if (!sheetDragging.value) {
		if (Math.hypot(dx, dy) < 4) return;
		if (dy < 0 || Math.abs(dx) > Math.abs(dy)) {
			onPhoneDragCancel();
			return;
		}
		sheetDragging.value = true;
	}
	sheetGesture.speed = (event.clientY - sheetGesture.lastY) / Math.max(1, event.timeStamp - sheetGesture.lastT);
	sheetGesture.lastY = event.clientY;
	sheetGesture.lastT = event.timeStamp;
	sheetOffset.value = Math.max(0, dy);
}

function onPhoneDragCancel() {
	sheetGesture = null;
	sheetDragging.value = false;
	sheetOffset.value = 0;
}

function onPhoneDragEnd(event) {
	if (!sheetGesture || (event && event.pointerId !== sheetGesture.id)) return;
	const shouldClose = sheetOffset.value >= 84 || (sheetOffset.value > 24 && sheetGesture.speed > 0.45);
	sheetGesture = null;
	sheetDragging.value = false;
	if (shouldClose) collapsePanel();
	else sheetOffset.value = 0;
}

// ---------- Desktop top-handle resize ----------
const desktopSheetStyle = computed(() => {
	if (isPhoneSheet.value || !desktopMaxHeight.value) return undefined;
	return {maxHeight: `${desktopMaxHeight.value}px`};
});

function onDesktopResizeStart(event) {
	if (isPhoneSheet.value || event.button > 0) return;
	const rect = sheetEl.value?.getBoundingClientRect?.();
	if (!rect) return;
	desktopResizeGesture = {startY: event.clientY, startH: rect.height};
	window.addEventListener("pointermove", onDesktopResizeMove);
	window.addEventListener("pointerup", endDesktopResize);
	window.addEventListener("pointercancel", endDesktopResize);
}

function onDesktopResizeMove(event) {
	if (!desktopResizeGesture) return;
	const dy = event.clientY - desktopResizeGesture.startY;
	const maxAllowed = Math.max(360, Math.floor((window.innerHeight || 800) * 0.78));
	desktopMaxHeight.value = Math.max(240, Math.min(maxAllowed, Math.round(desktopResizeGesture.startH - dy)));
}

function endDesktopResize() {
	if (!desktopResizeGesture) return;
	desktopResizeGesture = null;
	window.removeEventListener("pointermove", onDesktopResizeMove);
	window.removeEventListener("pointerup", endDesktopResize);
	window.removeEventListener("pointercancel", endDesktopResize);
}

// ---------- Dock summary ----------
const dockSummary = computed(() => {
	const item = activeItem.value;
	const expiry = expiryText(item);
	if (isExpired(item)) return "已过期，等待同步状态";
	if (action.value === "questionnaire") {
		return `已答 ${progress.value.answered}/${progress.value.total} 题${hasOverall.value ? " · 有总意见" : ""}`;
	}
	if (action.value === "group_proposal") return `小组提案待审批${expiry ? ` · ${expiry}` : ""}`;
	if (draft.value.selectedIndexes.length) return `已选 ${draft.value.selectedIndexes.length} 项${hasNote.value ? " · 有补充" : ""}`;
	if (hasNote.value || draft.value.value.trim()) return "草稿已保留";
	return `${kindLabelOf(item)}${expiry ? ` · ${expiry}` : ""}`;
});

// ---------- Questionnaire step navigation & horizontal swipe ----------
function answerRegion() {
	return singleQuestion.value ? bodyEl.value?.querySelector(".pi-question-copy") : bodyEl.value;
}

function scrollBody(top = 0) {
	nextTick(() => {
		const region = answerRegion();
		if (region) region.scrollTop = top;
	});
}

function showQuestion(index) {
	if (index < 0 || index >= questions.value.length) return;
	ui.value.listView = false;
	ui.value.proposalOpen = false;
	ui.value.questionIndex = index;
	scrollBody();
}

function toggleOverview() {
	ui.value.listView = !overview.value;
	ui.value.proposalOpen = false;
	scrollBody();
}

// Reading the proposal is a detour: return to the same question or overview.
function toggleProposal() {
	if (!ui.value.proposalOpen) ui.value.answerScrollTop = answerRegion()?.scrollTop || 0;
	ui.value.proposalOpen = !ui.value.proposalOpen;
	scrollBody(ui.value.proposalOpen ? 0 : ui.value.answerScrollTop);
}

function isInsideHorizontalScroller(target, boundary) {
	let node = target;
	while (node && node !== boundary && node !== document.body) {
		const tag = String(node.tagName || "").toLowerCase();
		if (tag === "textarea" || tag === "input" || tag === "select" || tag === "table" || tag === "pre") return true;
		if (node.scrollWidth > node.clientWidth + 2) {
			const ox = window.getComputedStyle?.(node)?.overflowX || "";
			if (ox === "auto" || ox === "scroll") return true;
		}
		node = node.parentElement;
	}
	return false;
}

const bodySwipeStyle = computed(() => {
	if (!swipeOffsetX.value) return undefined;
	return {
		transform: `translateX(${swipeOffsetX.value}px)`,
		transition: swipeAnimating.value ? "transform 180ms cubic-bezier(.22, .68, 0, 1)" : "none",
	};
});

function onBodyTouchStart(event) {
	if (action.value !== "questionnaire" || overview.value) return;
	if (questions.value.length <= 1 && !hasProposal.value) return;
	if (!event.touches || event.touches.length !== 1) return;
	if (isInsideHorizontalScroller(event.target, bodyEl.value)) return;
	const touch = event.touches[0];
	swipeAnimating.value = false;
	swipeGesture = {
		x: touch.clientX,
		y: touch.clientY,
		lastX: touch.clientX,
		lastT: event.timeStamp || Date.now(),
		velocity: 0,
		locked: null, // "x" | "y"
	};
}

function onBodyTouchMove(event) {
	if (!swipeGesture || !event.touches || event.touches.length !== 1) return;
	const touch = event.touches[0];
	const dx = touch.clientX - swipeGesture.x;
	const dy = touch.clientY - swipeGesture.y;
	if (!swipeGesture.locked) {
		if (Math.hypot(dx, dy) < 12) return;
		if (Math.abs(dx) > Math.abs(dy) * 1.35) {
			swipeGesture.locked = "x";
		} else {
			swipeGesture.locked = "y";
			swipeGesture = null;
			return;
		}
	}
	if (swipeGesture.locked !== "x") return;
	const now = event.timeStamp || Date.now();
	swipeGesture.velocity = (touch.clientX - swipeGesture.lastX) / Math.max(1, now - swipeGesture.lastT);
	swipeGesture.lastX = touch.clientX;
	swipeGesture.lastT = now;

	const atEdge = dx > 0
		? ui.value.proposalOpen || (ui.value.questionIndex === 0 && !hasProposal.value)
		: !ui.value.proposalOpen && ui.value.questionIndex === questions.value.length - 1;
	const damped = atEdge ? dx * 0.22 : Math.max(-72, Math.min(72, dx * 0.45));
	swipeOffsetX.value = Math.round(damped);
}

function resetBodySwipe() {
	swipeGesture = null;
	if (!swipeOffsetX.value) return;
	swipeAnimating.value = true;
	swipeOffsetX.value = 0;
}

function onBodyTouchEnd(event) {
	if (!swipeGesture) return;
	const gesture = swipeGesture;
	swipeGesture = null;
	if (gesture.locked !== "x") return;
	const touch = event.changedTouches?.[0];
	const dx = touch ? touch.clientX - gesture.x : gesture.lastX - gesture.x;
	const speed = Math.abs(gesture.velocity);
	const triggered = Math.abs(dx) >= 52 || (Math.abs(dx) >= 28 && speed >= 0.35);
	if (triggered && action.value === "questionnaire" && !overview.value) {
		if (ui.value.proposalOpen) {
			if (dx < 0) toggleProposal();
		} else if (dx > 0 && ui.value.questionIndex === 0 && hasProposal.value) {
			toggleProposal();
		} else {
			showQuestion(ui.value.questionIndex + (dx < 0 ? 1 : -1));
		}
	}
	swipeAnimating.value = true;
	swipeOffsetX.value = 0;
}

// ---------- Questionnaire helpers ----------
function qProgress(item) {
	return questionnaireProgress(questionsOf(item), ensureQuestionnaireDraft(item));
}

function qAnswer(item, question) {
	return ensureQuestionAnswer(ensureQuestionnaireDraft(item), question);
}

function qSelected(item, question, option) {
	return isQuestionChoiceSelected(ensureQuestionnaireDraft(item), question, option);
}

function qIsRecommended(question, option) {
	const rec = Array.isArray(question?.recommendation?.values) ? question.recommendation.values : [];
	const val = optionValue(option);
	return rec.some((entry) => Object.is(entry, val));
}

function qError(item, question) {
	return questionnaireErrors[item?.confirmationId]?.[questionId(question)] || "";
}

function clearQError(item, question) {
	const map = questionnaireErrors[item?.confirmationId];
	if (map) delete map[questionId(question)];
}

function onToggleQChoice(item, question, option) {
	if (isDisabled(item)) return;
	toggleQuestionChoice(ensureQuestionnaireDraft(item), question, optionValue(option));
	clearQError(item, question);
	clearLocalError(item);
}

function onClearQChoice(item, question) {
	if (isDisabled(item)) return;
	clearQuestionChoice(ensureQuestionnaireDraft(item), question);
}

function onQTextInput(item, question, value) {
	qAnswer(item, question).text = value;
	if (String(value || "").trim()) {
		clearQError(item, question);
		clearLocalError(item);
	}
}

function questionPlaceholder(item, question) {
	if (question.type !== "choice") return question.required ? "请输入你的回答…" : "填写补充要求，可留空";
	return qAnswer(item, question).selectedValues.length ? "补充或调整选择，文字优先" : "或直接写下你的回答…";
}

function jumpToMissingRequired(item) {
	const questions = questionsOf(item);
	const progress = qProgress(item);
	if (!progress.missingQuestionIds.length) return;
	const firstMissingId = progress.missingQuestionIds[0];
	const idx = questions.findIndex((q) => questionId(q) === firstMissingId);
	const ui = ensureUiState(item);
	if (idx >= 0 && !ui.listView) showQuestion(idx);
	const errors = validateQuestionnaire(questions, ensureQuestionnaireDraft(item));
	questionnaireErrors[item.confirmationId] = errors;
	nextTick(() => {
		const target = sheetEl.value?.querySelector?.('[data-question-error="true"]');
		if (ui.listView) target?.scrollIntoView?.({block: "nearest", behavior: "smooth"});
	});
}

function submitQuestionnaire(item, intent = "submit") {
	if (isDisabled(item)) return;
	const questions = questionsOf(item);
	const draft = ensureQuestionnaireDraft(item);
	const ui = ensureUiState(item);
	if (intent === "cancel") {
		clearLocalError(item);
		emit("answer", item, buildQuestionnaireAnswer(questions, draft, true));
		return;
	}
	if (intent === "feedback") {
		if (!ui.overallText.trim()) {
			localErrors[item.confirmationId] = "请先填写想反馈给模型的总意见。";
			return;
		}
		clearLocalError(item);
		emit("answer", item, buildQuestionnaireAnswer(questions, draft, false, {
			intent: "feedback",
			overallText: ui.overallText,
		}));
		return;
	}
	const errors = validateQuestionnaire(questions, draft);
	questionnaireErrors[item.confirmationId] = errors;
	if (Object.keys(errors).length) {
		jumpToMissingRequired(item);
		return;
	}
	clearLocalError(item);
	emit("answer", item, buildQuestionnaireAnswer(questions, draft, false, {
		overallText: ui.overallText,
	}));
}

// ---------- Select / Confirm / Prompt helpers ----------
function onToggleSelectOption(item, idx) {
	if (isDisabled(item)) return;
	toggleInteractionOption(item, ensureInteractionDraft(item), idx);
	clearLocalError(item);
}

function onClearSelectChoice(item) {
	if (isDisabled(item)) return;
	clearInteractionSelection(ensureInteractionDraft(item));
	clearLocalError(item);
}

function onSetInteractionText(item, value) {
	ensureInteractionDraft(item).text = value;
	if (String(value || "").trim() || ensureInteractionDraft(item).selectedIndexes.length) {
		clearLocalError(item);
	}
}

function onSetPromptValue(item, value) {
	ensureInteractionDraft(item).value = value;
	clearLocalError(item);
}

function isMultilineSensitivePrompt(item) {
	const value = ensureInteractionDraft(item).value || "";
	return value.includes("\n") || String(item?.defaultValue || "").includes("\n");
}

function answerSimpleInteraction(item, intent) {
	if (isDisabled(item)) return;
	const draft = ensureInteractionDraft(item);
	if (intent !== "cancel") {
		const error = validateInteractionDraft(item, draft, intent);
		if (error) {
			localErrors[item.confirmationId] = error;
			return;
		}
	}
	clearLocalError(item);
	emit("answer", item, buildInteractionAnswer(item, draft, intent));
}

function answerGroupProposal(item, payload) {
	if (isDisabled(item)) return;
	emit("answer", item, payload);
}

function primaryLabel(item) {
	if (heading.value.restart && hasNote.value && !isSubmitting(item)) return "按条件确认重启";
	return interactionPrimaryActionLabel(item, ensureInteractionDraft(item), isSubmitting(item));
}

function rejectLabel(item) {
	return interactionRejectActionLabel(ensureInteractionDraft(item));
}

function switchQueue(delta) {
	if (props.items.length <= 1) return;
	const nextIdx = (activeIndex.value + delta + props.items.length) % props.items.length;
	activeId.value = props.items[nextIdx]?.confirmationId || "";
}

function focusInteraction(interactionId) {
	const target = props.items.find((item) => item?.confirmationId === interactionId);
	if (!target || isExpired(target)) return false;
	activeId.value = interactionId;
	expandPanel();
	const findCard = () => {
		const scopes = [sheetEl.value, rootEl.value, typeof document !== "undefined" ? document : null].filter(Boolean);
		for (const scope of scopes) {
			if (scope.dataset?.interactionId === interactionId) return scope;
			const found = Array.from(scope.querySelectorAll?.("[data-interaction-id]") || [])
				.find((el) => el.dataset?.interactionId === interactionId);
			if (found) return found;
		}
		return null;
	};
	const card = findCard();
	if (card) {
		card.scrollIntoView?.({block: "nearest", inline: "nearest"});
		card.focus?.({preventScroll: true});
		return true;
	}
	nextTick(() => {
		const el = findCard();
		el?.scrollIntoView?.({block: "nearest", inline: "nearest"});
		el?.focus?.({preventScroll: true});
	});
	return true;
}

defineExpose({focusInteraction, collapsePanel, expandPanel, interactionBlockReason, releaseParked});
</script>

<template>
	<div v-if="activeItem" ref="rootEl" class="pi-root" :class="{'is-compact': props.compact}">
		<!-- Collapsed dock pill (both phone and desktop) -->
		<button v-if="collapsed" type="button" class="pi-dock-pill" :data-tone="toneOf(activeItem)" :data-kind="action" :data-urgent="urgent"
		        :data-interaction-id="activeItem.confirmationId" :aria-label="`展开待处理交互：${humanTitle}`"
		        @click="expandPanel">
			<component :is="kindIcon" class="pi-kind" :size="16" aria-hidden="true"/>
			<span v-if="props.items.length > 1" class="pi-queue-idx">{{ activeIndex + 1 }}/{{ props.items.length }}</span>
			<strong>{{ humanTitle }}</strong>
			<span class="pi-dock-sub">{{ dockSummary }}</span>
			<ChevronUp :size="16" aria-hidden="true"/>
		</button>

		<!-- Expanded sheet: teleported visual-viewport overlay on phone, docked floating card on desktop/compact -->
		<Teleport to="body" :disabled="!isPhoneSheet">
			<div v-if="!collapsed" :class="isPhoneSheet ? 'pi-phone-overlay' : 'pi-desktop-host'">
				<div v-if="isPhoneSheet" class="pi-backdrop" :style="backdropStyle"
				     aria-hidden="true" @click="collapsePanel"></div>

				<section ref="sheetEl" class="pi-sheet"
				         :class="{
				           'is-phone': isPhoneSheet,
				           'is-desktop': !isPhoneSheet,
				           'is-compact': props.compact,
				           'is-expired': isExpired(activeItem),
				           'is-low': !isPhoneSheet && desktopMaxHeight && desktopMaxHeight < 370,
				         }"
				         :style="isPhoneSheet ? phoneSheetStyle : desktopSheetStyle"
				         :aria-busy="isSubmitting(activeItem)"
				         :data-tone="toneOf(activeItem)" :data-kind="action" :data-urgent="urgent"
				         :data-interaction-id="activeItem.confirmationId"
				         :data-questionnaire-id="action === 'questionnaire' ? activeItem.confirmationId : undefined"
				         tabindex="-1"
				         role="region"
				         :aria-label="humanTitle">

				<!-- Handle bar: pull down on phone, resize height on desktop -->
				<div class="pi-handle-zone"
				     :title="isPhoneSheet ? '下滑收起查看对话' : '拖动调整面板高度'"
				     @pointerdown="isPhoneSheet ? onPhoneDragStart($event) : onDesktopResizeStart($event)"
				     @pointermove="isPhoneSheet ? onPhoneDragMove($event) : undefined"
				     @pointerup="isPhoneSheet ? onPhoneDragEnd($event) : undefined"
				     @pointercancel="isPhoneSheet ? onPhoneDragCancel() : undefined">
					<i class="pi-grip" aria-hidden="true"></i>
				</div>

				<!-- Header -->
				<header class="pi-head" :class="{'has-queue': props.items.length > 1}"
				        @pointerdown="isPhoneSheet ? onPhoneDragStart($event) : undefined"
				        @pointermove="isPhoneSheet ? onPhoneDragMove($event) : undefined"
				        @pointerup="isPhoneSheet ? onPhoneDragEnd($event) : undefined"
				        @pointercancel="isPhoneSheet ? onPhoneDragCancel() : undefined">
					<span class="pi-badge" aria-hidden="true"><component :is="kindIcon" :size="20"/></span>
					<span class="pi-kind">{{ kindLabelOf(activeItem) }}</span>
					<span v-if="expiryText(activeItem)" class="pi-timer" :class="{'is-expired': isExpired(activeItem)}"
					      :title="expiryText(activeItem)" :aria-label="expiryText(activeItem)">
						<Clock3 :size="14" aria-hidden="true"/>
						{{ remainingTime(activeItem, nowMs) || expiryText(activeItem) }}
					</span>
					<div class="pi-head-right">
						<div v-if="props.items.length > 1" class="pi-queue-nav" role="group" aria-label="切换待处理交互">
							<button type="button" class="pi-queue-btn" aria-label="上一条交互" @click="switchQueue(-1)">
								<ChevronLeft :size="14"/>
							</button>
							<span class="pi-queue-idx">{{ activeIndex + 1 }}/{{ props.items.length }}</span>
							<button type="button" class="pi-queue-btn" aria-label="下一条交互" @click="switchQueue(1)">
								<ChevronRight :size="14"/>
							</button>
						</div>
						<button type="button" class="pi-fold-btn" @click="collapsePanel" aria-label="收起并保留草稿" title="收起并保留草稿，查看对话">
							<ChevronDown :size="16" aria-hidden="true"/>
						</button>
					</div>
					<h3 class="pi-title" :title="humanTitle">{{ humanTitle }}</h3>
					<p v-if="heading.subtitle" class="pi-subtitle">{{ heading.subtitle }}</p>
				</header>

				<div v-if="isExpired(activeItem)" class="pi-expired-bar" role="status">
					此交互已过期，等待同步最新状态。
				</div>

				<div v-if="action === 'questionnaire' && (hasProposal || questions.length > 1)"
				     class="pi-step-bar" role="group" aria-label="问卷导航">
					<button v-if="hasProposal" type="button" class="pi-proposal-btn" :aria-pressed="ui.proposalOpen" @click="toggleProposal">
						<FileText :size="16" aria-hidden="true"/>
						{{ ui.proposalOpen ? proposalReturnLabel : '方案说明' }}
					</button>
					<button v-if="questions.length > 1" type="button" class="pi-mode-btn" :aria-pressed="overview" @click="toggleOverview">
						<Layers :size="16" aria-hidden="true"/>
						{{ overview ? '逐题' : '总览' }}
					</button>
					<div v-if="!ui.proposalOpen && !overview && questions.length > 1" class="pi-pages">
						<button type="button" aria-label="上一题" :disabled="!ui.questionIndex" @click="showQuestion(ui.questionIndex - 1)">
							<ChevronLeft :size="16" aria-hidden="true"/>
						</button>
						<span aria-live="polite">第 {{ ui.questionIndex + 1 }} 题，共 {{ questions.length }} 题</span>
						<button type="button" aria-label="下一题" :disabled="ui.questionIndex === questions.length - 1" @click="showQuestion(ui.questionIndex + 1)">
							<ChevronRight :size="16" aria-hidden="true"/>
						</button>
					</div>
					<span v-else class="pi-progress">已答 {{ progress.answered }} / {{ progress.total }}</span>
				</div>

				<div ref="bodyEl" class="pi-body" :class="{'is-step': singleQuestion, 'is-form': ['confirm', 'select', 'prompt'].includes(action)}" :key="activeItem.confirmationId" :style="bodySwipeStyle"
				     @touchstart.passive="onBodyTouchStart"
				     @touchmove.passive="onBodyTouchMove"
				     @touchend="onBodyTouchEnd"
				     @touchcancel="resetBodySwipe">
					<GroupProposalCard v-if="action === 'group_proposal'"
					                   :item="activeItem"
					                   :disabled="isDisabled(activeItem)"
					                   :submitting="isSubmitting(activeItem)"
					                   :error="itemError(activeItem)"
					                   @answer="answerGroupProposal(activeItem, $event)"/>

					<template v-else-if="action === 'questionnaire'">
						<InteractionMarkdown v-if="ui.proposalOpen" class="pi-markdown" :text="activeItem.body"/>
						<template v-else>
							<InteractionMarkdown v-if="heading.body && !hasProposal && overview"
							                     class="pi-short-body" :text="heading.body"/>
							<template v-for="(question, qIdx) in questions" :key="questionId(question) || qIdx">
								<section v-if="overview || ui.questionIndex === qIdx" class="pi-q-block"
								         :data-question-id="questionId(question)"
								         :data-question-error="qError(activeItem, question) ? 'true' : 'false'">
									<div class="pi-question-copy">
										<InteractionMarkdown v-if="!overview && !qIdx && heading.body && !hasProposal" class="pi-short-body" :text="heading.body"/>
										<div class="pi-q-head">
											<h4 class="pi-q-title">
												<button v-if="overview" type="button" class="pi-q-jump" :title="`单独查看第 ${qIdx + 1} 题`" @click="showQuestion(qIdx)">
													<span>{{ qIdx + 1 }}. {{ questionText(question, qIdx) }}</span>
													<ChevronRight :size="14" aria-hidden="true"/>
												</button>
												<template v-else>{{ questionText(question, qIdx) }}</template>
											</h4>
											<span class="pi-q-badge">{{ question.type === 'choice' ? (question.multiple ? '多选 · ' : '单选 · ') : '' }}{{ question.required ? '必填' : '选填' }}</span>
											<button v-if="question.type === 'choice'" type="button" class="pi-clear-link"
											        :disabled="isDisabled(activeItem) || !qAnswer(activeItem, question).selectedValues.length"
											        @click="onClearQChoice(activeItem, question)">清除选择</button>
										</div>
										<InteractionMarkdown v-if="question.description" class="pi-q-desc" :text="question.description"/>

										<template v-if="question.type === 'choice'">
											<button v-for="(option, optIdx) in question.options || []" :key="optIdx" type="button" class="pi-opt"
											        :aria-pressed="qSelected(activeItem, question, option)" :disabled="isDisabled(activeItem)"
											        @click="onToggleQChoice(activeItem, question, option); focusChoice($event)">
												<span class="pi-opt-num" :class="{'is-multiple': question.multiple}" aria-hidden="true">
													<Check v-if="qSelected(activeItem, question, option)" :size="13" :stroke-width="2.5"/>
													<template v-else>{{ optIdx + 1 }}</template>
												</span>
												<span class="pi-opt-copy">
													{{ optionLabel(option) }}<span v-if="qIsRecommended(question, option)" class="pi-rec">推荐</span>
													<span v-if="optionDescription(option)" class="pi-opt-desc">{{ optionDescription(option) }}</span>
												</span>
											</button>
											<div v-if="question.recommendation?.reason" class="pi-q-aux-row">
												<span class="pi-rec-reason">{{ question.recommendation.reason }}</span>
											</div>
										</template>
									</div>
									<label class="pi-note-editor">
										<SquarePen :size="16" aria-hidden="true"/>
										<textarea v-fit-reply="qAnswer(activeItem, question).text" :data-q-note-input="questionId(question)" :aria-label="questionText(question, qIdx)"
										          :aria-invalid="Boolean(qError(activeItem, question))" :value="qAnswer(activeItem, question).text"
										          :rows="question.type === 'choice' ? 1 : 3" :disabled="isDisabled(activeItem)"
										          :placeholder="questionPlaceholder(activeItem, question)"
										          @input="onQTextInput(activeItem, question, $event.target.value)"></textarea>
									</label>
									<p v-if="qError(activeItem, question)" class="pi-inline-error" role="alert">{{ qError(activeItem, question) }}</p>
								</section>
							</template>
						</template>
					</template>

					<template v-else>
						<div v-if="heading.body || heading.restart || action === 'select'" class="pi-form-copy">
							<template v-if="action === 'select'">
								<InteractionMarkdown v-if="heading.body" class="pi-markdown" :text="heading.body"/>
								<div class="pi-q-head">
									<span class="pi-q-badge">{{ activeItem.multiple ? '多选' : '单选' }}{{ activeItem.requiresAuthorization ? '' : ' · 也可直接写答案' }}</span>
									<button type="button" class="pi-clear-link" :disabled="isDisabled(activeItem) || !draft.selectedIndexes.length" @click="onClearSelectChoice(activeItem)">清除选择</button>
								</div>
								<button v-for="(option, idx) in activeItem.options || []" :key="idx" type="button" class="pi-opt"
								        :aria-pressed="draft.selectedIndexes.includes(idx)" :disabled="isDisabled(activeItem)"
								        @click="onToggleSelectOption(activeItem, idx); focusChoice($event)">
									<span class="pi-opt-num" :class="{'is-multiple': activeItem.multiple}" aria-hidden="true">
										<Check v-if="draft.selectedIndexes.includes(idx)" :size="13" :stroke-width="2.5"/>
										<template v-else>{{ idx + 1 }}</template>
									</span>
									<span class="pi-opt-copy">
										{{ optionLabel(option) }}
										<span v-if="optionDescription(option)" class="pi-opt-desc">{{ optionDescription(option) }}</span>
									</span>
								</button>
							</template>
							<RestartImpact v-else-if="heading.restart" :report="heading.restart" :reason="heading.body"/>
							<InteractionMarkdown v-else-if="heading.body" class="pi-markdown" :text="heading.body"/>
						</div>
						<template v-if="action === 'prompt'">
							<div v-if="activeItem.sensitive && !isMultilineSensitivePrompt(activeItem)" class="pi-note-editor pi-secret-row">
								<input :type="ui.secretVisible ? 'text' : 'password'" :value="draft.value"
								       :disabled="isDisabled(activeItem)" autocomplete="off" placeholder="输入敏感内容…"
								       :aria-label="activeItem.title || '敏感输入'" @input="onSetPromptValue(activeItem, $event.target.value)"/>
								<button type="button" class="pi-secret-eye" :aria-label="ui.secretVisible ? '隐藏内容' : '显示内容'"
								        @click="ui.secretVisible = !ui.secretVisible">
									<EyeOff v-if="ui.secretVisible" :size="16"/>
									<Eye v-else :size="16"/>
									{{ ui.secretVisible ? '隐藏' : '显示' }}
								</button>
							</div>
							<label v-else class="pi-note-editor">
								<SquarePen :size="16" aria-hidden="true"/>
								<textarea v-fit-reply="draft.value" :value="draft.value" rows="1" :disabled="isDisabled(activeItem)" :aria-label="activeItem.title || '输入回答'"
								          :placeholder="activeItem.sensitive ? '输入敏感内容…' : '请输入你的回答…'"
								          @input="onSetPromptValue(activeItem, $event.target.value)"></textarea>
							</label>
							<div v-if="activeItem.sensitive" class="pi-secret-shield pi-micro">
								<ShieldAlert :size="14" aria-hidden="true"/>
								<span>仅通过 Web 端原样提交给当前任务，不发往 Telegram，公开历史自动脱敏。</span>
							</div>
						</template>
						<template v-else>
							<div class="pi-note-editor">
								<label class="pi-write-slot">
									<SquarePen :size="15" aria-hidden="true"/>
									<textarea v-fit-reply="draft.text" data-interaction-note-input :value="draft.text" rows="1" :disabled="isDisabled(activeItem)"
									          :aria-label="action === 'select' ? '自定义回答或意见' : '补充执行条件、意见或拒绝原因'"
									          :placeholder="action === 'select' ? '补充或自填答案…' : '补充条件或意见…'"
									          @input="onSetInteractionText(activeItem, $event.target.value)"></textarea>
								</label>
								<button v-if="action === 'confirm' || !activeItem.requiresAuthorization || draft.selectedIndexes.length"
								        type="button" class="pi-feedback" :disabled="!hasNote || isDisabled(activeItem)"
								        title="只发送意见，不授权执行" @click="answerSimpleInteraction(activeItem, 'feedback')">
									<MessageSquareText :size="14" aria-hidden="true"/>仅提意见
								</button>
							</div>
							<p v-if="action === 'select'" class="pi-micro">
								<template v-if="activeItem.requiresAuthorization">
									{{ draft.selectedIndexes.length ? '确认即授权执行，仅提意见不会授权。' : '未选择时，文字只作为意见，不授权执行。' }}
								</template>
								<template v-else>文字说明优先于选项，也可以只发意见退回讨论。</template>
							</p>
							<p v-else class="pi-micro">
								<LockKeyhole :size="13" aria-hidden="true"/>
								<span><strong v-if="toneOf(activeItem) === 'danger'">高风险操作。</strong>只有确认才会授权{{ heading.restart ? '重启' : '执行' }}，拒绝或仅提意见都不会执行。</span>
							</p>
						</template>
					</template>

					<div v-if="itemError(activeItem) && action !== 'group_proposal'" class="pi-submit-error" role="alert">
						{{ itemError(activeItem) }}
					</div>
				</div>

				<div v-if="action === 'questionnaire'" :key="activeItem.confirmationId + '-overall'" class="pi-overall-box">
					<label class="pi-write-slot">
						<SquarePen :size="15" aria-hidden="true"/>
						<textarea v-fit-reply="ui.overallText" data-overall-reply-input aria-label="总意见" :value="ui.overallText" rows="1"
						          :disabled="isDisabled(activeItem)" placeholder="填写总意见…"
						          @input="ui.overallText = $event.target.value; clearLocalError(activeItem)"></textarea>
					</label>
					<button v-if="hasOverall" type="button" class="pi-clear-note" aria-label="清空总意见" title="清空总意见"
					        :disabled="isDisabled(activeItem)" @click="ui.overallText = ''; clearLocalError(activeItem)"><X :size="14"/></button>
					<button type="button" class="pi-feedback" :disabled="!hasOverall || isDisabled(activeItem)" title="只发送总意见，不提交各题答案"
					        @click="submitQuestionnaire(activeItem, 'feedback')"><MessageSquareText :size="14" aria-hidden="true"/>仅提意见</button>
				</div>

				<!-- GroupProposalCard owns its decisions. The sheet never infers an approval from prose. -->
				<footer v-if="action !== 'group_proposal'" class="pi-foot">
					<template v-if="action === 'questionnaire'">
						<div class="pi-foot-left">
							<button type="button" class="pi-btn is-ghost" :disabled="isDisabled(activeItem)" @click="submitQuestionnaire(activeItem, 'cancel')">
								{{ activeItem.cancelText || '暂不回答' }}
							</button>
						</div>
						<div class="pi-foot-right">
							<button v-if="ui.proposalOpen" type="button" class="pi-btn is-primary" @click="toggleProposal">
								{{ proposalReturnLabel }}
							</button>
							<button v-else-if="!overview && ui.questionIndex < questions.length - 1 && !(hasOverall && !progress.requiredMissing)"
							        type="button" class="pi-btn is-primary" @click="showQuestion(ui.questionIndex + 1)">
								下一题<ChevronRight :size="16" aria-hidden="true"/>
							</button>
							<button v-else-if="progress.requiredMissing" type="button" class="pi-btn is-secondary" :disabled="isDisabled(activeItem)"
							        @click="jumpToMissingRequired(activeItem)">还差 {{ progress.requiredMissing }} 项必填</button>
							<button v-else type="button" class="pi-btn is-primary" :disabled="isDisabled(activeItem)" :aria-busy="isSubmitting(activeItem)"
							        @click="submitQuestionnaire(activeItem, 'submit')">
								<Check :size="16" aria-hidden="true"/>
								{{ isSubmitting(activeItem) ? '提交中…' : (hasOverall ? '附带总说明提交' : '提交回答') }}
							</button>
						</div>
					</template>
					<template v-else>
						<div class="pi-foot-left">
							<button type="button" class="pi-btn is-ghost" :disabled="isDisabled(activeItem)" @click="answerSimpleInteraction(activeItem, 'cancel')">
								{{ activeItem.cancelText || (action === 'prompt' ? '取消' : '暂不回答') }}
							</button>
						</div>
						<div class="pi-foot-right">
							<button v-if="action === 'confirm'" type="button" class="pi-btn is-secondary" :disabled="isDisabled(activeItem)"
							        :title="rejectLabel(activeItem)" @click="answerSimpleInteraction(activeItem, 'reject')">
								{{ hasNote ? '拒绝并附说明' : '拒绝' }}
							</button>
							<button type="button" class="pi-btn" :class="action === 'confirm' && urgent ? 'is-danger' : 'is-primary'"
							        :disabled="isDisabled(activeItem)" :aria-busy="isSubmitting(activeItem)" @click="answerSimpleInteraction(activeItem, 'confirm')">
								<RotateCcw v-if="heading.restart" :size="16" aria-hidden="true"/>
								<Check v-else :size="16" aria-hidden="true"/>
								{{ primaryLabel(activeItem) }}
							</button>
						</div>
					</template>
				</footer>
				</section>
			</div>
		</Teleport>
	</div>
</template>

<style scoped>
@import "./userInteractionTokens.css";

.pi-root {
	margin-bottom: 0.72rem;
}

/* ---------- Collapsed dock pill ---------- */
.pi-dock-pill {
	touch-action: manipulation;
	display: flex;
	align-items: center;
	width: 100%;
	min-height: 46px;
	gap: 8px;
	padding: 10px 12px;
	border: 1px solid var(--ob-border-strong);
	border-radius: 14px;
	background: var(--pi-wash);
	border-color: var(--pi-line);
	box-shadow: var(--ob-shadow-panel);
	font-size: 12px;
	color: var(--ob-text-subtle);
	cursor: pointer;
}
.pi-dock-pill .pi-kind { color: var(--pi-accent); }
.pi-dock-pill strong,
.pi-dock-sub {
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}
.pi-dock-pill strong {
	color: var(--ob-text-strong);
	font-size: 13px;
	font-weight: 600;
}
.pi-dock-sub {
	max-width: 45%;
	margin-left: auto;
	flex-shrink: 0;
	color: var(--ob-text-muted);
}
.pi-dock-pill svg,
.pi-sheet svg {
	flex: none;
}

/* ---------- Phone visual-viewport overlay & backdrop ---------- */
.pi-phone-overlay {
	position: fixed;
	left: 0;
	right: 0;
	top: var(--mobile-viewport-top, 0px);
	height: var(--mobile-viewport-height, 100dvh);
	z-index: 2100;
	display: flex;
	flex-direction: column;
	justify-content: flex-end;
	overflow: hidden;
}
.pi-backdrop {
	position: absolute;
	inset: 0;
	z-index: 0;
	background: var(--ob-mask, rgb(0 0 0 / 0.36));
	transition: opacity 0.2s ease;
}

/* ---------- Main sheet container ---------- */
.pi-sheet {
	container: pi-sheet / inline-size;
	font-size: 14px;
	line-height: 1.6;
	overflow-wrap: anywhere;
	position: relative;
	display: flex;
	flex-direction: column;
	background: var(--ob-surface);
	color: var(--ob-text);
	overflow-y: auto;
	overflow-x: hidden;
	overscroll-behavior: contain;
	outline: none;
}
.pi-sheet:focus {
	outline: none;
}
.pi-sheet:focus-visible {
	box-shadow: inset 0 0 0 2px var(--pi-accent);
}
.pi-sheet.is-desktop {
	position: relative;
	border: 1px solid var(--pi-line);
	border-radius: 19px;
	box-shadow: var(--ob-shadow-popover);
	max-height: min(62dvh, 520px);
}
.pi-sheet.is-desktop.is-compact {
	border-radius: 13px;
	max-height: min(56dvh, 420px);
}
.pi-sheet.is-phone {
	position: relative;
	z-index: 1;
	width: 100%;
	border-radius: 15px 15px 0 0;
	border-top: 1px solid var(--pi-line);
	box-shadow: 0 -10px 36px rgb(var(--ob-shadow-rgb, 0 0 0) / 0.22), 0 -1px 4px rgb(var(--ob-shadow-rgb, 0 0 0) / 0.10);
	max-height: calc(100% - max(16px, env(safe-area-inset-top, 0px)) - 44px);
	will-change: transform;
	transition: transform 220ms cubic-bezier(.22, .68, 0, 1);
}
.pi-sheet.is-expired {
	opacity: 0.82;
}

/* ---------- Drag handle ---------- */
.pi-handle-zone {
	flex: none;
	display: flex;
	align-items: center;
	justify-content: center;
	height: 14px;
	background: var(--pi-wash);
	cursor: ns-resize;
	touch-action: none;
	user-select: none;
}
.pi-sheet.is-phone .pi-handle-zone {
	height: 20px;
	cursor: grab;
}
.pi-grip {
	width: 36px;
	height: 4px;
	border-radius: 99px;
	background: var(--ob-border-strong);
	transition: width 0.14s ease, background-color 0.14s ease;
}
.pi-handle-zone:hover .pi-grip {
	width: 48px;
	background: var(--ob-text-muted);
}

/* ---------- Panel controls ---------- */
:where(.pi-sheet) button {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	gap: 5px;
	min-width: 0;
	max-width: 100%;
	min-height: 32px;
	border: 0;
	border-radius: 8px;
	padding: 5px 9px;
	color: var(--ob-text-subtle);
	background: transparent;
	font-size: 13px;
	line-height: 1.4;
	cursor: pointer;
	touch-action: manipulation;
	transition: background-color 0.13s ease;
}
.pi-sheet button:disabled {
	opacity: 0.45;
	cursor: default;
}
.pi-dock-pill:focus-visible,
.pi-sheet button:focus-visible {
	outline: 2px solid var(--pi-accent);
	outline-offset: -2px;
}
.pi-sheet button[aria-pressed="true"] {
	background: var(--pi-tint);
	color: var(--pi-accent);
	border-color: var(--pi-line);
}
@media (hover: hover) {
	.pi-dock-pill:hover,
	.pi-sheet button:not(:disabled, [aria-pressed="true"], [aria-expanded="true"], .is-primary, .is-danger):hover {
		background: var(--ob-hover);
		color: var(--ob-text-strong);
	}
	.pi-btn:is(.is-primary, .is-danger):hover:not(:disabled) {
		opacity: 0.9;
	}
}

/* ---------- Header ---------- */
.pi-head {
	flex: none;
	display: grid;
	grid-template-columns: auto minmax(0, 1fr) auto auto;
	align-items: center;
	column-gap: 6px;
	padding: 2px 14px 12px 22px;
	border-bottom: 1px solid var(--pi-line);
	color: var(--pi-accent);
	background: var(--pi-wash);
	touch-action: none;
}
.pi-badge {
	grid-area: 1 / 1 / span 2;
	display: grid;
	place-items: center;
	width: 40px;
	aspect-ratio: 1;
	margin-right: 6px;
	border: 1px solid var(--pi-line);
	border-radius: 11px;
	background: var(--ob-surface);
}
.pi-head .pi-kind {
	font-size: var(--ob-size-caption);
	font-weight: var(--ob-weight-title);
	line-height: var(--ob-line-caption);
}
.pi-head-right, .pi-queue-nav, .pi-pages, .pi-timer {
	display: flex;
	align-items: center;
}
.pi-head-right { grid-column: 4; gap: 4px; color: var(--ob-text-subtle); }
.pi-sheet:not(.is-low) .pi-head :is(.pi-kind, .pi-timer, .pi-head-right) { margin-top: -8px; }
.pi-title {
	grid-column: 2 / -1;
	margin: 1px 0 0;
	max-height: 4.3em;
	overflow-y: auto;
	overflow-wrap: anywhere;
	text-wrap: balance;
	font-size: var(--ob-size-title);
	font-weight: var(--ob-weight-title);
	line-height: 1.4;
	color: var(--ob-text-strong);
}
.pi-subtitle {
	grid-column: 2 / -1;
	margin: 2px 0 0;
	font-size: var(--ob-size-control);
	line-height: var(--ob-line-control);
	color: var(--ob-text-subtle);
	text-wrap: pretty;
}
.pi-timer, .pi-progress, .pi-queue-idx, .pi-pages {
	font-size: 12px;
	font-variant-numeric: tabular-nums;
	white-space: nowrap;
}
.pi-timer {
	gap: 5px;
	border-radius: 20px;
	padding: 2px 8px;
	background: rgb(var(--ob-surface-rgb) / .7);
	color: var(--pi-accent);
}
.pi-micro strong, .pi-timer.is-expired { color: var(--ob-danger); }
.pi-queue-nav {
	border-left: 1px solid var(--ob-border);
	padding-left: 4px;
}
.pi-progress {
	color: var(--ob-text-muted);
}
.pi-fold-btn {
	width: 32px;
	padding: 0;
}
.pi-expired-bar {
	flex: none;
	padding: 6px 14px;
	background: var(--ob-danger-soft);
	color: var(--ob-danger);
	font-size: 12px;
}

/* ---------- Questionnaire navigation ---------- */
.pi-step-bar {
	flex: none;
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 4px;
	padding: 10px 15px 0;
	color: var(--ob-text-subtle);
}
.pi-step-bar button,
.pi-queue-btn {
	font-size: 12px;
	min-height: 28px;
}
.pi-queue-btn,
.pi-pages button {
	width: 28px;
	padding: 0;
}
.pi-progress,
.pi-pages {
	margin-left: auto;
}
.pi-progress {
	padding-right: 7px;
}

/* ---------- Reading and answers ---------- */
.pi-body {
	flex: 1 1 auto;
	min-height: 64px;
	padding: 16px 22px 14px;
	overflow: auto;
	overscroll-behavior: contain;
	scroll-padding: 12px;
	scrollbar-width: thin;
}
.pi-sheet.is-phone .pi-body {
	max-height: clamp(200px, 51dvh, 520px);
}
/* Keep the active reply in view; the overview still scrolls as one document. */
.pi-body.is-form, .pi-body.is-step, .is-step .pi-q-block {
	display: flex;
	flex-direction: column;
}
.is-step .pi-q-block { min-height: 0; }
.pi-form-copy, .is-step .pi-question-copy {
	min-height: 34px;
	overflow-y: auto;
	overscroll-behavior: contain;
	scrollbar-width: thin;
	scroll-padding-block: 5px;
}
.pi-body:is(.is-step, .is-form) :is(.pi-note-editor, .pi-micro, .pi-submit-error, .pi-inline-error) { flex: none; }
.pi-sheet.is-desktop[data-kind="questionnaire"]:not(.is-compact) .pi-head { padding-bottom: 9px; }
.pi-sheet.is-desktop .pi-body.is-step { padding-block: 8px 11px; }
.pi-sheet.is-desktop .pi-q-block .pi-opt { padding-block: 7px; min-height: 36px; }
.pi-sheet.is-desktop .pi-q-block .pi-opt + .pi-opt { margin-top: 5px; }
.pi-sheet.is-desktop .pi-q-aux-row { margin-top: 5px; }
.pi-sheet.is-desktop .pi-step-bar { padding-top: 6px; }
.pi-sheet.is-desktop .pi-q-head { margin-bottom: 6px; }
.pi-sheet.is-desktop .pi-q-block .pi-note-editor { margin-top: 9px; }
.pi-markdown {
	padding: 0;
	line-height: 1.8;
}
.pi-short-body,
.pi-q-desc {
	margin: 0 0 9px;
	color: var(--ob-text-subtle);
	font-size: 13px;
}
.pi-q-block + .pi-q-block {
	margin-top: 16px;
	padding-top: 16px;
	border-top: 1px solid var(--ob-border);
}
.pi-q-head {
	display: flex;
	align-items: baseline;
	gap: 7px;
	margin: 0 0 9px;
}
.pi-q-title {
	margin: 0;
	font-size: 14px;
	font-weight: 600;
	color: var(--ob-text-strong);
}
.pi-q-jump {
	padding: 0;
	text-align: left;
	color: inherit;
	font: inherit;
}
.pi-q-badge {
	flex: none;
	font-size: 12px;
	color: var(--ob-text-muted);
	white-space: nowrap;
}
.pi-markdown + .pi-q-head { margin-top: 9px; }
.pi-opt {
	display: flex;
	justify-content: flex-start;
	gap: 10px;
	width: 100%;
	min-height: 44px;
	padding: 10px 13px;
	border-radius: 12px;
	border: 1px solid var(--ob-border);
	text-align: left;
	white-space: normal;
	color: var(--ob-text);
	font-size: 14px;
	line-height: 1.5;
}
.pi-opt + .pi-opt { margin-top: 7px; }
.pi-opt-num {
	flex: none;
	display: grid;
	place-items: center;
	min-width: 19px;
	height: 19px;
	padding-inline: 2px;
	border: 1px solid var(--ob-border-strong);
	color: var(--ob-text-subtle);
	border-radius: 50%;
	font-size: var(--ob-size-caption);
	font-variant-numeric: tabular-nums;
}
.pi-opt-num.is-multiple { border-radius: 5px; }
.pi-opt[aria-pressed="true"] .pi-opt-num {
	background: var(--pi-accent);
	color: var(--ob-text-inverse);
	border-color: transparent;
}
.pi-opt-copy {
	flex: 1;
	min-width: 0;
}
.pi-rec {
	margin-left: 8px;
	padding: 1px 6px;
	border-radius: 5px;
	font-size: var(--ob-size-caption);
	vertical-align: 1px;
	background: var(--ob-success-soft);
	color: var(--ob-success);
	white-space: nowrap;
}
.pi-opt-desc {
	display: block;
	margin-top: 2px;
	font-size: 12px;
	color: var(--ob-text-subtle);
}
.pi-q-aux-row,
.pi-micro {
	display: flex;
	align-items: center;
	gap: 6px;
	margin: 8px 0 0;
	font-size: 12px;
	line-height: 1.65;
	color: var(--ob-text-subtle);
}
.pi-rec-reason {
	flex: 1;
	min-width: 0;
	white-space: pre-wrap;
}
.pi-clear-link {
	flex: none;
	margin-left: auto;
	min-height: 26px;
	padding: 2px 4px;
	font-size: 12px;
}

/* ---------- Reply fields ---------- */
.pi-note-editor, .pi-overall-box {
	display: flex;
	align-items: flex-end;
	gap: 7px;
	padding: 4px 5px 4px 11px;
	border-radius: 11px;
	border: 1px solid var(--ob-border-strong);
	background: var(--ob-surface);
}
.pi-note-editor:not(:first-child) { margin-top: 12px; }
.pi-write-slot, label.pi-note-editor {
	display: flex;
	flex: 1;
	min-width: 0;
	align-items: flex-start;
	gap: 8px;
	cursor: text;
}
.pi-note-editor svg, .pi-overall-box svg { flex: none; }
.pi-write-slot > svg, .pi-note-editor > svg { margin-top: 8px; color: var(--ob-text-muted); }
.pi-note-editor:focus-within, .pi-overall-box:focus-within {
	border-color: var(--pi-accent);
	box-shadow: 0 0 0 3px var(--pi-tint);
}
.pi-write-slot:focus-within > svg, .pi-note-editor:focus-within > svg { color: var(--pi-accent); }
.pi-note-editor textarea, .pi-note-editor input, .pi-overall-box textarea {
	box-sizing: border-box;
	flex: 1;
	min-width: 0;
	min-height: 32px;
	max-height: 120px;
	field-sizing: content;
	resize: none;
	border: 0;
	outline: none;
	padding: 5px 0;
	background: transparent;
	color: var(--ob-text-strong);
	font: inherit;
	line-height: 22px;
	caret-color: var(--pi-accent);
}
.pi-note-editor textarea[rows="3"] { min-height: 76px; }
.pi-note-editor ::placeholder, .pi-overall-box ::placeholder { color: var(--ob-placeholder); font-size: 14px; }
.pi-overall-box { flex: none; margin: 0 22px 12px; }
.pi-sheet .pi-feedback {
	flex: none;
	color: var(--pi-accent);
	background: var(--pi-tint);
	padding-inline: 9px;
	font-size: var(--ob-size-control);
	font-weight: 600;
}
.pi-sheet .pi-feedback:disabled {
	color: var(--ob-text-subtle);
	background: transparent;
	font-weight: 400;
	opacity: 1;
}
.pi-feedback:disabled::before {
	content: "";
	height: 16px;
	border-left: 1px solid var(--ob-border);
	margin: 0 6px 0 -12px;
}
.pi-sheet .pi-clear-note { flex: none; width: 28px; padding-inline: 0; }
.pi-secret-row { align-items: center; }
.pi-secret-eye { flex: none; font-size: 12px; }
.pi-micro { align-items: flex-start; }
.pi-micro svg { margin-top: 3px; }
.pi-secret-shield svg { color: var(--ob-warning); }
.pi-inline-error,
.pi-submit-error {
	margin: 6px 6px 0;
	color: var(--ob-danger);
	font-size: 12px;
}

/* ---------- Footer ---------- */
.pi-foot,
.pi-foot-left,
.pi-foot-right {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 4px;
}
.pi-foot {
	flex: none;
	padding: 12px 22px 14px;
	border-top: 1px solid var(--ob-border);
	background: var(--pi-footer);
}
.pi-foot-right {
	margin-left: auto;
	justify-content: flex-end;
	gap: 7px;
}
.pi-btn { min-height: 36px; font-weight: 600; }
.pi-btn.is-ghost { padding-inline: 2px; font-weight: 400; }
.pi-btn.is-secondary {
	background: var(--ob-surface);
	border-radius: 22px;
	padding-inline: 13px;
	color: var(--ob-text-strong);
	box-shadow: inset 0 0 0 1px var(--ob-border-strong);
}
.pi-btn.is-primary,
.pi-btn.is-danger {
	border-radius: 22px;
	padding-inline: 17px;
	background: var(--pi-button);
	color: var(--pi-button-ink);
	font-weight: 600;
}
.pi-btn.is-danger {
	background: var(--ob-danger);
	color: var(--ob-text-inverse);
}

.pi-sheet[data-kind="confirm"] .pi-foot-right .is-secondary { min-width: 107px; }
.pi-sheet[data-kind="confirm"] .pi-foot-right .pi-btn:last-child { min-width: 158px; }
.pi-sheet.is-compact .pi-badge { width: 34px; }
.pi-sheet.is-compact .pi-title { font-size: 16px; }
.pi-sheet.is-compact .pi-head { padding-bottom: 10px; }

/* A short, manually resized panel still needs a readable action and reply. */
.pi-sheet.is-low .pi-badge { width: 28px; border-radius: 8px; }
.pi-sheet.is-low .pi-badge svg { width: 16px; height: 16px; }
.pi-sheet.is-low { --pi-stat-gap: 6px; --pi-stat-pad: 6px; }
.pi-sheet.is-low .pi-head { padding-block: 0 6px; }
.pi-sheet.is-low .pi-title { font-size: 16px; max-height: 2.8em; }
.pi-sheet.is-low .pi-subtitle { margin-top: 1px; }
.pi-sheet.is-low .pi-body { padding-block: 7px; }
.pi-sheet.is-low .pi-foot { padding-block: 7px; }
.pi-sheet.is-low .pi-note-editor:not(:first-child) { margin-top: 7px; }
.pi-sheet.is-low textarea { min-height: 32px; max-height: 54px; }
.pi-sheet.is-low .pi-overall-box { margin-bottom: 6px; }
@container pi-sheet (min-width: 540px) {
	.pi-sheet.is-low .pi-head { grid-template-columns: auto auto minmax(0, 1fr) auto auto; }
	.pi-sheet.is-low .pi-head-right { grid-column: 5; }
	.pi-sheet.is-low .pi-badge { grid-row: 1; }
	.pi-sheet.is-low .pi-title { grid-area: 1 / 3; margin: 0 6px; }
	.pi-sheet.is-low .pi-timer { grid-column: 4; }
}

/* ---------- Phone and narrow desktop panels ---------- */
@container pi-sheet (max-width: 540px) {
	.pi-head { padding: 0 7px 10px 14px; column-gap: 4px; }
	.pi-badge { width: 36px; margin-right: 5px; border-radius: 10px; }
	.pi-title { font-size: var(--ob-size-section); }
	.pi-title, .pi-subtitle { padding-right: 7px; }
	.pi-timer { font-size: var(--ob-size-caption); padding: 2px 6px; }
	.pi-head.has-queue .pi-timer svg { display: none; }
	.pi-step-bar {
		padding: 5px 7px 2px;
		gap: 1px;
	}
	.pi-mode-btn,
	.pi-proposal-btn {
		padding-inline: 6px;
	}
	.pi-fold-btn {
		width: 36px;
	}
	.pi-queue-btn,
	.pi-pages button {
		width: 30px;
	}
	.pi-body {
		padding: 14px;
	}
	.pi-q-head {
		margin: 1px 0 8px;
	flex-wrap: wrap;
	gap: 3px 6px;
	}
	.pi-opt {
		padding: 9px 10px;
		min-height: 44px;
		gap: 7px;
		font-size: var(--ob-size-body);
	}
	.pi-note-editor, .pi-overall-box { padding-left: 9px; gap: 4px; }
	.pi-write-slot { gap: 6px; }
	.pi-sheet .pi-feedback { padding-inline: 7px; }
	.pi-overall-box { margin: 0 14px 11px; }
	.pi-foot { padding: 11px 14px; gap: 3px; }
	.pi-sheet[data-kind="confirm"] .pi-foot-right .is-secondary { min-width: 101px; }
	.pi-sheet[data-kind="confirm"] .pi-foot-right .pi-btn:last-child { min-width: 143px; }
	.pi-foot-right {
		gap: 4px;
	}
	.pi-foot-right .pi-btn {
		font-size: var(--ob-size-control);
		padding-inline: 11px;
	}
}
@container pi-sheet (max-width: 355px) {
	.pi-mode-btn svg, .pi-proposal-btn svg, .pi-sheet .pi-feedback svg { display: none; }
	.pi-sheet[data-kind="confirm"] .pi-foot-right .is-secondary { min-width: 90px; }
	.pi-sheet[data-kind="confirm"] .pi-foot-right .pi-btn:last-child { min-width: 120px; }
	.pi-foot-right .pi-btn { padding-inline: 7px; font-size: 12px; }
	.pi-head.has-queue .pi-badge { width: 30px; margin-right: 2px; }
	.pi-foot { padding-inline: 10px; }
}
@media (max-width: 760px), (hover: none) and (pointer: coarse) {
	.pi-note-editor textarea,
	.pi-note-editor input,
	.pi-overall-box textarea {
		font-size: 16px;
		line-height: 24px;
		min-height: 34px;
	}
	.pi-btn { min-height: 40px; }
	.pi-feedback,
	.pi-queue-btn,
	.pi-fold-btn,
	.pi-secret-eye,
	.pi-step-bar button,
	.pi-overall-box button {
		min-height: 36px;
	}
	.pi-q-aux-row button {
		min-height: 32px;
	}
}
.pi-sheet.is-phone .pi-foot {
	padding-bottom: max(12px, env(safe-area-inset-bottom, 0px));
}
html[data-openbear-keyboard] .pi-sheet.is-phone {
	max-height: calc(100% - env(safe-area-inset-top, 0px));
}
html[data-openbear-keyboard] .pi-sheet.is-phone .pi-foot {
	padding-bottom: 8px;
}
html[data-openbear-keyboard] .pi-sheet.is-phone .pi-badge { width: 32px; }
html[data-openbear-keyboard] .pi-sheet.is-phone .pi-subtitle { margin-top: 2px; font-size: 12px; }
html[data-openbear-keyboard] .pi-sheet.is-phone .pi-body:is(.is-form, .is-step) { padding-block: 8px; }
html[data-openbear-keyboard] .pi-sheet.is-phone .pi-note-editor textarea { max-height: 82px; }
html[data-openbear-keyboard] .pi-sheet.is-phone .pi-title { font-size: 15px; max-height: 2.8em; }
html[data-openbear-keyboard] .pi-sheet.is-phone .pi-head { padding-bottom: 8px; }
html[data-openbear-keyboard] .pi-sheet.is-phone .pi-overall-box textarea { max-height: 58px; }
</style>
