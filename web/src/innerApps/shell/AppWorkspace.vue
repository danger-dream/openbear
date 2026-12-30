<script setup>
import {computed, nextTick, onBeforeUnmount, onMounted, ref, shallowReactive, shallowRef, watch} from 'vue';
import {request} from '../api.js';
import {userStorage} from '../../sessionBoundary.js';
import {panelWidth} from './answer.js';
import AppFrame from './AppFrame.vue';
import {hasAppWindows, notifyAppWindow, openAppWindow} from './appWindow.js';

const props = defineProps({conversationUuid: {type: String, required: true}, pinnedApps: Array, library: Boolean, standalone: Boolean});
const separate = !props.standalone && hasAppWindows();
const emit = defineEmits(['reflow', 'ask']);
const pane = ref(null), available = ref(0), preferred = ref(null);
const width = computed(() => panelWidth(available.value, preferred.value));
const active = shallowRef(null), full = ref(false);
const splitWidth = computed(() => active.value && !full.value ? width.value : 0);
let fromSplit = false, observer, reflowFrame, disposed = false, listSeq = 0;
const records = shallowReactive(new Map()), pinned = ref([]), recent = ref([]);
let index = new Map();
const frames = computed(() => [...records.values()].filter(app => !app.deleted && (app === active.value || app.inline)));
const dock = computed(() => {
  const ids = [...new Set([...recent.value.filter(id => pinned.value.includes(id)), ...pinned.value])];
  return ids.map(id => records.get(id) || index.get(id)).filter(item => item && !item.deleted);
});
const persistent = computed(() => Boolean(props.conversationUuid && !props.conversationUuid.startsWith('local:')));

// No library request on legacy conversations without displays. The marker
// carries no document data; the server always determines the actual pins.
const pinHint = computed(() => `openbear.innerApps.pinned.${props.conversationUuid}`);
function rememberPins() {
  if (!persistent.value) return;
  try {
    const storage = userStorage(window.localStorage);
    if (pinned.value.length) storage.setItem(pinHint.value, '1');
    else storage.removeItem(pinHint.value);
  } catch { /* Storage may be unavailable. */ }
}
// undefined: state still loading. null: older server without a pins field.
// A supplied list (including []) is authoritative on a fresh browser, with
// no document fetch and no automatic opening of a pinned application.
watch(() => props.pinnedApps, rows => {
  if (!persistent.value || rows === undefined) return;
  if (!Array.isArray(rows)) {
    try {
      if (!listSeq && userStorage(window.localStorage).getItem(pinHint.value)) refresh();
    } catch { /* Registering a display also checks older servers. */ }
    return;
  }
  index = new Map(rows.filter(row => row?.appId).map(row => [row.appId, row]));
  pinned.value = [...index.keys()];
  for (const meta of index.values()) {
    const app = records.get(meta.appId);
    if (app && meta.version > app.latest) updateVersion(app, meta);
  }
}, {immediate: true});
watch(() => props.conversationUuid, () => {
  listSeq++;
  pinned.value = [];
  index = new Map();
  if (persistent.value) refresh();
});
function reflow() {
  if (reflowFrame || disposed) return;
  reflowFrame = requestAnimationFrame(() => { reflowFrame = 0; emit('reflow'); });
}
function record(appId) {
  if (!listSeq && persistent.value && !Array.isArray(props.pinnedApps)) refresh();
  if (!records.has(appId)) {
    const meta = index.get(appId);
    records.set(appId, shallowReactive({
      appId, title: meta?.title, latest: meta?.latest || meta?.version || 0, starred: Boolean(meta?.starred),
      anchors: new Set(), inline: null, target: {}, deleted: false, busy: false, notice: '',
      viewState: null, selection: null, scrollTop: 0, task: '',
      onSaved: separate ? (version, stateRevision) => notifyAppWindow(appId, {type:'saved', version, stateRevision}) : null,
    }));
  }
  return records.get(appId);
}
function updateVersion(app, display) {
  app.latest = display.version;
  app.title = display.title;
  if (!app.target.version || app.target.version === app.loadedVersion) app.target = {};
}
// History can be prepended or remounted out of order. For repeated opens of
// one version the last message in the conversation wins, not the last callback.
function latestAnchor(app) {
  let latest = null;
  for (const item of app.anchors) {
    if (!latest || item.display.version > latest.display.version ||
        (item.display.version === latest.display.version &&
         (latest.element.compareDocumentPosition(item.element) & Node.DOCUMENT_POSITION_FOLLOWING))) latest = item;
  }
  return latest;
}
// The timeline owns only lightweight anchors. Reprojecting a turn must not
// tear down the document while its replacement anchor is being registered.
function register(display, element, caption) {
  const app = record(display.appId);
  const anchor = {display, element, caption, visible: false};
  app.anchors.add(anchor);
  if (display.version > app.latest) updateVersion(app, display);
  app.title ||= display.title;
  // Once mounted, move the single live frame with the new answer even if
  // the old card has pushed that answer outside the lazy-load margin.
  if (app.inline) app.inline = latestAnchor(app);
  function reveal() {
    anchor.visible = true;
    if (!app.inline && latestAnchor(app) === anchor) app.inline = anchor;
  }
  function release() {
    app.anchors.delete(anchor);
    if (app.inline !== anchor) return;
    nextTick(() => {
      if (app.inline !== anchor || disposed) return;
      const latest = latestAnchor(app);
      app.inline = latest?.visible ? latest : null;
    });
  }
  return {app, anchor, reveal, release};
}
let returnToCard = false;
function close(restoreFocus = true) {
  if (!active.value) return;
  const app = active.value;
  active.value = null;
  full.value = false;
  fromSplit = false;
  if (app.target.version) app.target = {};
  if (restoreFocus && returnToCard) nextTick(() => {
    if (!active.value) app.inline?.element.querySelector('[data-maximize]')?.focus({preventScroll:true});
  });
  returnToCard = false;
  reflow();
}
function expand(app, maximize = false) {
  if (active.value && active.value !== app) close(false);
  if (!active.value) returnToCard = !!(maximize && app.inline);
  fromSplit = !!(maximize && splitWidth.value);
  full.value = maximize || !width.value;
  active.value = app;
  recent.value = [app.appId, ...recent.value.filter(id => id !== app.appId)];
  nextTick(() => pane.value?.querySelector('.ia-close')?.focus({preventScroll: true}));
  reflow();
}
function launch(app, maximize, target = app.target) {
  if (!separate) return expand(app, maximize);
  app.flush?.();
  const pending = openAppWindow({appId:app.appId, version:target.version, snapshot:target.snapshot}, props.conversationUuid);
  Promise.resolve(pending).then(opened => {
    if (disposed || app.deleted) return;
    if (opened) recent.value = [app.appId, ...recent.value.filter(id => id !== app.appId)];
    else {
      app.target = target;
      expand(app, true);
    }
  });
}
function open({appId, version, snapshot, inPage} = {}) {
  if (typeof appId !== 'string' || !appId || (version != null && (!Number.isSafeInteger(version) || version < 1))) return;
  const app = record(appId);
  app.deleted = false;
  if (separate && !inPage) return launch(app, true, {version, snapshot, check: !version});
  if (version || app.target.version) app.target = {version, snapshot};
  else if (active.value !== app || props.standalone) app.target = {check: true};
  expand(app, props.library || props.standalone || inPage);
}
function openEvent({detail}) {
  if (detail?.conversationUuid && detail.conversationUuid !== props.conversationUuid) return;
  open(detail);
}
function savedElsewhere({detail}) {
  records.get(detail?.appId)?.savedElsewhere?.(detail);
}
function returnToOrigin({detail}) {
  if (detail?.fromInnerApp && detail.conversationUuid === props.conversationUuid) close(false);
}
function toggle(app) {
  if (active.value?.appId === app.appId) close();
  else open({appId: app.appId});
}
function center(appId, section) {
  window.dispatchEvent(new CustomEvent('openbear:apps-center', {detail: {appId, section, conversationUuid: props.conversationUuid}}));
}
function ask(detail) {
  if (props.library || props.standalone) return emit('ask', detail);
  if (full.value) close(false);
  window.dispatchEvent(new CustomEvent('openbear:app-ask', {detail: {...detail, conversationUuid: props.conversationUuid}}));
}
function remove(app) {
  app.deleted = true;
  app.viewState = app.selection = null;
  app.drafts?.clear();
  if (active.value === app) {
    if (props.standalone) window.close();
    else close();
  }
}
async function refresh(event) {
  if (!persistent.value && !event) return;
  const seq = ++listSeq;
  try {
    const data = await request('list', props.library || !persistent.value ? {} : {conversationUuid: props.conversationUuid});
    if (seq !== listSeq || disposed || !Array.isArray(data.apps)) return;
    index = new Map(data.apps.map(doc => [doc.appId, doc]));
    pinned.value = (data.pinned || []).filter(id => index.has(id));
    rememberPins();
    for (const app of records.values()) {
      const meta = index.get(app.appId);
      if (!meta) {
        if (event && (!event.detail?.appId || event.detail.appId === app.appId)) remove(app);
        continue;
      }
      app.title = meta.title;
      app.starred = Boolean(meta.starred);
      app.latest = Math.max(meta.latest || meta.version, app.latest);
      if (app.deleted || (event && (!event.detail?.appId || event.detail.appId === app.appId))) {
        app.deleted = false;
        if (event?.detail?.starred === undefined) app.target = {...app.target, check: true};
      }
    }
  } catch { /* A missing apps endpoint must never block or disturb ordinary chat. */ }
}
async function mark(app, pin) {
  if (app.busy || (pin && !persistent.value)) return;
  app.busy = true;
  const {appId} = app;
  const owner = props.conversationUuid;
  const value = pin ? !pinned.value.includes(appId) : !app.starred;
  try {
    if (pin) await request('pin', {conversationUuid: props.conversationUuid, appId, pinned: value});
    else await request('mark', {appId, starred: value});
    if (disposed || (pin && owner !== props.conversationUuid)) return;
    if (pin) {
      pinned.value = pinned.value.filter(id => id !== appId);
      if (value) pinned.value.unshift(appId);
      rememberPins();
      if (props.standalone) window.dispatchEvent(new CustomEvent('openbear:apps-changed', {detail: {appId, pinned: value}}));
    } else {
      app.starred = value;
      window.dispatchEvent(new CustomEvent('openbear:apps-changed', {detail: {appId, starred: value}}));
    }
    app.notice = '';
  } catch (e) { app.notice = e.message; }
  finally { app.busy = false; }
}

function resize() {
  available.value = pane.value?.parentElement?.clientWidth || 0;
  if (!width.value && active.value) full.value = true;
}
function drag(event) {
  if (event.currentTarget.hasPointerCapture(event.pointerId)) {
    preferred.value = panelWidth(available.value, pane.value.parentElement.getBoundingClientRect().right - event.clientX);
  }
}
function escape(event) {
  if (props.standalone || !active.value || event.key !== 'Escape' || event.isComposing || event.defaultPrevented ||
      [...document.querySelectorAll('.ia-sheet, [aria-modal="true"]:not(.ia-pane)')].some(el => el.getClientRects().length)) return;
  event.preventDefault();
  if (full.value && fromSplit && width.value && !props.library) full.value = false;
  else close();
}
onMounted(() => {
  resize();
  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(resize);
    observer.observe(pane.value.parentElement);
  }
  window.addEventListener('openbear:app-open', openEvent);
  if (separate) window.addEventListener('openbear:app-saved', savedElsewhere);
  window.addEventListener('openbear:open-conversation', returnToOrigin);
  window.addEventListener('openbear:apps-changed', refresh);
  window.addEventListener('keydown', escape);
});
onBeforeUnmount(() => {
  disposed = true;
  observer?.disconnect();
  if (reflowFrame) cancelAnimationFrame(reflowFrame);
  window.removeEventListener('openbear:app-open', openEvent);
  window.removeEventListener('openbear:app-saved', savedElsewhere);
  window.removeEventListener('openbear:open-conversation', returnToOrigin);
  window.removeEventListener('openbear:apps-changed', refresh);
  window.removeEventListener('keydown', escape);
});
defineExpose({available, register, reflow, open, toggle, center, active, full, splitWidth, dock, conversationUuid: props.conversationUuid});
</script>

<template>
  <aside ref="pane" v-show="active" class="ia-pane" :class="{full, split: splitWidth}" :style="{width: splitWidth ? `${splitWidth}px` : undefined}"
    :aria-label="standalone ? '内应用' : full ? '内应用全屏' : '内应用右栏'" :role="standalone ? 'main' : full ? 'dialog' : 'complementary'" :aria-modal="(full && !standalone) || undefined">
    <div v-if="splitWidth" class="ia-divider" role="separator" aria-orientation="vertical" tabindex="0"
      aria-label="调整右栏宽度" title="拖动调整宽度，双击恢复默认" aria-valuemin="380" :aria-valuenow="width"
      :aria-valuemax="Math.min(520, available - 540)"
      @pointerdown="e => { if (e.button === 0) { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); } }"
      @pointermove="drag" @dblclick="preferred = null"
      @keydown.left.prevent="preferred = panelWidth(available, width + 16)"
      @keydown.right.prevent="preferred = panelWidth(available, width - 16)"/>
  </aside>
  <AppFrame v-for="app in frames" :key="app.appId" :app="app" :pinned="pinned.includes(app.appId)" :persistent="persistent"
    :host="active === app ? pane : app.inline?.element" :mode="active !== app ? 'inline' : standalone ? 'window' : full ? 'full' : 'split'" :can-split="!!width && !separate" :separate="separate"
    @expand="launch(app, $event)" @close="close" @mark="mark(app, $event)" @center="center(app.appId, $event)"
    @ask="ask" @remove="remove(app)"/>
</template>

<style scoped>
/* Keep a viewport until the live iframe moves back to chat. A widthless
   flex item can briefly deliver a zero-width resize to canvas apps. */
.ia-pane { position: absolute; inset: 0; min-height: 0; z-index: 60; }
.ia-pane.split { position: relative; inset: auto; flex: none; z-index: 33; }
.ia-divider { position: absolute; z-index: 2; inset: 0 auto 0 -5px; width: 11px; cursor: col-resize; touch-action: none; display: grid; place-items: center; }
.ia-divider::after { content: ''; width: 3px; height: 36px; border-radius: 3px; background: var(--ob-chat-border); }
.ia-divider:is(:hover,:active,:focus-visible)::after { background: var(--ob-chat-subtle); }
</style>
