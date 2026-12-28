<script setup>
import { computed, provide, onMounted, onBeforeUnmount, ref, watch } from "vue";
import {controllerRestart} from "../controllerRestart.js";
import { MonitorCog } from "@lucide/vue";
import {desktopProfile} from '../desktopClient.js';
import {native} from '../native/index.js';
import { authMode } from '../authMode.js';
import { defineLazyView } from "../lazyView.js";
import { usePageSubject } from "../assistant/pageRegistry.js";
import "./settings-ui.css";

const TemplateView = defineLazyView(() => import("./TemplateView.vue"), "提示词模板");
const LogsView = defineLazyView(() => import("./LogsView.vue"), "系统日志");
const SettingsView = defineLazyView(() => import("./SettingsView.vue"), "系统设置");
const NotificationSettingsView = defineLazyView(() => import("./NotificationSettingsView.vue"), "通知管理");
const SessionsView = defineLazyView(() => import("./SessionsView.vue"), "登录设备");
const ChannelsView = defineLazyView(() => import("./ChannelsView.vue"), "渠道设置");
const RathAgentsView = defineLazyView(() => import("./RathAgentsView.vue"), "Agents");
const ClientDownloadsView = defineLazyView(() => import("./ClientDownloadsView.vue"), "客户端");
const InstallAppView = defineLazyView(() => import("./InstallAppView.vue"), "安装应用 (PWA)");

const props = defineProps({ section: { type: String, default: "channels" } });
const emit = defineEmits(["section-changed", "mobile-header-ready"]);
// Keep the app navigation available while this lazy shell is loading or fails.
onMounted(() => emit("mobile-header-ready", true));
onBeforeUnmount(() => emit("mobile-header-ready", false));

const headerTip = {
  placement: 'bottom', showAfter: 170, hideAfter: 0, offset: 6, showArrow: false,
  enterable: false, trigger: ['hover', 'focus'], popperClass: 'settings-icon-tip',
};
const host = native();
const {desktopClient, shortcut} = desktopProfile(host);
const sections = [
  { key: "channels", label: "渠道设置", hint: "模型渠道、Key、协议和测试", component: ChannelsView },
  { key: "templates", label: "提示词模板", hint: "Prompt 模板与渲染素材", component: TemplateView },
  { key: "agents", label: "Agents", hint: "子 Agent 池和预设能力", component: RathAgentsView },
  { key: "system-settings", label: "系统设置", hint: "运行配置、模型策略、记忆注入", component: SettingsView },
  { key: "notification-management", label: "通知管理", hint: "接收目标、推送规则和投递记录", component: NotificationSettingsView },
  { key: "sessions", label: "登录设备", hint: desktopClient ? "查看并撤销设备登录" : "查看并撤销浏览器登录", component: SessionsView },
  { key: "logs", label: "系统日志", hint: "审计记录与操作追踪", component: LogsView },
  ...(!desktopClient && authMode.value === 'controller' ? [{ key: "client", label: "客户端", hint: "下载桌面安装包和 ASAR 核心", component: ClientDownloadsView }] : []),
  ...(desktopClient ? [] : [{ key: "install-app", label: "安装应用 (PWA)", hint: "当前站点安装检查与指引", component: InstallAppView }]),
];

function normalizeSection(value) {
  return sections.some((item) => item.key === value) ? value : "channels";
}

const activeSection = ref(normalizeSection(props.section));
const activeInfo = computed(() => sections.find((item) => item.key === activeSection.value) || sections[0]);
const activeComponent = computed(() => activeInfo.value.component);
usePageSubject(() => ({kind: "settings-tab", id: activeInfo.value.key, label: activeInfo.value.label, main: true, details: {hint: activeInfo.value.hint}}));

const refreshTarget = ref(null);
provide('settingsRefreshTarget', refreshTarget);
const restarting = ref(false);
const restartLabel = desktopClient ? '重启主控' : '重启 OpenBear';
// Only the workspace settings page may manage the local notification switch.
provide('desktopNotifications', host.supports('notifications.post') ? host.notifications : null);
const clientSettings = host.supports('window.openPreferences');
const clientMenu = host.window.openPreferences || host.window.openMenu;
const clientMenuLabel = clientSettings ? '打开客户端设置' : clientMenu ? shortcut('客户端菜单（Ctrl+,）') : '';

const confirmRestart = controllerRestart(restarting, desktopClient);

function selectSection(key) {
  const next = normalizeSection(key);
  if (activeSection.value === next) return;
  activeSection.value = next;
}

watch(() => props.section, (next) => {
  const normalized = normalizeSection(next);
  if (activeSection.value !== normalized) activeSection.value = normalized;
});
watch(activeSection, (next) => emit("section-changed", next));
</script>

<template>
  <section class="settings-hub settings-ui h-full min-h-0 flex flex-col bg-macbg">
    <header class="settings-header shrink-0 border-b border-macborder">
      <div class="settings-header-row flex min-w-0 items-center">
        <div class="settings-mobile-navigation"><slot name="mobile-navigation" /></div>
        <div class="settings-section-control">
          <select
            class="settings-section-select text-base text-mactext"
            aria-label="切换设置分区"
            :value="activeSection"
            @change="selectSection($event.target.value)"
          >
            <option v-for="item in sections" :key="item.key" :value="item.key">{{ item.label }}</option>
          </select>
          <svg class="settings-section-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 6 3.5 3.5L11.5 6" /></svg>
        </div>
        <nav class="settings-desktop-tabs min-w-0 overflow-x-auto" aria-label="设置分区">
          <div class="settings-tab-list">
            <el-tooltip v-for="item in sections" :key="item.key" v-bind="headerTip" :content="item.hint">
              <button
                type="button"
                class="settings-tab"
                :class="{ 'is-active': activeSection === item.key }"
                :aria-current="activeSection === item.key ? 'page' : undefined"
                @click="selectSection(item.key)"
              >
                <span>{{ item.label }}</span>
              </button>
            </el-tooltip>
          </div>
        </nav>
        <div ref="refreshTarget" class="settings-header-action"></div>
        <span v-if="['managed', 'gateway'].includes(authMode)" class="settings-managed-note">重启与升级由主控维护</span>
        <el-tooltip v-if="clientMenu" v-bind="headerTip" :content="clientMenuLabel">
          <button type="button" class="settings-client-menu" :aria-label="clientMenuLabel" :aria-haspopup="clientSettings ? undefined : 'menu'" @click="clientMenu()">
            <MonitorCog class="ob-action-icon" aria-hidden="true" /><span>客户端</span>
          </button>
        </el-tooltip>
        <el-tooltip v-if="authMode === 'controller'" v-bind="headerTip" :content="restartLabel">
          <el-button class="settings-restart" type="danger" plain round :loading="restarting" :aria-busy="restarting" :aria-label="restartLabel" @click="confirmRestart">
            <span v-if="clientMenu">重启主控</span>
            <span v-else>重启<span class="settings-restart-product"> OpenBear</span></span>
          </el-button>
        </el-tooltip>
      </div>
    </header>
    <div class="settings-content min-h-0 flex-1">
      <component :is="activeComponent" />
    </div>
  </section>
</template>

<style scoped>
.settings-managed-note { flex: none; max-width: 105px; color: var(--ob-chat-subtle); font-size: var(--ob-size-caption); line-height: 1.5; margin-left: auto; }
.settings-hub { background: var(--ob-chat-bg); min-width: 0; }
.settings-header { padding: 11px 20px 12px; border-color: var(--ob-border); background: var(--ob-chat-bg); container: settings-header / inline-size; }
.settings-header-row { gap: 12px; }
.settings-mobile-navigation, .settings-header-action { display: flex; flex: none; }
.settings-mobile-navigation:empty, .settings-header-action:empty { display: none; }
.settings-hub .settings-header .settings-restart { margin-left: auto; }
.settings-client-menu {
  margin-left:auto; display:inline-flex; gap:6px; align-items:center; justify-content:center; flex:none;
  height:32px; min-width:32px; padding:0 8px; font-size:var(--ob-size-control); color:var(--ob-text-subtle); border-radius:8px;
}
.settings-client-menu:hover { color:var(--ob-text); background:var(--ob-hover); }
.settings-client-menu:focus-visible { outline:2px solid var(--ob-blue); outline-offset:-2px; }
.settings-hub .settings-header .settings-client-menu ~ .settings-restart { margin-left:0; }
@container settings-header (max-width:780px) { .settings-client-menu span { display:none; } }
.settings-desktop-tabs { scrollbar-width: none; }
.settings-tab-list { display: flex; width: max-content; align-items: center; gap: 4px; }
.settings-tab { display: inline-flex; align-items: center; min-height: 32px; padding: 0 12px; border-radius: 8px; color: var(--ob-chat-subtle); font-size: 14px; white-space: nowrap; transition: background-color .15s ease, color .15s ease; }
.settings-tab:hover { background: var(--ob-chat-hover); color: var(--ob-chat-text); }
.settings-tab.is-active { background: var(--ob-surface-soft); color: var(--ob-chat-text); font-weight: var(--ob-weight-title); }
.settings-tab:focus-visible { outline: 2px solid var(--ob-focus); outline-offset: -2px; }
.settings-restart-product { color: var(--ob-chat-subtle); }
.settings-section-select, .settings-section-control { display: none; }
@container settings-header (max-width: 970px) {
  .settings-header-row { gap: 8px; }
  .settings-tab-list { gap: 0; }
  .settings-tab { font-size: 13px; padding-inline: 8px; }
  .settings-restart-product { display: none; }
}
@media (min-width:761px) {
  @container settings-header (max-width:640px) {
    html.obd .settings-desktop-tabs { display:none; }
    html.obd .settings-section-control { position:relative; display:flex; min-width:0; }
    html.obd .settings-section-select {
      display:block; width:100%; min-width:0; height:32px; padding:0 30px 0 10px; appearance:none;
      background:var(--ob-surface-soft); color:var(--ob-text); border:0; border-radius:8px;
      font-size:var(--ob-size-body); font-weight:var(--ob-weight-title); cursor:pointer;
    }
    html.obd .settings-section-chevron {
      position:absolute; top:8px; right:8px; width:16px; height:16px; fill:none; stroke:currentColor;
      stroke-width:var(--ob-icon-stroke); color:var(--ob-text-subtle); pointer-events:none;
    }
  }
}
@media (max-width: 760px) {
  .settings-header { border-bottom: 0; padding: calc(4px + env(safe-area-inset-top, 0px)) max(8px, env(safe-area-inset-right, 0px)) 4px max(8px, env(safe-area-inset-left, 0px)); }
  .settings-header-row { gap: 4px; }
  .settings-section-control { display: block; position: relative; flex: 1 1 0%; min-width: 0; }
  .settings-section-chevron { position: absolute; right: 14px; top: calc(50% - 8px); width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: var(--ob-icon-stroke); stroke-linecap: round; stroke-linejoin: round; pointer-events: none; color: var(--el-text-color-secondary); }
  .settings-desktop-tabs,
  .settings-restart-product { display: none; }
  .settings-section-select {
    display: block;
    width: 100%;
    appearance: none;
    -webkit-appearance: none;
    background-image: none;
    min-width: 0;
    min-height: 44px;
    border: 0;
    border-radius: 10px;
    font-weight: var(--ob-weight-title);
    background-color: transparent;
    padding: 0 36px 0 4px;
    cursor: pointer;
  }
  .settings-header .settings-restart, .settings-hub .settings-header .settings-restart {
    flex: 0 0 auto;
    min-width: 44px;
    min-height: 44px;
    margin: 0;
    padding: 0 8px;
    border: 0;
    border-radius: 9px;
    background: transparent;
    color: var(--el-text-color-secondary);
    box-shadow: none;
  }
  .settings-header .settings-restart:hover:not(:disabled) { color: var(--el-color-danger); }
  .settings-section-select:focus-visible,
  .settings-header .settings-restart:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: -2px; }
  .settings-content { min-width: 0; }
}
</style>
