<script setup>
import { computed } from 'vue';

const props = defineProps({ stats: { type: Object, default: () => ({}) }, format: Object });
const pairs = computed(() => {
  const s = props.stats, f = props.format;
  const { input, output, cache, pct } = f.tokens(s);
  return [
    ['累计调用', f.num(s.calls)], ['成功率', f.rate(s)], ['成功', f.num(s.ok_count)], ['失败', f.num(s.fail_count)],
    ['累计花费', f.money(s.cost_usd)], ['重试', f.num(s.retry_count)],
    ['总 Token', f.num(input + output)], ['输出', f.num(output)], ['输入（含缓存）', f.num(input)], ['未缓存输入', f.num(s.input_tokens)],
    ['缓存读', f.num(cache)], ['缓存写', f.num(s.cache_write_tokens)], ['命中率', pct], ['耗时', `${f.num(s.total_time_ms)} ms`],
    ['平均吞吐', f.tps(s.avg_tps)], ['峰值', f.tps(s.peak_tps)],
  ];
});
</script>

<template>
  <dl class="cw-usage-details">
    <div v-for="[key, value] in pairs" :key="key"><dt>{{ key }}</dt><dd>{{ value }}</dd></div>
  </dl>
</template>

<style scoped>
.cw-usage-details { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,136px),1fr)); gap:6px 18px; font-size:var(--ob-size-control); line-height:var(--ob-line-control); padding:8px 0 12px; font-variant-numeric:tabular-nums; }
.cw-usage-details div { min-width:0; display:flex; align-items:baseline; flex-wrap:wrap; gap:0 8px; }
dt { color:var(--ob-text-subtle); font-size:var(--ob-size-caption); }
dd { color:var(--ob-text-strong); overflow-wrap:anywhere; }
</style>
