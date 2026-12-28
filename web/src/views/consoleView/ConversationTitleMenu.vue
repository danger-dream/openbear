<script setup>
import {computed, ref} from 'vue';
import {Archive, ArchiveRestore, Copy, Files, FolderInput, Info, LocateFixed, Pencil, Pin, PinOff, RefreshCw, Sparkles, Trash2} from '@lucide/vue';

const props = defineProps({menu: Object, running: Boolean});
const emit = defineEmits(['choose']);
const list = ref(null);
const actions = computed(() => {
	const row = props.menu?.row;
	if (!row) return [];
	return [
		{key: 'pin', label: row.pinned ? '取消置顶' : '置顶', icon: row.pinned ? PinOff : Pin},
		{key: 'rename', label: '重命名', icon: Pencil},
		{key: 'generate-title', label: props.menu.generating ? '正在生成…' : '生成会话名称', icon: Sparkles},
		{key: 'duplicate', label: '复制会话', icon: Copy, divider: true},
		{key: 'move', label: '移动到…', icon: FolderInput, hidden: row.assistant},
		{key: 'locate', label: '在目录中定位', icon: LocateFixed},
		{key: 'view-resources', label: '查看资源', icon: Files, divider: true},
		{key: 'conversation-properties', label: '会话属性', icon: Info},
		{key: 'refresh-prompt', label: '更新系统提示词…', icon: RefreshCw},
		{key: 'archive', label: row.archived ? '取消归档' : '归档', icon: row.archived ? ArchiveRestore : Archive, divider: true},
		{key: 'delete-conversation', label: '删除会话', icon: Trash2},
	].filter(action => !action.hidden);
});
function focusFirst() { list.value?.querySelector('button:enabled')?.focus({preventScroll: true}); }
defineExpose({focusFirst});
</script>

<template>
	<div ref="list" class="conversation-title-actions" role="group" aria-label="当前会话操作">
		<p v-if="!menu?.row" role="status">正在读取会话…</p>
		<template v-for="action in actions" :key="action.key">
			<hr v-if="action.divider"/>
			<button type="button" :class="{danger: action.key === 'delete-conversation'}"
			        :disabled="menu.disabled(action.key, menu.row, running)" @click="emit('choose', action.key)">
				<component :is="action.icon" :size="16" :stroke-width="1.7" aria-hidden="true"/>{{ action.label }}
			</button>
		</template>
	</div>
</template>

<style scoped>
.conversation-title-actions { color: var(--ob-text-strong); font-size: 13px; line-height: 1.4; }
.conversation-title-actions button {
	display: flex; align-items: center; gap: 12px; width: 100%; min-height: 32px; padding: 7px 11px;
	border: 0; border-radius: 8px; background: transparent; color: inherit; font: inherit; cursor: pointer;
}
.conversation-title-actions button:disabled { opacity: .43; cursor: default; }
.conversation-title-actions button:focus-visible { outline: 2px solid var(--ob-focus); outline-offset: -2px; }
.conversation-title-actions button.danger { color: var(--ob-danger); }
.conversation-title-actions hr { margin: 4px 7px; border: 0; border-top: 1px solid var(--ob-border); }
.conversation-title-actions p { margin: 7px 11px; color: var(--ob-text-subtle); }
@media (hover: hover) { .conversation-title-actions button:enabled:hover { background: var(--ob-hover); } }
@media (max-width: 760px) {
	.conversation-title-actions button { min-height: 44px; font-size: 14px; }
	.conversation-title-actions button:enabled:active { background: var(--ob-hover); }
}
</style>

<style>
.el-popover.el-popper.conversation-title-popover {
	max-height: calc(100dvh - 68px); overflow-y: auto; overscroll-behavior: contain; padding: 5px;
	border: 1px solid var(--ob-border-strong); border-radius: 13px; background: var(--ob-floating-control); box-shadow: var(--ob-shadow-popover);
}
.conversation-title-sheet .conversation-sheet-head { min-width: 0; }
.conversation-title-sheet .conversation-sheet-head h2 { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.conversation-title-sheet .conversation-sheet-head button { flex: none; }
</style>
