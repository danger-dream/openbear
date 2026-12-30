<script setup>
import {computed, defineAsyncComponent, nextTick, onBeforeUnmount, onErrorCaptured, onMounted, ref, shallowRef, watch} from 'vue';
import {ArrowUpRight, ChevronDown, Ellipsis, Maximize, PanelTop, Pencil, Share2, Star, X} from '@lucide/vue';
import {request} from '../api.js';
import AppMenu from './AppMenu.vue';
import {usePullDown} from './usePullDown.js';
import {useAppDocument} from './useAppDocument.js';
import {useAppOperations} from './useAppOperations.js';

const AppContent = defineAsyncComponent(() => import('../render/AppContent.vue'));
const props = defineProps({app: Object, host: Object, mode: String, persistent: Boolean, pinned: Boolean, canSplit: Boolean, separate: Boolean});
const emit = defineEmits(['close', 'expand', 'center', 'mark', 'ask', 'remove']);
const {app} = props;
const {current, stages, doc, attempted, loading, error, select, state, ready, fail, writable, retry, discard} = useAppDocument(app, () => emit('remove'));
const {running, call, task} = useAppOperations(app, writable, current);
const conflicts = computed(() => [...app.drafts].filter(([, draft]) => draft.warning));
const discarding = shallowRef(null);
function downloadDraft(version, draft) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([JSON.stringify(draft.value, null, 2)], {type: 'application/json'}));
  link.download = `第${version}版-本地输入.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
const {style, mask, grip, dismiss, reset} = usePullDown(() => emit('close'));
const inline = computed(() => props.mode === 'inline');
const standalone = computed(() => props.mode === 'window');
const full = computed(() => props.mode === 'full' || standalone.value);
watch(() => doc.value?.title, title => { if (standalone.value && title) document.title = title; }, {immediate: true});
const inlinePage = computed(() => inline.value && doc.value?.view === 'html');
const old = computed(() => doc.value && doc.value.version < app.latest);
const source = computed(() => doc.value || attempted.value || app.inline?.display);
const summary = computed(() => source.value?.summary || '');
const stamp = computed(() => doc.value?.updatedAt ? new Date(doc.value.updatedAt).toLocaleString('zh-CN',
  {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'}) : '');
const more = ref(null), body = ref(null), picture = ref(null);
const menu = ref(''), folded = ref(false), compact = ref(false), roomy = ref(false);
const sheet = computed(() => !!doc.value?.fields?.columns);
const viewportPage = computed(() => doc.value?.view === 'html' &&
  /^\s*<meta name="openbear-layout" content="fill"\s*\/?>/i.test(doc.value.html));
const fill = computed(() => full.value ? doc.value?.view === 'html' : !inline.value && viewportPage.value);
const choice = computed(() => {
  const selection = !folded.value && current.value?.doc.trusted && current.value.selection;
  if (!selection) return null;
  // A calculator reports its present inputs; nothing was picked there.
  return {label: selection.label, name: selection.values && !selection.indices?.length ? '当前' : '已选'};
});
const mount = document.createElement('div');
let observer, measureFrame, engaged;
watch([inline, () => props.host, () => doc.value?.view], ([inChat, host, view], _, cleanup) => {
  const scroll = inChat && view === 'html' && host?.closest('.console-scroll');
  if (!scroll || typeof ResizeObserver === 'undefined') return;
  // The content box excludes the overlaid header and follows composer growth.
  const bounds = new ResizeObserver(([entry]) => {
    if (entry.contentRect.height) mount.style.setProperty('--ia-chat-height', `${entry.contentRect.height}px`);
  });
  bounds.observe(scroll);
  cleanup(() => {
    bounds.disconnect();
    mount.style.removeProperty('--ia-chat-height');
  });
}, {immediate: true, flush: 'post'});
function keepInline() {
  if (inline.value && !compact.value && current.value?.doc.fields?.columns) engaged = current.value;
}

// A Vue teleport alone reparents an iframe via insertBefore, causing a
// navigation. Keep its teleport target stable and move it atomically instead.
function attach(host) {
  if (!host || host === mount.parentElement) return;
  if (mount.isConnected && host.isConnected && host.moveBefore) host.moveBefore(mount, null);
  else {
    const moved = !!mount.parentElement;
    host.append(mount);
    if (moved && doc.value?.view === 'html') retry();
  }
}
function measure() {
  if (measureFrame) return;
  measureFrame = requestAnimationFrame(() => {
    measureFrame = 0;
    // The extra 16px on either side belong to the page, not the toolbar.
    if (picture.value?.clientWidth) roomy.value = picture.value.clientWidth > (standalone.value ? 740 : inlinePage.value ? 592 : 560);
    if (!picture.value || !inline.value || folded.value || !current.value) return;
    // Expanding a row or focusing the filter may change both content and
    // keyboard height. Never replace an active table with its launcher.
    if (engaged === current.value) return;
    const phone = window.matchMedia?.('(max-width: 760px)').matches;
    const height = window.visualViewport?.height || window.innerHeight;
    const page = doc.value.view === 'html';
    const tall = picture.value.scrollHeight > height * (page ? .78 : .62);
    const complex = !sheet.value && (page || ['relation','compare'].includes(doc.value.view) || doc.value.data?.length > 7);
    compact.value = phone && (picture.value.scrollWidth > picture.value.clientWidth + 2 || (tall && complex));
  });
}
function expand(maximize) {
  folded.value = false;
  emit('expand', maximize);
}
function ask(stage, {selection, text = '', mode = 'fill'} = {}) {
  if (stage !== current.value || !stage.doc.trusted || loading.value || (stage.readonly && !selection)) return;
  emit('ask', {doc: stage.doc, selection, text, mode});
}
async function edit(fit, repair = false) {
  if (fit && folded.value) {
    folded.value = false;
    await nextTick();
  }
  if (!body.value) return;
  const target = repair && attempted.value ? attempted.value : source.value;
  if (!target) return;
  const {clientWidth, clientHeight, scrollWidth, scrollHeight} = body.value;
  const size = clientWidth && clientHeight
    ? `（${clientWidth} × ${clientHeight} 像素，${scrollWidth > clientWidth ? '存在横向溢出' : '无横向溢出'}${scrollHeight > clientHeight ? '，需纵向滚动' : ''}）` : '';
  const text = repair ? `请修复这个应用的显示问题${size}，保留原有数据和功能。`
    : fit ? `请适配当前视图${size}，保留原有功能、数据和选区。` : '请在这个应用上修改：';
  emit('ask', {doc: target, selection: target === current.value?.doc ? current.value.selection : null, text, mode: 'fill', edit: true});
}
function clearRow() {
  picture.value?.querySelector('.ia-stage:not(.preparing) .chart-host')?.dispatchEvent(new CustomEvent('ia-clear'));
}
function savePosition() {
  if (!inline.value && body.value) app.scrollTop = body.value.scrollTop;
}
function restorePosition() {
  if (!inline.value && body.value) body.value.scrollTop = app.scrollTop;
  measure();
}
onMounted(() => {
  attach(props.host);
  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(measure);
    observer.observe(picture.value);
  }
  window.addEventListener('resize', measure);
});
watch(() => props.host, attach, {flush: 'post'});
watch(() => app.inline?.display.displayId, (id, previous) => {
  if (inline.value && id && previous) folded.value = false;
});
watch(() => props.mode, () => {
  reset();
  menu.value = '';
  folded.value = false;
  nextTick(restorePosition);
});
// Count a successful interactive open once, never an inline render, a
// document refresh or a change between split and full screen.
let recorded = false;
watch([inline, current, loading], ([isInline, stage, busy]) => {
  if (isInline) recorded = false;
  else if (!recorded && stage && !busy && !error.value) {
    recorded = true;
    const {appId} = app;
    request('opened', {appId}).then(({lastOpenedAt}) => {
      window.dispatchEvent(new CustomEvent('openbear:app-opened', {detail: {appId, lastOpenedAt}}));
    }).catch(() => { /* A history write must not block viewing. */ });
  }
});
watch(current, restorePosition, {flush: 'post'});
onErrorCaptured(() => { fail(null, '页面显示出错。'); return false; });
onBeforeUnmount(() => {
  savePosition();
  observer?.disconnect();
  if (measureFrame) cancelAnimationFrame(measureFrame);
  window.removeEventListener('resize', measure);
  mount.remove();
});
</script>

<template>
  <Teleport :to="mount">
    <div v-if="full && !standalone" class="ia-mask" :style="mask"></div>
    <article class="ia-frame" :class="[mode, {folded, compact: compact && inline, sheet, fill, 'viewport-page': viewportPage, choosing: choice}]" :style="full && !standalone ? style : undefined">
      <header class="ia-bar" v-on="full && !standalone ? grip : {}">
        <div class="ia-id">
          <strong :title="app.title">{{ doc?.title || app.title || '内应用' }}</strong>
          <button v-if="doc && (doc.version > 1 || old)" type="button" class="ia-meta" aria-label="历史版本" @click="menu = 'history'">
            第 {{ doc.version }} 版<ChevronDown :size="13"/>
          </button>
        </div>
        <button v-if="inline && folded" type="button" aria-label="展开" title="展开" @click="folded = false"><ChevronDown :size="18"/>展开</button>
        <template v-if="doc && roomy && !folded">
          <button type="button" class="ia-text" title="在聊天里告诉 AI 要改什么" @click="edit(false)"><Pencil :size="15"/>修改</button>
          <button type="button" class="ia-text" title="设置分享范围" @click="emit('center', 'share')"><Share2 :size="15"/>分享</button>
          <button type="button" class="ia-text" :aria-pressed="app.starred" :disabled="app.busy" @click="emit('mark', false)"><Star :size="15" :fill="app.starred ? 'currentColor' : 'none'"/>{{ app.starred ? '已收藏' : '收藏' }}</button>
        </template>
        <button v-if="inline && separate" type="button" data-maximize aria-label="独立打开" title="在独立窗口打开" @click="expand(true)"><PanelTop :size="16"/><span v-if="roomy && !folded">独立打开</span></button>
        <button v-else-if="!full" type="button" data-maximize aria-label="最大化" title="全屏" @click="expand(true)"><Maximize :size="16"/><span v-if="roomy && !folded">全屏</span></button>
        <button ref="more" type="button" aria-label="更多操作" title="更多操作" aria-haspopup="dialog" :aria-expanded="!!menu" @click="menu = 'menu'"><Ellipsis :size="18"/></button>
        <button v-if="!inline && !standalone" type="button" class="ia-close" :aria-label="full ? '关闭全屏' : '关闭右栏'" title="返回聊天，保留应用" @click="dismiss">
          <X :size="17"/>关闭
        </button>
      </header>
      <div v-if="folded && (stamp || app.task)" class="ia-folded">{{ [stamp, app.task].filter(Boolean).join(' · ') }}</div>
      <div ref="body" v-show="!folded" class="ia-body" @scroll.passive="savePosition">
        <div class="ia-main" :class="{'inline-page': inlinePage}">
          <div v-if="old" class="ia-status">
            <span>第 {{ doc.version }} 版 · 只读，已有更新</span>
            <button type="button" @click="app.target = {}">打开当前版</button>
            <button v-if="!loading && !error" type="button" @click="menu = 'restore'">恢复此版</button>
          </div>
          <div v-if="loading" class="ia-status" role="status">{{ current ? '正在更新…' : '正在打开…' }}</div>
          <div v-if="error" role="alert" class="ia-error">
            <b>{{ current ? '更新未能显示，已保留原视图。' : '图表没有打开，以下是已核实的结果。' }}</b>
            <div>{{ error }}</div>
          </div>
          <p v-if="summary && (!inline || summary !== app.inline?.caption) && (!current || (inline && compact) || error)" class="ia-summary">{{ summary }}</p>
          <div v-if="error" class="ia-status">
            <button type="button" @click="retry">重试显示</button>
            <button v-if="source" type="button" @click="edit(false, true)">让 AI 修复</button>
            <button type="button" @click="emit('center', 'resources')">检查授权</button>
          </div>
          <div v-if="app.notice" class="ia-status" role="status">
            <span>{{ app.notice }}</span><button type="button" @click="emit('center', 'resources')">资源与授权</button>
          </div>
          <div v-if="running || app.task || app.runNotice" class="ia-status" role="status">
            <span v-if="app.runNotice">{{ app.runNotice }}</span>
            <button type="button" @click="emit('center', 'runtime')">{{ running ? '正在请求… · ' : app.task ? `${app.task} · ` : '' }}运行记录</button>
          </div>
          <div ref="picture" class="ia-picture" :inert="inline && compact" @pointerdown.capture="keepInline" @focusin="keepInline">
            <div v-for="stage in stages" :key="stage.id" class="ia-stage" :class="{preparing: stage !== current}" :inert="stage !== current">
              <AppContent :doc="stage.doc" :state="stage.state" :readonly="stage.readonly"
                @ready="ready(stage)" @error="fail(stage, $event)" @ask="ask(stage, $event)" @select="select(stage, $event)"
                @state="(...args) => state(stage, ...args)" @call="call(stage, $event)" @task="task(stage, $event)"/>
            </div>
          </div>
          <button v-if="compact && inline && current" type="button" class="ia-expand" @click="expand(true)"><span>{{ separate ? '独立打开' : '全屏打开操作' }}<ArrowUpRight v-if="separate" :size="15"/><Maximize v-else :size="15"/></span></button>
        </div>
      </div>
      <div v-if="current?.warning || conflicts.length" class="ia-drafts" role="alert">
        <div v-if="current?.warning" class="ia-status">{{ current.warning }}</div>
        <div v-for="[version, draft] in conflicts" :key="version" class="ia-status">
          <span>第 {{ version }} 版 · {{ draft.warning }}</span>
          <button type="button" @click="downloadDraft(version, draft)">下载本地输入</button>
          <template v-if="version === current?.doc.version && !current.readonly && draft.conflict">
            <button v-if="discarding !== draft.value" type="button" @click="discarding = draft.value">使用已保存内容</button>
            <template v-else>
              <button type="button" :disabled="loading" @click="discarding = null; discard()">确认放弃本地输入</button>
              <button type="button" @click="discarding = null">取消</button>
            </template>
          </template>
        </div>
      </div>
      <div v-if="choice" class="ia-choice">
        <span>{{ choice.name }} <b>{{ choice.label }}</b></span>
        <button v-if="current.doc.view !== 'html'" class="ia-clear" type="button" aria-label="取消选择" title="取消选择" @click="clearRow"><X :size="15"/></button>
        <button type="button" class="ia-send" :disabled="loading" @click="ask(current, {selection: current.selection})">带入聊天<ArrowUpRight :size="15"/></button>
      </div>
      <AppMenu v-if="menu" :initial="menu" :anchor="more" :app="app" :doc="source"
        :persistent="persistent" :pinned="pinned" :brief="!roomy" :foldable="inline && !folded" :can-split="inline && canSplit"
        @pin="emit('mark', true)" @star="emit('mark', false)" @fold="folded = true" @split="expand(false)" @close="menu = ''" @center="emit('center', $event)" @edit="edit"/>
    </article>
  </Teleport>
</template>

<style scoped>
.ia-frame { position: relative; container: ia / inline-size; min-width: 0; background: var(--ob-chat-panel); color: var(--ob-chat-text); font-size: 14px; line-height: 1.55; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.ia-frame.inline { display: block; border-radius: 14px; border: 1px solid var(--ob-chat-line); overflow: clip; }
.ia-frame:not(.inline), .ia-mask { position: absolute; inset: 0; display: flex; flex-direction: column; min-height: 0; }
.ia-frame.window, .ia-frame.full { --ia-page-size: 24; --ia-sheet-height: calc(100dvh - 160px - var(--ia-choice-height, 0px)); }
.ia-frame.split { --ia-sheet-height: calc(100dvh - 290px); border-left: 1px solid var(--ob-chat-border); }
.ia-frame.choosing { --ia-choice-height: 52px; }
.ia-mask { background: var(--ob-mask); }

.ia-bar, .ia-choice, .ia-status, .ia-id { display: flex; align-items: center; gap: 6px; }
.ia-bar { flex: none; min-height: 46px; padding: 6px 8px 6px 16px; gap: 2px; border-bottom: 1px solid var(--ob-chat-line); }
.inline .ia-bar { background: var(--ob-chat-sidebar); }
@media (prefers-reduced-motion: no-preference) {
  .ia-bar button, .ia-choice button { transition: background-color .14s, color .14s; }
}
.folded .ia-bar { border-bottom: 0; }
.ia-id { min-width: 0; flex: 1; gap: 6px; }
.ia-id strong { min-width: 0; color: var(--ob-text-strong); font-weight: 600; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ia-frame button { display: inline-flex; align-items: center; justify-content: center; gap: 5px; flex: none; cursor: pointer; padding: 5px 9px; min-height: 32px; min-width: 32px; border: 0; border-radius: 8px; background: transparent; color: inherit; font-size: 13px; white-space: nowrap; }
.ia-frame button:disabled { opacity: .55; cursor: wait; }
.ia-frame button:focus-visible { outline: 2px solid var(--ob-chat-subtle); outline-offset: -2px; }
.ia-frame svg { stroke-width: 1.7; flex: none; }
.ia-bar > button:not(.ia-close) { color: var(--ob-chat-subtle); }
.ia-bar > button:is(:hover,:focus-visible,[aria-expanded=true],[aria-pressed=true]) { color: var(--ob-chat-text); }
.ia-frame button.ia-meta { padding-inline: 5px; color: var(--ob-chat-subtle); font-size: 12px; }
.ia-frame button.ia-close, .ia-status button { background: var(--ob-chat-bubble); color: var(--ob-chat-text); }
@media (hover: hover) { .ia-frame button:hover { background: var(--ob-chat-hover); } }

.ia-body { position: relative; }
.ia-frame:not(.inline) .ia-body { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; }
.ia-main { position: relative; max-width: 1100px; margin: auto; padding: 14px 16px; }
.ia-frame:not(.inline) .ia-main { padding: 18px 20px 24px; }
.ia-frame.sheet .ia-main, .ia-main.inline-page { max-width: none; padding: 0; }
.ia-main.inline-page { --ia-confirm-inset: 16px; }
.ia-folded { color: var(--ob-chat-subtle); padding: 0 16px 10px; margin-top: -4px; font-size: 13px; }
.ia-status { color: var(--ob-chat-subtle); font-size: 13px; flex-wrap: wrap; padding-block: 4px; }
.ia-drafts { flex: none; padding: 4px 12px; background: var(--ob-warning-soft); max-height: 34dvh; overflow: auto; }
.ia-drafts .ia-status { color: var(--ob-warning); font-size: var(--ob-size-control); line-height: var(--ob-line-control); }
.ia-summary, .ia-error { margin: 0 0 9px; }
.ia-error { color: var(--ob-warning); font-size: 13px; }
.sheet .ia-main > :is(.ia-status,.ia-error,.ia-summary),
.ia-main.inline-page > :is(.ia-status,.ia-error,.ia-summary) { margin: 0; padding: 8px var(--ia-confirm-inset, 16px); }

.ia-choice { flex: none; gap: 4px; min-height: 48px; padding: 7px 10px 7px 16px; border-top: 1px solid var(--ob-chat-line); background: var(--ob-chat-hover); color: var(--ob-chat-subtle); font-size: 13px; }
.ia-choice span { min-width: 0; overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.ia-choice b { color: var(--ob-chat-text); font-weight: 600; }
.ia-frame .ia-choice .ia-clear { min-width: 30px; min-height: 30px; padding: 5px; color: var(--ob-chat-subtle); }
.ia-frame .ia-choice .ia-send { margin-left: auto; padding-inline: 13px 11px; background: var(--ob-chat-button); color: var(--ob-chat-button-text); }
.ia-frame .ia-choice .ia-send:hover { opacity: .9; }
.ia-frame:not(.inline) .ia-choice { padding-bottom: calc(7px + env(safe-area-inset-bottom)); }

.ia-picture { position: relative; min-width: 0; }
.ia-stage { min-width: 0; max-width: 100%; }
/* Sandboxed frames depend on a first RAF. Clipping them to zero prevents
   that frame in Chromium, so only hide paint during startup. */
.ia-stage.preparing { position: absolute; inset: 0 0 auto; opacity: 0; pointer-events: none; }
/* Too tall to use inside a phone conversation: show its beginning, not a blank. */
.compact .ia-picture { max-height: 44vh; overflow: hidden; pointer-events: none; mask-image: linear-gradient(#000 60%, transparent); }
.ia-frame .ia-expand { position: absolute; inset: 0; width: 100%; align-items: flex-end; padding-bottom: 16px; border-radius: 0; background: none; }
.ia-expand span { display: inline-flex; align-items: center; gap: 7px; padding: 9px 16px; border-radius: 10px; background: var(--ob-chat-button); color: var(--ob-chat-button-text); }

@container ia (max-width: 540px) {
  .ia-bar { padding: 5px 4px 5px 12px; }
  .ia-main { padding: 12px; }
  .ia-main.inline-page { --ia-confirm-inset: 12px; }
  .ia-choice { padding-inline: 12px 8px; }
  .ia-folded { padding-inline: 12px; }
}
@container ia (max-width: 445px) {
  .ia-id { flex-direction: column; align-items: flex-start; gap: 0; }
  .ia-id strong { max-width: 100%; }
  .ia-frame button.ia-meta { min-height: 20px; padding: 0; }
}
@container ia (max-width: 325px) {
  .ia-frame button.ia-meta { display: none; }
  .ia-bar { gap: 0; }
}
@media (max-width: 760px) {
  .ia-frame.full { padding-top: env(safe-area-inset-top); --ia-sheet-height: calc(100dvh - 292px - var(--ia-choice-height, 0px)); }
  .ia-frame:not(.inline) .ia-main { padding: 14px 12px 20px; }
  .ia-frame.sheet:not(.inline) .ia-main { padding: 0; }
  .ia-frame.full .ia-bar { position: relative; padding-top: 13px; touch-action: none; }
  .ia-frame.full .ia-bar::before { content: ''; position: absolute; height: 3px; width: 36px; top: 6px; left: calc(50% - 18px); border-radius: 2px; background: var(--ob-chat-border); }
  .ia-frame button { min-width: 38px; min-height: 40px; }
  .ia-frame button.ia-meta { min-height: 23px; }
  .ia-bar .ia-id strong { white-space: normal; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-height: 1.35; }
}
@media (min-width: 761px) {
  .ia-frame.inline {
    --ia-preview-height: max(150px, calc(var(--ia-chat-height, 100dvh) * .8 - 76px - var(--ia-choice-height, 0px)));
  }
  .ia-frame.inline :deep(iframe) { max-height: var(--ia-preview-height); }
  .ia-frame.inline.viewport-page :deep(iframe) { min-height: var(--ia-preview-height); }
}
/* Fullscreen HTML owns the viewport. Split panes keep the opt-in layout. */
.ia-frame.fill:not(.inline) .ia-main { --ia-confirm-inset: 16px; --ia-confirm-bottom: max(12px, env(safe-area-inset-bottom)); height: 100%; max-width: none; padding: 0; }
.fill .ia-main, .fill .ia-picture, .fill .ia-stage, .fill :deep(.app-content) { display: flex; flex-direction: column; min-height: 0; }
.fill .ia-picture, .fill .ia-stage, .fill :deep(.app-content), .fill :deep(iframe) { flex: 1 1 0; min-height: 0; max-height: none; }
.fill .ia-stage.preparing { bottom: 0; min-height: 1px; }
.fill .ia-main > :is(.ia-status,.ia-error,.ia-summary) { flex: none; padding: 8px 16px; }
@media (max-height: 450px) {
  .ia-frame.window, .ia-frame.full { --ia-sheet-height: none; }
}
</style>
