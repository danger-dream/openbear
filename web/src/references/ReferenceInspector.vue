<script setup>
import {X} from "@lucide/vue";
import {onBeforeUnmount,onMounted,ref,shallowRef} from 'vue';
import FloatingPanel from './FloatingPanel.vue';
import ReferenceCapsule from './ReferenceCapsule.vue';
import {Api} from '../api.js';
import {normalizeReference,referenceErrorText,referenceToken} from './codec.js';
import {acceptReferenceSizes} from './catalog.js';
import {policyReasonTitle} from './sizePolicy.js';
const props=defineProps({currentConversation:{type:String,default:''}});
const open=ref(false),reference=ref(null),anchor=shallowRef(null),details=ref(null),busy=ref(false),error=ref(''),editable=ref(false),scope=ref('full'),turns=ref(20),mode=ref('content');
let update=null,generation=0,bundleId='';
async function load(){const current=++generation;busy.value=true;error.value='';details.value=null;try{
 const result=await Api.referenceInspect(referenceToken(reference.value),props.currentConversation,bundleId);if(current!==generation)return;
 acceptReferenceSizes([result.item],result.conversationContentLimit);
 const value=normalizeReference({...reference.value,...result.item,label:reference.value.label});
 reference.value=update&&!bundleId?(update(value)||value):value;mode.value=reference.value.mode||'content';
 if((result.item.mode||'content')!==mode.value){void load();return;}details.value=result;
 }catch(e){if(current===generation)error.value=referenceErrorText(e?.response?.data?.error||'引用暂时无法读取');}finally{if(current===generation)busy.value=false;}}
function show(event){const detail=event.detail||{};const value=normalizeReference(detail.reference);if(!value)return;reference.value=value;anchor.value=detail.anchor;update=typeof detail.updateReference==='function'?detail.updateReference:null;editable.value=Boolean(update);mode.value=value.mode||'content';scope.value=value.scope||'full';turns.value=value.turns||20;bundleId=String(detail.bundleId||'');open.value=true;void load();}
function close(){generation++;open.value=false;update=null;}
function selectionPreview(data){
 const lines=[data.title];
 if(data.scope)lines.push(data.scope);
 if(data.sampledAt)lines.push(typeof data.sampledAt==='number'?new Date(data.sampledAt).toLocaleString():data.sampledAt);
 if(data.simulated)lines.push('模拟数据');
 if(data.unit)lines.push(`单位：${data.unit}`);
 if(data.units && Object.keys(data.units).length)lines.push(`单位：${Object.entries(data.units).map(([k,v])=>`${k} ${v}`).join(' · ')}`);
 if(data.userInputs)lines.push('', '试算输入（未核实）', ...Object.entries(data.userInputs).map(([k,v])=>`${k}：${v}`));
 if(data.records.length){
  lines.push('',`选中 ${data.records.length} 条`);
  for(const row of data.records)lines.push(Object.entries(row).map(([k,v])=>`${k}：${v ?? '缺测'}`).join('  ·  '));
 }else if(!data.userInputs)lines.push('只引用这个版本，不附数据或源码。');
 return lines.join('\n');
}
function shownContent(result){
 const text=result?.content||'', kind=reference.value?.kind;
 if(!['server','app_selection'].includes(kind)||!text)return text||'内容为空';
 try{const data=JSON.parse(text);return kind==='app_selection'?selectionPreview(data):JSON.stringify(data,null,2);}catch{return text;}
}
function canJumpSource(){return ['note','chat','turn','message'].includes(reference.value?.kind||'');}
function jumpSource(){
 const ref=reference.value;if(!ref)return;close();
 if(ref.kind==='note')window.dispatchEvent(new CustomEvent('openbear:open-kb-note',{detail:{noteUuid:ref.id}}));
 else if(['chat','turn','message'].includes(ref.kind))window.dispatchEvent(new CustomEvent('openbear:locate-conversation',{detail:{conversationUuid:ref.id,opId:ref.kind==='message'?ref.itemId:'',turnUuid:ref.kind==='turn'?ref.itemId:''}}));
}
function applyMode(){if(!update)return;const value={...reference.value,mode:mode.value==='mention'?'mention':'',modeReason:''};reference.value=update(value)||value;mode.value=reference.value.mode||'content';void load();}
function applyScope(){if(!update)return;const value={...reference.value,bodyChars:undefined,scope:scope.value,...(reference.value.modeReason?{mode:'',modeReason:''}:{}),...(scope.value==='recent'?{turns:Number(turns.value)||20}:{turns:''})};reference.value=update(value)||value;mode.value=reference.value.mode||'content';void load();}
onMounted(()=>window.addEventListener('openbear:inspect-reference',show));onBeforeUnmount(()=>{generation++;window.removeEventListener('openbear:inspect-reference',show);});
</script>
<template><FloatingPanel :open="open" :anchor="anchor" placement="top-start" :width="420" label="引用详情" @close="close">
 <div class="reference-inspector-head" :class="{'is-app-selection':reference?.kind==='app_selection'}"><ReferenceCapsule v-if="reference" :reference="reference"/><button v-if="canJumpSource()" type="button" class="reference-inspector-jump" @click="jumpSource">{{reference?.kind==='note'?'打开笔记':'打开原对话'}}</button><button type="button" aria-label="关闭引用详情" @click="close"><X class="ob-action-icon" aria-hidden="true"/></button></div>
 <div v-if="editable&&!['note','app_selection'].includes(reference?.kind)" class="reference-inspector-scope"><label>模式 <select v-model="mode" aria-label="引用模式" @change="applyMode"><option value="content">引用内容</option><option value="mention">仅提及</option></select></label></div>
 <div v-if="editable&&reference?.kind==='chat'&&(reference?.mode!=='mention'||reference?.modeReason)" class="reference-inspector-scope"><label>注入范围 <select v-model="scope" @change="applyScope"><option value="full">全文</option><option value="recent">最近若干轮</option></select></label><input v-if="scope==='recent'" v-model="turns" type="number" min="1" max="50" aria-label="引用轮数" @change="applyScope"/></div>
 <div v-if="reference?.modeReason" class="reference-inspector-meta">{{policyReasonTitle(reference).replace('将仅提及','已仅提及')}}</div>
 <div v-if="busy" class="reference-inspector-empty">正在读取引用信息…</div>
 <div v-else-if="error" class="reference-inspector-empty is-error">{{error}}</div>
 <template v-else-if="details"><div class="reference-inspector-meta">{{details.frozen?'本条消息引用时的版本':reference?.kind==='app_selection'?'发送预览 · 仅提供数据，不授权操作':'当前来源'}} · 约 {{Number(details.item?.estimatedTokens||0).toLocaleString()}} Tokens</div><div v-if="reference?.kind==='server'&&details.item?.exists===false" class="reference-inspector-meta is-missing">该服务器已不存在（已删除或无权访问），发送时只告诉模型这一点。</div><div v-if="reference?.mode==='mention'" class="reference-inspector-meta">仅提供名称与定位，不附正文。</div><div v-if="details.item?.sensitive&&reference?.mode!=='mention'" class="reference-inspector-sensitive">凭证会在发送时提供给当前模型。这里不展示或复制凭证值，草稿与胶囊只保存引用。</div><pre v-else class="reference-inspector-content">{{reference?.mode==='mention'?JSON.stringify(details.item?.locator||{},null,2):shownContent(details)}}</pre><div v-if="details.previewTruncated" class="reference-inspector-meta">此处仅展示部分预览，不代表发送内容被截断。</div></template>
</FloatingPanel></template>
<style>
.reference-inspector-head{display:flex;align-items:center;gap:8px;padding:11px 12px;border-bottom:1px solid var(--ob-border)}.reference-inspector-head>button{border:0;background:none;color:inherit;font-size:18px;padding:0 3px;cursor:pointer}.reference-inspector-head>button:last-child{margin-left:auto}.reference-inspector-head>.reference-inspector-jump{margin-left:auto;font-size:11.5px;padding:3px 8px;border:1px solid var(--ob-border-strong);border-radius:6px;color:var(--ob-text);background:var(--ob-surface-muted)}.reference-inspector-head>.reference-inspector-jump+button{margin-left:0}.reference-inspector-scope{display:flex;gap:8px;align-items:center;padding:9px 12px;font-size:11px}.reference-inspector-scope select,.reference-inspector-scope input{color:inherit;background:transparent;border:1px solid var(--ob-border-strong);border-radius:5px;font:inherit;padding:3px 5px}.reference-inspector-scope input{width:55px}.reference-inspector-meta{font-size:10px;color:var(--ob-text-subtle);padding:7px 12px}.reference-inspector-content{margin:0;padding:4px 12px 12px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:inherit;font-size:12px;line-height:1.65}.reference-inspector-meta.is-missing{color:var(--ob-danger)}.reference-inspector-empty{padding:20px 12px;text-align:center;color:var(--ob-text-subtle)}.reference-inspector-empty.is-error{color:var(--ob-danger)}.reference-inspector-sensitive{padding:10px 12px 17px;color:var(--ob-warning);font-size:12px;line-height:1.7}
.reference-inspector-head.is-app-selection .reference-capsule{min-width:0}.reference-inspector-head.is-app-selection .reference-chip{max-width:100%}
.reference-inspector-head.is-app-selection>button{flex:none;width:32px;height:32px}
.reference-inspector-head.is-app-selection~.reference-inspector-meta{font-size:12px}
.reference-inspector-head.is-app-selection~.reference-inspector-content{font-size:14px;white-space:pre-wrap;overflow-wrap:anywhere}
</style>
