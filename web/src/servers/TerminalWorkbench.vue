<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { ArrowDown, ArrowUp, Ellipsis, Eye, EyeOff, FolderOpen, Monitor, PanelLeftClose, PanelLeftOpen, Plus, Search, X } from '@lucide/vue';
import { MOBILE_VIEWPORT_QUERY } from '../mobileViewport.js';
import DesktopLink from './DesktopLink.vue';
import TerminalPane from './TerminalPane.vue';
import FileBrowser from './FileBrowser.vue';
import PlatformMark from './PlatformMark.vue';
import CommandPanel from './CommandPanel.vue';
import { canDesktop, flag, hasDesktop, noAutofill, platformOf } from './serverHelpers.js';
import { usePageSubject } from '../assistant/pageRegistry.js';

const props = defineProps({items: {type: Array, required: true}, request: {type: Object, default: null}});
const emit = defineEmits(['count', 'files', 'batch', 'desktop']);
const FONT = 'openbear.servers.terminalFont';
const sessions = ref([]), active = ref(''), query = ref(''), privacy = ref(false), commands = ref(false), picker = ref(false), phone = ref(false);
const finding = ref(false), needle = ref(''), missed = ref(false), finder = ref(null);
const fontSize = ref(Math.min(20, Math.max(10, Number(localStorage.getItem(FONT)) || 13)));
watch(fontSize, v => { try { localStorage.setItem(FONT, String(v)); } catch { /* storage may be blocked */ } });
const panes = new Map();
let serial = 0, media, observer;
// Files dock beside the terminal: on the right unless moved below, or the area is too narrow
// for both side by side. Each terminal tab keeps its own folder; the place and sizes are remembered.
const DOCK = 'openbear.servers.filesDock', SIDE = 'openbear.servers.terminalSide';
const files = reactive({}), body = ref(null), dock = ref('right'), roomy = ref(true);
const dockSize = reactive((() => { try { return {right: 420, bottom: 300, side: 'right', ...JSON.parse(localStorage.getItem(DOCK) || '{}')}; } catch { return {right: 420, bottom: 300, side: 'right'}; } })());
const filesShown = computed(() => Boolean(current.value && files[current.value.key]));
const saveDock = () => { try { localStorage.setItem(DOCK, JSON.stringify(dockSize)); } catch { /* storage may be blocked */ } };
function layout() {
  const box = body.value?.getBoundingClientRect();
  if (!box?.width) return;
  roomy.value = box.width >= 760;
  dock.value = dockSize.side !== 'bottom' && roomy.value ? 'right' : 'bottom';
}
function moveDock() { dockSize.side = dock.value === 'right' ? 'bottom' : 'right'; saveDock(); layout(); }
// The server list folds away on a wide screen to give the terminal its room.
const folded = ref((() => { try { return localStorage.getItem(SIDE) === 'folded'; } catch { return false; } })());
watch(folded, v => { try { localStorage.setItem(SIDE, v ? 'folded' : 'open'); } catch { /* storage may be blocked */ } });
const sideHidden = computed(() => folded.value && sessions.value.length > 0 && !phone.value);
function clampDock() {
  const box = body.value?.getBoundingClientRect();
  if (!box?.width) return dockSize[dock.value];
  return dock.value === 'right' ? Math.min(Math.max(dockSize.right, 300), box.width - 420) : Math.min(Math.max(dockSize.bottom, 180), box.height - 140);
}
function resize(event) {
  const start = {x: event.clientX, y: event.clientY, size: clampDock()}, side = dock.value;
  event.target.setPointerCapture?.(event.pointerId);
  const move = e => { dockSize[side] = side === 'right' ? start.size - (e.clientX - start.x) : start.size - (e.clientY - start.y); dockSize[side] = clampDock(); };
  const end = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', end); saveDock(); };
  window.addEventListener('pointermove', move); window.addEventListener('pointerup', end);
}
const KEYS = [['Esc', '\x1b'], ['Tab', '\t'], ['Ctrl', 'ctrl'], ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C'], ['|', '|'], ['/', '/'], ['-', '-'], ['~', '~']];

const usable = item => item.node && item.live && (item.node.caps?.terminal !== false || canDesktop(item));
const servers = computed(() => {
  const q = query.value.trim().toLowerCase();
  return props.items.filter(i => i.node && (!q || [i.name, i.profile.group, i.node.info?.ipv4].some(v => String(v || '').toLowerCase().includes(q))));
});
const current = computed(() => sessions.value.find(s => s.key === active.value) || null);
usePageSubject(() => {
  const server = current.value && serverOf(current.value.serverId);
  return server ? {kind: 'server', id: server.id, label: server.name, main: true, role: '终端所在服务器',
    details: {platform: platformOf(server), address: server.node?.info?.ipv4 || server.ssh?.host || '', online: Boolean(server.live)}} : null;
});
const serverOf = id => props.items.find(i => i.id === id);
const nameOf = id => serverOf(id)?.name || '已删除的服务器';
const currentServerCanDesktop = computed(() => Boolean(current.value && canDesktop(serverOf(current.value.serverId))));
function address(item) {
  const ip = item.node?.info?.ipv4 || item.node?.info?.ipv6 || '';
  if (!privacy.value || !ip) return ip;
  return ip.includes(':') ? ip.split(':').slice(0, 2).join(':') + ':****' : ip.split('.').slice(0, 2).join('.') + '.*.*';
}
function rowState(item) {
  if (!item.live) return ['bad', '离线'];
  if (item.node.caps?.terminal === false) return ['off', '已关闭终端'];
  return ['ok', ''];
}

function open(serverId, fresh = false, kind = 'terminal') {
  // The desktop has its own page. Leave even the current terminal's search and picker alone.
  if (kind === 'desktop') {
    const item = serverOf(serverId);
    if (canDesktop(item)) emit('desktop', item);
    return;
  }
  picker.value = false;
  if (finding.value) closeSearch();
  const existing = !fresh && sessions.value.find(s => s.serverId === serverId);
  if (existing) { active.value = existing.key; return; }
  const session = {key: `${serverId}#${++serial}`, serverId, status: 'connecting', reason: ''};
  sessions.value.push(session);
  active.value = session.key;
}
function close(key) {
  const index = sessions.value.findIndex(s => s.key === key);
  if (index < 0) return;
  sessions.value.splice(index, 1);
  panes.delete(key);
  delete files[key];
  if (active.value === key) active.value = sessions.value[Math.min(index, sessions.value.length - 1)]?.key || '';
}
function tabCommand(command, key) {
  const session = sessions.value.find(s => s.key === key);
  if (command === 'again' && session) open(session.serverId, true);
  else if (command === 'desktop' && session) open(session.serverId, false, 'desktop');
  else if (command === 'close') close(key);
  else if (command === 'others') sessions.value.filter(s => s.key !== key).forEach(s => close(s.key));
  else if (command === 'all') [...sessions.value].forEach(s => close(s.key));
}
function status(session, value, reason) { session.status = value; session.reason = reason; }
function pane(key, instance) { if (instance) panes.set(key, instance); else panes.delete(key); }
function run(text) { panes.get(active.value)?.run(text); }
function key(sequence) { panes.get(active.value)?.key(sequence); }
async function openSearch() { finding.value = true; await nextTick(); finder.value?.focus(); finder.value?.select(); }
function closeSearch() { finding.value = false; panes.get(active.value)?.search(''); panes.get(active.value)?.focus(); }
function find(backwards = false) { missed.value = Boolean(needle.value) && !panes.get(active.value)?.search(needle.value, backwards); }
function font(delta) { fontSize.value = Math.min(20, Math.max(10, fontSize.value + delta)); }
function tool(name) {
  const pane = panes.get(active.value);
  if (name === 'search') openSearch();
  else if (name === 'files' && current.value) {
    // Phones keep the bottom sheet; a docked pane would leave no room to type.
    if (phone.value) emit('files', current.value.serverId);
    else files[current.value.key] = !files[current.value.key];
  }
  else if (name === 'batch') emit('batch', current.value ? [current.value.serverId] : []);
  else if (name === 'clear') pane?.clear();
  else if (name === 'bigger') font(1);
  else if (name === 'smaller') font(-1);
  else if (name === 'open-desktop' && current.value) open(current.value.serverId, false, 'desktop');
}

watch(() => props.request?.nonce, () => { if (props.request) open(props.request.serverId, false, props.request.kind || 'terminal'); }, {immediate: true});
watch(() => sessions.value.length, n => emit('count', n), {immediate: true});
onMounted(() => {
  media = window.matchMedia(MOBILE_VIEWPORT_QUERY);
  phone.value = media.matches;
  media.addEventListener?.('change', update);
  observer = new ResizeObserver(layout);
});
watch(body, el => { observer?.disconnect(); if (el) { observer?.observe(el); layout(); } }, {flush: 'post'});
function update() { phone.value = media.matches; }
onBeforeUnmount(() => { media?.removeEventListener?.('change', update); observer?.disconnect(); });
</script>
<template>
  <div class="tw" :class="{'has-sessions': sessions.length, 'is-folded': sideHidden}">
    <aside v-if="!phone || !sessions.length" v-show="!sideHidden" class="tw-side" aria-label="可连接的服务器">
      <div class="tw-side-head">
        <label class="tw-search"><Search class="ob-action-icon" aria-hidden="true" /><input v-bind="noAutofill" v-model="query" type="search" class="tw-search-input" placeholder="搜索服务器" aria-label="搜索服务器" /></label>
        <button type="button" class="ix-icon-button" :aria-pressed="privacy" :title="privacy ? '显示完整 IP' : '隐藏 IP'" :aria-label="privacy ? '显示完整 IP' : '隐藏 IP'" @click="privacy = !privacy"><Eye v-if="privacy" class="ob-action-icon" aria-hidden="true" /><EyeOff v-else class="ob-action-icon" aria-hidden="true" /></button>
      </div>
      <div class="tw-list">
        <p v-if="!servers.length" class="instance-empty">还没有安装节点的服务器</p>
        <template v-for="item in servers" :key="item.id">
          <el-dropdown v-if="hasDesktop(item)" trigger="contextmenu" class="tw-server-drop" @command="cmd => open(item.id, false, cmd)">
            <button type="button" class="tw-server" :class="{'is-active': current?.serverId === item.id}" :disabled="!usable(item)" @click="open(item.id, false, item.node?.caps?.terminal === false && canDesktop(item) ? 'desktop' : 'terminal')">
              <span class="sv-flag" aria-hidden="true">{{ flag(item.region) || '·' }}</span>
              <span class="tw-server-text"><span class="tw-server-name"><strong>{{ item.name }}</strong><PlatformMark :item="item" /></span><small class="mono">{{ address(item) || '—' }}</small></span>
              <span class="ob-dot" :data-tone="rowState(item)[0]">{{ rowState(item)[1] }}</span>
            </button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="desktop" :disabled="!canDesktop(item)">打开远程桌面</el-dropdown-item>
                <el-dropdown-item command="terminal" :disabled="item.node?.caps?.terminal === false">打开终端</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <button v-else type="button" class="tw-server" :class="{'is-active': current?.serverId === item.id}" :disabled="!usable(item)" @click="open(item.id)">
            <span class="sv-flag" aria-hidden="true">{{ flag(item.region) || '·' }}</span>
            <span class="tw-server-text"><span class="tw-server-name"><strong>{{ item.name }}</strong><PlatformMark :item="item" /></span><small class="mono">{{ address(item) || '—' }}</small></span>
            <span class="ob-dot" :data-tone="rowState(item)[0]">{{ rowState(item)[1] }}</span>
          </button>
        </template>
      </div>
    </aside>

    <section v-if="sessions.length" class="tw-main">
      <div class="tw-tabs" role="tablist" aria-label="终端会话">
        <button v-if="!phone" type="button" class="tw-tool tw-fold" :title="folded ? '展开服务器列表' : '收起服务器列表'" :aria-label="folded ? '展开服务器列表' : '收起服务器列表'"
          :aria-expanded="!folded" @click="folded = !folded"><PanelLeftOpen v-if="folded" class="ob-action-icon" aria-hidden="true" /><PanelLeftClose v-else class="ob-action-icon" aria-hidden="true" /></button>
        <div class="tw-tab-scroll">
          <el-dropdown v-for="session in sessions" :key="session.key" trigger="contextmenu" @command="tabCommand($event, session.key)">
            <div class="tw-tab" role="tab" :aria-selected="active === session.key" tabindex="0" @click="active = session.key" @keydown.enter="active = session.key" @mousedown.middle.prevent="close(session.key)">
              <span class="tw-status" :data-status="session.status" aria-hidden="true"></span>
              <span class="tw-tab-name">{{ nameOf(session.serverId) }}</span>
              <button type="button" class="tw-tab-close" :aria-label="`关闭 ${nameOf(session.serverId)} 的终端`" @click.stop="close(session.key)"><X class="ob-action-icon" aria-hidden="true" /></button>
            </div>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="again">再开一个</el-dropdown-item>
                <el-dropdown-item v-if="canDesktop(serverOf(session.serverId))" command="desktop">打开远程桌面</el-dropdown-item>
                <el-dropdown-item command="close" divided>关闭</el-dropdown-item>
                <el-dropdown-item command="others">关闭其他</el-dropdown-item>
                <el-dropdown-item command="all">全部关闭</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
        <button v-if="phone" type="button" class="tw-tool" aria-label="打开新的终端或桌面" @click="picker = true"><Plus class="ob-action-icon" aria-hidden="true" /></button>
        <template v-if="!phone">
          <DesktopLink v-if="currentServerCanDesktop" :item="serverOf(current.serverId)" class="tw-tool" title="打开这台服务器的远程桌面"><Monitor class="ob-action-icon" aria-hidden="true" /><span>查看桌面</span></DesktopLink>
          <button type="button" class="tw-tool" title="搜索输出（Ctrl+Shift+F）" aria-label="搜索输出" :aria-pressed="finding" @click="finding ? closeSearch() : openSearch()"><Search class="ob-action-icon" aria-hidden="true" /></button>
          <button type="button" class="tw-tool" title="这台服务器的文件" aria-label="文件" :aria-pressed="filesShown" :disabled="!current" @click="tool('files')"><FolderOpen class="ob-action-icon" aria-hidden="true" /></button>
          <span class="tw-font" role="group" aria-label="字号"><button type="button" class="tw-tool" title="缩小字号" aria-label="缩小字号" :disabled="fontSize <= 10" @click="font(-1)">A−</button><button type="button" class="tw-tool" title="放大字号" aria-label="放大字号" :disabled="fontSize >= 20" @click="font(1)">A+</button></span>
          <button type="button" class="tw-tool" @click="tool('clear')">清屏</button>
          <button type="button" class="tw-tool" @click="tool('batch')">批量执行</button>
        </template>
        <button type="button" class="tw-tool" :aria-pressed="commands" @click="commands = !commands">常用命令</button>
        <el-dropdown v-if="phone" trigger="click" @command="tool">
          <button type="button" class="tw-tool" aria-label="更多终端操作"><Ellipsis class="ob-action-icon" aria-hidden="true" /></button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item v-if="currentServerCanDesktop" command="open-desktop">查看桌面</el-dropdown-item>
              <el-dropdown-item command="search">搜索输出</el-dropdown-item>
              <el-dropdown-item command="files" :disabled="!current">文件</el-dropdown-item>
              <el-dropdown-item command="batch">批量执行…</el-dropdown-item>
              <el-dropdown-item command="bigger" divided :disabled="fontSize >= 20">放大字号</el-dropdown-item>
              <el-dropdown-item command="smaller" :disabled="fontSize <= 10">缩小字号</el-dropdown-item>
              <el-dropdown-item command="clear">清屏</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
      </div>
      <div v-if="finding" class="tw-find" role="search">
        <input v-bind="noAutofill" ref="finder" v-model="needle" type="search" class="tw-find-input" :class="{'is-missed': missed}" placeholder="搜索终端输出" aria-label="搜索终端输出"
          @input="find()" @keydown.enter.exact.prevent="find()" @keydown.shift.enter.prevent="find(true)" @keydown.esc.prevent="closeSearch" />
        <span v-if="missed" class="instance-muted">没有找到</span>
        <button type="button" class="tw-tool" title="上一个" aria-label="上一个" @click="find(true)"><ArrowUp class="ob-action-icon" aria-hidden="true" /></button>
        <button type="button" class="tw-tool" title="下一个" aria-label="下一个" @click="find()"><ArrowDown class="ob-action-icon" aria-hidden="true" /></button>
        <button type="button" class="tw-tool" title="关闭搜索" aria-label="关闭搜索" @click="closeSearch"><X class="ob-action-icon" aria-hidden="true" /></button>
      </div>
      <div ref="body" class="tw-body" :data-dock="dock" :style="filesShown ? {'--tw-dock': clampDock() + 'px'} : null">
        <div class="tw-panes">
          <TerminalPane v-for="session in sessions" :key="session.key" v-show="active === session.key" :ref="el => pane(session.key, el)" :server-id="session.serverId"
            :active="active === session.key" :font-size="fontSize" @status="(v, r) => status(session, v, r)" @search="openSearch" />
        </div>
        <template v-if="filesShown">
          <div class="tw-splitter" role="separator" :aria-orientation="dock === 'right' ? 'vertical' : 'horizontal'" aria-label="调整文件面板大小" @pointerdown.prevent="resize"></div>
        </template>
        <section v-show="filesShown" class="tw-files" aria-label="文件">
          <header class="tw-files-head">
            <span class="tw-files-title">文件 · {{ current ? nameOf(current.serverId) : '' }}</span>
            <button v-if="roomy" type="button" class="tw-tool" :title="dock === 'right' ? '把文件面板放到终端下方' : '把文件面板放到终端右侧'" @click="moveDock">{{ dock === 'right' ? '放到下方' : '放到右侧' }}</button>
            <button type="button" class="tw-tool" title="关闭文件面板" aria-label="关闭文件面板" @click="files[current.key] = false"><X class="ob-action-icon" aria-hidden="true" /></button>
          </header>
          <template v-for="session in sessions" :key="session.key">
            <FileBrowser v-if="files[session.key] !== undefined" v-show="active === session.key && files[session.key]" :server-id="session.serverId"
              :platform="platformOf(serverOf(session.serverId))" />
          </template>
        </section>
      </div>
      <CommandPanel v-if="commands" :ready="current?.status === 'open'" @run="run" @close="commands = false" />
      <div v-if="phone" class="tw-keys" aria-label="终端按键">
        <button v-for="[label, sequence] in KEYS" :key="label" type="button" @pointerdown.prevent @click="key(sequence)">{{ label }}</button>
      </div>
    </section>
    <div v-else-if="!phone" class="tw-empty">
      <p>在左侧选择一台服务器打开终端</p>
      <small class="instance-muted">切换页面会保留终端会话，关闭标签才断开。远程桌面在独立页面打开。</small>
    </div>

    <el-drawer v-model="picker" direction="btt" size="auto" title="打开终端" class="mobile-asset-sheet mobile-viewport-sheet servers-ui" append-to-body>
      <div class="mobile-asset-grip" aria-hidden="true"></div>
      <div class="tw-list tw-picker">
        <button v-for="item in servers" :key="item.id" type="button" class="tw-server" :disabled="!usable(item)" @click="open(item.id, false, item.node?.caps?.terminal === false && canDesktop(item) ? 'desktop' : 'terminal')">
          <span class="sv-flag" aria-hidden="true">{{ flag(item.region) || '·' }}</span>
          <span class="tw-server-text"><span class="tw-server-name"><strong>{{ item.name }}</strong><PlatformMark :item="item" /></span><small class="mono">{{ address(item) || '—' }}</small></span>
          <span class="ob-dot" :data-tone="rowState(item)[0]">{{ rowState(item)[1] }}</span>
        </button>
      </div>
    </el-drawer>
  </div>
</template>
