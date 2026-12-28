<script setup>
import {computed, nextTick, onMounted, onBeforeUnmount, ref, shallowRef} from 'vue';
import {ElMessage} from 'element-plus';
import {Api} from '../api.js';
import {authMode} from '../authMode.js';
import {defineLazyView} from '../lazyView.js';
import {getThemeState, setThemeMode} from '../theme.js';
import {controllerRestart} from '../controllerRestart.js';
import {native} from '../native/index.js';
import settingsRules from '../../desktop/rules/settings.json';
import './settings-ui.css';

const {panel, session} = native();
// The same catalog drives local navigation and the account panel. Only these
// bundled views can be loaded; neither a route nor a rule is an import path.
const loaders = {
  ChannelsView: () => import('./ChannelsView.vue'),
  TemplateView: () => import('./TemplateView.vue'),
  RathAgentsView: () => import('./RathAgentsView.vue'),
  SettingsView: () => import('./SettingsView.vue'),
  NotificationSettingsView: () => import('./NotificationSettingsView.vue'),
  SessionsView: () => import('./SessionsView.vue'),
  LogsView: () => import('./LogsView.vue'),
  ClientDownloadsView: () => import('./ClientDownloadsView.vue'),
  DesktopVersion: () => import('./DesktopVersion.vue'),
};
const sections = Object.fromEntries(settingsRules.controller
  .filter(({view}) => Object.hasOwn(loaders, view))
  .map(({id, view, title}) => [id, defineLazyView(loaders[view], title)]));
const current = ref('');
const target = shallowRef(null);
const restarting = ref(false);
const confirmRestart = controllerRestart(restarting, true);
const active = computed(() => sections[current.value]);
const hostVersion = shallowRef(null);
const developmentDownloads = ref(false);
let indexed = false, indexing = false, serial = -1, disposed = false, stopRoutes;

// Only descriptions go to the local search window, never values or drafts.
async function indexSettings() {
  if (!panel.index || indexed || indexing) return;
  indexing = true;
  try {
    const {domains, groups, specs} = await Api.settingsSpecs();
    const index = [];
    for (const domain of domains?.length ? domains : groups || []) {
      for (const section of domain.sections || [domain]) {
        for (const path of section.paths || []) {
          const item = specs?.[path];
          if (item) index.push([path, item.title || path, [domain.title, section.title, item.desc].filter(Boolean).join(' · ')]);
        }
      }
    }
    if (disposed) return;
    panel.index(index);
    indexed = true;
  } catch { /* The next connection or section change will retry. */ }
  finally { indexing = false; }
}

// Teleported dialogs belong to their originating section even when Vue caches the page.
function scopeLayers(next) {
  for (const node of document.querySelectorAll('body > .el-overlay, body > .el-popper, body > [data-preference-owner]')) {
    if (current.value && !node.dataset.preferenceOwner) node.dataset.preferenceOwner = current.value;
    node.toggleAttribute('data-preference-hidden', node.dataset.preferenceOwner !== next);
  }
}
async function navigate(route) {
  if (getThemeState().mode !== route.theme) setThemeMode(route.theme);
  if (!route.online) { ElMessage.closeAll(); return; }
  void indexSettings();
  hostVersion.value = route.version;
  developmentDownloads.value = route.developmentDownloads === true;
  if (route.serial === serial) return;
  serial = route.serial;
  const next = Object.hasOwn(sections, route.section) ? route.section : '';
  if (current.value !== next) {
    ElMessage.closeAll();
    scopeLayers(next);
  }
  if (next === 'system-settings' && route.setting) target.value = {path:route.setting, serial};
  current.value = next;
  await nextTick();
  if (!disposed && route.serial === serial) panel.rendered?.(serial);
}
function endSession() { session.expired?.(); }
onMounted(() => {
  if (authMode.value !== 'controller') return endSession();
  window.addEventListener('openbear:session-ended', endSession);
  stopRoutes = panel.onRoute?.(navigate);
});
onBeforeUnmount(() => {
  disposed = true;
  stopRoutes?.();
  window.removeEventListener('openbear:session-ended', endSession);
});
</script>

<template>
  <main class="desktop-settings settings-ui" :data-section="current">
    <KeepAlive>
      <component v-if="active" :is="active" :key="current" desktop-settings
                 v-bind="current === 'system-settings' ? {desktopTarget:target, restarting, onRestart:confirmRestart}
                   : current === 'client' ? {developmentDownloads}
                   : current === 'controller-version' ? {hostVersion} : {}" />
    </KeepAlive>
  </main>
</template>

<style>
html.obd-preferences { --obd-bar:0px; --obd-left:0px; --obd-right:0px; }
html.obd-preferences.obd-win { --ob-font-ui:'Segoe UI Variable Text','Segoe UI','Microsoft YaHei UI',sans-serif; }
html.obd-preferences.obd-linux { --ob-font-ui:Cantarell,Ubuntu,system-ui,sans-serif; }
.obd-preferences body { overflow:hidden; }
.obd-preferences [data-preference-hidden] { display:none !important; }
.desktop-settings { height:100%; min-height:0; min-width:0; overflow:hidden; background:var(--ob-bg); }
</style>
