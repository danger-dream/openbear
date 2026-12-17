<script setup>
import {computed, onBeforeUnmount, ref, shallowRef, watch} from 'vue';
import {CircleX, Ellipsis, Files, FileSearch, Search, X} from '@lucide/vue';
import {Api} from '../../api.js';
import {openArtifactPreview} from '../../artifacts/artifactFiles.js';
import {useDrawerSheet} from './useDrawerSheet.js';
import {dateGroups, legacyVisible, resourceItem, resourceViews} from './resourceViews.js';
import ResourceGlyph from './ResourceGlyph.vue';
import ResourceDetail from './ResourceDetail.vue';
import ResourceGallery from './ResourceGallery.vue';

const props = defineProps({conversationUuid: String, title: String, turns: Array});
const emit = defineEmits(['locate', 'insert-text']);
const opened = ref(false), search = ref(''), tab = shallowRef(resourceViews[0]);
const items = shallowRef([]), cursor = ref(''), partial = ref(false), loading = ref(false), error = ref('');
const searchBox = ref(null), rows = ref(null), menu = shallowRef(null), gallery = shallowRef(null);
const {phone, sheetStyle, sheetDragging, sheetClosed, dragStart, dragMove, dragEnd, dragCancel} = useDrawerSheet(opened);
const photos = computed(() => tab.value.key === 'images');
const sections = computed(() => dateGroups(items.value));
const images = computed(() => items.value.filter(item => item.image));
const view = computed(() => tab.value.key === 'files' && search.value.trim() ? 'all' : tab.value.key);
const source = computed(() => {
	const item = menu.value?.item;
	if (!item) return '';
	const index = item.turnUuid ? props.turns?.findIndex(turn => (turn.user?.turnUuid || turn.turnUuid) === item.turnUuid) : -1;
	if (index >= 0) return `第 ${index + 1} 轮`;
	return item.operationId ? '来源消息' : item.turnUuid ? '来源轮次' : '';
});
let timer, pending, legacy = false;
function cancel() {
	clearTimeout(timer);
	pending?.abort();
}
function resetRows() {
	items.value = []; cursor.value = ''; partial.value = false;
	if (rows.value) rows.value.scrollTop = 0;
}
async function load() {
	cancel();
	const request = pending = new AbortController();
	loading.value = true;
	error.value = '';
	const query = {q: search.value.trim(), view: view.value};
	if (legacy && ['project', 'tools', 'uploaded'].includes(query.view)) {
		query.group = query.view;
		delete query.view;
	}
	const fetchPage = () => Api.conversationResources(props.conversationUuid, {...query, cursor: cursor.value}, request.signal);
	try {
		const data = await fetchPage().catch(failure => {
			if (request.signal.aborted || !cursor.value || failure.response?.status !== 409) throw failure;
			resetRows();
			return fetchPage();
		});
		if (request.signal.aborted) return;
		if (!data.ok || !Array.isArray(data.items)) throw new Error();
		legacy = !data.view;
		const page = data.items.map(item => resourceItem(item, props.conversationUuid, query.q, !legacy));
		const next = cursor.value ? [...items.value, ...page] : page;
		items.value = legacy ? next.filter(item => legacyVisible(item, query.view || query.group)).sort((a, b) => b.createdAt - a.createdAt) : next;
		partial.value ||= data.partial;
		cursor.value = data.nextCursor && data.nextCursor !== cursor.value ? data.nextCursor : '';
	} catch (failure) {
		if (!request.signal.aborted) error.value = failure?.response?.data?.message || '暂时无法读取会话资源';
	} finally {
		if (!request.signal.aborted) loading.value = false;
	}
}
watch([opened, search, tab], ([show, query, group], [wasOpen, , oldGroup]) => {
	cancel();
	if (!show) { menu.value = gallery.value = null; return; }
	resetRows();
	loading.value = true; error.value = '';
	if (wasOpen && query.trim() && group === oldGroup) timer = setTimeout(load, 220);
	else void load();
});
onBeforeUnmount(cancel);
function open() {
	if (!props.conversationUuid || props.conversationUuid.startsWith('local:')) return;
	search.value = ''; tab.value = resourceViews[0]; opened.value = true;
}
function details(item, anchor, closePreview) {
	if (opened.value && anchor?.isConnected) menu.value = {item, anchor, closePreview};
}
function preview(item, event) {
	const anchor = event.currentTarget;
	if (item.image) {
		gallery.value = {item, anchor};
		return;
	}
	if (!item.canOpen && !item.hasDiff) return details(item, anchor);
	openArtifactPreview({...item.identity, snapshot: item.snapshot}, item.name, anchor,
		{hint: item.hint, info: (button, close) => details(item, button, close)});
}
function leave(action, value) {
	menu.value?.closePreview?.();
	opened.value = false;
	emit(action, value);
}
defineExpose({open});
</script>

<template>
	<el-tooltip content="会话资源" placement="left" :show-after="260">
		<button type="button" class="resources-entry" aria-label="会话资源" aria-haspopup="dialog" :aria-expanded="opened" @click="open"><Files :size="17" :stroke-width="1.65"/></button>
	</el-tooltip>
	<el-drawer v-model="opened" :direction="phone ? 'btt' : 'rtl'" :size="phone ? 'calc(var(--mobile-viewport-height, 100dvh) - max(56px, env(safe-area-inset-top, 0px) + 40px))' : 'var(--resource-panel-width)'"
		:class="['resources-drawer', phone ? 'mobile-viewport-sheet' : 'mobile-viewport-drawer', {'is-dragging': sheetDragging}]" :style="sheetStyle" modal-class="resources-overlay"
		append-to-body destroy-on-close :with-header="false" aria-labelledby="resources-title" @closed="sheetClosed">
		<div class="resources-panel">
			<header @pointerdown="dragStart" @pointermove="dragMove" @pointerup="dragEnd" @pointercancel="dragCancel">
				<i v-if="phone" class="resources-grip" aria-hidden="true"></i>
				<h2 id="resources-title" :title="title">会话资源</h2>
				<button type="button" class="icon close" aria-label="关闭资源面板" @click="opened = false"><X :size="19"/></button>
			</header>
			<div class="resource-controls">
				<div class="resource-search">
					<Search :size="17"/><input ref="searchBox" v-model="search" :placeholder="tab.search" aria-label="搜索文件名或路径" autocomplete="off">
					<button v-if="search" type="button" class="icon" aria-label="清空搜索" @click="search = ''; searchBox.focus()"><CircleX :size="16"/></button>
				</div>
				<div class="resource-filters" role="group" aria-label="筛选会话资源">
					<button v-for="option in resourceViews" :key="option.key" type="button" :aria-pressed="tab.key === option.key" @click="tab = option">{{ option.key === 'files' && search.trim() ? '全部' : option.label }}</button>
				</div>
			</div>
			<div ref="rows" class="resource-rows" :aria-busy="loading">
				<p v-if="partial" class="resource-status" role="status">部分记录未能读取，列表可能不完整。</p>
				<section v-for="section in sections" :key="section.label" class="resource-group">
					<h3>{{ section.label }}<small :title="`已显示 ${section.rows.length} 项`">{{ section.rows.length }}</small></h3>
					<div :class="{'resource-photos': photos}">
						<div v-for="item in section.rows" :key="item.id" class="resource-row">
							<button type="button" class="resource-open" :title="item.path || item.name" @click="preview(item, $event)">
								<ResourceGlyph :item="item" :gallery="photos" preview/>
								<span class="resource-label">
									<span class="resource-name"><b>{{ item.name }}</b><small v-if="item.hint">{{ item.hint }}</small></span>
									<small v-if="!photos" class="resource-meta">{{ item.time }}<i></i>{{ item.size }}</small>
								</span>
							</button>
							<button type="button" class="icon details" :aria-label="`更多操作：${item.name}`" title="文件信息和操作" aria-haspopup="dialog" @click="details(item, $event.currentTarget)"><Ellipsis :size="19"/></button>
						</div>
					</div>
				</section>
				<div v-if="loading" class="resource-status" role="status">正在读取…</div>
				<div v-else-if="error" class="resource-status" role="alert">{{ error }}<button type="button" class="link" @click="load">重试</button></div>
				<button v-else-if="cursor" type="button" class="link more" @click="load">加载更多</button>
				<div v-else-if="!sections.length" class="resource-empty" role="status">
					<FileSearch :size="30" :stroke-width="1.5"/><b>{{ search.trim() ? '没有匹配的文件' : '这里还没有文件' }}</b>
					<button v-if="search.trim() && tab.key !== 'files'" type="button" class="link" @click="tab = resourceViews[0]">搜索全部资源</button>
					<button v-else-if="search.trim()" type="button" class="link" @click="search = ''">清空搜索</button>
				</div>
			</div>
		</div>
	</el-drawer>
	<ResourceGallery v-if="gallery" :initial="gallery" :images="images" :paused="!!menu" :more="photos && !!cursor && !loading && !error"
		@load="load" @info="details" @close="gallery = null"/>
	<ResourceDetail v-if="menu" :item="menu.item" :anchor="menu.anchor" :source="source" :preview="!!menu.closePreview"
		@close="menu = null" @locate="leave('locate', menu.item)" @cite="leave('insert-text', $event)"/>
</template>

<style scoped>
.resources-entry { position: fixed; right: var(--console-float-rail-right); top: calc(var(--console-float-rail-top) + 2 * (var(--console-float-control-size) + var(--console-float-control-gap))); z-index: 32; display: grid; place-items: center; width: var(--console-float-control-size); height: var(--console-float-control-size); border: 1px solid transparent; border-radius: 7px; background: var(--ob-chat-bg); color: var(--ob-chat-subtle); }
.resources-entry:hover, .resources-entry[aria-expanded=true] { color: var(--ob-chat-text); background: var(--ob-chat-selected); }
.resources-panel { display: flex; flex-direction: column; min-height: 0; flex: 1; color: var(--ob-text); }
.resources-panel button, header, h3, .resource-search, .resource-filters, .resource-row, .resource-name, .resource-meta { display: flex; align-items: center; }
.resources-panel button { border-radius: 7px; justify-content: center; cursor: pointer; }
.resources-panel button:disabled { cursor: default; }
button:focus-visible { outline: 2px solid var(--ob-blue); outline-offset: -2px; }
header { position: relative; padding: 15px 14px 12px var(--inset); gap: 8px; }
h2 { color: var(--ob-text-strong); font-size: 18px; line-height: 1.5; font-weight: 600; }
small { font-size: 12px; font-weight: 400; color: var(--ob-text-subtle); font-variant-numeric: tabular-nums; }
.icon { width: 32px; height: 32px; flex: none; color: var(--ob-text-subtle); }
.close { margin-left: auto; }

.resource-controls { padding: 0 var(--inset); border-bottom: 1px solid var(--ob-border); }
.resource-search { height: 36px; padding: 0 2px 0 10px; gap: 7px; color: var(--ob-text-subtle); background: var(--ob-surface-raised); border: 1px solid var(--ob-border); border-radius: 8px; }
.resource-search:focus-within { border-color: var(--ob-blue); }
.resource-search input { outline: 0; color: var(--ob-text); background: transparent; font-size: 13px; flex: 1; min-width: 0; }
.resource-filters { gap: 3px; padding: 10px 0; }
.resource-filters button { flex: 1; font-size: 13px; min-height: 32px; color: var(--ob-text-subtle); }
.resource-filters button:first-child { flex: 1.4; }
.resource-filters button[aria-pressed=true] { background: var(--ob-chat-selected); color: var(--ob-text-strong); font-weight: 550; }
.resource-rows { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 0 calc(var(--inset) - 10px) 24px; scroll-padding-top: 40px; scrollbar-width: thin; }
.resource-group + .resource-group { margin-top: 9px; border-top: 1px solid var(--ob-border); }
h3 { position: sticky; top: 0; z-index: 1; padding: 13px 10px 7px; gap: 8px; font-size: 13px; line-height: 20px; font-weight: 550; color: var(--ob-text-subtle); background: var(--ob-surface); }
.resource-row { border-radius: 9px; padding: 0 4px 0 10px; gap: 6px; }
.resource-open { flex: 1; min-width: 0; min-height: 60px; gap: 12px; text-align: left; }
.resource-label { min-width: 0; flex: 1; }
.resource-name { gap: 8px; }
.resource-name b, .resource-name small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.resource-name b, .resource-empty b { font-size: 14px; font-weight: 500; line-height: 1.5; color: var(--ob-text-strong); }
.resource-name small { flex: none; max-width: 40%; font-size: 11px; background: var(--ob-surface-soft); padding: 1px 6px; border-radius: 5px; }
.resource-meta { gap: 8px; margin-top: 3px; line-height: 17px; }
.resource-meta i { width: 2px; height: 2px; border-radius: 50%; background: currentColor; }
.resource-photos { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); padding: 4px 10px 10px; gap: 12px 10px; }
.resource-photos .resource-row { position: relative; min-width: 0; padding: 0; }
.resource-photos .resource-open { display: block; width: 100%; }
.resource-photos .resource-label { display: block; margin: 7px 32px 0 2px; }
.resource-photos .resource-name b { font-size: 13px; line-height: 24px; }
.resource-photos .details { position: absolute; right: -4px; bottom: -4px; }
.link { color: var(--ob-blue); padding: 0 8px; min-height: 38px; font-size: 13px; }
.more { width: 100%; }
.resource-status, .resource-empty { display: flex; align-items: center; justify-content: center; gap: 10px; padding: 18px 0; font-size: 13px; color: var(--ob-text-subtle); }
.resource-empty { flex-direction: column; min-height: 220px; }
@media (hover:hover) {
	.icon:hover, .resource-filters button:hover:not([aria-pressed=true]), .link:hover { background: var(--ob-hover); }
	.resource-row:hover, .resource-row:focus-within { background: var(--ob-surface-raised); }
}
@media (max-width:760px) {
	header { padding: 12px 10px 7px var(--inset); touch-action: none; }
	.resources-grip { position: absolute; top: 7px; left: calc(50% - 16px); width: 32px; height: 4px; background: var(--ob-border-strong); border-radius: 4px; }
	.icon { width: 41px; height: 41px; }
	.resource-search { height: 40px; }
	.resource-search input { font-size: 16px; }
	.resource-filters { padding: 8px 0; }
	.resource-filters button { min-height: 38px; }

	.resource-row { padding-right: 0; gap: 1px; }
	.resource-open { gap: 11px; min-height: 61px; }
	.resource-name b { font-size: 15px; }
	.resource-photos .details { width: 38px; height: 38px; bottom: -6px; }
	.resource-photos .resource-name b { font-size: 12px; }
}
</style>

<style>
:root { --resource-panel-width: clamp(394px, 34vw, 472px); }
@media (min-width: 761px) {
	/* Leave the action column clear without changing the assistant's saved position. */
	body:has(.resources-drawer .resources-panel):not(:has(.resource-reader, .resource-lightbox)) .assistant-ball:not(.is-dragging) { margin-right: var(--resource-panel-width); }
}
.resources-drawer.el-drawer { background: var(--ob-surface); }
html .resources-drawer.el-drawer > .el-drawer__body { --inset: 21px; display: flex; flex-direction: column; min-height: 0; overflow: hidden; padding: 0; }
@media (max-width: 760px) {
	html .resources-drawer.el-drawer > .el-drawer__body { --inset: max(16px, env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px)); }
	.resources-overlay .el-drawer.btt { border-radius: 18px 18px 0 0; transition: transform 280ms cubic-bezier(.22, .68, 0, 1); }
	.resources-overlay .el-drawer.btt.is-dragging { transition: none; user-select: none; }
	.resources-overlay.el-drawer-fade-leave-active { transition: background-color 280ms linear; }
	.resources-overlay.el-drawer-fade-leave-from .el-drawer.btt { transform: translateY(var(--sheet-drag-y, 0px)); }
	.resources-overlay.el-drawer-fade-leave-active .el-drawer.btt { pointer-events: none; }
}
</style>
