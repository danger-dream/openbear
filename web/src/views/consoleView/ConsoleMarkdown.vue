<script setup>
import {computed, onBeforeUnmount, ref, watch} from "vue";
import {renderMarkdown} from "./markdown.js";
import {markdownLibsVersion} from "./markdownLibs.js";
import {LIVE_CARET, renderLiveParagraph} from "./liveParagraph.js";
import "./markdownLibsVue.js";
import {vMarkdownHtml} from "./markdownDom.js";
import {artifactFromUrl, openArtifactPreview} from "../../artifacts/artifactFiles.js";
import {onArtifactDownload} from "../../artifacts/artifactDownload.js";
import ImageLightbox from "../../artifacts/ImageLightbox.vue";
import {referenceFromUrl, referenceKey} from "../../references/codec.js";

const props = defineProps({
	text: {type: String, default: ""},
	artifactCards: {type: Boolean, default: true},
	referenceBundleId: {type: String, default: ""},
	references: {type: Array, default: () => []},
	tag: {type: String, default: "div"},
	live: {type: Boolean, default: false},
	liveIntervalMs: {type: Number, default: 32},
});

const SOFT_PUNCT = new Set(["，", "、", "；", "：", ",", ";", ":"]);
const HARD_PUNCT = new Set(["。", "！", "？", ".", "!", "?"]);
const CLOSE_PUNCT = new Set([")", "]", "}", "）", "】", "》", "」", "』", "”", "’", "\""]);
const componentTag = computed(() => props.tag || "div");
const displayedText = ref(String(props.text || ""));
const imageViewerOpen = ref(false);
const imageViewerUrls = ref([]);
const imageViewerIndex = ref(0);
let liveTimer = 0;
let liveParagraph = null;
let liveFrame = 0;
let lastLivePaintAt = 0;
let livePauseUntil = 0;
let fenceCacheSource = "";
let fenceCacheIndex = 0;
let fenceCacheCount = 0;

function nowMs() {
	return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function cancelLivePaint() {
	liveParagraph = null;
	if (liveTimer) window.clearTimeout(liveTimer);
	if (liveFrame) window.cancelAnimationFrame(liveFrame);
	liveTimer = 0;
	liveFrame = 0;
	livePauseUntil = 0;
	fenceCacheSource = "";
	fenceCacheIndex = 0;
	fenceCacheCount = 0;
}

function codeFenceOpenAt(text, index) {
	if (text !== fenceCacheSource || index < fenceCacheIndex) {
		fenceCacheSource = text;
		fenceCacheIndex = 0;
		fenceCacheCount = 0;
	}
	let pos = fenceCacheIndex;
	while (pos < index) {
		const next = text.indexOf("```", pos);
		if (next < 0) {
			fenceCacheIndex = Math.max(fenceCacheIndex, index);
			return fenceCacheCount % 2 === 1;
		}
		if (next + 3 > index) {
			fenceCacheIndex = Math.max(fenceCacheIndex, pos);
			return fenceCacheCount % 2 === 1;
		}
		const lineStart = next === 0 || text[next - 1] === "\n";
		if (lineStart) fenceCacheCount += 1;
		pos = next + 3;
	}
	fenceCacheIndex = Math.max(fenceCacheIndex, index);
	return fenceCacheCount % 2 === 1;
}

function isAsciiWordChar(ch) {
	return /[A-Za-z0-9_$-]/.test(ch || "");
}

function stepForBacklog(backlog, inCode) {
	if (backlog <= 0) return 0;
	if (inCode) {
		if (backlog > 4000) return 1200;
		if (backlog > 1200) return 420;
		if (backlog > 300) return 140;
		return Math.min(72, Math.max(18, Math.ceil(backlog * 0.5)));
	}
	if (backlog > 5000) return 1100;
	if (backlog > 1600) return 380;
	if (backlog > 650) return 150;
	if (backlog > 220) return 64;
	if (backlog > 80) return 24;
	if (backlog > 24) return 8;
	return Math.min(4, Math.max(1, Math.ceil(backlog * 0.38)));
}

function naturalBoundary(target, from, rawStep, {backlog, inCode} = {}) {
	let to = Math.min(target.length, from + Math.max(1, rawStep));
	if (to >= target.length || inCode || backlog > 220) return to;
	while (to < target.length && CLOSE_PUNCT.has(target[to]) && to - from <= rawStep + 3) to += 1;
	if (to < target.length && SOFT_PUNCT.has(target[to]) && to - from <= rawStep + 2) to += 1;
	if (to < target.length && HARD_PUNCT.has(target[to]) && to - from <= rawStep + 2) to += 1;
	if (isAsciiWordChar(target[to - 1]) && isAsciiWordChar(target[to])) {
		const maxWordEnd = Math.min(target.length, to + 18);
		while (to < maxWordEnd && isAsciiWordChar(target[to])) to += 1;
	}
	return to;
}

// Reveal a link destination at once: a typed-out URL is noise, and a partial
// one would be requested or shown as raw text before it is complete.
const LINK_DESTINATION_RE = /[^\s)]*/y;
function linkDestinationBoundary(target, from, to) {
	const open = target.lastIndexOf("](", to - 1);
	if (open < 0 || open + 2 > to) return to;
	LINK_DESTINATION_RE.lastIndex = open + 2;
	const destEnd = open + 2 + LINK_DESTINATION_RE.exec(target)[0].length;
	if (destEnd < to) return to;
	if (target[destEnd] === ")") return destEnd + 1;
	if (destEnd === target.length) return Math.max(from, open + 2);
	return to;
}

function pauseForSlice(text, target) {
	const backlog = target.length - text.length;
	if (backlog > 180 || codeFenceOpenAt(target, text.length)) return 0;
	const last = text[text.length - 1] || "";
	const prev = text[text.length - 2] || "";
	if (last === "\n" && prev === "\n") return 96;
	if (last === "\n") return 46;
	if (HARD_PUNCT.has(last)) return 58;
	if (SOFT_PUNCT.has(last)) return 26;
	return 0;
}

function nextLiveSlice(current, target) {
	if (!target.startsWith(current)) return target;
	const backlog = target.length - current.length;
	if (backlog <= 0) return current;
	const inCode = codeFenceOpenAt(target, current.length);
	const rawStep = stepForBacklog(backlog, inCode);
	const to = linkDestinationBoundary(target, current.length, naturalBoundary(target, current.length, rawStep, {backlog, inCode}));
	return target.slice(0, to);
}

function paintLiveText() {
	liveFrame = 0;
	const now = nowMs();
	if (now < livePauseUntil) {
		scheduleLivePaint(livePauseUntil - now);
		return;
	}
	lastLivePaintAt = now;
	const target = String(props.text || "");
	if (!props.live) {
		displayedText.value = target;
		return;
	}
	const current = displayedText.value;
	const next = nextLiveSlice(current, target);
	displayedText.value = next;
	// No progress means an unfinished link destination holds the slice; only
	// more text can release it, and the text watcher reschedules then.
	if (next !== target && next !== current) {
		livePauseUntil = now + pauseForSlice(next, target);
		scheduleLivePaint(Math.max(0, livePauseUntil - now));
	}
}

function scheduleLivePaint(delayMs = 0) {
	if (liveTimer || liveFrame) return;
	const interval = Math.max(16, Number(props.liveIntervalMs || 32));
	const wait = Math.max(Number(delayMs || 0), interval - (nowMs() - lastLivePaintAt), 0);
	liveTimer = window.setTimeout(() => {
		liveTimer = 0;
		liveFrame = window.requestAnimationFrame(paintLiveText);
	}, wait);
}

watch(() => [props.text, props.live, props.liveIntervalMs], () => {
	const target = String(props.text || "");
	if (!props.live) {
		cancelLivePaint();
		displayedText.value = target;
		return;
	}
	if (!target.startsWith(displayedText.value) || displayedText.value.length > target.length) {
		cancelLivePaint();
		displayedText.value = target;
		if (displayedText.value !== target) scheduleLivePaint();
		return;
	}
	if (displayedText.value !== target) scheduleLivePaint();
}, {immediate: true});

onBeforeUnmount(cancelLivePaint);

function appendLiveCaret(rendered) {
	if (!rendered || !props.live || !displayedText.value) return rendered;
	const caret = LIVE_CARET;
	if (rendered.endsWith("</p>\n")) return `${rendered.slice(0, -5)}${caret}</p>\n`;
	let insertAt = -1;
	for (const needle of ["</code>", "</p>", "</li>", "</td>", "</th>", "</blockquote>"]) {
		insertAt = Math.max(insertAt, rendered.lastIndexOf(needle));
	}
	if (insertAt >= 0) return `${rendered.slice(0, insertAt)}${caret}${rendered.slice(insertAt)}`;
	return `${rendered}${caret}`;
}

const html = computed(() => {
	if (!props.live) return renderMarkdown(displayedText.value, {references: props.references});
	liveParagraph = renderLiveParagraph(liveParagraph, displayedText.value, props.references, markdownLibsVersion(), renderMarkdown);
	return appendLiveCaret(liveParagraph.html);
});

function onMarkdownClick(event) {
	const chip = event.target?.closest?.("[data-reference]");
	if (chip) {
		const reference = referenceFromUrl(chip.dataset.reference, chip.dataset.referenceLabel || chip.textContent);
		if (reference) {
			const index = Array.from(event.currentTarget.querySelectorAll('[data-reference]')).indexOf(chip);
			const binding = props.references[index];
			const bundleId = binding?.key === referenceKey(reference) ? binding.bundleId : props.referenceBundleId;
			event.preventDefault(); event.stopPropagation(); window.dispatchEvent(new CustomEvent('openbear:inspect-reference', {detail: {reference, anchor: chip.getBoundingClientRect(), bundleId}}));
		}
		return;
	}
	const img = event.target?.closest?.("img");
	const link = event.target?.closest?.("a[href]");
	if (!img && link && !event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && (!event.button || event.button === 0)) {
		const artifact = artifactFromUrl(link.getAttribute("href"));
		if (artifact?.download) { onArtifactDownload(event, artifact); return; }
		if (artifact) {
			event.preventDefault(); event.stopPropagation();
			openArtifactPreview(artifact, link.textContent.trim(), link);
			return;
		}
	}
	if (!img || img.dataset?.artifactMediaUpgraded) return;
	event.preventDefault();
	event.stopPropagation();
	const root = event.currentTarget;
	const images = Array.from(root?.querySelectorAll?.("img") || []).filter((item) => !item.dataset?.artifactMediaUpgraded && !item.closest?.(".artifact-card"));
	const urls = images.map((item) => item.currentSrc || item.src).filter(Boolean);
	const src = img.currentSrc || img.src || "";
	if (!src) return;
	imageViewerUrls.value = urls.length ? urls : [src];
	imageViewerIndex.value = Math.max(0, imageViewerUrls.value.indexOf(src));
	imageViewerOpen.value = true;
}
</script>

<template>
	<component :is="componentTag" class="bear-md" v-markdown-html="{html, artifactCards}" @click="onMarkdownClick" @keydown="($event.key === 'Enter' || $event.key === ' ') && $event.target?.closest?.('[data-reference]') && onMarkdownClick($event)"></component>
	<ImageLightbox v-if="imageViewerOpen"
	               :url-list="imageViewerUrls"
	               :initial-index="imageViewerIndex"
	               hide-on-click-modal
	               @close="imageViewerOpen = false"/>
</template>

<style scoped>
.bear-md :deep(h1),
.bear-md :deep(h2),
.bear-md :deep(h3),
.bear-md :deep(h4) {
	margin: 0.9rem 0 0.45rem;
	color: var(--ob-text-strong);
	font-weight: 760;
	line-height: 1.35;
}

.bear-md :deep(h1) {
	font-size: 1.28em;
}

.bear-md :deep(h2) {
	font-size: 1.16em;
}

.bear-md :deep(h3) {
	font-size: 1.06em;
}

.bear-md :deep(h4) {
	font-size: 1em;
}

.bear-md {
	min-width: 0;
	max-width: 100%;
	/* A long URL has no natural breakpoints; keep it inside the message bubble. */
	overflow-wrap: anywhere;
}

.bear-md :deep(.md-live-caret) {
	display: inline-block;
	width: 0.48em;
	height: 1.08em;
	margin-left: 0.08em;
	border-radius: 999px;
	background: currentColor;
	opacity: 0.52;
	vertical-align: -0.18em;
	animation: md-live-caret-breathe 1.05s ease-in-out infinite;
}

.bear-md :deep(pre .md-live-caret),
.bear-md :deep(code .md-live-caret) {
	width: 0.46em;
	height: 1em;
	vertical-align: -0.16em;
}

@keyframes md-live-caret-breathe {
	0%, 100% {
		opacity: 0.24;
		transform: translateY(0) scaleY(0.86);
	}
	45% {
		opacity: 0.62;
		transform: translateY(-0.02em) scaleY(1.04);
	}
}

.bear-md :deep(img) {
	display: block;
	width: auto;
	max-width: min(100%, 34rem);
	max-height: min(58vh, 32rem);
	margin: 0.7rem 0;
	border-radius: 14px;
	object-fit: contain;
	box-shadow: var(--ob-shadow-panel);
	cursor: zoom-in;
}

.bear-md :deep(.md-artifact-pending) {
	display: inline-block;
	max-width: 100%;
	padding: 0 0.45em;
	border: 1px dashed var(--ob-border);
	border-radius: 6px;
	color: var(--ob-text-muted);
	font-size: 0.92em;
	vertical-align: baseline;
}

.bear-md :deep(.md-artifact-pending.is-image) {
	margin: 0.35rem 0;
	padding: 0.3rem 0.65rem;
	border-radius: 10px;
}

.bear-md :deep(.md-table-scroll) {
	max-width: 100%;
	margin: 0.72rem 0;
	overflow-x: auto;
	overflow-y: hidden;
	scrollbar-width: thin;
}

.bear-md :deep(table) {
	width: max-content;
	min-width: 100%;
	max-width: none;
	border-collapse: collapse;
	border-spacing: 0;
	font-size: 12px;
}

.bear-md :deep(th),
.bear-md :deep(td) {
	border: 1px solid var(--ob-border);
	padding: 0.42rem 0.55rem;
	vertical-align: top;
	line-height: 1.55;
}

.bear-md :deep(th) {
	background: var(--ob-surface-soft);
	color: var(--ob-text);
	font-weight: 740;
	white-space: nowrap;
}

.bear-md :deep(td) {
	background: var(--ob-surface);
	color: var(--ob-text);
}

.bear-md :deep(tr:nth-child(even) td) {
	background: var(--ob-bg);
}

.bear-md :deep(hr) {
	margin: 0.95rem 0;
	border: 0;
	border-top: 1px solid var(--ob-border);
}

.bear-md :deep(.hljs) {
	background: transparent;
	color: var(--ob-text);
	padding: 0;
}

.bear-md :deep(p) {
	margin: 0.55rem 0;
}

.bear-md :deep(p:first-child) {
	margin-top: 0;
}

.bear-md :deep(p:last-child) {
	margin-bottom: 0;
}

.bear-md :deep(pre) {
	margin: 0.75rem 0;
	max-width: none;
	overflow: auto;
	border-radius: 9px;
	background: var(--ob-code-bg);
	padding: 0.85rem;
	border: 1px solid var(--ob-border);
	color: var(--ob-text);
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
	font-size: 13.5px;
	line-height: 1.62;
	scrollbar-width: thin;
}

.bear-md :deep(code) {
	border-radius: 5px;
	background: var(--ob-code-bg);
	padding: 0.1rem 0.3rem;
	color: var(--ob-text);
	font-size: 0.9em;
}

.bear-md :deep(pre code) {
	background: transparent;
	padding: 0;
	color: inherit;
	font-family: inherit;
	font-size: inherit;
	line-height: inherit;
}

.bear-md :deep(.md-code-block) {
	position: relative;
	margin: 0.75rem 0;
	overflow: hidden;
	border: 1px solid var(--ob-border);
	border-radius: 9px;
	background: var(--ob-code-bg);
}

.bear-md :deep(.md-code-head) {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: .75rem;
	background: transparent;
	padding: .32rem .5rem .18rem;
	color: var(--ob-text-muted);
	font-size: 10px;
	font-weight: 560;
}

.bear-md :deep(.md-code-copy) {
	border: 0;
	border-radius: 6px;
	background: transparent;
	padding: .1rem .3rem;
	color: var(--ob-text-muted);
	font-size: 10px;
	font-weight: 560;
	cursor: pointer;
	opacity: .72;
	transition: background .14s ease, color .14s ease, opacity .14s ease;
}

.bear-md :deep(.md-code-copy:hover) {
	background: var(--ob-hover);
	color: var(--ob-text);
	opacity: 1;
}

.bear-md :deep(.md-code-copy.copied) {
	background: var(--ob-success-soft);
	color: var(--ob-success);
	opacity: 1;
}

.bear-md :deep(.md-code-block pre) {
	margin: 0;
	border: 0;
	border-radius: 0;
	background: var(--ob-code-bg);
	padding-top: .45rem;
}

.bear-md :deep(a) {
	color: var(--ob-blue);
	text-decoration: underline;
	text-underline-offset: 3px;
}

.bear-md :deep(ul), .bear-md :deep(ol) {
	margin: 0.55rem 0 0.55rem 1.25rem;
	padding-left: 1.15rem;
}

.bear-md :deep(ul) {
	list-style: disc;
}

.bear-md :deep(ol) {
	list-style: decimal;
}

.bear-md :deep(ul ul) {
	list-style: circle;
}

.bear-md :deep(ul ul ul) {
	list-style: square;
}

.bear-md :deep(ol ol), .bear-md :deep(ul ol) {
	list-style: lower-alpha;
}

.bear-md :deep(li) {
	margin: 0.22rem 0;
	padding-left: 0.12rem;
}

.bear-md :deep(blockquote) {
	margin: 0.75rem 0;
	border-left: 3px solid var(--ob-border);
	padding-left: 0.8rem;
	color: var(--ob-text);
}

.bear-md :deep(pre::-webkit-scrollbar) {
	width: 8px;
	height: 8px;
}

.bear-md :deep(.md-table-scroll::-webkit-scrollbar) {
	width: 8px;
	height: 8px;
}

.bear-md :deep(pre::-webkit-scrollbar-thumb) {
	border-radius: 999px;
	background: var(--ob-scrollbar);
}

.bear-md :deep(.md-table-scroll::-webkit-scrollbar-thumb) {
	border-radius: 999px;
	background: var(--ob-scrollbar);
}

.bear-md :deep(pre::-webkit-scrollbar-track) {
	background: transparent;
}

.bear-md :deep(.md-table-scroll::-webkit-scrollbar-track) {
	background: transparent;
}
</style>
