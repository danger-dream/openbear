<script setup>
import {computed, nextTick, onActivated, onDeactivated, reactive, ref, watch} from 'vue';
import {ArrowUp, Cable, ChevronDown, ListChecks, ListFilter, Power, RefreshCw, RotateCcw, Search, Send, X} from '@lucide/vue';
import {ElMessage} from 'element-plus';
import {Api, apiError} from '../../api.js';
import {authMode} from '../../authMode.js';
import {useDraftGuard} from '../desktopAdmin/useAdminPage.js';
import FieldSummary from './FieldSummary.vue';
import SettingEditor from './SettingEditor.vue';
import ExtensionDefaults from './ExtensionDefaults.vue';
import {useConfigNavigation} from './useConfigNavigation.js';
import './system.css';

const props = defineProps({
  catalog: Array, target: Object, models: Array, extensions: Object,
  loaded: Boolean, loading: Boolean, restarting: Boolean, loadError: String, commit: Function, namingPlan: Function,
  testingNotification: Boolean, testingBrowser: Boolean, browserProbe: Object,
});
const emit = defineEmits(['refresh', 'reactivate', 'restart', 'extensions', 'probe', 'notify']);
const controller = computed(() => authMode.value === 'controller');
const query = ref(''), modifiedOnly = ref(false), descriptions = ref(true);
const expanded = reactive(new Set()), extensionOpen = ref(false);
const drafts = reactive(new Map()), editing = ref(''), error = ref(''), saving = ref('');
const suspended = ref(false);
const busy = computed(() => suspended.value || Boolean(saving.value) || props.loading);
const {flow, outline, search, current, group, scheduleFollow, jump, find, keepPosition} =
  useConfigNavigation(props, resetFilters, expanded, extensionOpen);

// Protect drafts hidden by search or another KeepAlive tab, too.
useDraftGuard(() => drafts.size > 0);
// Disabling the picker closes its body-teleported model panel on tab switches.
onDeactivated(() => { suspended.value = true; });
onActivated(() => {
  if (suspended.value) emit('reactivate');
  suspended.value = false;
});

const extensionsKey = data => JSON.stringify([data?.default?.explicit, data?.default?.autoAllow, data?.extensions?.filter(x => x.enabled).map(x => x.key)]);
const extensionsBefore = ref(null);
const extensionsChanged = computed(() => extensionsBefore.value !== null && extensionsKey(props.extensions) !== extensionsBefore.value);
async function updateExtensions(value) {
  if (busy.value) return;
  saving.value = 'sys-ext';
  try {
    const data = await Api.updateFolderExtensions('__system', value);
    if (data?.ok === false) throw new Error(data.error || '保存失败');
    extensionsBefore.value ??= extensionsKey(props.extensions);
    emit('extensions', data);
  } catch (e) { ElMessage.error(apiError(e)); }
  finally { saving.value = ''; }
}

// Search metadata, never current values. Include the same short terms as the
// main settings search, and allow tokens to match across title and group.
const terms = computed(() => query.value.toLowerCase().trim().split(/\s+/).filter(Boolean));
function matches(...text) {
  const haystack = text.join(' ').toLowerCase();
  return terms.value.every(term => haystack.includes(term));
}
function visible(field, domain, section) {
  if (modifiedOnly.value && !field.modified && !drafts.has(field.path) && editing.value !== field.path) return false;
  return !terms.value.length || matches(domain.title, section.title, field.path, field.title, field.desc, field.unit, field.effect,
    field.path.startsWith('rath.') ? '子任务' : '', field.path === 'contextManagement.defaultStrategy' ? '上下文策略' : '',
    field.path === 'updates.prerelease' ? 'beta rc' : '');
}
const books = computed(() => props.catalog.map(domain => {
  const sections = domain.sections.map(section => ({...section,
    fields: section.fields.filter(field => visible(field, domain, section)),
  })).filter(section => section.fields.length);
  if (domain.key === 'tools' && (!modifiedOnly.value || extensionsChanged.value)
      && matches(domain.title, '新会话默认扩展 系统默认 自动允许模型开启扩展 extensions token')) {
    sections.unshift({key: 'sys-ext', title: '新会话默认扩展', fields: []});
  }
  const count = sections.reduce((n, section) => n + section.fields.length, 0);
  return {...domain, sections, count};
}).filter(domain => domain.sections.length));
const count = computed(() => books.value.reduce((n, book) => n + book.count, 0));
const waiting = computed(() => props.catalog.flatMap(d => d.sections).flatMap(s => s.fields)
  .filter(field => field.modified && field.effect === '需要重启').length);
const filtered = computed(() => Boolean(terms.value.length || modifiedOnly.value));
watch([query, modifiedOnly], () => {
  editing.value = '';
  flow.value.scrollTop = 0;
  if (outline.value) outline.value.scrollTop = 0;
  scheduleFollow();
}, {flush: 'post'});
function resetFilters() {
  query.value = '';
  modifiedOnly.value = false;
  editing.value = '';
}
function selectAnchor(event, kind) {
  jump(kind, event.target.value);
  event.target.value = '';
}
function changeDescriptions() {
  keepPosition(() => { descriptions.value = !descriptions.value; });
}
function toggleDetails(path) {
  if (expanded.has(path)) {
    expanded.delete(path);
    if (editing.value === path) editing.value = '';
  } else expanded.add(path);
}
function draft(field) {
  return drafts.has(field.path) ? drafts.get(field.path) : field.value;
}
function updateDraft(field, value) {
  error.value = '';
  const same = Array.isArray(value) ? JSON.stringify(value) === JSON.stringify(field.value) : String(value) === String(field.value);
  if (same) drafts.delete(field.path);
  else drafts.set(field.path, value);
}
async function edit(path) {
  if (busy.value) return;
  await keepPosition(() => {
    error.value = '';
    expanded.add(path);
    editing.value = path;
  });
  const row = find('path', path), editor = row?.querySelector('.cfg-edit');
  if (!editor) return;
  const box = flow.value, bounds = box.getBoundingClientRect(), rect = row.getBoundingClientRect();
  if (rect.top < bounds.top || rect.bottom > bounds.bottom) {
    box.scrollTop += rect.height > box.clientHeight - 24
      ? editor.getBoundingClientRect().top - bounds.top - 8
      : rect.top - bounds.top - (box.clientHeight - rect.height) / 3;
  }
  const control = editor.querySelector('input:not(:disabled), textarea, select, .model-picker-trigger');
  control?.focus({preventScroll: true});
  control?.scrollIntoView({block: 'nearest'});
}
function finish(path, cancel = false) {
  drafts.delete(path);
  if (editing.value !== path) return;
  editing.value = '';
  if (cancel) expanded.delete(path);
  nextTick(() => (find('path', path)?.querySelector('.conf-val') || flow.value)?.focus({preventScroll: true}));
}
async function commit(field, value) {
  if (busy.value) return;
  saving.value = field.path;
  error.value = '';
  try {
    if (await props.commit(field.path, value)) finish(field.path);
  } catch (e) {
    if (editing.value === field.path) error.value = `${apiError(e)}（草稿已保留）`;
    else ElMessage.error(apiError(e));
  } finally { saving.value = ''; }
}
const browserAddress = computed(() => books.value.flatMap(b => b.sections).flatMap(s => s.fields).find(f => f.path === 'browser.mainEndpoint'));
const endpoint = computed(() => browserAddress.value ? String(draft(browserAddress.value)).trim() : '');
const probe = computed(() => props.browserProbe?.endpoint === endpoint.value ? props.browserProbe : null);
async function testBrowser() {
  if (endpoint.value) return emit('probe', endpoint.value);
  await edit('browser.mainEndpoint');
  error.value = '请先填写浏览器连接地址。';
}
</script>

<template>
  <div class="desktop-system">
    <header class="system-commands">
      <h1>系统设置</h1>
      <div class="sys-search">
        <Search class="ob-action-icon" aria-hidden="true" />
        <input ref="search" v-model="query" type="search" placeholder="搜索主控配置" aria-label="搜索主控配置"
          @keydown.esc.stop.prevent="query = ''; flow.focus({preventScroll:true})" />
        <button v-if="query" type="button" aria-label="清除搜索" @click="query = ''; search.focus()"><X class="ob-action-icon" aria-hidden="true" /></button>
      </div>
      <button class="sys-btn modified" type="button" :aria-pressed="modifiedOnly" @click="modifiedOnly = !modifiedOnly">
        <ListFilter class="ob-action-icon" aria-hidden="true" />本次修改
      </button>
      <button class="sys-btn icon-btn" type="button" title="刷新设置" aria-label="刷新设置" :disabled="busy" @click="emit('refresh')">
        <RefreshCw class="ob-action-icon" aria-hidden="true" />
      </button>
      <button v-if="controller" class="sys-btn restart" type="button" aria-label="重启主控" title="重启主控" :aria-busy="restarting" :disabled="busy || restarting" @click="emit('restart')">
        <Power class="ob-action-icon" aria-hidden="true" /><span>{{ restarting ? '重启中…' : '重启主控' }}</span>
      </button>
    </header>
    <div class="system-work" :class="{compact: !descriptions}">
      <nav v-if="books.length" ref="outline" class="sys-outline" aria-label="配置索引">
        <header>分类 <span>{{ books.length }}</span></header>
        <template v-for="book in books" :key="book.key">
          <button class="sys-anchor" type="button" :aria-label="`定位到${book.title}`"
            :aria-current="current === book.key ? 'location' : undefined" @click="jump('domain', book.key)">
            <component :is="book.icon" class="ob-action-icon" aria-hidden="true" />{{ book.title }}<small>{{ book.count || '' }}</small>
          </button>
          <div v-if="current === book.key && book.sections.length > 1" class="subindex">
            <button v-for="section in book.sections" :key="section.key" type="button" :aria-current="group === section.key ? 'location' : undefined"
              @click="jump('group', section.key)">{{ section.title }}</button>
          </div>
        </template>
      </nav>
      <div class="config-pile">
        <div class="cfg-anchorbar">
          <label v-if="books.length" class="domain-picker">
            <span>{{ (books.find(book => book.key === current) || books[0]).title }}</span><ChevronDown class="ob-action-icon" aria-hidden="true" />
            <select aria-label="定位分类" @change="selectAnchor($event, 'domain')">
              <option disabled selected value="">定位分类</option>
              <option v-for="book in books" :key="book.key" :value="book.key">{{ book.title }}</option>
            </select>
          </label>
          <div class="sys-status" role="status">
            <span v-if="count">{{ filtered ? '匹配' : '全部' }} {{ count }} 项</span>
            <span v-if="drafts.size" class="warning">{{ drafts.size }} 项未保存</span>
            <span v-if="waiting" class="warning">{{ waiting }} 项待重启</span>
          </div>
          <label class="cfg-compact"><input type="checkbox" :checked="descriptions" @change="changeDescriptions" />显示说明</label>
          <label v-if="books.length" class="jump-groups">
            <ListChecks class="ob-action-icon" aria-hidden="true" />跳至分组<ChevronDown class="ob-action-icon" aria-hidden="true" />
            <select aria-label="跳至分组" @change="selectAnchor($event, 'group')">
              <option disabled selected value="">跳至分组</option>
              <optgroup v-for="book in books" :key="book.key" :label="book.title">
                <option v-for="section in book.sections" :key="section.key" :value="section.key">{{ section.title }}</option>
              </optgroup>
            </select>
          </label>
          <button class="sys-btn icon-btn" type="button" aria-label="回到顶部" title="回到顶部" @click="flow.scrollTop = 0; search.focus()">
            <ArrowUp class="ob-action-icon" aria-hidden="true" />
          </button>
        </div>
        <div ref="flow" class="cfg-flow" tabindex="0" role="region" aria-label="主控配置列表" @scroll.passive="scheduleFollow">
          <div class="config-content">
            <p v-if="['managed', 'gateway'].includes(authMode)" class="instance-note">此实例不使用 Telegram。容器重启、升级和持久化目录由主控维护；其他业务设置仍可在此管理。</p>
            <div v-if="!loaded && loadError" class="sys-none" role="alert">
              <p>{{ loadError }}</p><button class="sys-btn" type="button" :disabled="busy" @click="emit('refresh')">重新读取</button>
            </div>
            <div v-else-if="loaded && !books.length" class="sys-none" role="status">
              <p>{{ modifiedOnly ? '暂无匹配的修改' : '没有匹配的配置项' }}</p>
              <button v-if="filtered" type="button" class="sys-btn" @click="resetFilters(); search.focus()"><RotateCcw class="ob-action-icon" aria-hidden="true" />显示全部配置</button>
            </div>
            <section v-for="book in books" :key="book.key" class="sys-book" :data-domain="book.key">
              <header class="sys-heading"><h2>{{ book.title }}</h2><small v-if="book.count">{{ book.count }} 项</small></header>
              <section v-for="section in book.sections" :key="section.key" class="conf-group" :data-group="section.key">
                <ExtensionDefaults v-if="section.key === 'sys-ext'" v-model:open="extensionOpen" :data="extensions" :busy="busy"
                  @save="updateExtensions" @retry="emit('refresh')" />
                <template v-else>
                  <div v-if="section.title !== book.title || ['web_notifications', 'browser_connection'].includes(section.key)" class="group-line">
                    <h3>{{ section.title }}</h3>
                    <button v-if="controller && section.key === 'web_notifications'" type="button" class="sys-btn" title="发送 Telegram 测试通知" :disabled="testingNotification" @click="emit('notify')">
                      <Send class="ob-action-icon" aria-hidden="true" />{{ testingNotification ? '发送中…' : '测试通知' }}
                    </button>
                    <button v-if="section.key === 'browser_connection' && browserAddress" type="button" class="sys-btn" :disabled="testingBrowser || busy" @click="testBrowser">
                      <Cable class="ob-action-icon" aria-hidden="true" />{{ testingBrowser ? '验证中…' : '测试连接' }}
                    </button>
                  </div>
                  <article v-for="field in section.fields" :key="field.path" :data-path="field.path" :data-ob-key="`setting:${field.path}`"
                    class="cfg" :class="{expanded: expanded.has(field.path)}">
                    <FieldSummary :field="field" :open="expanded.has(field.path)" :searching="!!terms.length" :editing="editing === field.path"
                      :dirty="drafts.has(field.path)" :busy="busy" :saving="saving === field.path" @expand="toggleDetails(field.path)"
                      @edit="edit(field.path)" @toggle="commit(field)" />
                    <p v-if="field.path === 'models.namingModels' && expanded.has(field.path)" class="naming-plan">{{ namingPlan(draft(field)) }}</p>
                    <SettingEditor v-if="editing === field.path" :field="field" :models="models" :model-value="draft(field)" :error="error"
                      :busy="busy" :saving="saving === field.path" :testing="testingBrowser" :changed="drafts.has(field.path)"
                      @update:model-value="updateDraft(field, $event)" @save="commit(field, $event)" @cancel="finish(field.path, true)" @probe="testBrowser" />
                    <p v-if="field.path === 'browser.mainEndpoint' && probe" role="status" class="probe-result" :class="{'is-error': !probe.ok}">{{ probe.text }}</p>
                  </article>
                </template>
              </section>
            </section>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
