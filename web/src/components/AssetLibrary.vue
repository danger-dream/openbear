<script setup>
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Archive, ArrowDownAZ, ArrowDownZA, ArrowLeft, ArrowUpDown, CalendarPlus, Check, ChevronRight, Clock3, Ellipsis, GripVertical, History, ListChecks, ListOrdered, Pin, Plus, RotateCcw, ScrollText, Search, SlidersHorizontal, X } from '@lucide/vue';
import draggable from 'vuedraggable';
import { Api, apiError } from '../api';
import { userStorage } from '../sessionBoundary.js';
import { usePageSubject } from '../assistant/pageRegistry.js';
import { dragAutoScrollOptions } from '../utils/dragScroll.js';
import { mobileSelectOptions } from '../mobileSelect.js';
import AdminPageHeader from './AdminPageHeader.vue';
import AssetMenu from './AssetMenu.vue';
import MobileAssetRow from './MobileAssetRow.vue';
import MobileAssetSheet from './MobileAssetSheet.vue';
import AssetEditor from './AssetEditor.vue';
import AssetReader from './AssetReader.vue';
import { useAssetDetail, useDocumentBodies } from './useMobileAssets.js';
import { assetTitle, grouped, libraries, matchSummary, matchesTab, reorderPayload, searchable, splitList, statuses, statusPatch } from './assetLibrary.js';
import './assetLibrary.css';
import '../mobile-assets.css';

const props = defineProps({
  kind: { type: String, required: true }, items: { type: Array, required: true }, archived: Boolean, tools: Boolean,
  loading: Boolean, loadError: String, reload: Function, refresh: Function, startEdit: Function, cancel: Function, save: Function,
  draft: Object, dirty: Boolean, saving: Boolean, refData: Object, keyPreview: String, tokenCount: Function,
});
const emit = defineEmits(['mobile-header-ready', 'update:archived', 'tools']);
const { kind } = props;
const library = libraries[kind];
const title = computed(() => props.archived ? '已归档' : props.tools ? '工具说明' : library.title);
const mode = ref('browse'), checked = ref([]), working = ref(false), scrollContainer = ref(null);
const busy = computed(() => working.value || props.saving || props.loading);
const editing = computed(() => !!props.draft);
const search = ref(''), query = computed(() => search.value.trim()), tab = ref('all');
const tabs = ['all', ...({mem: ['always', 'index', 'off'], doc: ['enabled','off'], secret: ['recent','stale','never']})[kind]];
const filter = ref({}), choices = ref({});
const orders = [
  ['manual', '自定义顺序', ListOrdered], ['updated', '最近修改', Clock3], ['created', '最近创建', CalendarPlus],
  ...(kind === 'secret' ? [['used', '上次使用', History]] : []),
  ['name', '名称升序', ArrowDownAZ], ['reverse', '名称降序', ArrowDownZA],
];
const orderKey = computed(() => `openbear.assets.order.${props.tools ? 'tools' : kind}.${props.archived ? 'archive' : 'list'}`);
function savedOrder() {
  try {
    const value = userStorage(localStorage).getItem(orderKey.value);
    if (orders.some(([key]) => key === value)) return value;
  } catch { /* The current view still works with storage disabled. */ }
  return props.archived ? 'updated' : 'manual';
}
const order = ref(savedOrder());
const orderLabel = computed(() => orders.find(([key]) => key === order.value)[1]);
function setOrder(key) {
  order.value = key;
  try { userStorage(localStorage).setItem(orderKey.value, key); } catch { /* Keep the choice in this view. */ }
}
const scope = computed(() => {
  const items = props.items.filter(item => !!item.archived === props.archived);
  return kind === 'mem' ? items.sort((a,b) => a.sort - b.sort || a.id - b.id) : items;
});
const groups = computed(() => [...new Set(scope.value.map(r => r.grp || ''))]);
const tags = computed(() => [...new Set(scope.value.flatMap(r => splitList(r.tags)))]);
const projects = computed(() => [...new Set(scope.value.flatMap(r => splitList(r.project)))]);
const activeFilters = computed(() => ['state', 'group', 'tags', 'project'].filter(key => key === 'group' ? filter.value.group != null : filter.value[key]?.length));
function filterLabel(key) {
  if (key === 'state') return statuses[filter.value.state];
  if (key === 'tags') return filter.value.tags.join('、');
  return filter.value[key] || '未分组';
}
const enabled = computed(() => scope.value.filter(r => r.enabled));
const always = computed(() => enabled.value.filter(r => r.expanded));
function tokens(items) { return items.reduce((n,r) => n + props.tokenCount(r.body), 0).toLocaleString(); }
const { bodies, pending, failed, index } = useDocumentBodies(scope, computed(() => kind === 'doc' && query.value));
const matches = computed(() => {
  const map = new Map();
  const {group, tags, project, state} = filter.value;
  for (const r of scope.value) {
    if (!matchesTab(kind, r, tab.value) || (group != null && (r.grp || '') !== group)) continue;
    if (state && !matchesTab(kind, r, state)) continue;
    if (tags?.length && !tags.every(t => splitList(r.tags).includes(t))) continue;
    if (project && !splitList(r.project).includes(project)) continue;
    const match = query.value ? matchSummary(assetTitle(r), searchable(kind, r, bodies.value.get(r.id)), query.value) : '';
    if (match !== null) map.set(r.id, match);
  }
  return map;
});
const layout = computed(() => grouped(scope.value.filter(r => matches.value.has(r.id)), kind, order.value));
const shown = computed(() => layout.value.flatMap(group => group.items));
const sections = ref([]), folded = ref(new Set());
const canFold = computed(() => mode.value === 'browse' && !hasFilter.value);
const isFolded = group => canFold.value && folded.value.has(group.key);
function toggleGroup(group) {
  if (isFolded(group)) folded.value.delete(group.key);
  else folded.value.add(group.key);
}
async function revealRow(row) {
  const group = layout.value.find(g => g.items.some(item => item.id === row.id));
  if (!group) return;
  folded.value.delete(group.key);
  await nextTick();
  scrollContainer.value?.querySelector(`[data-ob-key="${kind}:${row.id}"]`)?.scrollIntoView({block: 'nearest'});
}
function openFirst(event) {
  if (event.isComposing || mode.value !== 'browse') return;
  const first = layout.value.find(group => !isFolded(group));
  if (first) select(first.items[0]);
}
const { phone, open, id, selected, detail, error, loading: reading, read, select } = useAssetDetail(kind, shown, editing, scope);
const selectedRows = computed(() => shown.value.filter(r => checked.value.includes(r.id)));
const all = computed(() => !!shown.value.length && selectedRows.value.length === shown.value.length);
const hasFilter = computed(() => !!(query.value || tab.value !== 'all' || activeFilters.value.length));
const canDrag = computed(() => !props.archived && !busy.value && !editing.value && order.value === 'manual' && !hasFilter.value &&
  (mode.value === 'sort' || (mode.value === 'browse' && !phone.value)));
const itemDetails = r => kind === 'mem' ? {ref: r.ref || ''} : kind === 'secret' ? {tags: splitList(r.tags), lastUsedAt: r.last_used_at || 0} : {name: r.name};
usePageSubject(() => {
  if (editing.value || selected.value?.previewOnly) return [];
  const rows = mode.value === 'select' ? selectedRows.value : (selected.value && (!phone.value || open.value) ? [selected.value] : []);
  return rows.slice(0, 10).map(r => ({kind, id: r.id, label: assetTitle(r), role: mode.value === 'select' ? '已选中' : '正在查看', details: itemDetails(r)}));
});
watch(layout, groups => {
  // Dragging mutates the working lists; keep the ordered source for selection and no-op detection.
  sections.value = groups.map(group => ({...group, items: [...group.items]}));
  checked.value = checked.value.filter(value => matches.value.has(value));
}, {immediate: true});
watch([query, tab, filter, order], () => {
  checked.value = [];
  if (scrollContainer.value) scrollContainer.value.scrollTop = 0;
});
let beforeArchive, beforeSort;
const restoreTop = ref(null);
watch([restoreTop, () => props.loading, pending], ([top, loading, indexing]) => {
  if (top == null || loading || indexing) return;
  if (scrollContainer.value) scrollContainer.value.scrollTop = top;
  restoreTop.value = null;
}, {flush: 'post'});
function listPosition() {
  return {id: selected.value?.id, tab: tab.value, filter: filter.value, search: search.value, folded: folded.value, top: scrollContainer.value?.scrollTop || 0};
}
function restorePosition(previous) {
  id.value = previous.id;
  tab.value = previous.tab;
  filter.value = previous.filter;
  search.value = previous.search;
  folded.value = previous.folded;
  restoreTop.value = previous.top;
}
function switchArchive(backTo) {
  if (busy.value || mode.value !== 'browse') return;
  if (!props.archived) beforeArchive = listPosition();
  else if (backTo) beforeArchive = {...beforeArchive, tab: backTo, search: search.value, top: 0, filter: {}, id: null};
  emit('update:archived', !props.archived);
}
watch(orderKey, () => {
  open.value = false; id.value = null;
  folded.value = new Set();
  restoreTop.value = null;
  if (scrollContainer.value) scrollContainer.value.scrollTop = 0;
  order.value = savedOrder();
  checked.value = []; mode.value = 'browse';
  if (props.archived) { tab.value = 'all'; filter.value = {}; }
  else if (beforeArchive) {
    restorePosition(beforeArchive);
    beforeArchive = null;
  } else reset();
});
function reset() { search.value = ''; filter.value = {}; tab.value = 'all'; }
function setMode(value) {
  checked.value = [];
  if (value === 'sort') {
    beforeSort = listPosition();
    setOrder('manual'); reset();
  } else if (mode.value === 'sort' && beforeSort) {
    restorePosition(beforeSort);
    beforeSort = null;
  }
  mode.value = value;
}
function toggle(key) {
  checked.value = checked.value.includes(key) ? checked.value.filter(i => i !== key) : [...checked.value, key];
}
function selectTag(tag) {
  if (phone.value) open.value = false;
  filter.value = {...filter.value, tags: [tag]};
}
async function run(operation) {
  if (busy.value) return;
  working.value = true;
  try { await operation(); }
  catch (err) { if (err !== 'cancel' && err !== 'close') ElMessage.error(apiError(err)); }
  finally { working.value = false; }
}
function edit(item) {
  run(async () => {
    await props.startEdit(item);
    await nextTick();
    if (editing.value && phone.value) open.value = true;
  });
}
async function save() {
  if (busy.value) return;
  const row = props.draft;
  await props.save();
  await nextTick();
  if (editing.value || !row?.id) return;
  if (kind === 'doc' && query.value) bodies.value = new Map(bodies.value).set(row.id, row.content || '');
  if (!matches.value.has(row.id)) reset();
  if (scope.value.some(r => r.id === row.id)) {
    select(row);
    await revealRow(row);
  } else open.value = false;
}
const leaveGuard = inject('assetLeaveGuard', null);
function beforeUnload(event) {
  if (!editing.value || !props.dirty) return;
  event.preventDefault();
  event.returnValue = '';
}
watch(editing, active => {
  if (active) window.addEventListener('beforeunload', beforeUnload);
  else window.removeEventListener('beforeunload', beforeUnload);
  if (leaveGuard) leaveGuard.value = active ? async () => {
    if (props.saving) return false;
    let allowed = false;
    await props.cancel(() => { allowed = true; });
    return allowed;
  } : null;
});
onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', beforeUnload);
  if (leaveGuard) leaveGuard.value = null;
});
function close() {
  if (props.saving || working.value) return;
  if (!editing.value) { open.value = false; return; }
  const isNew = !props.draft.id;
  props.cancel(() => { if (isNew) open.value = false; });
}
const modify = {mem: 'updateEntry', secret: 'updateSecret', doc: 'updateDoc'}[kind];
const remove = {mem: 'deleteEntry', secret: 'deleteSecret', doc: 'deleteDoc'}[kind];
function change(action, batch = false) {
  const targets = batch ? selectedRows.value : [detail.value];
  if (!targets.length || !targets[0]) return;
  run(async () => {
    const what = batch ? `所选的 ${targets.length} 项` : `「${assetTitle(targets[0])}」`;
    const deleting = action === 'delete';
    if (deleting || (!batch && kind === 'doc' && ['archived','restore'].includes(action))) {
      const verb = deleting ? '删除' : action === 'restore' ? '恢复' : '归档';
      await ElMessageBox.confirm(`确定${verb}${what}？${deleting ? '此操作不可恢复。' : ''}`, `${verb}确认`, {type: 'warning', confirmButtonText: verb, cancelButtonText: '取消'});
    }
    const changingStatus = !deleting && !['archived', 'restore'].includes(action);
    let done = 0, restoredOff = 0;
    try {
      for (const target of targets) {
        const res = deleting ? await Api[remove](target.id) : await Api[modify](target.id, statusPatch(action));
        if (res?.ok === false) throw new Error(res.error || '操作失败');
        if (action === 'restore' && !(res?.item?.enabled ?? target.enabled)) restoredOff++;
        done++;
      }
      if (batch) setMode('browse');
      if (!changingStatus) open.value = false;
      else if (!batch) id.value = targets[0].id;
      if (action === 'restore') {
        const result = batch ? `已恢复 ${done} 项${restoredOff ? `，其中 ${restoredOff} 项仍为停用状态` : ''}`
          : `已恢复到列表，${restoredOff ? '仍为停用状态' : '当前已启用'}`;
        ElMessage.success(result);
      } else {
        const result = deleting ? '已删除' : statuses[action];
        if (batch) ElMessage.success(`${result} ${done} 项`);
        else if (action === 'index' || action === 'always') ElMessage.success(`${what}已设为「${result}」`);
        else ElMessage.success(changingStatus ? `${what}${result}` : result);
      }
    } finally {
      if (done) {
        await props.reload();
        if (!batch && changingStatus) await revealRow(targets[0]);
      }
    }
  });
}
const movableGroups = computed(() => layout.value.filter(group => !group.pinned).length > 1);
function allowGroupMove({relatedContext}) {
  return !relatedContext.element?.pinned;
}
function reorder() {
  if (!canDrag.value) return;
  const payload = reorderPayload(kind, sections.value);
  const previous = shown.value;
  if (payload.length !== previous.length || payload.every((row, i) => row.id === previous[i].id && row.grp === (previous[i].grp || ''))) return;
  if (selected.value) id.value = selected.value.id;
  run(async () => {
    try {
      const response = await Api.reorder(library.sort, payload);
      if (response?.ok === false) throw new Error(response.error || '排序保存失败');
      if (response?.updated != null && response.updated !== payload.length) throw new Error('列表已变化，请确认最新顺序');
    } finally { await props.reload(); }
  });
}
function move(group, position, by) {
  if (!canDrag.value) return;
  const [row] = group.items.splice(position, 1);
  group.items.splice(position + by, 0, row);
  reorder();
}
</script>

<template>
  <div class="asset-library" data-native-draft-guard>
    <section class="al-library" :class="{'al-tools': tools}" :inert="editing || (phone && open)">
      <AdminPageHeader :title="`${title}  ${shown.length}`" inline-actions @mobile-header-ready="emit('mobile-header-ready', $event)">
        <template #mobile-navigation><slot name="mobile-navigation" /></template>
        <template #actions>
          <template v-if="mode === 'browse'">
            <button v-if="tools || archived" type="button" class="al-btn al-icon" aria-label="返回列表" title="返回列表" :disabled="busy" @click="archived ? switchArchive() : emit('tools', false)"><ArrowLeft /></button>
            <AssetMenu label="排序" :button-class="`al-sort ${order !== 'manual' ? 'is-active' : ''}`" :disabled="busy">
              <template #toggle><ArrowUpDown /><span class="al-order-name">{{ order === 'manual' ? '排序' : orderLabel }}</span><span class="al-order-short">排序</span></template>
              <template #default="{close: dismiss}">
                <button v-for="[key, label, icon] in orders" :key="key" type="button" class="al-choice" :aria-pressed="order === key" @click="setOrder(key); dismiss()">
                  <component :is="icon" /><span class="al-grow">{{ label }}</span><Check v-if="order === key" />
                </button>
                <template v-if="!archived">
                  <hr />
                  <button type="button" class="al-choice" :disabled="!!loadError || scope.length < 2" @click="dismiss(); setMode('sort')"><GripVertical />手动调整顺序</button>
                </template>
              </template>
            </AssetMenu>
            <AssetMenu label="列表管理" button-class="al-icon" :disabled="busy">
              <template #toggle><Ellipsis /></template>
              <template #default="{close: dismiss}">
                <button type="button" class="al-choice" @click="dismiss(); setMode('select')"><ListChecks />批量选择</button>
                <button v-if="kind === 'mem' && !archived" type="button" class="al-choice" @click="dismiss(); emit('tools', !tools)"><ScrollText />{{ tools ? '长期记忆' : '工具说明' }}</button>
                <button type="button" class="al-choice" @click="dismiss(); refresh()"><RotateCcw />刷新</button>
              </template>
            </AssetMenu>
          </template>
        </template>
        <template #primary>
          <button v-if="mode !== 'browse'" type="button" class="al-btn al-solid" :disabled="busy" @click="setMode('browse')">完成</button>
          <button v-else-if="!archived" type="button" class="al-btn al-solid al-create" :disabled="busy || !!loadError" :aria-label="`新建${library.label}`" @click="edit(null)"><Plus />新建</button>
        </template>
      </AdminPageHeader>
      <div v-if="mode !== 'sort'" class="al-controls">
        <div class="al-search al-line">
          <Search /><input v-model="search" class="al-grow" inputmode="search" :placeholder="library.search" :aria-label="`搜索${library.label}`" autocomplete="off"
            @keydown.esc="search = ''" @keydown.enter="openFirst" />
          <button v-if="search" type="button" class="al-btn al-icon" aria-label="清空搜索" @click="search = ''"><X /></button>
          <span class="al-divider"></span>
          <AssetMenu label="筛选条件" :button-class="`al-icon ${activeFilters.length ? 'is-active' : ''}`" @open="choices = {...filter, tags: [...(filter.tags || [])]}">
            <template #toggle><SlidersHorizontal /></template>
            <template #default="{close: dismiss}">
              <div class="al-filter-form">
                <label v-if="kind === 'secret' && !archived" class="al-label">启用状态
                  <select v-model="choices.state" class="al-input" aria-label="启用状态">
                    <option :value="undefined">全部</option><option value="enabled">已启用</option><option value="off">已停用</option>
                  </select>
                </label>
                <label class="al-label">分组<select v-model="choices.group" class="al-input"><option :value="undefined">全部</option><option v-for="g in groups" :key="g" :value="g">{{ g || '未分组' }}</option></select></label>
                <div v-if="tags.length" class="al-label">标签
                  <el-select v-model="choices.tags" multiple filterable clearable :popper-options="mobileSelectOptions()" aria-label="按标签筛选" placeholder="全部">
                    <el-option v-for="t in tags" :key="t" :value="t" :label="t" />
                  </el-select>
                </div>
                <label v-if="projects.length" class="al-label">项目<select v-model="choices.project" class="al-input"><option :value="undefined">全部</option><option v-for="p in projects" :key="p" :value="p">{{ p }}</option></select></label>
                <div class="al-line"><span class="al-grow"></span><button type="button" class="al-btn" @click="filter = {}; dismiss()">重置</button><button type="button" class="al-btn al-solid" @click="filter = {...choices}; dismiss()">应用筛选</button></div>
              </div>
            </template>
          </AssetMenu>
        </div>
        <div class="al-tabs al-line">
          <button v-for="key in tabs" :key="key" type="button" class="al-btn" :aria-pressed="!archived && tab === key" :disabled="archived && (busy || mode !== 'browse')" :title="key === 'recent' ? '最近 7 天使用过' : undefined" @click="archived ? switchArchive(key) : tab = key">{{ statuses[key] }}</button>
          <button type="button" class="al-btn al-archive" :aria-pressed="archived" :disabled="busy || mode !== 'browse'" @click="switchArchive()"><Archive />已归档</button>
        </div>
        <div v-if="activeFilters.length" class="al-chips al-line">
          <button v-for="key in activeFilters" :key="key" type="button" class="al-btn" @click="filter = {...filter, [key]: undefined}">
            <X /><span class="al-cut">{{ filterLabel(key) }}</span>
          </button>
        </div>
        <div v-if="query && pending" class="al-hint" role="status">正在搜索文档正文…</div>
        <div v-else-if="query && failed" class="al-hint" role="alert">部分正文读取失败 <button type="button" class="al-btn" @click="index">重试</button></div>
      </div>
      <div v-if="mode === 'select'" class="al-selection al-line">
        <label class="al-line"><input type="checkbox" :checked="all" :disabled="busy || !shown.length" @change="checked = all ? [] : shown.map(r => r.id)" />全选</label>已选 {{ selectedRows.length }} 项
      </div>
      <div v-if="mode === 'sort'" class="al-hint">拖动手柄调整条目或分组，松开后自动保存。</div>
      <div ref="scrollContainer" class="al-list al-scroll" :aria-busy="loading">
        <div v-if="loadError" role="alert" class="al-empty">加载失败：{{ loadError }}<button type="button" class="al-btn al-outline" :disabled="loading" @click="reload()">重试</button></div>
        <div v-else-if="!shown.length" class="al-empty">
          <template v-if="loading || (query && pending)">正在读取…</template>
          <template v-else-if="hasFilter">
            {{ archived ? '归档中没有匹配的' : '没有匹配的' }}{{ library.label }}
            <button v-if="query && !archived && mode === 'browse'" type="button" class="al-btn al-outline" :disabled="busy" @click="switchArchive()"><Archive />在归档中搜索</button>
            <button type="button" class="al-btn" @click="reset">清除搜索和筛选</button>
          </template>
          <template v-else>{{ archived ? '暂无已归档的' + library.label : '暂无' + library.label }}</template>
        </div>
        <draggable v-else v-model="sections" item-key="key" handle=".group-handle" :move="allowGroupMove" :animation="160" v-bind="dragAutoScrollOptions" :scroll="scrollContainer" :disabled="!canDrag" @end="reorder">
          <template #item="{element: group}">
            <section class="al-group">
              <div class="al-group-heading al-line" :class="{'is-pinned': group.pinned}">
                <span v-if="canDrag && !group.pinned && movableGroups" class="group-handle" :class="{'al-quick-grip': mode === 'browse'}" title="拖动调整分组顺序"><GripVertical /></span>
                <button type="button" class="al-group-label al-line" :disabled="!canFold" :aria-expanded="!isFolded(group)" @click="toggleGroup(group)">
                  <ChevronRight v-if="canFold" class="al-group-chevron" /><Pin v-if="group.pinned" />
                  <span class="al-cut">{{ group.name || '未分组' }}</span><span>{{ group.items.length }}</span>
                </button>
              </div>
              <draggable v-show="!isFolded(group)" v-model="group.items" item-key="id" handle=".drag-handle" :animation="160" v-bind="dragAutoScrollOptions" :scroll="scrollContainer"
                :disabled="!canDrag" :group="group.pinned ? 'assets-pinned' : 'assets-' + kind" class="al-rows" @end="reorder">
                <template #item="{element: item, index: position}">
                  <MobileAssetRow :item="item" :kind="kind" :mode="mode" :quick-drag="canDrag && mode === 'browse'" :active="!phone && selected?.id === item.id" :selected="checked.includes(item.id)" :busy="busy"
                    :query="query" :match="matches.get(item.id)" :first="position === 0" :last="position === group.items.length - 1"
                    @select="toggle(item.id)" @open="select(item)" @move="move(group, position, $event)" />
                </template>
              </draggable>
            </section>
          </template>
        </draggable>
      </div>
      <div v-if="mode === 'select'" class="al-batch al-line">
        <button v-for="action in (archived ? ['restore','enabled','delete'] : ['archived','enabled','off','delete'])" :key="action" type="button" class="al-btn" :class="{'al-danger': action === 'delete'}"
          :disabled="busy || !selectedRows.length" @click="change(action, true)">{{ {restore:'恢复', archived:'归档', enabled:'启用', off:'停用', delete:'删除'}[action] }}</button>
      </div>
      <div v-else-if="items[0]?.previewOnly" class="al-hint" role="status">上次查看 · 正在更新…</div>
      <AssetMenu v-else-if="kind === 'mem' && !archived" label="记忆用量" button-class="al-usage" placement="top-start">
        <template #toggle><Pin />始终携带 {{ always.length }} 条 · 每轮约 {{ tokens(always) }} Tokens</template>
        <template #default><div class="al-hint">已启用 {{ enabled.length }} 条，共约 {{ tokens(enabled) }} Tokens。<br />其中 {{ always.length }} 条始终携带，正文每轮约 {{ tokens(always) }} Tokens。</div></template>
      </AssetMenu>
    </section>
    <MobileAssetSheet :phone="phone" :open="open" :title="title" :busy="busy" :editing="editing" @close="close">
      <AssetEditor v-if="editing" :kind="kind" :items="items" :draft="draft" :saving="saving" :dirty="dirty" :ref-data="refData" :key-preview="keyPreview" @save="save" @cancel="close" />
      <AssetReader v-else-if="detail" :key="detail.id" :kind="kind" :item="detail" :phone="phone" :busy="busy || mode !== 'browse'" :query="query" :tokens="tokenCount?.(detail.body)"
        @edit="edit(detail)" @close="close" @change="change" @tag="selectTag" />
      <template v-else>
        <div v-if="phone" class="al-toolbar al-line"><button type="button" class="al-btn al-icon" aria-label="关闭详情" @click="close"><X /></button></div>
        <div v-if="error" class="al-empty" role="alert">{{ error }}<button type="button" class="al-btn al-outline" @click="read">重试</button></div>
        <div v-else class="al-empty">{{ reading || loading ? '正在读取…' : `没有可显示的${library.label}` }}</div>
      </template>
    </MobileAssetSheet>
  </div>
</template>
