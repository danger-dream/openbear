<script setup>
import {computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch} from 'vue';
import {Check, ChevronDown, FolderOpen, Monitor} from '@lucide/vue';
import {ensureFlagFont, flag} from '../servers/flags.js';
import {isCurrentDevice, useCurrentDevice, workDeviceName} from '../workDevice.js';
import WorkDirectoryBrowser from './WorkDirectoryBrowser.vue';
import {native} from '../native/index.js';

// One draft for a single open dialog. Only the parent owns persistence:
// folder properties stage a change, while the conversation sheet has Apply.
const props = defineProps({
  data: {type: Object, required: true}, scope: Object, target: Object,
  embedded: Boolean, parentId: String, workspaceDir: String, draft: Boolean,
  running: Boolean, busy: Boolean, saving: Boolean, saveError: String,
});
const emit = defineEmits(['change', 'picking', 'cancel', 'apply']);
const fieldId = `work-device-${useId()}`;
const local = useCurrentDevice();
const list = ref(null), trigger = ref(null), browseButton = ref(null), expanded = ref(false);
const browsing = ref(false), nativeOpen = ref(false), browseError = ref('');
const edited = ref(false), restored = ref(false);
const initial = props.target || props.data.effective;
const source = computed(() => restored.value ? props.data.inherited : initial);
const selectedId = ref(source.value.serverId), asSystem = ref(source.value.asSystem === true);
const paths = new Map([['', props.workspaceDir || '']]);
const cwd = ref(source.value.cwd || '');
const inherited = computed(() => !props.draft && !edited.value && (restored.value || (!props.data.override && !props.workspaceDir)));
const inheritText = computed(() => props.scope?.conversationUuid || props.draft ? '跟随目录设置' : '继承上级设置');
const choices = computed(() => {
  const devices = [...props.data.devices];
  // A deleted or disconnected target must not silently turn into the controller.
  if (!devices.some(item => item.serverId === source.value.serverId)) devices.unshift(source.value);
  const here = devices.findIndex(item => isCurrentDevice(item, local.value));
  if (here > 0) devices.unshift(...devices.splice(here, 1));
  return devices;
});
const selected = computed(() => !edited.value ? source.value : choices.value.find(item => item.serverId === selectedId.value));
const offline = computed(() => selected.value?.online === false);
const picker = native().files.pickDirectory;
const usePicker = computed(() => isCurrentDevice(selected.value, local.value) && !offline.value && !!picker);
const browseLabel = computed(() => usePicker.value ? '选择本机目录' : '选择工作目录');
// Only a folder with a server-side confirmation check can be edited while active.
const canConfirmRunning = computed(() => !props.draft && !!props.scope?.folderId && props.data.canConfirmRunningDevice === true);
const runningLock = computed(() => props.running && !canConfirmRunning.value);
const pathBusy = computed(() => props.busy || props.saving || (runningLock.value && !props.embedded));
const pathLocked = computed(() => pathBusy.value || nativeOpen.value || browsing.value);
const locked = computed(() => runningLock.value || pathLocked.value);
const override = computed(() => selectedId.value === null ? null : {
  serverId: selectedId.value, cwd: cwd.value.trim(), ...(selectedId.value && asSystem.value ? {asSystem: true} : {}),
  ...(selected.value?.enrolledAtMs ? {enrolledAtMs: selected.value.enrolledAtMs} : {}),
});
function choiceName(device) {
  return workDeviceName(device, choices.value);
}
function isSelected(device) {
  // A stale binding and a new enrollment can share a server ID.
  return selectedId.value === device.serverId && !selected.value?.registrationChanged
    && selected.value?.enrolledAtMs === device.enrolledAtMs;
}
function platform(device) {
  if (isCurrentDevice(device, local.value)) return '当前电脑';
  return {darwin: 'macOS', linux: 'Linux', windows: 'Windows'}[device.platform] || device.platform;
}
function changed() {
  edited.value = true;
  browseError.value = '';
  emit('change', override.value);
}
function choose(id) {
  // Paths are drafts per device. A different node always needs its own
  // explicit account opt-in, even when returning to a previously edited one.
  if (id !== selectedId.value || offline.value) {
    paths.set(selectedId.value, cwd.value);
    asSystem.value = false;
    cwd.value = id === selectedId.value ? '' : paths.get(id) || '';
  }
  selectedId.value = id;
  changed();
  expanded.value = false;
  trigger.value?.focus({preventScroll: true});
}
function inherit() {
  restored.value = true;
  edited.value = false;
  expanded.value = false;
  browseError.value = '';
  selectedId.value = source.value.serverId;
  asSystem.value = source.value.asSystem === true;
  cwd.value = source.value.cwd || '';
  emit('change', null);
}
function revealSelection() {
  nextTick(() => list.value?.querySelector('[aria-pressed="true"]')?.scrollIntoView({block: 'nearest'}));
}
function toggleList() {
  expanded.value = !expanded.value;
  if (expanded.value) revealSelection();
}
function escapeList(event) {
  if (!expanded.value) return;
  event.stopPropagation();
  expanded.value = false;
  trigger.value?.focus();
}
function closeBrowser(path) {
  browsing.value = false;
  if (path) { cwd.value = path; changed(); }
  nextTick(() => browseButton.value?.focus({preventScroll: true}));
}
let disposed = false;
async function browse() {
  if (pathLocked.value || offline.value || !selected.value) return;
  expanded.value = false;
  browseError.value = '';
  if (!usePicker.value) { browsing.value = true; return; }
  nativeOpen.value = true;
  try {
    const path = await picker();
    if (!disposed && usePicker.value && !pathBusy.value && path) closeBrowser(path);
  } catch { browseError.value = '无法打开目录选择器，请直接填写工作目录'; }
  finally { nativeOpen.value = false; }
}
watch([browsing, nativeOpen], () => emit('picking', browsing.value || nativeOpen.value));
watch(locked, value => { if (value) expanded.value = false; });
watch(pathBusy, value => { if (value) browsing.value = false; });
onMounted(() => { ensureFlagFont(); revealSelection(); });
onBeforeUnmount(() => { disposed = true; });
defineExpose({revealSelection});
</script>

<template>
  <div class="device-editor" :class="{'is-embedded': embedded}" @keydown.esc="escapeList">
    <div v-if="embedded" class="device-heading">
      <label :for="browsing ? undefined : fieldId" id="folder-workspace-label">本节点工作目录</label>
      <span v-if="inherited">{{ parentId ? '继承上级' : '系统默认' }}</span>
      <button v-else type="button" :disabled="locked" @click="inherit">{{ parentId ? '继承上级' : '恢复默认' }}</button>
    </div>
    <button v-if="embedded" ref="trigger" class="device-trigger" type="button" :disabled="locked" :aria-expanded="expanded"
            :aria-label="`工作设备：${choiceName(selected)}`" :title="choiceName(selected)" @click="toggleList" @keydown.down.prevent="expanded || toggleList()">
      <span v-if="flag(selected.region)" class="device-flag" aria-hidden="true">{{ flag(selected.region) }}</span>
      <Monitor v-else class="ob-action-icon" aria-hidden="true"/>
      <span class="device-name">{{ choiceName(selected) }}</span>
      <small :class="{'is-offline': offline}">{{ offline ? '离线' : platform(selected) }}</small>
      <ChevronDown class="ob-action-icon" aria-hidden="true"/>
    </button>
    <div v-if="!embedded || expanded" ref="list" class="work-device-list" role="group" aria-label="选择设备">
      <button v-for="device in choices" v-show="!browsing || device.serverId === selectedId" :key="device.serverId" type="button" class="device-choice"
              :aria-pressed="isSelected(device)" :disabled="locked || !device.online" @click="choose(device.serverId)">
        <span v-if="flag(device.region)" class="device-flag" aria-hidden="true">{{ flag(device.region) }}</span>
        <Monitor v-else class="ob-action-icon" aria-hidden="true"/>
        <span class="device-name">{{ choiceName(device) }}</span>
        <small>{{ platform(device) }}<b v-if="!device.online" class="is-offline">离线</b></small>
        <Check v-if="isSelected(device)" class="ob-action-icon" aria-hidden="true"/>
      </button>
    </div>
    <div class="device-path">
      <label v-if="!embedded && !browsing" :for="fieldId">工作目录</label>
      <div v-if="browsing" class="chosen-directory">
        <small>已选路径</small><code v-if="cwd.trim()">{{ cwd.trim() }}</code><span v-else>使用设备默认目录</span>
      </div>
      <div v-else class="device-field">
        <input :id="fieldId" v-model="cwd" :title="cwd" :disabled="pathLocked || offline || !selected" :placeholder="selected ? '留空使用设备默认目录' : inheritText"
               autocomplete="off" spellcheck="false" @input="changed"/>
        <button v-if="usePicker || data.canBrowseDirectories" ref="browseButton" type="button" :disabled="pathLocked || offline || !selected" :title="browseLabel" :aria-label="browseLabel" @click="browse">
          <FolderOpen class="ob-action-icon" aria-hidden="true"/>
        </button>
      </div>
    </div>
    <label v-if="selectedId" class="device-identity device-detail">
      <input v-model="asSystem" type="checkbox" aria-label="使用节点系统账号" :disabled="locked || offline" @change="changed"/>
      <span>使用节点系统账号
        <small v-if="asSystem" role="status" class="is-system">执行身份：节点系统账号，可能有管理权限。</small>
        <small v-else>默认使用桌面登录用户。无桌面服务器可勾选。</small>
      </span>
    </label>
    <WorkDirectoryBrowser v-if="browsing" class="device-detail" :scope="scope" :server-id="selectedId" :enrolled-at-ms="selected?.enrolledAtMs" :as-system="asSystem"
                          :initial-path="cwd.trim()" @choose="closeBrowser" @close="closeBrowser()"/>
    <p v-if="running && canConfirmRunning" class="device-detail" role="status">当前任务继续使用原目录、设备和账号。新设置从下一轮生效，切换设备或账号时需确认受影响的会话。</p>
    <p v-else-if="running" class="device-detail" role="status">{{ embedded ? '工作目录从下一轮起生效。当前任务继续使用原目录，结束后可切换设备和账号。' : '会话运行中，结束后可以切换设备。' }}</p>
    <p v-else-if="selected?.registrationChanged" class="device-detail is-offline" role="status">无法确认电脑登记，请重新关联或手动选择工作设备。</p>
    <p v-else-if="offline" class="device-detail is-offline" role="status">设备已离线，请重新连接或选择其他设备。</p>
    <p v-else-if="draft" class="device-detail">应用时会创建会话，不发送草稿。</p>
    <p v-if="browseError || saveError" class="device-detail is-offline" role="alert">{{ browseError || saveError }}</p>
    <footer v-if="!embedded" class="device-actions">
      <button class="device-link" type="button" :disabled="locked || inherited || selectedId === null" @click="choose(null)">{{ inherited ? '已' : selectedId === null ? '将' : '' }}{{ inheritText }}</button>
      <button type="button" :disabled="saving" @click="emit('cancel')">取消</button>
      <button type="button" class="device-apply" :disabled="locked || inherited || offline" @click="emit('apply', override)">{{ saving ? '应用中…' : '应用' }}</button>
    </footer>
  </div>
</template>

<style scoped>
.device-editor { display: grid; min-width: 0; grid-template-columns: minmax(0, 1fr); gap: 12px; font-size: var(--ob-size-control); line-height: var(--ob-line-control); color: var(--ob-text); }
.device-editor.is-embedded { gap: 8px; grid-template-columns: minmax(0, 35%) minmax(0, 1fr); }
.device-heading, .work-device-list, .device-detail { grid-column: 1 / -1; min-width: 0; }
.device-heading { display: flex; align-items: center; justify-content: space-between; min-height: 28px; color: var(--ob-text-subtle); }
.device-heading label { color: var(--ob-text); font-size: var(--ob-size-body); font-weight: var(--ob-weight-title); line-height: var(--ob-line-body); }
.device-heading button { padding: 4px; border-radius: 6px; }
button:hover:not(:disabled) { background: var(--ob-hover); }
button:disabled { cursor: not-allowed; }
button:focus-visible, input:focus-visible { outline: 2px solid var(--ob-blue); outline-offset: -2px; }
.device-choice, .device-trigger { min-width: 0; display: flex; align-items: center; gap: 9px; min-height: 39px; padding: 7px 10px; border-radius: 7px; text-align: left; }
.device-trigger { grid-row: 2; border: 1px solid var(--ob-border-strong); background: var(--ob-surface-raised); }
.device-trigger[aria-expanded=true] { border-color: var(--ob-text-subtle); }
.device-trigger[aria-expanded=true] svg:last-child { transform: rotate(180deg); }
.device-flag, .device-choice > svg:first-child, .device-trigger > svg:first-child { width: 20px; text-align: center; }
.device-flag { flex: none; font: var(--ob-size-section)/1 'Twemoji Country Flags', 'Apple Color Emoji', 'Noto Color Emoji', sans-serif; }
.device-name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.device-trigger .device-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
small, p, .device-path > label { margin: 0; color: var(--ob-text-subtle); font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); overflow-wrap: anywhere; }
.device-choice small, .device-trigger small { flex: none; max-width: 42%; }
.device-choice b { margin-left: 6px; font-weight: var(--ob-weight-medium); }
.work-device-list { display: grid; gap: 3px; max-height: min(37dvh, 290px); overflow-y: auto; overscroll-behavior: contain; }
.is-embedded .work-device-list { grid-row: 3; border: 1px solid var(--ob-border); border-radius: 9px; padding: 4px; }
.work-device-list .device-choice[aria-pressed=true] { background: var(--ob-chat-selected); }
.device-field { display: flex; align-items: center; min-width: 0; gap: 5px; }
.chosen-directory { display: flex; align-items: baseline; gap: 8px; min-width: 0; padding: 5px 0; }
.chosen-directory small { flex: none; }
.chosen-directory code { overflow-wrap: anywhere; max-height: 60px; overflow: auto; }
.is-embedded .chosen-directory { padding: 10px; }
.device-path > label { display: block; margin-bottom: 6px; }
.device-field input {
  flex: 1; min-width: 0; height: 40px; font: var(--ob-size-control)/var(--ob-line-control) var(--ob-font-mono); padding: 8px 10px;
  color: var(--ob-text); background: var(--ob-surface-raised); border: 1px solid var(--ob-border-strong); border-radius: 7px;
}
.device-field input:not(:focus) { text-overflow: ellipsis; }
.device-field input::placeholder { font-family: var(--ob-font-ui); }
.device-field button { flex: none; width: 40px; height: 40px; display: grid; place-items: center; border-radius: 7px; border: 1px solid var(--ob-border-strong); }
.device-field .ob-action-icon { width: var(--ob-icon-toolbar); height: var(--ob-icon-toolbar); }
.device-identity { display: flex; align-items: flex-start; gap: 8px; min-height: 40px; cursor: pointer; }
.device-identity input { flex: none; width: 16px; height: 16px; margin-top: 2px; accent-color: var(--ob-text); }
.device-identity small { display: block; }
.device-identity .is-system { color: var(--ob-warning); }
.device-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 8px; }
.device-actions button { border-radius: 9px; min-height: 36px; padding: 5px 12px; }
.device-actions .device-link { margin-right: auto; color: var(--ob-text-subtle); padding-inline: 4px; font-size: var(--ob-size-caption); }
.device-actions button:disabled, .device-field button:disabled, .device-heading button:disabled { opacity: .5; }
.device-actions button.device-apply, .device-actions button.device-apply:hover {
  background: var(--ob-chat-button); color: var(--ob-chat-button-text); font-weight: var(--ob-weight-title); padding-inline: 16px; font-size: var(--ob-size-body);
}
.is-offline { color: var(--ob-danger); }
@media (max-width: 760px), (hover: none) and (pointer: coarse) {
  .device-choice, .device-trigger, .device-actions button, .device-field button, .device-field input { min-height: 44px; }
  .device-heading, .device-heading button { min-height: 34px; }
  .device-choice, .device-trigger { font-size: var(--ob-size-body); }
  .device-field input { font-size: 16px; }
  .device-field .ob-action-icon { width: var(--ob-icon-touch); height: var(--ob-icon-touch); }
}
@media (max-width: 760px) {
  .is-embedded .chosen-directory { padding: 2px 0; }
  .device-editor.is-embedded { grid-template-columns: minmax(0, 1fr); }
  .work-device-list { max-height: clamp(44px, calc(var(--mobile-viewport-height, 100dvh) - 300px - env(safe-area-inset-bottom, 0px)), min(35vh, 290px)); }
}
</style>
