<script setup>
import {computed, inject, ref, shallowRef, watch} from 'vue';
import {ArrowUpRight} from '@lucide/vue';

const props = defineProps({display: {type: Object, required: true}, conversationUuid: String, caption: String});
const workspace = inject('openbear.appWorkspace', null);
const settings = new Map([['share', '分享设置'], ['model', '供模型使用'], ['resources', '资源与信任'],
  ['runtime', '运行设置与记录'], ['delete', '删除应用'], ['versions', '历史版本']]);
const shortcut = computed(() => settings.get(props.display.section));
const anchor = ref(null), slot = ref(null), registration = shallowRef(null);
const app = computed(() => registration.value?.app);
const expanded = computed(() => !!app.value && workspace?.value?.active === app.value);
const inline = computed(() => !expanded.value && app.value?.inline === registration.value?.anchor);
const placeholder = ref(0);
const covered = computed(() => expanded.value && workspace.value.full && app.value?.inline === registration.value?.anchor);
watch(covered, active => {
  if (!active) placeholder.value = 0;
  else if (slot.value?.offsetHeight) placeholder.value = slot.value.offsetHeight;
}, {flush: 'sync'});
const previous = computed(() => app.value?.latest > props.display.version);
const fallback = computed(() => props.caption === props.display.summary ? '' : props.display.summary);
watch([() => workspace?.value, () => props.conversationUuid, slot], ([ws, uuid, element], _, cleanup) => {
  if (!element || !ws || ws.conversationUuid !== uuid) return;
  const entry = ws.register(props.display, element, props.caption);
  registration.value = entry;
  let lazy, size;
  if (typeof IntersectionObserver === 'undefined') entry.reveal();
  else {
    lazy = new IntersectionObserver(entries => {
      if (!entries.some(e => e.isIntersecting)) return;
      lazy.disconnect();
      entry.reveal();
    }, {rootMargin: '180px'});
    lazy.observe(anchor.value);
  }
  if (typeof ResizeObserver !== 'undefined') {
    size = new ResizeObserver(ws.reflow);
    size.observe(anchor.value);
  }
  cleanup(() => { lazy?.disconnect(); size?.disconnect(); entry.release(); registration.value = null; });
}, {flush: 'post', immediate: true});
</script>

<template>
  <div ref="anchor" class="ia-answer">
    <div v-if="shortcut && workspace" class="ia-links">
      <button type="button" @click="workspace.center(display.appId, display.section)">
        <span>{{ display.title }}</span><span>{{ shortcut }}</span><ArrowUpRight :size="15"/>
      </button>
    </div>
    <template v-else>
      <div ref="slot" :style="placeholder ? {height: `${placeholder}px`} : null"></div>
      <div v-if="app?.deleted || !app" class="ia-summary">{{ app?.deleted ? '应用已删除' : '' }}{{ fallback && app?.deleted ? ' · ' : '' }}{{ fallback }}</div>
      <div v-else-if="(!inline && !covered) || previous" class="ia-links" :class="{'ia-previous': inline}">
        <button v-if="!inline && !covered" type="button" @click="workspace.open({appId: display.appId})">
          <span>{{ display.title }}</span>
          <span>{{ expanded ? workspace.full ? '正在全屏打开' : '正在右侧打开' : previous ? '已有更新' : `第 ${display.version} 版` }}</span>
          <ArrowUpRight :size="15"/>
        </button>
        <button v-if="previous" type="button" @click="workspace.open(display)">查看当时版本 · 第 {{ display.version }} 版</button>
        <div v-if="fallback && !expanded && !app.inline" class="ia-summary">{{ fallback }}</div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.ia-answer { min-width: 0; margin-top: 12px; color: var(--ob-chat-text); font-size: 14px; line-height: 1.6; overflow-wrap: anywhere; }
.ia-links { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.ia-links button { display: inline-flex; align-items: center; gap: 6px; min-height: 36px; max-width: 100%; padding: 6px 10px; border-radius: 9px; border: 1px solid var(--ob-chat-border); background: var(--ob-chat-panel); color: inherit; font-size: 13px; cursor: pointer; }
.ia-links.ia-previous button { color: var(--ob-chat-subtle); border-color: transparent; background: transparent; }
.ia-links button:hover { background: var(--ob-chat-hover); }
.ia-links span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ia-links span + span { flex: none; color: var(--ob-chat-subtle); }
.ia-summary { flex: 1 0 100%; font-size: 14px; color: var(--ob-chat-subtle); }
</style>
