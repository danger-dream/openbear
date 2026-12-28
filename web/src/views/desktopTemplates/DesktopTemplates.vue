<script setup>
import {computed, markRaw, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, reactive, ref, watch} from 'vue';
import {ArrowLeft, Bot, ChevronDown, ChevronRight, Download, FileText, Plus, RefreshCw, ScrollText, Search, SearchX, Sparkles, UserRound, X} from '@lucide/vue';
import {ElMessage} from 'element-plus';
import {Api} from '../../api.js';
import {openRequest, takeOpenRequest} from '../../assistant/openScope.js';
import {rendered, usePageSubject} from '../../assistant/pageRegistry.js';
import {useResourceChanges} from '../../assistant/resourceChanges.js';
import {checked, dirty, failure, personaBlocked, roles, size, uses} from './templates.js';
import TemplateDesk from './TemplateDesk.vue';

const props = defineProps({starter: String, tokenCount: Function, renderMarkdown: Function, templateRoles: Function});
const root = ref(null), desk = ref(null), library = ref(null), search = ref(null), dialog = ref(null);
const route = ref('list'), query = ref(''), filter = ref('全部用途'), current = ref(null);
const width = ref(0), visible = ref(false), saving = ref(false), loading = ref(false);
const rows = ref([]), loadIssue = ref(''), issue = ref(''), confirmation = ref(null);
const prefs = reactive({auto: true, format: 'md', params: null});
const runtime = ref('{}');
const personas = ref([]), reading = ref(false), readIssue = ref(''), picks = ref([]);
const pending = item => ['available', 'update'].includes(item.status);
const pendingCount = computed(() => personas.value.filter(pending).length);
const sourceStatus = {available: '尚未同步', update: '本地资源有新版，将新增副本', existing: '已同步', modified: '已同步 · 保留你的修改'};
const importing = computed(() => route.value === 'builtin');
const builtin = roles.map(({kind, title}) => ({id: kind, name: kind === 'main' ? '主控提示词' : title}));
const filters = ['全部用途', ...roles.map(r => r.tag), '人设', '未启用', '未保存'];
const glyphs = {主控: ScrollText, Agent: Bot, 页面助手: Sparkles, 人设: UserRound};
let serial = 0, request = 0, catalogRequest = 0, listTop = 0, alive = true, observer, notice;

function notify(message, type = 'success') {
  notice?.close();
  if (visible.value) notice = ElMessage({message, type, duration: 2200});
}

// Only editable fields live in the draft. Role assignments always come from the
// latest server snapshot, not from a copy taken when another template was opened.
function entry(saved) {
  return reactive({key: ++serial, saved, name: saved?.name || '', content: saved?.content || '', view: markRaw({})});
}
function merge(items) {
  const existing = new Map(rows.value.filter(row => row.saved).map(row => [row.saved.id, row]));
  const updated = items.map(item => {
    const row = existing.get(item.id);
    if (!row) return entry(item);
    existing.delete(item.id);
    if (!dirty(row)) {
      row.name = item.name;
      row.content = item.content;
    } else if (item.name !== row.saved.name || item.content !== row.saved.content) {
      row.conflict = true;
    }
    row.saved = item;
    return row;
  });
  for (const row of existing.values()) {
    if (dirty(row)) {
      row.saved = null;
      row.conflict = false;
      notify('原模板已被删除，未保存的修改已保留为新草稿', 'warning');
    } else if (row === current.value) back();
  }
  rows.value = [...rows.value.filter(row => !row.saved), ...updated];
}

async function load() {
  const seq = ++request;
  loading.value = true;
  try {
    const data = checked(await Api.templates());
    if (!alive || seq !== request) return;
    if (!Array.isArray(data.items)) throw new Error('未收到模板列表');
    merge(data.items);
    loadIssue.value = '';
    if (data.promptParams) runtime.value = JSON.stringify(data.promptParams, null, 2);
    if (route.value !== 'personas') void readPersonas();
  } catch (e) {
    if (alive && seq === request) loadIssue.value = `模板库刷新失败：${failure(e)}`;
  } finally {
    if (seq === request) loading.value = false;
  }
}
async function readPersonas() {
  const seq = ++catalogRequest;
  reading.value = true;
  readIssue.value = '';
  try {
    const data = checked(await Api.localPersonas());
    if (!alive || seq !== catalogRequest) return;
    personas.value = data.items || [];
    if (route.value === 'personas') picks.value = personas.value.filter(pending).map(item => item.id);
  } catch (e) {
    if (alive && seq === catalogRequest) readIssue.value = `读取本地人设失败：${failure(e)}`;
  } finally {
    if (seq === catalogRequest) reading.value = false;
  }
}

function excerpt(text) {
  const lines = text.trim().split('\n').map(s => s.trim());
  const line = lines.find(s => s && !/^(@|#|\[\[)/.test(s)) || lines[0] || '暂无正文';
  return line.replace(/^[#-]+\s*/, '').replaceAll('**', '').slice(0, 160).split(/(\[\[[^\]]+\]\])/);
}
const results = computed(() => {
  const needle = query.value.trim().toLowerCase();
  const local = new Set(personas.value.map(item => item.templateId));
  return rows.value.flatMap(row => {
    const tags = uses(row.saved), purpose = tags.join('、') || '未启用';
    if (filter.value !== '全部用途' && !(filter.value === '未保存' ? dirty(row) : tags.length ? tags.includes(filter.value) : filter.value === '未启用')) return [];
    const name = row.name.trim() || row.saved?.name || '未命名模板';
    const terms = [name, row.saved?.name, row.content, purpose, ...props.templateRoles(row.saved), dirty(row) && '未保存', local.has(row.saved?.id) && '本地人设'];
    if (needle && !terms.some(value => value && value.toLowerCase().includes(needle))) return [];
    return [{row, name, purpose, glyph: tags[0], sample: excerpt(row.content)}];
  });
});
function reset() {
  query.value = '';
  filter.value = '全部用途';
  listTop = 0;
}
function open(row) {
  if (!row || saving.value || confirmation.value) return;
  if (library.value) listTop = library.value.scrollTop;
  issue.value = '';
  current.value = row;
  route.value = 'edit';
}
function create() {
  reset();
  const draft = entry(null);
  let n = 1;
  draft.name = '新模板';
  while (rows.value.some(row => row.name.trim() === draft.name || row.saved?.name === draft.name)) draft.name = `新模板（${++n}）`;
  draft.content = props.starter;
  rows.value.unshift(draft);
  open(draft);
}
function back() {
  issue.value = '';
  current.value = null;
  route.value = 'list';
  nextTick(() => { if (library.value) library.value.scrollTop = listTop; });
}
function sources(kind) {
  listTop = library.value.scrollTop;
  issue.value = '';
  route.value = kind;
  picks.value = importing.value ? ['main', 'agent'] : [];
  if (!importing.value) void readPersonas();
}
async function applySources() {
  if (!picks.value.length || saving.value) return;
  saving.value = true;
  issue.value = '';
  const action = importing.value ? '导入' : '同步';
  try {
    const ids = [...picks.value];
    const result = checked(await (importing.value ? Api.importBuiltinTemplates(ids) : Api.syncLocalPersonas(ids)));
    if (!alive) return;
    if (result.created) {
      reset();
      const count = result.reused ? `，跳过 ${result.reused} 份已有模板` : '';
      notify(`已${action} ${result.created} 份${importing.value ? '未启用模板' : '人设'}${count}`);
    } else notify('所选内容已存在，未新增重复副本', 'info');
    back();
    await load();
  } catch (e) { issue.value = `${action}失败：${failure(e)}`; }
  finally { saving.value = false; }
}

function ask(title, body, label, perform) {
  const row = current.value;
  confirmation.value = {title, body, label, perform: () => {
    if (row === current.value && !saving.value && visible.value) void perform(row);
  }};
  nextTick(() => dialog.value?.showModal());
}
function dismiss(accept = false) {
  const pending = confirmation.value;
  dialog.value?.close();
  confirmation.value = null;
  if (accept) pending?.perform();
}
function undo() {
  ask('放弃未保存的修改？', '将恢复上次保存的名称和正文，预览参数保持不变。', '还原', row => {
    if (!row.saved) return;
    row.name = row.saved.name;
    row.content = row.saved.content;
    row.conflict = false;
    issue.value = '';
  });
}
function remove() {
  const saved = current.value.saved;
  const active = roles.filter(role => saved?.[role.field]).map(role => role.tag);
  const affected = active.length ? `${active.join('、')}将变为未设置。` : '';
  const body = saved ? `删除「${saved.name}」及其草稿，无法恢复。${affected}已有会话保留当前系统上下文，下次压缩或重新组装时，缺失的人设将使用系统默认。` : '将丢弃这份未保存的新模板。';
  ask(saved ? '删除模板？' : '放弃新建？', body, saved ? '删除' : '放弃', async row => {
    saving.value = true;
    try {
      if (saved) checked(await Api.deleteTemplate(saved.id));
      if (!alive) return;
      rows.value = rows.value.filter(item => item !== row);
      back();
      if (saved) await load();
    } catch (e) { issue.value = `删除失败：${failure(e)}`; }
    finally { saving.value = false; }
  });
}
function save(field, on = true) {
  const row = current.value;
  if (!row || saving.value || confirmation.value || (!field && !dirty(row))) return;
  if (!row.name.trim() || !row.content.trim()) {
    issue.value = row.name.trim() ? '请输入模板正文。' : '请输入模板名称。';
    desk.value.focusMissing(!row.name.trim());
    return;
  }
  const role = roles.find(r => r.field === field);
  const conflict = row.conflict && dirty(row) ? '主控上的模板已有其他修改，保存将覆盖它。' : '';
  if (role) {
    const old = rows.value.find(r => r.saved?.[field])?.saved.name;
    const title = `设为${role.kind === 'agent' ? ' ' : ''}${role.title}`;
    const message = `${conflict}${dirty(row) ? '将一并保存当前修改。' : ''}「${row.name.trim()}」${old ? `将替换「${old}」` : `将作为${role.title}`}。`;
    const blocked = role.kind !== 'main' && row.saved?.is_persona ? '用作 Agent 或页面助手时，不再作为可选人设。' : '';
    ask(`${title}？`, message + blocked + '已有会话保持不变。', '确认启用', row => commit(row, {[field]: 1}, `已${title}`));
  } else if (field === 'is_persona') {
    if (personaBlocked(row.saved)) return;
    const apply = row => commit(row, {is_persona: on ? 1 : 0}, on ? '已设为人设' : '已取消人设');
    if (dirty(row)) ask('保存并更改人设？', `${conflict}会一并保存模板名称和正文，已有会话保持不变。`, '保存并更改', apply);
    else void apply(row);
  } else if (conflict) ask('覆盖其他修改？', conflict, '确认保存', row => commit(row));
  else void commit(row);
}
async function commit(row, patch = {}, message = '已保存模板') {
  // Don't send non-target role flags: an older draft must never re-activate a
  // template that was replaced while editing a different one.
  const body = {name: row.name.trim(), content: row.content, ...patch};
  const originalName = row.name;
  saving.value = true;
  issue.value = '';
  try {
    const result = checked(await (row.saved ? Api.updateTemplate(row.saved.id, body) : Api.createTemplate(body)));
    if (!alive) return;
    const id = row.saved?.id || result.id;
    if (!id) throw new Error('未收到模板编号');
    for (const {field} of roles) {
      if (patch[field]) for (const other of rows.value) if (other.saved) other.saved[field] = 0;
    }
    row.saved = {...row.saved, ...body, id};
    row.conflict = false;
    if (row.name === originalName) row.name = body.name;
    notify(dirty(row) ? `${message}；后续修改仍未保存` : message);
    reset();
    await load();
  } catch (e) { issue.value = `保存失败：${failure(e)}`; }
  finally { saving.value = false; }
}

usePageSubject(() => {
  const row = current.value;
  return row?.saved ? {kind: 'template', id: row.saved.id, label: row.name, main: true, role: '正在编辑',
    details: {roles: props.templateRoles(row.saved), unsaved: dirty(row), chars: row.content.length}} : null;
});
useResourceChanges(['template'], () => {
  if (visible.value && !saving.value) return load();
}, {keys: detail => [`template:${detail.id}`]});
watch([openRequest, rows, visible, saving, confirmation], () => {
  if (!visible.value || saving.value || confirmation.value || openRequest.value?.kind !== 'template') return;
  const row = rows.value.find(r => r.saved?.id === Number(openRequest.value.id));
  if (row && takeOpenRequest('template') && row !== current.value) open(row);
});
function shortcut(event) {
  if (event.defaultPrevented || event.isComposing || !rendered(root.value) || confirmation.value) return;
  if (event.target instanceof Element && event.target !== document.body && !root.value.contains(event.target)) return;
  if (desk.value) return desk.value.shortcut(event);
  if (search.value && (event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    event.stopPropagation();
    search.value.focus();
    search.value.select();
  }
}
// Electron owns the discard confirmation. Unlike editor shortcuts this guard
// also protects drafts in the library and while KeepAlive shows another tab.
watch(() => rows.value.some(dirty), (unsaved, _, cleanup) => {
  if (!unsaved) return;
  const guard = event => event.preventDefault();
  window.addEventListener('beforeunload', guard);
  cleanup(() => window.removeEventListener('beforeunload', guard));
}, {flush: 'sync'});
function reconnect() {
  if (!saving.value) void load();
}
watch(visible, (shown, _, cleanup) => {
  if (!shown) { dismiss(); notice?.close(); return; }
  reconnect();
  window.addEventListener('keydown', shortcut, true);
  window.addEventListener('online', reconnect);
  cleanup(() => {
    window.removeEventListener('keydown', shortcut, true);
    window.removeEventListener('online', reconnect);
  });
}, {flush: 'sync'});
function measure() {
  const w = root.value?.clientWidth;
  if (w) width.value = w;
  visible.value = !!w && root.value.clientHeight > 0 && rendered(root.value);
}
onMounted(() => {
  observer = new ResizeObserver(measure);
  observer.observe(root.value);
  measure();
});
onActivated(measure);
onDeactivated(() => { visible.value = false; });
onBeforeUnmount(() => { alive = false; observer?.disconnect(); dialog.value?.close(); notice?.close(); });
</script>

<template>
  <section ref="root" class="ob-templates" aria-label="提示词模板">
    <TemplateDesk v-if="current" :key="current.key" ref="desk" :row="current" :rows="rows" :width="width" :visible="visible"
                  :prefs="prefs" :runtime="runtime" :token-count="tokenCount" :render-markdown="renderMarkdown" :saving="saving" :issue="issue"
                  :initial-query="query.trim()" @back="back" @save="save" @remove="remove" @undo="undo" @edit="issue = ''">
      <div v-if="issue || loadIssue || (current.conflict && dirty(current))" class="tpl-issue" role="alert">
        {{ issue || loadIssue || '主控上的模板已有其他修改。草稿已保留，保存将覆盖主控上的内容。' }}
        <button v-if="!issue && loadIssue" class="tpl-btn" :disabled="loading || saving" @click="load">重试</button>
      </div>
    </TemplateDesk>
    <template v-else>
      <header class="tpl-heading">
        <h2>提示词模板</h2>
        <button v-if="route === 'list'" class="tpl-btn primary" :disabled="saving" @click="create"><Plus />新建模板</button>
        <button v-else class="tpl-btn quiet" :disabled="saving" @click="back"><ArrowLeft />模板库</button>
      </header>
      <main v-if="route === 'list'" ref="library" class="tpl-library">
        <div class="tpl-find">
          <div class="tpl-search tpl-input"><Search /><input ref="search" v-model="query" type="search" placeholder="搜索模板" aria-label="搜索模板" autocomplete="off" @keydown.enter="!$event.isComposing && open(results[0]?.row)" />
            <button v-if="query" class="tpl-btn quiet icon" aria-label="清除模板搜索" @click="query = ''; search.focus()"><X /></button>
          </div>
          <span class="tpl-select"><select v-model="filter" aria-label="按用途筛选"><option v-for="f in filters" :key="f">{{ f }}</option></select><ChevronDown /></span>
        </div>
        <div v-if="loadIssue" class="tpl-issue" role="alert">{{ loadIssue }} <button class="tpl-btn" :disabled="loading || saving" @click="load">重新读取</button></div>
        <section v-if="results.length" class="tpl-ledger" aria-label="模板列表">
          <div class="tpl-columns" aria-hidden="true"><span>模板名称</span><span>用途</span><span>字数</span></div>
          <button v-for="{row, name, purpose, glyph, sample} in results" :key="row.key" class="tpl-entry" :disabled="saving"
                  :data-ob-key="row.saved && `template:${row.saved.id}`" @click="open(row)">
            <span class="tpl-glyph" :data-use="glyph"><component :is="glyphs[glyph] || FileText" /></span>
            <span class="tpl-summary">
              <span class="tpl-first"><span class="tpl-item-name" :title="name">{{ name }}</span><span v-if="dirty(row)" class="tpl-dirty">未保存</span></span>
              <span class="tpl-example"><template v-for="(part, index) in sample" :key="index"><code v-if="index % 2">{{ part }}</code><template v-else>{{ part }}</template></template></span>
            </span>
            <span class="tpl-purpose" :class="{set: glyph}">{{ purpose }}</span><span class="tpl-words">{{ size(row.content) }} 字</span><ChevronRight />
          </button>
        </section>
        <div v-else-if="loading" class="tpl-empty" role="status">正在读取模板…</div>
        <div v-else-if="!loadIssue" class="tpl-empty"><SearchX />
          <template v-if="query || filter !== '全部用途'">没有匹配的模板<button class="tpl-btn" @click="reset">清空筛选</button></template>
          <template v-else>还没有模板<button class="tpl-btn" @click="create"><Plus />新建模板</button></template>
        </div>
        <div class="tpl-sources">
          <button class="tpl-source" aria-label="同步本地人设" :disabled="saving" @click="sources('personas')"><RefreshCw /><span>同步本地人设</span><small>{{ reading ? '读取中…' : readIssue || loadIssue ? '重新读取' : pendingCount ? `${pendingCount} 份可同步` : personas.length ? '已同步' : '暂无人设' }}</small><ChevronRight /></button>
          <button class="tpl-source" aria-label="导入随版本模板" :disabled="saving" @click="sources('builtin')"><Download /><span>导入随版本模板</span><small>{{ builtin.length }} 种</small><ChevronRight /></button>
        </div>
      </main>
      <main v-else class="tpl-library">
        <h3>{{ importing ? '导入随版本模板' : '同步本地人设' }}</h3>
        <div v-if="!importing && reading" class="tpl-empty" role="status">正在读取本地资源…</div>
        <div v-else-if="!importing && readIssue" class="tpl-issue" role="alert">{{ readIssue }} <button class="tpl-btn" @click="readPersonas">重新读取</button></div>
        <div v-else-if="!importing && !personas.length" class="tpl-empty">当前安装包没有附带人设。</div>
        <section v-else class="tpl-ledger">
          <label v-for="item in importing ? builtin : personas" :key="item.id" class="tpl-pick">
            <input v-model="picks" type="checkbox" :value="item.id" :disabled="saving || (!importing && !pending(item))" />
            <span>{{ item.name }}<small>{{ importing ? `当前版本附带的${item.name}` : sourceStatus[item.status] }}</small></span>
          </label>
        </section>
        <p>{{ importing ? '从当前安装包导入可编辑的副本。相同内容不会重复导入，新模板默认不启用。' : '同步为可编辑的人设，可在新会话中选择。遇到新版会另存副本，保留已有修改。' }}不会改变已有会话。</p>
        <div v-if="issue" class="tpl-issue" role="alert">{{ issue }}</div>
        <div class="tpl-actions">
          <button class="tpl-btn" :disabled="saving" @click="back">取消</button>
          <button class="tpl-btn primary" :disabled="saving || !picks.length || (!importing && (reading || !!readIssue))" @click="applySources">{{ importing ? '导入所选模板' : '同步所选人设' }}</button>
        </div>
      </main>
    </template>
    <dialog v-if="confirmation" ref="dialog" class="tpl-confirm" aria-labelledby="tpl-confirm-title" @cancel.prevent="dismiss()" @click.self="dismiss()">
      <div>
        <header><h3 id="tpl-confirm-title">{{ confirmation.title }}</h3><button autofocus class="tpl-btn icon quiet" aria-label="关闭" @click="dismiss()"><X /></button></header>
        <p>{{ confirmation.body }}</p>
        <div class="tpl-actions"><button class="tpl-btn" @click="dismiss()">取消</button><button class="tpl-btn primary" @click="dismiss(true)">{{ confirmation.label }}</button></div>
      </div>
    </dialog>
  </section>
</template>

<style src="./controls.css"></style>
<style scoped src="./library.css"></style>
