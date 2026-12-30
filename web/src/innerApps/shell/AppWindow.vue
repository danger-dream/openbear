<script setup>
import {defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, shallowRef} from 'vue';
import {ElMessageBox} from 'element-plus';
import {native} from '../../native/index.js';
import {watchAppWindow, windowTarget} from './appWindow.js';
import AppWorkspace from './AppWorkspace.vue';

const AppCenter = defineAsyncComponent(() => import('../AppCenter.vue'));
const host = native().window;
const appId = new URLSearchParams(location.search).get('appId');
const conversation = ref(windowTarget(location.hash).conversationUuid);
const workspace = shallowRef(null), center = shallowRef(null);
let unsubscribe, stopUpdates, revision = 0;
function display(detail) {
  center.value = null;
  workspace.value?.open({...detail, appId});
  if (workspace.value?.active) workspace.value.active.onSaved = (version, stateRevision) => host.postInnerEvent({type:'saved', version, stateRevision});
}
function update(message) {
  if (message?.type === 'saved') return workspace.value?.active?.savedElsewhere?.(message);
  if (message?.type !== 'promoted' || message.handle !== conversation.value || !message.handle?.startsWith('local:') ||
      typeof message.conversationUuid !== 'string' || !message.conversationUuid || message.conversationUuid.startsWith('local:')) return;
  // Keep the live iframe and any pending input; only its chat owner changed.
  conversation.value = message.conversationUuid;
  const hash = new URLSearchParams(location.hash.slice(1));
  hash.set('conversation', conversation.value);
  history.replaceState(null, '', `#${hash}`);
}
async function retarget(hash) {
  const seq = ++revision, target = windowTarget(hash);
  conversation.value = target.conversationUuid;
  if (hash !== location.hash) history.replaceState(null, '', location.pathname + location.search + hash);
  await nextTick();
  if (seq === revision) display(target);
}
function manage({detail}) { center.value = detail; }
function notify({type, detail}) {
  if (detail?.appId !== appId) return;
  if (type === 'openbear:app-opened') host.postInnerEvent({type:'opened', lastOpenedAt:detail.lastOpenedAt});
  else host.postInnerEvent({type:'changed', starred:detail.starred});
}
function ask({doc, selection, text, edit}) {
  if (!doc || doc.appId !== appId) return;
  center.value = null;
  // Never put the document, inputs or an application's proposed question in a URL.
  host.postInnerEvent({type:'ask', conversationUuid:conversation.value, version:doc.version, snapshot:doc.snapshot,
    selection: selection ? {indices:selection.indices, values:selection.values} : null, text, edit:!!edit});
}
let leaving = false, discard = false;
async function leave(event) {
  const app = workspace.value?.active;
  if (discard || !app?.drafts?.size) return;
  event.preventDefault();
  event.returnValue = '';
  app.flush?.();
  // The client's quit check sends a synthetic event and owns its own confirmation.
  if (!event.isTrusted || leaving) return;
  leaving = true;
  try {
    await app.saving;
    if (app.drafts.size) {
      await ElMessageBox.confirm('关闭后将丢失尚未保存的输入。', '内应用尚未保存',
        {confirmButtonText:'放弃并关闭', cancelButtonText:'继续使用', type:'warning'});
      discard = true;
    }
    window.close();
  } catch { /* The user kept the window open. */ }
  finally { leaving = false; }
}
onMounted(() => {
  document.documentElement.classList.add('obd-standalone','obd-inner-app');
  window.addEventListener('openbear:apps-center', manage);
  window.addEventListener('openbear:apps-changed', notify);
  window.addEventListener('openbear:app-opened', notify);
  window.addEventListener('beforeunload', leave);
  stopUpdates = watchAppWindow(appId, update);
  unsubscribe = host.onInnerTarget(retarget);
  if (!revision) retarget(location.hash);
});
onBeforeUnmount(() => {
  unsubscribe?.();
  stopUpdates?.();
  document.documentElement.classList.remove('obd-standalone','obd-inner-app');
  window.removeEventListener('openbear:apps-center', manage);
  window.removeEventListener('openbear:apps-changed', notify);
  window.removeEventListener('openbear:app-opened', notify);
  window.removeEventListener('beforeunload', leave);
});
</script>

<template>
  <AppWorkspace ref="workspace" standalone :conversation-uuid="conversation" @ask="ask"/>
  <AppCenter v-if="center" :target="center" @dismiss="center = null" @open="display"
    @edit="ask({doc:$event, edit:true, text:'请在这个内应用的当前版本上修改：'})"/>
</template>

<style>
html.obd.obd-inner-app { --obd-bar: 48px; }
html.obd.obd-inner-app #obd-drag { display: none; }
html.obd-inner-app .ia-pane.full .ia-frame.window .ia-bar {
  min-height: var(--obd-bar); padding: 5px max(10px,var(--obd-right)) 5px max(16px,var(--obd-left));
}
html.obd-inner-app .ia-frame.window .ia-id { overflow: hidden; flex-direction: row; align-items: center; }
html.obd-inner-app .ia-frame.window .ia-id strong { display: block; white-space: nowrap; }
</style>
