<script setup>
import {computed, nextTick, onBeforeUnmount, ref, watch} from 'vue';
import {ArrowDown, ArrowUp, ArrowUpRight, ChevronRight, Ellipsis, FolderInput, GripVertical, Pencil, Plus, SlidersHorizontal, Trash2} from '@lucide/vue';
import draggable from 'vuedraggable';
import ConversationSheet from '../views/consoleView/ConversationSheet.vue';
import SiteIcon from './SiteIcon.vue';
import RailIcon from './RailIcon.vue';
import {siteIcons, siteUrl} from './sidebarShortcuts.js';

const props = defineProps({layout:{type:Object, required:true}, active:String, sidebarOpen:Boolean});
const emit = defineEmits(['select', 'open']);
const trigger = ref(null), menu = ref(null), target = ref(null), position = ref({});
const opened = ref(false), sheet = ref(false), draft = ref(null), group = ref('main');
const error = ref(''), removing = ref(false), address = ref(null), preview = ref('');
const title = computed(() => !draft.value ? '整理快捷栏' : draft.value.key ? '编辑站点' : '添加站点');
const inMore = item => props.layout.more.some(i => i.key === item.key);
const previewKey = computed(() => props.layout.sites?.find(s => s.key === draft.value?.key && s.url === preview.value && s.icon === 'auto')?.key);
const animation = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 140;
let anchor, returnToList = false;
function positionMenu() {
  if (!anchor?.isConnected || !menu.value) return close();
  const rect = anchor.getBoundingClientRect();
  const panel = menu.value.getBoundingClientRect();
  position.value = {left:`${Math.max(8, Math.min(rect.right + 14, innerWidth - panel.width - 8))}px`,
    top:`${Math.max(8, Math.min(rect.top, innerHeight - panel.height - 8))}px`};
}
function outside(event) {
  if (!menu.value?.contains(event.target) && !anchor?.contains(event.target)) close();
}
function close(focus = false) {
  opened.value = false;
  if (focus) (anchor?.isConnected ? anchor : trigger.value)?.focus({preventScroll:true});
}
function show(event, item = null) {
  if (item?.key === 'console') return;
  emit('open');
  anchor = menu.value?.contains(event.currentTarget) ? trigger.value : event.currentTarget;
  target.value = item;
  opened.value = true;
  nextTick(() => {
    positionMenu();
    menu.value?.querySelector('button,a')?.focus({preventScroll:true});
  });
}
function menuKey(event) {
  if (!['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return;
  event.preventDefault();
  const buttons = [...menu.value.querySelectorAll('button,a')];
  const index = buttons.indexOf(document.activeElement) + (event.key === 'ArrowDown' ? 1 : -1);
  buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index+buttons.length)%buttons.length]?.focus();
}
watch(opened, (value, _, cleanup) => {
  if (!value) return;
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('focusin', outside, true);
  window.addEventListener('resize', positionMenu);
  cleanup(() => {
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('focusin', outside, true);
    window.removeEventListener('resize', positionMenu);
  });
});
watch([() => props.active, () => props.sidebarOpen], () => close());
function launch(item) {
  if (item.external) return void nextTick(() => close());
  close();
  emit('select', item.key);
}
function manage() {
  close();
  draft.value = null;
  sheet.value = true;
}
function edit(item) {
  returnToList = sheet.value;
  close();
  draft.value = item ? {...item} : {url:'', label:'', icon:'auto', external:false, keep:true};
  group.value = item && inMore(item) ? 'more' : 'main';
  error.value = '';
  removing.value = false;
  sheet.value = true;
  nextTick(() => address.value?.focus({preventScroll:true}));
}
function finish() {
  if (returnToList) manage();
  else sheet.value = false;
}
function submit() {
  if (draft.value.key && !props.layout.sites.some(site => site.key === draft.value.key)) {
    error.value = '该站点已被移除，无法保存。你可以复制当前内容后重新添加。';
    return;
  }
  if (!props.layout.save(draft.value, group.value)) {
    error.value = '请输入有效的 HTTP 或 HTTPS 网址，地址中不能包含账号或密码。';
    address.value?.focus();
    return;
  }
  finish();
}
function transfer(item) {
  props.layout.move(item, inMore(item) ? 'main' : 'more');
  close();
}
function change(name, event) {
  if (event.moved) props.layout.reorder(name, event.moved.oldIndex, event.moved.newIndex);
  if (event.added) props.layout.move(event.added.element, name, event.added.newIndex);
}
let timer;
watch(() => draft.value?.url, url => {
  clearTimeout(timer);
  preview.value = '';
  if (url) timer = setTimeout(() => { preview.value = url; }, 500);
});
onBeforeUnmount(() => clearTimeout(timer));
defineExpose({show});
</script>

<template>
  <button ref="trigger" type="button" class="theme-entry rail-more" title="更多" aria-label="更多" aria-haspopup="dialog"
          :aria-expanded="opened" :class="{'is-active':opened || layout.more.some(item => item.key === active)}"
          @click="opened ? close() : show($event)"><Ellipsis :size="19"/></button>
  <Teleport to="body">
    <div v-if="opened" ref="menu" role="dialog" aria-label="快捷栏菜单" class="shortcut-menu" :style="position"
         @keydown.esc.stop.prevent="close(true)" @keydown="menuKey">
      <div class="shortcut-heading">{{ target?.label || '更多' }}</div>
      <template v-if="target">
        <button type="button" @click="transfer(target)"><FolderInput/>{{ inMore(target) ? '移回快捷栏' : '收到更多' }}</button>
        <button v-if="target.url" type="button" @click="edit(target)"><Pencil/>编辑站点</button>
      </template>
      <template v-else>
        <p v-if="!layout.more.length">还没有收起的入口。<br>在「整理快捷栏」中选择要收起的图标。</p>
        <draggable v-else :model-value="layout.more" item-key="key" handle=".shortcut-grip" :animation="animation" @change="change('more', $event)">
          <template #item="{element:item}">
            <div class="shortcut-row" :class="{'is-current':active === item.key}">
              <component :is="item.external ? 'a' : 'button'" v-bind="item.external ? {href:item.url, target:'_blank', rel:'noopener noreferrer'} : {type:'button'}"
                         @click="launch(item)" @contextmenu.prevent="show($event,item)">
                <SiteIcon v-if="item.url" :item="item"/><RailIcon v-else :item="item.key"/>
                <span>{{ item.label }}</span><ArrowUpRight v-if="item.external"/>
              </component>
              <GripVertical class="shortcut-grip" aria-hidden="true"/>
            </div>
          </template>
        </draggable>
        <hr>
        <button type="button" @click="edit()"><Plus/>添加站点<ChevronRight/></button>
      </template>
      <button type="button" @click="manage"><SlidersHorizontal/>整理快捷栏<ChevronRight v-if="!target"/></button>
    </div>
  </Teleport>
  <ConversationSheet v-model="sheet" :title="title" panel-class="shortcut-sheet" @opened="address?.focus({preventScroll:true})" @closed="trigger?.focus({preventScroll:true})">
    <div v-if="!draft" class="shortcut-editor">
      <div class="shortcut-lists">
        <template v-for="name in ['main','more']" :key="name">
          <div class="shortcut-heading">{{ name === 'main' ? '快捷栏' : '更多' }} · {{ layout[name].length }}</div>
          <draggable :model-value="layout[name]" :group="'openbear-shortcuts'" item-key="key" class="shortcut-list"
                     :animation="animation" handle=".shortcut-grip" :move="e => e.draggedContext.element.key !== 'console' || e.from === e.to"
                     @change="change(name, $event)">
            <template #item="{element:item, index}">
              <div class="shortcut-row" :data-key="item.key">
                <GripVertical class="shortcut-grip" aria-hidden="true"/>
                <SiteIcon v-if="item.url" :item="item"/><RailIcon v-else :item="item.key"/>
                <span :title="item.label">{{ item.label }}</span>
                <button v-if="item.url" type="button" :aria-label="`编辑 ${item.label}`" title="编辑站点" @click="edit(item)"><Pencil/></button>
                <button type="button" :aria-label="`上移 ${item.label}`" title="上移" :disabled="!index" @click="layout.reorder(name,index,index-1)"><ArrowUp/></button>
                <button type="button" :aria-label="`下移 ${item.label}`" title="下移" :disabled="index === layout[name].length - 1" @click="layout.reorder(name,index,index+1)"><ArrowDown/></button>
                <button type="button" class="move-shortcut" :disabled="item.key === 'console'" @click="transfer(item)">{{ item.key === 'console' ? '固定' : name === 'main' ? '收起' : '移回' }}</button>
              </div>
            </template>
            <template #footer><p v-if="!layout[name].length">把不常用的入口拖到这里。</p></template>
          </draggable>
        </template>
      </div>
      <footer><button type="button" @click="edit()"><Plus/>添加站点</button><button type="button" class="primary" @click="sheet=false">完成</button></footer>
    </div>
    <form v-else class="shortcut-editor" @submit.prevent="submit">
      <div class="shortcut-form">
        <label>网址<input ref="address" v-model.trim="draft.url" type="text" inputmode="url" placeholder="https://example.com" autocomplete="off" @input="error=''"/></label>
        <p v-if="error" class="danger" role="alert">{{ error }}</p>
        <label>名称<input v-model="draft.label" type="text" maxlength="64" :placeholder="siteUrl(draft.url)?.hostname || '默认使用站点域名'"/></label>
        <div class="shortcut-options" role="group" aria-label="图标"><span>图标</span>
          <button v-for="(label,icon) in siteIcons" :key="icon" type="button" :aria-label="label" :title="label" :aria-pressed="draft.icon === icon" @click="draft.icon=icon">
            <SiteIcon :item="{icon,url:preview,key:previewKey}"/>{{ icon === 'auto' ? '自动' : '' }}
          </button>
        </div>
        <div class="shortcut-options" role="group" aria-label="放在"><span>放在</span>
          <button type="button" :aria-pressed="group === 'main'" @click="group='main'">快捷栏</button>
          <button type="button" :aria-pressed="group === 'more'" @click="group='more'">更多</button>
        </div>
        <hr>
        <label class="shortcut-toggle"><span>用外部浏览器打开</span><input v-model="draft.external" type="checkbox"/></label>
        <label class="shortcut-toggle"><span>保留页面状态<small>{{ draft.external ? '页面由外部浏览器管理。' : '切换入口再回来时，继续停留在上次的位置。' }}</small></span><input v-model="draft.keep" type="checkbox" :disabled="draft.external"/></label>
      </div>
      <footer>
        <button v-if="draft.key" type="button" class="danger" @click="removing ? (layout.remove(draft.key), finish()) : removing=true"><Trash2/>{{ removing ? '确认移除' : '移除' }}</button>
        <button type="button" class="cancel" @click="finish">取消</button><button type="submit" class="primary">{{ draft.key ? '保存' : '添加' }}</button>
      </footer>
    </form>
  </ConversationSheet>
</template>

<style scoped>
.shortcut-menu, .shortcut-editor { color:var(--ob-text); font-size:var(--ob-size-control); line-height:var(--ob-line-control); -webkit-app-region:no-drag; }
.shortcut-menu { position:fixed; z-index:3200; width:min(284px, 100vw - 20px); padding:6px; background:var(--ob-surface); border:1px solid var(--ob-border-strong); border-radius:14px; box-shadow:var(--ob-shadow-popover); max-height:min(420px, var(--mobile-viewport-height, 100dvh) - 16px); overflow:auto; overscroll-behavior:contain; }
.shortcut-heading, .shortcut-toggle small { color:var(--ob-text-subtle); font-size:var(--ob-size-caption); line-height:var(--ob-line-caption); overflow-wrap:anywhere; }
.shortcut-heading { padding:6px 10px; }
.shortcut-menu p, .shortcut-editor p { color:var(--ob-text-subtle); margin:5px 10px 10px; }
.shortcut-menu hr, .shortcut-editor hr { border:0; border-top:1px solid var(--ob-border); margin:5px 0; }
.shortcut-menu :is(button,a), .shortcut-editor button { display:flex; gap:8px; align-items:center; border-radius:8px; color:inherit; background:none; padding:0 9px; min-height:34px; cursor:pointer; font:inherit; border:0; white-space:nowrap; text-decoration:none; }
.shortcut-menu :is(button,a) { width:100%; }
.shortcut-menu > button svg:last-child:not(:first-child) { margin-left:auto; color:var(--ob-text-subtle); }
.shortcut-menu svg, .shortcut-editor svg { flex:none; width:var(--ob-icon-toolbar); height:var(--ob-icon-toolbar); stroke-width:var(--ob-icon-stroke); }
.shortcut-row { display:flex; align-items:center; border-radius:8px; min-height:38px; }
.shortcut-row span { flex:1; min-width:0; text-overflow:ellipsis; overflow:hidden; white-space:nowrap; text-align:left; margin-inline:5px; }
.shortcut-menu .shortcut-row :is(a,button) { flex:1; min-width:0; }
.shortcut-row .shortcut-grip { color:var(--ob-text-muted); width:28px; height:32px; padding:6px; cursor:grab; touch-action:none; }
.shortcut-menu :is(a,button):focus-visible, .shortcut-editor :is(button,input):focus-visible { outline:2px solid var(--ob-blue); outline-offset:-2px; }
.shortcut-menu .is-current, .shortcut-editor button[aria-pressed=true] { background:var(--ob-selected); }
.shortcut-editor { display:flex; flex-direction:column; max-height:calc(var(--mobile-viewport-height, 100dvh) - 144px - env(safe-area-inset-bottom, 0px)); }
.shortcut-lists, .shortcut-form { overflow:auto; scrollbar-width:thin; overscroll-behavior:contain; padding:4px 2px 10px; }
.shortcut-list { min-height:38px; }
.shortcut-list .shortcut-row button { padding-inline:7px; }
.shortcut-editor button.move-shortcut { color:var(--ob-blue); }
.shortcut-editor button:disabled { opacity:.45; cursor:default; }
.shortcut-editor footer, .shortcut-options, .shortcut-toggle { display:flex; flex:none; align-items:center; gap:5px; }
.shortcut-editor footer { padding-top:12px; border-top:1px solid var(--ob-border); justify-content:space-between; }
.shortcut-editor .primary { background:var(--ob-text); color:var(--ob-text-inverse); padding-inline:16px; }
.shortcut-editor .cancel { margin-left:auto; }
.shortcut-editor .danger { color:var(--ob-danger); }
.shortcut-form { display:flex; flex-direction:column; gap:14px; }
.shortcut-form input[type=text] { display:block; width:100%; margin-top:5px; padding:8px 10px; border-radius:8px; border:1px solid var(--ob-border-strong); background:var(--ob-bg); color:var(--ob-text); }
.shortcut-options span, .shortcut-toggle span { margin-right:auto; }
.shortcut-toggle { cursor:pointer; min-height:32px; }
.shortcut-toggle small { display:block; margin-top:4px; }
.shortcut-toggle input { appearance:none; width:34px; height:20px; flex:none; border-radius:14px; padding:3px; background:var(--ob-text-muted); cursor:pointer; }
.shortcut-toggle input:checked:enabled { background:var(--ob-blue); }
.shortcut-toggle input::before { content:''; display:block; height:14px; width:14px; border-radius:50%; background:var(--ob-switch-thumb); }
.shortcut-toggle input:checked:enabled::before { transform:translateX(14px); }
.shortcut-toggle input:disabled { opacity:.45; cursor:default; }
@media (hover:hover) {
  .shortcut-menu > button:hover, .shortcut-row:hover, .shortcut-editor button:not(.primary):enabled:hover { background:var(--ob-hover); }
}
@media (max-width:760px) {
  .shortcut-menu :is(button,a), .shortcut-editor button, .shortcut-toggle { min-height:44px; }
  .shortcut-options { gap:1px; flex-wrap:wrap; }
  .shortcut-options button, .shortcut-list .shortcut-row button { padding-inline:10px; min-width:40px; justify-content:center; }
  .shortcut-form input[type=text] { font-size:16px; }
  .shortcut-editor { max-height:calc(var(--mobile-viewport-height, 100dvh) - 126px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px)); }
}
</style>
