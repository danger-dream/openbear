import {hasPresentation, isPresentationOnly} from '../../innerApps/shell/answer.js';
import {isUserInteractionEvent} from './userInteractionPresentation.js';
import {toolDisplayLabel} from './toolCallPresentation.js';
import {eventStartedAtMs, eventUpdatedAtMs} from '../../timelineProjection.js';

export const WORK_MOTION = Symbol('conversation-work-motion');

function isTextAnswer(event) {
	return event?.kind === 'answer' && Boolean(String(event.message?.content || '').trim());
}

function isReasoningOnlyEvent(event) {
	return event?.kind === 'answer' && !isTextAnswer(event) && !hasPresentation(event);
}

function isTrailingReasoningOnly(events, index) {
	if (index < 0 || index >= events.length - 1) return false;
	for (let i = index + 1; i < events.length; i++) {
		if (!isReasoningOnlyEvent(events[i])) return false;
	}
	return true;
}

function isWorkActionEvent(event) {
	if (!event) return false;
	if (event.failure || event.message?.failure || event.interruption || event.runtimeNotice) return true;
	if (isUserInteractionEvent(event)) return true;
	if (event.operation?.opType === 'agent') return true;
	return ['tool', 'live_tool', 'tool_group', 'live_agent', 'model_retry'].includes(event.kind);
}

export function lastAnswerIndex(events = []) {
	for (let index = events.length - 1; index >= 0; index--) {
		const event = events[index];
		if (hasPresentation(event)) return index;
		if (!isTextAnswer(event)) continue;
		// A cut marks a progress segment, not a final answer. Do not hide an
		// interrupted run's only explanation behind a completed-work label.
		// Historical turns where upstream emitted trailing encrypted reasoning
		// after the final answer left segmentBoundary=true with only reasoning
		// behind it; rescue those without weakening interruption protection.
		if (event.operation?.payload?.segmentBoundary && !isTrailingReasoningOnly(events, index)) return -1;
		return requestReplyIndex(events, index);
	}
	return -1;
}

const bookkeeping = new Set(['WorkItem', 'AgentInfo', 'AgentWait', 'ContextCompaction']);

function isBookkeeping(event) {
	if (event.kind === 'model_retry') return true;
	if (event.kind !== 'tool' || event.operation?.opType === 'agent') return false;
	const calls = event.calls || [];
	return calls.length ? calls.every(call => bookkeeping.has(call.name)) : bookkeeping.has(event.toolName);
}

// Relative size is only a compatibility hint for a verified historical reply.
// New responses carry the provider phase or the runtime's continuation reason.
function historicalReport(text, visibleLength) {
	return visibleLength > 0 && text.length >= 2 * visibleLength
		&& /\n\s*\n|^#{1,6}\s|^\s*\|.*\||^\s*[-*+]\s|^\d+[.、] |\/artifacts\//m.test(text);
}

export function finalAnswerIndices(events = []) {
	const last = lastAnswerIndex(events);
	if (last < 0) return new Set();
	const indices = new Set([last]);
	const lastText = events[last].message.content || '';
	const visible = new Set([lastText.trim()]);
	let visibleLength = lastText.length;
	let contiguous = !isPresentationOnly(events[last]), closingOnly = true, interrupted = false;
	let historical = -1;
	for (let index = events.length - 1; index >= 0; index--) {
		const event = events[index];
		if (isWorkActionEvent(event)) {
			if (index < last) contiguous = false;
			if (!isBookkeeping(event)) closingOnly = false;
			if (event.interruption) interrupted = true;
		}
		if (hasPresentation(event)) {
			indices.add(index);
			if (isPresentationOnly(event)) contiguous = false;
			continue;
		}
		if (index >= last || !isTextAnswer(event)) continue;
		const op = event.operation;
		const payload = op?.payload || {};
		const text = event.message.content;
		// Reasoning can split one formal reply into multiple runtime cuts without a work boundary.
		if (payload.segmentBoundary || (payload.answerType === 'progress' && payload.answerSource !== 'runtime')) contiguous = false;
		let expose = contiguous;
		if (!expose && !op?.internal && !payload.internal && !payload.hidden && !event.error
			&& payload.complete && !visible.has(text.trim())) {
			if (payload.answerType === 'final') {
				expose = true;
			} else if (payload.answerType === 'candidate') {
				if (payload.answerSource === 'history' || payload.answerSource === 'history_footer') {
					if ((closingOnly || (payload.answerSource === 'history_footer' && !interrupted))
						&& historicalReport(text, visibleLength)
						&& (historical < 0 || text.length >= events[historical].message.content.length)) historical = index;
				} else {
					expose = (closingOnly && payload.continuationReason === 'work_items')
						|| (!interrupted && payload.continuationReason === 'collab_receipt');
				}
			}
		}
		if (expose) {
			indices.add(index);
			visible.add(text.trim());
			visibleLength += text.length;
		}
	}
	if (historical >= 0) indices.add(historical);
	return indices;
}

// A request handler may write its reply, declare the outcome, then close with
// a one-line acknowledgement. The reply is what the requester receives, so it
// is the turn's result; the acknowledgement stays in the work trail.
function requestReplyIndex(events, last) {
	let respond = -1;
	for (let index = last - 1; index >= 0; index--) {
		const event = events[index];
		if (isPresentationOnly(event)) continue;
		if (isTextAnswer(event)) {
			if (respond < 0) return last;
			const lastText = String(events[last].message?.content || '').trim();
			return lastText.length < Math.min(160, String(event.message.content).trim().length / 3) ? index : last;
		}
		if (respond < 0 && isRespondCall(event)) respond = index;
	}
	return last;
}

function isRespondCall(event) {
	const call = (event?.calls || [])[0];
	if (!call || (call.name || event.toolName) !== 'ConversationRequest') return false;
	try { return JSON.parse(String(call.arguments || '{}')).action === 'respond'; } catch { return String(call.arguments || '').includes('"respond"'); }
}

export function isInlineProcess(entry) {
	const event = entry?.event;
	if (isUserInteractionEvent(event) || event?.operation?.opType === 'agent') return false;
	return entry?.part === 'reasoning' || isReasoningOnlyEvent(event)
		|| ['tool', 'live_tool', 'tool_group'].includes(event?.kind);
}

export function workEntryKey(entry) {
	const {event, index, part} = entry;
	return `${event.presentationId || event.id || event.eventKey || event.message?.id || event.operation?.opId || index}:${part || 'event'}`;
}

export function conversationWorkChunks(entries = [], resultIndex = -1) {
	const isResultIndex = index => (resultIndex instanceof Set ? resultIndex.has(index) : index === resultIndex);
	const chunks = [];
	let lastGroup = null;
	for (const entry of entries) {
		const event = entry.event;
		// The transient runner is a display slot, not another call or a new paragraph.
		// Never pull it across a reply, interruption, approval or Agent card.
		const indicator = event.kind === 'live_status' && event.persistentRunIndicator && entry === entries.at(-1)
			&& !event.interruption && !event.runtimeNotice && !event.queued && !event.failure
			&& Boolean(lastGroup || event.modelOutput);
		const card = entry.part !== 'reasoning' && hasPresentation(event);
		const isResult = card || (isResultIndex(entry.index) && entry.part !== 'reasoning' && event.kind === 'answer');
		const agent = event.operation?.opType === 'agent' || ['Agent', 'AgentContinue', 'AgentMessage', 'AgentStop'].includes(event.calls?.[0]?.name || event.toolName);
		const agentStatus = event.operation?.payload?.task?.status || event.operation?.status || '';
		const activeAgent = agent && !['completed', 'partial', 'cancelled', 'interrupted', 'failed'].includes(agentStatus);
		// Preserve the position and visibility of actionable cards and stop/error
		// notices. Folding presentation is never acknowledgement of an action.
		const interaction = isUserInteractionEvent(event);
		const exposed = isResult || event.failure || event.message?.failure
			|| interaction || event.kind === 'model_retry'
			|| event.kind === 'live_agent' || (event.kind === 'live_status' && !indicator) || activeAgent;
		const kind = exposed ? 'exposed' : 'work';
		let chunk = chunks.at(-1);
		// Only the outer disclosure owns progress prose. Keep each result and
		// interactive card mounted independently of changes in the preceding group.
		if (!chunk || exposed || chunk.kind !== kind) {
			chunk = {kind, key: `${kind}:${workEntryKey(entry)}`, entries: [], sections: []};
			chunks.push(chunk);
		}
		chunk.entries.push(entry);
		const grouped = !exposed && (indicator || agent || isInlineProcess(entry));
		let section = chunk.sections.at(-1);
		if (!grouped || !section?.grouped) {
			section = {key: workEntryKey(entry), grouped, entries: []};
			chunk.sections.push(section);
		}
		if (indicator && grouped) section.indicator = entry;
		else section.entries.push(entry);
		lastGroup = grouped ? section : null;
	}
	if (lastGroup) lastGroup.current = true;
	return chunks;
}

export function workDurationLabel(ms) {
	if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return '';
	const seconds = Math.max(1, Math.floor(Number(ms) / 1000));
	if (seconds < 60) return `${seconds} 秒`;
	const minutes = Math.floor(seconds / 60);
	return minutes < 60 ? `${minutes} 分 ${seconds % 60} 秒` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

export function reasoningDuration(event) {
	const start = eventStartedAtMs(event);
	const boundary = Number(event?.reasoningEndedAtMs || 0);
	if (start > 0 && boundary >= start) return boundary - start;
	const explicit = Number(event?.operation?.payload?.durationMs || event?.durationMs || 0);
	if (explicit > 0) return explicit;
	const end = eventUpdatedAtMs(event);
	return start > 0 && end > start ? end - start : 0;
}

export function processToolLabel(name, fallback = '') {
	return toolDisplayLabel(name, fallback);
}

// Only current measured tokens drive the meter. An unknown reading is not 0%.
export function contextMeter({known = false, tokens = 0, window = 0, threshold = 0} = {}) {
	const used = Math.max(0, Number(tokens) || 0);
	const capacity = Math.max(0, Number(window) || 0), trigger = Math.max(0, Number(threshold) || 0);
	const percent = known && capacity ? used / capacity * 100 : null;
	const triggerPercent = known && trigger ? used / trigger * 100 : null;
	return {used, capacity, trigger, percent, triggerPercent,
		fill: percent === null ? 0 : Math.min(100, percent),
		tone: triggerPercent >= 100 ? 'danger' : triggerPercent >= 85 ? 'warning' : 'normal'};
}
