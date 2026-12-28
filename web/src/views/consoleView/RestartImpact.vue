<script setup>
import {ChevronDown, CircleCheck, Cpu, Info, Layers, MessageSquare, TriangleAlert} from "@lucide/vue";
import InteractionMarkdown from "./InteractionMarkdown.vue";

defineProps({report: {type: Object, required: true}, reason: {type: String, default: ""}});
</script>

<template>
	<div class="restart-impact" :class="{'is-busy': report.busy}">
		<InteractionMarkdown v-if="reason" class="restart-reason" :text="reason"/>
		<p class="impact-line"><Info :size="16" aria-hidden="true"/><span>回复结束后重启，<strong>控制台会短暂断连</strong>。</span></p>
		<details>
			<summary title="查看执行细节">
				<span class="metric"><MessageSquare :size="15"/>运行会话<b>{{ report.runs }}</b></span>
				<span class="metric"><Layers :size="15"/>后台任务<b>{{ report.tasks }}</b></span>
				<span class="metric"><Cpu :size="15"/>子进程<b>{{ report.processes }}</b></span>
				<span class="condition">
					<template v-if="report.busy"><TriangleAlert :size="15"/>{{ report.runs > 1 ? `另有 ${report.runs - 1} 个会话运行中` : '还有后台任务或进程' }}</template>
					<template v-else><CircleCheck :size="15"/>{{ report.runs === 1 ? '仅当前会话运行' : '没有运行中的任务' }}</template>
				</span>
				<ChevronDown class="arrow" :size="15" aria-hidden="true"/>
			</summary>
			<div class="report">{{ report.details }}</div>
		</details>
		<p v-if="report.busy" class="impact-line warning"><TriangleAlert :size="16"/>重启可能中断其他任务，建议等它们结束后再操作。</p>
	</div>
</template>

<style scoped>
.restart-reason { margin-bottom: 12px; }
.impact-line { margin: 0; display: flex; align-items: flex-start; gap: 9px; }
.impact-line svg { color: var(--pi-accent); margin-top: 3px; flex: none; }
.impact-line strong { color: var(--ob-text-strong); font-weight: 600; }
details { margin-top: var(--pi-stat-gap, 13px); font-size: 12px; color: var(--ob-text-subtle); }
summary { position: relative; display: flex; flex-wrap: wrap; align-items: center; row-gap: 8px; padding: var(--pi-stat-pad, 12px) 14px; list-style: none; border-radius: 11px; background: var(--ob-surface-soft); cursor: pointer; }
summary::-webkit-details-marker { display: none; }
summary:focus-visible { outline: 2px solid var(--pi-accent); outline-offset: 2px; }
.metric, .condition { display: inline-flex; align-items: center; gap: 6px; }
.metric + .metric { margin-left: 16px; padding-left: 16px; border-left: 1px solid var(--ob-border-strong); }
.metric b { font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--ob-text-strong); }
.condition { color: var(--ob-success); margin-left: auto; font-weight: 600; }
.arrow { margin-left: 10px; }
details[open] .arrow { transform: rotate(180deg); }
.report { padding: 9px 13px; white-space: pre-wrap; overflow-wrap: anywhere; }
.warning { font-size: 13px; margin-top: 10px; }
.is-busy summary { background: var(--ob-danger-soft); }
.is-busy :is(.condition, .metric b, .warning, .warning svg) { color: var(--ob-danger); }
@container pi-sheet (max-width: 660px) {
	summary { padding: 10px 12px; }
	.condition { width: 100%; order: -1; padding-right: 16px; }
	.arrow { position: absolute; top: 12px; right: 9px; }
	.metric { flex: 1 1 auto; gap: 4px; }
	.metric + .metric { margin-left: 6px; padding-left: 8px; }
}
@container pi-sheet (max-width: 350px) {
	.metric svg { display: none; }
}
</style>
