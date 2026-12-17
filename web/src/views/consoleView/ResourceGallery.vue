<script setup>
import {computed, nextTick, onMounted, ref, shallowRef, watch} from 'vue';
import {Ellipsis} from '@lucide/vue';
import ImageLightbox from '../../artifacts/ImageLightbox.vue';
import {artifactRecord, loadArtifactMetadata} from '../../artifacts/artifactFiles.js';

const props = defineProps({initial: Object, images: Array, more: Boolean, paused: Boolean});
const emit = defineEmits(['close', 'info', 'load']);
const start = props.images.indexOf(props.initial.item);
const slides = shallowRef(props.images);
const urls = computed(() => slides.value.map(item => item.identity.contentUrl));
const current = ref(start), status = ref('');
// Pagination can restart if the conversation changed. Never silently replace the open photograph.
watch(() => props.images, list => {
	if (list.length > slides.value.length && slides.value.every((item, i) => item.id === list[i].id)) slides.value = list;
});
function select(index) {
	current.value = index;
	if (props.more && index >= slides.value.length - 2) emit('load');
}
watch(current, async (index, _, onCleanup) => {
	let active = true;
	onCleanup(() => { active = false; });
	status.value = '';
	try {
		const meta = await loadArtifactMetadata(artifactRecord(slides.value[index].identity), {force: true});
		if (!active) return;
		if (meta.missing) status.value = meta.fileState === 'changed' ? '原文件已被替换' : '文件已不存在';
		else if (meta.fileState === 'changed') status.value = meta.snapshot ? '原件已更改或不存在，显示会话副本' : '文件已更改，显示当前版';
	} catch { /* The lightbox reports a failed image request. */ }
}, {immediate: true});
onMounted(() => select(start));
function close() {
	emit('close');
	void nextTick(() => props.initial.anchor?.focus({preventScroll: true}));
}
</script>

<template>
	<el-dialog :model-value="true" fullscreen append-to-body modal-class="resource-gallery-mask" class="resource-lightbox" :show-close="false" :close-on-press-escape="false" title="查看图片">
		<ImageLightbox :url-list="urls" :initial-index="start" :teleported="false" :infinite="false" :paused="paused" @switch="select" @close="close">
			<template #status="{index}">
				<div class="photo-title">
					<b>{{ slides[index].name }}</b>
					<small>{{ index + 1 }} / {{ slides.length }}　{{ status || [slides[index].hint, slides[index].stamp, slides[index].size].filter(Boolean).join(' · ') }}</small>
				</div>
			</template>
			<template #actions="{index}">
				<button class="image-lightbox-icon-btn" type="button" title="文件信息和操作" aria-label="文件信息和操作" @click="emit('info', slides[index], $event.currentTarget, close)"><Ellipsis :size="19"/></button>
			</template>
		</ImageLightbox>
	</el-dialog>
</template>

<style scoped>
.photo-title { min-width: 0; color: white; }
b, small { display: block; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
b { font-size: 15px; font-weight: 550; }
small { color: #c0c2c9; font-size: 12px; margin-top: 2px; font-variant-numeric: tabular-nums; }
</style>

<style>
.resource-gallery-mask.el-overlay { background: #101114; }
.resource-lightbox.el-dialog { background: transparent; padding: 0; overflow: hidden; }
.resource-lightbox > .el-dialog__header { display: none; }
.resource-lightbox .image-lightbox-stage.el-image-viewer__canvas { width: calc(100% - 130px); height: calc(100% - 142px); }
.resource-lightbox .image-lightbox-icon-btn { border-color: transparent; background: transparent !important; }
.resource-lightbox .image-lightbox-toolbar a, .resource-lightbox .image-lightbox-toolbar i:last-of-type { display: none; }
@media (max-width: 760px) {
	.resource-lightbox .image-lightbox-stage.el-image-viewer__canvas { width: 100%; height: calc(var(--mobile-viewport-height, 100dvh) - 142px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px)); }
	.resource-lightbox .image-lightbox-top-actions { gap: 0; }
	.resource-lightbox .image-lightbox-nav { top: auto !important; bottom: max(20px, calc(env(safe-area-inset-bottom, 0px) + 14px)) !important; transform: none !important; }
	.resource-lightbox .image-lightbox-toolbar { padding: 0 3px !important; }
	.resource-lightbox .image-lightbox-toolbar-inner { gap: 1px !important; }
}
</style>
