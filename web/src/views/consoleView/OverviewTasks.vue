<script setup>
import {computed, nextTick, ref, watch} from 'vue';
import {ArrowUpRight, Ban, ChevronDown, ChevronRight, ListChecks, Maximize2, Pencil, Plus, Reply, RotateCcw} from '@lucide/vue';
import {Api, apiError} from '../../api.js';
import OverviewGroup from './OverviewGroup.vue';
import WorkItemStatusIcon from './WorkItemStatusIcon.vue';
import {isClosed, leaves, STATUS_LABELS, statusOf, useWorkItems} from './workItems.js';

const props = defineProps({expanded: Boolean, conversationUuid: String});
const emit = defineEmits(['toggle', 'detail', 'locate', 'reply']);
const store = useWorkItems();
const showAll = ref(false);
const historyLabels = {done: '已完成', dropped: '已放弃、不做'};
const showHistory = ref({done: false, dropped: false});
const number = ref(''), item = ref(null), error = ref(''), retry = ref(0);
const buttons = ref([]), panelButton = ref(null);
const current = computed(() => store.find(number.value));
const closed = computed(() => isClosed(current.value?.status) || isClosed(statusOf(current.value)));
const priority = {doing: 0, in_progress: 0, ask: 1, blocked: 2};
const order = node => store.isCurrent(node.number) ? -1 : priority[statusOf(node)] ?? (store.inFocus(node.number) ? 3 : 4);
const rows = computed(() => {
	// Progress counts actionable leaves, just like the task panel. Finished projects
	// stay accessible without adding their entire history to the active denominator.
	const active = [], done = [], history = [], dropped = [];
	for (const task of store.state.tasks) {
		if (isClosed(task.status)) {
			if (task.status === 'done') history.push(task);
			else dropped.push(task);
			continue;
		}
		for (const node of leaves(task)) {
			if (node.status === 'done') done.push(node);
			else if (isClosed(node.status)) dropped.push(node);
			else active.push(node);
		}
	}
	active.sort((a, b) => order(a) - order(b));
	return {active, done: [...done, ...history], dropped, count: done.length, total: active.length + done.length};
});
const progress = computed(() => rows.value.total ? `${rows.value.count} / ${rows.value.total}` : null);
const source = computed(() => item.value?.events?.find(e => e.source?.opId && !e.source.opId.startsWith('tool:')));
function back() {
	const id = number.value;
	number.value = '';
	emit('detail', '');
	nextTick(() => {
		const origin = buttons.value.find(button => button.dataset.number === id) || panelButton.value;
		origin?.focus({preventScroll: true});
	});
}
function act(action) {
	store.open(number.value, {action, conversationUuid: props.conversationUuid, item: item.value});
}
function select(node) {
	number.value = node.number;
	emit('detail', '任务详情');
}
watch([number, () => store.state.revision, retry], async ([id], _, cleanup) => {
	if (item.value?.number !== id) item.value = null;
	error.value = '';
	if (!id) return;
	if (!current.value) return back();
	let stale = false;
	cleanup(() => { stale = true; });
	try {
		const data = await Api.workItem(props.conversationUuid, id);
		if (!stale) item.value = data.item;
	} catch (e) {
		if (!stale) error.value = apiError(e);
	}
});
defineExpose({back});
</script>

<template>
	<div v-if="current" class="ov-detail">
		<div class="task-state"><WorkItemStatusIcon :status="statusOf(current)"/>{{ STATUS_LABELS[statusOf(current)] }} · #{{ number }}</div>
		<h3>{{ current.title }}</h3>
		<p v-if="current.statusReason">{{ current.statusReason }}</p>
		<div class="actions">
			<button v-if="current.status === 'ask'" type="button" class="ov-action primary" @click="emit('reply', `关于 #${number} ${current.title}：`)"><Reply class="ob-action-icon" aria-hidden="true"/>在对话中答复</button>
			<button type="button" class="ov-action" aria-haspopup="dialog" @click="store.open(number)"><Maximize2 class="ob-action-icon" aria-hidden="true"/>完整任务记录</button>
			<button type="button" class="ov-action" aria-haspopup="dialog" :disabled="!item || !!error" @click="act('edit')"><Pencil class="ob-action-icon" aria-hidden="true"/>编辑</button>
			<button v-if="!closed && number.split('.').length < 3" type="button" class="ov-action" aria-haspopup="dialog" @click="act('add')"><Plus class="ob-action-icon" aria-hidden="true"/>加子项</button>
			<button v-if="!closed" type="button" class="ov-action" aria-haspopup="dialog" @click="act('drop')"><Ban class="ob-action-icon" aria-hidden="true"/>标为不做</button>
			<button v-else type="button" class="ov-action" @click="act('reopen')"><RotateCcw class="ob-action-icon" aria-hidden="true"/>重新打开</button>
		</div>
		<p v-if="error" class="ov-muted" role="alert">{{ error }} <button type="button" class="ov-action" @click="retry++">重新读取</button></p>
		<p v-else-if="!item" class="ov-muted" role="status">正在读取任务…</p>
		<template v-else>
			<button v-if="item.ancestors?.length" type="button" class="ov-more" aria-haspopup="dialog" @click="store.open(item.ancestors.at(-1).number)">
				<ArrowUpRight class="ob-action-icon" aria-hidden="true"/>上一级：{{ item.ancestors.at(-1).title }}
			</button>
			<p v-if="item.description">{{ item.description }}</p>
			<template v-if="item.criteria?.length"><h4>完成标准</h4><ul><li v-for="(text, i) in item.criteria" :key="i">{{ text }}</li></ul></template>
			<button v-if="source" type="button" class="ov-more" @click="emit('locate', {number, opId: source.source.opId, label: '任务来源消息'})">
				<ArrowUpRight :size="15"/>回到原消息
			</button>
		</template>
	</div>
	<OverviewGroup v-else name="tasks" title="当前任务" :icon="ListChecks" :count="progress" :expanded="expanded" @toggle="emit('toggle')">
		<template #actions>
			<button ref="panelButton" type="button" class="ov-icon" title="打开任务面板" aria-label="打开任务面板" aria-haspopup="dialog" @click="store.open()"><Maximize2 aria-hidden="true"/></button>
		</template>
		<p v-if="store.state.error" class="ov-muted" role="alert">任务读取失败。<button type="button" class="ov-more" @click="store.refresh()">重试</button></p>
		<p v-else-if="!store.state.loaded" class="ov-muted">正在读取…</p>
		<p v-else-if="!rows.total && !rows.done.length && !rows.dropped.length" class="ov-muted">暂无进行中的任务</p>
		<div v-if="rows.total" class="task-progress" role="progressbar" aria-label="任务进度" :aria-valuemax="rows.total" :aria-valuenow="rows.count">
			<i :style="{width: `${100 * rows.count / rows.total}%`}"></i>
		</div>
		<button v-for="node of showAll ? rows.active : rows.active.slice(0, 4)" :key="node.number" ref="buttons" :data-number="node.number" type="button" class="ov-row task-row" :data-status="statusOf(node)"
		        :title="`#${node.number} ${node.title}`" @click="select(node)">
			<WorkItemStatusIcon :status="statusOf(node)" :spinning="store.isCurrent(node.number)"/>
			<span class="ov-label">{{ node.title }}</span><span v-if="statusOf(node) !== 'todo'" class="ov-meta">{{ STATUS_LABELS[statusOf(node)] }}</span>
		</button>
		<button v-if="rows.active.length > 4" type="button" class="ov-more" :aria-expanded="showAll" @click="showAll = !showAll">{{ showAll ? '收起' : `另有 ${rows.active.length - 4} 项` }}</button>
		<template v-for="(label, key) in historyLabels" :key="key">
			<div v-if="rows[key].length">
				<button type="button" class="ov-more" :aria-expanded="showHistory[key]" @click="showHistory[key] = !showHistory[key]">
					<ChevronDown v-if="showHistory[key]" :size="14"/><ChevronRight v-else :size="14"/>{{ label }} {{ rows[key].length }} 项
				</button>
				<template v-if="showHistory[key]">
					<button v-for="node of rows[key]" :key="node.number" ref="buttons" :data-number="node.number" type="button" class="ov-row task-row" :title="node.title" @click="select(node)">
						<WorkItemStatusIcon :status="statusOf(node)"/><span class="ov-label">{{ node.title }}</span>
					</button>
				</template>
			</div>
		</template>
	</OverviewGroup>
</template>

<style scoped>
.task-progress { height: 4px; margin: 4px 0 8px; background: var(--ob-border); border-radius: 4px; overflow: hidden; }
.task-progress i { display: block; height: 100%; background: rgb(var(--ob-jade-rgb)); transition: width var(--ob-shift); }
.task-row :deep(.wi-status-icon) { width: 15px; color: var(--ob-text-subtle); }
.task-row :deep(.wi-status-icon svg) { width: 17px; height: 17px; }
.task-row:is([data-status=doing], [data-status=in_progress]) { --tone: rgb(var(--ob-jade-rgb)); }
.task-row[data-status=ask] { --tone: var(--ob-warning); }
.task-row[data-status=blocked] { --tone: var(--ob-danger); }
.task-row[data-status] :is(.ov-meta, .wi-status-icon) { color: var(--tone, var(--ob-text-subtle)); }
.task-row:is([data-status=doing], [data-status=in_progress]) .ov-label { color: var(--tone); }
.task-state, .actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.task-state { color: var(--ob-text-subtle); font-size: var(--ob-size-caption); }
.actions { margin-block: 12px; }
.ov-detail .actions .ov-action { padding-inline: 7px; }
h3 { font-size: var(--ob-size-section); font-weight: var(--ob-weight-title); line-height: var(--ob-line-title); margin-block: 12px; }
h4 { font-weight: var(--ob-weight-title); margin-top: 14px; }
p, li { font-size: var(--ob-size-body); line-height: var(--ob-line-body); white-space: pre-line; margin-block: 8px; }
ul { padding-left: 18px; list-style: disc; }
</style>
