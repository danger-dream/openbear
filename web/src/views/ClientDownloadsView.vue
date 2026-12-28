<script setup>
import {computed, onDeactivated, ref, watch} from 'vue';
import {authMode} from '../authMode.js';
import AdminPage from './desktopAdmin/AdminPage.vue';
import ReleaseFiles from './desktopAdmin/ReleaseFiles.vue';
import {useAdminPage} from './desktopAdmin/useAdminPage.js';
import {ArrowDownToLine, Box, CircleAlert, MonitorDown, RefreshCw} from '@lucide/vue';
import BearLogo from '../components/BearLogo.vue';
import {useClientDownloads} from '../clientDownloads.js';
import {native} from '../native/index.js';

const props = defineProps({desktopSettings:Boolean, developmentDownloads:Boolean});
const {busy, release, platforms, message, load, invalidate} = useClientDownloads();
const canDevelop = computed(() => props.desktopSettings && authMode.value === 'controller' && props.developmentDownloads
  && native().supports('files.listReferences') && native().supports('files.saveReference'));
const development = ref(canDevelop.value);
function check(refresh = false) {
  if (!props.desktopSettings || authMode.value === 'controller') return load(refresh, canDevelop.value && development.value);
}
const {panel, active} = useAdminPage(check, props.desktopSettings);
function choose(enabled) {
  if (development.value === enabled) return;
  development.value = enabled;
  panel.value?.scrollToStart();
  if (active.value) void check();
}
watch(canDevelop, choose);
if (props.desktopSettings) onDeactivated(invalidate);
</script>

<template>
  <AdminPage v-if="desktopSettings" ref="panel" class="settings-ui" title="客户端下载" :busy="busy" :disabled="authMode !== 'controller'" @refresh="check(true)">
    <template #primary>
      <div v-if="canDevelop" class="download-source" role="group" aria-label="下载来源">
        <button type="button" :aria-pressed="development" @click="choose(true)">主控开发版</button>
        <button type="button" :aria-pressed="!development" @click="choose(false)">公开版</button>
      </div>
    </template>
    <p v-if="authMode !== 'controller'" class="obd-empty">请通过主控下载桌面客户端。</p>
    <div v-else-if="busy || message" class="obd-empty flex-wrap" role="status">
      <span>{{ busy ? (development ? '正在核对主控上的开发版文件…' : '正在检查公开版…') : message }}</span>
      <button v-if="!busy" type="button" class="obd-button" @click="check(true)">重新检查</button>
    </div>
    <ReleaseFiles v-else-if="release && (!release.development || canDevelop)" :release="release" :platforms="platforms"/>
  </AdminPage>
  <section v-else class="client-downloads settings-ui install-page h-full overflow-y-auto" aria-labelledby="desktop-heading">
    <div class="download-content">
      <header>
        <span class="download-logo"><BearLogo class="bear-logo-inline"/></span>
        <div>
          <h1 id="desktop-heading">OpenBear Desktop</h1>
          <p>安装后用主控的 HTTPS 地址登录。</p>
        </div>
        <button type="button" class="refresh" :disabled="busy" :aria-busy="busy" aria-label="刷新下载列表" title="刷新下载列表" @click="load(true)">
          <RefreshCw class="ob-action-icon" aria-hidden="true"/>
        </button>
      </header>
      <div v-if="busy || message" class="download-state install-panel" role="status">
        <span>{{ busy ? '正在检查客户端版本…' : message }}</span>
        <button v-if="!busy" type="button" @click="load(true)">重新检查</button>
      </div>
      <template v-else-if="release">
        <section aria-labelledby="installer-heading">
          <div class="section-title">
            <MonitorDown class="ob-action-icon" aria-hidden="true"/>
            <h2 id="installer-heading">安装包</h2>
            <span>v{{ release.runtimeVersion }}</span>
          </div>
          <div class="download-list">
            <div v-for="group in platforms" :key="group.label" class="platform">
              <div class="platform-name"><strong>{{ group.os }}</strong><span>{{ group.arch }}</span></div>
              <div class="file-links">
                <a v-for="link in group.links" :key="link.format" :href="link.url" :aria-label="`下载 ${group.label} ${link.format}`" rel="noreferrer noopener" target="_blank">
                  <ArrowDownToLine class="ob-action-icon" aria-hidden="true"/>{{ link.format }}
                </a>
              </div>
            </div>
          </div>
          <p v-if="platforms.some(group => group.os === 'macOS')" class="mac-note">
            <CircleAlert class="ob-action-icon" aria-hidden="true"/>
            <span>macOS 版未经 Apple 公证。首次打开受阻时，请核实来源并查看<a href="https://support.apple.com/zh-cn/102445" target="_blank" rel="noreferrer noopener">苹果官方说明</a>。</span>
          </p>
        </section>
        <section aria-labelledby="core-heading">
          <div class="section-title">
            <Box class="ob-action-icon" aria-hidden="true"/>
            <h2 id="core-heading">客户端核心</h2>
            <span>v{{ release.version }}</span>
          </div>
          <div class="download-list core">
            <div class="core-main">
              <div>
                <strong>core.asar</strong>
                <p>三端通用，不能单独安装。<template v-if="release.version !== release.runtimeVersion">安装上方客户端后，登录即可更新到此版本。</template><template v-else>上方安装包已包含此版本。</template></p>
              </div>
              <a class="core-download" :href="release.asar" target="_blank" rel="noreferrer noopener"><ArrowDownToLine class="ob-action-icon" aria-hidden="true"/>下载 ASAR</a>
            </div>
            <div class="metadata">
              <span>配套校验文件</span>
              <a :href="release.manifest" target="_blank" rel="noreferrer noopener">manifest.json</a>
              <a :href="release.signature" target="_blank" rel="noreferrer noopener">manifest.sig</a>
            </div>
          </div>
        </section>
      </template>
    </div>
  </section>
</template>

<style scoped>
.download-source { display: flex; align-items: center; padding: 2px; gap: 2px; background: var(--ob-surface-soft); border-radius: 7px; }
.download-source button { min-height: 30px; padding: 4px 11px; white-space: nowrap; border-radius: 5px; color: var(--ob-text-subtle); line-height: var(--ob-line-control); }
.download-source button:hover { text-decoration: none; background: var(--ob-hover); }
.download-source button[aria-pressed=true] { color: var(--ob-text-strong); font-weight: var(--ob-weight-title); background: var(--ob-surface); box-shadow: 0 1px 3px rgb(var(--ob-shadow-rgb) / .12); }
@container admin (max-width: 390px) {
  .download-source button { padding-inline: 7px; min-height: 32px; }
}
.client-downloads { padding: 26px 24px 48px; container-type: inline-size; }
.download-content { max-width: 768px; margin: auto; display: grid; grid-template-columns: minmax(0,1fr); gap: 26px; font-size: var(--ob-size-body); line-height: var(--ob-line-body); }
header, .section-title, .platform, .platform-name, .file-links, .core-main, .download-state, .metadata { display: flex; align-items: center; gap: 12px; }
.download-logo { flex: none; width: 40px; height: 40px; }
button, a { display: inline-flex; justify-content: center; align-items: center; gap: 6px; color: var(--ob-blue); font-size: var(--ob-size-control); text-decoration: none; border-radius: 8px; }
a:hover, .download-state button:hover { text-decoration: underline; }
.refresh { flex: none; margin-left: auto; width: 36px; height: 36px; color: var(--ob-text-subtle); }
.refresh:hover, .file-links a:hover { color: var(--ob-text); background: var(--ob-hover); }
.refresh:disabled { cursor: wait; }
.refresh svg, .section-title svg { width: var(--ob-icon-toolbar); height: var(--ob-icon-toolbar); }
@media (prefers-reduced-motion: no-preference) {
  .refresh:disabled svg { animation: spin .9s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
}
.download-state { flex-wrap: wrap; gap: 4px 12px; color: var(--ob-text-subtle); }
.download-state button { min-height: 36px; }
h2 { font-size: var(--ob-size-section); line-height: var(--ob-line-title); font-weight: var(--ob-weight-title); }
.section-title { gap: 8px; margin: 0 2px 10px; }
.section-title span, .platform-name span, p, .metadata { color: var(--ob-text-subtle); font-size: var(--ob-size-control); line-height: var(--ob-line-control); }
.section-title span { margin-left: auto; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.download-list { border: 1px solid var(--ob-border); border-radius: 14px; padding: 0 16px; }
.platform, .core-main { justify-content: space-between; padding: 10px 0; }
.platform + .platform, .metadata { border-top: 1px solid var(--ob-border-soft); }
strong { font-weight: var(--ob-weight-title); }
.platform-name, .file-links { gap: 8px; }
.file-links { justify-content: flex-end; flex-wrap: wrap; }
.file-links a, .core-download { min-height: 34px; padding-inline: 12px; white-space: nowrap; font-weight: var(--ob-weight-medium); }
.file-links a { color: var(--ob-text); border: 1px solid var(--ob-border); }
.file-links a:hover, .core-download:hover { text-decoration: none; }
.mac-note { display: flex; align-items: flex-start; gap: 7px; margin: 10px 3px 0; }
.mac-note svg { flex: none; margin-top: 3px; }
.mac-note a { display: inline; margin-inline: 3px; }
.core-main { padding: 16px 0; }
.core-main strong { font-family: var(--ob-font-mono); }
.core-main p { margin-top: 4px; overflow-wrap: anywhere; }
.core-download { flex: none; color: var(--ob-chat-button-text); background: var(--ob-chat-button); }
.core-download:hover { opacity: .88; }
.metadata { flex-wrap: wrap; gap: 0 14px; padding-block: 6px; }
.metadata a { min-height: 32px; }
@media (max-width: 760px) {
  .client-downloads { padding: 14px 16px calc(32px + env(safe-area-inset-bottom, 0px)); }
  .file-links a, .core-download, .metadata a, .refresh, .download-state button { min-height: 40px; }
  .refresh { width: 40px; }
}
@container (max-width: 500px) {
  .download-content { gap: 20px; }
  header { gap: 9px; }
  .download-logo { width: 34px; height: 34px; }
  .download-list { padding: 0 12px; }
  .platform, .core-main { gap: 8px; }
  .platform-name { display: grid; gap: 0; }
  .file-links { gap: 5px; }
  .file-links a { padding-inline: 10px; }
  .file-links a svg { display: none; }
  .core-main { align-items: flex-start; padding-block: 12px; flex-wrap: wrap; }
  .core-main > div { flex: auto; }
  .core-download { width: 100%; }
  .metadata { gap: 0 10px; }
}
</style>
