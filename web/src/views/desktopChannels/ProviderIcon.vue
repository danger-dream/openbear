<script setup>
import { computed } from 'vue';
import { Network, Server } from '@lucide/vue';
import ModelFamilyIcon from '../consoleView/ModelFamilyIcon.vue';
const props = defineProps({ provider: Object });
const brand = computed(() => {
  const name = (props.provider?.name || '').toLowerCase();
  return name === 'google' ? 'gemini' : ['openai','anthropic','gemini','glm','deepseek','qwen','grok','kimi'].includes(name) ? name : '';
});
</script>
<template>
  <ModelFamilyIcon v-if="brand" :family="brand" />
  <Server v-else-if="/\/\/(?:localhost|127\.|local\.)/.test(provider?.baseUrl)" class="ob-action-icon" aria-hidden="true" />
  <Network v-else class="ob-action-icon" aria-hidden="true" />
</template>
