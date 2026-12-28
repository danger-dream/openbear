<script setup>
import {ChevronDown, Download, ExternalLink} from '@lucide/vue';
import {useClientDownloads} from '../clientDownloads.js';

const {busy, release, message, platforms, load} = useClientDownloads();
function toggle(event) {
  if (event.target.open && !platforms.value.length) void load();
}
</script>

<template>
  <details class="client-installers" @toggle="toggle">
    <summary><Download class="ob-action-icon" aria-hidden="true"/>下载桌面客户端<ChevronDown class="ob-action-icon" aria-hidden="true"/></summary>
    <div v-if="busy" role="status">正在查找安装包…</div>
    <div v-else-if="message" role="status" class="installer-info">
      {{ message }}
      <button type="button" @click="load(true)">重试</button>
      <a href="https://github.com/danger-dream/openbear/releases?q=client-v" target="_blank" rel="noreferrer">在 GitHub 查看<ExternalLink class="ob-action-icon" aria-hidden="true"/></a>
    </div>
    <template v-else-if="platforms.length">
      <div class="installer-hint">安装包 v{{ release.runtimeVersion }}<template v-if="release.runtimeVersion !== release.version">，登录后可更新到 v{{ release.version }}</template>。安装后输入主控的 HTTPS 地址。</div>
      <div v-for="group in platforms" :key="group.label" class="installer-row">
        <span>{{ group.label }}</span>
        <div class="installer-links">
          <a v-for="link in group.links" :key="link.format" :href="link.url" :aria-label="`下载 ${group.label} ${link.format}`" target="_blank" rel="noreferrer">{{ link.format }}</a>
        </div>
      </div>
      <p v-if="platforms.some(group => group.os === 'macOS')" class="installer-hint">macOS 版未经 Apple 公证，首次打开时可能需要在「隐私与安全性」中确认。</p>
    </template>
  </details>
</template>

<style scoped>
.client-installers { margin-bottom: 12px; border-radius: 12px; background: var(--ob-surface-soft); padding: 0 12px; font-size: var(--ob-size-control); line-height: var(--ob-line-control); color: var(--ob-text-subtle); }
.client-installers[open] { padding-bottom: 8px; }
summary { cursor: pointer; display: flex; align-items: center; gap: 8px; min-height: 40px; color: var(--ob-text); font-weight: var(--ob-weight-medium); list-style: none; }
summary::-webkit-details-marker { display: none; }
summary svg:last-child { margin-left: auto; color: var(--ob-text-subtle); }
[open] summary svg:last-child { transform: rotate(180deg); }
.installer-hint { margin-bottom: 6px; font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); overflow-wrap: anywhere; }
.installer-info, .installer-row, .installer-links { display: flex; flex-wrap: wrap; align-items: center; gap: 0 12px; }
.installer-row { border-top: 1px solid var(--ob-border); justify-content: space-between; color: var(--ob-text); padding-block: 2px; min-height: 34px; }
.installer-links { margin-left: auto; }
a, button { display: inline-flex; gap: 5px; align-items: center; min-height: 30px; color: var(--ob-blue); text-decoration: none; font-size: inherit; }
a:hover, button:hover { text-decoration: underline; }
:where(summary, a, button):focus-visible { outline: 2px solid var(--ob-blue); outline-offset: 1px; border-radius: 4px; }
@media (max-width: 760px), (pointer: coarse) {
  summary { min-height: 44px; }
  a, button { min-height: 36px; min-width: 36px; justify-content: center; }
}
</style>
