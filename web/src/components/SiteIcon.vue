<script setup>
import {computed, ref, watch} from 'vue';
import {Compass, Feather, Globe, Shield} from '@lucide/vue';
import {iconCandidates, iconPage} from './siteIcons.js';

const props = defineProps({item:{type:Object, required:true}});
const icons = {globe:Globe, compass:Compass, feather:Feather, shield:Shield};
const page = computed(() => props.item.icon === 'auto' && iconPage(props.item.url));
const candidates = ref([]);
const src = computed(() => candidates.value[0]);
watch([page, () => props.item.key], async ([address, key], _, cleanup) => {
  candidates.value = [];
  if (!address) return;
  let current = true;
  cleanup(() => { current = false; });
  const urls = await iconCandidates(address, key);
  if (current) candidates.value = urls;
}, {immediate:true});
function next(event) {
  if (event.currentTarget.src === src.value) candidates.value = candidates.value.slice(1);
}
</script>
<template>
  <img v-if="src" :key="src" :src="src" alt="" width="16" height="16" referrerpolicy="no-referrer" draggable="false" @error="next"/>
  <component v-else :is="icons[item.icon] || Globe" :size="16" :stroke-width="1.7" aria-hidden="true"/>
</template>
<style scoped>
img { width:16px; height:16px; flex:none; object-fit:contain; border-radius:3px; }
</style>
