<script setup>
import {computed, ref} from 'vue';
import {Box, Download, Info, Monitor, Terminal} from '@lucide/vue';
import {native} from '../../native/index.js';

const props = defineProps({release: {type: Object, required: true}, platforms: {type: Array, required: true}});
const control = computed(() => props.release.development ? 'button' : 'a');
const failed = ref(false);
function download(name, url) {
  if (!props.release.development) return {href:url, target:'_blank', rel:'noreferrer noopener'};
  const {sha256} = props.release;
  return {type:'button', async onClick() {
    failed.value = false;
    try {
      failed.value = !await native().files.saveReference?.({revision:sha256, name});
    } catch { failed.value = true; }
  }};
}
</script>

<template>
  <p v-if="failed" class="obd-load-error" role="alert">未能开始下载，请刷新列表后重试。</p>
  <section v-if="platforms.length" class="release-files" aria-labelledby="installer-heading">
    <h2 id="installer-heading" class="obd-title">安装包<span>v{{ release.runtimeVersion }}</span></h2>
    <div class="obd-group">
      <div v-for="group in platforms" :key="group.label" class="file-row" :class="{'multi-format': group.links.length > 1}">
        <span class="obd-glyph"><Terminal v-if="group.os === 'Linux'" aria-hidden="true"/><Monitor v-else aria-hidden="true"/></span>
        <div>{{ group.os }}<small>{{ group.arch }}</small></div>
        <div class="file-links">
          <component :is="control" v-for="link in group.links" :key="link.format" class="obd-button" :aria-label="`下载 ${group.label} ${link.format}`"
            v-bind="download(link.name, link.url)"><Download class="ob-action-icon" aria-hidden="true"/>{{ link.format }}</component>
        </div>
      </div>
    </div>
    <p v-if="platforms.some(group => group.os === 'macOS')" class="obd-hint">
      <Info class="ob-action-icon" aria-hidden="true"/><span>macOS 版未经 Apple 公证。首次打开受阻时，请核实来源并查看<a href="https://support.apple.com/zh-cn/102445" target="_blank" rel="noreferrer noopener">苹果官方说明</a>。</span>
    </p>
  </section>
  <section class="release-files" aria-labelledby="core-heading">
    <h2 id="core-heading" class="obd-title">客户端核心<span>v{{ release.version }}</span></h2>
    <div class="obd-group">
      <div class="file-row core-main">
        <span class="obd-glyph"><Box aria-hidden="true"/></span>
        <div><code>core.asar</code><small>三端通用，不能单独安装。<template v-if="!platforms.length">主控暂未提供配套安装包。</template><template v-else-if="release.version === release.runtimeVersion">上方安装包已包含此版本。</template><template v-else-if="release.development">安装上方开发版后，可从「关于与更新」获取此核心。</template><template v-else>安装上方客户端后，登录即可更新到此版本。</template></small></div>
        <component :is="control" class="obd-button core-download" v-bind="download('core.asar', release.asar)"><Download class="ob-action-icon" aria-hidden="true"/>下载 ASAR</component>
      </div>
      <div class="metadata" role="group" aria-label="配套校验文件">
        <component :is="control" class="obd-button" v-bind="download('manifest.json', release.manifest)"><Download class="ob-action-icon" aria-hidden="true"/>manifest.json</component>
        <component :is="control" class="obd-button" v-bind="download('manifest.sig', release.signature)"><Download class="ob-action-icon" aria-hidden="true"/>manifest.sig</component>
      </div>
    </div>
    <p v-if="platforms.length" class="obd-hint"><Info class="ob-action-icon" aria-hidden="true"/>{{ release.development ? '开发版仅供测试。下载文件不会更改本机版本。' : '安装后用主控的 HTTPS 地址登录。' }}</p>
  </section>
</template>

<style scoped>
.release-files + .release-files { margin-top: 23px; }
.obd-title { justify-content: space-between; min-height: 26px; }
.obd-title span { border-radius: 5px; padding: 1px 6px; background: var(--ob-surface-soft); color: var(--ob-text-subtle); font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); font-weight: var(--ob-weight-medium); }
.obd-group { padding-inline: 16px; }
.obd-group > * + * { border-top: 1px solid var(--ob-border-soft); }
.file-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 12px; padding-block: 10px; }
.file-row small { display: block; margin-top: 2px; color: var(--ob-text-subtle); font-size: var(--ob-size-control); line-height: var(--ob-line-control); }
.file-links, .metadata { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; }
.file-links .obd-button, .metadata .obd-button { padding-inline: 9px; }
.metadata { padding-block: 10px; }
.obd-hint a { color: var(--ob-blue); margin-inline: 3px; }
.obd-hint a:hover { text-decoration: underline; }
@container admin-content (max-width: 540px) {
  .obd-group { padding-inline: 11px; }
  .file-row { gap: 8px; }
  .file-row small { font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); }
  .file-links .obd-button, .metadata .obd-button { padding-inline: 7px; }
}
@container admin-content (max-width: 418px) {
  .multi-format .file-links { grid-column: 1 / -1; }
  .multi-format, .core-main { grid-template-columns: auto minmax(0,1fr); }
  .multi-format small { display: inline; margin-left: 7px; }
  .core-main .obd-glyph { align-self: start; }
  .core-download { grid-column: 1 / -1; }
  .file-links .obd-button, .metadata .obd-button { flex: 1; font-size: var(--ob-size-caption); gap: 5px; }
}
@container admin-content (max-width: 278px) {
  .file-links .obd-button, .metadata .obd-button { padding-inline: 4px; }
}
</style>
