<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import FileBrowser from '../FileBrowser.vue';
import { getThemeState, subscribeTheme } from '../../theme.js';
import { ICONS } from './icons.js';

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  serverId: { type: String, required: true },
  platform: { type: String, default: 'linux' },
  phone: { type: Boolean, default: undefined },
  title: { type: String, default: '文件传输' },
});

const emit = defineEmits(['update:modelValue']);

const narrow = ref(typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(max-width: 760px)').matches
  : false);
const isPhone = computed(() => (props.phone !== undefined ? props.phone : narrow.value));

const panelEl = ref(null);
const browser = ref(null);
const guidedPath = ref('');
function retryAccess() {
  if (!guidedPath.value) return;
  browser.value?.retryAccess(guidedPath.value);
  guidedPath.value = '';
}
defineExpose({guidedPath, retryAccess});
watch(() => [props.modelValue, props.serverId, props.platform], () => { guidedPath.value = ''; });
const themeState = ref(getThemeState());
const isDark = computed(() => Boolean(themeState.value?.dark));
const dragOffset = ref(0);
const dragging = ref(false);
let dragStart = null;
let mq = null;
let unsubTheme = () => {};

function onMediaChange(e) {
  narrow.value = Boolean(e.matches);
}

function close() {
  dragging.value = false;
  dragOffset.value = 0;
  dragStart = null;
  emit('update:modelValue', false);
}

function onKeydown(e) {
  if (!props.modelValue || guidedPath.value || e.key !== 'Escape') return;
  // Let nested menus/dialogs inside FileBrowser handle Escape first.
  if (e.defaultPrevented) return;
  e.preventDefault();
  e.stopPropagation();
  close();
}

function onHandleDown(e) {
  if (!isPhone.value || e.target?.closest?.('button')) return;
  dragStart = { y: e.clientY, at: e.timeStamp };
  dragging.value = true;
  try { e.currentTarget?.setPointerCapture?.(e.pointerId); } catch {}
}

function onHandleMove(e) {
  if (!dragStart) return;
  dragOffset.value = Math.max(0, e.clientY - dragStart.y);
}

function onHandleUp(e) {
  if (!dragStart) return;
  const dy = e.clientY - dragStart.y;
  const fast = dy > 22 && dy > 0.45 * Math.max(1, e.timeStamp - dragStart.at);
  dragStart = null;
  dragging.value = false;
  if (dy > 85 || fast) {
    close();
  } else {
    dragOffset.value = 0;
  }
}

const panelStyle = computed(() => {
  if (!isPhone.value || dragOffset.value <= 0) return {};
  return { transform: `translateY(${dragOffset.value}px)` };
});

const backdropStyle = computed(() => {
  if (!isPhone.value || dragOffset.value <= 0) return {};
  const h = panelEl.value?.offsetHeight || 500;
  const opacity = Math.max(0, 1 - dragOffset.value / h);
  return { opacity: String(opacity) };
});

watch(() => props.modelValue, open => {
  if (!open) {
    dragging.value = false;
    dragOffset.value = 0;
    dragStart = null;
  }
});

onMounted(() => {
  unsubTheme = subscribeTheme(next => { themeState.value = next; });
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    mq = window.matchMedia('(max-width: 760px)');
    narrow.value = mq.matches;
    mq.addEventListener?.('change', onMediaChange);
  }
  window.addEventListener('keydown', onKeydown);
});

onBeforeUnmount(() => {
  unsubTheme();
  mq?.removeEventListener?.('change', onMediaChange);
  window.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <Teleport to="body">
    <div v-if="modelValue" v-show="!guidedPath" class="bdf-layer" :class="{ 'is-phone': isPhone, 'is-dark': isDark }" role="presentation">
      <div class="bdf-backdrop" :style="backdropStyle" @click="close" />
      <section
        ref="panelEl"
        class="bdf-drawer instance-ui servers-ui"
        :class="{ 'is-dragging': dragging }"
        :style="panelStyle"
        role="dialog"
        aria-modal="true"
        :aria-label="title"
      >
        <header
          class="bdf-head"
          @pointerdown="onHandleDown"
          @pointermove="onHandleMove"
          @pointerup="onHandleUp"
          @pointercancel="onHandleUp"
        >
          <span v-if="isPhone" class="bdf-grab" aria-hidden="true" />
          <div class="bdf-title-row">
            <h2 class="bdf-title">{{ title }}</h2>
            <span class="bdf-sub">支持上传、拖拽上传、下载与目录管理</span>
          </div>
          <button type="button" class="bdf-close" aria-label="关闭文件面板" title="关闭" @click="close">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="ICONS.x" /></svg>
          </button>
        </header>
        <div class="bdf-body">
          <FileBrowser ref="browser" :server-id="serverId" :platform="platform" :phone="isPhone" remember-directory @access-guide="guidedPath = $event" />
        </div>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.bdf-layer {
  --bdf-panel: var(--ob-surface, #ffffff);
  --bdf-ink: var(--ob-text, #1f2524);
  --bdf-muted: var(--ob-text-subtle, #616c6b);
  --bdf-line: var(--ob-border, #dfe4e2);
  --bdf-well: var(--ob-hover, #eef1f0);
  --bdf-shadow: -8px 0 32px rgba(14, 24, 22, 0.16);
  position: fixed;
  inset: 0;
  z-index: 1600;
  display: flex;
  justify-content: flex-end;
  color: var(--bdf-ink);
  font-family: var(--ob-font-ui);
}

.bdf-layer.is-dark,
:global(html.dark) .bdf-layer,
:global(html[data-theme="dark"]) .bdf-layer {
  --bdf-panel: var(--ob-surface, #202020);
  --bdf-ink: var(--ob-text, #dedee3);
  --bdf-muted: var(--ob-text-subtle, #a3a3ad);
  --bdf-line: var(--ob-border, rgba(255, 255, 255, 0.09));
  --bdf-well: var(--ob-hover, rgba(255, 255, 255, 0.06));
  --bdf-shadow: -10px 0 36px rgba(0, 0, 0, 0.45);
}

.bdf-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(12, 18, 17, 0.34);
  transition: opacity 0.18s ease;
}

.bdf-drawer {
  position: relative;
  z-index: 1;
  width: min(660px, 92vw);
  height: 100%;
  background: var(--bdf-panel);
  border-left: 1px solid var(--bdf-line);
  box-shadow: var(--bdf-shadow);
  display: flex;
  flex-direction: column;
  min-height: 0;
  transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1);
}

.bdf-drawer.is-dragging {
  transition: none;
}

.bdf-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px 10px 18px;
  border-bottom: 1px solid var(--bdf-line);
  user-select: none;
}

.bdf-title-row {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.bdf-title {
  margin: 0;
  font-size: var(--ob-size-nav);
  font-weight: 600;
  line-height: 1.3;
}

.bdf-sub {
  font-size: var(--ob-size-caption);
  color: var(--bdf-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bdf-close {
  width: 34px;
  height: 34px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
}

.bdf-close:hover {
  background: var(--bdf-well);
}

.bdf-close svg {
  width: 18px;
  height: 18px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.bdf-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 12px 16px calc(16px + env(safe-area-inset-bottom, 0px));
  overscroll-behavior: contain;
}

.bdf-layer.is-phone {
  align-items: flex-end;
  justify-content: stretch;
}

.bdf-layer.is-phone .bdf-drawer {
  width: 100%;
  height: min(84dvh, 720px);
  border-left: 0;
  border-top: 1px solid var(--bdf-line);
  border-radius: 16px 16px 0 0;
  box-shadow: 0 -10px 32px rgba(0, 0, 0, 0.24);
}

.bdf-layer.is-phone .bdf-head {
  position: relative;
  padding-top: 20px;
  touch-action: none;
}

.bdf-grab {
  position: absolute;
  top: 7px;
  left: 50%;
  transform: translateX(-50%);
  width: 38px;
  height: 4px;
  border-radius: 2px;
  background: var(--bdf-line);
}

.bdf-layer.is-phone .bdf-body {
  padding: 10px 12px calc(16px + env(safe-area-inset-bottom, 0px));
}
</style>
