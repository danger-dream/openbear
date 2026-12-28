<script setup>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { userStorage } from "../../sessionBoundary.js";
import { fmtTokens, modelDefaultThinking, modelLabel, modelShortLabel } from "./display.js";
import ModelFamilyIcon from "./ModelFamilyIcon.vue";
import {
	buildLogicalCatalog,
	canonicalModelId,
	compactThinkingLabel,
	filterLogicalCatalog,
	formatContextSummary,
	formatInputModalities,
	formatMaxTokens,
	isUltraThinkingLevel,
	modelIdPart,
	modelProviderPart,
	rolloverTriggerForModel,
	sliderThinkingLabel,
} from "./modelPickerCatalog.js";

const FAVORITES_STORAGE_KEY = "openbear.console.favoriteModels.v1";
const PREFERRED_CHANNELS_KEY = "openbear.console.preferredModelChannels.v1";

const props = defineProps({
	open: { type: Boolean, default: false },
	models: { type: Array, default: () => [] },
	modelGroups: { type: Array, default: () => [] },
	modelQuery: { type: String, default: "" },
	currentModel: { type: String, default: "" },
	currentModelInfo: { type: Object, default: null },
	currentThinkLevels: { type: Array, default: () => [] },
	effectiveThinking: { type: String, default: "off" },
	supportsThinking: { type: Boolean, default: false },
	currentFast: { type: Boolean, default: false },
	fastSupported: { type: Boolean, default: false },
	agentModel: { type: String, default: "" },
	agentThinkLevel: { type: String, default: "" },
	agentFastMode: { default: null },
	agentEffectiveModel: { type: String, default: "" },
	agentEffectiveThinking: { type: String, default: "off" },
	agentEffectiveFast: { type: Boolean, default: false },
	agentThinkLevels: { type: Array, default: () => [] },
	agentSupportsThinking: { type: Boolean, default: false },
	agentFastSupported: { type: Boolean, default: false },
	agentDefaultThinkingLabel: { type: String, default: "模型默认" },
	running: { type: Boolean, default: false },
	contextStrategy: { type: String, default: "sliding_window" },
	contextUsedDisplay: { type: String, default: "待实测" },
	strategySaving: { type: Boolean, default: false },
	stacked: { type: Boolean, default: false },
	showClose: { type: Boolean, default: false },
});

const emit = defineEmits([
	"update:modelQuery",
	"select-model",
	"select-thinking",
	"toggle-fast-mode",
	"select-agent-model",
	"select-agent-thinking",
	"select-agent-fast",
	"select-context-strategy",
	"close",
]);

function readJsonStorage(key, fallback) {
	if (typeof window === "undefined") return fallback;
	try {
		const raw = userStorage(window.localStorage).getItem(key);
		if (!raw) return fallback;
		return JSON.parse(raw);
	} catch {
		return fallback;
	}
}

function writeJsonStorage(key, value) {
	if (typeof window === "undefined") return;
	try {
		userStorage(window.localStorage).setItem(key, JSON.stringify(value));
	} catch {
		// Private-mode or full localStorage can reject writes; in-memory state stays usable.
	}
}

const activeTab = ref("main"); // main | agent
const activeFamily = ref("__all__"); // __fav__ | __all__ | family.id
const searchInputRef = ref(null);
const sliderRef = ref(null);
const dragging = ref(false);
const dragPreviewLevel = ref(null);
const optimisticThinking = ref(null);
let optimisticTimer = 0;

function clearOptimisticThinking() {
	if (optimisticTimer && typeof window !== "undefined") window.clearTimeout(optimisticTimer);
	optimisticTimer = 0;
	optimisticThinking.value = null;
}

function setOptimisticThinking(level) {
	clearOptimisticThinking();
	optimisticThinking.value = level;
	if (typeof window !== "undefined") {
		optimisticTimer = window.setTimeout(() => {
			optimisticTimer = 0;
			optimisticThinking.value = null;
		}, 1500);
	}
}

const favoriteCids = ref(new Set(
	Array.isArray(readJsonStorage(FAVORITES_STORAGE_KEY, []))
		? readJsonStorage(FAVORITES_STORAGE_KEY, []).map((v) => String(v || "").toLowerCase()).filter(Boolean)
		: [],
));

const preferredChannels = ref(
	(() => {
		const stored = readJsonStorage(PREFERRED_CHANNELS_KEY, {});
		return stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
	})(),
);

watch(() => props.open, (isOpen) => {
	if (isOpen) {
		activeTab.value = "main";
		dragPreviewLevel.value = null;
		dragging.value = false;
		clearOptimisticThinking();
	}
});

watch(() => [activeTab.value, props.currentModel, props.agentModel, props.effectiveThinking, props.agentThinkLevel], () => {
	clearOptimisticThinking();
});

const isAgentTab = computed(() => activeTab.value === "agent");

const rawModelList = computed(() => {
	if (Array.isArray(props.models) && props.models.length) return props.models;
	const list = [];
	for (const group of props.modelGroups || []) {
		for (const item of group?.models || []) {
			if (!item) continue;
			list.push(item.provider ? item : { ...item, provider: group.provider });
		}
	}
	return list;
});

const catalog = computed(() => buildLogicalCatalog(rawModelList.value));

watch(() => catalog.value.activeFamilies, (families) => {
	if (activeFamily.value === "__all__" || activeFamily.value === "__fav__") return;
	if (!families.some((f) => f.id === activeFamily.value)) activeFamily.value = "__all__";
});

const filteredCatalog = computed(() => filterLogicalCatalog(catalog.value, {
	family: activeFamily.value,
	query: props.modelQuery,
	favorites: favoriteCids.value,
}));

const favoriteCount = computed(() => catalog.value.logicalModels.filter((g) => favoriteCids.value.has(g.cid)).length);

const mainModelObj = computed(() => {
	return catalog.value.byKey.get(props.currentModel)
		|| props.currentModelInfo
		|| (props.currentModel ? { key: props.currentModel, label: props.currentModel } : null);
});

const effectiveModelObj = computed(() => {
	if (isAgentTab.value) {
		if (props.agentModel) {
			return catalog.value.byKey.get(props.agentModel) || { key: props.agentModel, label: props.agentModel };
		}
		if (props.agentEffectiveModel) {
			return catalog.value.byKey.get(props.agentEffectiveModel) || mainModelObj.value;
		}
		return mainModelObj.value;
	}
	return mainModelObj.value;
});

const selectedLogicalCid = computed(() => {
	if (isAgentTab.value && !props.agentModel) return "";
	return effectiveModelObj.value ? canonicalModelId(effectiveModelObj.value) : "";
});

const effectiveLogicalGroup = computed(() => {
	const model = effectiveModelObj.value;
	if (!model) return null;
	const cid = canonicalModelId(model);
	return catalog.value.byCid.get(cid) || {
		cid,
		name: modelLabel(model),
		family: "other",
		channels: [model],
	};
});

const availableChannels = computed(() => effectiveLogicalGroup.value?.channels || []);

const mainShortName = computed(() => (mainModelObj.value ? modelShortLabel(mainModelObj.value) : "模型"));

const topbarHintText = computed(() => {
	if (props.running) {
		return isAgentTab.value ? "变更用于新启动的 Agent" : "主模型将在下一轮运行生效";
	}
	const model = effectiveModelObj.value;
	if (!model) return "";
	const provider = modelProviderPart(model);
	const id = modelIdPart(model);
	if (isAgentTab.value) {
		return props.agentModel
			? `已指定 · ${provider} / ${modelLabel(model)}`
			: `跟随主会话 · ${modelLabel(model)}`;
	}
	return provider && id ? `${provider} / ${id}` : model.key || "";
});

const menuSupportsThinking = computed(() => (isAgentTab.value ? props.agentSupportsThinking : props.supportsThinking));
const menuRawThinkLevels = computed(() => {
	const list = isAgentTab.value ? props.agentThinkLevels : props.currentThinkLevels;
	return Array.isArray(list) ? list.filter(Boolean) : [];
});

const sliderSteps = computed(() => {
	if (!menuSupportsThinking.value || !menuRawThinkLevels.value.length) return [];
	return isAgentTab.value ? ["", ...menuRawThinkLevels.value] : [...menuRawThinkLevels.value];
});

const activeThinkingValue = computed(() => {
	if (dragPreviewLevel.value !== null && sliderSteps.value.includes(dragPreviewLevel.value)) {
		return dragPreviewLevel.value;
	}
	if (optimisticThinking.value !== null && sliderSteps.value.includes(optimisticThinking.value)) {
		return optimisticThinking.value;
	}
	if (!sliderSteps.value.length) return "";
	if (isAgentTab.value) {
		return sliderSteps.value.includes(props.agentThinkLevel) ? props.agentThinkLevel : "";
	}
	if (sliderSteps.value.includes(props.effectiveThinking)) return props.effectiveThinking;
	const def = modelDefaultThinking(effectiveModelObj.value);
	if (def && sliderSteps.value.includes(def)) return def;
	return sliderSteps.value[0];
});

const activeSliderIndex = computed(() => {
	if (!sliderSteps.value.length) return 0;
	return Math.max(0, sliderSteps.value.indexOf(activeThinkingValue.value));
});

const sliderIsFixed = computed(() => sliderSteps.value.length === 1);
const sliderIsUltra = computed(() => isUltraThinkingLevel(activeThinkingValue.value, sliderSteps.value));
const sliderIsZero = computed(() => !sliderSteps.value.length || (sliderSteps.value.length > 1 && activeSliderIndex.value === 0));

const defaultThinkingTarget = computed(() => {
	if (!sliderSteps.value.length) return "";
	if (isAgentTab.value) return "";
	const def = modelDefaultThinking(effectiveModelObj.value);
	return def && sliderSteps.value.includes(def) ? def : sliderSteps.value[0];
});

const canResetThinking = computed(() => sliderSteps.value.length > 0 && activeThinkingValue.value !== defaultThinkingTarget.value);

const sliderTitle = computed(() => {
	if (!sliderSteps.value.length) return "思考未声明";
	return sliderThinkingLabel(activeThinkingValue.value);
});

const sliderTitleClass = computed(() => {
	if (!sliderSteps.value.length) return "is-muted";
	if (sliderIsUltra.value) return "is-ultra";
	if (sliderIsFixed.value || activeSliderIndex.value > 0 || (isAgentTab.value && activeThinkingValue.value === "")) return "is-blue";
	return "";
});

const sliderSubText = computed(() => {
	if (!sliderSteps.value.length) return "按模型默认方式响应";
	const model = effectiveModelObj.value;
	const name = model ? modelLabel(model) : "模型";
	if (sliderIsFixed.value) return `${name} · 仅支持此档位`;
	if (sliderIsUltra.value) return "深度推理 · 耗时与消耗更高";
	if (isAgentTab.value && activeThinkingValue.value === "") {
		return `同步主会话（${compactThinkingLabel(props.agentEffectiveThinking)}）`;
	}
	if (activeSliderIndex.value === 0) return `${name} · 响应更快`;
	const def = modelDefaultThinking(model);
	if (def && activeThinkingValue.value === def) return `${name} · 模型默认`;
	return `${name} · ${modelProviderPart(model)}`;
});

const sliderRatio = computed(() => {
	if (sliderSteps.value.length <= 1) return 0;
	return activeSliderIndex.value / (sliderSteps.value.length - 1);
});

const sliderThumbStyle = computed(() => ({
	left: sliderSteps.value.length > 1
		? `calc(var(--slider-pad) + (100% - var(--slider-pad) * 2) * ${sliderRatio.value})`
		: "50%",
}));

const sliderFillStyle = computed(() => ({
	width: sliderIsFixed.value
		? "100%"
		: (sliderIsZero.value
			? "0px"
			: `calc(var(--slider-pad) * 2 + (100% - var(--slider-pad) * 2) * ${sliderRatio.value})`),
}));

const agentFastTriState = computed(() => {
	if (props.agentFastMode === true) return "on";
	if (props.agentFastMode === false) return "off";
	return "follow";
});

const fastBtnInfo = computed(() => {
	if (!isAgentTab.value) {
		const supported = Boolean(props.fastSupported);
		const on = supported && Boolean(props.currentFast);
		return {
			label: "Fast",
			ariaLabel: "Fast 模式",
			on,
			disabled: !supported,
			title: supported ? (on ? "关闭 Fast 加速模式" : "开启 Fast 加速模式") : "当前渠道模型未声明 Fast 能力",
		};
	}
	const supported = Boolean(props.agentFastSupported);
	const tri = agentFastTriState.value;
	if (tri === "follow") {
		return {
			label: "Fast 跟随",
			ariaLabel: "Agent Fast 模式：跟随主会话",
			on: false,
			disabled: false,
			title: supported ? `跟随主会话（当前${props.currentFast ? "开" : "关"}），点击切换` : "当前 Agent 模型未声明 Fast 能力，点击切换为关闭",
		};
	}
	if (tri === "on") {
		return {
			label: "Fast 开",
			ariaLabel: "Agent Fast 模式：开启",
			on: supported,
			disabled: false,
			title: "点击切换为关闭",
		};
	}
	return {
		label: "Fast 关",
		ariaLabel: "Agent Fast 模式：关闭",
		on: false,
		disabled: false,
		title: "点击切回跟随主会话",
	};
});

const isModelSummary = computed(() => props.contextStrategy === "model_summary");

function chooseFamily(familyId) {
	activeFamily.value = familyId;
	if (props.modelQuery) emit("update:modelQuery", "");
}

function rememberPreferredChannel(model) {
	if (!model?.key) return;
	const cid = canonicalModelId(model);
	if (!cid) return;
	const next = { ...preferredChannels.value, [cid]: model.key };
	preferredChannels.value = next;
	writeJsonStorage(PREFERRED_CHANNELS_KEY, next);
}

function selectChannelModel(model) {
	if (!model?.key) return;
	rememberPreferredChannel(model);
	if (isAgentTab.value) emit("select-agent-model", model.key);
	else emit("select-model", model);
}

function pickDefaultChannelForGroup(group) {
	if (!group?.channels?.length) return null;
	const q = String(props.modelQuery || "").trim().toLowerCase();
	if (q && group.channels.length > 1) {
		const queryMatches = group.channels.filter((ch) =>
			`${modelProviderPart(ch)} ${ch.key || ""} ${ch.protocol || ""}`.toLowerCase().includes(q),
		);
		if (queryMatches.length > 0 && queryMatches.length < group.channels.length) {
			return queryMatches[0];
		}
	}
	const currentKey = isAgentTab.value ? props.agentModel : props.currentModel;
	const currentMatch = group.channels.find((ch) => ch.key === currentKey);
	if (currentMatch) return currentMatch;
	const preferredKey = preferredChannels.value[group.cid];
	return group.channels.find((ch) => ch.key === preferredKey) || group.channels[0];
}

function selectLogicalGroup(group) {
	const chosen = pickDefaultChannelForGroup(group);
	if (!chosen) return;
	selectChannelModel(chosen);
}

function contextWindowText(model) {
	const tokens = Number(model?.contextWindow);
	return tokens > 0 && Number.isFinite(tokens) ? fmtTokens(tokens) : "未声明";
}

const contextTrigger = computed(() => rolloverTriggerForModel(effectiveModelObj.value));

function modelRowAriaLabel(group) {
	const primary = pickDefaultChannelForGroup(group) || group.channels[0];
	return primary ? `${group.name}（${primary.key}）` : group.name;
}

function toggleFavorite(cid) {
	const next = new Set(favoriteCids.value);
	if (next.has(cid)) next.delete(cid);
	else next.add(cid);
	favoriteCids.value = next;
	writeJsonStorage(FAVORITES_STORAGE_KEY, Array.from(next));
}

function emitThinkingLevel(level) {
	setOptimisticThinking(level);
	emit(isAgentTab.value ? "select-agent-thinking" : "select-thinking", level);
}

function resetThinking() {
	if (!canResetThinking.value) return;
	dragPreviewLevel.value = null;
	emitThinkingLevel(defaultThinkingTarget.value);
}

function onClickFast() {
	if (fastBtnInfo.value.disabled) return;
	if (!isAgentTab.value) {
		emit("toggle-fast-mode");
		return;
	}
	const tri = agentFastTriState.value;
	if (tri === "follow") emit("select-agent-fast", props.agentFastSupported ? true : false);
	else if (tri === "on") emit("select-agent-fast", false);
	else emit("select-agent-fast", null);
}

function onToggleStrategy() {
	if (props.strategySaving) return;
	emit("select-context-strategy", isModelSummary.value ? "sliding_window" : "model_summary");
}

function sliderIndexFromClientX(clientX) {
	const el = sliderRef.value;
	if (!el || sliderSteps.value.length < 2) return 0;
	const rect = el.getBoundingClientRect();
	const pad = rect.height / 2;
	const usable = Math.max(1, rect.width - pad * 2);
	const ratio = Math.max(0, Math.min(1, (clientX - rect.left - pad) / usable));
	return Math.round(ratio * (sliderSteps.value.length - 1));
}

function onSliderPointerDown(event) {
	if (sliderSteps.value.length < 2) return;
	dragging.value = true;
	sliderRef.value?.setPointerCapture?.(event.pointerId);
	const idx = sliderIndexFromClientX(event.clientX);
	dragPreviewLevel.value = sliderSteps.value[idx];
}

function onSliderPointerMove(event) {
	if (!dragging.value || sliderSteps.value.length < 2) return;
	const idx = sliderIndexFromClientX(event.clientX);
	dragPreviewLevel.value = sliderSteps.value[idx];
}

function finishSliderDrag() {
	if (!dragging.value) return;
	dragging.value = false;
	const committed = dragPreviewLevel.value;
	dragPreviewLevel.value = null;
	if (committed === null || !sliderSteps.value.includes(committed)) return;
	const currentSaved = isAgentTab.value ? props.agentThinkLevel : props.effectiveThinking;
	if (committed !== currentSaved) emitThinkingLevel(committed);
}

function onSliderKeydown(event) {
	if (sliderSteps.value.length < 2) return;
	let nextIdx = activeSliderIndex.value;
	if (event.key === "ArrowLeft" || event.key === "ArrowDown") nextIdx = Math.max(0, nextIdx - 1);
	else if (event.key === "ArrowRight" || event.key === "ArrowUp") nextIdx = Math.min(sliderSteps.value.length - 1, nextIdx + 1);
	else if (event.key === "Home") nextIdx = 0;
	else if (event.key === "End") nextIdx = sliderSteps.value.length - 1;
	else return;
	event.preventDefault();
	if (nextIdx !== activeSliderIndex.value) emitThinkingLevel(sliderSteps.value[nextIdx]);
}

function channelMetaText(ch) {
	const parts = [];
	const cw = Number(ch?.contextWindow || 0);
	parts.push(cw > 0 ? fmtTokens(cw) : "未声明上下文");
	if (ch?.protocol) parts.push(ch.protocol);
	return parts.join(" · ");
}

function blurSearch() {
	searchInputRef.value?.blur?.();
}

onBeforeUnmount(clearOptimisticThinking);

defineExpose({ blurSearch });
</script>

<template>
	<div class="rcm-root" :class="{ 'is-stacked': props.stacked }">
		<!-- Top bar: Main / Agent tabs + status / close -->
		<div class="rcm-topbar">
			<div class="rcm-scope-tabs" role="tablist" aria-label="运行配置切换">
				<button type="button" role="tab" class="rcm-scope-tab" :class="{ 'is-active': !isAgentTab }" :aria-selected="!isAgentTab" @click="activeTab = 'main'">主会话</button>
				<button type="button" role="tab" class="rcm-scope-tab" :class="{ 'is-active': isAgentTab }" :aria-selected="isAgentTab" @click="activeTab = 'agent'">Agent</button>
			</div>
			<div class="rcm-topbar-right">
				<span v-if="props.running" class="rcm-running-pill">
					<span class="rcm-running-dot" aria-hidden="true"></span>
					<span>{{ topbarHintText }}</span>
				</span>
				<span v-else-if="topbarHintText && !props.stacked" class="rcm-topbar-hint" :title="topbarHintText">{{ topbarHintText }}</span>
				<button v-if="props.showClose" type="button" class="rcm-close-btn" aria-label="关闭模型选择" @click="emit('close')">
					<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
				</button>
			</div>
		</div>

		<!-- Stacked (Mobile / Compact) search + family pills -->
		<template v-if="props.stacked">
			<label class="rcm-stacked-search">
				<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
				<input
					ref="searchInputRef"
					:value="props.modelQuery"
					type="search"
					:placeholder="isAgentTab ? '搜索 Agent 模型或渠道...' : '搜索模型或渠道...'"
					:aria-label="isAgentTab ? '搜索 Agent 模型' : '搜索模型'"
					@input="emit('update:modelQuery', $event.target.value)"
				/>
				<button v-if="props.modelQuery" type="button" class="rcm-search-clear" aria-label="清空搜索" @click.prevent="emit('update:modelQuery', '')">
					<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
				</button>
			</label>
			<div class="rcm-family-pills" role="tablist" aria-label="模型分类">
				<button type="button" class="rcm-family-pill" :class="{ 'is-active': activeFamily === '__fav__' }" @click="chooseFamily('__fav__')">
					<span class="rcm-pill-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.8l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 16.7 6.6 19.6l1-6.1-4.4-4.3 6.1-.9L12 2.8z" /></svg></span>
					<span>收藏{{ favoriteCount ? ` ${favoriteCount}` : "" }}</span>
				</button>
				<button type="button" class="rcm-family-pill" :class="{ 'is-active': activeFamily === '__all__' }" @click="chooseFamily('__all__')">
					<span class="rcm-pill-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" /></svg></span>
					<span>全部</span>
				</button>
				<button v-for="fam in catalog.activeFamilies" :key="fam.id" type="button" class="rcm-family-pill" :class="{ 'is-active': activeFamily === fam.id }" @click="chooseFamily(fam.id)">
					<ModelFamilyIcon :family="fam.id" />
					<span>{{ fam.label }}</span>
				</button>
			</div>
		</template>

		<!-- Main Body: 3-column on desktop, single list on stacked -->
		<div class="rcm-body">
			<!-- Left Rail (Desktop only) -->
			<nav v-if="!props.stacked" class="rcm-rail" aria-label="模型家族分类">
				<button type="button" class="rcm-rail-item" :class="{ 'is-active': activeFamily === '__fav__' }" :title="`收藏（${favoriteCount}）`" @click="chooseFamily('__fav__')">
					<span class="rcm-rail-icon" :class="{ 'is-star-active': activeFamily === '__fav__' }" aria-hidden="true"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.8l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 16.7 6.6 19.6l1-6.1-4.4-4.3 6.1-.9L12 2.8z" /></svg></span>
					<span class="rcm-rail-label">收藏</span>
					<span v-if="favoriteCount" class="rcm-rail-count">{{ favoriteCount }}</span>
				</button>
				<button type="button" class="rcm-rail-item" :class="{ 'is-active': activeFamily === '__all__' }" :title="`全部（${catalog.logicalModels.length}）`" @click="chooseFamily('__all__')">
					<span class="rcm-rail-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" /></svg></span>
					<span class="rcm-rail-label">全部</span>
					<span class="rcm-rail-count">{{ catalog.logicalModels.length }}</span>
				</button>
				<div v-if="catalog.activeFamilies.length" class="rcm-rail-sep" aria-hidden="true"></div>
				<button
					v-for="fam in catalog.activeFamilies"
					:key="fam.id"
					type="button"
					class="rcm-rail-item"
					:class="{ 'is-active': activeFamily === fam.id }"
					:title="`${fam.label}（${fam.count}）`"
					@click="chooseFamily(fam.id)"
				>
					<ModelFamilyIcon :family="fam.id" />
					<span class="rcm-rail-label">{{ fam.label }}</span>
					<span class="rcm-rail-count">{{ fam.count }}</span>
				</button>
			</nav>

			<!-- Center Column: Search (desktop) + Model list -->
			<div class="rcm-center">
				<label v-if="!props.stacked" class="rcm-search-bar">
					<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
					<input
						ref="searchInputRef"
						:value="props.modelQuery"
						type="search"
						:placeholder="isAgentTab ? '搜索 Agent 模型或渠道...' : '搜索模型或渠道...'"
						:aria-label="isAgentTab ? '搜索 Agent 模型' : '搜索模型'"
						@input="emit('update:modelQuery', $event.target.value)"
					/>
					<button v-if="props.modelQuery" type="button" class="rcm-search-clear" aria-label="清空搜索" @click.prevent="emit('update:modelQuery', '')">
						<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
					</button>
				</label>

				<div class="rcm-model-list">
					<!-- Agent follow-main row -->
					<template v-if="isAgentTab && !filteredCatalog.isSearch">
						<div class="rcm-model-row rcm-follow-row" :class="{ 'is-selected': !props.agentModel }">
							<button type="button" class="rcm-model-select follow-model-row" :aria-pressed="!props.agentModel" @click="emit('select-agent-model', '')">
								<span class="rcm-follow-icon" aria-hidden="true">
									<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3l4 4-4 4" /><path d="M3 11V9a4 4 0 0 1 4-4h14" /><path d="M7 21l-4-4 4-4" /><path d="M21 13v2a4 4 0 0 1-4 4H3" /></svg>
								</span>
								<span class="rcm-model-name">跟随主模型</span>
								<span class="rcm-follow-pill">{{ mainShortName }}</span>
								<span v-if="!props.agentModel" class="rcm-check" aria-hidden="true">
									<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
								</span>
							</button>
						</div>
						<div class="rcm-follow-divider" aria-hidden="true"></div>
					</template>

					<template v-if="filteredCatalog.sections.length">
						<section v-for="sec in filteredCatalog.sections" :key="sec.title || 'items'" class="rcm-group">
							<div v-if="sec.title" class="rcm-group-label">{{ sec.title }}</div>
							<div
								v-for="group in sec.items"
								:key="group.cid"
								class="rcm-model-row"
								:class="{ 'is-selected': selectedLogicalCid === group.cid }"
							>
								<button
									type="button"
									class="rcm-model-select model-select"
									:aria-pressed="selectedLogicalCid === group.cid"
									:aria-label="modelRowAriaLabel(group)"
									:aria-description="props.stacked ? `上下文 ${contextWindowText(pickDefaultChannelForGroup(group))}` : undefined"
									@click="selectLogicalGroup(group)"
								>
									<ModelFamilyIcon :family="group.family" />
									<span class="rcm-model-name">{{ group.name }}</span>
									<span v-if="selectedLogicalCid === group.cid" class="rcm-check" aria-hidden="true">
										<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
									</span>
									<span v-if="props.stacked" class="rcm-model-window">
										<span v-if="group.channels.length > 1" class="rcm-channel-count">{{ group.channels.length }} 渠道</span>
										<span class="rcm-window-value">{{ contextWindowText(pickDefaultChannelForGroup(group)) }}</span>
									</span>
								</button>
								<span v-if="!props.stacked && group.channels.length > 1" class="rcm-channel-badge" :title="`共 ${group.channels.length} 个可用渠道`">{{ group.channels.length }} 渠道</span>
								<button
									type="button"
									class="rcm-star-btn"
									:class="{ 'is-fav': favoriteCids.has(group.cid) }"
									:aria-label="favoriteCids.has(group.cid) ? `取消收藏 ${group.name}` : `收藏 ${group.name}`"
									:aria-pressed="favoriteCids.has(group.cid)"
									@click.stop="toggleFavorite(group.cid)"
								>
									<svg v-if="favoriteCids.has(group.cid)" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.8l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 16.7 6.6 19.6l1-6.1-4.4-4.3 6.1-.9L12 2.8z" /></svg>
									<svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.2l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.4l-5.2 2.8 1-5.8-4.2-4.1 5.8-.8L12 3.2z" /></svg>
								</button>
							</div>
						</section>
					</template>
					<div v-else class="rcm-empty">
						<div>{{ filteredCatalog.isSearch ? "没有匹配模型" : (filteredCatalog.emptyTitle || "当前分类暂无模型") }}</div>
						<small v-if="filteredCatalog.isSearch">试试输入模型名、ID 或渠道名</small>
						<small v-else-if="filteredCatalog.emptySub">{{ filteredCatalog.emptySub }}</small>
					</div>
				</div>
			</div>

			<!-- Right Column (Desktop only): Channel selection + Specs -->
			<aside v-if="!props.stacked" class="rcm-right" aria-label="渠道选择与模型规格">
				<div class="rcm-right-head">
					<span class="rcm-right-title">渠道</span>
					<span class="rcm-right-model" :title="effectiveModelObj ? modelLabel(effectiveModelObj) : ''">{{ effectiveModelObj ? modelLabel(effectiveModelObj) : "—" }}</span>
				</div>
				<div class="rcm-channel-list">
					<div v-if="isAgentTab && !props.agentModel" class="rcm-channel-note">
						当前 Agent 跟随主会话模型，渠道同步使用 <strong>{{ effectiveModelObj ? modelProviderPart(effectiveModelObj) : "默认" }}</strong>。选择左侧具体模型后可单独指定渠道。
					</div>
					<template v-else>
						<button
							v-for="ch in availableChannels"
							:key="ch.key"
							type="button"
							class="rcm-channel-item"
							:class="{ 'is-active': effectiveModelObj?.key === ch.key }"
							:aria-pressed="effectiveModelObj?.key === ch.key"
							:aria-label="`渠道 ${modelProviderPart(ch)}（${ch.key}）`"
							@click="selectChannelModel(ch)"
						>
							<div class="rcm-channel-main">
								<span class="rcm-channel-name">{{ modelProviderPart(ch) }}</span>
								<span class="rcm-channel-sub">
									<span>{{ channelMetaText(ch) }}</span>
									<span v-if="ch.supportsFast" class="rcm-channel-fast" title="支持 Fast">
										<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13 2L4.5 13.5h6L9.5 22l9.5-12h-6L13 2z" /></svg>
									</span>
								</span>
							</div>
							<span v-if="effectiveModelObj?.key === ch.key" class="rcm-check" aria-hidden="true">
								<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
							</span>
						</button>
					</template>
				</div>
				<div v-if="effectiveModelObj" class="rcm-specs">
					<div class="rcm-spec-row">
						<span class="rcm-spec-k">上下文 / 压缩</span>
						<span class="rcm-spec-v">{{ formatContextSummary(effectiveModelObj) }}</span>
					</div>
					<div class="rcm-spec-row">
						<span class="rcm-spec-k">最大输出</span>
						<span class="rcm-spec-v">{{ formatMaxTokens(effectiveModelObj) }}</span>
					</div>
					<div class="rcm-spec-row">
						<span class="rcm-spec-k">输入模态</span>
						<span class="rcm-spec-v">{{ formatInputModalities(effectiveModelObj) }}</span>
					</div>
				</div>
			</aside>
		</div>

		<!-- Stacked (Mobile / Compact) Channel Strip -->
		<div v-if="props.stacked && effectiveModelObj" class="rcm-stacked-channels">
			<span class="rcm-stacked-ch-label">渠道</span>
			<span v-if="isAgentTab && !props.agentModel" class="rcm-stacked-ch-follow">跟随主会话 · {{ modelProviderPart(effectiveModelObj) }}</span>
			<div v-else class="rcm-stacked-ch-pills">
				<button
					v-for="ch in availableChannels"
					:key="ch.key"
					type="button"
					class="rcm-ch-pill"
					:class="{ 'is-active': effectiveModelObj?.key === ch.key }"
					:aria-pressed="effectiveModelObj?.key === ch.key"
					@click="selectChannelModel(ch)"
				>
					{{ modelProviderPart(ch) }}
				</button>
			</div>
			<div class="rcm-context" aria-live="polite" aria-atomic="true">
				<span>上下文 <b>{{ contextWindowText(effectiveModelObj) }}</b></span>
				<span v-if="!isAgentTab">已用 <b>{{ props.contextUsedDisplay }}</b></span>
				<span>压缩阈值 <b>{{ contextTrigger > 0 ? fmtTokens(contextTrigger) : '自动' }}</b></span>
			</div>
		</div>

		<!-- Bottom Thinking Slider Dock -->
		<div class="rcm-slider-dock">
			<div class="rcm-dock-head">
				<div class="rcm-dock-left">
					<button
						type="button"
						class="rcm-strategy-btn"
						role="switch"
						:aria-checked="isModelSummary"
						aria-label="使用模型摘要（关闭为滑动窗口）"
						:disabled="props.strategySaving"
						title="主会话与 Agent 共用；点击切换滑动窗口 / 模型摘要压缩"
						@click="onToggleStrategy"
					>
						<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l9 4.5-9 4.5-9-4.5L12 3z" /><path d="M3 12l9 4.5 9-4.5" /><path d="M3 16.5l9 4.5 9-4.5" /></svg>
						<span aria-live="polite">{{ isModelSummary ? "摘要压缩" : "滑窗压缩" }}</span>
					</button>
				</div>
				<div class="rcm-dock-center">
					<span class="rcm-think-title" :class="sliderTitleClass">{{ sliderTitle }}</span>
					<span class="rcm-think-sub" :title="props.stacked ? sliderSubText : undefined">{{ sliderSubText }}</span>
				</div>
				<div class="rcm-dock-right">
					<button
						type="button"
						class="rcm-reset-btn"
						aria-label="恢复默认思考强度"
						title="恢复默认思考强度"
						:disabled="!canResetThinking"
						@click="resetThinking"
					>
						<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /></svg>
					</button>
					<button
						type="button"
						class="rcm-fast-btn"
						:class="{ 'is-on': fastBtnInfo.on }"
						:aria-label="fastBtnInfo.ariaLabel"
						:aria-pressed="fastBtnInfo.on"
						:disabled="fastBtnInfo.disabled"
						:title="fastBtnInfo.title"
						@click="onClickFast"
					>
						<svg v-if="fastBtnInfo.on" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13 2L4.5 13.5h6L9.5 22l9.5-12h-6L13 2z" /></svg>
						<svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 2L4.5 13.5h6L9.5 22l9.5-12h-6L13 2z" /></svg>
						<span>{{ fastBtnInfo.label }}</span>
					</button>
				</div>
			</div>

			<div
				ref="sliderRef"
				class="rcm-slider"
				:class="{
					'is-disabled': sliderSteps.length < 2,
					'is-fixed': sliderIsFixed,
					'is-level-zero': sliderIsZero,
					'is-ultra': sliderIsUltra,
					'is-dragging': dragging,
				}"
				role="slider"
				:tabindex="sliderSteps.length >= 2 ? 0 : -1"
				aria-label="思考强度"
				:aria-disabled="sliderSteps.length < 2"
				:aria-valuemin="0"
				:aria-valuemax="Math.max(0, sliderSteps.length - 1)"
				:aria-valuenow="activeSliderIndex"
				:aria-valuetext="sliderTitle"
				@pointerdown="onSliderPointerDown"
				@pointermove="onSliderPointerMove"
				@pointerup="finishSliderDrag"
				@pointercancel="finishSliderDrag"
				@keydown="onSliderKeydown"
			>
				<template v-if="sliderSteps.length">
					<div class="rcm-slider-fill" :style="sliderFillStyle">
						<div v-if="sliderIsUltra" class="rcm-sparkles" aria-hidden="true">
							<span class="rcm-sparkle s1"></span>
							<span class="rcm-sparkle s2"></span>
							<span class="rcm-sparkle s3"></span>
							<span class="rcm-sparkle s4"></span>
							<span class="rcm-sparkle s5"></span>
							<span class="rcm-sparkle s6"></span>
						</div>
					</div>
					<div class="rcm-slider-dots" aria-hidden="true">
						<span
							v-for="(lv, idx) in sliderSteps"
							:key="lv || 'follow'"
							class="rcm-slider-dot"
							:class="{ 'is-passed': idx < activeSliderIndex, 'is-current': idx === activeSliderIndex }"
						></span>
					</div>
					<div class="rcm-slider-thumb" :style="sliderThumbStyle" aria-hidden="true"></div>
				</template>
				<div v-else class="rcm-slider-disabled-text">该模型未声明思考强度调节</div>
			</div>
		</div>
	</div>
</template>

<style scoped>
.rcm-root {
	--rcm-slider-track: var(--ob-surface-soft);
	--rcm-slider-dot: rgb(var(--ob-border-rgb) / 0.24);
	--rcm-thumb-bg: var(--ob-switch-thumb);
	--rcm-thumb-shadow: 0 2px 6px rgb(var(--ob-shadow-rgb) / 0.18), 0 0 0 1px var(--ob-border);
	--slider-pad: 14px;
	display: flex;
	flex: 1 1 auto;
	flex-direction: column;
	min-height: 0;
	width: 100%;
	background: var(--ob-surface);
	color: var(--ob-text);
	font-size: 13px;
	line-height: 1.45;
	overflow: hidden;
}
.rcm-root button, .rcm-root input { font-family: inherit; }

/* Top bar */
.rcm-topbar {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 10px;
	padding: 8px 12px;
	border-bottom: 1px solid var(--ob-border);
	background: var(--ob-surface-raised);
	flex: 0 0 auto;
}
.rcm-scope-tabs {
	display: inline-flex;
	align-items: center;
	gap: 2px;
	padding: 2px;
	border-radius: 8px;
	background: var(--ob-surface-soft);
}
.rcm-scope-tab {
	border: 0;
	background: transparent;
	color: var(--ob-text-subtle);
	font-size: 12px;
	font-weight: 500;
	padding: 3px 11px;
	border-radius: 6px;
	cursor: pointer;
	transition: background-color .14s ease, color .14s ease;
}
.rcm-scope-tab:hover:not(.is-active) { color: var(--ob-text); }
.rcm-scope-tab.is-active {
	background: var(--ob-surface);
	color: var(--ob-text-strong);
	box-shadow: var(--ob-shadow-panel);
}
.rcm-topbar-right {
	display: flex;
	align-items: center;
	gap: 8px;
	min-width: 0;
}
.rcm-running-pill {
	display: inline-flex;
	align-items: center;
	gap: 5px;
	font-size: var(--ob-size-caption);
	color: var(--ob-text-subtle);
	white-space: nowrap;
}
.rcm-running-dot {
	width: 6px;
	height: 6px;
	border-radius: 50%;
	background: var(--ob-blue);
	flex: 0 0 auto;
}
.rcm-topbar-hint {
	font-size: var(--ob-size-caption);
	color: var(--ob-text-muted);
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}
.rcm-close-btn {
	width: 28px;
	height: 28px;
	border: 0;
	border-radius: 50%;
	background: var(--ob-surface-soft);
	color: var(--ob-text-subtle);
	display: grid;
	place-items: center;
	cursor: pointer;
	flex: 0 0 auto;
}
.rcm-close-btn svg { width: 14px; height: 14px; }

/* 3-column desktop body */
.rcm-body {
	display: grid;
	grid-template-columns: 140px minmax(0, 1fr) 204px;
	flex: 0 1 332px;
	height: 332px;
	min-height: 0;
}
.rcm-root.is-stacked .rcm-body {
	display: flex;
	flex-direction: column;
	height: auto;
	flex: 1 1 auto;
	min-height: 0;
	overflow: hidden;
}

/* Left family rail */
.rcm-rail {
	border-right: 1px solid var(--ob-border);
	padding: 8px 6px;
	display: flex;
	flex-direction: column;
	gap: 2px;
	overflow-y: auto;
	overscroll-behavior: contain;
	scrollbar-width: thin;
	scrollbar-color: var(--ob-scrollbar) transparent;
	background: rgb(var(--ob-surface-raised-rgb) / 0.45);
}
.rcm-rail-sep {
	height: 1px;
	background: var(--ob-border);
	margin: 5px 6px;
	flex: 0 0 auto;
}
.rcm-rail-item {
	position: relative;
	display: flex;
	align-items: center;
	gap: 8px;
	width: 100%;
	height: 31px;
	padding: 0 8px;
	border: 0;
	border-radius: 8px;
	background: transparent;
	color: var(--ob-text-subtle);
	font-size: var(--ob-size-control);
	font-weight: 500;
	text-align: left;
	cursor: pointer;
	flex: 0 0 auto;
	transition: background-color .12s ease, color .12s ease;
}
.rcm-rail-item:hover {
	background: var(--ob-hover);
	color: var(--ob-text-strong);
}
.rcm-rail-item.is-active {
	background: var(--ob-chat-selected);
	color: var(--ob-text-strong);
}
.rcm-rail-item.is-active::after {
	content: "";
	position: absolute;
	right: -6px;
	top: 6px;
	bottom: 6px;
	width: 2.5px;
	border-radius: 2px;
	background: var(--ob-blue);
}
.rcm-rail-icon {
	width: 16px;
	height: 16px;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	flex: 0 0 auto;
}
.rcm-rail-icon svg { width: 15px; height: 15px; }
.rcm-rail-icon.is-star-active { color: var(--ob-warning); }
.rcm-rail-label {
	flex: 1 1 auto;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.rcm-rail-count {
	font-size: var(--ob-size-caption);
	color: var(--ob-text-muted);
	font-variant-numeric: tabular-nums;
	flex: 0 0 auto;
}

/* Center column */
.rcm-center {
	display: flex;
	flex-direction: column;
	min-width: 0;
	min-height: 0;
	border-right: 1px solid var(--ob-border);
}
.rcm-root.is-stacked .rcm-center {
	border-right: 0;
	flex: 1 1 auto;
}
.rcm-search-bar {
	display: flex;
	align-items: center;
	gap: 8px;
	padding: 10px 14px 9px;
	border-bottom: 1.5px solid var(--ob-border);
	transition: border-color .15s ease;
	flex: 0 0 auto;
}
.rcm-search-bar:focus-within { border-bottom-color: var(--ob-blue); }
.rcm-search-bar svg { width: 14px; height: 14px; color: var(--ob-text-muted); flex: 0 0 auto; }
.rcm-search-bar input {
	border: 0;
	outline: 0;
	background: transparent;
	width: 100%;
	min-width: 0;
	font-size: 13px;
	color: var(--ob-text-strong);
}
.rcm-search-bar input::placeholder { color: var(--ob-placeholder); }
.rcm-search-clear {
	width: 18px;
	height: 18px;
	border: 0;
	border-radius: 50%;
	background: transparent;
	color: var(--ob-text-muted);
	display: grid;
	place-items: center;
	cursor: pointer;
	padding: 0;
	flex: 0 0 auto;
}
.rcm-search-clear:hover { background: var(--ob-hover); color: var(--ob-text); }
.rcm-search-clear svg { width: 12px; height: 12px; }

.rcm-model-list {
	flex: 1 1 auto;
	overflow-y: auto;
	overscroll-behavior: contain;
	padding: 7px 8px;
	scrollbar-width: thin;
	scrollbar-color: var(--ob-scrollbar) transparent;
}
.rcm-root.is-stacked .rcm-model-list {
	border-top: 1px solid var(--ob-border);
	padding: 4px 10px 8px;
}
.rcm-group-label {
	font-size: var(--ob-size-caption);
	font-weight: 600;
	color: var(--ob-text-muted);
	padding: 6px 8px 3px;
}
.rcm-group:first-child .rcm-group-label { padding-top: 2px; }

.rcm-model-row {
	display: flex;
	align-items: center;
	gap: 6px;
	width: 100%;
	padding: 2px 6px 2px 2px;
	border-radius: 8px;
	transition: background-color .1s ease;
}
@media (prefers-reduced-motion: no-preference) {
	.rcm-model-row, .rcm-channel-item, .rcm-rail-item {
		transition: background-color var(--ob-feedback), color var(--ob-feedback), scale var(--ob-press);
	}
	.rcm-model-row:active:not(:has(button:active)), .rcm-rail-item:active, .rcm-channel-item:active { scale: .985; }
}
.rcm-model-row:hover { background: var(--ob-hover); }
.rcm-model-row.is-selected { background: var(--ob-chat-selected); }

.rcm-model-select {
	display: flex;
	align-items: center;
	gap: 8px;
	flex: 1 1 auto;
	min-width: 0;
	padding: 5px 6px;
	border: 0;
	border-radius: 7px;
	background: transparent;
	color: var(--ob-text-strong);
	text-align: left;
	cursor: pointer;
}
.rcm-root.is-stacked .rcm-model-select {
	min-height: 40px;
	padding: 7px 8px;
}
.rcm-model-name {
	font-size: 13px;
	font-weight: 500;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.rcm-model-row.is-selected .rcm-model-name { font-weight: 600; }
.rcm-root.is-stacked .model-select .rcm-model-name {
	display: -webkit-box;
	-webkit-box-orient: vertical;
	-webkit-line-clamp: 2;
	white-space: normal;
	overflow-wrap: anywhere;
}
.rcm-model-window {
	margin-left: auto;
	display: flex;
	align-items: center;
	gap: 8px;
	flex: none;
	font-size: var(--ob-size-caption);
	line-height: var(--ob-line-caption);
	font-variant-numeric: tabular-nums;
	color: var(--ob-text-subtle);
	white-space: nowrap;
}
.rcm-window-value { min-width: 5ch; text-align: right; }
.rcm-model-row.is-selected .rcm-window-value { color: var(--ob-text-strong); font-weight: var(--ob-weight-title); }
.rcm-check {
	width: 14px;
	height: 14px;
	color: var(--ob-text-subtle);
	display: inline-flex;
	align-items: center;
	justify-content: center;
	flex: 0 0 auto;
}
.rcm-check svg { width: 14px; height: 14px; }
.rcm-channel-badge {
	font-size: 10.5px;
	color: var(--ob-text-muted);
	padding: 1px 5px;
	border-radius: 4px;
	background: var(--ob-surface-soft);
	white-space: nowrap;
	font-variant-numeric: tabular-nums;
	flex: 0 0 auto;
}
.rcm-follow-icon {
	width: 16px;
	height: 16px;
	color: var(--ob-text-subtle);
	display: inline-flex;
	align-items: center;
	justify-content: center;
	flex: 0 0 auto;
}
.rcm-follow-icon svg { width: 15px; height: 15px; }
.rcm-follow-pill {
	font-size: var(--ob-size-caption);
	color: var(--ob-text-muted);
	padding: 1px 6px;
	border-radius: 4px;
	background: var(--ob-surface-soft);
	max-width: 132px;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.rcm-follow-divider {
	height: 1px;
	background: var(--ob-border);
	margin: 6px 8px;
}
.rcm-star-btn {
	width: 24px;
	height: 24px;
	border: 0;
	border-radius: 6px;
	background: transparent;
	color: var(--ob-text-muted);
	display: grid;
	place-items: center;
	cursor: pointer;
	padding: 0;
	flex: 0 0 auto;
	opacity: 0;
	transition: opacity .12s ease, color .12s ease, background-color .12s ease;
}
.rcm-model-row:hover .rcm-star-btn,
.rcm-model-row:focus-within .rcm-star-btn,
.rcm-star-btn.is-fav {
	opacity: 1;
}
.rcm-root.is-stacked .rcm-star-btn {
	width: 32px;
	height: 32px;
	opacity: 0.65;
}
.rcm-root.is-stacked .rcm-star-btn.is-fav { opacity: 1; }
.rcm-star-btn:hover { background: var(--ob-hover); color: var(--ob-text-strong); }
.rcm-star-btn.is-fav { color: var(--ob-warning); }
.rcm-star-btn svg { width: 13.5px; height: 13.5px; }

.rcm-empty {
	min-height: 160px;
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	gap: 6px;
	padding: 20px 12px;
	color: var(--ob-text-muted);
	text-align: center;
	font-size: 13px;
}
.rcm-empty small { font-size: var(--ob-size-caption); opacity: 0.85; }

/* Right column: Channels + Specs */
.rcm-right {
	display: flex;
	flex-direction: column;
	min-width: 0;
	min-height: 0;
}
.rcm-right-head {
	display: flex;
	align-items: baseline;
	justify-content: space-between;
	gap: 8px;
	padding: 11px 14px 9px;
	border-bottom: 1px solid var(--ob-border);
	flex: 0 0 auto;
}
.rcm-right-title {
	font-size: var(--ob-size-control);
	font-weight: 600;
	color: var(--ob-text-subtle);
	flex: 0 0 auto;
}
.rcm-right-model {
	font-size: var(--ob-size-caption);
	color: var(--ob-text-muted);
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	text-align: right;
}
.rcm-channel-list {
	flex: 1 1 auto;
	padding: 7px 8px;
	display: flex;
	flex-direction: column;
	gap: 3px;
	overflow-y: auto;
	overscroll-behavior: contain;
	scrollbar-width: thin;
	scrollbar-color: var(--ob-scrollbar) transparent;
}
.rcm-channel-item {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	width: 100%;
	padding: 7px 9px;
	border: 0;
	border-radius: 8px;
	background: transparent;
	text-align: left;
	cursor: pointer;
	transition: background-color .1s ease;
}
.rcm-channel-item:hover { background: var(--ob-hover); }
.rcm-channel-item.is-active { background: var(--ob-chat-selected); }
.rcm-channel-main {
	display: flex;
	flex-direction: column;
	gap: 2px;
	min-width: 0;
}
.rcm-channel-name {
	font-size: 13px;
	font-weight: 500;
	color: var(--ob-text-strong);
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.rcm-channel-item.is-active .rcm-channel-name { font-weight: 600; }
.rcm-channel-sub {
	font-size: var(--ob-size-caption);
	color: var(--ob-text-muted);
	display: inline-flex;
	align-items: center;
	gap: 5px;
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}
.rcm-channel-fast {
	color: var(--ob-warning);
	display: inline-flex;
	align-items: center;
}
.rcm-channel-fast svg { width: 10px; height: 10px; }
.rcm-channel-note {
	padding: 12px 10px;
	font-size: 12px;
	line-height: 1.55;
	color: var(--ob-text-muted);
}
.rcm-specs {
	margin-top: auto;
	padding: 8px 13px 9px;
	border-top: 1px solid var(--ob-border);
	background: rgb(var(--ob-surface-raised-rgb) / 0.45);
	display: flex;
	flex-direction: column;
	gap: 4px;
	flex: 0 0 auto;
}
.rcm-spec-row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	font-size: var(--ob-size-caption);
}
.rcm-spec-k { color: var(--ob-text-muted); white-space: nowrap; }
.rcm-spec-v {
	color: var(--ob-text-subtle);
	font-weight: 500;
	font-variant-numeric: tabular-nums;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

/* Stacked (Mobile / Compact) controls */
.rcm-stacked-search {
	margin: 8px 12px;
	padding: 7px 11px;
	border-radius: 10px;
	background: var(--ob-surface-soft);
	display: flex;
	align-items: center;
	gap: 8px;
	flex: 0 0 auto;
}
.rcm-stacked-search svg { width: 15px; height: 15px; color: var(--ob-text-muted); flex: 0 0 auto; }
.rcm-stacked-search input {
	border: 0;
	outline: 0;
	background: transparent;
	width: 100%;
	min-width: 0;
	font-size: 16px;
	line-height: 20px;
	color: var(--ob-text-strong);
}
.rcm-stacked-search input::placeholder { color: var(--ob-placeholder); font-size: var(--ob-size-body); }

.rcm-family-pills {
	display: flex;
	align-items: center;
	gap: 6px;
	padding: 0 12px 9px;
	overflow-x: auto;
	scrollbar-width: none;
	flex: 0 0 auto;
}
.rcm-family-pills::-webkit-scrollbar { display: none; }
.rcm-family-pill {
	display: inline-flex;
	align-items: center;
	gap: 5px;
	height: 30px;
	padding: 0 10px;
	border: 1px solid var(--ob-border);
	border-radius: 999px;
	background: transparent;
	color: var(--ob-text-subtle);
	font-size: 12px;
	font-weight: 500;
	white-space: nowrap;
	cursor: pointer;
	flex: 0 0 auto;
}
.rcm-family-pill.is-active {
	background: var(--ob-chat-button);
	border-color: var(--ob-chat-button);
	color: var(--ob-chat-button-text);
}
.rcm-family-pill.is-active :deep(.model-family-icon) { color: inherit; }
.rcm-family-pill.is-active :deep(.model-family-icon.is-other) { background: rgb(255 255 255 / 0.18); }
.rcm-pill-icon {
	width: 13px;
	height: 13px;
	display: inline-flex;
	align-items: center;
	justify-content: center;
}
.rcm-pill-icon svg { width: 13px; height: 13px; }

.rcm-stacked-channels {
	border-top: 1px solid var(--ob-border);
	background: var(--ob-surface-raised);
	padding: 8px 12px;
	display: grid;
	grid-template-columns: auto minmax(0, 1fr);
	align-items: center;
	gap: 6px 10px;
	flex: 0 0 auto;
}
.rcm-stacked-ch-label {
	font-size: var(--ob-size-caption);
	color: var(--ob-text-muted);
	font-weight: var(--ob-weight-medium);
}
.rcm-stacked-ch-follow {
	font-size: var(--ob-size-caption);
	color: var(--ob-text-subtle);
	overflow-wrap: anywhere;
}
.rcm-stacked-ch-pills {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px;
	max-height: 70px;
	overflow-y: auto;
	scrollbar-width: thin;
}
.rcm-context {
	grid-column: 1 / -1;
	display: flex;
	flex-wrap: wrap;
	gap: 2px 16px;
	font-size: var(--ob-size-caption);
	line-height: var(--ob-line-caption);
	font-variant-numeric: tabular-nums;
	color: var(--ob-text-subtle);
}
.rcm-context span { white-space: nowrap; }
.rcm-context b { color: var(--ob-text); font-weight: var(--ob-weight-medium); }
.rcm-ch-pill {
	min-height: 32px;
	max-width: 100%;
	padding: 0 10px;
	border: 1px solid var(--ob-border);
	border-radius: 7px;
	background: var(--ob-surface);
	color: var(--ob-text-subtle);
	font-size: var(--ob-size-caption);
	font-weight: var(--ob-weight-medium);
	overflow-wrap: anywhere;
	cursor: pointer;
	flex: 0 0 auto;
}
.rcm-ch-pill.is-active {
	border-color: var(--ob-blue);
	background: var(--ob-blue-soft);
	color: var(--ob-blue);
	font-weight: 600;
}

/* Bottom Thinking Slider Dock */
.rcm-slider-dock {
	border-top: 1px solid var(--ob-border);
	background: var(--ob-surface);
	padding: 10px 14px 12px;
	display: flex;
	flex-direction: column;
	gap: 9px;
	flex: 0 0 auto;
}
.rcm-root.is-stacked .rcm-slider-dock {
	--slider-pad: 16px;
	padding: 10px 12px calc(12px + env(safe-area-inset-bottom, 0px));
}
.rcm-dock-head {
	display: grid;
	grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
	align-items: center;
	gap: 6px;
}
.rcm-root.is-stacked .rcm-dock-head { grid-template-columns: auto minmax(0, 1fr) auto; }
.rcm-root.is-stacked .rcm-dock-center { min-width: 0; }
.rcm-root.is-stacked :is(.rcm-think-title, .rcm-think-sub) {
	max-width: 100%;
	overflow: hidden;
	text-overflow: ellipsis;
}
.rcm-dock-left {
	display: flex;
	align-items: center;
	justify-content: flex-start;
	min-width: 0;
}
.rcm-dock-center {
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	text-align: center;
	line-height: 1.25;
	min-width: 84px;
}
.rcm-dock-right {
	display: flex;
	align-items: center;
	justify-content: flex-end;
	gap: 4px;
	min-width: 0;
}
.rcm-think-title {
	font-size: var(--ob-size-body);
	font-weight: 600;
	color: var(--ob-text-strong);
	transition: color .18s ease;
	white-space: nowrap;
}
.rcm-think-title.is-blue { color: var(--ob-blue); }
.rcm-think-title.is-ultra {
	background: linear-gradient(90deg, #3b82f6 0%, #8b5cf6 60%, #a855f7 100%);
	-webkit-background-clip: text;
	background-clip: text;
	color: transparent;
}
.rcm-think-title.is-muted { color: var(--ob-text-muted); font-weight: 500; font-size: var(--ob-size-control); }
.rcm-think-sub {
	font-size: var(--ob-size-caption);
	color: var(--ob-text-muted);
	margin-top: 1px;
	white-space: nowrap;
	max-width: 190px;
	overflow: hidden;
	text-overflow: ellipsis;
}

.rcm-strategy-btn {
	display: inline-flex;
	align-items: center;
	gap: 5px;
	height: 26px;
	padding: 0 7px;
	border: 0;
	border-radius: 7px;
	background: transparent;
	color: var(--ob-text-subtle);
	font-size: var(--ob-size-caption);
	font-weight: 500;
	cursor: pointer;
	white-space: nowrap;
	transition: background-color .12s ease, color .12s ease;
}
.rcm-strategy-btn:hover:not(:disabled) { background: var(--ob-hover); color: var(--ob-text-strong); }
.rcm-strategy-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.rcm-strategy-btn svg { width: 13px; height: 13px; color: var(--ob-text-muted); flex: 0 0 auto; }

.rcm-reset-btn {
	width: 26px;
	height: 26px;
	border: 0;
	border-radius: 7px;
	background: transparent;
	color: var(--ob-text-muted);
	display: grid;
	place-items: center;
	cursor: pointer;
	flex: 0 0 auto;
	transition: background-color .12s ease, color .12s ease;
}
.rcm-reset-btn:hover:not(:disabled) { background: var(--ob-hover); color: var(--ob-text-strong); }
.rcm-reset-btn:disabled { opacity: 0.3; cursor: not-allowed; }
.rcm-reset-btn svg { width: 14px; height: 14px; }

.rcm-fast-btn {
	display: inline-flex;
	align-items: center;
	gap: 4px;
	height: 26px;
	padding: 0 9px;
	border: 1px solid var(--ob-border);
	border-radius: 999px;
	background: transparent;
	color: var(--ob-text-subtle);
	font-size: var(--ob-size-caption);
	font-weight: 500;
	cursor: pointer;
	white-space: nowrap;
	flex: 0 0 auto;
	transition: background-color .14s ease, border-color .14s ease, color .14s ease;
}
.rcm-fast-btn svg { width: 12px; height: 12px; flex: 0 0 auto; }
.rcm-fast-btn:hover:not(:disabled) { background: var(--ob-hover); color: var(--ob-text-strong); }
.rcm-fast-btn.is-on {
	background: var(--ob-warning-soft);
	border-color: rgb(var(--ob-warning-rgb) / 0.38);
	color: var(--ob-warning);
}
.rcm-fast-btn:disabled { opacity: 0.38; cursor: not-allowed; }

/* Stepped pill slider */
.rcm-slider {
	position: relative;
	height: 28px;
	border-radius: 999px;
	background: var(--rcm-slider-track);
	cursor: pointer;
	user-select: none;
	touch-action: none;
	display: flex;
	align-items: center;
}
.rcm-root.is-stacked .rcm-slider { height: 32px; }
.rcm-slider.is-disabled { cursor: default; opacity: 0.62; }
.rcm-slider.is-fixed { opacity: 0.88; }
.rcm-slider:focus-visible { outline: 2px solid var(--ob-blue); outline-offset: 2px; }

.rcm-slider-fill {
	position: absolute;
	left: 0;
	top: 0;
	bottom: 0;
	border-radius: 999px;
	background: linear-gradient(90deg, #3b82f6 0%, #2563eb 100%);
	transition: width .16s cubic-bezier(.22, 1, .36, 1), background .22s ease;
	overflow: hidden;
	pointer-events: none;
}
.rcm-slider.is-dragging .rcm-slider-fill,
.rcm-slider.is-dragging .rcm-slider-thumb { transition: none; }
.rcm-slider.is-level-zero .rcm-slider-fill { background: transparent; }
.rcm-slider.is-ultra .rcm-slider-fill {
	background: linear-gradient(90deg, #2563eb 0%, #6366f1 42%, #8b5cf6 76%, #a855f7 100%);
	box-shadow: 0 0 14px rgb(139 92 246 / 0.32);
}

.rcm-sparkles {
	position: absolute;
	inset: 0;
	pointer-events: none;
}
.rcm-sparkle {
	position: absolute;
	border-radius: 50%;
	background: #ffffff;
	box-shadow: 0 0 4px rgb(255 255 255 / 0.85);
	opacity: 0.85;
	animation: rcm-sparkle-in 520ms ease-out both;
}
.rcm-sparkle.s1 { width: 2.5px; height: 2.5px; left: 14%; top: 28%; animation-delay: 0ms; }
.rcm-sparkle.s2 { width: 2px; height: 2px; left: 26%; top: 68%; animation-delay: 60ms; opacity: 0.65; }
.rcm-sparkle.s3 { width: 3px; height: 3px; left: 41%; top: 34%; animation-delay: 110ms; }
.rcm-sparkle.s4 { width: 2px; height: 2px; left: 57%; top: 65%; animation-delay: 40ms; opacity: 0.7; }
.rcm-sparkle.s5 { width: 2.5px; height: 2.5px; left: 72%; top: 26%; animation-delay: 140ms; }
.rcm-sparkle.s6 { width: 2px; height: 2px; left: 83%; top: 62%; animation-delay: 90ms; opacity: 0.72; }
@keyframes rcm-sparkle-in {
	0% { opacity: 0; transform: scale(0.4); }
	60% { opacity: 1; transform: scale(1.25); }
	100% { opacity: 0.85; transform: scale(1); }
}

.rcm-slider-dots {
	position: relative;
	z-index: 2;
	width: 100%;
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding: 0 calc(var(--slider-pad) - 2px);
	pointer-events: none;
}
.rcm-slider-dot {
	width: 4px;
	height: 4px;
	border-radius: 50%;
	background: var(--rcm-slider-dot);
	transition: background-color .15s ease;
}
.rcm-slider-dot.is-passed { background: rgb(255 255 255 / 0.6); }
.rcm-slider-dot.is-current { opacity: 0; }

.rcm-slider-thumb {
	position: absolute;
	top: 2px;
	z-index: 3;
	width: calc(var(--slider-pad) * 2 - 4px);
	height: calc(var(--slider-pad) * 2 - 4px);
	border-radius: 50%;
	background: var(--rcm-thumb-bg);
	box-shadow: var(--rcm-thumb-shadow);
	transform: translateX(-50%);
	transition: left .16s cubic-bezier(.22, 1, .36, 1), transform .12s ease;
	pointer-events: none;
}
.rcm-slider:active:not(.is-disabled) .rcm-slider-thumb { transform: translateX(-50%) scale(1.06); }
.rcm-slider-disabled-text {
	width: 100%;
	text-align: center;
	font-size: var(--ob-size-caption);
	color: var(--ob-text-muted);
}

.rcm-root button:focus-visible { outline: 2px solid var(--ob-blue); outline-offset: -2px; }

@media (max-width: 760px) {
	/* A short visual viewport should scroll the settings, not collapse the results. */
	.rcm-root.is-stacked { overflow-y: auto; overscroll-behavior: contain; }
	.rcm-root.is-stacked .rcm-body { min-height: 116px; }
	.rcm-root.is-stacked .rcm-model-list { overscroll-behavior-y: auto; }
	.rcm-root.is-stacked .rcm-topbar { position: sticky; top: 0; z-index: 4; padding-block: 4px; }
	.rcm-scope-tab { min-height: 34px; }
	.rcm-close-btn { width: 40px; height: 40px; margin-right: -6px; background: radial-gradient(circle, var(--ob-surface-soft) 0 14px, transparent 14.5px); }
	.rcm-running-pill { min-width: 0; }
	.rcm-running-pill span { overflow: hidden; text-overflow: ellipsis; }
	.rcm-stacked-search input::-webkit-search-cancel-button { display: none; }
	.rcm-stacked-search .rcm-search-clear { width: 36px; height: 36px; margin: -8px -9px -8px 0; }
	.rcm-stacked-search .rcm-search-clear svg { width: 16px; height: 16px; }
	.rcm-strategy-btn, .rcm-reset-btn, .rcm-fast-btn { min-height: 32px; }
	.rcm-reset-btn { width: 32px; }
}
@media (max-height: 540px) {
	.rcm-root.is-stacked .rcm-topbar { padding: 6px 12px; }
	.rcm-root.is-stacked .rcm-stacked-search { margin: 6px 12px; padding: 6px 10px; }
	.rcm-root.is-stacked .rcm-family-pills { padding: 0 12px 6px; }
	.rcm-root.is-stacked .rcm-stacked-channels { padding: 6px 12px; }
	.rcm-root.is-stacked .rcm-slider-dock {
		--slider-pad: 14px;
		padding: 7px 12px calc(8px + env(safe-area-inset-bottom, 0px));
		gap: 6px;
	}
	.rcm-root.is-stacked .rcm-slider { height: 28px; }
}
@media (max-width: 360px) {
	.rcm-strategy-btn { padding: 0 4px; font-size: var(--ob-size-caption); }
	.rcm-fast-btn { padding: 0 7px; font-size: var(--ob-size-caption); }
}
@media (prefers-reduced-motion: reduce) {
	.rcm-root *, .rcm-sparkle { transition: none; animation: none; }
}
</style>
