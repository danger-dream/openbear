<script setup>
import {computed, inject, onBeforeUnmount, ref, shallowRef, watch} from 'vue';
import {ArrowUpRight, Files, LayoutGrid, LocateFixed, Maximize2} from '@lucide/vue';
import MarkdownIt from 'markdown-it';
import {Api} from '../../api.js';
import {artifactFromUrl, artifactRecord, openArtifactPreview} from '../../artifacts/artifactFiles.js';
import {artifactPresentation} from '../../artifacts/artifactPresentation.js';
import {answerDisplays, hasPresentation} from '../../innerApps/shell/answer.js';
import OverviewGroup from './OverviewGroup.vue';
import ResourceGlyph from './ResourceGlyph.vue';
import {legacyVisible, resourceItem} from './resourceViews.js';

const props = defineProps({conversationUuid: String, expanded: Boolean, visible: Boolean, turns: Array, running: Boolean});
const emit = defineEmits(['toggle', 'manage', 'locate', 'opening']);
const workspace = inject('openbear.appWorkspace', null);
// A committed deletion may concern only turns outside the loaded window.
const filesRevision = inject('openbear.overviewFilesRevision', null);
const uuid = computed(() => props.visible && !props.conversationUuid?.startsWith('local:') ? props.conversationUuid : '');
const pane = computed(() => uuid.value && workspace?.value?.conversationUuid === uuid.value ? workspace.value : null);
const recent = shallowRef([]), history = shallowRef(null);
const preview = 3, pageSize = 12, shown = ref(preview);
const loading = ref(false), failed = ref(false);
let pending, markdown;

// Only parse completed answers with a delivery link. Code samples, arbitrary URLs
// and still-local workspace paths must not turn into file or thumbnail requests.
const links = new WeakMap();
function answerFiles(message) {
	if (links.has(message)) return links.get(message);
	const files = [];
	if (message.content?.includes('/api/conversations/') && message.content.includes('/artifacts/')) {
		markdown ??= new MarkdownIt();
		for (const block of markdown.parse(message.content, {})) {
			if (block.type !== 'inline') continue;
			for (const [index, token] of block.children.entries()) {
				const image = token.type === 'image';
				if (!image && token.type !== 'link_open') continue;
				const identity = artifactFromUrl(token.attrGet(image ? 'src' : 'href'));
				if (!identity || identity.toolFile) continue;
				const label = image ? token.content : block.children[index + 1]?.content;
				files.push({identity, fileName: label?.trim() || (image ? '图片' : '回复附件'), image: image || undefined});
			}
		}
	}
	links.set(message, files);
	return files;
}

function collect(uuid) {
	const rows = new Map();
	function file(item, source, group) {
		if (item.identity?.conversationUuid !== uuid) return;
		// catalog._delivery uses the artifact UUID as both the resource id
		// and thumbnail key, including for uploads (not the attachment id).
		const id = item.identity.artifactUuid;
		rows.set(id, {...item, ...source, id, group, snapshot: true, canOpen: true});
	}
	for (const turn of props.turns || []) {
		const user = turn.user, turnUuid = user?.turnUuid || turn.turnUuid;
		for (const item of user?.attachments || []) {
			const identity = artifactFromUrl(item.contentUrl || item.previewUrl);
			if (!identity || identity.toolFile) continue;
			file({identity, fileName: item.fileName || item.name, mimeType: item.mimeType},
				{operationId: user.opId, turnUuid, createdAt: user.createdAt}, 'uploaded');
		}
		for (const event of turn.events || []) {
			const {message, operation} = event;
			if (event.kind !== 'answer' || !message || message.live || message.failure || event.failure) continue;
			if (operation?.conversationUuid && operation.conversationUuid !== uuid) continue;
			const source = {operationId: event.id || operation?.opId || message.eventKey, turnUuid: event.turnUuid || turnUuid,
				createdAt: event.ts / 1000 || message.createdAt || turn.startAt};
			if (hasPresentation(event)) {
				for (const {appId, title} of answerDisplays(message.presentations)) {
					const id = `app:${appId}`;
					rows.set(id, {...source, id, appId, name: title || '内应用', type: '内应用'});
				}
			}
			for (const item of answerFiles(message)) file(item, source, 'generated');
		}
	}
	return [...rows.values()].reverse();
}

// During streaming, changing live text is not a new delivery. Revisit the
// timeline at answer boundaries, on pagination and when the run settles.
watch([uuid, () => props.running ? props.turns?.length : props.turns, () => {
	const last = props.running && props.turns?.at(-1)?.events?.at(-1);
	return last?.kind === 'answer' && !last.message?.live ? last : null;
}], ([id]) => { recent.value = id ? collect(id) : []; }, {immediate: true});

const items = computed(() => {
	const rows = new Map(recent.value.map(item => [item.id, item]));
	// Pins can predate the loaded timeline. Do not query the global app library.
	for (const {appId, title} of pane.value?.dock || []) {
		const id = `app:${appId}`;
		if (!rows.has(id)) rows.set(id, {id, appId, name: title || '内应用', type: '内应用 · 已固定'});
	}
	for (const item of history.value?.items || []) {
		const local = rows.get(item.id);
		rows.set(item.id, local ? {...item, operationId: local.operationId || item.operationId,
			turnUuid: local.turnUuid || item.turnUuid, createdAt: local.createdAt || item.createdAt} : item);
	}
	return [...rows.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
});
const count = computed(() => {
	const total = history.value?.total;
	if (Number.isInteger(total)) return Math.max(items.value.length, total + items.value.filter(item => item.appId).length);
	return history.value?.cursor ? `${items.value.length}+` : items.value.length;
});
const visibleItems = computed(() => items.value.slice(0, shown.value).map(item => {
	if (item.appId) return item;
	const meta = item.identity && artifactRecord(item.identity).metadata;
	const data = meta ? {...item, fileName: meta.fileName, mimeType: meta.mimeType, image: undefined} : item;
	const info = resourceItem(data, uuid.value, '', Boolean(item.identity || history.value?.view));
	const label = info.image ? '图片' : artifactPresentation(info).label;
	const type = [label, info.group === 'uploaded' ? '上传' : '', info.hint].filter(Boolean).join(' · ');
	return {...info, type, identity: item.identity || info.identity};
}));

// Even a short first page can build the history index. Only an explicit click
// requests it, never opening the overview or receiving a new operation frame.
async function loadHistory() {
	const id = uuid.value;
	if (!id || !props.expanded || loading.value) return;
	const request = pending = new AbortController();
	loading.value = true;
	failed.value = false;
	const fetchPage = () => Api.conversationResources(id, {view: 'files', limit: pageSize, cursor: history.value?.cursor || ''}, request.signal);
	try {
		const data = await fetchPage().catch(error => {
			if (request.signal.aborted || !history.value?.cursor || error.response?.status !== 409) throw error;
			history.value = null;
			return fetchPage();
		});
		if (request.signal.aborted || id !== uuid.value) return;
		if (!data.ok || !Array.isArray(data.items)) throw new Error();
		const page = data.view ? data.items : data.items.filter(item => legacyVisible(item, 'files'));
		history.value = {items: [...(history.value?.items || []), ...page], view: data.view, total: data.total,
			cursor: data.nextCursor !== history.value?.cursor ? data.nextCursor : '', partial: data.partial};
		shown.value = Math.max(preview, items.value.length);
	} catch {
		if (!request.signal.aborted) failed.value = true;
	} finally {
		if (!request.signal.aborted) loading.value = false;
	}
}
watch([uuid, () => props.expanded, () => props.running, () => filesRevision?.value],
	([id, , running, version], [previous, , wasRunning, oldVersion]) => {
		pending?.abort();
		loading.value = failed.value = false;
		shown.value = preview;
		if (id !== previous || version !== oldVersion || (wasRunning && !running)) history.value = null;
	});
onBeforeUnmount(() => pending?.abort());

function open(item, event) {
	if (item.appId) {
		const target = pane.value;
		if (!target) return;
		emit('opening');
		target.open({appId: item.appId});
	} else if (item.identity.conversationUuid === uuid.value) {
		openArtifactPreview({...item.identity, snapshot: item.snapshot}, item.name, event.currentTarget, {hint: item.hint});
	}
}
</script>

<template>
	<OverviewGroup name="files" title="会话产物" :icon="Files" :count="count" :expanded="expanded" @toggle="emit('toggle')">
		<template #actions>
			<button type="button" class="ov-icon" title="打开完整会话资源" aria-label="打开完整会话资源" aria-haspopup="dialog"
				:disabled="!uuid" @click="emit('manage')"><Maximize2 class="ob-action-icon" aria-hidden="true"/></button>
		</template>
		<div v-for="item in visibleItems" :key="item.id" class="product">
			<button type="button" class="ov-row" :title="item.path || item.name" :aria-label="`打开${item.type}：${item.name}`"
				:disabled="item.appId ? !pane : !item.canOpen && !item.hasDiff" @click="open(item, $event)">
				<span v-if="item.appId" class="product-icon app-icon" aria-hidden="true"><LayoutGrid :size="19"/></span>
				<ResourceGlyph v-else class="product-icon" :item="item" preview/>
				<span class="product-copy"><span class="ov-label">{{ item.name }}</span><span class="ov-meta">{{ item.type }}</span></span>
				<ArrowUpRight v-if="!item.operationId && !item.turnUuid" class="ob-action-icon product-open" aria-hidden="true"/>
			</button>
			<button v-if="item.operationId || item.turnUuid" type="button" class="ov-icon" title="定位来源消息" :aria-label="`定位来源消息：${item.name}`"
				@click="emit('locate', item)"><LocateFixed aria-hidden="true"/></button>
		</div>
		<div v-if="loading" class="ov-muted" role="status">正在读取历史文件…</div>
		<div v-else-if="failed" class="ov-muted" role="alert">历史文件加载失败。<button type="button" class="ov-action" @click="loadHistory">重试</button></div>
		<div v-else-if="!items.length" class="ov-muted">{{ uuid && !history ? '当前消息暂无产物' : '暂无会话产物' }}</div>
		<div v-if="history?.partial" class="ov-muted">部分记录未能读取。</div>
		<div class="product-actions">
			<button v-if="items.length > shown" type="button" class="ov-more" @click="shown += pageSize">查看更多（{{ items.length - shown }}）</button>
			<button v-else-if="uuid && !loading && !failed && (!history || history.cursor)" type="button" class="ov-more" @click="loadHistory">{{ history ? '加载更多文件' : '加载历史文件' }}</button>
			<button v-if="visibleItems.length > preview" type="button" class="ov-more" @click="shown = preview">收起</button>
		</div>
	</OverviewGroup>
</template>

<style scoped>
.product { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; column-gap: 8px; margin-right: -5px; }
.product .product-icon { flex: none; width: 34px; height: 34px; border-radius: 8px; }
.app-icon { display: grid; place-items: center; color: rgb(var(--ob-jade-rgb)); background: rgb(var(--ob-jade-rgb) / var(--ob-semantic-soft-alpha)); }
.product-copy { flex: 1; min-width: 0; }
.product-copy .ov-label, .product-copy .ov-meta { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.product-open { color: var(--ob-text-subtle); }
.product-actions { display: flex; gap: 12px; }
</style>
