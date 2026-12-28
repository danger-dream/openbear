<script setup>
import {X} from '@lucide/vue';
import {useDrawerSheet} from './useDrawerSheet.js';

const props = defineProps({title: {type: String, required: true}, panelClass: String});
const visible = defineModel({type: Boolean, default: false});
const emit = defineEmits(['opened', 'closed']);
const {phone, sheetStyle, sheetDragging, sheetClosed, dragStart, dragMove, dragEnd, dragCancel} = useDrawerSheet(visible);
</script>

<template>
	<el-drawer v-if="phone" v-model="visible" direction="btt" size="auto" append-to-body :title="props.title" :show-close="false"
	           class="conversation-sheet mobile-viewport-sheet" :class="[props.panelClass, {'is-dragging': sheetDragging}]" :style="sheetStyle"
	           modal-class="conversation-sheet-overlay" @opened="emit('opened')" @closed="sheetClosed(); emit('closed')">
		<template #header="{titleId, close}">
			<div class="conversation-sheet-head" @pointerdown="dragStart" @pointermove="dragMove" @pointerup="dragEnd" @pointercancel="dragCancel">
				<h2 :id="titleId">{{ props.title }}</h2>
				<button type="button" :aria-label="`关闭${props.title}`" @click="close()"><X :size="18" :stroke-width="1.6"/></button>
			</div>
		</template>
		<slot/>
	</el-drawer>
	<el-dialog v-else v-model="visible" :title="props.title" :class="props.panelClass" width="min(368px, calc(100vw - 24px))"
	           append-to-body align-center @opened="emit('opened')" @closed="emit('closed')">
		<slot/>
	</el-dialog>
</template>

<style>
.conversation-sheet.el-drawer.btt {
	max-height: calc(var(--mobile-viewport-height, 100dvh) - 40px - env(safe-area-inset-top, 0px));
	border-radius: 20px 20px 0 0;
	background: var(--ob-chat-panel);
	color: var(--ob-chat-text);
	transition: transform 280ms cubic-bezier(.22,.68,0,1);
}
.conversation-sheet > .el-drawer__header { flex: none; margin: 0; padding: 0 16px; }
.conversation-sheet > .el-drawer__body { min-height: 0; padding: 0 16px max(16px, env(safe-area-inset-bottom, 0px)); overflow-y: auto; overscroll-behavior: contain; }
.conversation-sheet-head {
	position: relative; display: flex; align-items: center; justify-content: space-between; gap: 12px;
	padding: 12px 0 6px; touch-action: none; color: var(--ob-chat-text);
}
.conversation-sheet-head::before { content: ''; position: absolute; top: 7px; left: calc(50% - 16px); width: 32px; height: 3px; border-radius: 3px; background: var(--ob-chat-border); }
.conversation-sheet-head h2 { font-size: 15px; font-weight: 600; }
.conversation-sheet-head button { display: grid; place-items: center; width: 44px; height: 44px; margin-right: -8px; border-radius: 50%; color: var(--ob-chat-subtle); }
.conversation-sheet-head button:active { background: var(--ob-hover); }
.conversation-sheet.el-drawer.is-dragging { transition: none; user-select: none; }
.conversation-sheet-overlay.el-drawer-fade-enter-active, .conversation-sheet-overlay.el-drawer-fade-leave-active { transition: background-color 280ms linear; }
.conversation-sheet-overlay.el-drawer-fade-leave-from .conversation-sheet { transform: translateY(var(--sheet-drag-y, 0px)); }
.conversation-sheet-overlay.el-drawer-fade-leave-active .conversation-sheet { pointer-events: none; }
@media (prefers-reduced-motion: reduce) {
	.conversation-sheet.el-drawer.btt, .conversation-sheet-overlay.el-drawer-fade-enter-active, .conversation-sheet-overlay.el-drawer-fade-leave-active { transition: none; }
}
</style>
