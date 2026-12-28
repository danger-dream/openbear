<script setup>
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref } from 'vue';
import { ArrowLeft, Ellipsis, FolderOpen, KeyRound, Maximize, Minus, Plus, RotateCw, Settings } from '@lucide/vue';
import { installMobileViewport, MOBILE_VIEWPORT_QUERY } from '../mobileViewport.js';
import DesktopPane from './DesktopPane.vue';
import { platformOf } from './serverHelpers.js';

const DeskFiles = defineAsyncComponent(() => import('./beardesk/DeskFiles.vue'));
const props = defineProps({item: {type: Object, required: true}, inApp: Boolean});
const emit = defineEmits(['back', 'native']);
const pane = ref(null), meta = ref({}), status = ref('connecting'), filesOpen = ref(false);
const filePanel = ref(null);
const fileRetry = computed(() => filePanel.value?.guidedPath ? `重试打开 ${filePanel.value.guidedPath}` : '');
const filesVisible = computed(() => filesOpen.value && !fileRetry.value);
const platform = computed(() => platformOf(props.item));
const mac = computed(() => platform.value === 'darwin');
const scaleLabel = computed(() => ({width: '铺满宽度', fit: '适应窗口', original: '原始尺寸', custom: '自定义'}[meta.value.scaleMode]));
const statusLabel = computed(() => ({open: '已连接', closed: '已断开', connecting: '连接中'}[status.value]));
const media = window.matchMedia(MOBILE_VIEWPORT_QUERY);
const phone = ref(media.matches);
function update() { phone.value = media.matches; }
let stopViewport;
onMounted(() => {
  media.addEventListener?.('change', update);
  if (!props.inApp) stopViewport = installMobileViewport();
});
onBeforeUnmount(() => { media.removeEventListener?.('change', update); stopViewport?.(); });

function openFiles() {
  // DeskFiles is teleported to body, outside DesktopPane's fullscreen container.
  if (document.fullscreenElement) pane.value.toggleFullscreen();
  if (fileRetry.value) filePanel.value.retryAccess();
  filesOpen.value = true;
}
</script>

<template>
  <section class="legacy-desktop tw-main servers-ui instance-ui" aria-label="远程桌面">
    <header class="tw-tabs">
      <button type="button" class="tw-tool" title="断开并返回" aria-label="断开并返回" @click="emit('back')"><ArrowLeft class="ob-action-icon" aria-hidden="true" />返回</button>
      <div class="legacy-title" :title="item.name">
        <span class="tw-status" :data-status="status" role="status" :aria-label="statusLabel"></span>
        <strong>{{ item.name }}</strong>
        <span class="instance-muted">{{ mac ? 'VNC' : 'RDP' }}</span>
      </div>
      <button v-if="!phone" type="button" class="tw-tool" title="断开当前连接并切换为原生桌面" @click="emit('native')">切换为原生桌面</button>
      <template v-if="!phone">
        <span class="tw-font" role="group" aria-label="画面缩放">
          <button type="button" class="tw-tool" title="缩小画面" aria-label="缩小画面" @click="pane.zoomBy(-15)"><Minus class="ob-action-icon" aria-hidden="true" /></button>
          <el-dropdown trigger="click" :teleported="false" @command="pane.setScaleMode($event)">
            <button type="button" class="tw-tool" title="切换画面缩放方式（Alt+滚轮也可缩放）">{{ scaleLabel }} {{ meta.zoomPct }}%</button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="width">铺满宽度（鼠标移至上下边缘自动滚屏）</el-dropdown-item>
                <el-dropdown-item command="fit">适应窗口（完整显示整屏）</el-dropdown-item>
                <el-dropdown-item command="original">100% 原始尺寸</el-dropdown-item>
                <el-dropdown-item command="pct:75" divided>固定 75%</el-dropdown-item>
                <el-dropdown-item command="pct:125">固定 125%</el-dropdown-item>
                <el-dropdown-item command="pct:150">固定 150%</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <button type="button" class="tw-tool" title="放大画面" aria-label="放大画面" @click="pane.zoomBy(15)"><Plus class="ob-action-icon" aria-hidden="true" /></button>
        </span>
        <button v-if="!mac" type="button" class="tw-tool" title="让远程桌面分辨率匹配当前画布尺寸" @click="pane.matchResolution()">匹配分辨率</button>
        <el-dropdown trigger="click" :teleported="false" @command="pane.sendCombo($event)">
          <button type="button" class="tw-tool" title="发送组合键"><KeyRound class="ob-action-icon" aria-hidden="true" /><span>组合键</span></button>
          <template #dropdown>
            <el-dropdown-menu v-if="mac">
              <el-dropdown-item command="spotlight">Command + Space（聚焦搜索）</el-dropdown-item>
              <el-dropdown-item command="forcequit">Command + Option + Esc（强制退出）</el-dropdown-item>
              <el-dropdown-item command="alttab">Command + Tab（切换应用）</el-dropdown-item>
              <el-dropdown-item command="win">Command 键</el-dropdown-item>
              <el-dropdown-item command="lock" divided>Control + Command + Q（锁定屏幕）</el-dropdown-item>
            </el-dropdown-menu>
            <el-dropdown-menu v-else>
              <el-dropdown-item command="cad">Ctrl + Alt + Del</el-dropdown-item>
              <el-dropdown-item command="taskmgr">Ctrl + Shift + Esc（任务管理器）</el-dropdown-item>
              <el-dropdown-item command="win">Windows 键</el-dropdown-item>
              <el-dropdown-item command="alttab">Alt + Tab（切换窗口）</el-dropdown-item>
              <el-dropdown-item command="altf4">Alt + F4（关闭窗口）</el-dropdown-item>
              <el-dropdown-item command="lock" divided>Win + L（锁定计算机）</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <button type="button" class="tw-tool" title="同步剪贴板与发送文本" @click="pane.openClipboard()">剪贴板</button>
      </template>
      <button type="button" class="tw-tool" :title="fileRetry || '文件上传与下载'" :aria-label="fileRetry || '文件'" :aria-expanded="filesVisible" @click="openFiles">
        <RotateCw v-if="fileRetry" class="ob-action-icon" aria-hidden="true" /><FolderOpen v-else class="ob-action-icon" aria-hidden="true" />{{ fileRetry ? '重试' : '文件' }}
      </button>
      <template v-if="!phone">
        <button type="button" class="tw-tool" title="桌面账号、密码与端口设置" aria-label="连接设置" @click="pane.openSettings()"><Settings class="ob-action-icon" aria-hidden="true" /></button>
        <button type="button" class="tw-tool" :title="meta.isFullscreen ? '退出全屏 (Esc)' : '全屏显示'" :aria-label="meta.isFullscreen ? '退出全屏' : '全屏'" :aria-pressed="Boolean(meta.isFullscreen)" @click="pane.toggleFullscreen()"><Maximize class="ob-action-icon" aria-hidden="true" /></button>
        <button type="button" class="tw-tool" title="重新连接远程桌面" aria-label="重新连接" @click="pane.reconnect()"><RotateCw class="ob-action-icon" aria-hidden="true" /></button>
      </template>
      <el-dropdown v-else trigger="click" placement="bottom-end" :teleported="false" max-height="calc(var(--mobile-viewport-height, 100dvh) - 72px - env(safe-area-inset-top, 0px))">
        <button type="button" class="tw-tool" aria-label="更多桌面操作"><Ellipsis class="ob-action-icon" aria-hidden="true" /></button>
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item @click="emit('native')">切换为原生桌面</el-dropdown-item>
            <el-dropdown-item divided @click="pane.setScaleMode('width')">缩放：铺满宽度</el-dropdown-item>
            <el-dropdown-item @click="pane.setScaleMode('fit')">缩放：适应窗口</el-dropdown-item>
            <el-dropdown-item @click="pane.setScaleMode('original')">缩放：100% 原始尺寸</el-dropdown-item>
            <el-dropdown-item @click="pane.zoomBy(15)">放大画面 (+15%)</el-dropdown-item>
            <el-dropdown-item @click="pane.zoomBy(-15)">缩小画面 (−15%)</el-dropdown-item>
            <el-dropdown-item divided @click="pane.toggleTouchMode()">{{ meta.touchMode === 'trackpad' ? '触控模式：切换为直点' : '触控模式：切换为触控板' }}</el-dropdown-item>
            <el-dropdown-item @click="pane.openClipboard()">剪贴板与文本输入…</el-dropdown-item>
            <el-dropdown-item v-if="mac" divided @click="pane.sendCombo('spotlight')">发送 Command + Space</el-dropdown-item>
            <el-dropdown-item v-if="mac" @click="pane.sendCombo('forcequit')">发送 Command + Option + Esc</el-dropdown-item>
            <el-dropdown-item v-if="!mac" divided @click="pane.sendCombo('cad')">发送 Ctrl + Alt + Del</el-dropdown-item>
            <el-dropdown-item v-if="!mac" @click="pane.sendCombo('taskmgr')">发送 Ctrl + Shift + Esc</el-dropdown-item>
            <el-dropdown-item v-if="!mac" @click="pane.sendCombo('altf4')">发送 Alt + F4</el-dropdown-item>
            <el-dropdown-item divided @click="pane.openSettings()">桌面连接设置…</el-dropdown-item>
            <el-dropdown-item @click="pane.reconnect()">重新连接</el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
    </header>
    <div class="tw-panes">
      <DesktopPane ref="pane" :server-id="item.id" :server-name="item.name" :platform="platform" :active="!filesVisible" :phone="phone"
        @status="status = $event" @meta="meta = $event" />
    </div>
    <div v-if="phone" class="tw-keys" role="group" aria-label="远程桌面按键">
      <button type="button" :aria-pressed="Boolean(meta.keyboardOpen)" @pointerdown.prevent @click="pane.openMobileKeyboard()">键盘</button>
      <button type="button" :aria-pressed="meta.touchMode === 'trackpad'" @pointerdown.prevent @click="pane.toggleTouchMode()">{{ meta.touchMode === 'trackpad' ? '触控板' : '直点' }}</button>
      <button type="button" @pointerdown.prevent @click="pane.triggerRightClick()">右键</button>
      <button type="button" :aria-pressed="Boolean(meta.ctrlArmed)" @pointerdown.prevent @click="pane.toggleModifier('ctrl')">Ctrl</button>
      <button type="button" @pointerdown.prevent @click="pane.sendCombo('win')">{{ mac ? '⌘' : 'Win' }}</button>
      <button type="button" @pointerdown.prevent @click="pane.sendCombo('esc')">Esc</button>
      <button type="button" @pointerdown.prevent @click="pane.sendCombo('tab')">Tab</button>
      <button type="button" aria-label="左方向键" @pointerdown.prevent @click="pane.sendCombo('left')">←</button>
      <button type="button" aria-label="下方向键" @pointerdown.prevent @click="pane.sendCombo('down')">↓</button>
      <button type="button" aria-label="上方向键" @pointerdown.prevent @click="pane.sendCombo('up')">↑</button>
      <button type="button" aria-label="右方向键" @pointerdown.prevent @click="pane.sendCombo('right')">→</button>
      <button type="button" class="legacy-combo" @pointerdown.prevent @click="pane.sendCombo(mac ? 'spotlight' : 'cad')">{{ mac ? '⌘+Space' : 'Ctrl+Alt+Del' }}</button>
      <button type="button" @pointerdown.prevent @click="pane.openClipboard()">剪贴板</button>
    </div>
    <DeskFiles v-if="filesOpen" ref="filePanel" v-model="filesOpen" :server-id="item.id" :platform="platform" :phone="phone" />
  </section>
</template>

<style scoped>
.legacy-desktop { position: fixed; inset: var(--mobile-viewport-top, 0px) 0 auto; height: var(--mobile-viewport-height, 100dvh); padding: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) 0 env(safe-area-inset-left, 0px); }
.tw-tabs { min-height: 44px; background: var(--ob-surface); color: var(--ob-text-strong); }
.tw-tool { min-height: 32px; font-size: var(--ix-md); border-radius: 8px; }
.legacy-title { display: flex; flex: 1; min-width: 0; align-items: center; gap: 7px; margin: 0 8px; }
.legacy-title strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.legacy-title .instance-muted { flex: none; font-family: var(--ix-mono); }
:deep(.dp-card-head) { overflow-wrap: anywhere; }
:deep(.dp-card-head .ix-text-button) { flex: none; }
:deep(.dp-field) { font-size: var(--ix-sm); }
.legacy-desktop :deep(.dp-field select) { appearance: auto; background-image: none; }
@media (max-width: 760px), (hover: none) and (pointer: coarse) {
  .tw-tool { min-width: 40px; min-height: 40px; justify-content: center; padding-inline: 6px; font-size: var(--ix-lg); }
  :deep(.el-dropdown-menu__item), :deep(.dp-card .el-button) { min-height: 40px; }
  :deep(.dp-field input), :deep(.dp-field select), :deep(.dp-clip-area), :deep(.dp-mobile-input) { font-size: 16px !important; }
  .tw-keys { display: grid; grid-template-columns: repeat(14, minmax(0, 1fr)); }
  .tw-keys > button { min-width: 0; height: 38px; padding: 0; font-family: inherit; }
  .tw-keys .legacy-combo { grid-column: span 2; }
}
@media (max-width: 720px) {
  .tw-keys { grid-template-columns: repeat(7, minmax(0, 1fr)); }
}
</style>
