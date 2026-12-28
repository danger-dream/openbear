<script setup>
import {ref, watch} from 'vue';
import {Api} from '../api.js';
import {ok} from '../instances/instanceHelpers.js';
import {bytes, safeError} from './serverHelpers.js';

const props = defineProps({release: Object});
const emit = defineEmits(['imported']);
const labels = {'openbear-node-linux-amd64': 'Linux x64', 'openbear-node-linux-arm64': 'Linux ARM64',
  'openbear-node-darwin-arm64': 'macOS ARM64', 'openbear-node-windows-amd64.exe': 'Windows x64'};
const opened = ref(false), packages = ref([]), busy = ref(''), error = ref(''), message = ref('');
const importing = ref(false), picker = ref(null), manifest = ref(null), binary = ref(null), pin = ref('');
async function request(action, run) {
  if (busy.value) return;
  busy.value = action;
  error.value = message.value = '';
  try {
    const response = ok(await run());
    packages.value = response.packages;
    if (action === 'import') {
      message.value = `${labels[binary.value.name]} 已校验并保存。`;
      importing.value = false;
      manifest.value = binary.value = null;
      pin.value = '';
      emit('imported', response.release);
    }
  } catch (e) { error.value = safeError(e); }
  finally { busy.value = ''; }
}
function refresh() { return request('refresh', Api.nodePackages); }
watch([opened, () => props.release?.checkedAtMs], () => { if (opened.value) refresh(); });
function selectFiles(event) {
  const files = Array.from(event.target.files);
  manifest.value = files.find(f => f.name === 'manifest.json');
  binary.value = files.find(f => Object.hasOwn(labels, f.name));
  error.value = files.length === 2 && manifest.value && binary.value ? '' : '请同时选择 manifest.json 和一个原名未改的节点程序。';
  if (error.value) binary.value = null;
  pin.value = '';
  event.target.value = '';
}
function submit() {
  const data = new FormData();
  data.append('manifest', manifest.value);
  data.append('binary', binary.value);
  return request('import', () => Api.importNodePackage(data, pin.value.trim()));
}
</script>
<template>
  <div class="sv-offline">
    <div class="ob-inline">
      <button type="button" class="ix-text-button" :aria-expanded="opened" @click="opened = !opened">{{ opened ? '收起离线包' : '管理离线包' }}</button>
      <template v-if="opened">
        <span class="ob-grow" />
        <button type="button" class="ix-text-button" :disabled="!!busy" @click="refresh">{{ busy === 'refresh' ? '校验中…' : '刷新' }}</button>
        <button type="button" class="ix-text-button" :disabled="!!busy" @click="importing = !importing; error = message = ''">{{ importing ? '取消导入' : '导入' }}</button>
      </template>
    </div>
    <template v-if="opened">
      <div v-for="p in packages" :key="p.name" class="np-row">
        <div>{{ labels[p.name] }}<small>{{ p.version || '暂无版本' }}{{ p.ready ? ` · ${bytes(p.bytes)}` : '' }}{{ p.headless ? ' · 支持无屏恢复' : '' }}</small></div>
        <span class="ob-dot" :data-tone="p.ready ? 'ok' : 'off'">{{ p.ready ? p.fallback ? '备用包' : '可离线用' : p.corrupt ? '校验失败' : '缺包' }}</span>
        <button v-if="p.canFetch && (!p.ready || p.fallback)" type="button" class="ix-text-button" :disabled="!!busy" @click="request(p.name, () => Api.prepareNodePackage(p.name))">{{ busy === p.name ? '下载中…' : '下载' }}</button>
      </div>
      <small v-if="!importing">节点从主控获取程序。备用包只用于兼容的安装或升级，不会自动降级。</small>
      <div v-else class="np-import">
        <small>同时选择同一正式版或已允许的测试版的 manifest.json 和一个节点程序。导入后，已开启自动更新的节点可能使用该版本。</small>
        <input ref="picker" type="file" multiple hidden @change="selectFiles" />
        <button type="button" class="ix-text-button" :disabled="!!busy" @click="picker.click()">{{ binary ? `${labels[binary.name]} 和清单 · 重选` : '选择两个文件' }}</button>
        <small>主控没有该版清单时，须从可信来源另取清单的 SHA-256，不能用待导入文件自行计算的值。</small>
        <input v-model="pin" class="mono" autocomplete="off" aria-label="清单 SHA-256" placeholder="清单 SHA-256（主控已有清单可留空）" maxlength="64" :disabled="!!busy" @keydown.enter.prevent />
        <button type="button" class="ix-text-button" :disabled="!!busy || !binary || !!pin && !/^[a-f\d]{64}$/i.test(pin)" @click="submit">{{ busy === 'import' ? '正在校验并导入…' : '校验并导入' }}</button>
      </div>
      <small v-if="error || message" :role="error ? 'alert' : 'status'">{{ error || message }}</small>
    </template>
  </div>
</template>
<style scoped>
.sv-offline, .np-import {display:grid; gap:8px; min-width:0; overflow-wrap:anywhere}
.np-row {display:flex; align-items:center; flex-wrap:wrap; gap:6px 10px; border-top:1px solid var(--ob-chat-line); padding-top:8px}
.np-row > div {flex:1 1 136px; min-width:0}
.np-row small {display:block}
.np-import button {justify-self:start}
.np-import input[type=file] {display:none}
.sv-offline [role=alert] {color:var(--ob-danger)}
</style>
