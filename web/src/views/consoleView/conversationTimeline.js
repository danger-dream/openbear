import {hasPresentation, repeatsPresentation} from '../../innerApps/shell/answer.js';
import {answerHasReasoning, isContextCompactionOperation} from "../../timelineProjection.js";
import {isUserInteractionEvent} from "./userInteractionPresentation.js";

function agentEventStatus(event = {}) {
	const operation = event?.operation && typeof event.operation === "object" ? event.operation : {};
	const operationPayload = operation?.payload && typeof operation.payload === "object" ? operation.payload : {};
	const livePayload = event?.livePayload && typeof event.livePayload === "object" ? event.livePayload : {};
	const task = operationPayload?.task && typeof operationPayload.task === "object"
		? operationPayload.task
		: livePayload?.task && typeof livePayload.task === "object" ? livePayload.task : {};
	return String(task.status || operation.status || operationPayload.status || livePayload.status || event?.status || "").trim();
}

function isFailedAgentEvent(event = {}) {
	return agentEventStatus(event) === "failed";
}

// A failed Agent's live row gives way to its persisted card, which stays in the
// turn and folds into its work detail like other finished Agents.
export function isConversationTimelineEvent(event, _primaryToolName = "", _agentEvent = false) {
	if (event?.kind === "answer") return Boolean(String(event?.message?.content || "").trim() || hasPresentation(event) || answerHasReasoning(event));
	if (event?.kind === "live_status") return Boolean(event?.persistentRunIndicator || event?.interruption || event?.runtimeNotice);
	if (event?.kind === "model_retry") return true;
	if (event?.kind === "live_agent") return !isFailedAgentEvent(event);
	if (isUserInteractionEvent(event)) return true;
	if (event?.operation?.internal) return isContextCompactionOperation(event.operation);
	if (event?.kind === 'live_tool' || event?.kind === 'tool_group') return true;
	return event?.kind === "tool";
}

function isTextAnswer(event) {
	return event?.kind === "answer" && Boolean(String(event?.message?.content || "").trim());
}

export function shouldRenderAssistantDivider(entries = [], index = 0) {
	const currentIndex = Number(index);
	if (!Number.isInteger(currentIndex) || currentIndex <= 0) return false;
	return isTextAnswer(entries[currentIndex - 1]?.event) && isTextAnswer(entries[currentIndex]?.event);
}

export function conversationTimelineEntries(events = [], primaryToolNameForEvent = () => "", isAgentEventForEvent = () => false, hidden = null) {
	const entries = [];
	if (!Array.isArray(events)) return entries;
	for (const [index, event] of events.entries()) {
		if (hidden?.(event) || !isConversationTimelineEvent(event, primaryToolNameForEvent(event), isAgentEventForEvent(event))) continue;
		if (event.kind === 'answer' && answerHasReasoning(event)) {
			entries.push({event, index, part: 'reasoning'});
			if (isTextAnswer(event) || hasPresentation(event)) entries.push({event, index, part: 'answer'});
			continue;
		}
		const previous = entries.at(-1);
		if (previous?.index === index - 1 && repeatsPresentation(previous.event, event)) {
			// Retain both operations for visibility/restore. Only the visible row is
			// paired: final id, timestamp, exact Markdown and receipt's existing mount.
			const {presentations} = previous.event.message;
			entries[entries.length - 1] = {...previous, index, event: {
				...event, presentationId: previous.event.id, message: {...event.message, presentations},
			}};
		} else entries.push({event, index});
	}
	return entries;
}
