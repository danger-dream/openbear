<script setup>
import {computed, nextTick, ref, watch} from 'vue';
import {ArrowLeft, Expand, PanelRightClose, Shrink, X} from '@lucide/vue';
import {notesSettings} from '../../notesSettings.js';
import OverviewTasks from './OverviewTasks.vue';
import OverviewMemory from './OverviewMemory.vue';
import OverviewNotes from './OverviewNotes.vue';
import OverviewFiles from './OverviewFiles.vue';

const props = defineProps({conversationUuid: String, turns: Array, running: Boolean, visible: Boolean, floating: Boolean, folded: Array});
const emit = defineEmits(['close', 'update:folded', 'manage-memory', 'edit-memory', 'delete-memory', 'manage-notes', 'manage-files', 'locate-note', 'locate-file', 'locate-task', 'insert-text', 'reply', 'opening']);
const groups = computed(() => ['tasks', 'memory', ...(notesSettings.enabled ? ['notes'] : []), 'files']);
const expanded = name => !props.folded.includes(name);
const allClosed = computed(() => !groups.value.some(expanded));
function toggle(name) {
	emit('update:folded', expanded(name) ? [...props.folded, name] : props.folded.filter(other => other !== name));
}
const tasks = ref(null), memory = ref(null), notes = ref(null);
const detail = ref(''), heading = ref(''), scroll = ref(null), panel = ref(null), backButton = ref(null);
let savedTop = 0, origin;
function showDetail(name, title) {
	if (title && !detail.value) {
		savedTop = scroll.value.scrollTop;
		origin = document.activeElement;
	}
	detail.value = title ? name : '';
	heading.value = title;
	nextTick(() => {
		if (!scroll.value) return;
		scroll.value.scrollTop = title ? 0 : savedTop;
		if (!title && origin?.isConnected) origin.focus({preventScroll: true});
		else if (!panel.value.contains(document.activeElement)) backButton.value?.focus({preventScroll: true});
	});
}
function back() { ({tasks, memory, notes})[detail.value]?.value?.back(); }
function escape(event) {
	if (event.isComposing || event.defaultPrevented) return;
	if (detail.value) back();
	else emit('close');
}
watch(() => notesSettings.enabled, enabled => {
	if (!enabled && detail.value === 'notes') showDetail('notes', '');
});
watch(() => props.floating, active => {
	if (active) nextTick(() => panel.value?.focus({preventScroll: true}));
}, {immediate: true});
</script>

<template>
	<aside ref="panel" class="session-overview" aria-label="会话概览" :class="{'is-floating': floating}" tabindex="-1"
	       :inert="!visible" :aria-hidden="!visible" @keydown.esc.stop="escape">
		<header class="ov-top">
			<button v-if="detail" ref="backButton" type="button" class="ov-icon" aria-label="返回会话概览" title="返回会话概览" @click="back"><ArrowLeft/></button>
			<h2 :title="heading || '会话概览'">{{ heading || '会话概览' }}</h2>
			<button v-if="!detail" type="button" class="ov-icon" :title="allClosed ? '全部展开' : '全部折叠'" :aria-label="allClosed ? '全部展开' : '全部折叠'"
			        @click="emit('update:folded', allClosed ? [] : groups)"><Expand v-if="allClosed"/><Shrink v-else/></button>
			<button type="button" class="ov-icon" aria-label="收起会话概览" title="收起会话概览" @click="emit('close')"><X v-if="floating"/><PanelRightClose v-else/></button>
		</header>
		<div ref="scroll" class="ov-scroll">
			<div v-show="!detail || detail === 'tasks'">
				<OverviewTasks ref="tasks" :expanded="expanded('tasks')" :conversation-uuid="conversationUuid" @toggle="toggle('tasks')"
				               @detail="showDetail('tasks', $event)" @locate="emit('locate-task', $event)" @reply="emit('reply', $event)"/>
			</div>
			<div v-show="!detail || detail === 'memory'">
				<OverviewMemory ref="memory" :expanded="expanded('memory')" :visible="visible" :conversation-uuid="conversationUuid" @toggle="toggle('memory')"
				                @detail="showDetail('memory', $event)" @manage="emit('manage-memory')" @edit="emit('edit-memory', $event)" @delete="emit('delete-memory', $event)"/>
			</div>
			<div v-if="notesSettings.enabled" v-show="!detail || detail === 'notes'">
				<OverviewNotes ref="notes" :expanded="expanded('notes')" :visible="visible" :conversation-uuid="conversationUuid" @toggle="toggle('notes')"
				               @detail="showDetail('notes', $event)" @manage="emit('manage-notes')" @locate="emit('locate-note', $event)" @insert-text="emit('insert-text', $event)"/>
			</div>
			<div v-show="!detail">
				<OverviewFiles :expanded="expanded('files')" :visible="visible" :conversation-uuid="conversationUuid" :turns="turns" :running="running"
				               @toggle="toggle('files')" @manage="emit('manage-files')" @locate="emit('locate-file', $event)" @insert-text="emit('insert-text', $event)" @opening="emit('opening')"/>
			</div>
		</div>
	</aside>
</template>

<style scoped>
.session-overview {
	--ov-space: 12px;
	--ov-inset: 18px;
	position: absolute;
	inset: 0 0 0 auto;
	z-index: 35;
	display: flex;
	flex-direction: column;
	width: var(--overview-width);
	max-width: 100%;
	border-left: 1px solid var(--ob-chat-line);
	background: linear-gradient(rgb(var(--ob-sidebar-rgb) / .52), rgb(var(--ob-sidebar-rgb) / .52)), var(--ob-chat-bg);
	color: var(--ob-text);
	font-size: var(--ob-size-control);
	line-height: var(--ob-line-control);
	outline: none;
}
.session-overview.is-floating { z-index: 56; box-shadow: var(--ob-shadow-popover); }
.ov-top { flex: none; display: flex; align-items: center; gap: 3px; padding: 0 10px 0 var(--ov-inset); height: var(--console-header-height); }
.ov-top h2 { flex: 1; min-width: 0; margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--ob-size-nav); line-height: var(--ob-line-body); font-weight: var(--ob-weight-title); color: var(--ob-text-strong); }
.ov-top .ov-icon:first-child { margin-left: -7px; }
.ov-scroll { min-height: 0; flex: 1; padding: 0 var(--ov-inset) 20px; overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: transparent transparent; }
.ov-scroll:hover { scrollbar-color: var(--ob-scrollbar) transparent; }
.ov-scroll > div { border-top: 1px solid var(--ob-chat-line); }
.session-overview :deep(button:focus-visible) { outline: 2px solid var(--ob-blue); outline-offset: -2px; }
.session-overview :deep(button:not(:disabled)) { cursor: pointer; }
.session-overview :deep(button:disabled) { cursor: default; color: var(--ob-text-disabled); }
.session-overview :deep(.lucide) { flex: none; stroke-width: var(--ob-icon-stroke); }
.session-overview :deep(:is(.ov-icon, .ov-row, .ov-action, .ov-more)) { display: inline-flex; align-items: center; justify-content: center; border-radius: 7px; gap: 6px; transition: background var(--ob-feedback), color var(--ob-feedback); }
.session-overview :deep(:is(.ov-icon, .ov-row, .ov-action, .ov-more):not(:disabled):hover) { background: var(--ob-hover); color: var(--ob-text-strong); }
.session-overview :deep(.ov-icon) { flex: none; padding: 0; width: 30px; height: 30px; color: var(--ob-text-subtle); }
.session-overview :deep(.ov-icon svg) { width: var(--ob-icon-inline); height: var(--ob-icon-inline); }
.ov-top .ov-icon svg { width: var(--ob-icon-toolbar); height: var(--ob-icon-toolbar); }
.session-overview :deep(.ov-row) { justify-content: flex-start; text-align: left; width: calc(100% + 12px); min-height: 32px; margin: 0 -6px; padding: 5px 6px; gap: 8px; color: var(--ob-text); }
.session-overview :deep(.ov-label) { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.session-overview :deep(:is(.ov-meta, .ov-muted, .ov-more)) { font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); color: var(--ob-text-muted); }
.session-overview :deep(.ov-muted) { padding-block: 4px; margin: 0; overflow-wrap: anywhere; }
.session-overview :deep(.ov-more) { padding: 4px 6px; min-height: 28px; margin-left: -6px; }
.session-overview :deep(.ov-detail) { padding-top: var(--ov-inset); overflow-wrap: anywhere; }
.session-overview :deep(.ov-action) { padding: 5px 10px; border: 1px solid var(--ob-border-strong); min-height: 32px; }
.session-overview :deep(.ov-action.primary:not(:disabled)) { color: var(--ob-chat-button-text); background: var(--ob-chat-button); }
.session-overview :deep(.ov-action.primary:not(:disabled):hover) { background: var(--ob-text); color: var(--ob-chat-button-text); }
@media (max-height: 880px) {
	.session-overview { --ov-space: 8px; --ov-inset: 16px; }
	.session-overview :deep(.ov-row) { min-height: 30px; padding-block: 4px; }
}
html.obd .ov-top { background: var(--ob-header); box-shadow: inset 0 -1px var(--ob-chat-line); }
html.obd .ov-scroll > div:first-child { border-top: none; }
html.obd-pc:not(.assistant-docked) .ov-top { padding-inline: 10px max(10px, var(--obd-right, 0px) - 6px); gap: 1px; }
html.obd .ov-top { -webkit-app-region: drag; user-select: none; }
/* Only the visible overlay owns the hit area. Element keeps closed dialogs mounted. */
html.obd body:has(.el-overlay:not([style*="display: none"]), dialog[open], .image-lightbox, [aria-modal=true]:not([hidden], .el-overlay *, .ia-pane, [style*="display: none"])) .ov-top { -webkit-app-region: no-drag; }
@media (max-width: 760px) {
	.session-overview { display: none; }
}
html.obd .ov-top button { -webkit-app-region: no-drag; }
</style>
