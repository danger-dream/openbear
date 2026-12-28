<script setup>
import {computed, onBeforeUnmount, onMounted, ref} from 'vue';
import {Copy, Download, FileImage, FileMusic, FileVideo, Folder, MessageSquarePlus} from '@lucide/vue';
import ConversationSheet from '../views/consoleView/ConversationSheet.vue';
import {artifactSharedPath, formatFileSize} from './artifactFiles.js';
import {copyArtifactPath} from './copyArtifactPath.js';
import {onArtifactDownload} from './artifactDownload.js';

const props = defineProps({anchor:Object, record:Object, label:String, href:String, kind:String});
const emit = defineEmits(['close', 'action']);
const phone = window.matchMedia('(max-width: 760px)').matches;
const panel = ref(null), opened = ref(false);
const sharedPath = computed(() => artifactSharedPath(props.record?.metadata));
const meta = computed(() => props.record?.metadata);
const names = {image:'图片', audio:'音频', video:'视频'};
const icons = {image: FileImage, audio: FileMusic, video: FileVideo};
const heading = computed(() => names[props.kind] + '操作');
const info = computed(() => [meta.value?.fileName !== props.label && meta.value?.fileName,
	meta.value && formatFileSize(meta.value.sizeBytes)].filter(Boolean).join(' · '));
function close(restore = false) {
	if (phone) opened.value = false;
	else emit('close', restore);
}
function choose(action) {
	emit('action', action);
	close(true);
}
function copyPath() {
	void copyArtifactPath(meta.value);
	close(true);
}
function dismiss(event) {
	if (event.type === 'pointerdown' && props.anchor.trigger.contains(event.target)) return;
	if (!panel.value?.contains(event.target)) close();
}
function keydown(event) {
	if (event.key === 'Escape') { event.stopPropagation(); close(true); return; }
	if (event.key === 'Tab') { close(true); return; }
	if (!['ArrowUp','ArrowDown','Home','End'].includes(event.key)) return;
	event.preventDefault();
	event.stopPropagation();
	const rows = [...panel.value.querySelectorAll('[role=menuitem]')];
	const index = rows.indexOf(document.activeElement);
	const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : (index + (event.key === 'ArrowUp' ? -1 : 1) + rows.length) % rows.length;
	rows[next]?.focus();
}
onMounted(() => {
	if (phone) { opened.value = true; return; }
	const {x, y, anchored} = props.anchor;
	const menu = panel.value;
	const left = anchored ? x - menu.offsetWidth : x;
	const top = y + menu.offsetHeight > innerHeight - 8 && anchored ? y - menu.offsetHeight - 42 : y;
	menu.style.left = `${Math.max(8, Math.min(left, innerWidth - menu.offsetWidth - 8))}px`;
	menu.style.top = `${Math.max(8, Math.min(top, innerHeight - menu.offsetHeight - 8))}px`;
	menu.querySelector('[role=menuitem]')?.focus({preventScroll:true});
	document.addEventListener('pointerdown', dismiss, true);
	// Blurring the composer can realign the transcript in this very frame.
	document.addEventListener('wheel', dismiss, {capture:true, passive:true});
	window.addEventListener('resize', dismiss);
});
onBeforeUnmount(() => {
	document.removeEventListener('pointerdown', dismiss, true);
	document.removeEventListener('wheel', dismiss, true);
	window.removeEventListener('resize', dismiss);
});
</script>

<template>
	<Teleport to="body" :disabled="phone">
		<component :is="phone ? ConversationSheet : 'div'" v-bind="phone ? {title:heading, modelValue:opened, panelClass:'media-action-sheet'} : {}"
		           @update:model-value="opened = $event" @closed="emit('close', true)">
			<div ref="panel" class="media-actions" :class="{'is-popup':!phone}" role="menu" :aria-label="heading" @keydown="keydown" @click.stop @contextmenu.prevent.stop>
				<div class="media-info">
					<component :is="icons[kind]" :stroke-width="1.6" aria-hidden="true"/>
					<div><strong :title="label">{{ label }}</strong><small v-if="info" :title="info">{{ info }}</small></div>
				</div>
				<button v-if="kind === 'image'" type="button" role="menuitem" @click="choose('copy')"><Copy/>复制图片</button>
				<a role="menuitem" :href="record?.identity.downloadUrl || href" download :target="record ? undefined : '_blank'" rel="noreferrer noopener"
				   @click.stop="onArtifactDownload($event, record?.identity); close(true)"><Download/>{{ kind === 'image' ? '下载原图' : `下载${names[kind]}` }}</a>
				<button v-if="anchor.canAttach" type="button" role="menuitem" @click="choose('attach')"><MessageSquarePlus/>添加到聊天</button>
				<button v-if="sharedPath" type="button" role="menuitem" title="复制工作区路径" @click="copyPath"><Folder/>复制工作区路径</button>
			</div>
		</component>
	</Teleport>
</template>

<style scoped>
.media-actions { min-width:0; color:var(--ob-text); font-size:15px; line-height:1.45; }
.media-actions.is-popup {
	position:fixed; z-index:3300; width:min(232px, calc(100vw - 16px)); max-height:calc(100vh - 16px); overflow:auto;
	padding:5px; border:1px solid var(--ob-border); border-radius:14px; background:var(--ob-surface-raised);
	box-shadow:var(--ob-shadow-popover); font-size:13px;
}
.media-actions svg { width:17px; height:17px; flex:none; stroke-width:1.65; color:var(--ob-text-subtle); }
.media-info { display:flex; align-items:center; gap:10px; padding:8px 9px 12px; border-bottom:1px solid var(--ob-border-soft); margin-bottom:4px; }
.media-info > svg { box-sizing:content-box; padding:8px; border-radius:10px; background:var(--ob-surface-soft); }
.media-info > div { min-width:0; }
.media-info :is(strong, small) { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.media-info strong { font-weight:600; }
.media-info small { margin-top:2px; color:var(--ob-text-subtle); font-size:12px; }
.media-actions :is(a,button) {
	display:flex; align-items:center; gap:11px; width:100%; min-height:48px; padding:5px 10px; border:0; border-radius:9px;
	font:inherit; text-align:left; color:inherit; background:transparent; text-decoration:none; cursor:pointer;
	transition:background-color var(--ob-feedback);
}
.media-actions.is-popup :is(a,button) { min-height:35px; }
.media-actions :is(a,button):is(:hover,:focus-visible,:active) { background:var(--ob-hover); color:var(--ob-text-strong); }
.media-actions :focus-visible { outline:2px solid var(--ob-focus); outline-offset:-2px; }
@media (prefers-reduced-motion:no-preference) {
	.media-actions.is-popup { animation:media-pop var(--ob-feedback) var(--ob-ease-out); }
}
@keyframes media-pop { from { opacity:0; transform:translateY(-3px); } }
</style>
