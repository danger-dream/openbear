<script setup>
import {computed, onBeforeUnmount, onMounted, ref, shallowRef, watch} from 'vue';
import {Monitor, MonitorCog} from '@lucide/vue';
import {ElMessage} from 'element-plus';
import {Api, apiError} from '../api.js';
import {draftWorkTarget, useCurrentDevice, workDeviceError, workDeviceName} from '../workDevice.js';
import {connectionTitle, linkState, reconnecting} from '../references/controllerLink.js';
import ConnectionNotice from './ConnectionNotice.vue';
import WorkDeviceFields from './WorkDeviceFields.vue';
import ConversationSheet from '../views/consoleView/ConversationSheet.vue';

const props = defineProps({
  conversationUuid: String, folderId: String, folderName: String,
  running: Boolean, busy: Boolean, saveConversation: Function, confirmFolderChange: Function,
});
const emit = defineEmits(['closed']);
const fields = ref(null);
const folder = computed(() => !props.conversationUuid);
const draft = computed(() => props.conversationUuid === 'local:new');
const scope = computed(() => folder.value || draft.value
  ? {folderId: props.folderId || ''} : {conversationUuid: props.conversationUuid});
const local = useCurrentDevice();
const open = ref(false), loading = ref(false), saving = ref(false);
const data = shallowRef(null), loadError = ref(''), saveError = ref('');
const target = computed(() => !data.value ? null : draft.value
  ? draftWorkTarget(data.value, local.value, !props.folderId) : data.value.effective);
const systemTarget = computed(() => Boolean(target.value?.serverId && target.value.asSystem === true));
const targetName = computed(() => workDeviceName(target.value, data.value?.devices || []));
const deviceLabel = computed(() => {
  const name = targetName.value;
  const raw = target.value?.name;
  if (raw && name !== raw) return [`${raw} · `, name.slice(raw.length + 3)];
  const chars = Array.from(name);
  if (chars.length < 5) return [name, ''];
  return [chars.slice(0, -2).join(''), chars.slice(-2).join('')];
});
const disconnected = computed(() => reconnecting.value || linkState.value === 'expired');
const controller = computed(() => target.value?.serverId === '');
const offline = computed(() => controller.value ? ['offline', 'expired'].includes(linkState.value) : target.value?.online === false);
const title = computed(() => ['工作设备', target.value && targetName.value, systemTarget.value && '节点系统账号',
  !controller.value && offline.value && '离线', target.value?.cwd, disconnected.value ? connectionTitle.value : loadError.value].filter(Boolean).join(' · '));

let request = 0;
let refreshAfterClose = false;
async function load() {
  if (disconnected.value) return;
  refreshAfterClose = false;
  const id = ++request;
  loading.value = true;
  loadError.value = saveError.value = '';
  try {
    const result = await Api.workDevice(scope.value);
    if (id !== request) return;
    if (!result?.effective || !Array.isArray(result.devices)) {
      if (open.value) loadError.value = result?.error || '工作设备暂不可用';
      return;
    }
    data.value = result;
  } catch (error) {
    if (id !== request) return;
    // Only ordinary user conversations have a work-device scope.
    if (!open.value && [403, 404, 405].includes(error.response?.status)) data.value = null;
    else loadError.value = error.response ? apiError(error) : '未能读取工作设备，请重试';
  } finally {
    if (id === request) loading.value = false;
  }
}
function show() {
  open.value = true;
  void load();
}
function refresh() {
  if (open.value || saving.value) refreshAfterClose = true;
  else void load();
}
function captureForSend() {
  // The receipt may arrive much later (e.g. after a large upload). The server
  // checks only the identity the user actually saw, never accepts a routing hint.
  if (loading.value || saving.value || loadError.value) {
    if (loadError.value) refresh();
    throw new Error('正在核对工作设备，请稍后再发送。');
  }
  const item = target.value;
  if (!item) return undefined; // e.g. non-user conversations have no device scope
  if (item.registrationChanged) throw new Error(workDeviceError('work_device_registration_changed'));
  return {serverId: item.serverId, cwd: item.cwd || '', asSystem: item.asSystem === true, enrolledAtMs: item.enrolledAtMs};
}
defineExpose({captureForSend, refresh});
watch([() => props.conversationUuid, () => props.folderId], ([uuid], [previous]) => {
  if (uuid !== previous || draft.value || folder.value) {
    open.value = false;
    data.value = null;
    void load();
  } else refresh();
});
watch(disconnected, down => {
  if (down) {
    if (loading.value) { request++; loading.value = false; }
    loadError.value = '';
    return;
  }
  // A live editor owns the unsaved path until the user closes or applies it.
  if (linkState.value !== 'online') return;
  if ((open.value && data.value) || saving.value) refreshAfterClose = true;
  else void load();
});
watch([open, saving], ([shown, busy]) => {
  if (!shown && !busy && refreshAfterClose) refresh();
});
watch(local, refresh);
onMounted(() => {
  if (folder.value) show(); else void load();
  window.addEventListener('focus', refresh);
  window.addEventListener('openbear:folder-properties-changed', refresh);
  window.addEventListener('openbear:folder-device-changed', refresh);
});
onBeforeUnmount(() => {
  request++;
  window.removeEventListener('focus', refresh);
  window.removeEventListener('openbear:folder-properties-changed', refresh);
  window.removeEventListener('openbear:folder-device-changed', refresh);
});

async function apply(override) {
  if (props.busy || loading.value || saving.value || disconnected.value) return;
  if (props.running && (!folder.value || !data.value?.canConfirmRunningDevice)) return;
  const id = request;
  saving.value = true;
  saveError.value = '';
  try {
    let result;
    if (!folder.value) result = await props.saveConversation(override);
    else {
      // The independent folder editor has no properties preview. Its first
      // PUT rolls back and returns the exact impact if confirmation is needed.
      const scopeAtSubmit = scope.value;
      try { result = await Api.setWorkDevice(scopeAtSubmit, override); }
      catch (error) {
        const {code, impact} = error.response?.data || {};
        if (code !== 'work_device_confirmation_required' || !impact?.deviceChangeVersion || !props.confirmFolderChange) throw error;
        if (id !== request || !open.value || !await props.confirmFolderChange(impact)) return;
        if (id !== request || !open.value || props.busy || disconnected.value) return;
        result = await Api.setWorkDevice({...scopeAtSubmit, confirmedDeviceChange: impact.deviceChangeVersion}, override);
      }
    }
    if (result?.ok === false) throw new Error(result.error || '未能保存工作设备');
    if (id === request) open.value = false;
    if (folder.value) window.dispatchEvent(new CustomEvent('openbear:folder-device-changed'));
    else if (id === request && result?.effective && Array.isArray(result.devices)) data.value = result;
    // Applying a choice on an unsent draft can itself assign a real UUID.
    else await load();
  } catch (error) {
    const message = workDeviceError(apiError(error));
    if (id === request && open.value) saveError.value = message;
    else ElMessage.error(message);
  } finally { saving.value = false; }
}
</script>

<template>
  <button v-if="!folder && (target || loadError || disconnected)" type="button" class="work-device-trigger"
          :class="{'is-offline': offline, 'is-reconnecting': !offline && controller && reconnecting}"
          :title="title" :aria-label="title" aria-haspopup="dialog" :aria-expanded="open" :disabled="saving" @click="show">
    <component :is="systemTarget ? MonitorCog : Monitor" :class="{'is-system': systemTarget}" :size="16" :stroke-width="1.6" aria-hidden="true"/>
    <span class="device-name" :class="{'has-device-id': target?.name && targetName !== target.name}"><span>{{ deviceLabel[0] }}</span>{{ deviceLabel[1] }}</span><small v-if="target?.online === false">离线</small>
  </button>
  <ConversationSheet v-model="open" title="工作设备" panel-class="work-device-sheet mobile-viewport-dialog" @opened="fields?.revealSelection()" @closed="emit('closed')">
    <p v-if="folder" class="device-note folder-name">目录 · {{ props.folderName }}</p>
    <ConnectionNotice v-if="open" inline :state="linkState" :label="connectionTitle" />
    <p v-if="loading" class="device-note" role="status">正在读取工作设备…</p>
    <p v-else-if="loadError" role="alert" class="device-note is-offline">{{ loadError }} <button type="button" class="device-link" @click="load">重试</button></p>
    <WorkDeviceFields v-else-if="data" ref="fields" :data="data" :scope="scope" :target="target" :draft="draft"
                      :running="running" :busy="busy || disconnected" :saving="saving" :save-error="saveError"
                      @change="saveError = ''" @cancel="open = false" @apply="apply"/>
  </ConversationSheet>
</template>

<style scoped>
.work-device-trigger {
  display: inline-flex; align-items: center; gap: 6px; min-width: 0; min-height: 32px; max-width: 172px; padding: 6px 7px;
  border-radius: 7px; color: var(--ob-text-subtle); font-size: var(--ob-size-caption); white-space: nowrap;
}
.work-device-trigger svg, .work-device-trigger small { flex: none; font-size: inherit; }
.device-name { display: inline-flex; min-width: 0; overflow: hidden; }
.device-name > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.work-device-trigger:hover, .work-device-trigger[aria-expanded="true"], .device-link:hover { background: var(--ob-hover); }
.work-device-trigger:focus-visible { outline: 2px solid var(--ob-focus); }
.device-note { margin-top: 10px; color: var(--ob-text-subtle); font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); overflow-wrap: anywhere; }
.folder-name { margin: 0 0 12px; }
.device-link { border-radius: 9px; color: var(--ob-text); min-height: 36px; padding: 5px 12px; font-size: var(--ob-size-control); }
.work-device-trigger:not(.is-offline) .is-system { color: var(--ob-warning); }
.is-offline { color: var(--ob-danger); }
.is-reconnecting { color: var(--ob-warning); }
@media (max-width: 760px), (hover: none) and (pointer: coarse) {
  .work-device-trigger { min-height: 44px; }
}
@container run-controls (max-width: 364px) {
  .work-device-trigger { gap: 4px; padding-inline: 4px; }
  .work-device-trigger.is-offline svg { display: none; }
}
@media (max-width: 760px) {
  .work-device-trigger { padding: 4px; justify-content: center; min-width: 38px; }
}
@media (max-width: 360px) {
  .device-name.has-device-id > span { display: none; }
}
</style>
<style>
.work-device-sheet.el-dialog {
  width: min(396px, calc(100vw - 24px)); max-height: calc(100dvh - 24px); overflow-y: auto; padding: 22px;
  border-radius: 18px; border: 1px solid var(--ob-border); background: var(--ob-surface-raised); box-shadow: var(--ob-shadow-dialog);
}
.work-device-sheet.el-dialog .el-dialog__title { font-size: var(--ob-size-section); font-weight: var(--ob-weight-title); }
.work-device-sheet.el-dialog .el-dialog__headerbtn { top: 12px; right: 10px; }
</style>
