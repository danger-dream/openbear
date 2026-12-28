<script setup>
import {ChevronDown} from '@lucide/vue';

defineProps({name: String, title: String, icon: [Object, Function], count: [Number, String], expanded: Boolean});
defineEmits(['toggle']);
</script>

<template>
	<section class="ov-group" :class="{'is-folded': !expanded}" :data-section="name">
		<div class="ov-heading">
			<h3>
				<button type="button" class="ov-fold" :aria-expanded="expanded" @click="$emit('toggle')">
					<component :is="icon" :size="16" aria-hidden="true"/>
					<span>{{ title }}</span><small v-if="count != null">{{ count }}</small>
					<ChevronDown class="ov-chevron" :size="14" aria-hidden="true"/>
				</button>
			</h3>
			<slot name="actions"/>
		</div>
		<div v-if="expanded" class="ov-block"><slot/></div>
	</section>
</template>

<style scoped>
.ov-group { padding: var(--ov-space) 0 calc(var(--ov-space) + 2px); }
.ov-group.is-folded { padding-block: 8px; }
.ov-heading { display: flex; align-items: center; gap: 2px; margin-inline: -5px; }
h3 { flex: 1; min-width: 0; margin: 0; }
.ov-fold { display: flex; align-items: center; width: 100%; min-height: 32px; padding: 0 5px; gap: 7px; border-radius: 7px; white-space: nowrap; font-size: var(--ob-size-body); line-height: var(--ob-line-body); font-weight: var(--ob-weight-title); color: var(--ob-text-strong); }
.ov-fold:hover { background: var(--ob-hover); }
small { color: var(--ob-text-muted); font-size: var(--ob-size-caption); font-weight: var(--ob-weight-regular); font-variant-numeric: tabular-nums; }
.ov-chevron { color: var(--ob-text-muted); margin-left: -4px; transition: transform var(--ob-feedback); }
.is-folded .ov-chevron { transform: rotate(-90deg); }
.ov-block { padding-top: 4px; }
</style>
