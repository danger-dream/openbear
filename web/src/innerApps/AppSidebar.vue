<script setup>
import {computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch} from 'vue';
import {ChartColumn, ChartPie, ChartSpline, ChevronRight, Ellipsis, FileCode, GripVertical, LayoutGrid, MessageSquare, Network, Pencil, Search, Share2, Star, Table2, Trash2, X} from '@lucide/vue';
import draggable from 'vuedraggable';
import {MOBILE_VIEWPORT_QUERY} from '../mobileViewport.js';
import AppSheet from './shell/AppSheet.vue';
import {request} from './api.js';
import {Api} from '../api.js';

const emit = defineEmits(['open', 'origin', 'menu']);
const mobile = window.matchMedia(MOBILE_VIEWPORT_QUERY);
const phone = ref(mobile.matches);
function resize() { phone.value = mobile.matches; }
const icons = {breakdown:ChartPie, trend:ChartSpline, relation:Network, compare:ChartColumn, html:FileCode, table:Table2};
const list = ref(null), rows = shallowRef([]), query = ref(''), loading = ref(false), error = ref('');
const busy = ref(false), dragging = ref(false), panel = ref(''), selected = shallowRef(null), anchor = shallowRef(null);
const title = ref(''), input = ref(null), problem = ref('');
const term = computed(() => query.value.trim().toLowerCase());
const groups = computed(() => {
  const matches = rows.value.filter(row => !term.value || `${row.title} ${row.summary} ${row.originConversation?.title || ''}`.toLowerCase().includes(term.value));
  const stars = matches.filter(row => row.starred).sort((a,b) => (a.favoriteOrder ?? Infinity) - (b.favoriteOrder ?? Infinity));
  const recent = matches.filter(row => !row.starred && row.lastOpenedAt).sort((a,b) => b.lastOpenedAt - a.lastOpenedAt);
  const rest = matches.filter(row => !row.starred && !row.lastOpenedAt);
  return [
    {name:'收藏', items:stars, sortable:!term.value && stars.length > 1},
    {name:'最近使用', items:term.value ? recent : recent.slice(0,15)},
    {name:term.value ? '其他匹配' : '其他内应用', items:term.value ? rest : rest.slice(0,8)},
  ].filter(group => group.items.length);
});
watch(term, () => { list.value.scrollTop = 0; });
let seq = 0, deferred = false;
async function load() {
  if (busy.value || dragging.value) { deferred = true; return; }
  const id = ++seq;
  loading.value = true;
  try {
    const data = await request('list', {includeOrigins:true});
    if (id === seq) { rows.value = data.apps; error.value = ''; }
  } catch (e) { if (id === seq) error.value = e.message; }
  finally { if (id === seq) loading.value = false; }
}
function endDrag() {
  dragging.value = false;
  if (deferred && !busy.value) finish();
}
function begin() {
  seq++;
  loading.value = false;
  busy.value = true;
  error.value = problem.value = '';
}
function finish() {
  busy.value = false;
  if (deferred && !dragging.value) { deferred = false; load(); }
}
async function mark(row, changes) {
  if (busy.value) return;
  begin();
  const before = rows.value, {appId} = row;
  if (changes.starred !== undefined) {
    rows.value = before.map(item => item.appId === appId ? {...item, ...changes, favoriteOrder:-Infinity} : item);
    if (changes.starred) list.value.scrollTop = 0;
  }
  try {
    await request('mark', {appId, ...changes});
    panel.value = '';
    changed({appId, ...changes});
  } catch (e) {
    rows.value = before;
    if (changes.deleted) problem.value = e.message;
    else error.value = e.message;
  } finally { finish(); }
}
async function reorder(items) {
  if (busy.value) return;
  begin();
  const before = rows.value;
  rows.value = [...items.map((item, favoriteOrder) => ({...item, favoriteOrder})), ...before.filter(row => !row.starred)];
  try { await request('reorder', {appIds: items.map(row => row.appId)}); }
  catch (e) {
    rows.value = before;
    error.value = e.code === 'order_conflict' ? '收藏已变更，请刷新后重试' : e.message;
  } finally { finish(); }
}
function move(items, index, delta) {
  if (!items[index + delta]) return;
  const copy = items.slice();
  copy.splice(index + delta, 0, ...copy.splice(index, 1));
  reorder(copy);
}
function menu(row, event) {
  selected.value = row;
  problem.value = '';
  if (!phone.value) {
    emit('menu', event, {kind:'app', id:row.appId, title:row.title});
    return;
  }
  anchor.value = event.currentTarget.closest('.app-row');
  panel.value = 'menu';
}
function runAction(action) {
  if (action === 'rename') edit();
  else if (action === 'share') center({appId:selected.value.appId, section:'share'});
  else if (action === 'delete') panel.value = 'delete';
}
function menuKey(row, event) {
  if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
  event.preventDefault();
  event.stopPropagation();
  menu(row, event);
}
let originSeq = 0;
function openApp(row) {
  originSeq++;
  emit('open', row.appId);
}
async function openOrigin(row) {
  panel.value = '';
  const conversationUuid = row.originConversation?.conversationUuid;
  if (!conversationUuid) return;
  const id = ++originSeq;
  try {
    // A conversation can disappear while the launcher is open. Never fall
    // through to opening an empty chat or to the user's default conversation.
    const {item} = await Api.locateConversationInTree(conversationUuid);
    if (id !== originSeq) return;
    if (item?.conversationUuid === conversationUuid && !item.archived && !item.assistant) {
      emit('origin', item);
      return;
    }
  } catch (e) {
    if (id !== originSeq) return;
    if (e.response?.status !== 404) { error.value = '暂时无法打开原会话'; return; }
  }
  rows.value = rows.value.map(item => item.originConversation?.conversationUuid === conversationUuid
    ? {...item, originConversation:null} : item);
  error.value = '原会话已不可用';
}
function edit() {
  title.value = selected.value.title;
  panel.value = 'rename';
  nextTick(() => { input.value?.focus(); input.value?.select(); });
}
async function rename() {
  const value = title.value.trim();
  if (busy.value || !value) return;
  const {appId, latest, version} = selected.value;
  begin();
  try {
    await request('rename', {appId, title:value, base:latest || version});
    panel.value = '';
    changed({appId});
  } catch (e) { problem.value = e.code === 'title_conflict' ? '已有同名内应用，请换个名称' : e.message; }
  finally { finish(); }
}
function changed(detail) {
  window.dispatchEvent(new CustomEvent('openbear:apps-changed', {detail}));
}
function center(detail) {
  panel.value = '';
  window.dispatchEvent(new CustomEvent('openbear:apps-center', {detail}));
}
function opened({detail}) {
  if (busy.value || dragging.value) { deferred = true; return; }
  if (loading.value || !rows.value.some(row => row.appId === detail.appId)) return load();
  rows.value = rows.value.map(row => row.appId === detail.appId ? {...row, lastOpenedAt:detail.lastOpenedAt} : row);
}
onMounted(() => {
  load();
  window.addEventListener('openbear:apps-changed', load);
  window.addEventListener('openbear:app-opened', opened);
  window.addEventListener('focus', load);
  mobile.addEventListener('change', resize);
});
onBeforeUnmount(() => {
  originSeq++;
  seq++;
  window.removeEventListener('openbear:apps-changed', load);
  window.removeEventListener('openbear:app-opened', opened);
  window.removeEventListener('focus', load);
  mobile.removeEventListener('change', resize);
});
defineExpose({load, runAction});
</script>

<template>
  <div id="conversation-apps-panel" class="app-sidebar-list" role="tabpanel" aria-labelledby="conversation-apps-tab">
    <label class="app-search"><Search :size="14"/>
      <input v-model="query" placeholder="搜索内应用…" aria-label="搜索内应用" @keydown.esc.stop="query = ''"/>
      <button v-if="query" type="button" aria-label="清空搜索" @click.prevent="query = ''"><X :size="14"/></button>
    </label>
    <div ref="list" class="app-scroll" :aria-busy="loading">
      <p v-if="error" role="alert">{{ error }} <button type="button" @click="load">刷新</button></p>
      <p v-else-if="!groups.length" role="status">{{ loading ? '正在加载…' : term ? '没有匹配的内应用' : '聊天中生成的内应用和保存的表格会出现在这里。' }}</p>
      <section v-for="group in groups" :key="group.name" :aria-label="group.name">
        <h3>{{ group.name }}</h3>
        <draggable :model-value="group.items" item-key="appId" :handle="phone ? '.grip' : '.grip,.open-app'" :disabled="!group.sortable || busy"
          :animation="150" :force-fallback="true" :fallback-tolerance="4" ghost-class="app-ghost" fallback-class="app-dragging"
          @start="dragging = true" @end="endDrag" @update:model-value="reorder">
          <template #item="{element:row, index}">
            <div class="app-row" @contextmenu.prevent.stop="menu(row,$event)" @keydown="menuKey(row,$event)">
              <div class="app-body" :class="{linked:row.originConversation}" @click.self="openApp(row)">
                <button type="button" class="open-app" :aria-label="row.title" aria-keyshortcuts="Shift+F10"
                  :title="row.summary ? `${row.title}\n${row.summary}` : row.title" @click="openApp(row)">
                  <component v-if="!group.sortable" :is="icons[row.view] || Table2" class="app-icon" :size="14"/>
                  <span class="app-label">{{ row.title }}</span>
                  <small v-if="!row.originConversation">{{ row.summary || `第 ${row.version} 版` }}</small>
                </button>
                <button v-if="group.sortable" type="button" class="grip" title="拖动排序，也可按上下方向键" :aria-label="`调整 ${row.title} 顺序`"
                  @keydown.up.prevent="move(group.items,index,-1)" @keydown.down.prevent="move(group.items,index,1)">
                  <component :is="icons[row.view] || Table2" class="grip-icon" :size="14"/><GripVertical class="grip-dots" :size="15"/>
                </button>
                <button v-if="row.originConversation" type="button" class="app-origin" :title="`回到原会话：${row.originConversation.title}`"
                  @click="openOrigin(row)"><span>来自 {{ row.originConversation.title }}</span></button>
              </div>
              <button type="button" class="star" :title="row.starred ? '取消收藏' : '收藏'" :aria-label="`${row.starred ? '取消收藏' : '收藏'} ${row.title}`"
                :aria-pressed="row.starred" :disabled="busy" @click="mark(row, {starred:!row.starred})"><Star :size="15" :fill="row.starred ? 'currentColor' : 'none'"/></button>
              <button v-if="phone" type="button" class="more" title="更多操作" :aria-label="`${row.title}：更多操作`" aria-haspopup="dialog" @click="menu(row,$event)"><Ellipsis :size="17"/></button>
            </div>
          </template>
        </draggable>
      </section>
    </div>
    <footer>
      <button type="button" class="library" @click="center()"><LayoutGrid :size="15"/>管理全部内应用<ChevronRight :size="14"/></button>
    </footer>
  </div>
  <AppSheet v-if="panel === 'menu'" :title="selected.title" :anchor="anchor" @close="panel = ''">
    <button v-if="phone && selected.originConversation" type="button" @click="openOrigin(selected)"><MessageSquare :size="16"/>回到原会话</button>
    <button type="button" @click="runAction('rename')"><Pencil :size="16"/>重命名</button>
    <button type="button" @click="runAction('share')"><Share2 :size="16"/>分享</button>
    <button type="button" class="danger" @click="runAction('delete')"><Trash2 :size="16"/>删除</button>
  </AppSheet>
  <AppSheet v-else-if="panel" :title="panel === 'rename' ? '重命名内应用' : '删除内应用'" @close="panel = ''">
    <form v-if="panel === 'rename'" @submit.prevent="rename">
      <input ref="input" v-model="title" class="app-name" aria-label="内应用名称" maxlength="160"/>
      <p v-if="problem" role="alert">{{ problem }}</p>
      <button type="submit" class="primary" :disabled="busy || !title.trim() || title.trim() === selected.title">保存</button>
    </form>
    <template v-else>
      <p>将「{{ selected.title }}」移到回收站？已有分享会失效，运行任务和授权将被撤销。</p>
      <p v-if="problem" role="alert">{{ problem }}</p>
      <button class="danger" type="button" :disabled="busy" @click="mark(selected, {deleted:true})"><Trash2 :size="16"/>移到回收站</button>
    </template>
  </AppSheet>
</template>

<style scoped>
.app-sidebar-list { display:flex; flex:1; min-height:0; flex-direction:column; color:var(--ob-chat-text); }
.app-search,.app-row,footer { display:flex; align-items:center; }
.app-search { flex:none; gap:6px; height:36px; margin:0 0 8px; padding:0 9px; border-radius:9px; border:1px solid var(--ob-border-soft); background:var(--ob-chat-panel); color:var(--ob-chat-subtle); }
.app-search:focus-within { border-color:var(--ob-border-strong); }
.app-search input { min-width:0; flex:1; border:none; outline:none; background:transparent; font-size:12px; color:var(--ob-text); }
.app-scroll { flex:1; min-height:0; overflow:auto; padding:0 0 8px; scrollbar-width:thin; overscroll-behavior:contain; }
.app-scroll p { margin:12px; font-size:13px; color:var(--ob-chat-subtle); line-height:1.6; }
.app-scroll p button { width:auto; padding:0 8px; color:var(--ob-blue); }
section + section { margin-top:8px; }
h3 { margin:0; padding:7px 8px; color:var(--ob-text-subtle); font-weight:500; font-size:12px; }
.app-row { border-radius:8px; color:var(--ob-chat-text); }
@media(prefers-reduced-motion:no-preference) { .app-row,.app-sidebar-list button { transition:background-color .14s ease, color .14s ease; } }
.app-row:hover,.app-row:focus-within { background:var(--ob-chat-hover); }
.app-sidebar-list button { flex:none; display:flex; align-items:center; justify-content:center; width:29px; height:33px; padding:0; border-radius:7px; border:none; color:var(--ob-chat-subtle); background:none; font-size:13px; cursor:pointer; }
.app-sidebar-list button:focus-visible { outline:2px solid var(--ob-focus); outline-offset:-2px; }
button:not(.open-app,.app-origin,.grip,:disabled):hover { background:var(--ob-chat-selected); color:var(--ob-chat-text); }
button:disabled { cursor:default; }
.app-sidebar-list svg { flex:none; stroke-width:1.7; }
.app-sidebar-list .library { flex:1; min-width:0; justify-content:flex-start; gap:8px; padding-left:8px; color:inherit; }
.library svg { color:var(--ob-chat-subtle); }
.app-body { --indent:27px; position:relative; min-width:0; flex:1; cursor:pointer; }
.app-body .open-app { width:100%; height:auto; min-height:48px; flex-direction:column; align-items:stretch; gap:2px; padding:5px 5px 5px var(--indent); text-align:left; font-size:13px; font-weight:400; line-height:1.4; color:inherit; }
.app-label,.open-app small,.app-origin span { min-width:0; white-space:nowrap; text-overflow:ellipsis; overflow:hidden; }
.open-app small,.app-body .app-origin { font-size:var(--ob-size-caption); line-height:1.45; color:var(--ob-text-subtle); }
.app-body.linked .open-app { min-height:22px; padding-bottom:0; }
.app-body .app-origin { margin-left:var(--indent); width:auto; max-width:calc(100% - var(--indent) - 5px); height:21px; padding-bottom:4px; text-align:left; }
.app-body .app-origin:is(:hover,:focus-visible) { color:var(--ob-blue); text-decoration:underline; text-underline-offset:2px; }
.app-icon,.app-body .grip { position:absolute; top:50%; transform:translateY(-50%); color:var(--ob-text-subtle); }
.app-icon { left:7px; }
.app-body .grip { left:0; cursor:grab; width:var(--indent); height:100%; touch-action:none; user-select:none; -webkit-touch-callout:none; }
.grip-dots,.app-row:is(:hover,:focus-within,.app-dragging) .grip-icon { display:none; }
.app-row:is(:hover,:focus-within,.app-dragging) .grip-dots { display:block; }
.app-ghost { opacity:.35; background:var(--ob-chat-selected); }
.app-dragging { background:var(--ob-surface-raised); box-shadow:var(--ob-shadow-popover); }
.app-row .star { color:var(--ob-text-muted); }
.app-row .star[aria-pressed=true] { color:var(--ob-warning); }
footer { flex:none; gap:4px; margin:4px 0 0; padding:5px 0 0; border-top:1px solid var(--ob-chat-line); }
.app-sidebar-list .library { padding-right:6px; font-size:12px; }
.library svg:last-child { margin-left:auto; }
.app-name { width:100%; margin:4px 0 12px; padding:9px 10px; font:inherit; background:var(--ob-chat-hover); color:inherit; border:1px solid var(--ob-chat-border); border-radius:8px; }
[role=alert] { color:var(--ob-danger); }
@media (hover:hover) and (pointer:fine) {
  .app-row:not(:hover,:focus-within) .star[aria-pressed=false] { opacity:.68; }
}
@media (max-width:760px), (hover:none) and (pointer:coarse) {
  .app-row .more,.app-row .star,.app-sidebar-list .library { height:44px; width:40px; }
  .app-body { --indent:32px; }
  .app-icon { left:9px; }
  .app-body .open-app { min-height:54px; font-size:13px; }
  .app-body.linked .open-app { min-height:28px; }
  .open-app small,.app-body .app-origin { font-size:var(--ob-size-caption); }
  .app-body .app-origin { height:26px; }
  .grip-icon { display:none; }
  .grip-dots { display:block; }
}
@media (max-width:760px) {
  .app-search { height:38px; padding-right:0; }
  .app-search input,.app-name { font-size:16px; }
  .app-search input::placeholder { font-size:13px; }
  h3 { font-size:12px; }
}
</style>
