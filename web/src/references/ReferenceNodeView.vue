<script setup>
import {X} from "@lucide/vue";
import {NodeViewWrapper,nodeViewProps} from '@tiptap/vue-3';
import {computed} from 'vue';
import {referenceKey} from './codec.js';
import {referenceNodes} from './editorPolicy.js';
import {applyConversationPolicy} from './sizePolicy.js';
import {referencePolicyOptions} from './catalog.js';
import ReferenceCapsule from './ReferenceCapsule.vue';
const props=defineProps(nodeViewProps);
const invalid=computed(()=>props.editor.storage.reference.invalid.has(referenceKey(props.node.attrs)));
function updateReference(value){
 const position=props.getPos(),existing=referenceNodes(props.editor.state.doc).filter(item=>item.pos!==position).map(item=>item.ref);
 const next=applyConversationPolicy([value],existing,referencePolicyOptions())[0];
 if(next)props.updateAttributes({...next,mode:next.mode||'',modeReason:next.modeReason||'',bodyChars:next.bodyChars??'',contentLimit:next.contentLimit??''});
 return next;
}
function removeSelection(){
 const from=props.getPos();
 if(typeof from!=='number')return;
 const to=from+props.node.nodeSize, doc=props.editor.state.doc;
 const standalone=from===1 || doc.nodeAt(from-1)?.type.name==='hardBreak';
 props.editor.commands.deleteRange({from,to:standalone && doc.nodeAt(to)?.type.name==='hardBreak'?to+1:to});
}
function inspect(event){
 // Inspecting the capsule is not selecting it for replacement. Restore a
 // text caret before the user resumes typing (especially on touch screens).
 const {selection,doc}=props.editor.state;
 if(props.node.attrs.kind==='app_selection' && selection.node && selection.from===props.getPos()){
  props.editor.commands.setTextSelection(doc.content.size-1);
 }
 const target=event.target?.closest?.('.reference-chip')||event.currentTarget;
 window.dispatchEvent(new CustomEvent('openbear:inspect-reference',{detail:{reference:{...props.node.attrs},anchor:target?.getBoundingClientRect(),updateReference:props.node.attrs.kind==='app_selection'?null:updateReference}}));
}
</script>
<template>
 <NodeViewWrapper as="span" class="reference-inline-node" :class="{'app-selection-node':node.attrs.kind==='app_selection'}" contenteditable="false">
  <ReferenceCapsule :reference="node.attrs" :invalid="invalid" @activate="inspect"/>
  <button v-if="node.attrs.kind==='app_selection'" type="button" aria-label="移除内应用引用" @mousedown.prevent @click.stop="removeSelection"><X class="ob-action-icon" aria-hidden="true"/></button>
 </NodeViewWrapper>
</template>
<style>
.reference-inline-node.app-selection-node{display:inline-flex;max-width:100%;align-items:center;vertical-align:middle}
.app-selection-node .reference-capsule,.app-selection-node .reference-chip--app_selection{min-width:0;max-width:100%}
.app-selection-node button{flex:none;width:30px;height:30px;border:0;border-radius:6px;background:none;color:var(--ob-text-muted);font-size:18px;cursor:pointer}
.app-selection-node button:hover{color:var(--ob-text);background:var(--ob-surface-muted)}
@media(max-width:760px){.app-selection-node button{width:38px;height:38px}}
</style>
