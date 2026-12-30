import {computed, onBeforeUnmount, onMounted, shallowRef, watch} from 'vue';
import {isConversationTimelineEvent} from './conversationTimeline.js';
import {finalAnswerIndices} from './conversationWork.js';
import {isUserInteractionEvent} from './userInteractionPresentation.js';

const MAX_STEPS = 7;
const eventId = event => event.id || event.eventKey || event.operation?.opId || event.message?.id;
const visible = (event, hidden) => !event.persistentRunIndicator && !hidden(event) && isConversationTimelineEvent(event);

// Identify work by durable row, not by position in a paginated snapshot.
export function playbackAnchor(turns, hidden) {
	const turn = turns.at(-1);
	if (!turn) return null;
	const last = turn.events.findLast(event => visible(event, hidden));
	return {turn: turn.id, event: last && eventId(last)};
}

function urgent(event) {
	return event.failure || event.message?.failure || event.interruption || event.runtimeNotice
		|| event.retry?.active || isUserInteractionEvent(event);
}

// A cut is the last row visible at a given beat. The final beat always uses the
// actual live list, including anything that arrived since recovery started.
export function playbackSteps(turns, anchor, hidden) {
	const start = turns.findIndex(turn => turn.id === anchor.turn);
	if (start < 0) return [];
	const rows = [];
	for (let i = start; i < turns.length; i++) {
		const turn = turns[i];
		const previous = i === start && anchor.event ? turn.events.findIndex(event => eventId(event) === anchor.event) : -1;
		if (i === start && anchor.event && previous < 0) return [];
		for (let j = previous + 1; j < turn.events.length; j++) {
			const event = turn.events[j];
			if (!visible(event, hidden)) continue;
			if (urgent(event) || !eventId(event)) return [];
			rows.push({turn: turn.id, event: eventId(event), prose: Boolean(event.message?.content)});
		}
	}
	if (rows.length === 1 && rows[0].turn === anchor.turn && rows[0].prose && anchor.event) {
		const previous = turns[start].events.find(event => eventId(event) === anchor.event);
		if (previous?.kind === 'tool' && !hidden(previous)) return [anchor];
	}
	if (rows.length < 2) return [];
	// Prefer complete progress paragraphs and batches of adjacent tool rows.
	// Reserve the last stop before the reply so the work can fold naturally.
	rows.pop();
	const batch = Math.ceil(rows.length / MAX_STEPS);
	const cuts = rows.filter((row, index) => row.prose || index === rows.length - 1
		|| rows[index + 1].prose || rows[index + 1].turn !== row.turn || (index + 1) % batch === 0);
	const count = Math.min(MAX_STEPS, cuts.length);
	return Array.from({length: count}, (_, i) => cuts[Math.ceil((i + 1) * cuts.length / count) - 1]);
}

export function throughStep(turns, step) {
	if (!step) return turns;
	const index = turns.findIndex(turn => turn.id === step.turn);
	const turn = turns[index];
	const end = turn?.events.findIndex(event => eventId(event) === step.event) ?? -1;
	if (end < 0) return turns;
	for (let i = index; i < turns.length; i++) {
		const events = turns[i].events;
		for (let j = i === index ? end + 1 : 0; j < events.length; j++) {
			if (urgent(events[j])) return turns;
		}
	}
	// Classify progress using the complete turn, not the last paragraph shown so far.
	const tail = {...turn, events: turn.events.slice(0, end + 1), resumeResults: finalAnswerIndices(turn.events)};
	return [...turns.slice(0, index), tail];
}

export function useResumePlayback({turns, uuid, state, eligible, hidden, follow}) {
	const step = shallowRef(null);
	const playing = computed(() => Boolean(step.value));
	// A web tab can receive the full result while hidden. Keep the mounted rows
	// in place until visibilitychange, otherwise the result flashes before step one.
	const paused = shallowRef(false);
	const transcriptTurns = computed(previous => paused.value && previous ? previous : throughStep(turns.value, step.value));
	let anchor = null, timer;
	function skip() {
		anchor = null;
		paused.value = false;
		window.clearTimeout(timer);
		step.value = null;
	}
	function begin() {
		if (!anchor || document.hidden) return;
		if (!eligible() || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return skip();
		const steps = playbackSteps(turns.value, anchor, hidden);
		if (!steps.length) return;
		window.clearTimeout(timer);
		anchor = null;
		const interval = Math.min(460, 2520 / steps.length);
		const start = performance.now();
		function advance() {
			const index = Math.floor((performance.now() - start) / interval);
			if (index >= steps.length) return skip();
			step.value = steps[index];
			timer = window.setTimeout(advance, Math.ceil((index + 1) * interval - (performance.now() - start)));
		}
		advance();
	}
	function visibilityChanged() {
		if (document.hidden) {
			if (paused.value) return;
			skip();
			if (eligible() && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) anchor = playbackAnchor(turns.value, hidden);
			paused.value = Boolean(anchor);
		} else if (paused.value) {
			paused.value = false;
			// Bound an empty visit even if the foreground refresh never arrives.
			timer = window.setTimeout(skip, 5000);
			begin();
		}
	}
	watch([uuid, eligible], skip, {flush: 'sync'});
	watch(turns, () => {
		if (anchor) begin();
		if (step.value && transcriptTurns.value === turns.value) skip();
	});
	// A foreground snapshot also ends an empty gap. Later live events are not a replay.
	watch(() => state.value?.operations, () => { if (anchor && !document.hidden) skip(); }, {flush: 'post'});
	watch([paused, step], () => { if (!document.hidden && eligible()) follow(); }, {flush: 'post'});
	onMounted(() => document.addEventListener('visibilitychange', visibilityChanged));
	onBeforeUnmount(() => {
		document.removeEventListener('visibilitychange', visibilityChanged);
		skip();
	});
	return {transcriptTurns, playing, skip};
}
