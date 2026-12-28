<script setup>
import {computed, defineAsyncComponent, onBeforeUnmount, ref, watch} from 'vue';
import {ChevronLeft as ArrowLeft, ChevronRight as ArrowRight, Download, RefreshCw as Refresh} from '@lucide/vue';
import {Api} from '../api.js';
import {request} from './api.js';
import RunProgress from './RunProgress.vue';
import ResumeTask from './ResumeTask.vue';
import {useDrawerSheet} from '../views/consoleView/useDrawerSheet.js';
import './center.css';

const ShareSettings = defineAsyncComponent(() => import('./share/ShareSettings.vue'));
const AppPermissions = defineAsyncComponent(() => import('./AppPermissions.vue'));
const props = defineProps({target: {type: Object, required: true}});
const emit = defineEmits(['dismiss', 'open', 'edit']);
const visible = ref(true), busy = ref(false), error = ref(''), note = ref('');
const sections = {versions:'历史版本', resources:'资源与信任', model:'供模型使用', share:'分享', export:'导出'};
const sharePreview = ref(false);
const section = ref(''), rows = ref([]), doc = ref(null), versions = ref([]), settings = ref(null);
const file = ref(null), preview = ref(null), runInfo = ref(null);
const {phone, sheetStyle, sheetDragging, sheetClosed, dragStart, dragMove, dragEnd, dragCancel} = useDrawerSheet(visible);
let generation = 0;
onBeforeUnmount(() => { generation++; });
const title = computed(() => {
  if (section.value === 'runtime') return '运行记录';
  if (section.value === 'delete') return '删除应用';
  if (preview.value || (!doc.value && props.target.file)) return '导入内应用';
  return sections[section.value] || doc.value?.title || '管理应用';
});
const available = computed(() => {
  const item = doc.value;
  if (!item) return {};
  const {actions = [], resources = {}} = item.manifest || {};
  const links = {...sections};
  if (item.latest <= 1) delete links.versions;
  if (!actions.length && !settings.value?.model?.version) delete links.model;
  if (item.source !== 'import' && !Object.keys(resources).length && !settings.value?.resident &&
      !actions.length) delete links.resources;
  if (actions.length || settings.value?.resident) return {...links, runtime:'运行记录'};
  return links;
});
const states = {queued:'排队中', running:'运行中', cancelling:'停止中', cancelled:'已停止', completed:'已完成', succeeded:'已完成', verifying:'核实中', failed:'失败', interrupted:'已中断', unknown:'结果待核实', stopped:'已停止', paused:'可从断点恢复',waiting:'等待输入',partial:'部分完成'};
const when = t => t ? new Date(t).toLocaleString('zh-CN',{month:'numeric', day:'numeric',hour:'2-digit',minute:'2-digit'}) : '';
const changed = appId => window.dispatchEvent(new CustomEvent('openbear:apps-changed', {detail: {appId}}));
async function handle(fn) {
  if (busy.value) return;
  const seq = ++generation;
  error.value = note.value = '';
  busy.value = true;
  try { await fn(); }
  catch (e) { if (seq === generation) error.value = e.response?.data?.message || e.message || '操作失败'; }
  finally { if (seq === generation) busy.value = false; }
}
async function loadRuns() {
  const result = await request('runs');
  const id = props.target.appId;
  rows.value = id ? result.runs.filter(row => row.appId === id) : result.runs;
  section.value = 'runtime';
  runInfo.value = null;
}
async function detail(appId, page='') {
  if (page === 'runtime') return loadRuns();
  const {doc:record} = await request('get',{appId});
  if (page === 'versions') versions.value = (await request('versions',{appId})).versions;
  if (!page && record.latest > 1) settings.value = await request('settings',{appId});
  doc.value = record;
  section.value = page;
}
watch(() => props.target, target => handle(() => target.file ? inspect(target.file) : detail(target.appId, target.section)), {immediate:true});
function back() {
  if (busy.value) return;
  if (doc.value && section.value) handle(() => detail(doc.value.appId));
  else visible.value = false;
}
function mark(row, changes) {
  handle(async () => {
    await request('mark', {appId:row.appId, ...changes});
    changed(row.appId);
    if ('deleted' in changes) visible.value = false;
    else Object.assign(row, changes);
  });
}
function open(row, version) { emit('open',{appId:row.appId,version}); }
function restore(version) {
  handle(async () => {
    const {doc:updated} = await request('restore', {appId:doc.value.appId,version,base:doc.value.version});
    changed(updated.appId);
    doc.value = updated;
    section.value = '';
    note.value = `已恢复为第 ${updated.version} 版`;
  });
}
async function inspect(item) {
  if (item.size > 16*1024*1024) throw new Error('请选择不超过 16 MB 的应用包');
  preview.value = await Api.innerAppPackage(item,'inspect');
  file.value = item;
}
function install() {
  handle(async () => {
    const {doc:record} = await Api.innerAppPackage(file.value,'install',preview.value.packageId);
    file.value = preview.value = null;
    changed(record.appId);
    await detail(record.appId,'resources');
  });
}
function download(format) {
  handle(async () => {
    const {appId,version,title} = doc.value;
    let blob;
    if (format === 'html') {
      const {exportHtml} = await import('./render/export.js');
      blob = new Blob([exportHtml(doc.value)], {type:'text/html'});
    } else {
      try { blob = await Api.innerAppDownload({appId,version,format}); }
      catch (e) {
        if (!(e.response?.data instanceof Blob)) throw e;
        const body = await e.response.data.text().then(JSON.parse).catch(() => null);
        throw new Error(body?.message || '无法下载应用包，请重试');
      }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${title.replace(/[\\/:*?"<>|]/g,'_')}.${format}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href),30000);
  });
}
function resume(row, args) {
  handle(async () => {
    runInfo.value = await request('resume', {appId:row.appId,version:row.version,runId:row.runId,args});
    row.state = runInfo.value.state;
    row.effectUnknown = runInfo.value.effectUnknown;
  });
}
let progressTimer;
watch([runInfo, visible], ([record, open]) => {
  clearTimeout(progressTimer);
  if (!open || !record || !['queued','running','cancelling','verifying'].includes(record.state)) return;
  progressTimer = setTimeout(async () => {
    try {
      const result = await request('task', {runId:record.runId});
      if (record !== runInfo.value) return;
      const row = rows.value.find(r => r.runId === result.runId);
      if (row) Object.assign(row, {state: result.state, effectUnknown: result.effectUnknown});
      runInfo.value = result;
    } catch { if (record === runInfo.value) error.value = '无法更新进度，请点击查看进度重新连接'; }
  }, 1500);
});
onBeforeUnmount(() => clearTimeout(progressTimer));
function runDetails(row, cancel=false) {
  handle(async () => {
    runInfo.value = await request(cancel?'cancel':'task',{runId:row.runId});
    row.state = runInfo.value.state;
    row.effectUnknown = runInfo.value.effectUnknown;
  });
}
</script>
<template>
  <el-drawer v-model="visible" append-to-body destroy-on-close :direction="phone?'btt':'rtl'" :size="phone?'auto':section==='share' && sharePreview?'min(940px, 96vw)':'min(480px, 96vw)'"
    class="ia-center" :class="{'mobile-viewport-sheet':phone, 'is-dragging':sheetDragging}" :style="sheetStyle"
    modal-class="ia-center-overlay" @closed="sheetClosed(); emit('dismiss')">
    <template #header>
      <button v-if="doc && section" class="ia-icon" aria-label="返回" @click="back"><ArrowLeft/></button>
      <strong class="ia-title" @pointerdown="dragStart" @pointermove="dragMove" @pointerup="dragEnd" @pointercancel="dragCancel">{{ title }}</strong>
    </template>
    <div class="ia-manager" :aria-busy="busy">
      <p v-if="error" role="alert" class="ia-error">{{ error }}</p>
      <p v-if="note" role="status">{{ note }}</p>
      <template v-if="preview">
        <h3>{{ preview.title || file.name }}</h3>
        <p>会创建独立副本，不继承原有账号、分享或模型权限。导入后默认不运行后台。</p>
        <p v-if="preview.summary">{{ preview.summary }}</p>
        <p v-if="preview.actions?.length">声明的操作：{{ preview.actions.map(a=>a.title || a.name || a).join('、') }}</p>
        <p v-if="preview.warnings?.length">{{ preview.warnings.join('；') }}</p>
        <button class="ia-main" :disabled="busy" @click="install">确认导入</button>
      </template>
      <template v-else-if="doc && section!=='runtime'">
        <div v-if="section && section!=='share'" class="ia-context">{{ doc.title }}<span v-if="doc.version>1"> · 第 {{ doc.version }} 版</span></div>
        <p v-else-if="!section && doc.summary">{{ doc.summary }}</p>
        <template v-if="!section">
          <div class="ia-row ia-buttons"><button class="ia-main" @click="open(doc)">打开</button><button @click="emit('edit',doc)">AI 编辑</button><button @click="mark(doc,{starred:!doc.starred})">{{ doc.starred?'取消收藏':'收藏' }}</button></div>
          <button v-for="(label,key) in available" :key="key" class="ia-item" @click="handle(()=>detail(doc.appId,key))">{{ label }}<ArrowRight/></button>
          <button class="ia-item ia-error" @click="section='delete'">删除应用<ArrowRight/></button>
        </template>
        <template v-else-if="section==='versions'">
          <div v-for="v in versions" :key="v.version" class="ia-info">
            <b>第 {{ v.version }} 版{{v.version===doc.latest?' · 当前':''}}</b><p>{{v.summary}}</p>
            <div class="ia-row"><button @click="open(v, v.version)">查看当时版本</button><button v-if="v.version!==doc.latest" @click="restore(v.version)">恢复为新版</button></div>
          </div>
        </template>
        <ShareSettings v-else-if="section==='share'" :doc="doc" :downloading="busy" @download="download" @preview="sharePreview=$event"/>
        <AppPermissions v-else-if="['model','resources'].includes(section)" :doc="doc" :section="section" @refresh="handle(()=>detail(doc.appId,section))"/>
        <template v-else-if="section==='export'">
          <p>交互快照包含当前展示的数据，下载后无法撤回。应用包供另一台 OpenBear 安装，使用前需要重新绑定资源。</p>
          <button class="ia-item" @click="download('html')">交互快照 · HTML <Download/></button>
          <button class="ia-item" @click="download('obapp')">内应用包 · OBAPP <Download/></button>
        </template>
        <template v-else-if="section==='delete'">
          <p>会移除收藏与固定入口、停止运行中的后台任务、撤销现有分享和模型授权。恢复后需重新授权。已完成的外部操作不会撤销。</p>
          <button class="ia-main ia-danger" @click="mark(doc,{deleted:true})">确认移入回收站</button>
        </template>
      </template>
      <template v-else-if="section==='runtime'">
          <button class="ia-item" @click="handle(()=>loadRuns())">刷新运行记录 <Refresh/></button>
          <p v-if="!rows.length&&!busy">没有后台运行记录</p>
          <div v-for="run in rows" :key="run.runId" class="ia-info">
            <div class="ia-row"><b>{{ run.title || run.operation }}</b><span>{{ run.effectUnknown ? '结果待核实' : states[run.state] || '等待更新' }}</span></div>
            <p>{{when(run.createdAt)}} · 第 {{run.version}} 版</p>
            <div class="ia-row"><button @click="runDetails(run)">查看进度</button><button v-if="['queued','running','paused','waiting'].includes(run.state)" @click="runDetails(run,true)">停止</button></div>
            <template v-if="runInfo?.runId===run.runId">
              <RunProgress :record="runInfo"/>
              <div v-if="['paused','waiting'].includes(runInfo.state)">
                <ResumeTask :key="run.runId" :run="run" :busy="busy" @resume="resume(run,$event)"/>
              </div>
            </template>
          </div>
      </template>
      <p v-if="busy" role="status">正在加载…</p>
    </div>
  </el-drawer>
</template>
