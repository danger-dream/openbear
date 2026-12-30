<script setup>
import {computed, inject, reactive, ref, watch} from 'vue';
import {Activity, ChevronRight} from '@lucide/vue';
import WorkDisclosure from './WorkDisclosure.vue';
import ConversationWorkGroup from './ConversationWorkGroup.vue';
import {conversationWorkChunks, finalAnswerIndices, workDurationLabel, WORK_MOTION} from './conversationWork.js';
import {collabStatusLabel, collabToolCall, useCollabRequests} from './collabRequests.js';
import {AGENT_LOCATOR, agentEventIdentity} from './agentPanelState.js';
import './conversationWork.css';

const props = defineProps({
	turn: {type: Object, required: true}, entries: {type: Array, default: () => []},
	running: Boolean, durationMs: {type: Number, default: 0},
});
const resultIndices = computed(() => props.turn.resumeResults ?? finalAnswerIndices(props.turn.events));
const hasResult = computed(() => resultIndices.value.size > 0);
const chunks = computed(() => conversationWorkChunks(props.entries, resultIndices.value));
const entryIndices = computed(() => new Map(props.entries.map((entry, index) => [entry, index])));
const firstWork = computed(() => chunks.value.find(chunk => chunk.kind === 'work')?.key);
// Count the calls represented by visible tool rows (including a grouped row's children).
function callsIn(event) {
	if (event.kind === 'tool_group') return (event.events || []).reduce((sum, child) => sum + callsIn(child), 0);
	return ['tool', 'live_tool'].includes(event.kind) ? Math.max(1, event.calls?.length || 0) : 0;
}
const callCount = computed(() => props.entries.reduce((sum, entry) => sum + callsIn(entry.event), 0));
const motion = inject(WORK_MOTION, null);
const turnChoice = ref(null);
const followingWork = computed(() => props.running || Boolean(props.turn.resumeResults));
const open = computed(() => followingWork.value || (turnChoice.value ?? !hasResult.value));
watch(() => props.running, () => { turnChoice.value = null; });
function toggleTurn() {
	if (!open.value) motion?.read?.();
	turnChoice.value = !open.value;
}
// Only explicit choices live here. The tail group follows new output until
// the reader opens a detail or toggles it, even across whole-turn folds.
const groupChoices = reactive(new Map());
function groupOpen(section) {
	return groupChoices.get(section.key) ?? Boolean(section.current && (followingWork.value || !hasResult.value));
}
function chooseGroup(key, expanded) {
	if (expanded) {
		if (props.turn.resumeResults) turnChoice.value = true;
		motion?.read?.();
	}
	groupChoices.set(key, expanded);
}
const agentLocator = inject(AGENT_LOCATOR, null);
watch(() => agentLocator?.request.value.seq, () => {
	const key = agentLocator?.request.value.key;
	if (!key) return;
	for (const chunk of chunks.value) {
		if (chunk.kind !== 'work') continue;
		const section = chunk.sections.find(item => item.entries.some(entry => agentEventIdentity(entry.event) === key));
		if (!section) continue;
		turnChoice.value = true;
		if (section.grouped) groupChoices.set(section.key, true);
		break;
	}
});
const label = computed(() => `已工作${workDurationLabel(props.durationMs) ? ` ${workDurationLabel(props.durationMs)}` : ''}`);
// A folded block must not hide how requests to other conversations ended.
const collabStore = useCollabRequests();
const requestSummary = computed(() => {
	const calls = props.entries.map(entry => collabToolCall(entry.event)).filter(call => call?.action === 'send');
	if (!calls.length) return '';
	const live = calls.length === 1 ? collabStore?.get(calls[0].requestId) || collabStore?.forCall(calls[0].toolCallId) : null;
	return live ? `「${live.to?.title || '另一个会话'}」${collabStatusLabel(live)}` : `${calls.length} 个会话请求`;
});
</script>

<template>
	<div class="conversation-work" :class="{'is-working': props.running}">
		<button v-if="!followingWork && firstWork" type="button" class="work-heading" :aria-expanded="open" @click="toggleTurn">
			<Activity class="work-activity" aria-hidden="true" :stroke-width="1.55"/>
			<span>{{ label }}</span>
			<span v-if="callCount" class="work-count">{{ callCount }} 次调用</span>
			<span v-if="requestSummary && !open" class="work-heading-note">· {{ requestSummary }}</span>
			<ChevronRight class="work-chevron" :stroke-width="1.75" :class="{'is-open': open}"/>
		</button>
		<span v-else-if="!followingWork && props.durationMs" class="work-summary"><Activity class="work-activity" aria-hidden="true" :stroke-width="1.55"/>{{ label }}</span>
		<WorkDisclosure v-for="chunk in chunks" :key="chunk.key" :open="chunk.kind === 'exposed' || open">
			<div :class="chunk.kind === 'work' ? 'work-sections' : 'work-exposed-stack'">
				<template v-for="section in chunk.sections" :key="section.key">
					<ConversationWorkGroup v-if="section.grouped" :entries="section.entries" :indicator="section.indicator"
					                       :open="groupOpen(section)" :current="running && section.current"
					                       @change="chooseGroup(section.key, $event)" v-slot="{entry}">
						<slot :entry="entry" :conversation-index="entryIndices.get(entry)" :work="true"/>
					</ConversationWorkGroup>
					<slot v-else :entry="section.entries[0]" :conversation-index="entryIndices.get(section.entries[0])" :work="false"/>
				</template>
			</div>
		</WorkDisclosure>
	</div>
</template>

<style scoped>
.conversation-work { min-width: 0; }
.work-heading, .work-summary { display: flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%; margin: 0 0 12px; padding: 2px 0; border: 0; background: transparent; color: var(--work-muted); font: inherit; font-size: 12px; line-height: 20px; font-variant-numeric: tabular-nums; text-align: left; }
.work-heading { cursor: pointer; transition: color var(--ob-feedback) ease; }
.work-activity { flex: none; width: 14px; height: 14px; color: var(--ob-success); }
.work-heading > span:first-of-type { text-wrap: balance; }
.work-count { white-space: nowrap; }
.work-heading:focus-visible { outline: 2px solid var(--bear-accent, var(--ob-focus)); outline-offset: 3px; border-radius: 4px; }
.work-heading:hover { color: var(--work-text); }
.work-heading-note { min-width: 0; overflow: hidden; color: var(--work-faint); text-overflow: ellipsis; white-space: nowrap; }
.work-chevron { width: 13px; height: 13px; flex: none; transition: transform 200ms ease, opacity 200ms ease; opacity: .65; }
.work-chevron.is-open { transform: rotate(90deg); }
.work-sections, .work-exposed-stack { display: flex; flex-direction: column; min-width: 0; gap: var(--work-section-gap, 12px); }
.conversation-work > :deep(.work-disclosure:not(:last-child) > :is(.work-sections, .work-exposed-stack)) { padding-bottom: var(--work-section-gap, 12px); }
@media (max-width: 760px) {
	.work-heading, .work-summary { margin-bottom: 6px; }
	.work-heading { gap: 4px; min-height: 36px; }
	.conversation-work { --work-section-gap: 7px; }
}
@media (prefers-reduced-motion: no-preference) {
	.work-heading { transition: color var(--ob-feedback), scale var(--ob-press); transform-origin: left; }
	.work-heading:active { scale: .985; }
	@starting-style { .work-heading .work-activity { scale: .65; opacity: .2; } }
	.work-activity { transition: scale var(--ob-reveal) var(--ob-ease-out), opacity var(--ob-feedback); }
}
@media (prefers-reduced-motion: reduce) { .work-chevron { transition: none; } }
</style>
