<script setup>
import {computed, inject, ref, watch} from 'vue';
import {LayoutGrid, Pin} from '@lucide/vue';
import AppSheet from './AppSheet.vue';

const workspace = inject('openbear.appWorkspace');
const anchor = ref(null), show = ref(false);
const apps = computed(() => workspace.value?.dock || []);
const first = computed(() => apps.value[0]);
watch(workspace, () => { show.value = false; });
function showList() {
  if (apps.value.length === 1 && window.matchMedia('(min-width: 761px)').matches) choose(first.value);
  else show.value = true;
}
function choose(item) {
  show.value = false;
  workspace.value.toggle(item);
}
defineExpose({showList});
</script>

<template>
  <div v-if="first" class="ia-dock">
    <button ref="anchor" type="button" class="ia-all" :class="{running: apps.some(app => app.task)}"
      :title="apps.length === 1 ? first.title : '本会话固定的应用'" :aria-label="`已固定 ${apps.length} 个内应用`"
      :aria-expanded="show" :aria-pressed="apps.length === 1 && workspace.active?.appId === first.appId" @click="showList">
      <LayoutGrid :size="17"/><b v-if="apps.length>1">{{ apps.length }}</b>
    </button>
    <AppSheet v-if="show" title="本会话固定的应用" :anchor="anchor" @close="show = false">
      <button v-for="item in apps" :key="item.appId" type="button" :aria-pressed="workspace.active?.appId === item.appId" @click="choose(item)">
        <Pin :size="15"/><span>{{ item.title }}<small v-if="item.task">{{ item.task }}</small></span>
      </button>
      <button type="button" @click="show = false; workspace.center()"><LayoutGrid :size="16"/>内应用中心</button>
    </AppSheet>
  </div>
</template>

<style scoped>
.ia-dock { position:fixed; right:var(--console-float-rail-right); top:calc(var(--console-float-minimap-top) - var(--console-float-control-size) - var(--console-float-control-gap)); z-index:32; }
.ia-all { position:relative; display:grid; place-items:center; width:var(--console-float-control-size); height:var(--console-float-control-size); border:0; border-radius:7px; color:var(--ob-chat-subtle); background:var(--ob-chat-bg); cursor:pointer; }
.ia-all:is(:hover,:focus-visible,[aria-pressed=true],[aria-expanded=true]) { color:var(--ob-chat-text); background:var(--ob-chat-selected); }
.ia-all svg { stroke-width:1.7; }
.ia-all b { position:absolute; right:-3px; top:-3px; font-size:10px; border-radius:8px; padding:0 4px; background:var(--ob-chat-panel); }
.ia-all.running::after { content:''; width:6px; height:6px; border-radius:50%; background:var(--ob-success); position:absolute; left:2px; top:2px; }
</style>
