<script setup>
import { computed, nextTick, onBeforeUnmount, ref } from 'vue';
import draggable from 'vuedraggable';
import RailIcon from './RailIcon.vue';
import SiteIcon from './SiteIcon.vue';
import { moveInSidebar, sidebarOrder } from './sidebarOrder.js';

const props = defineProps({
  layout: Object,
  items: {type: Array, required: true}, allKeys: {type: Array, required: true}, active: {type: String, default: ''},
});
const emit = defineEmits(['context', 'select', 'shelf-enter', 'shelf-leave', 'shelf-key', 'reorder-start']);
const order = ref(sidebarOrder(props.allKeys));
const shown = computed(() => props.layout?.main || [...props.items].sort((a, b) => order.value.indexOf(a.key) - order.value.indexOf(b.key)));
const animation = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 150;
let dragging = false, cancelled = false, suppressClick = false;

function move(from, to) {
  if (props.layout) return props.layout.reorder('main', from, to);
  order.value = moveInSidebar(order.value, shown.value.map(item => item.key), from, to);
}
function cancelDrag(event) {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  event.stopPropagation();
  cancelled = true;
}
function beginDrag() {
  dragging = suppressClick = true;
  cancelled = false;
  emit('reorder-start');
  window.addEventListener('keydown', cancelDrag, true);
}
function stopDrag() {
  dragging = false;
  window.removeEventListener('keydown', cancelDrag, true);
}
onBeforeUnmount(stopDrag);
function endDrag({oldIndex, newIndex, item, originalEvent}) {
  stopDrag();
  if (cancelled || originalEvent?.type === 'touchcancel' || shown.value[oldIndex]?.key !== item.dataset.page) return;
  move(oldIndex, newIndex);
}
function press() {
  suppressClick = false;
  emit('reorder-start');
}
function select(event, key, external) {
  if (suppressClick && event.detail) return event.preventDefault();
  if (!external) emit('select', key);
}
function actionKey(event, index) {
  if (dragging) return;
  if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    event.preventDefault();
    emit('reorder-start');
    const button = event.currentTarget;
    move(index, index + (event.key === 'ArrowUp' ? -1 : 1));
    nextTick(() => button.focus({preventScroll: false}));
  } else emit('shelf-key', event, shown.value[index].key);
}
</script>
<template>
  <draggable tag="nav" class="sidebar-desktop-nav sidebar-resource-grid text-sm" aria-label="功能导航"
    :model-value="shown" item-key="key" direction="vertical" :animation="animation" :force-fallback="true"
    :fallback-tolerance="5" :delay="280" :delay-on-touch-only="true" :touch-start-threshold="6"
    :fallback-on-body="true" ghost-class="rail-placeholder" fallback-class="rail-dragging"
    @start="beginDrag" @end="endDrag">
    <template #item="{element: n, index}">
      <component :is="n.external ? 'a' : 'button'" v-bind="n.external ? {href:n.url, target:'_blank', rel:'noopener noreferrer', draggable:false} : {type:'button'}"
        class="sidebar-resource-tile" :class="{'rail-conversations': n.key === 'console'}"
        :title="n.title || n.label" :aria-current="active === n.key ? 'page' : undefined" :data-page="n.key"
        aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" @pointerdown="press" @click="select($event, n.key, n.external)"
        @contextmenu.prevent="!dragging && emit('context', $event, n)" @pointerenter="!dragging && !$event.buttons && emit('shelf-enter', $event, n.key)"
        @pointerleave="emit('shelf-leave')" @keydown="actionKey($event, index)">
        <SiteIcon v-if="n.url" :item="n" />
        <RailIcon v-else :item="n.key" />
        <span class="sidebar-resource-label">{{ n.shortLabel || n.label }}</span>
      </component>
    </template>
  </draggable>
</template>
