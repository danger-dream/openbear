<script setup>
import {computed, ref, watch} from 'vue';
import {ExternalLink, RotateCw, X} from '@lucide/vue';
import SiteIcon from './SiteIcon.vue';

const props = defineProps({sites:{type:Array, required:true}, active:String});
const emit = defineEmits(['close']);
const visited = ref(new Map());
const current = computed(() => props.sites.find(i => i.key === props.active && !i.external));
watch(current, site => {
  if (site) visited.value.set(site.key, site.url);
}, {immediate:true});
const visible = computed(() => props.sites.filter(i => !i.external && (current.value === i || (i.keep && visited.value.get(i.key) === i.url))));
const generation = ref({});
function reset(key) {
  visited.value.delete(key);
  generation.value[key] = (generation.value[key] || 0) + 1;
}
defineExpose({reset});
</script>
<template>
  <section v-show="current" class="sidebar-site-view">
    <header v-if="current">
      <SiteIcon :item="current"/><strong>{{ current.label }}</strong>
      <button type="button" aria-label="刷新站点" title="刷新站点" @click="generation[current.key]=(generation[current.key] || 0) + 1"><RotateCw/></button>
      <a :href="current.url" target="_blank" rel="noopener noreferrer" aria-label="在外部浏览器打开" title="若站点不允许嵌入，请在外部浏览器打开"><ExternalLink/><span>外部打开</span></a>
      <button type="button" aria-label="返回会话" title="返回会话" @click="emit('close')"><X/></button>
    </header>
    <iframe v-for="site in visible" :key="`${site.key}:${generation[site.key] || 0}`" v-show="active === site.key"
            :src="site.url" :title="site.label" referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups"/>
  </section>
</template>
<style scoped>
.sidebar-site-view { display:flex; flex-direction:column; min-height:0; flex:1; background:var(--ob-bg); color:var(--ob-text); }
header { display:flex; gap:6px; align-items:center; padding:4px var(--obd-right, 12px) 4px 14px; min-height:var(--obd-bar, 48px); border-bottom:1px solid var(--ob-border); }
strong { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:var(--ob-size-body); font-weight:var(--ob-weight-title); }
a, button { display:flex; align-items:center; justify-content:center; gap:6px; border:0; border-radius:8px; height:36px; padding:0 9px; color:var(--ob-text-subtle); text-decoration:none; background:none; font-size:var(--ob-size-control); -webkit-app-region:no-drag; }
:is(a,button):is(:hover,:focus-visible) { background:var(--ob-hover); color:var(--ob-text); }
svg { width:var(--ob-icon-toolbar); height:var(--ob-icon-toolbar); stroke-width:var(--ob-icon-stroke); }
iframe { flex:1; width:100%; border:0; min-height:0; }
@media(max-width:760px) { header { gap:2px; padding:0 6px 0 12px; } a,button { min-width:44px; height:44px; } }
</style>
