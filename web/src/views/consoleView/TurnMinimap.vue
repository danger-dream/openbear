<script setup>
import {computed, nextTick, ref, watch} from "vue";
import {shortText} from "./display.js";

const props = defineProps({
	turns: {type: Array, default: () => []},
	activeTurnIndex: {type: Number, default: 0},
	running: {type: Boolean, default: false},
	partial: {type: Boolean, default: false},
	loading: {type: Boolean, default: false},
});
const emit = defineEmits(["scroll-to-turn"]);
const rail = ref(null);
const list = ref(null);
const filter = ref("");
const indexed = computed(() => props.turns.map((turn, index) => ({turn, index})));
const filteredTurns = computed(() => {
	const query = filter.value.trim().toLowerCase();
	if (!query || props.turns.length <= 8) return indexed.value;
	return indexed.value.filter(({turn, index}) => `${index + 1} ${turn.continuation || turn.label}`.toLowerCase().includes(query));
});

watch([() => props.activeTurnIndex, () => props.turns.length, () => props.turns[props.activeTurnIndex]?.id], async () => {
	await nextTick();
	const active = rail.value?.querySelector(".turn-minimap-dot.active");
	if (active) active.scrollIntoView({block: "nearest", container: "nearest"});
	else if (rail.value && props.activeTurnIndex >= 0) rail.value.scrollTop = props.activeTurnIndex * 16;
}, {immediate: true, flush: "post"});

function turnNavLabel(turn, index = 0) {
	if (turn.continuation) return `接续：${shortText(turn.continuation, 37)}`;
	return shortText(turn.label, 40) || `第 ${index + 1} 轮对话`;
}

// Keep both independently scrollable surfaces bounded, even for thousands of
// turns. The padding stands in for offscreen rows; filtering retains ordinals.
function windowed(source, height) {
	const top = ref(0);
	const rows = computed(() => {
		const start = Math.max(0, Math.min(source.value.length - 48, Math.floor(top.value / height) - 12));
		const end = Math.min(source.value.length, start + 48);
		return {
			items: source.value.slice(start, end),
			style: {paddingTop: `${start * height}px`, paddingBottom: `${(source.value.length - end) * height}px`},
		};
	});
	return {rows, scroll: event => { top.value = event.target.scrollTop; }};
}
const {rows: dots, scroll: scrollDots} = windowed(indexed, 16);
const {rows: titles, scroll: scrollTitles} = windowed(filteredTurns, 36);
watch([filter, () => props.activeTurnIndex, () => props.turns.length], async ([query], [previous]) => {
	await nextTick();
	const el = list.value;
	if (!el) return;
	if (query !== previous) el.scrollTop = 0;
	if (query.trim() || props.activeTurnIndex < 0) return;
	const top = props.activeTurnIndex * 36;
	if (top < el.scrollTop || top + 36 > el.scrollTop + el.clientHeight) {
		el.scrollTop = top - (el.clientHeight - 36) / 2;
	}
}, {immediate: true, flush: 'post'});
</script>

<template>
	<nav v-if="props.turns.length >= 3 || (props.partial && props.turns.length) || props.turns.some(row => row.localIndex == null)" class="turn-minimap" aria-label="对话快速导航">
		<div ref="rail" class="turn-minimap-rail" @scroll.passive="scrollDots">
			<div :style="dots.style">
				<!-- The adjoining list is the preview. A second popper would intercept row clicks. -->
				<button
					v-for="{turn, index: idx} in dots.items"
					:key="`rail-${turn.id}`"
					type="button"
					class="turn-minimap-dot"
					:class="{ active: props.activeTurnIndex === idx, running: turn.isLatest && props.running }"
					:aria-label="turnNavLabel(turn, idx)"
					:aria-current="props.activeTurnIndex === idx ? 'true' : undefined"
					@click.stop="emit('scroll-to-turn', idx)"
				><span></span></button>
			</div>
		</div>
		<div class="turn-minimap-popover">
			<div v-if="props.partial || props.turns.length > 8" class="turn-nav-heading">
				<input v-if="props.turns.length > 8" v-model="filter" class="turn-nav-filter" type="search" placeholder="筛选轮次" aria-label="筛选对话轮次"/>
				<span v-if="props.partial">{{ props.loading ? '正在加载全部轮次…' : `仅显示已加载的 ${props.turns.length} 轮` }}</span>
				<span v-else>共 {{ props.turns.length }} 轮</span>
			</div>
			<div ref="list" class="turn-nav-list" @scroll.passive="scrollTitles">
				<div v-if="!filteredTurns.length" class="turn-nav-empty">没有匹配的轮次</div>
				<div :style="titles.style">
					<button
						v-for="{turn, index: idx} in titles.items"
						:key="`nav-${turn.id}`"
						type="button"
						class="turn-nav-row"
						:aria-current="props.activeTurnIndex === idx ? 'true' : undefined"
						:class="{ active: props.activeTurnIndex === idx, running: turn.isLatest && props.running }"
						@click.stop="emit('scroll-to-turn', idx)"
					>
						<span class="turn-nav-index">{{ idx + 1 }}</span>
						<span class="turn-nav-title">{{ turnNavLabel(turn, idx) }}</span>
					</button>
				</div>
			</div>
		</div>
	</nav>
</template>

<style scoped>
.turn-minimap {
	position: fixed;
	top: var(--console-float-minimap-top, calc(48% + 2.55rem));
	right: var(--console-float-rail-right, 1rem);
	z-index: 32;
	display: flex;
	align-items: center;
	justify-content: flex-end;
	padding-left: 2px;
	pointer-events: auto;
	transition: right .24s cubic-bezier(.22, 1, .36, 1);
}

.turn-minimap-rail {
	overflow-anchor: none;
	max-height: var(--console-float-minimap-max-height, calc(8 * .42rem + 7 * .22rem + .84rem));
	overflow-y: auto;
	overscroll-behavior: contain;
	scrollbar-width: none;
	border-radius: 0;
	background: transparent;
	padding: 0;
	backdrop-filter: none;
	box-shadow: none;
}

.turn-minimap-rail::-webkit-scrollbar {
	display: none;
}

.turn-minimap-dot {
	display: grid;
	width: 32px;
	height: 16px;
	place-items: center;
	border: 0;
	background: transparent;
	padding: 0;
	cursor: pointer;
}

.turn-minimap-dot span {
	display: block;
	width: 14px;
	height: 2px;
	border-radius: 999px;
	background: var(--ob-text-muted);
	transition: width .15s ease, height .15s ease, background .15s ease;
}

.turn-minimap-dot:hover span {
	width: 1.05rem;
	background: var(--ob-text-muted);
}

.turn-minimap-dot.active span {
	width: 22px;
	height: 3px;
	background: var(--ob-chat-text);
}

.turn-minimap-dot.running span {
	background: var(--ob-blue);
	box-shadow: 0 0 0 3px rgb(var(--ob-blue-rgb) / 0.1);
}

.turn-minimap-popover {
	position: absolute;
	top: 50%;
	right: 32px;
	width: min(18rem, calc(100vw - 64px));
	max-height: min(28rem, 68vh);
	display: flex;
	flex-direction: column;
	transform: translate(4px, -50%) scale(.98);
	transform-origin: right center;
	border: 1px solid var(--ob-border);
	border-radius: 1rem;
	background: var(--ob-surface-raised);
	padding: .42rem;
	box-shadow: var(--ob-shadow-popover);
	opacity: 0;
	pointer-events: none;
	backdrop-filter: blur(20px);
	transition: opacity .16s ease, transform .16s ease;
}

.turn-minimap:hover .turn-minimap-popover,
.turn-minimap:focus-within .turn-minimap-popover {
	opacity: 1;
	pointer-events: auto;
	transform: translate(0, -50%) scale(1);
}

.turn-nav-heading {
	display: flex;
	align-items: center;
	gap: .6rem;
	padding: 0 .3rem .25rem 0;
	color: var(--ob-text-subtle);
	font-size: var(--ob-size-caption);
	line-height: var(--ob-line-caption);
	white-space: nowrap;
}

.turn-nav-list {
	overflow-y: auto;
	overscroll-behavior: contain;
	overflow-anchor: none;
	scrollbar-width: thin;
}

.turn-nav-filter {
	width: 100%;
	min-width: 0;
	border: 1px solid var(--ob-border);
	border-radius: .65rem;
	background: transparent;
	padding: .48rem .65rem;
	color: var(--ob-text);
	font: inherit;
}

.turn-nav-filter:focus-visible {
	outline: 2px solid var(--ob-blue);
	outline-offset: 1px;
}

.turn-nav-empty {
	padding: .7rem;
	font-size: var(--ob-size-caption);
	color: var(--ob-text-subtle);
}

.turn-nav-row {
	display: grid;
	grid-template-columns: max-content minmax(0, 1fr);
	height: 36px;
	align-items: center;
	gap: .42rem;
	width: 100%;
	border: 0;
	border-radius: .72rem;
	background: transparent;
	padding: 0 .52rem;
	color: var(--ob-text);
	text-align: left;
	cursor: pointer;
}

.turn-minimap button:focus-visible { outline: 2px solid var(--ob-focus); outline-offset: -2px; }

.turn-nav-row:hover {
	background: var(--ob-hover);
	color: var(--ob-text-strong);
}

.turn-nav-row.active {
	background: var(--ob-chat-selected);
	color: var(--ob-chat-text);
}

.turn-nav-row.running:not(.active) {
	color: var(--ob-blue);
}

.turn-nav-index {
	display: grid;
	min-width: 1.28rem;
	height: 1.28rem;
	padding: 0 .25rem;
	font-variant-numeric: tabular-nums;
	place-items: center;
	border-radius: 999px;
	background: var(--ob-surface-soft);
	color: var(--ob-text-subtle);
	font-size: var(--ob-size-caption);
	font-weight: var(--ob-weight-title);
}

.turn-nav-row.active .turn-nav-index {
	background: var(--ob-chat-selected);
	color: var(--ob-chat-text);
}

.turn-nav-title {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: var(--ob-size-control);
	font-weight: var(--ob-weight-regular);
}

@media (prefers-reduced-motion: reduce) {
	.turn-minimap, .turn-minimap-dot span, .turn-minimap-popover { transition: none; }
}

@media (max-width: 760px) {
	.turn-minimap {
		display: none;
	}
}
</style>

<style>
/* OpenBear system dark theme */
html.dark .turn-nav-filter {
		border-color: var(--ob-border);
	}
</style>
