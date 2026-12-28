<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { Blocks, ChartColumn, Check, ClipboardPaste, Copy, Download, GripVertical, Info, Network, Plus, RefreshCw, Settings2, SquarePen, Star, Trash2, Zap } from '@lucide/vue';

const props = defineProps({ menu: Object, providers: Array, source: String, catalog: Object, busy: Boolean,
  testing: Boolean, copied: String, refreshing: Boolean });
const emit = defineEmits(['close', 'choose']);
const panel = ref(null);
const entries = computed(() => {
  const { kind, provider: p, model: m, expanded } = props.menu;
  const item = (key, icon, label, disabled = false, extra = {}) => ({ key, icon, label, disabled, ...extra });
  const create = item('new-channel', Plus, '添加渠道');
  const manage = item('manage', Settings2, '管理渠道与默认模型');
  const list = props.providers;
  const label = v => v.name + (v.enabled ? '' : '（已停用）');
  if (kind === 'sources') return [
    item('source', Network, '全部渠道', false, { checked: !props.source, name: '' }),
    ...list.map(v => item('source', null, label(v), false, { name:v.name, checked:v.name === props.source })),
    null, create, manage,
  ];
  if (kind === 'add') return list.map(v => item('new-model', Plus, label(v), v.pending || !!v.readError, { provider:v }));
  if (kind === 'model') return [
    item('edit-model', SquarePen, '编辑模型', false, { shortcut: document.documentElement.classList.contains('obd-mac') ? '↩' : 'Enter' }),
    item('probe', Zap, '测试模型', props.testing), item('primary', Star, '设为全局默认模型', m.primary || !p.enabled), null,
    item('sync', RefreshCw, '同步元数据', !props.catalog.available), item('copy', Copy, '复制元数据'),
    item('paste', ClipboardPaste, '粘贴元数据', !props.copied || props.copied === m.fullname), null,
    item('details', Info, expanded ? '收起详细参数' : '查看详细参数'), item('delete-model', Trash2, '删除模型', m.primary),
  ];
  const actions = [];
  if (p) {
    const pending = p.pending || !!p.readError;
    if (kind !== 'global') actions.push(item('new-model', Plus, '添加模型', pending));
    actions.push(item('pull', Download, '拉取模型', pending), item('batch', RefreshCw, '批量同步元数据', !p.models.length || !props.catalog.available),
      item('order', GripVertical, '调整模型顺序', p.models.length < 2), null,
      item('test-channel', Zap, '测试渠道', !p.models.length || props.testing), item('stats', ChartColumn, '调用统计'),
      item('edit-channel', SquarePen, '编辑渠道', pending), item('delete-channel', Trash2, '删除渠道', pending || p.primary));
  }
  if (kind === 'global') {
    if (p) actions.push(null);
    const count = props.catalog.modelCount;
    actions.push(create, manage, item('refresh', RefreshCw, '刷新渠道与统计'),
      item('catalog', Blocks, props.refreshing ? '刷新中…' : `刷新模型目录（${count != null ? count + ' 项' : props.catalog.available ? '已缓存' : '未就绪'}）`, props.refreshing));
  }
  return actions;
});
function keydown(e) {
  const items = [...panel.value.querySelectorAll('button:enabled')];
  const index = items.indexOf(document.activeElement);
  if (['Escape','Tab'].includes(e.key)) { e.preventDefault(); emit('close', true); return; }
  const pos = { Home:0, End:items.length - 1, ArrowUp:index - 1, ArrowDown:index + 1 }[e.key];
  if (pos == null) return;
  e.preventDefault();
  items[(pos + items.length) % items.length]?.focus();
}
function outside(e) {
  if (panel.value?.contains(e.target) || (e.type === 'pointerdown' && props.menu.anchor.contains(e.target))) return;
  emit('close');
}
onMounted(() => {
  const el = panel.value, { anchor, point } = props.menu;
  const edge = el.offsetParent.getBoundingClientRect(), rect = anchor.getBoundingClientRect();
  const left = point?.x ?? (rect.left + el.offsetWidth > edge.right - 7 ? rect.right - el.offsetWidth : rect.left);
  const down = point?.y ?? rect.bottom + 3, up = (point?.y ?? rect.top - 3) - el.offsetHeight;
  const y = down + el.offsetHeight > edge.bottom - 6 && up > edge.top ? up : down;
  el.style.left = Math.max(5, Math.min(left - edge.left, edge.width - el.offsetWidth - 5)) + 'px';
  el.style.top = Math.max(5, Math.min(y - edge.top, edge.height - el.offsetHeight - 5)) + 'px';
  const initial = el.querySelector('[aria-checked=true]') || el.querySelector('button:enabled');
  (initial || el).focus({preventScroll:true});
  if (initial && initial.offsetTop + initial.offsetHeight > el.clientHeight) el.scrollTop = initial.offsetTop - 5;
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('scroll', outside, true);
  window.addEventListener('resize', outside);
});
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', outside, true);
  document.removeEventListener('scroll', outside, true);
  window.removeEventListener('resize', outside);
});
</script>

<template>
  <div ref="panel" role="menu" tabindex="-1" class="cw-menu" :aria-label="menu.title" @keydown.stop="keydown" @contextmenu.prevent>
    <div v-if="menu.heading" class="cw-menu-name" :title="menu.heading">{{ menu.heading }}</div>
    <template v-for="(item, index) in entries" :key="index">
      <hr v-if="!item" />
      <button v-else type="button" tabindex="-1" :role="item.checked == null ? 'menuitem' : 'menuitemradio'" :aria-checked="item.checked"
        :class="{danger:item.key.startsWith('delete')}" :disabled="busy || item.disabled" :title="item.label" :aria-label="item.label" @click="emit('choose', item)">
        <component v-if="item.icon" :is="item.icon" class="ob-action-icon" aria-hidden="true" /><i v-else />
        <span>{{ item.label }}</span>
        <Check v-if="item.checked" class="ob-action-icon" aria-hidden="true" /><kbd v-else-if="item.shortcut">{{ item.shortcut }}</kbd>
      </button>
    </template>
  </div>
</template>

<style scoped>
.cw-menu { position:absolute; z-index:15; background:var(--ob-floating-control); border:1px solid var(--ob-border-strong); box-shadow:var(--ob-shadow-popover); border-radius:7px; padding:4px; width:max-content; min-width:min(200px,90%); max-width:min(330px,calc(100% - 10px)); max-height:calc(100% - 10px); overflow:auto; scrollbar-width:thin; overscroll-behavior:contain; }
.cw-menu button { display:flex; width:100%; gap:12px; justify-content:flex-start; padding:4px 10px; min-height:31px; color:var(--ob-text); }
.cw-menu-name, button span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
.cw-menu-name { font-size:var(--ob-size-caption); color:var(--ob-text-subtle); font-weight:var(--ob-weight-medium); padding:3px 10px 6px; }
i { width:var(--ob-icon-inline); flex:none; }
kbd, button svg:last-child { margin-left:auto; font:inherit; color:var(--ob-text-subtle); }
button.danger { color:var(--ob-danger); }
hr { border-top:1px solid var(--ob-border); margin:4px 6px; }
.cw-menu:not(:has(button:hover)) button:focus { background:var(--ob-hover); outline:none; }
html.obd-mac .cw-menu button { min-height:26px; padding-block:3px; }
html.obd-mac .cw-menu:not(:has(button:hover)) button:focus, html.obd-mac .cw-menu button:enabled:hover { color:var(--ob-text-inverse); background:var(--ob-blue); }
html.obd-mac button:is(:hover,:focus) kbd { color:inherit; }
html.obd-linux .cw-menu { border-radius:10px; padding:6px; }
html.obd-linux .cw-menu button { min-height:35px; }
</style>
