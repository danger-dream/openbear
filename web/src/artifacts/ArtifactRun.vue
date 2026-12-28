<script setup>
import {computed, onBeforeUnmount, onMounted, ref, watch} from "vue";
import ArtifactCard from "./ArtifactCard.vue";
import ChatGallery from "./ChatGallery.vue";
import {loadArtifactMetadata} from "./artifactFiles.js";
import {isChatImage} from "./chatImages.js";

const props = defineProps({entries: {type: Array, required: true}});
const root = ref(null), visible = ref(false);
let observer;
onMounted(() => {
	if (typeof IntersectionObserver === "undefined") { visible.value = true; return; }
	observer = new IntersectionObserver(entries => {
		if (!entries.some(entry => entry.isIntersecting)) return;
		observer.disconnect();
		visible.value = true;
	}, {rootMargin: "160px"});
	observer.observe(root.value);
});
onBeforeUnmount(() => observer?.disconnect());
watch([visible, () => props.entries], () => {
	if (!visible.value) return;
	for (const entry of props.entries) {
		if (entry.record) void loadArtifactMetadata(entry.record).catch(() => {});
	}
});

// File links are opaque until their metadata arrives. Never infer a type
// from the text the assistant wrote, or move an image past another file.
const blocks = computed(() => {
	const result = [];
	for (const entry of props.entries) {
		const previous = result.at(-1);
		if (isChatImage(entry)) {
			if (previous?.images) previous.images.push(entry);
			else result.push({entry, images: [entry]});
		} else result.push({entry});
	}
	return result;
});
</script>

<template>
	<div ref="root" class="artifact-run">
		<template v-for="{entry, images} in blocks" :key="entry.key">
			<span v-if="entry.separator" class="artifact-separator">{{ entry.separator }}</span>
			<ChatGallery v-if="images" :images="images"/>
			<ArtifactCard v-else-if="entry.record?.metadata || entry.record?.metadataError" :resolved-record="entry.record" :href="entry.href" :label="entry.label"/>
			<div v-else class="artifact-waiting">{{ entry.label || '附件' }}</div>
		</template>
	</div>
</template>

<style scoped>
.artifact-run { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.artifact-waiting { padding: 14px; border-radius: 12px; background: var(--ob-surface-soft); color: var(--ob-text-muted); font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
