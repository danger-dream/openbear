<script setup>
import {computed, onBeforeUnmount, onMounted, reactive, ref} from "vue";
import {ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ImageOff} from "@lucide/vue";
import MediaSurface from "./MediaSurface.vue";
import {imageGap, imageWidths} from "./chatImages.js";
import {openArtifactPreview} from "./artifactFiles.js";

const props = defineProps({images: {type: Array, required: true}});
const root = ref(null), width = ref(620), expanded = ref(false), page = ref(0);
const sizes = reactive(new Map());
const mobile = computed(() => width.value < 506);
const slides = computed(() => mobile.value && props.images.length > 1);
const current = computed(() => Math.min(page.value, props.images.length - 1));
const visible = computed(() => slides.value ? [props.images[current.value]] : props.images.slice(0, expanded.value ? undefined : 4));
const layout = computed(() => {
	const ratios = visible.value.map(item => sizes.get(item.key)?.ratio || 1.4);
	const widths = imageWidths(ratios, width.value, mobile.value);
	let row = 0, offset = 0;
	return visible.value.map((item, i) => {
		const size = sizes.get(item.key);
		const label = item.label || item.record?.metadata?.fileName || '图片';
		if (!i || widths[i].row !== widths[i - 1].row) { row++; offset = 0; }
		const {width: w, height} = widths[i];
		const style = {gridRow: row, marginInlineStart: `${offset}px`, width: mobile.value ? '100%' : `${w}px`};
		offset += w + imageGap;
		return {item, label, style, failed: size?.failed, height, imageWidth: Math.min(w, size?.naturalWidth || w)};
	});
});
let observer;
onMounted(() => {
	width.value = root.value.clientWidth || 620;
	observer = new ResizeObserver(([entry]) => { if (entry.contentRect.width) width.value = entry.contentRect.width; });
	observer.observe(root.value);
});
onBeforeUnmount(() => observer?.disconnect());
function remember(item, event) {
	const {naturalWidth, naturalHeight} = event.target;
	if (naturalHeight) sizes.set(item.key, {ratio: naturalWidth / naturalHeight, naturalWidth});
}
function flip(delta) {
	page.value = Math.min(props.images.length - 1, Math.max(0, current.value + delta));
}
let start, moved = false;
function begin(event) {
	moved = false;
	if (!slides.value || !event.isPrimary || event.button !== 0) { start = null; return; }
	start = {x: event.clientX, y: event.clientY};
	event.currentTarget.setPointerCapture(event.pointerId);
}
function end(event) {
	if (!start) return;
	const dx = event.clientX - start.x, dy = event.clientY - start.y;
	start = null;
	moved = Math.hypot(dx, dy) > 10;
	if (Math.abs(dx) > 32 && Math.abs(dx) > Math.abs(dy) * 1.3) flip(dx > 0 ? -1 : 1);
}
function onClick(event, item, failed) {
	if (event.detail && moved) { event.stopPropagation(); return; }
	if (!failed) return;
	event.stopPropagation();
	if (item.record) openArtifactPreview(item.record.identity, item.label, event.currentTarget);
	else sizes.delete(item.key);
}
function toggle() {
	expanded.value = !expanded.value;
	if (!expanded.value && root.value.getBoundingClientRect().top < 0) root.value.scrollIntoView({block: 'start'});
}
</script>

<template>
	<div ref="root" class="chat-gallery" :class="{'is-narrow': mobile, 'is-slider': slides}">
		<figure v-for="{item, label, style, failed, height, imageWidth} in layout" :key="item.key" :style="style">
			<MediaSurface kind="image" :record="item.record" :href="item.href" :label="label">
				<button type="button" class="chat-picture" :style="{'--preview-height': `${height}px`}" :data-picture="item.key" :aria-label="`查看大图：${label}`"
				        @pointerdown="begin" @pointerup="end" @pointercancel="start = null" @click="onClick($event, item, failed)">
					<span v-if="failed" class="chat-picture-failed"><ImageOff :size="21"/>图片未能加载，点击重试</span>
					<template v-else>
						<img :src="item.href" :alt="label" draggable="false" loading="lazy" decoding="async" referrerpolicy="no-referrer"
						     :style="{width: `${imageWidth}px`, aspectRatio: sizes.has(item.key) ? undefined : 'auto 1.4'}" @load="remember(item, $event)" @error="sizes.set(item.key, {failed: true})"/>
					</template>
				</button>
			</MediaSurface>
			<div v-if="slides" class="chat-pager">
				<button type="button" aria-label="上一张" :disabled="current === 0" @click.stop="flip(-1)"><ChevronLeft :size="16"/></button>
				<span aria-live="polite">{{ current + 1 }} / {{ images.length }}</span>
				<button type="button" aria-label="下一张" :disabled="current === images.length - 1" @click.stop="flip(1)"><ChevronRight :size="16"/></button>
			</div>
		</figure>
		<button v-if="!mobile && images.length > 4" type="button" class="chat-gallery-more" :aria-expanded="expanded" @click.stop="toggle">
			{{ expanded ? '收起' : `展开其余 ${images.length - 4} 张` }}<component :is="expanded ? ChevronUp : ChevronDown" :size="16"/>
		</button>
	</div>
</template>

<style scoped>
.chat-gallery { display: grid; grid-template-columns: minmax(0, 1fr); gap: 9px; min-width: 0; align-items: start; }
.chat-gallery figure { grid-column: 1; min-width: 0; max-width: 100%; margin: 0; padding: 0; }
.chat-gallery button { border: none; padding: 0; color: inherit; cursor: pointer; background: transparent; font: inherit; }
.chat-gallery button:focus-visible { outline: 2px solid var(--ob-blue); outline-offset: -2px; }
.chat-gallery .chat-picture {
	display: flex;
	position: relative;
	margin: 0;
	border-radius: 14px;
	justify-content: center;
	align-items: center;
	width: 100%;
	background: var(--ob-surface-soft);
	cursor: zoom-in;
	overflow: hidden;
}
.chat-gallery .chat-picture::after {
	content: '';
	position: absolute;
	inset: 0;
	border: 1px solid rgb(var(--ob-border-rgb) / .12);
	border-radius: inherit;
	pointer-events: none;
}
.chat-gallery.is-slider .chat-picture { touch-action: pan-y pinch-zoom; }
.chat-gallery .chat-picture img { display: block; height: auto; max-width: 100%; max-height: var(--preview-height); margin: 0; object-fit: contain; }
.chat-picture-failed { display: flex; align-items: center; justify-content: center; gap: 8px; padding: 12px; min-height: 100px; width: 100%; border-radius: 10px; background: var(--ob-surface-soft); color: var(--ob-text-subtle); font-size: 12px; }
.chat-pager { display: flex; justify-content: center; gap: 3px; font-size: 12px; color: var(--ob-text-subtle); align-items: center; white-space: nowrap; font-variant-numeric: tabular-nums; }
.chat-pager button { display: grid; place-items: center; width: 44px; height: 40px; border-radius: 7px; }
.chat-pager button:disabled { opacity: .4; cursor: default; }
.chat-gallery .chat-gallery-more { display: flex; align-items: center; justify-content: center; height: 36px; gap: 5px; color: var(--ob-text-subtle); font-size: 13px; background: var(--ob-surface-soft); border-radius: 9px; }
.chat-pager button:enabled:hover, .chat-gallery .chat-gallery-more:hover { color: var(--ob-text); background: var(--ob-surface-hover, var(--ob-surface-soft)); }
</style>
