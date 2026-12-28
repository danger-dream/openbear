<script setup>
import { computed } from 'vue';
import { LAND, PINS } from './probeMapData.js';
import { regionName } from './serverHelpers.js';

// Region pins use the same offline map and label points as the detail page.
// Prefer the region shown on the card (including user overrides) over a GeoIP guess.
const props = defineProps({items: {type: Array, required: true}});
const places = computed(() => {
  const regions = new Map();
  for (const item of props.items) {
    const code = item.region?.toUpperCase();
    if (!Array.isArray(PINS[code])) continue;
    if (!regions.has(code)) regions.set(code, {code, point: PINS[code], online: 0, offline: 0, total: 0});
    const entry = regions.get(code);
    entry.total++;
    if (item.node) item.live?.m ? entry.online++ : entry.offline++;
  }
  return [...regions.values()].map(r => ({...r, title: `${regionName(r.code)} · ${r.total} 台，${r.online} 在线，${r.offline} 离线`}));
});
</script>
<template>
  <svg class="pb-map" viewBox="0 0 360 150" preserveAspectRatio="none" role="img" :aria-label="`服务器地区分布：${places.map(r => r.title).join('；')}`">
    <path :d="LAND" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2.5" />
    <g v-for="r in places" :key="r.code" :transform="`translate(${r.point.join(' ')})`" :data-tone="r.offline ? 'bad' : r.online ? 'ok' : 'off'">
      <title>{{ r.title }}</title>
      <circle r="7" opacity=".16" />
      <circle r="3.6" stroke="var(--ob-surface)" stroke-width="1.5" />
    </g>
  </svg>
</template>
