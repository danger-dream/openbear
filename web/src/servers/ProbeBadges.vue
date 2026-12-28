<script setup>
import { computed } from 'vue';
import { relativeTime } from '../instances/instanceHelpers.js';
import { routeView, unlockServices } from './serverHelpers.js';
import { nodeStateTag } from './nodeVersions.js';
import ProbeSpark from './ProbeSpark.vue';

// Cards and rows share the same service verdicts, route tiers and explanations.
const props = defineProps({item: {type: Object, required: true}, now: {type: Number, required: true}, list: Boolean, spark: Object});
const group = computed(() => props.list ? '' : props.item.profile.group);
const version = computed(() => props.list && nodeStateTag(props.item.node));
const routes = computed(() => (routeView(props.item.node)?.carriers || []).filter(c => c.line));
const unlock = computed(() => {
  const found = unlockServices(props.item.node, props.item.profile?.region);
  if (!found) return null;
  const at = `检测于 ${relativeTime(found.at, props.now)}`;
  return {...found, items: found.items.map(s => ({...s, title: `${s.label}\n${at}`}))};
});
const hasTags = computed(() => version.value || group.value || props.item.profile.tags?.length || routes.value.length);
const hasSpark = computed(() => props.list && props.item.live?.m && props.spark?.rx?.length > 1);
</script>
<template>
  <component :is="list ? 'div' : 'footer'" v-if="hasTags || unlock || hasSpark" :class="list ? 'pl-extras' : 'pb-foot'">
    <div v-if="hasTags" class="pb-tags">
      <span v-if="version" class="pb-tag pl-state" :class="{'is-plain': !version.tone}" :data-tone="version.tone || null"
        :data-node-state="version.state" :title="version.title">{{ version.text }}</span>
      <span v-if="group" class="pb-tag is-plain">{{ group }}</span>
      <span v-for="tag in item.profile.tags || []" :key="tag" class="pb-tag is-plain">{{ tag }}</span>
      <button v-for="c in routes" :key="c.id" type="button" class="pb-tag sv-route-tag" :data-tier="c.tier" :data-route="c.id" :title="c.title"
        data-explain aria-haspopup="dialog">{{ c.name }} {{ c.line }}</button>
    </div>
    <p v-if="unlock" class="pb-unlock" data-unlock>
      <button v-for="svc in unlock.items" :key="svc.id" type="button" data-explain aria-haspopup="dialog" class="sv-svc"
        :data-service="svc.id" :data-state="svc.state" :title="svc.title" :aria-label="svc.title"
        :style="{'--svc': svc.color, '--svc-dark': svc.dark || svc.color}">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="svc.path" :fill-rule="svc.evenodd ? 'evenodd' : null" /></svg>
        <b v-if="svc.mark" :data-tone="svc.mark.tone">{{ svc.mark.text }}</b>
      </button>
    </p>
    <div v-if="hasSpark" class="pl-sparks" aria-hidden="true">
      <ProbeSpark kind="rx" :values="spark.rx" />
      <ProbeSpark kind="tx" :values="spark.tx" />
    </div>
  </component>
</template>
