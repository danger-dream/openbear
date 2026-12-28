<script setup>
import {computed, nextTick, onBeforeUnmount, ref, watch} from 'vue';
import {request} from '../api.js';
import {fieldTitle} from './shareLabels.js';
import {Download, Link2, Package} from '@lucide/vue';
import GuestContent from './GuestContent.vue';

const props = defineProps({doc:{type:Object,required:true}, downloading:Boolean});
const emit = defineEmits(['preview', 'download']);
const supportsCopy = ref(false), program = ref(false);
const mode = ref('list'), form = ref({}), shares = ref([]), columns = ref([]);
const preview = ref(null), ready = ref(false), previewError = ref(''), old = ref(null), revoking = ref(null);
const busy = ref(false), error = ref(''), loaded = ref(false), expanded = ref(false), link = ref(''), copied = ref(false);
const top = ref(null), alert = ref(null), linkField = ref(null), issuedId = ref('');
const inspect = ref(false);
const durations = {1:'1 小时', 24:'1 天', 168:'7 天', 720:'30 天'};
const errors = {
  result_only:'分享只提供保存的结果，不支持后台操作。请刷新后重试。',
  too_large:'这份分享超过大小限制，请减少数据后再试。',
  dependency_missing:'页面包含无法独立运行的资源，请先生成自包含版本。',
  share_fields:'无法按当前范围展示，请检查所选数据，或更换分享方式。',
  share_title:'请填写不含路径或私密内容的访客标题。', private_material:'发现疑似私密内容，请检查页面源码和数据，移除后再分享。',
  share_conflict:'原分享状态已变化，请重新打开设置。',
  preview_expired:'预览已过期，请返回重新预览。', quota_exceeded:'此应用的有效链接已达上限，请先撤销不再使用的链接。',
};
const when = t => new Date(t).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
const active = computed(() => shares.value.filter(s => s.status==='active' || s.stopping));
const past = computed(() => shares.value.filter(s => s.status!=='active' && !s.stopping));
const chartKeys = computed(() => {
  const {fields:f,view} = props.doc;
  if (view==='relation') return ['nodes.'+(f.id||'id'),'nodes.'+(f.label||'label'),'edges.'+(f.source||'source'),'edges.'+(f.target||'target')];
  if (view==='trend') return [f.time,f.series,f.value];
  if (view==='compare') return [f.label,f.id,...(f.metrics || [])];
  return [f.label,f.value,f.previous,f.id,f.parent];
});
const available = computed(() => form.value.table ? columns.value : columns.value.filter(k=>chartKeys.value.includes(k)));
function describe(item) {
  return item.interactive ? '保留原界面' : item.columns.map(fieldsLabel).join('、') || '未包含数据';
}
const full = computed(() => form.value.interactive === true);
const canPreview = computed(() => full.value || form.value.columns?.length);
const fieldsLabel = key => fieldTitle(key, props.doc.fields);
function fieldExample(key) {
  const source = props.doc.data;
  const [group, column] = props.doc.view === 'relation' ? key.split('.') : ['',key];
  const rows = group ? source[group] : Array.isArray(source) ? source : [source];
  const row = rows?.find(r => r?.[column] != null);
  return String(row?.[column] ?? '—').slice(0,60);
}
function switchScope(copy) {
  if (full.value === copy) return;
  form.value.interactive = copy;
  form.value.table = !copy && props.doc.view !== 'relation';
  form.value.columns = [];
  form.value.total = false;
}
let generation = 0;
onBeforeUnmount(() => { generation++; emit('preview',false); });
watch(mode, value => emit('preview',value==='preview'));
async function handle(fn) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  const id = ++generation;
  try { await fn(id); }
  catch (e) {
    if (id !== generation) return;
    error.value = errors[e.code] || e.message;
    await nextTick();
    alert.value?.scrollIntoView({block:'nearest'});
  } finally { if (id===generation) busy.value = false; }
}
function show(page) {
  mode.value = page;
  inspect.value = false;
  revoking.value = null;
  error.value = previewError.value = '';
  nextTick(() => top.value?.scrollIntoView({block:'nearest'}));
}
function start(previous=null) {
  old.value = previous;
  const interactive = supportsCopy.value && (!previous || !!previous.interactive);
  form.value = {title:previous?.title || props.doc.title.slice(0,80).replace(/[\uD800-\uDBFF]$/, ''), interactive, columns:[], hours:24,
    total:false, table:!interactive && (props.doc.view==='html' || (supportsCopy.value && props.doc.view!=='relation')), replaceId:previous?.shareId || ''};
  show('edit');
}
function load() {
  handle(async id => {
    const {appId,version} = props.doc;
    const data = await request('share_list',{appId,version});
    if (id!==generation) return;
    supportsCopy.value = data.interactive === true;
    shares.value = data.shares;
    columns.value = data.columns;
    loaded.value = true;
    if (!active.value.length && !past.value.length && props.doc.trusted) start();
  });
}
watch(() => [props.doc.appId,props.doc.version], () => {
  generation++;
  busy.value = loaded.value = expanded.value = false;
  link.value = '';
  program.value = false;
  show('list');
  load();
}, {immediate:true});
function check() {
  handle(async id => {
    const {appId,version} = props.doc;
    if (program.value || !canPreview.value || !form.value.title || !top.value?.querySelector('form')?.reportValidity()) return;
    const config = {...form.value};
    if (config.interactive) config.maskPaths = true;
    if (!supportsCopy.value) delete config.interactive;
    const result = await request('share_preview',{appId,version,...config});
    if (id!==generation) return;
    if (config.interactive && (!result.doc.interactive || result.doc.view !== props.doc.view)) throw new Error('此服务暂时无法保留完整界面，未创建链接。');
    preview.value = result;
    ready.value = result.doc.view==='table';
    show('preview');
  });
}
function commit() {
  if (!ready.value || previewError.value) return;
  handle(async id => {
    const {appId,version} = props.doc;
    const result = await request('share_create',{appId,version,previewId:preview.value.previewId,confirm:true});
    if (id!==generation) return;
    shares.value = result.shares;
    issuedId.value = result.shareId;
    link.value = location.origin + result.path;
    copied.value = false;
    show('list');
  });
}
async function copy() {
  try { await navigator.clipboard.writeText(link.value); copied.value = true; }
  catch { linkField.value?.select(); error.value = '已选中链接，请手动复制。'; }
}
function revoke(item) {
  handle(async id => {
    const result = await request('share_revoke',{appId:props.doc.appId,shareId:item.shareId});
    if (id!==generation) return;
    shares.value = result.shares;
    if (item.shareId===issuedId.value) link.value = '';
    show('list');
  });
}
</script>

<template>
  <section ref="top" class="sharing" :aria-busy="busy">
    <div v-if="mode!=='preview'" class="modes" role="group" aria-label="分享方式">
      <button :disabled="busy" :aria-pressed="!program" @click="program=false"><Link2/>分享结果</button>
      <button :disabled="busy" :aria-pressed="program" @click="program=true"><Package/>分享程序</button>
    </div>
    <template v-if="program">
      <div class="package-name"><b>{{ doc.title }}</b><span>第 {{ doc.version }} 版</span></div>
      <p>把应用包发给对方。对方在自己的 OpenBear 里导入后，使用自己的数据和账号。</p>
      <p class="disclosure">包含页面源码，以及应用自带的后台代码和示例（如有）。不会打包当前数据快照、资源绑定或授权。发送前请检查源码和示例中的私人内容。</p>
      <button class="ia-main preview-action" :disabled="downloading" @click="emit('download','obapp')"><Download/>{{ downloading ? '正在打包…' : '下载应用包 .obapp' }}</button>
    </template>
    <p v-if="!program && !doc.trusted">需先核对并信任应用，才能创建结果链接。</p>
    <template v-if="!program && !loaded">
      <p v-if="busy">正在读取分享设置…</p>
      <button v-else @click="load">重新加载</button>
    </template>
    <template v-else-if="!program && mode==='list'">
      <div v-if="link" class="issued">
        <b role="status">已创建 · 链接仅显示这一次</b>
        <div class="ia-row"><input ref="linkField" aria-label="分享链接" readonly :value="link" @focus="$event.target.select()" />
          <button class="ia-main" @click="copy">{{ copied?'已复制':'复制' }}</button>
        </div>
      </div>
      <div class="ia-row">
        <b>结果链接</b>
        <button :disabled="busy" @click="load">刷新</button>
        <button v-if="doc.trusted" class="ia-main" :disabled="busy" @click="start()">新建链接</button>
      </div>
      <p v-if="!active.length">暂无有效链接。</p>
      <article v-for="item in active" :key="item.shareId">
        <div class="ia-row"><b>{{ item.title }}</b><span>第 {{ item.version }} 版</span></div>
        <p>{{ when(item.expiresAt) }} 到期 · {{ describe(item) }}</p>
        <p v-if="item.stopping">已停止访问，正在清理旧任务。</p>
        <template v-else>
          <div v-if="revoking===item.shareId">
            <p>立即关闭链接？已复制的内容无法收回。</p>
            <div class="ia-row"><button :disabled="busy" @click="revoking=null">取消</button>
              <button class="ia-danger" :disabled="busy" @click="revoke(item)">确认撤销</button>
            </div>
          </div>
          <div v-else class="ia-row">
            <button v-if="item.version!==doc.version && doc.trusted" :disabled="busy" @click="start(item)">换为第 {{ doc.version }} 版</button>
            <button class="revoke" :disabled="busy" @click="revoking=item.shareId">撤销链接</button>
          </div>
        </template>
      </article>
      <details v-if="past.length"><summary>已失效 · {{ past.length }}</summary>
        <p v-for="item in past" :key="item.shareId">{{ item.title }} · 第 {{ item.version }} 版 · {{ item.status==='expired'?'已到期':'已撤销' }}</p>
      </details>
    </template>
    <template v-else-if="!program && mode==='edit'">
      <div v-if="shares.length" class="ia-row"><b>新建链接</b><button :disabled="busy" @click="show('list')">返回列表</button></div>
      <p v-if="old">原链接为第 {{ old.version }} 版。确认新范围后，旧链接将失效。</p>
      <form @submit.prevent="check">
        <fieldset :disabled="busy">
          <p v-if="full">访客可在原界面查看保存时的数据，不能获取新数据或运行后台。</p>
          <label class="share-title">分享标题<input v-model.trim="form.title" aria-label="访客标题" type="text" required maxlength="80" placeholder="朋友打开时看到的标题" /></label>
          <label v-if="supportsCopy && columns.length" class="ia-row scope">展示内容
            <select :value="full?'copy':'fields'" @change="switchScope($event.target.value==='copy')">
              <option value="copy">保留原界面</option><option value="fields">只看部分数据</option>
            </select>
          </label>
          <p v-if="!full && columns.length">{{form.table?'只显示勾选的列，不包含原应用界面。':'只用选中的列绘图，请勾选绘图需要的字段。'}}</p>
          <template v-if="!full && columns.length">
            <div class="ia-row">
              <b>可见数据</b>
              <select v-if="!['html','relation'].includes(doc.view)" v-model="form.table" aria-label="展示方式" @change="form.columns=[]; form.total=false">
                <option :value="false">交互图表</option><option :value="true">仅数据表</option>
              </select>
            </div>
            <p v-if="!supportsCopy">{{ form.table?'当前服务仅分享选中的数据列，不含原网页。':'请勾选绘图需要的字段。' }}</p>
            <div class="checks">
              <label v-for="key in (expanded?available:available.slice(0,10))" :key="key"><input v-model="form.columns" type="checkbox" :value="key"/><span>{{ fieldsLabel(key) }}</span><small :title="key">{{ fieldExample(key) }}</small></label>
              <label v-if="!form.table && doc.view==='breakdown' && doc.fields.total!=null"><input v-model="form.total" type="checkbox"/>总量 {{ doc.fields.total }}</label>
            </div>
            <button v-if="available.length>10" type="button" @click="expanded=!expanded">{{ expanded?'收起':`全部 ${available.length} 个字段` }}</button>
          </template>
          <label class="ia-row scope">有效期<select v-model="form.hours"><option v-for="(label,h) in durations" :key="h" :value="Number(h)">{{ label }}</option></select></label>
          <p v-if="full" class="disclosure">持链接的人可以复制{{doc.view==='html'?'页面代码和附带数据':'附带数据'}}。请在预览中核对分享内容。</p>
          <p v-if="!full && !columns.length">没有可分享的数据列。</p>
          <button v-else class="ia-main preview-action" type="button" @click="check" :disabled="busy || !canPreview || !form.title">生成访客预览</button>
        </fieldset>
      </form>
    </template>
    <template v-else-if="!program && preview">
      <div class="ia-row preview-top"><b>访客预览 · 第 {{ doc.version }} 版</b><button :disabled="busy" @click="show('edit')">返回修改</button></div>
      <div class="sample">
        <h2>{{ preview.doc.title }}</h2>
        <GuestContent :doc="preview.doc" @ready="ready=true" @error="previewError=$event" />
      </div>
      <p v-if="previewError" role="alert" class="ia-error">{{ previewError }}</p>
      <template v-if="old">
        <p>原第 {{ old.version }} 版：{{ describe(old) }}。{{ when(old.expiresAt) }} 到期。旧链接将失效。</p>
      </template>
      <p>{{ describe(form) }} · {{ durations[form.hours] }}后失效 · 不连接后台</p>
      <p v-if="preview.maskedPaths" role="status">已隐藏 {{ preview.maskedPaths }} 处本机路径。请检查其他内容是否适合公开。</p>
      <p>链接可转发。{{ full && doc.view==='html'?'页面代码和附带数据都可复制。':full?'附带数据可复制。':'访客可复制所选数据。' }}</p>
      <details v-if="full" class="included" @toggle="inspect=$event.target.open">
        <summary>核对将公开的{{ preview.doc.html?'页面代码和':'' }}数据</summary>
        <template v-if="inspect">
          <pre>{{ JSON.stringify(preview.doc.data, null, 2) }}</pre>
          <pre v-if="preview.doc.html">{{ preview.doc.html }}</pre>
        </template>
      </details>
      <button class="ia-main preview-action" :disabled="busy || !ready || !!previewError" @click="commit">{{ old?'撤销旧链接并新建':'确认创建链接' }}</button>
    </template>
    <p v-if="error && !program" ref="alert" role="alert" class="ia-error">{{ error }}</p>
  </section>
</template>

<style scoped>
.sharing {min-width:0;line-height:1.6}
.sharing .ia-row>b:first-child {flex:1;min-width:0}
.sharing .ia-row>span {color:var(--ob-chat-subtle)}
.sharing article,.sample {padding-block:12px;margin-block:10px;border-block:1px solid var(--ob-chat-line)}
.sharing article+article {border-top:0}
.sharing .issued {background:var(--ob-chat-selected);padding:12px;border-radius:10px;margin-bottom:14px}
.sharing fieldset {min-width:0;border:0;margin:0;padding:0}
.sharing :is(input:not([type=checkbox]),select) {padding:7px 10px;display:block;min-height:38px;width:100%;min-width:0;margin-top:5px;border:1px solid var(--ob-chat-border);border-radius:8px;background:var(--ob-chat-bg);color:inherit}
.sharing .ia-row>select {max-width:140px}
.sharing :is(button,input,select):disabled {opacity:.55;cursor:default}
.sharing .checks {display:flex;gap:0 16px;flex-wrap:wrap;margin:0 0 10px}
.sharing .checks label {display:flex;align-items:center;min-height:38px;min-width:0;gap:7px;margin:0;cursor:pointer}
.sharing input[type=checkbox] {width:17px;height:17px;flex:none;accent-color:var(--ob-chat-button)}
.sharing .ia-row button {flex:none}
.sharing button.revoke {margin-left:auto;color:var(--ob-danger)}
.sharing summary {cursor:pointer;padding:8px 0}
@media (max-width:760px),(pointer:coarse){.sharing :is(input,select) {font-size:16px}.sharing .checks label {min-height:42px}}
.sharing .included {margin:0 0 10px}
.sharing .included pre {background:var(--ob-chat-bg);padding:10px;font-size:12px}
.sharing .share-title {margin-top:14px}
.sharing label.scope {display:flex;min-height:44px;margin:4px 0}
.sharing label.scope select {margin:0;width:auto;min-width:128px}
.sharing .package-name {display:flex;align-items:baseline;gap:8px;margin-top:18px}
.sharing .package-name span {flex:none;color:var(--ob-chat-subtle)}
.sharing .modes {display:flex;gap:3px;margin-bottom:14px;padding:3px;border:1px solid var(--ob-chat-line);border-radius:10px;background:var(--ob-chat-bg)}
.sharing .modes button:not(.el-button) {flex:1;color:var(--ob-chat-subtle);padding:4px 8px;min-height:32px}
.sharing .modes button[aria-pressed=true]:not(.el-button) {color:var(--ob-chat-text);font-weight:600;background:var(--ob-chat-panel);box-shadow:0 1px 3px #0001}
.sharing .preview-action {width:100%;min-height:40px}
.sharing .disclosure {padding:10px 12px;border-radius:8px;background:var(--ob-chat-bg);margin:10px 0 16px}
.sharing .checks {display:grid;gap:1px}
.sharing .checks small {flex:1;min-width:0;text-align:right;font-size:12px;color:var(--ob-chat-subtle);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sharing .checks span {max-width:65%}
.sharing .sample h2 {font-size:17px;font-weight:600;margin:0 0 14px}
.sharing .preview-top {position:sticky;top:-14px;z-index:2;background:var(--ob-chat-panel)}
@media(max-width:760px){.sharing .modes button:not(.el-button){min-height:38px}}
</style>
