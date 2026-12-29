<script setup>
import {computed, onBeforeUnmount, onMounted, ref, watch} from 'vue';
import {Bell, Check, CheckCheck, RefreshCw, Settings, X} from '@lucide/vue';
import {ElDialog, ElDrawer, ElMessage} from 'element-plus';
import {Api} from '../api.js';
import {onSessionEnd} from '../sessionBoundary.js';
import {retractReadPush} from '../pwa/pushClient.js';
import {useDrawerSheet} from '../views/consoleView/useDrawerSheet.js';
import {createInbox, managementPath, matchesFilter, noticeDestination} from './inbox.js';
import {eventIcon, eventLabel, noticeTime} from './presentation.js';

const props = defineProps({navigate:{type:Function,required:true}, activity:Object, initialPush:Object});
const emit = defineEmits(['open']);
const open = ref(false), filter = ref('all'), list = ref(null), expanded = ref('');
const {phone, sheetStyle, sheetDragging, sheetClosed, dragStart, dragMove, dragEnd, dragCancel} = useDrawerSheet(open);
const inbox = createInbox(Api, (rows, departed) => retractReadPush(window, rows, departed));
const {items, unread, pending, error, loading, writing, legacy} = inbox;
const filters = [['all','全部'],['unread','未读'],['pending','待处理'],['read','历史']];
const filtered = computed(() => items.value.filter(row => matchesFilter(row, filter.value)));
const canMarkAll = computed(() => items.value.some(item => !item.read && !item.pending));
const description = computed(() => `通知中心，${unread.value} 条未读，${pending.value} 条待处理`);
let timer, activityTimer, stopped = false, pushSequence = 0;
async function refresh(replace = false) {
  if (stopped) return;
  clearTimeout(timer);
  const rows = await inbox.refresh(replace === true);
  if (stopped) return;
  clearTimeout(timer);
  if (!legacy.value) timer = setTimeout(refresh, document.hidden ? 60000 : open.value ? 5000 : 15000);
  return rows;
}
function resume() { if (!document.hidden && !legacy.value) void refresh(); }
watch(() => props.activity, () => {
  // Batch conversation read receipts / responses without polling on every frame.
  if (activityTimer || legacy.value || stopped) return;
  activityTimer = setTimeout(() => { activityTimer = null; void refresh(); }, 1200);
});
watch(filter, () => { expanded.value = ''; list.value?.scrollTo({top:0}); });
function stop() {
  stopped = true;
  clearTimeout(timer);
  clearTimeout(activityTimer);
  window.removeEventListener('focus', resume);
  document.removeEventListener('visibilitychange', resume);
  inbox.dispose();
}
const removeCleanup = onSessionEnd(stop);
onMounted(() => {
  window.addEventListener('focus', resume);
  document.addEventListener('visibilitychange', resume);
  if (props.initialPush) void openPush(props.initialPush);
  else void refresh();
});
onBeforeUnmount(() => { removeCleanup(); stop(); });
function show() {
  emit('open');
  filter.value = 'all';
  expanded.value = '';
  open.value = true;
  void refresh();
}
async function read(item) {
  try { await inbox.read(item); }
  catch { if (!stopped) ElMessage.error('未能标为已读，请稍后重试'); }
}
// Re-read after the push: a focus refresh may have started before delivery,
// or the interaction may already have been answered on another device.
async function openPush({id, conversationUuid}) {
  const sequence = ++pushSequence, from = window.location.href;
  const rows = await refresh(true);
  if (stopped || sequence !== pushSequence || window.location.href !== from) return;
  const item = rows?.find(row => row.id === id);
  if (item && noticeDestination(item)) return visit(item);
  // A result can age out of the journal. Only use the old, validated chat
  // target as fallback; never infer an interaction or follow a payload path.
  if (conversationUuid) return props.navigate({conversationUuid});
  show();
}
defineExpose({openPush});
async function visit(item) {
  const destination = item ? noticeDestination(item) : {path:managementPath};
  if (destination) {
    if (await props.navigate(destination) === false) return;
    open.value = false;
  } else expanded.value = expanded.value === item.id ? '' : item.id;
  if (item && !item.read) void read(item);
}
</script>

<template>
  <button type="button" class="theme-entry inbox-entry" title="通知中心" :aria-label="description" aria-haspopup="dialog" :aria-expanded="open" @click="show">
    <Bell class="ob-action-icon" aria-hidden="true" />
    <span v-if="unread" aria-hidden="true">{{ unread > 99 ? '99+' : unread }}</span>
    <i v-else-if="pending" aria-hidden="true"></i>
  </button>
  <component :is="phone ? ElDrawer : ElDialog" v-model="open" title="通知中心" append-to-body destroy-on-close
    :with-header="false" :show-close="false" direction="btt" width="560px" class="notice-inbox mobile-viewport-sheet"
    :size="phone ? 'min(720px, calc(var(--mobile-viewport-height, 100dvh) - max(32px, env(safe-area-inset-top, 0px))))' : 'auto'"
    modal-class="notice-overlay" :style="sheetStyle" :class="{'is-dragging':sheetDragging}" @closed="sheetClosed">
    <header class="notice-head" @pointerdown="dragStart" @pointermove="dragMove" @pointerup="dragEnd" @pointercancel="dragCancel">
      <h2>通知中心</h2>
      <button type="button" aria-label="刷新通知" title="刷新通知" :disabled="loading || writing" @click="refresh"><RefreshCw class="ob-action-icon"/></button>
      <button type="button" aria-label="通知管理" title="通知管理" @click="visit()"><Settings class="ob-action-icon"/></button>
      <button type="button" aria-label="关闭通知中心" @click="open = false"><X class="ob-action-icon"/></button>
    </header>
    <nav class="notice-filters" aria-label="筛选通知">
      <button v-for="[key,label] in filters" :key="key" type="button" :aria-pressed="filter === key" @click="filter = key">{{ label }}<span v-if="key === 'pending' && pending" aria-hidden="true">{{ pending > 99 ? '99+' : pending }}</span></button>
      <button type="button" :disabled="!canMarkAll || writing" title="全部标为已读（不含待处理）" aria-label="全部标为已读（不含待处理）" @click="read()"><CheckCheck class="ob-action-icon"/></button>
    </nav>
    <div ref="list" class="notice-list">
      <p v-if="error" class="notice-empty" role="alert">{{ error }}</p>
      <article v-for="item in filtered" :key="item.id" :class="{'is-unread':!item.read}" :data-notice-id="item.id">
        <button type="button" class="notice-open" :disabled="writing" @click="visit(item)">
          <component :is="eventIcon(item.type)" class="ob-action-icon" aria-hidden="true"/>
          <span class="notice-content">
            <span class="notice-meta">{{ eventLabel(item.type) }}
              <span v-if="item.resolved" class="done">已处理</span><span v-else-if="item.pending" class="pending">待处理</span>
              <span v-if="!item.read" class="unread-dot" aria-label="未读"></span>
              <time>{{ noticeTime(item.createdAt) }}</time>
            </span>
            <strong>{{ item.title }}</strong>
            <span v-if="item.body" class="notice-body" :class="{'is-expanded':item.id === expanded}">{{ item.body }}</span>
          </span>
        </button>
        <button v-if="!item.read" type="button" class="mark" :disabled="writing" :aria-label="`标为已读：${item.title}`" title="标为已读" @click="read(item)"><Check class="ob-action-icon"/></button>
      </article>
      <p v-if="!filtered.length && !error" role="status" class="notice-empty">{{ loading ? '正在读取通知…' : ({all:'暂无通知',pending:'没有待处理事项',unread:'没有未读通知',read:'暂无已读通知'})[filter] }}</p>
    </div>
    <footer>全部标为已读不含待处理事项。查看通知不会自动确认。</footer>
  </component>
</template>

<style>
.sidebar-rail .inbox-entry { position:relative; display:grid; place-items:center; width:36px; height:36px; border-radius:10px; color:inherit; }
.sidebar-rail .inbox-entry:hover { background:var(--ob-hover); }
.inbox-entry span, .inbox-entry i { position:absolute; top:-3px; right:-4px; border-radius:10px; min-width:17px; padding:0 4px; font-size:var(--ob-size-caption); line-height:17px; font-weight:var(--ob-weight-title); background:var(--ob-danger); color:var(--ob-text-inverse); }
.inbox-entry i { min-width:8px; height:8px; top:4px; right:5px; background:var(--ob-warning); }
.notice-inbox.el-dialog { margin:10vh auto 0; padding:0; border-radius:16px; overflow:hidden; }
.notice-inbox.el-dialog > .el-dialog__header { display:none; }
.notice-inbox.el-dialog > .el-dialog__body, .notice-inbox.el-drawer > .el-drawer__body { display:flex; flex-direction:column; padding:0; min-width:0; height:min(650px,78vh); color:var(--ob-text); background:var(--ob-surface); }
.notice-inbox button { display:grid; place-items:center; flex:none; min-width:34px; min-height:34px; border-radius:8px; color:var(--ob-text-subtle); cursor:pointer; }
.notice-inbox button:hover:not(:disabled) { color:var(--ob-text); background:var(--ob-hover); }
.notice-inbox button:disabled { color:var(--ob-text-disabled); cursor:default; }
.notice-inbox button:focus-visible, .sidebar-rail .inbox-entry:focus-visible { outline:2px solid var(--ob-blue); outline-offset:-2px; }
.notice-inbox .ob-action-icon, .sidebar-rail .inbox-entry .ob-action-icon { width:var(--ob-icon-toolbar); height:var(--ob-icon-toolbar); stroke-width:var(--ob-icon-stroke); }
.notice-head, .notice-filters { position:relative; display:flex; align-items:center; flex:none; gap:3px; padding:8px 12px; }
.notice-head h2 { margin-left:6px; flex:1; color:var(--ob-text-strong); font-size:var(--ob-size-title); line-height:var(--ob-line-title); font-weight:var(--ob-weight-title); }
.notice-filters { padding-top:0; border-bottom:1px solid var(--ob-border); }
.notice-filters button { display:block; padding:0 10px; font-size:var(--ob-size-control); line-height:var(--ob-line-control); }
.notice-filters button span { margin-left:4px; font-variant-numeric:tabular-nums; }
.notice-filters button[aria-pressed=true] { background:var(--ob-chat-selected); color:var(--ob-text); font-weight:var(--ob-weight-medium); }
.notice-filters button:last-child { margin-left:auto; display:grid; }
.notice-list { min-height:0; flex:1; overflow:auto; overscroll-behavior:contain; padding:0 10px; }
.notice-list article { position:relative; margin:3px 0; border-radius:8px; }
.notice-list article + article { margin-top:7px; }
.notice-list article + article::before { content:''; position:absolute; inset:-4px 0 auto; height:1px; background:var(--ob-border); pointer-events:none; }
.notice-list article:is(:hover,:has(:focus-visible)):has(button:enabled) { background:var(--ob-hover); }
.notice-inbox .notice-list .notice-open:enabled:hover { background:transparent; }
.notice-inbox .notice-list .mark:enabled:hover { background:var(--ob-success-soft); color:var(--ob-success); }
.notice-list .notice-open { display:flex; align-items:flex-start; text-align:left; gap:10px; width:100%; padding:10px 8px; overflow-wrap:anywhere; }
.notice-open .ob-action-icon { flex:none; margin-top:1px; }
.notice-content { display:grid; min-width:0; flex:1; gap:2px; }
.notice-meta { display:flex; flex-wrap:wrap; align-items:center; gap:2px 7px; }
.notice-meta, .notice-body, .notice-inbox footer, .notice-empty { color:var(--ob-text-subtle); font-size:var(--ob-size-caption); line-height:var(--ob-line-caption); }
.notice-meta time { margin-left:auto; font-variant-numeric:tabular-nums; }
.notice-meta .done { color:var(--ob-success); }
.notice-meta .pending { color:var(--ob-warning); font-weight:var(--ob-weight-medium); }
.unread-dot { height:7px; width:7px; background:var(--ob-blue); border-radius:50%; }
.notice-content strong { color:var(--ob-text); font-size:var(--ob-size-body); line-height:var(--ob-line-body); font-weight:var(--ob-weight-regular); }
.is-unread .notice-content strong { font-weight:var(--ob-weight-title); }
.notice-body { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; white-space:pre-line; font-size:var(--ob-size-control); line-height:var(--ob-line-control); }
.notice-body.is-expanded { display:block; }
.is-unread .notice-open { width:calc(100% - 40px); }
.notice-list .mark { position:absolute; top:50%; right:0; transform:translateY(-50%); }
.notice-empty { padding:40px 12px; text-align:center; }
.notice-inbox footer { padding:10px 18px max(env(safe-area-inset-bottom,0px),10px); border-top:1px solid var(--ob-border); }
.notice-overlay .notice-inbox.el-drawer.btt { overflow:hidden; border-radius:16px 16px 0 0; transition:transform 280ms cubic-bezier(.22,.68,0,1); }
.notice-overlay .notice-inbox.el-drawer.is-dragging { transition:none; user-select:none; }
.notice-overlay.el-drawer-fade-enter-active, .notice-overlay.el-drawer-fade-leave-active { transition:background-color 280ms linear; }
.notice-overlay.el-drawer-fade-leave-from .el-drawer { transform:translateY(var(--sheet-drag-y,0px)); }
.notice-overlay.el-drawer-fade-leave-active .el-drawer { pointer-events:none; }
@media (max-width:760px) {
  .notice-overlay { top:var(--mobile-viewport-top,0px); bottom:auto; height:var(--mobile-viewport-height,100%); }
  /* The drawer bounds the flex column; only the list should scroll. */
  .notice-inbox.el-drawer > .el-drawer__body { height:auto; min-height:0; overflow:hidden; }
  .sidebar-rail .inbox-entry { width:44px; height:44px; }
  .notice-inbox button { min-width:40px; min-height:40px; }
  .notice-head { padding:14px 8px 4px; touch-action:none; }
  .notice-head h2 { font-size:var(--ob-size-section); }
  .notice-head::before { content:''; position:absolute; left:calc(50% - 16px); top:6px; border-radius:4px; height:4px; width:32px; background:var(--ob-border-strong); }
  .notice-list { padding:0 7px; }
  .notice-filters { padding-inline:8px; }
  .notice-filters button { padding-inline:7px; }
  .notice-inbox .notice-open { gap:7px; }
}
@media (prefers-reduced-motion:reduce) { .notice-overlay .notice-inbox.el-drawer.btt, .notice-overlay.el-drawer-fade-leave-active { transition:none; } }
</style>
