<script setup>
import {computed} from 'vue';
import {Brain, ChevronRight, FilePenLine, FileText, Search, SquareTerminal, Wrench} from '@lucide/vue';
import WorkDisclosure from './WorkDisclosure.vue';
import {processToolLabel, workEntryKey} from './conversationWork.js';
import {toolStatus} from './display.js';

const props = defineProps({entries: {type: Array, required: true}, indicator: Object, open: Boolean, current: Boolean});
const emit = defineEmits(['change']);
const singleThought = computed(() => !props.indicator?.event.modelOutput && props.entries.length === 1 && props.entries[0].event.kind === 'answer');
function keepOpen(event) {
	if (event.target.closest('button, summary, [role="button"], .process-row > .process-chevron')) emit('change', true);
}
const summary = computed(() => {
	if (!props.entries.length) return {icon: Wrench, text: '工具调用', active: false, activeIndex: -1};
	const counts = new Map();
	let thinking = false, activeIndex = -1;
	function add(event, index) {
		if (event.kind === 'answer') {
			if (event.reasoningActive) {
				thinking = true;
				activeIndex = index;
			}
			return;
		}
		if (event.kind === 'tool_group' && event.events?.length) {
			event.events.forEach(child => add(child, index));
			return;
		}
		if (toolStatus(event) === 'running') activeIndex = index;
		// Count calls, not files: one read can include several paths and a write can fail.
		for (const call of event.calls?.length ? event.calls : [event]) {
			const name = call.name || call.function?.name || event.toolName || event.operation?.payload?.toolName;
			const label = name === 'Bash' ? '执行命令' : processToolLabel(name, '工具调用');
			counts.set(label, (counts.get(label) || 0) + 1);
		}
	}
	props.entries.forEach((entry, index) => add(entry.event, index));
	const labels = [...counts].map(([name, count]) => `${name} ${count} 次`);
	const icon = thinking || !counts.size ? Brain : ({'执行命令': SquareTerminal, '读取': FileText,
		'写入': FilePenLine, '修改': FilePenLine, '搜索': Search, '查阅历史': Search})[counts.keys().next().value] || Wrench;
	if (labels.length > 3) {
		const rest = [...counts.values()].slice(2).reduce((sum, n) => sum + n, 0);
		labels.splice(2, labels.length, `其他 ${rest} 次`);
	}
	if (thinking) labels.unshift('正在思考');
	if (!labels.length) labels.push(`思考 ${props.entries.length} 次`);
	return {icon, text: labels.join('，'), active: activeIndex >= 0, activeIndex};
});

// During execution the running row is itself the indicator. Keep specific
// progress (argument generation, named waits) instead of a second ellipsis.
const showIndicator = computed(() => Boolean(props.indicator
	&& (!summary.value.active || props.indicator.event.waitingLabel || props.indicator.event.modelOutput)));
const target = computed(() => showIndicator.value ? props.entries.length : summary.value.activeIndex);

// The target can wrap on phones, and any earlier row may expand in place.
// Only observe the open stack. Streamed argument bytes need no layout reads.
function positionTrack(track) {
	const stack = track.parentElement;
	const row = stack?.children[track._rowIndex + 1];
	if (!row) return;
	const head = row.querySelector('.process-row, .model-output-progress, .thinking-only-event') || row;
	track.style.height = `${row.offsetTop + head.offsetHeight / 2}px`;
}
const vTrack = {
	mounted(track, {value}) {
		if (!track.parentElement) return;
		track._rowIndex = value;
		positionTrack(track);
		if (typeof ResizeObserver === 'undefined') return;
		track._observer = new ResizeObserver(() => positionTrack(track));
		track._observer.observe(track.parentElement);
	},
	updated(track, {value, oldValue}) {
		if (value === oldValue) return;
		track._rowIndex = value;
		positionTrack(track);
	},
	beforeUnmount(track) { track._observer?.disconnect(); },
};
</script>

<template>
	<div class="work-group" :class="{'is-current': current, 'is-active': summary.active}">
		<button v-if="!singleThought" type="button" class="work-group-toggle" :aria-expanded="props.open" @click="emit('change', !props.open)">
			<component :is="summary.icon" class="work-group-icon" :stroke-width="1.65" aria-hidden="true"/>
			<span class="work-group-label" :class="{'work-status-sweep': summary.active}" :title="summary.text">{{ summary.text }}</span>
			<ChevronRight class="work-group-chevron" :stroke-width="1.75" aria-hidden="true"/>
		</button>
		<WorkDisclosure :open="singleThought || props.open">
			<div :class="singleThought ? 'work-thought' : 'work-stack'" @click.capture="keepOpen">
				<span v-if="!singleThought" v-track="target < 0 ? entries.length - 1 : target" class="work-track" aria-hidden="true">
					<span class="work-pin" :class="{'is-visible': current && target >= 0}"/>
				</span>
				<template v-for="entry in props.entries" :key="workEntryKey(entry)">
					<slot :entry="entry"/>
				</template>
				<slot v-if="showIndicator" :entry="indicator"/>
			</div>
		</WorkDisclosure>
		<slot v-if="!singleThought && !open && showIndicator" :entry="indicator"/>
	</div>
</template>

<style scoped>
.work-group { min-width: 0; color: var(--work-muted); font-size: 13px; line-height: 20px; }
.work-group-toggle {
	display: flex; align-items: center; gap: 7px; max-width: 100%; min-width: 0; min-height: var(--work-row-height);
	padding: 0; border: none; border-radius: 6px; background: none; color: var(--work-faint); font: inherit; text-align: left; cursor: pointer;
}
.work-group-toggle:is(:hover, :focus-visible, [aria-expanded=true]) { color: var(--work-muted); }
.work-group-toggle:focus-visible { outline: 2px solid var(--ob-focus); outline-offset: 3px; }
.work-group-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.work-group-icon { flex: none; width: var(--work-icon-size); height: var(--work-icon-size); }
.work-group-chevron { display: none; flex: none; width: 13px; height: 13px; opacity: 0; }
@media (hover: hover) and (pointer: fine) {
	.work-group-chevron { display: block; }
	.work-group-toggle:is(:hover, :focus-visible) .work-group-chevron { opacity: .8; }
	.work-group-toggle[aria-expanded=true] .work-group-chevron { transform: rotate(90deg); }
}
.work-stack {
	--work-indent: 24px;
	display: flex; flex-direction: column; gap: var(--work-row-gap); min-width: 0;
	margin: 5px 0 2px 7px; padding-left: calc(var(--work-indent) - 7px);
	position: relative;
}
.work-track {
	position: absolute;
	pointer-events: none;
	left: 0;
	top: 0;
	width: 10px;
	border-left: 1px solid var(--ob-border-strong);
	border-bottom: 1px solid var(--ob-border-strong);
	border-bottom-left-radius: 8px;
}
.work-pin {
	position: absolute;
	right: -2.5px;
	bottom: -3px;
	width: 5px;
	height: 5px;
	border-radius: 50%;
	background: var(--work-text);
	box-shadow: 0 0 0 2.5px rgb(var(--ob-text-strong-rgb) / .09);
	opacity: 0;
	scale: .6;
}
.work-pin.is-visible { opacity: 1; scale: 1; }
.work-group.is-active .work-group-icon,
.work-stack :deep(.conversation-process.is-running .process-icon) { color: var(--work-text); }
.work-stack > :deep(.timed-row > .thinking-only-event) { display: flex; min-height: var(--work-row-height); align-items: center; }
.work-stack > :deep(.timed-row > .model-output-progress) {
	min-height: var(--work-row-height);
	font-size: 13px;
	line-height: 18px;
	gap: var(--work-inline-gap);
}
.work-stack :deep(.model-output-progress .process-icon) { width: var(--work-icon-size); height: var(--work-icon-size); }
.work-group-toggle { transition: color var(--ob-feedback), scale var(--ob-press); transform-origin: left; }
@media (prefers-reduced-motion: no-preference) {
	.work-group-toggle:active { scale: .986; }
	.work-group-chevron { transition: opacity var(--ob-feedback), transform var(--ob-reveal) var(--ob-ease-out); }
	.is-current .work-stack > :deep(.timed-row:last-child :is(.process-row, .model-output-progress, .thinking-only-summary)) {
		animation: step-in var(--ob-reveal) var(--ob-ease-out);
	}
	.work-track { transition: height var(--ob-reveal) var(--ob-ease-out); }
	.work-pin { transition: opacity var(--ob-feedback), scale var(--ob-fold) var(--ob-ease-out); }
}
@keyframes step-in { from { opacity: .15; transform: translateY(-5px); } }
@media (max-width: 760px) {
	.work-track { width: 8px; }
	.work-group-toggle { min-height: 40px; width: 100%; gap: 6px; }
	.work-stack { --work-indent: 21px; margin-block: 1px 4px; }
}
</style>
