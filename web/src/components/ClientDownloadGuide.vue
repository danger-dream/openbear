<script setup>
import {ChevronDown} from '@lucide/vue';

defineProps({release: {type: Object, required: true}, compact: Boolean});
</script>

<template>
  <div class="release-guide" :class="{compact}">
    <h2 class="release-version">{{ release.development ? '开发版' : '公开版' }} v{{ release.version }}</h2>
    <div class="release-step">
      <strong>新安装</strong>
      <span v-if="!release.platforms.length">暂无配套安装包，不能用核心文件直接安装。</span>
      <span v-else>选择下方安装包，用主控的 HTTPS 地址登录。<template v-if="release.runtimeVersion !== release.version">按更新设置下载新版核心，下次启动生效。</template><template v-else>安装包已包含此版本。</template></span>
    </div>
    <div class="release-step">
      <strong>已安装</strong>
      <span>在「本机 → 关于与更新」检查更新，兼容时只下载核心。<template v-if="release.development">接收开发版需开启开发通道。</template></span>
    </div>
    <slot/>
    <details v-if="!compact" :key="release.version" class="release-details" :open="!release.platforms.length">
      <summary>核心与校验文件<ChevronDown class="ob-action-icon" aria-hidden="true"/></summary>
      <p v-if="release.platforms.length && release.runtimeVersion !== release.version" class="package-version">安装包内置 v{{ release.runtimeVersion }}，核心文件为 v{{ release.version }}。实际更新版本取决于客户端的更新来源和通道。</p>
      <slot name="files"/>
    </details>
    <p v-else-if="release.runtimeVersion !== release.version" class="package-version">安装包内置 v{{ release.runtimeVersion }}，更新后可用 v{{ release.version }}。</p>
  </div>
</template>

<style scoped>
.release-guide { color: var(--ob-text-subtle); font-size: var(--ob-size-control); line-height: var(--ob-line-control); overflow-wrap: anywhere; }
.release-guide .release-version { color: var(--ob-text); font-size: var(--ob-size-section); line-height: var(--ob-line-title); font-weight: var(--ob-weight-title); margin-bottom: 8px; }
.release-step { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 10px; margin-top: 4px; }
.release-step strong { color: var(--ob-text); font-weight: var(--ob-weight-medium); }
.release-step + .release-step { margin-bottom: 16px; }
.release-details { margin-top: 12px; }
summary { display: flex; align-items: center; gap: 6px; min-height: 36px; width: fit-content; cursor: pointer; border-radius: 4px; list-style: none; }
summary::-webkit-details-marker { display: none; }
summary:hover, [open] summary { color: var(--ob-text); }
summary:focus-visible { outline: 2px solid var(--ob-blue); outline-offset: 2px; }
[open] summary svg { transform: rotate(180deg); }
.package-version { margin-bottom: 8px; font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); }
.compact .release-version { font-size: var(--ob-size-body); line-height: var(--ob-line-body); margin-bottom: 6px; }
.compact .release-step + .release-step { margin-bottom: 8px; }
@media (max-width: 760px), (pointer: coarse) {
  summary { min-height: 42px; }
}
</style>
