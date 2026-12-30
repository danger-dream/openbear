<script setup>
import {computed, inject, onBeforeUnmount, ref, shallowRef, watch} from 'vue';
import {ArrowUpRight, Ellipsis, Files, LayoutGrid, LocateFixed, Maximize2, RefreshCw} from '@lucide/vue';
import MarkdownIt from 'markdown-it';
import {Api} from '../../api.js';
import {artifactFromUrl, artifactRecord, openArtifactPreview} from '../../artifacts/artifactFiles.js';
import {artifactPresentation} from '../../artifacts/artifactPresentation.js';
import {answerDisplays, hasPresentation} from '../../innerApps/shell/answer.js';
import OverviewGroup from './OverviewGroup.vue';
import ResourceDetail from './ResourceDetail.vue';
import ResourceGlyph from './ResourceGlyph.vue';
import {useMessageVisibility} from './messageVisibility.js';
import {legacyVisible, resourceItem} from './resourceViews.js';

const props = defineProps({conversationUuid: String, expanded: Boolean, visible: Boolean, turns: Array, running: Boolean});
const emit = defineEmits(['toggle', 'manage', 'locate', 'opening', 'insert-text']);
const visibility = useMessageVisibility();
const workspace = inject('openbear.appWorkspace', null);
// A committed deletion may concern only turns outside the loaded window.
const filesRevision = inject('openbear.overviewFilesRevision', null);
const uuid = computed(() => props.visible && !props.conversationUuid?.startsWith('local:') ? props.conversationUuid : '');
const pane = computed(() => uuid.value && workspace?.value?.conversationUuid === uuid.value ? workspace.value : null);
const recent = shallowRef([]), history = shallowRef(null), menu = shallowRef(null);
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
		const uploads = visibility.isHidden(user) ? [] : user?.attachments;
		for (const item of uploads || []) {
			const identity = artifactFromUrl(item.contentUrl || item.previewUrl);
			if (!identity || identity.toolFile) continue;
			file({identity, fileName: item.fileName || item.name, mimeType: item.mimeType},
				{operationId: user.opId, turnUuid, createdAt: user.createdAt}, 'uploaded');
		}
		for (const event of turn.events || []) {
			const {message, operation} = event;
			if (event.kind !== 'answer' || !message || message.live || message.failure || event.failure || visibility.isHidden(event)) continue;
			if (operation?.internal || operation?.payload?.internal || operation?.payload?.hidden) continue;
			const owner = operation?.conversationUuid || operation?.conversationId;
			if (owner && owner !== uuid) continue;
			const source = {operationId: event.id || operation?.opId || message.eventKey, turnUuid: event.turnUuid || turnUuid,
				createdAt: event.ts / 1000 || message.createdAt || turn.startAt};
			if (hasPresentation(event) && !message.error && !operation?.payload?.contextEdited) {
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
watch([uuid, visibility.hiddenIds, () => props.running ? props.turns?.length : props.turns, () => {
	const last = props.running && props.turns?.at(-1)?.events?.at(-1);
	return last?.kind === 'answer' && !last.message?.live ? last : null;
}], ([id]) => { recent.value = id ? collect(id) : []; }, {immediate: true});

const items = computed(() => {
	const rows = new Map(recent.value.map(item => [item.id, item]));
	// The first page includes lightweight visible display sources, not app documents.
	for (const app of history.value?.apps || []) {
		if (!app.appId || visibility.hiddenIds.value.has(app.operationId)) continue;
		const id = `app:${app.appId}`;
		if (!rows.has(id) || app.createdAt > rows.get(id).createdAt) {
			rows.set(id, {...app, id, name: app.title || '内应用', type: '内应用'});
		}
	}
	// Pins can predate the loaded timeline. Do not query the global app library.
	for (const {appId, title} of pane.value?.dock || []) {
		const id = `app:${appId}`;
		if (!rows.has(id)) rows.set(id, {id, appId, name: title || '内应用', type: '内应用 · 已固定'});
	}
	for (const item of history.value?.items || []) {
		if (visibility.hiddenIds.value.has(item.operationId)) continue;
		const local = rows.get(item.id);
		rows.set(item.id, local ? {...item, operationId: local.operationId || item.operationId,
			turnUuid: local.turnUuid || item.turnUuid, createdAt: local.createdAt || item.createdAt} : item);
	}
	return [...rows.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
});
const count = computed(() => {
	if (!history.value) return items.value.length ? `${items.value.length}+` : null;
	if (!history.value.cursor) return items.value.length;
	const total = history.value.total;
	if (Number.isInteger(total)) return Math.max(items.value.length, total + items.value.filter(item => item.appId).length);
	return `${items.value.length}+`;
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

const moreLabel = computed(() => {
	const left = Number.isInteger(count.value) ? count.value - visibleItems.value.length : 0;
	return left > 0 ? `查看更多（${left}）` : '查看更多';
});
function more() {
	shown.value += pageSize;
	// Older app displays must not push a newer, not-yet-read file page below them.
	if (history.value?.cursor && history.value.items.length < shown.value) void loadHistory();
}

async function loadHistory() {
	const id = uuid.value;
	if (!id || !props.expanded || loading.value) return;
	const request = pending = new AbortController();
	loading.value = true;
	failed.value = false;
	const fetchPage = () => Api.conversationResources(id, {
		view: 'files', overview: 1, limit: pageSize, cursor: history.value?.cursor || '',
	}, request.signal);
	try {
		const data = await fetchPage().catch(error => {
			if (request.signal.aborted || !history.value?.cursor || error.response?.status !== 409) throw error;
			history.value = null;
			shown.value = preview;
			return fetchPage();
		});
		if (request.signal.aborted || id !== uuid.value) return;
		if (!data.ok || !Array.isArray(data.items) || (data.conversationUuid && data.conversationUuid !== id)) throw new Error();
		const scoped = item => item && (!item.conversationUuid || item.conversationUuid === id);
		const page = data.items.filter(item => scoped(item) && !item.appId && (data.view === 'files' || legacyVisible(item, 'files')));
		history.value = {
			items: [...(history.value?.items || []), ...page], view: data.view, total: data.view === 'files' ? data.total : null,
			apps: history.value?.apps || (Array.isArray(data.apps) ? data.apps.filter(scoped) : []),
			cursor: data.nextCursor !== history.value?.cursor ? data.nextCursor : '', partial: history.value?.partial || data.partial,
		};
	} catch {
		if (!request.signal.aborted) failed.value = true;
	} finally {
		if (!request.signal.aborted) loading.value = false;
	}
}
function refresh() {
	pending?.abort();
	loading.value = failed.value = false;
	shown.value = preview;
	menu.value = history.value = null;
	if (uuid.value && props.expanded) void loadHistory();
}
// The history index belongs to a conversation, not to a timeline window. A new
// frame or scrolling back is not a reason to rebuild it. Refresh once on settle.
watch([uuid, () => props.expanded, () => filesRevision?.value,
	() => Math.max(0, visibility.snapshot?.value.revision || 0), () => props.running],
	([id, expanded, files, hidden, running], [prev, wasExpanded, oldFiles, oldHidden]) => {
		if (running && id === prev && expanded === wasExpanded && files === oldFiles && hidden === oldHidden) return;
		refresh();
	}, {immediate: true});
onBeforeUnmount(() => pending?.abort());

function details(item, anchor, closePreview) {
	if (uuid.value === item.identity.conversationUuid && props.expanded && anchor?.isConnected) {
		menu.value = {item, anchor, closePreview, source: item.operationId ? '来源消息' : item.turnUuid ? '来源轮次' : ''};
	}
}
function leave(action, value) {
	menu.value?.closePreview?.();
	menu.value = null;
	emit(action, value);
}

function open(item, event) {
	if (item.appId) {
		const target = pane.value;
		if (!target) return;
		emit('opening');
		target.open({appId: item.appId});
	} else if (item.identity.conversationUuid === uuid.value) {
		openArtifactPreview({...item.identity, snapshot: item.snapshot}, item.name, event.currentTarget,
			{hint: item.hint, info: (button, close) => details(item, button, close)});
	}
}
</script>

<template>
	<OverviewGroup name="files" title="会话产物" :icon="Files" :count="count" :expanded="expanded" @toggle="emit('toggle')">
		<template #actions>
			<button v-if="expanded" type="button" class="ov-icon" title="刷新会话产物" aria-label="刷新会话产物"
				:disabled="!uuid || loading" @click="refresh"><RefreshCw class="ob-action-icon" aria-hidden="true"/></button>
			<button type="button" class="ov-icon" title="打开完整会话资源" aria-label="打开完整会话资源" aria-haspopup="dialog"
				:disabled="!uuid" @click="emit('manage')"><Maximize2 class="ob-action-icon" aria-hidden="true"/></button>
		</template>
		<div v-for="item in visibleItems" :key="item.id" class="product">
			<button type="button" class="ov-row" :title="item.path || item.name" :aria-label="`打开${item.type}：${item.name}`"
				:disabled="item.appId ? !pane : !item.canOpen && !item.hasDiff" @click="open(item, $event)">
				<span v-if="item.appId" class="product-icon app-icon" aria-hidden="true"><LayoutGrid :size="19"/></span>
				<ResourceGlyph v-else class="product-icon" :item="item" preview/>
				<span class="product-copy"><span class="ov-label">{{ item.name }}</span><span class="ov-meta">{{ item.type }}</span></span>
				<ArrowUpRight v-if="item.appId && !item.operationId && !item.turnUuid" class="ob-action-icon product-open" aria-hidden="true"/>
			</button>
			<button v-if="item.operationId || item.turnUuid" type="button" class="ov-icon" title="定位来源消息" :aria-label="`定位来源消息：${item.name}`"
				@click="emit('locate', item)"><LocateFixed aria-hidden="true"/></button>
			<button v-if="!item.appId" type="button" class="ov-icon" title="文件信息和操作" :aria-label="`更多操作：${item.name}`" aria-haspopup="dialog"
				@click="details(item, $event.currentTarget)"><Ellipsis aria-hidden="true"/></button>
		</div>
		<div v-if="loading" class="ov-muted" role="status">正在读取会话产物…</div>
		<div v-else-if="failed" class="ov-muted" role="alert">历史产物加载失败。<button type="button" class="ov-action" @click="loadHistory">重试</button></div>
		<div v-else-if="!items.length && !history?.cursor" class="ov-muted">暂无会话产物</div>
		<div v-if="history?.partial" class="ov-muted">部分记录未能读取。</div>
		<div class="product-actions">
			<button v-if="!loading && !failed && (items.length > shown || history?.cursor)" type="button" class="ov-more" @click="more">{{ moreLabel }}</button>
			<button v-if="visibleItems.length > preview" type="button" class="ov-more" @click="shown = preview">收起</button>
		</div>
	</OverviewGroup>
	<ResourceDetail v-if="menu" :item="menu.item" :anchor="menu.anchor" :source="menu.source" :preview="!!menu.closePreview"
		@close="menu = null" @locate="leave('locate', menu.item)" @cite="leave('insert-text', $event)"/>
</template>

<style scoped>
.product { display: grid; grid-template-columns: minmax(0, 1fr); grid-auto-flow: column; align-items: center; column-gap: 8px; margin-right: -5px; }
.product .product-icon { flex: none; width: 34px; height: 34px; border-radius: 8px; }
.app-icon { display: grid; place-items: center; color: rgb(var(--ob-jade-rgb)); background: rgb(var(--ob-jade-rgb) / var(--ob-semantic-soft-alpha)); }
.product-copy { flex: 1; min-width: 0; }
.product-copy .ov-label, .product-copy .ov-meta { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.product-open { color: var(--ob-text-subtle); }
.product-actions { display: flex; gap: 12px; }
</style>
