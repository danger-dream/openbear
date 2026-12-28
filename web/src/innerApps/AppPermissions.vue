<script setup>
import {computed, ref, watch} from 'vue';
import {request} from './api.js';
import {notifyAccess, setOwnerAccess} from './ownerAccess.js';

const props = defineProps({doc: {type:Object,required:true},section:String});
const emit = defineEmits(['refresh']);
const busy = ref(false), ready = ref(false), error = ref(''), notice = ref('');
const resident = ref(null), access = ref(null), choice = ref('ask');
const modes = {ask:'每次询问', read:'仅查询免确认', all:'完全信任本版'};
const selected = ref([]), modelVersion = ref(null), bindings = ref({}), choices = ref({}), capabilities = ref({});
const operations = computed(() => props.doc.manifest?.actions || []);
const slots = computed(() => props.doc.manifest?.resources || {});
const labels = {server:'服务器',document:'文档',memory:'记忆',secret:'凭证'};
const secrets = computed(() => Object.values(slots.value).some(field => field.kind === 'secret'));
const hasBackend = computed(() => operations.value.some(item=>item.handler?.startsWith('python:')));
let loadId = 0;
watch(() => [props.doc,props.section], async () => {
  const id = ++loadId;
  ready.value = false;
  error.value = notice.value = '';
  const appId = props.doc.appId;
  try {
    const settings = await request('settings',{appId});
    if (id !== loadId) return;
    access.value = settings.ownerAccess;
    choice.value = access.value?.mode || 'ask';
    resident.value = settings.resident;
    capabilities.value = settings.capabilities || {};
    modelVersion.value = settings.model?.version;
    selected.value = modelVersion.value === props.doc.version ? settings.model?.operations || [] : [];
    bindings.value = settings.bindings || {};
    if (props.section === 'resources') {
      for (const kind of new Set(Object.values(slots.value).map(s=>s.kind))) {
        if (kind !== 'server' && !props.doc.trusted) continue;
        const result = await request('choices',{kind});
        if (id !== loadId) return;
        choices.value[kind] = result.items;
      }
    }
    ready.value = true;
  } catch(e) { if (id === loadId) error.value = e.message; }
}, {immediate:true});
async function saveAccess(event) {
  if (busy.value || !event.isTrusted || !access.value) return;
  const id = loadId;
  busy.value = true;
  notice.value = error.value = '';
  try {
    const result = await setOwnerAccess(props.doc, access.value.scope, choice.value);
    if (id !== loadId) return;
    access.value = result;
    notice.value = result.mode === 'ask' ? '已恢复每次询问' : '已保存本版设置';
  } catch (e) { if (id === loadId) error.value = e.message; }
  finally { busy.value = false; }
}
async function setResident(operation){
  const {appId,version} = props.doc;
  busy.value = true;
  try { await request('resident',{appId,version,operation}); emit('refresh'); }
  catch(e) { error.value = e.message; }
  finally { busy.value = false; }
}
async function save(action){
  const {appId,version,trusted} = props.doc;
  busy.value = true;
  error.value = notice.value = '';
  try {
    const changes = action === 'mark' ? {trusted:!trusted} : action === 'model' ? {operations:selected.value} : {bindings:Object.fromEntries(Object.entries(bindings.value).filter(([,v])=>v))};
    await request(action,{appId,version,...changes});
    window.dispatchEvent(new CustomEvent('openbear:apps-changed',{detail:{appId}}));
    if (action !== 'model') {
      notifyAccess(props.doc, null);
      emit('refresh');
    }
    else notice.value = '设置已保存';
  } catch(e) { error.value = e.message; }
  finally { busy.value = false; }
}
</script>
<template>
  <p v-if="error" role="alert" class="ia-error">{{error}}</p>
  <template v-if="section==='model'">
    <p>只有勾选的操作可供其他会话调用。修改授权会停止此应用正在运行的模型任务。</p>
    <p v-if="modelVersion && modelVersion!==doc.version">当前授权指向第 {{modelVersion}} 版。保存后切换到第 {{doc.version}} 版。</p>
    <p v-if="!operations.length">此应用没有可调用的后台操作。</p>
    <p v-if="!doc.trusted">信任应用后才能向模型开放操作。</p>
    <label v-for="op in operations" :key="op.name"><input v-model="selected" type="checkbox" :value="op.name" :disabled="!doc.trusted"/> {{op.title || op.name}}<p v-if="op.description">{{op.description}}</p></label>
    <button v-if="operations.length || modelVersion" class="ia-main" :disabled="busy || !ready" @click="save('model')">保存模型权限</button>
  </template>
  <template v-else>
    <div v-if="doc.source==='import'" class="ia-info">
      <b>{{doc.trusted?'已信任此应用':'外部导入 · 受限运行'}}</b>
      <p>{{doc.trusted?'取消信任将停止后台、撤销分享及模型授权，并解除绑定。':'信任后，后台程序可以按本机程序运行并使用你绑定的资源。请确认来源及程序内容可靠。'}}</p>
      <button class="ia-main" :disabled="busy" @click="save('mark')">{{doc.trusted?'取消信任':'信任此应用'}}</button>
    </div>
    <div v-if="ready && doc.trusted && access" class="ia-info">
      <b>后台操作确认</b>
      <p>只影响你使用的第 {{ doc.version }} 版。更新应用或重新绑定资源后恢复每次询问。</p>
      <select v-model="choice" :disabled="busy" aria-label="后台操作确认">
        <option v-for="(label,key) in modes" :key="key" :value="key" :disabled="key==='read' && !access.queries.length">{{ label }}</option>
      </select>
      <p v-if="choice==='all'" class="ia-error">本版可自行调用全部后台操作，包括修改数据、删除或对外发送。OpenBear 不再逐次询问，请只对可靠的程序开启。</p>
      <p v-else-if="choice==='read'">只跳过应用声明的查询。写入、外部任务和未标明类型的操作仍需确认。</p>
      <details v-if="choice!=='ask'">
        <summary>免确认的操作（{{ choice==='all' ? operations.length : access.queries.length }}）</summary>
        <ul><li v-for="op in operations.filter(o=>choice==='all' || access.queries.includes(o.name))" :key="op.name">{{ op.title || op.name }}</li></ul>
      </details>
      <button v-if="choice!==access.mode" class="ia-main" :class="{'ia-danger':choice==='all'}" :disabled="busy" @click="saveAccess">{{ choice==='all'?'确认完全信任本版':choice==='ask'?'恢复每次询问':'保存查询授权' }}</button>
      <button v-else-if="choice!=='ask'" :disabled="busy" @click="choice='ask';saveAccess($event)">撤销免确认</button>
    </div>
    <p v-if="hasBackend && ready && !(doc.trusted?capabilities.local:capabilities.restricted)">当前执行环境不可用，仍可查看已保存的结果。</p>
    <div v-if="ready && resident" class="ia-info">
      <p>常驻第 {{resident.version}} 版 · {{resident.operation}}。关闭将停止该应用的当前后台任务。</p>
      <button :disabled="busy" @click="setResident('')">停止并取消自启</button>
    </div>
    <template v-else-if="doc.trusted && ready && capabilities.local">
      <div v-for="op in operations.filter(o=>['resident','service'].includes(o.mode))" :key="op.name" class="ia-info">
        <p>启动时加载本版本后台模块，保持进程常驻；不会自动重放业务请求。</p>
        <button class="ia-main" :disabled="busy" @click="setResident(op.name)">启用常驻 · {{op.title||op.name}}</button>
      </div>
    </template>
    <p v-if="!Object.keys(slots).length">此应用不需要绑定资源。</p>
    <template v-else-if="ready">
      <label v-for="(slot,key) in slots" :key="key">{{slot.title || key}} · {{labels[slot.kind] || '其他资源'}}
        <select v-model="bindings[key]" :disabled="!choices[slot.kind]"><option value="">不绑定</option><option v-for="item in choices[slot.kind]" :key="item.id" :value="item.id">{{item.name}}</option></select>
      </label>
      <p v-if="secrets">应用后台可读取绑定账号的明文凭证，用于后续运行。仅绑定你愿意交给此程序使用的账号。</p>
      <p>保存绑定会停止正在运行的任务，清除免确认设置及模型调用权限。</p>
      <button class="ia-main" :disabled="busy" @click="save('bind')">保存资源绑定</button>
    </template>
  </template>
  <p v-if="notice" role="status">{{notice}}</p>
</template>

<style scoped>
.ia-info details {margin:10px 0}
.ia-info summary {cursor:pointer;min-height:32px;line-height:32px}
.ia-info ul {padding-left:20px;margin:4px 0 12px}
.ia-info select + button {margin-top:12px}
</style>
