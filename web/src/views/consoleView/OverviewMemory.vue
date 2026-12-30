<script setup>
import {computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch} from 'vue';
import {Bookmark, Brain, Maximize2, Plus, RefreshCw, SquarePen, Trash2} from '@lucide/vue';
import {Api} from '../../api.js';
import InteractionMarkdown from './InteractionMarkdown.vue';
import OverviewGroup from './OverviewGroup.vue';
import {createTaskMemoryRequestGate} from './taskMemoryRequestGate.js';
import {TASK_MEMORY_CHANGED_EVENT_KEY, createTaskMemoryChangedEventGate} from './taskMemoryUiState.js';

const props = defineProps({conversationUuid: String, expanded: Boolean, visible: Boolean});
const emit = defineEmits(['toggle', 'manage', 'edit', 'delete', 'detail']);
const identity = computed(() => ({
	conversationUuid: props.conversationUuid?.startsWith('local:') ? '' : props.conversationUuid || '',
	scopeType: 'conversation',
}));
const requests = createTaskMemoryRequestGate();
const changed = inject(TASK_MEMORY_CHANGED_EVENT_KEY, ref(null));
const events = createTaskMemoryChangedEventGate();
const items = ref([]);
const count = ref(0);
const loading = ref(false);
const failed = ref(false);
const showAll = ref(false);
const previewCount = 3;
const visibleItems = computed(() => showAll.value ? items.value : items.value.slice(0, previewCount));
const detail = ref(null);
const reading = ref(false);
const readFailed = ref(false);
const rows = ref([]), manageButton = ref(null);

async function loadList() {
	if (!props.visible || !identity.value.conversationUuid) return;
	const token = requests.capture(identity.value, 'items');
	loading.value = true;
	failed.value = false;
	try {
		// One page covers the 50 active memories per scope. Bodies are fetched only on demand.
		const data = await Api.taskMemories(token.conversationUuid, {
			scopeType: token.scopeType, includeDeleted: 0, offset: 0, limit: 50,
		});
		if (!requests.isCurrent(token, identity.value)) return;
		items.value = Array.isArray(data.items) ? data.items : [];
		count.value = Number(data.activeTotal ?? data.total ?? items.value.length);
		const selected = detail.value;
		if (!selected) return;
		const latest = items.value.find(item => item.memoryUuid === selected.memoryUuid);
		if (!latest && items.value.length === count.value) back();
		else if (latest?.revision > selected.revision) void view(latest);
	} catch {
		if (requests.isCurrent(token, identity.value)) failed.value = true;
	} finally {
		if (requests.isCurrent(token, identity.value)) loading.value = false;
	}
}

async function view(item) {
	const token = requests.capture(identity.value, 'detail');
	if (!detail.value) emit('detail', '会话记忆');
	detail.value = item;
	reading.value = true;
	readFailed.value = false;
	try {
		const data = await Api.taskMemory(token.conversationUuid, item.memoryUuid, {
			scopeType: token.scopeType, includeDeleted: 0,
		});
		if (!requests.isCurrent(token, identity.value)) return;
		if (data?.memory?.memoryUuid === item.memoryUuid) detail.value = data.memory;
		else readFailed.value = true;
	} catch {
		if (requests.isCurrent(token, identity.value)) readFailed.value = true;
	} finally {
		if (requests.isCurrent(token, identity.value)) reading.value = false;
	}
}

function back() {
	const uuid = detail.value?.memoryUuid;
	requests.capture(identity.value, 'detail');
	detail.value = null;
	emit('detail', '');
	nextTick(() => {
		if (!props.visible || detail.value) return;
		const origin = rows.value.find(row => row.dataset.memory === uuid) || manageButton.value;
		origin?.focus({preventScroll: true});
	});
}

watch([() => props.conversationUuid, () => props.visible], () => {
	requests.invalidate();
	events.reset(identity.value);
	if (detail.value) back();
	items.value = [];
	count.value = 0;
	showAll.value = loading.value = failed.value = false;
	void loadList();
}, {immediate: true});
watch(changed, event => {
	if (!props.visible) return;
	const stale = event?.type === 'task_memory.refresh' && event.conversationUuid === identity.value.conversationUuid;
	if (stale || events.accept(event, identity.value)) void loadList();
});
onMounted(() => window.addEventListener('focus', loadList));
onBeforeUnmount(() => {
	requests.dispose();
	window.removeEventListener('focus', loadList);
});
defineExpose({back});
</script>

<template>
	<article v-if="detail" class="ov-detail" aria-label="记忆详情" :aria-busy="reading">
		<div class="memory-title">
			<h3>{{ detail.name }}</h3>
			<button type="button" class="ov-action" :disabled="reading || readFailed" aria-haspopup="dialog" @click="emit('edit', detail)">
				<SquarePen class="ob-action-icon" aria-hidden="true"/>编辑
			</button>
			<button type="button" class="ov-icon memory-delete" title="删除会话记忆" aria-label="删除会话记忆" aria-haspopup="dialog"
			        :disabled="reading || readFailed" @click="emit('delete', detail)"><Trash2 class="ob-action-icon" aria-hidden="true"/></button>
		</div>
		<p v-if="detail.description" class="memory-description">{{ detail.description }}</p>
		<p v-if="!reading && !readFailed" class="memory-description">{{ detail.autoReinjectCatalog ? '自动提供给模型' : '按需读取' }} · {{ detail.visibleToAgents ? 'Agent 可读取' : '不向 Agent 共享' }}</p>
		<div v-if="readFailed" class="ov-muted" role="alert">
			暂时无法读取正文。<button type="button" class="ov-action" @click="view(detail)">重试</button>
		</div>
		<div v-else-if="reading" class="ov-muted" role="status">正在读取正文…</div>
		<InteractionMarkdown v-else-if="detail.body" class="memory-body" :text="detail.body"/>
		<div v-else class="ov-muted">这条记忆没有正文。</div>
	</article>
	<OverviewGroup v-else name="memory" title="会话记忆" :icon="Brain" :count="count" :expanded="expanded" @toggle="emit('toggle')">
		<template #actions>
			<button type="button" class="ov-icon" title="刷新会话记忆" aria-label="刷新会话记忆" :disabled="!identity.conversationUuid || loading"
			        @click="loadList"><RefreshCw class="ob-action-icon" aria-hidden="true"/></button>
			<button ref="manageButton" type="button" class="ov-icon" title="打开完整记忆管理" aria-label="打开完整记忆管理" aria-haspopup="dialog"
				:disabled="!identity.conversationUuid" @click="emit('manage')"><Maximize2 class="ob-action-icon" aria-hidden="true"/></button>
			<button type="button" class="ov-icon" title="新增会话记忆" aria-label="新增会话记忆" aria-haspopup="dialog"
				:disabled="!identity.conversationUuid" @click="emit('edit', null)"><Plus class="ob-action-icon" aria-hidden="true"/></button>
		</template>
		<button v-for="item in visibleItems" :key="item.memoryUuid" ref="rows" type="button" class="ov-row" :data-memory="item.memoryUuid"
			:title="item.name" @click="view(item)">
			<Bookmark class="ob-action-icon" aria-hidden="true"/><span class="ov-label">{{ item.name }}</span>
		</button>
		<div v-if="!identity.conversationUuid" class="ov-muted">会话建立后可添加记忆。</div>
		<div v-else-if="failed" class="ov-muted" role="alert">
			记忆加载失败。<button type="button" class="ov-action" @click="loadList">重试</button>
		</div>
		<div v-else-if="!items.length" class="ov-muted" role="status">{{ loading ? '正在加载…' : '暂无会话记忆' }}</div>
		<button v-if="items.length > previewCount" type="button" class="ov-more" :aria-expanded="showAll" @click="showAll = !showAll">
			{{ showAll ? '收起' : `查看更多（${items.length - previewCount}）` }}
		</button>
	</OverviewGroup>
</template>

<style scoped>
.memory-title { display: flex; align-items: flex-start; gap: 8px; }
.memory-title h3 { flex: 1; min-width: 0; margin: 4px 0; overflow-wrap: anywhere; color: var(--ob-text-strong); font-size: var(--ob-size-body); line-height: var(--ob-line-body); font-weight: var(--ob-weight-title); }
.memory-title .ov-action { flex: none; }
.ov-detail .memory-title .memory-delete:not(:disabled):hover { color: var(--ob-danger); background: var(--ob-danger-soft); }
.memory-description { margin: 4px 0 0; color: var(--ob-text-subtle); font-size: var(--ob-size-control); line-height: var(--ob-line-control); overflow-wrap: anywhere; white-space: pre-wrap; }
.memory-body { margin-top: 12px; color: var(--ob-text); font-size: var(--ob-size-body); line-height: var(--ob-line-body); }
</style>
