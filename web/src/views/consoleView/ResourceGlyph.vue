<script>
let observer;
const vThumbnail = {
	mounted(el) {
		if (!window.IntersectionObserver) { el.src = el.dataset.src; return; }
		observer ??= new IntersectionObserver(entries => {
			for (const {target, isIntersecting} of entries) {
				if (!isIntersecting || !target.isConnected) continue;
				observer.unobserve(target);
				target.src = target.dataset.src;
			}
		});
		observer.observe(el);
	},
	unmounted(el) { observer?.unobserve(el); },
};
</script>

<script setup>
import {computed} from 'vue';
import {Copy, FileCode, FileSpreadsheet, FileText, Image, ScrollText, SquareTerminal} from '@lucide/vue';

const props = defineProps({item: {type: Object, required: true}, gallery: Boolean, preview: Boolean});
const glyph = computed(() => {
	const {kind, fileName} = props.item;
	if (props.item.image) return [Image, 'violet'];
	if (kind === 'log') return [SquareTerminal, ''];
	if (kind === 'cache') return [Copy, ''];
	if (/\.(csv|tsv|xlsx?|ods)$/i.test(fileName)) return [FileSpreadsheet, 'green'];
	if (/\.log$/i.test(fileName)) return [ScrollText, 'orange'];
	if (props.item.group === 'project' || /\.(js|ts|vue|py|go|html|json|css|sh|svg)$/i.test(fileName)) return [FileCode, 'orange'];
	return [FileText, 'blue'];
});
</script>

<template>
	<span class="resource-glyph" :class="[glyph[1], {'is-gallery': gallery}]" aria-hidden="true">
		<component :is="glyph[0]" :size="gallery ? 28 : 20" :stroke-width="1.7"/>
		<img v-if="preview && item.thumbnail" :key="item.thumbnail" v-thumbnail :data-src="item.thumbnail" alt="" decoding="async" @load="$event.target.classList.add('ready')">
	</span>
</template>

<style scoped>
.resource-glyph { position: relative; overflow: hidden; display: grid; place-items: center; border-radius: 8px; width: 38px; height: 40px; flex: none; background: var(--ob-surface-soft); color: var(--ob-text-subtle); }
.resource-glyph img { opacity: 0; position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; border-radius: inherit; background: var(--ob-surface-raised); border: 1px solid var(--ob-border); }
.resource-glyph img.ready { opacity: 1; }
.resource-glyph.is-gallery { width: 100%; height: auto; aspect-ratio: 1.6; }
.is-gallery img { object-fit: contain; }
.blue { color: var(--ob-blue); background: var(--ob-blue-soft); }
.violet { color: var(--ob-violet); background: var(--ob-violet-soft); }
.orange { color: var(--ob-orange); background: var(--ob-orange-soft); }
.green { color: var(--ob-success); background: var(--ob-success-soft); }
@media (max-width: 760px) { .resource-glyph { width: 36px; height: 38px; } }
</style>
