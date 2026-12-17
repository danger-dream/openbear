<script setup>
import { isInstalledMobile } from '../pwa/install.js';
import { desktopTab, desktopUrl, guideOnOpen, openDesktop } from './desktopPage.js';

defineProps({item: {type: Object, required: true}, legacy: Boolean});
const inApp = isInstalledMobile(window);
</script>
<template>
  <button v-if="inApp" type="button" @click="openDesktop(item, legacy)"><slot /></button>
  <a v-else :href="desktopUrl(item, legacy)" v-bind="desktopTab"
     @click="guideOnOpen(item, legacy)" @auxclick.middle="guideOnOpen(item, legacy)"><slot /></a>
</template>
