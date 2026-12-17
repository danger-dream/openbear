<script setup>
import {computed, onMounted, ref, shallowRef} from 'vue';
import {ElDialog, ElDrawer, ElMessage} from 'element-plus';
import {Copy, CornerUpLeft, Download, LocateFixed, X} from '@lucide/vue';
import {copyTextToClipboard} from '../../utils/clipboard.js';
import {artifactRecord, formatFileSize, loadArtifactMetadata} from '../../artifacts/artifactFiles.js';
import {onArtifactDownload} from '../../artifacts/artifactDownload.js';
import {useDrawerSheet} from './useDrawerSheet.js';
import ResourceGlyph from './ResourceGlyph.vue';

const props = defineProps({item: {type: Object, required: true}, anchor: HTMLElement, source: String, preview: Boolean});
const emit = defineEmits(['close', 'locate', 'cite']);
const opened = ref(false), meta = shallowRef(null), error = ref('');
const {phone, sheetStyle, sheetDragging, sheetClosed, dragStart, dragMove, dragEnd, dragCancel} = useDrawerSheet(opened);
const item = props.item;
const kinds = {artifact: '回复附件', upload: '我上传的', output: '会话输出', temporary: '临时文件', log: '工具日志', cache: '临时副本',
	write: '写入', edit: '修改', browser: '浏览器生成', download: '下载文件', mcp: '工具生成', declared: '命令生成'};
const origin = item.group === 'project' && item.changes ?
	(item.kind === 'write' && item.changes === 1 ? '新建文件' : `修改了 ${item.changes} 次`) : kinds[item.kind];
const available = computed(() => meta.value && !meta.value.missing);
const warning = computed(() => {
	if (error.value) return error.value;
	if (meta.value?.missing) return meta.value.fileState === 'changed' ? '原文件已被替换，无法打开或下载。' : '文件已不存在，可能被移动、改名或删除。';
	if (meta.value?.fileState === 'changed') return item.snapshot ? '原文件已更改或不存在，仍显示会话副本。' : '文件在记录后已更改，显示磁盘当前版。';
	return '';
});
const note = computed(() => {
	if (item.shared) return '其他会话也在使用，不会随本会话清理。';
	if (['log', 'temporary', 'cache'].includes(item.kind)) return '删除会话时，可选择一并清理本会话专属的工具日志和临时文件。';
	if (item.group === 'project') return '删除会话不会撤销文件修改。';
	if (item.snapshot && item.path) return '预览与下载使用会话副本，复制和引用使用文件路径。';
	if (item.kind === 'declared') return '命令填报的路径只用于查找文件，不会因此清理原件。';
	return '删除会话不会清理普通原件和共享文件。';
});
const position = computed(() => {
	if (phone.value) return sheetStyle.value;
	const rect = props.anchor.getBoundingClientRect();
	const below = rect.bottom + 380 < window.innerHeight || rect.top <= window.innerHeight - rect.bottom;
	return {right: `${Math.max(12, window.innerWidth - rect.right)}px`,
		[below ? 'top' : 'bottom']: `${Math.max(10, below ? rect.bottom + 4 : window.innerHeight - rect.top + 4)}px`,
		maxHeight: `${(below ? window.innerHeight - rect.bottom : rect.top) - 16}px`};
});
onMounted(async () => {
	opened.value = true;
	if (!item.canOpen) { error.value = '此记录无法打开文件。'; return; }
	try { meta.value = await loadArtifactMetadata(artifactRecord(item.identity), {force: !props.preview}); }
	catch (failure) { error.value = failure.message || '暂时无法读取文件'; }
});
function closed() {
	sheetClosed();
	if (props.anchor.isConnected) props.anchor.focus({preventScroll: true});
	emit('close');
}
async function copyPath() {
	try { await copyTextToClipboard(item.path); ElMessage.success('路径已复制'); opened.value = false; }
	catch { ElMessage.warning('复制失败，请手动选择路径复制'); }
}
</script>

<template>
	<component :is="phone ? ElDrawer : ElDialog" v-model="opened" append-to-body destroy-on-close
		v-bind="phone ? {direction: 'btt', size: 'auto', withHeader: false} : {width: '304px', showClose: false, top: '0'}"
		class="resource-info" :class="{'mobile-viewport-sheet': phone, 'is-dragging': sheetDragging}" :style="position"
		:modal-class="phone ? 'resources-overlay' : 'resource-info-overlay'" title="文件信息和操作" @closed="closed">
		<div class="resource-info-body">
			<header @pointerdown="dragStart" @pointermove="dragMove" @pointerup="dragEnd" @pointercancel="dragCancel">
				<ResourceGlyph :item="item"/>
				<div><b>{{ item.name }}</b><small>{{ item.stamp }} · {{ available ? formatFileSize(meta.sizeBytes) : item.size }}</small></div>
				<button type="button" aria-label="关闭文件信息" @click="opened = false"><X :size="17"/></button>
			</header>
			<p>{{ [origin, item.hint, source].filter(Boolean).join(' · ') }}</p>
			<code v-if="item.path">{{ item.path }}</code>
			<p v-if="warning" class="warning" role="status">{{ warning }}</p>
			<p>{{ note }}</p>
			<div class="actions">
				<button v-if="source" type="button" @click="emit('locate')"><LocateFixed :size="16"/>定位来源</button>
				<button v-if="item.path" type="button" @click="copyPath"><Copy :size="16"/>复制路径</button>
				<button v-if="item.path && available" type="button" @click="emit('cite', item.path)"><CornerUpLeft :size="16"/>引用到输入框</button>
				<a v-if="available && !preview" :href="item.identity.downloadUrl" download @click="onArtifactDownload($event, item.identity)"><Download :size="16"/>下载</a>
			</div>
		</div>
	</component>
</template>

<style scoped>
.resource-info-body { padding: 13px 8px 8px; color: var(--ob-text); overflow-wrap: anywhere; }
header, button, a { display: flex; align-items: center; gap: 10px; }
header { padding: 0 0 4px 7px; }
header div { flex: 1; min-width: 0; }
b { font-size: 14px; color: var(--ob-text-strong); font-weight: 550; }
small, p, code { display: block; font-size: 12px; color: var(--ob-text-subtle); line-height: 1.6; }
small { margin-top: 2px; }
p, code { margin: 8px 7px; }
code { padding: 8px 10px; border-radius: 7px; white-space: pre-wrap; user-select: text; background: var(--ob-surface-raised); }
.warning { color: var(--ob-warning); }
.actions:not(:empty) { border-top: 1px solid var(--ob-border); margin-top: 12px; padding-top: 5px; }
button, a { padding: 0 10px; border-radius: 7px; cursor: pointer; color: inherit; font-size: 13px; text-decoration: none; width: 100%; min-height: 38px; }
header button { width: 34px; min-height: 34px; justify-content: center; padding: 0; }
svg { color: var(--ob-text-subtle); flex: none; }
button:hover, a:hover { background: var(--ob-hover); }
@media (max-width: 760px) {
	.resource-info-body { padding: 16px 12px max(16px, env(safe-area-inset-bottom, 0px)); }
	header { touch-action: none; }
	header button { min-width: 42px; }
	button, a, b { font-size: 15px; }
	button, a { min-height: 46px; }
	code { font-size: 13px; }
}
</style>

<style>
.resource-info-overlay.el-overlay { background: transparent; }
.resource-info.el-dialog { position: fixed; overflow: auto; margin: 0; padding: 0; border-radius: 13px; border: 1px solid var(--ob-border); background: var(--ob-surface); box-shadow: var(--ob-shadow-popover); }
.resource-info.el-dialog > .el-dialog__header { display: none; }
.resource-info.el-drawer { max-height: calc(var(--mobile-viewport-height, 100dvh) - 48px); background: var(--ob-surface); }
.resource-info.el-drawer > .el-drawer__body, .resource-info.el-dialog > .el-dialog__body { padding: 0; }
</style>
