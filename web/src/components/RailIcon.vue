<script setup>
import { BookMarked, Boxes, Clock3, FileText, KeyRound, LayoutGrid, MessageSquareText, Notebook, Plug, Server, WandSparkles } from '@lucide/vue';

defineProps({item: {type: String, required: true}});
const icons = {
  console: MessageSquareText, memory: BookMarked, secrets: KeyRound, docs: FileText, notes: Notebook,
  innerApps: LayoutGrid, cron: Clock3, skills: WandSparkles, mcp: Plug,
  instances: Boxes, servers: Server,
};
</script>

<template>
  <component :is="icons[item]" :size="16" :stroke-width="1.7" aria-hidden="true" />
</template>
