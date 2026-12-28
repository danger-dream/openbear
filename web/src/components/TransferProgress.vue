<script setup>
defineProps({progress: {type: Object, required: true}, label: String, compact: Boolean});
</script>

<template>
  <span class="transfer-progress" :class="{'is-compact': compact}" :aria-hidden="compact || undefined"
    :role="compact ? undefined : 'progressbar'" :aria-label="label" :aria-valuenow="compact ? undefined : progress.value"
    :aria-valuetext="compact ? undefined : progress.description">
    <span v-if="!compact" class="transfer-meta">
      <span>{{ progress.amount }}</span><strong v-if="progress.percent">{{ progress.percent }}</strong>
    </span>
    <span class="transfer-track">
      <span v-if="progress.value == null" class="transfer-flow"></span>
      <span v-else :style="{width: progress.value + '%'}"></span>
    </span>
  </span>
</template>

<style scoped>
.transfer-progress { display: grid; gap: 6px; color: var(--ob-text-subtle); font-variant-numeric: tabular-nums; }
.transfer-meta { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.transfer-meta strong { color: var(--ob-text); font-weight: var(--ob-weight-title); }
.transfer-track { display: block; overflow: hidden; height: 5px; border-radius: 4px; background: var(--ob-border-strong); }
.transfer-track > span { display: block; height: 100%; border-radius: inherit; background: var(--transfer-accent, var(--ob-blue)); }
.transfer-progress.is-compact { position: absolute; width: 24px; left: calc(50% - 12px); top: calc(50% + 9px); }
.is-compact .transfer-track { height: 3px; background: color-mix(in srgb, var(--ob-border-strong) 75%, var(--ob-border)); }
.transfer-flow { width: 36%; transform: translateX(89%); }
@keyframes transfer-flow { from { transform: translateX(0); } to { transform: translateX(178%); } }
@media (prefers-reduced-motion: no-preference) {
  .transfer-track > span { transition: width var(--ob-feedback) ease-out; }
  .transfer-flow { animation: transfer-flow 1.35s ease-in-out infinite alternate; }
}
@media (forced-colors: active) {
  .transfer-track { forced-color-adjust: none; background: GrayText; }
  .transfer-track > span { background: Highlight; }
}
</style>
