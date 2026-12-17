<script setup>
import {computed, onBeforeUnmount, ref, watch} from "vue";
import {ArrowRight, View} from "@element-plus/icons-vue";
import {Api, apiError} from "../../api.js";
import {copyTextToClipboard} from "../../utils/clipboard.js";
import {contextCompactionView} from "./agentPlanPresentation.js";
import {serversEditDiff, toolArgumentsRawPayload} from "./toolArgumentsPresentation.js";
import {toolDisplayState, toolResultText} from "./display.js";
import {highlightCodeHtml} from "./markdown.js";
import "./markdownLibsVue.js";
import {detailIsAtLeast, useToolDetailCache} from "./toolDetailCache.js";
import {agentInfoResultView, shortAgentId} from "./agentInstancePresentation.js";
import {openArtifactPreview} from "../../artifacts/artifactFiles.js";
import {toolFileIdentityFor} from "./toolFileAction.js";
import {useWorkItems, workItemCallNumber} from "./workItems.js";

const props = defineProps({
	event: {type: Object, required: true},
	conversationUuid: {type: String, default: ""},
	open: {type: Boolean, default: false},
	activeIndex: {type: Number, default: 0},
	// Main timeline supplies an animated disclosure; the work-detail default is unchanged.
	detailOnly: {type: Boolean, default: false},
});

const emit = defineEmits(["toggle", "select-tab"]);
const toolDetailCache = useToolDetailCache();

const copiedPayload = ref("");
let copiedPayloadTimer = 0;
const loadedToolDetail = ref(null);
const toolDetailLoading = ref(false);
const toolDetailError = ref("");
const loadedCompaction = ref(null);
const loadedCompactionSummaryId = ref("");
const compactionLoading = ref(false);
const compactionError = ref("");

function object(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function hasOwn(value, key) {
	return Object.prototype.hasOwnProperty.call(object(value), key);
}

function parseObject(value) {
	if (value && typeof value === "object" && !Array.isArray(value)) return value;
	try {
		const parsed = JSON.parse(String(value || ""));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function payloadText(value) {
	if (value === null || value === undefined) return "";
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

function hasFullToolDetail(operationValue) {
	const payload = object(operationValue?.payload);
	// Lazy summary snapshots now reuse the card's established `arguments` input
	// for their bounded preview.  `detailAvailable` distinguishes that preview
	// from a real full payload, so expanding still requests the complete record.
	if (operationValue?.detailAvailable) return Boolean(operationValue?.detailLoaded);
	return Boolean(operationValue?.detailLoaded)
		|| ["args", "arguments", "result", "resultText"].some((key) => hasOwn(payload, key));
}

const operation = computed(() => object(props.event?.operation));
const operationId = computed(() => String(operation.value.opId || "").trim());
const operationRevision = computed(() => Number(operation.value.revision || 0) || 0);
const operationLiveRev = computed(() => Number(operation.value.liveRev || 0) || 0);
const loadedDetailMatchesOperation = computed(() => {
	const detail = object(loadedToolDetail.value);
	return Boolean(
		operationId.value
		&& String(detail.opId || "") === operationId.value,
	);
});
// Keep the last full body on screen while a newer revision loads. Freshness
// still controls requests, but must not clear the user's current reading view.
const loadedDetailIsCurrent = computed(() => loadedDetailMatchesOperation.value
	&& detailIsAtLeast(loadedToolDetail.value, operationRevision.value, operationLiveRev.value));
const hasLoadedToolDetail = computed(() => hasFullToolDetail(operation.value) || loadedDetailIsCurrent.value);
const detailAvailable = computed(() => Boolean(operationId.value && operation.value.detailAvailable));

const displayEvent = computed(() => {
	if (!loadedDetailMatchesOperation.value || hasFullToolDetail(operation.value)) return props.event;
	const detail = object(loadedToolDetail.value);
	const currentOperation = operation.value;
	const currentPayload = object(currentOperation.payload);
	const detailPayload = object(detail.payload);
	// A retained body must never roll live status/progress back to its revision.
	const payload = loadedDetailIsCurrent.value
		? {...currentPayload, ...detailPayload}
		: {...detailPayload, ...currentPayload};
	const originalCalls = Array.isArray(props.event?.calls) ? props.event.calls : [];
	const originalCall = object(originalCalls[0]);
	const call = {
		...originalCall,
		id: String(payload.toolCallId || originalCall.id || ""),
		name: String(payload.name || payload.toolName || originalCall.name || "Tool"),
		arguments: String(detailPayload.arguments ?? detailPayload.args ?? payload.arguments ?? payload.args ?? originalCall.arguments ?? ""),
		preview: String(payload.preview || originalCall.preview || ""),
	};
	const calls = originalCalls.length
		? originalCalls.map((item, index) => index === 0 ? call : item)
		: [call];
	const resultPayload = !loadedDetailIsCurrent.value && (hasOwn(currentPayload, "resultText") || hasOwn(currentPayload, "result"))
		? currentPayload : payload;
	const hasResult = hasOwn(resultPayload, "resultText") || hasOwn(resultPayload, "result");
	const rawResult = hasOwn(resultPayload, "resultText") ? resultPayload.resultText : resultPayload.result;
	const result = hasResult ? {
		...object(props.event?.result),
		id: props.event?.result?.id || `op-result-${operationId.value}`,
		role: "tool",
		toolCallId: call.id,
		tool_call_id: call.id,
		name: call.name,
		content: payloadText(rawResult),
		durationMs: Number(payload.durationMs || 0),
	} : (props.event?.result || null);
	return {
		...props.event,
		calls,
		result,
		results: result ? [result] : [],
		operation: loadedDetailIsCurrent.value
			? {...currentOperation, ...detail, payload}
			: {...detail, ...currentOperation, payload},
	};
});
const toolState = computed(() => toolDisplayState(displayEvent.value, props.activeIndex, {includeDetail: props.open}));
const fileIdentity = computed(() => props.detailOnly ? null : toolFileIdentityFor(displayEvent.value, props.conversationUuid));

const baseCompaction = computed(() => {
	const payload = object(displayEvent.value?.operation?.payload);
	const argumentsValue = toolState.value.activeArguments || payload.arguments || payload.args || "";
	return contextCompactionView({
		...payload,
		...parseObject(argumentsValue),
		name: toolState.value.activeToolName || payload.name || toolState.value.title,
		arguments: argumentsValue,
	});
});
const isContextCompaction = computed(() => baseCompaction.value.isCompaction && baseCompaction.value.scope !== "agent");
const rawCompactionResult = computed(() => toolState.value.activeResult
	? String(toolResultText(displayEvent.value, toolState.value.activeResult) || "").trim()
	: "");
const resultIsPreviewOnly = computed(() => Boolean(
	baseCompaction.value.summaryRef
	&& baseCompaction.value.outputPreview
	&& rawCompactionResult.value === baseCompaction.value.outputPreview,
));
const embeddedCompactionOutput = computed(() => baseCompaction.value.output
	|| (rawCompactionResult.value && !resultIsPreviewOnly.value ? rawCompactionResult.value : ""));
const resolvedCompaction = computed(() => contextCompactionView({
	...baseCompaction.value,
	...(loadedCompaction.value || {}),
	name: "ContextCompaction",
}));
const compactionOutput = computed(() => String(loadedCompaction.value?.compactedOutput || embeddedCompactionOutput.value || ""));
const compactionPreview = computed(() => baseCompaction.value.outputPreview
	|| (resultIsPreviewOnly.value ? rawCompactionResult.value : ""));

function formatPayload(value) {
	const raw = String(value ?? "").trim();
	if (!raw) return {content: "", language: ""};
	try {
		return {content: JSON.stringify(JSON.parse(raw), null, 2), language: "json"};
	} catch {
		return {content: raw, language: ""};
	}
}

const argumentsPayload = computed(() => toolArgumentsRawPayload(
	toolState.value.activeToolName,
	toolState.value.activeArguments,
));
const argumentsHtml = computed(() => highlightCodeHtml(argumentsPayload.value.content, argumentsPayload.value.language));
const resultSource = computed(() => isContextCompaction.value
	? (compactionOutput.value || compactionPreview.value || "")
	: (toolState.value.activeResult ? toolResultText(displayEvent.value, toolState.value.activeResult) : ""));
const resultPayload = computed(() => formatPayload(resultSource.value));
const editDiff = computed(() => serversEditDiff(toolState.value.activeToolName, toolState.value.activeArguments, resultSource.value));
const editDiffHtml = computed(() => editDiff.value ? highlightCodeHtml(editDiff.value, "diff") : "");
const resultHtml = computed(() => highlightCodeHtml(resultPayload.value.content, resultPayload.value.language));
const agentInfo = computed(() => agentInfoResultView(toolState.value.activeToolName, resultSource.value));
const toolDetailNotice = computed(() => {
	if (isContextCompaction.value) return "";
	return toolDetailError.value ? `工具详情读取失败：${toolDetailError.value}` : "";
});
const toolDetailNoticeIsError = computed(() => Boolean(!isContextCompaction.value && toolDetailError.value));
const resultNotice = computed(() => {
	if (isContextCompaction.value) {
		if (compactionLoading.value) return "正在读取完整压缩摘要…";
		if (compactionError.value) return `完整摘要读取失败：${compactionError.value}`;
		return resolvedCompaction.value.emptyOutputText;
	}
	if (toolDetailError.value) return `工具详情读取失败：${toolDetailError.value}`;
	return "等待工具结果…";
});
const resultNoticeIsError = computed(() => Boolean(
	(isContextCompaction.value && compactionError.value)
	|| (!isContextCompaction.value && toolDetailError.value),
));

function payloadMeta(payload) {
	const content = String(payload?.content || "");
	if (!content) return "";
	return `${payload?.language === "json" ? "JSON" : "文本"} · ${content.length.toLocaleString()} 字符`;
}

async function copyPayload(payload, key) {
	if (!payload?.content) return;
	try {
		await copyTextToClipboard(payload.content);
		copiedPayload.value = key;
		if (copiedPayloadTimer) window.clearTimeout(copiedPayloadTimer);
		copiedPayloadTimer = window.setTimeout(() => { copiedPayload.value = ""; }, 1400);
	} catch {
		copiedPayload.value = "";
	}
}

onBeforeUnmount(() => {
	if (copiedPayloadTimer) window.clearTimeout(copiedPayloadTimer);
});

async function loadToolDetail() {
	const operationIdValue = operationId.value;
	const requestedRevision = operationRevision.value;
	const requestedLiveRev = operationLiveRev.value;
	const conversationUuid = String(props.conversationUuid || "").trim();
	const matchesRequest = () => operationId.value === operationIdValue
		&& String(props.conversationUuid || "").trim() === conversationUuid;
	if (
		!props.open
		|| !detailAvailable.value
		|| hasLoadedToolDetail.value
		|| isContextCompaction.value
		|| !conversationUuid
		|| conversationUuid.startsWith("local:")
		|| toolDetailLoading.value
	) return;
	toolDetailLoading.value = true;
	toolDetailError.value = "";
	let retryForNewRevision = false;
	try {
		const requestDetail = async () => {
			const data = await Api.conversationOperationDetail(conversationUuid, operationIdValue);
			if (data?.ok === false) throw new Error(data.error || "工具详情读取失败");
			return object(data?.operation);
		};
		const detail = toolDetailCache
			? await toolDetailCache.load({
				conversationUuid,
				operationId: operationIdValue,
				revision: requestedRevision,
				liveRev: requestedLiveRev,
				loader: requestDetail,
			})
			: await requestDetail();
		if (!matchesRequest() || String(detail.opId || "") !== operationIdValue) return;
		if (Number(detail.revision || 0) < operationRevision.value || Number(detail.revision || 0) < requestedRevision) {
			retryForNewRevision = true;
			return;
		}
		loadedToolDetail.value = detail;
	} catch (error) {
		if (matchesRequest()) toolDetailError.value = apiError(error);
	} finally {
		toolDetailLoading.value = false;
		if ((retryForNewRevision || !matchesRequest()) && props.open) void loadToolDetail();
	}
}

async function loadCompactionOutput() {
	const summaryId = String(baseCompaction.value.summaryId || "").trim();
	const conversationUuid = String(props.conversationUuid || "").trim();
	if (!props.open || !isContextCompaction.value || embeddedCompactionOutput.value || !/^\d+$/.test(summaryId)) return;
	if (!conversationUuid || conversationUuid.startsWith("local:") || compactionLoading.value) return;
	if (loadedCompactionSummaryId.value === summaryId && loadedCompaction.value) return;
	compactionLoading.value = true;
	compactionError.value = "";
	try {
		const data = await Api.conversationCompaction(conversationUuid, summaryId);
		if (data?.ok === false) throw new Error(data.error || "压缩摘要读取失败");
		if (String(baseCompaction.value.summaryId || "") !== summaryId) return;
		loadedCompaction.value = data;
		loadedCompactionSummaryId.value = summaryId;
	} catch (error) {
		compactionError.value = apiError(error);
	} finally {
		compactionLoading.value = false;
	}
}

watch([() => props.conversationUuid, operationId], () => {
	loadedToolDetail.value = null;
	toolDetailError.value = "";
});

watch([() => props.open, () => props.conversationUuid, operationId, operationRevision, operationLiveRev, detailAvailable, isContextCompaction], () => {
	void loadToolDetail();
}, {immediate: true});

watch(() => baseCompaction.value.summaryId, (summaryId, previousSummaryId) => {
	if (String(summaryId || "") === String(previousSummaryId || "")) return;
	loadedCompaction.value = null;
	loadedCompactionSummaryId.value = "";
	compactionError.value = "";
});

watch(() => [props.open, baseCompaction.value.summaryId, baseCompaction.value.summaryRef, embeddedCompactionOutput.value], () => {
	void loadCompactionOutput();
}, {immediate: true});

function onToggle(event) {
	emit("toggle", event);
}

function selectCallTab(index) {
	emit("select-tab", index);
}

function openFile(event) {
	if (fileIdentity.value) openArtifactPreview(fileIdentity.value, "", event.currentTarget);
}
const workItems = useWorkItems();
const workItemNumber = computed(() => {
	const call = displayEvent.value?.calls?.[0];
	if (props.detailOnly || !workItems || !call || call.name !== "WorkItem") return "";
	return workItemCallNumber(call.arguments || "", displayEvent.value?.result?.content || "");
});

</script>

<template>
	<details class="tool-event" :class="[`tool-${toolState.status}`, {'detail-only': props.detailOnly}]" :open="open" @toggle="onToggle">
		<summary :class="{'tool-summary-hidden': props.detailOnly}">
			<span class="tool-icon"><component :is="toolState.icon"/></span>
			<span class="tool-name">{{ toolState.title }}</span>
			<span class="disclosure-icon"><ArrowRight/></span>
			<span class="tool-preview" :class="{'has-file-open': fileIdentity}">{{ toolState.preview }}</span>
			<button v-if="fileIdentity" type="button" class="tool-file-open" title="打开文件" :aria-label="`打开文件：${toolState.preview}`" @click.stop.prevent="openFile"><View/></button>
			<button v-else-if="workItemNumber" type="button" class="tool-file-open" title="打开任务" :aria-label="`打开任务 #${workItemNumber}`" @click.stop.prevent="workItems.open(workItemNumber)"><View/></button>
		</summary>
		<div v-if="open" class="tool-detail" tabindex="0" aria-label="工具详情，可滚动">
			<div v-if="toolState.isBatch" class="tool-call-selector" role="tablist" aria-label="选择工具调用">
				<button
					v-for="(label, idx) in toolState.tabLabels"
					:key="idx"
					type="button"
					role="tab"
					:aria-selected="activeIndex === idx"
					:class="{active: activeIndex === idx}"
					@click="selectCallTab(idx)"
				>
					{{ label }}
				</button>
			</div>

			<p v-if="toolDetailNotice" class="tool-detail-notice" :class="{'is-error': toolDetailNoticeIsError}">{{ toolDetailNotice }}</p>

			<section v-if="agentInfo.isAgentInfo && agentInfo.hasData" class="agent-info-readonly" aria-label="Agent 只读实例信息">
				<header><div><strong>实例信息</strong><span>AgentInfo 返回的只读快照</span></div><em>只读</em></header>
				<div class="agent-info-session">
					<span><b>{{ agentInfo.legacy ? '兼容记录' : '实例' }}</b><code :title="agentInfo.session.agentId">{{ agentInfo.instanceLabel }}</code></span>
					<span><b>状态</b>{{ agentInfo.availabilityLabel }}</span>
					<span v-if="agentInfo.session.turnCount"><b>指派</b>{{ agentInfo.session.turnCount }} 轮</span>
					<span v-if="agentInfo.session.contextRevision"><b>上下文</b>r{{ agentInfo.session.contextRevision }}</span>
					<span v-if="agentInfo.session.continuationBlocker"><b>续接限制</b>{{ agentInfo.session.continuationBlocker }}</span>
				</div>
				<div v-if="agentInfo.tasks.length" class="agent-info-tasks">
					<div v-for="task in agentInfo.tasks" :key="task.taskUuid">
						<span>{{ task.sessionTurn ? `第 ${task.sessionTurn} 次指派` : '单次记录' }}</span>
						<strong>{{ task.title }}</strong>
						<em :class="task.statusView.tone">{{ task.statusView.label }}</em>
						<small><code :title="task.taskUuid">{{ shortAgentId(task.taskUuid) }}</code> · {{ task.grantedTools.length ? task.grantedTools.join(' · ') : '能力未记录' }} · {{ task.contextSource.label }}</small>
					</div>
				</div>
			</section>

			<section v-if="!isContextCompaction" class="tool-payload-section" aria-label="调用参数">
				<header class="tool-payload-heading">
					<span class="tool-payload-title">调用参数</span>
					<span v-if="argumentsPayload.content" class="tool-payload-meta">{{ payloadMeta(argumentsPayload) }}</span>
					<button
						v-if="argumentsPayload.content"
						type="button"
						class="tool-payload-copy"
						@click.stop="copyPayload(argumentsPayload, 'arguments')"
					>{{ copiedPayload === 'arguments' ? '已复制' : '复制' }}</button>
				</header>
				<div v-if="argumentsPayload.content" class="tool-payload-code" tabindex="0" aria-label="调用参数正文，可滚动">
					<pre><code class="hljs" :class="argumentsPayload.language ? `language-${argumentsPayload.language}` : ''" v-html="argumentsHtml"></code></pre>
				</div>
				<p v-else class="tool-payload-empty">无调用参数</p>
			</section>

			<section v-if="editDiff" class="tool-payload-section" aria-label="文件差异">
				<header class="tool-payload-heading"><span class="tool-payload-title">文件差异</span></header>
				<div class="tool-payload-code" tabindex="0" aria-label="文件差异正文，可滚动">
					<pre><code class="hljs language-diff" v-html="editDiffHtml"></code></pre>
				</div>
			</section>

			<section class="tool-payload-section" :class="{'context-detail-section': isContextCompaction}" aria-label="返回结果">
				<div v-if="isContextCompaction && resolvedCompaction.strategy === 'model_summary'" class="context-detail-facts"><p v-for="fact in resolvedCompaction.detailFacts" :key="fact">{{ fact }}</p></div>
				<header class="tool-payload-heading">
					<span class="tool-payload-title">{{ isContextCompaction ? (resolvedCompaction.strategy === 'sliding_window' ? '窗口变化' : '摘要正文') : '返回结果' }}</span>
					<span v-if="resultPayload.content" class="tool-payload-meta">{{ payloadMeta(resultPayload) }}</span>
					<button
						v-if="resultPayload.content"
						type="button"
						class="tool-payload-copy"
						@click.stop="copyPayload(resultPayload, 'result')"
					>{{ copiedPayload === 'result' ? '已复制' : '复制' }}</button>
				</header>
				<div v-if="resultPayload.content" class="tool-payload-code" tabindex="0" aria-label="返回结果正文，可滚动">
					<pre><code class="hljs" :class="resultPayload.language ? `language-${resultPayload.language}` : ''" v-html="resultHtml"></code></pre>
				</div>
				<p v-else class="tool-payload-empty" :class="{'is-error': resultNoticeIsError}" aria-live="polite">{{ resultNotice }}</p>
			</section>
		</div>
	</details>
</template>

<style scoped>
.tool-event > summary.tool-summary-hidden { display: none; }
.tool-event.detail-only { margin: 0; }
.tool-event.detail-only > .tool-detail { border-top: 0; }
.context-detail-facts { display: grid; gap: 5px; margin-bottom: 14px; color: var(--ob-text-subtle); font-size: 13px; line-height: 1.6; }
.context-detail-section .tool-payload-title { font-size: 14px; }
.context-detail-section .tool-payload-code pre { font-size: 14px; line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; }
.context-detail-section .tool-payload-meta, .context-detail-section .tool-payload-copy, .context-detail-section .tool-payload-empty { font-size: 13px; }
.tool-event {
	margin: 0.42rem 0;
	border: 1px solid var(--ob-border);
	border-radius: 9px;
	background: var(--ob-surface);
	color: var(--ob-text);
	font-size: 12px;
	overflow: hidden;
	box-shadow: none;
}

.tool-event summary {
	display: flex;
	align-items: center;
	gap: 0.46rem;
	cursor: pointer;
	user-select: none;
	list-style: none;
	padding: 0.38rem 0.55rem;
}

.tool-event summary::-webkit-details-marker {
	display: none;
}

.disclosure-icon {
	display: none;
	width: 1rem;
	height: 1rem;
	flex: 0 0 auto;
	place-items: center;
	color: var(--ob-text-subtle);
}

summary:hover > .disclosure-icon,
summary:focus-visible > .disclosure-icon,
details[open] > summary > .disclosure-icon {
	display: grid;
}

.disclosure-icon svg {
	width: .72rem;
	height: .72rem;
	transition: transform .14s ease;
}

details[open] > summary > .disclosure-icon svg {
	transform: rotate(90deg);
}

details[open] > summary > .disclosure-icon {
	color: var(--ob-violet);
}

.tool-icon {
	display: grid;
	width: 1.25rem;
	flex: 0 0 auto;
	place-items: center;
	color: var(--ob-text-subtle);
}

.tool-icon svg {
	width: 0.95rem;
	height: 0.95rem;
}

.tool-name {
	font-weight: 600;
	color: var(--ob-text-strong);
	white-space: nowrap;
}

.tool-preview {
	min-width: 0;
	flex: 1 1 auto;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	color: var(--ob-text-subtle);
}

.tool-detail {
	border-top: 1px solid var(--ob-border);
	background: transparent;
	padding: 0.5rem 0.58rem;
}

.compaction-facts { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 7px; }
.compaction-facts span { border: 1px solid var(--ob-border); border-radius: 999px; background: var(--ob-surface); padding: 2px 7px; color: var(--ob-text-subtle); font-size: 10px; }
.compaction-facts .compaction-summary-id { max-width: 100%; overflow: hidden; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; text-overflow: ellipsis; white-space: nowrap; }
.compaction-load-state { margin-bottom: 6px; color: var(--ob-text-subtle); font-size: 10.5px; }
.compaction-load-state.is-error { color: var(--ob-danger); }
.compaction-preview > strong { display: block; margin-bottom: 5px; color: var(--ob-warning); font-size: 10.5px; }

.tool-section + .tool-section {
	margin-top: 0.55rem;
}

.tool-section-title {
	display: inline-flex;
	align-items: center;
	gap: 0.28rem;
	margin-bottom: 0.35rem;
	color: var(--ob-text-subtle);
	font-size: 10.5px;
	font-weight: 700;
	letter-spacing: .04em;
	text-transform: uppercase;
}

.tool-section-title svg {
	width: 0.82rem;
	height: 0.82rem;
}

.tool-arg-line pre {
	max-height: 160px;
	overflow: auto;
	margin: 0 0 0.42rem;
	border: 0;
	border-left: 2px solid var(--ob-border);
	border-radius: 0;
	background: transparent;
	padding: 0.18rem 0 0.18rem 0.55rem;
	white-space: pre-wrap;
	color: var(--ob-text);
}

.tool-result-tabbar {
	display: flex;
	flex-wrap: wrap;
	gap: .28rem;
	margin-bottom: .42rem;
}

.tool-result-tabbar button {
	border: 1px solid var(--ob-border);
	border-radius: 999px;
	background: var(--ob-surface);
	padding: .16rem .5rem;
	color: var(--ob-text-subtle);
	font-size: 10.5px;
	font-weight: 700;
	cursor: pointer;
}

.tool-result-tabbar button.active {
	border-color: rgb(var(--ob-blue-rgb) / 0.23);
	background: var(--ob-blue-soft);
	color: var(--ob-blue);
}

.tool-result {
	max-height: 360px;
	overflow: auto;
	border: 0;
	border-left: 2px solid var(--ob-border);
	border-radius: 0;
	background: transparent;
	padding: 0.1rem 0 0.1rem 0.6rem;
	box-shadow: none;
}

.tool-result-empty {
	border: 1px dashed var(--ob-border);
	border-radius: 8px;
	background: transparent;
	padding: 0.55rem;
	color: var(--ob-text-muted);
}

/* Conversation process annotations: intentionally quiet, inline, and non-card-like. */
.tool-event {
	border: 0;
	border-radius: 0;
	background: transparent;
	box-shadow: none;
	overflow: visible;
	margin: .16rem 0;
	color: var(--ob-text-subtle);
	font-size: 11.5px;
}

.tool-event summary {
	display: flex;
	align-items: center;
	gap: .34rem;
	max-width: 100%;
	min-width: 0;
	min-height: 1.45rem;
	padding: .04rem 0;
	color: var(--ob-text-subtle);
}

.tool-icon {
	width: .92rem;
	height: .92rem;
	color: var(--ob-text-muted);
}

.tool-icon svg {
	width: .78rem;
	height: .78rem;
	color: currentColor;
}

.tool-name {
	display: block;
	min-width: auto;
	max-width: none;
	flex: 0 0 auto;
	overflow: visible;
	color: var(--ob-text-subtle);
	font-weight: 520;
	letter-spacing: 0;
	text-overflow: clip;
	white-space: nowrap;
}

.tool-preview {
	color: var(--ob-text-muted);
}

/* Keep the button right after the file name instead of at the far edge. */
.tool-preview.has-file-open {
	flex: 0 1 auto;
}

.tool-file-open {
	position: relative;
	display: grid;
	width: 1.15rem;
	height: 1.15rem;
	flex: 0 0 auto;
	place-items: center;
	border: 0;
	border-radius: 5px;
	background: transparent;
	padding: 0;
	color: var(--ob-text-muted);
	cursor: pointer;
}

.tool-file-open svg {
	width: .82rem;
	height: .82rem;
}

.tool-file-open::after {
	content: "";
	position: absolute;
	inset: -6px;
}

.tool-file-open:hover {
	color: var(--ob-text);
	background: var(--ob-hover);
}

.tool-running > summary .tool-name {
	color: var(--ob-text);
}

.tool-running > summary .tool-preview {
	color: var(--ob-text-muted);
}

.tool-running > summary .tool-icon {
	animation: toolLivePulse 1.85s ease-in-out infinite;
	transform-origin: center;
	will-change: opacity, transform;
}

.tool-detail {
	box-sizing: border-box;
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	min-width: 0;
	max-width: 100%;
	gap: .72rem;
	margin: .22rem 0 .34rem;
	border: 1px solid var(--ob-border);
	padding: .12rem .72rem;
}

.tool-call-selector {
	display: flex;
	min-width: 0;
	gap: .28rem;
	overflow-x: auto;
	border-bottom: 1px solid var(--ob-border);
	padding: 0 0 .36rem;
}

.tool-call-selector button {
	flex: 0 0 auto;
	border: 0;
	border-bottom: 1px solid transparent;
	background: transparent;
	padding: .08rem .04rem .16rem;
	color: var(--ob-text-muted);
	font-size: 10.5px;
	font-weight: 560;
	cursor: pointer;
}

.tool-call-selector button:hover,
.tool-call-selector button:focus-visible,
.tool-call-selector button.active {
	color: var(--ob-text);
}

.tool-call-selector button.active {
	border-bottom-color: var(--ob-violet);
}

.tool-call-selector button:focus-visible,
.tool-payload-copy:focus-visible {
	outline: 2px solid rgb(var(--ob-violet-rgb) / 0.18);
	outline-offset: 2px;
}

.tool-detail-notice,
.tool-payload-empty {
	min-width: 0;
	margin: 0;
	color: var(--ob-text-muted);
	font-size: 10.5px;
	line-height: 1.5;
}

.tool-detail-notice.is-error,
.tool-payload-empty.is-error {
	color: var(--ob-danger);
}

.agent-info-readonly { display: grid; min-width: 0; gap: 7px; border: 1px solid var(--ob-border); border-radius: 9px; background: var(--ob-surface); padding: 8px 9px; }
.agent-info-readonly > header { display: flex; min-width: 0; align-items: center; justify-content: space-between; gap: 8px; }
.agent-info-readonly > header > div { display: flex; min-width: 0; align-items: baseline; gap: 6px; }
.agent-info-readonly > header strong { color: var(--ob-text); font-size: 11px; }
.agent-info-readonly > header span { overflow: hidden; color: var(--ob-text-muted); font-size: 9.5px; text-overflow: ellipsis; white-space: nowrap; }
.agent-info-readonly > header em { flex: 0 0 auto; border: 1px solid var(--ob-border); border-radius: 999px; background: var(--ob-header); padding: 1px 6px; color: var(--ob-text-subtle); font-size: 9px; font-style: normal; }
.agent-info-session { display: flex; min-width: 0; flex-wrap: wrap; gap: 4px; }
.agent-info-session > span { display: inline-flex; min-width: 0; max-width: 100%; align-items: center; gap: 4px; border-radius: 6px; background: var(--ob-surface); padding: 3px 6px; color: var(--ob-text); font-size: 9.5px; }
.agent-info-session b { color: var(--ob-text-muted); font-size: 8.5px; font-weight: 650; }
.agent-info-session code, .agent-info-tasks code { overflow: hidden; color: inherit; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: inherit; text-overflow: ellipsis; white-space: nowrap; }
.agent-info-tasks { display: grid; min-width: 0; max-height: min(220px, 28vh); gap: 4px; overflow-x: hidden; overflow-y: auto; padding-right: 3px; scrollbar-color: var(--ob-scrollbar) transparent; scrollbar-width: thin; }
.agent-info-tasks > div { display: grid; min-width: 0; grid-template-columns: max-content minmax(0, 1fr) max-content; align-items: center; gap: 5px; border-top: 1px solid var(--ob-border); padding-top: 5px; }
.agent-info-tasks span, .agent-info-tasks small { color: var(--ob-text-muted); font-size: 9px; }
.agent-info-tasks strong { overflow: hidden; color: var(--ob-text); font-size: 10px; font-weight: 620; text-overflow: ellipsis; white-space: nowrap; }
.agent-info-tasks em { border-radius: 999px; background: var(--ob-surface-soft); padding: 1px 5px; color: var(--ob-text-subtle); font-size: 8.5px; font-style: normal; }
.agent-info-tasks em.ok { background: var(--ob-success-soft); color: var(--ob-success); }
.agent-info-tasks em.error { background: var(--ob-danger-soft); color: var(--ob-danger); }
.agent-info-tasks em.running { background: var(--ob-blue-soft); color: var(--ob-blue); }
.agent-info-tasks small { grid-column: 1 / -1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.tool-payload-section {
	display: grid;
	grid-template-columns: minmax(0, 1fr);
	min-width: 0;
	gap: .32rem;
}

.tool-payload-heading {
	display: flex;
	min-width: 0;
	align-items: baseline;
	gap: .38rem;
}

.tool-payload-title {
	flex: 0 0 auto;
	color: var(--ob-text-subtle);
	font-size: 10px;
	font-weight: 620;
	letter-spacing: .035em;
}

.tool-payload-meta {
	min-width: 0;
	margin-left: auto;
	overflow: hidden;
	color: var(--ob-text-muted);
	font-size: 9.5px;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.tool-payload-copy {
	margin-left: auto;
	border: 0;
	background: transparent;
	padding: 0;
	color: var(--ob-text-muted);
	font-size: 9.5px;
	cursor: pointer;
}

.tool-payload-meta + .tool-payload-copy {
	margin-left: 0;
}

.tool-payload-copy:hover {
	color: var(--ob-text);
}

.tool-payload-code {
	box-sizing: border-box;
	min-width: 0;
	max-width: 100%;
	min-height: 0;
	max-height: min(280px, 34vh);
	overflow: auto;
	border: 1px solid var(--ob-border);
	border-radius: 7px;
	background: var(--ob-code-bg);
	scrollbar-color: var(--ob-scrollbar) transparent;
	scrollbar-width: thin;
}

.tool-payload-code pre {
	margin: 0;
	padding: .56rem .64rem;
	white-space: pre;
}

.tool-payload-code code.hljs {
	display: block;
	width: max-content;
	min-width: 100%;
	background: transparent;
	padding: 0;
	color: var(--ob-text);
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
	font-size: 10.5px;
	line-height: 1.55;
	tab-size: 4;
}

/* A pre's intrinsic width must scroll inside its frame, not size the grid.
   Compaction prose wraps on both desktop and phone. */
.context-detail-section .tool-payload-code code.hljs { width: auto; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 760px), (hover: none) and (pointer: coarse) {
	.tool-detail { grid-auto-rows: max-content; align-content: start; max-height: min(480px, calc(var(--mobile-viewport-height, 100dvh) * .65)); overflow: auto; padding: 10px; gap: 12px; border-radius: 12px; background: var(--el-bg-color-overlay); -webkit-overflow-scrolling: touch; scrollbar-width: thin; }
	.tool-payload-section { align-content: start; }
	/* Wrapped payloads grow inside the bounded detail panel; only that panel scrolls vertically. */
	.tool-payload-code { max-height: none; overflow: visible; }
	.agent-info-tasks { max-height: none; overflow-x: visible; overflow-y: visible; }
	.tool-payload-code pre { white-space: pre-wrap; overflow-wrap: anywhere; }
	.tool-payload-code code.hljs { width: auto; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
	.tool-payload-heading { flex-wrap: wrap; }
	.tool-payload-header { gap: 6px; }
	.tool-payload-code { border-radius: 9px; }
	.tool-payload-code pre { padding: 9px; }
	.tool-payload-copy { min-height: 32px; min-width: 36px; }
}

@keyframes toolLivePulse {
	0%, 100% {
		opacity: .58;
		transform: scale(.92);
	}
	45% {
		opacity: .96;
		transform: scale(1.04);
	}
}
</style>

<style>
/* OpenBear system dark theme */
html.dark .tool-detail {
		border-color: var(--ob-border);
	}
html.dark .tool-call-selector button.active {
		border-bottom-color: rgb(var(--ob-blue-rgb) / 0.52);
	}
html.dark .tool-call-selector button:focus-visible,
html.dark .tool-payload-copy:focus-visible {
		outline: 2px solid rgb(var(--ob-blue-rgb) / 0.18);
	}
</style>
