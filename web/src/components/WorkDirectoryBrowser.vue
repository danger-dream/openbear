<script setup>
import {nextTick, onBeforeUnmount, onMounted, ref, shallowRef} from 'vue';
import {ArrowUp, ChevronRight, Folder, X} from '@lucide/vue';
import {Api, apiError} from '../api.js';

const props = defineProps({scope: Object, serverId: String, enrolledAtMs: Number, asSystem: Boolean, initialPath: String});
const emit = defineEmits(['choose', 'close']);
const panel = ref(null), data = shallowRef(null), loading = ref(false), error = ref(''), requested = ref('');
const controller = new AbortController();
const messages = {
  invalid_file_path: '请填写设备上的绝对路径，或从默认目录开始。',
  work_device_registration_changed: '设备登记已改变，请重新选择工作设备。',
  node_offline: '设备已离线。', capability_disabled: '节点未开启命令执行，无法浏览目录。',
  desktop_user_unavailable: '无法访问桌面登录用户的目录。', desktop_session_locked: '桌面已锁定，请解锁后重试。',
  node_update_required: '此节点不支持以桌面用户身份浏览，请更新节点或手动填写。',
};
async function load(path) {
  if (loading.value) return;
  requested.value = path;
  loading.value = true;
  error.value = '';
  try {
    const result = await Api.workDirectories(props.scope, {serverId: props.serverId, enrolledAtMs: props.enrolledAtMs, path, asSystem: props.asSystem}, controller.signal);
    if (!result?.ok || !Array.isArray(result.directories)) throw new Error(result?.error);
    data.value = result;
  } catch (e) {
    error.value = messages[apiError(e)] || '无法打开此目录，请检查路径和访问权限，或手动填写。';
  } finally {
    loading.value = false;
    await nextTick();
    if (!panel.value?.contains(document.activeElement)) panel.value?.focus({preventScroll: true});
    panel.value?.scrollIntoView({block: 'nearest'});
  }
}
function child(name) {
  const {path, canSelect} = data.value;
  // On Windows the virtual root lists drive letters, not a selectable directory.
  return canSelect ? `${path.replace(/\/$/, '')}/${name}` : `${name}/`;
}
onMounted(() => {
  panel.value.focus({preventScroll: true});
  void load(props.initialPath);
});
onBeforeUnmount(() => controller.abort());
</script>

<template>
  <div ref="panel" class="directory-browser" role="group" aria-label="选择工作目录" tabindex="-1" @keydown.esc.stop.prevent="emit('close')">
    <div class="directory-head">
      <button type="button" title="上级目录" aria-label="上级目录" :disabled="loading || !(error ? data?.path : data?.parent)" @click="load(error ? data.path : data.parent)"><ArrowUp class="ob-action-icon"/></button>
      <div class="browsing-path" aria-live="polite">
        <span>{{ error ? '无法打开' : '正在浏览' }}</span>
        <code v-if="loading || error">{{ requested || '默认目录' }}</code>
        <code v-else>{{ data?.canSelect === false ? '驱动器' : data?.path }}</code>
      </div>
      <button type="button" title="关闭目录选择" aria-label="关闭目录选择" @click="emit('close')"><X class="ob-action-icon"/></button>
    </div>
    <p v-if="loading" role="status">正在读取目录…</p>
    <p v-else-if="error" role="alert">{{ error }} <button type="button" @click="load(requested)">重试</button></p>
    <div v-else-if="data" class="directory-list">
      <button v-for="name in data.directories" :key="name" type="button" @click="load(child(name))">
        <Folder class="ob-action-icon" aria-hidden="true"/><span>{{ name }}</span><ChevronRight class="ob-action-icon" aria-hidden="true"/>
      </button>
      <p v-if="data.truncated">仅显示部分目录，也可以手动填写路径。</p>
      <p v-else-if="!data.directories.length">没有子目录</p>
    </div>
    <div class="directory-actions">
      <button v-if="requested" type="button" :disabled="loading" @click="load('')">回到默认目录</button>
      <button type="button" :disabled="loading || !!error || !data?.canSelect" @click="emit('choose', data.path)">选择此目录</button>
    </div>
  </div>
</template>

<style scoped>
.directory-browser { min-width: 0; border: 1px solid var(--ob-border-strong); border-radius: 9px; background: var(--ob-surface); padding: 4px; color: var(--ob-text); font-size: var(--ob-size-control); line-height: var(--ob-line-control); outline: none; }
.directory-head, .directory-actions, button { display: flex; align-items: center; gap: 6px; }
.directory-head { border-bottom: 1px solid var(--ob-border); }
.browsing-path { flex: 1; display: flex; align-items: baseline; flex-wrap: wrap; column-gap: 8px; min-width: 0; max-height: 60px; overflow: auto; }
.browsing-path span { white-space: nowrap; color: var(--ob-text-subtle); font-size: var(--ob-size-caption); }
.browsing-path code { min-width: 0; overflow-wrap: anywhere; }
button { flex: none; justify-content: center; min-width: 34px; min-height: 34px; border-radius: 7px; padding: 4px 8px; }
button:hover:not(:disabled) { background: var(--ob-hover); }
button:disabled { color: var(--ob-text-disabled); cursor: not-allowed; }
button:focus-visible { outline: 2px solid var(--ob-blue); outline-offset: -2px; }
.directory-list { max-height: min(28dvh, 220px); overflow: auto; overscroll-behavior: contain; }
.directory-list button { width: 100%; gap: 9px; }
.directory-list span { flex: 1; text-align: left; overflow-wrap: anywhere; white-space: pre-wrap; }
p { margin: 0; padding: 10px; color: var(--ob-text-subtle); }
p[role=alert] { color: var(--ob-danger); }
p button { display: inline-flex; color: var(--ob-text); }
.directory-actions { justify-content: space-between; border-top: 1px solid var(--ob-border); padding-top: 4px; }
.directory-actions button:last-child { margin-left: auto; }
.directory-actions button:last-child:not(:disabled) { background: var(--ob-chat-button); color: var(--ob-chat-button-text); }
@media (max-width: 760px), (hover: none) and (pointer: coarse) {
  button { min-width: 40px; min-height: 40px; }
  .directory-list { max-height: min(24dvh, 200px); }
}
</style>
