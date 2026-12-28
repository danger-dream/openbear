<script setup>
import {onBeforeUnmount, ref, shallowRef} from 'vue';
import {Ellipsis, LoaderCircle} from '@lucide/vue';
import MediaActionMenu from './MediaActionMenu.vue';
import {copyMediaImage, addMediaToDraft} from './mediaActions.js';
import {ElMessage} from 'element-plus';

const props = defineProps({kind: {type:String, required:true}, label:String, record:Object, href:String});
const root = ref(null), trigger = ref(null), menu = shallowRef(null), busy = ref(false);
const names = {image:'图片', audio:'音频', video:'视频'};
let gesture, hold, suppress = false, controller;
function cancel() {
	clearTimeout(hold);
	gesture = null;
}
function show(event, anchored = false) {
	cancel();
	if (busy.value) return;
	if (menu.value) {
		if (anchored) close(true);
		return;
	}
	const button = trigger.value.getBoundingClientRect();
	menu.value = {
		x: anchored ? button.right : event.clientX,
		y: anchored ? button.bottom + 5 : event.clientY,
		anchored, trigger: trigger.value, canAttach: !!root.value.closest('[data-media-draft]'),
	};
}
function start(event) {
	cancel();
	suppress = false;
	if (!event.isPrimary || event.pointerType !== 'touch' || event.target.closest('input, .media-more, .audio-player button')) return;
	// The native video scrubber and volume controls own their touch gestures.
	if (event.target.tagName === 'VIDEO' && event.clientY > event.target.getBoundingClientRect().bottom - 60) return;
	gesture = {x:event.clientX, y:event.clientY};
	hold = setTimeout(() => {
		suppress = true;
		show(event);
	}, 520);
}
function move(event) {
	if (gesture && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > 9) cancel();
}
function context(event) {
	if (event.pointerType === 'touch' && event.target.closest('input')) return;
	event.preventDefault();
	event.stopPropagation();
	if (gesture || event.pointerType === 'touch') suppress = true;
	show(event, !event.clientX && !event.clientY);
}
// A long press can put the newly opened sheet under the releasing finger.
// Cancel only that synthesized click, never a swipe or an ordinary tap.
function finishTouch(event) {
	if (suppress && event.cancelable) event.preventDefault();
}
function guard(event) {
	if (!suppress || !event.detail) return;
	suppress = false;
	event.preventDefault();
	event.stopPropagation();
}
function close(restore) {
	menu.value = null;
	if (restore) trigger.value?.focus({preventScroll:true});
}
async function perform(action) {
	if (busy.value) return;
	busy.value = true;
	controller = new AbortController();
	try {
		if (action === 'copy') await copyMediaImage(props, controller.signal);
		else await addMediaToDraft(root.value, props, controller.signal);
		if (!controller.signal.aborted) ElMessage.success({message:action === 'copy' ? '已复制图片' : '已添加到当前聊天', grouping:true, duration:1600});
	} catch (error) {
		if (!controller.signal.aborted) ElMessage.error(error.message || '操作失败，请重试');
	} finally {
		busy.value = false;
	}
}
onBeforeUnmount(() => { cancel(); controller?.abort(); });
</script>

<template>
	<div ref="root" class="media-surface" :class="[`media-${kind}`, {'is-open':menu, 'is-busy':busy}]"
	     @contextmenu="context" @pointerdown.capture="start" @pointermove.capture="move" @pointerup.capture="cancel"
	     @pointercancel.capture="cancel" @touchend.capture="finishTouch" @click.capture="guard" @keydown.shift.f10.stop.prevent="show($event, true)">
		<slot/>
		<button ref="trigger" type="button" class="media-more" :aria-label="`${names[kind]}操作：${label}`" :aria-expanded="!!menu"
		        :disabled="busy" aria-haspopup="menu" @click.stop="show($event, true)">
			<LoaderCircle v-if="busy" class="media-busy"/><Ellipsis v-else/>
		</button>
		<MediaActionMenu v-if="menu" :anchor="menu" :kind="kind" :label="label" :record="record" :href="href"
		                 @close="close" @action="perform"/>
	</div>
</template>

<style scoped>
.media-surface { position:relative; min-width:0; -webkit-touch-callout:none; }
.media-surface .media-more, .media-surface :deep(.media-enlarge) {
	position:absolute; z-index:1; top:7px; right:7px;
	display:grid; place-items:center; width:32px; height:32px; padding:0;
	border:0; border-radius:50%; cursor:pointer; color:white;
	background:rgb(18 19 20 / .62); box-shadow:inset 0 0 0 1px rgb(255 255 255 / .13);
}
.media-more svg { width:18px; height:18px; }
.media-more:disabled { cursor:wait; }
@keyframes media-spin { to { transform:rotate(360deg); } }
.media-surface :deep(.media-enlarge) { right:44px; }
.media-surface .media-more:hover, .media-surface :deep(.media-enlarge:hover) { background:rgb(18 19 20 / .82); }
.media-surface .media-more:focus-visible, .media-surface :deep(.media-enlarge:focus-visible) { outline:2px solid var(--ob-blue); outline-offset:1px; }
.media-audio {
	display:flex; align-items:center; container-type:inline-size; width:100%; gap:2px; padding:3px 5px 3px 0;
	background:var(--ob-surface-soft); border-radius:inherit; border:1px solid var(--ob-border-soft);
}
.media-surface.media-audio .media-more, .media-surface.media-audio :deep(.media-enlarge) {
	position:static; flex:none; box-shadow:none; background:transparent; color:var(--ob-text-subtle);
}
.media-surface.media-audio .media-more:hover, .media-surface.media-audio :deep(.media-enlarge:hover) { background:var(--ob-hover); color:var(--ob-text); }
@media (hover:hover) and (pointer:fine) {
	.media-surface:not(.media-audio):not(:hover,:focus-within,.is-open,.is-busy) .media-more,
	.media-surface:not(.media-audio):not(:hover,:focus-within,.is-open,.is-busy) :deep(.media-enlarge) {
		opacity:0; pointer-events:none; translate:0 -3px;
	}
}
@media (hover:none), (pointer:coarse), (max-width:760px) {
	.media-surface .media-more, .media-surface :deep(.media-enlarge) { width:36px; height:36px; }
	.media-surface :deep(.media-enlarge) { right:48px; }
}
@media (prefers-reduced-motion:no-preference) {
	.media-busy { animation:media-spin .9s linear infinite; }
	.media-surface .media-more, .media-surface :deep(.media-enlarge) { transition:opacity var(--ob-feedback), translate var(--ob-reveal) var(--ob-ease-out), background-color var(--ob-feedback), scale var(--ob-press); }
	.media-surface .media-more:active, .media-surface :deep(.media-enlarge:active) { scale:.92; }
}
</style>
