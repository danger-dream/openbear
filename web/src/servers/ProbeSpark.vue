<script setup>
import { computed } from 'vue';
import { sparkPath } from './serverHelpers.js';

const props = defineProps({values: Array, kind: {type: String, required: true}});
// Independent scales leave headroom for each direction's own peak.
const line = computed(() => props.values?.length > 1 ? sparkPath(props.values, 100, 14, Math.max(1, ...props.values) * 1.25) : '');
</script>
<template>
  <svg v-if="line" class="pb-spark" viewBox="0 0 100 14" preserveAspectRatio="none" aria-hidden="true">
    <path :d="line" :class="`is-${kind}`" vector-effect="non-scaling-stroke" />
  </svg>
</template>
