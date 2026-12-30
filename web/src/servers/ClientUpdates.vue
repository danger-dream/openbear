<script setup>
import { computed, ref } from 'vue';
import { ChevronDown, Monitor, RefreshCw } from '@lucide/vue';
import { ElMessage } from 'element-plus';
import { Api } from '../api.js';
import { ok, relativeTime, timeLabel } from '../instances/instanceHelpers.js';
import { safeError } from './serverHelpers.js';

const props = defineProps({ items: {type: Array, required: true}, single: Boolean, now: Number });
const emit = defineEmits(['changed']);
const expanded = ref(false), busy = ref('');
const clients = computed(() => props.items.filter(s => s.node?.client).map(s => ({
  id: s.id, name: s.name, online: Boolean(s.node.online), ...s.node.client,
})));
const ready = computed(() => clients.value.filter(c => c.canPrepare && c.ticket));
const summary = computed(() => {
  const count = phase => clients.value.filter(c => phase.includes(c.phase)).length;
  const waiting = count(['queued']), pending = count(['pending', 'staged']);
  const full = clients.value.filter(c => c.state === 'runtime' && !c.phase).length;
  return [ready.value.length && `${ready.value.length} 可更新核心`, waiting && `${waiting} 已排队`,
    pending && `${pending} 待启用`, full && `${full} 需完整安装包`].filter(Boolean).join(' · ');
});
const reasons = {
  node_update_required: '请先更新节点', capability_disabled: '节点未开启命令执行', desktop_busy: '桌面正忙，稍后再试',
  node_connection_lost: '节点断开，尚未确认准备结果', invalid_client_receipt: '未收到有效的准备回执',
  client_association_changed: '设备关联已变化，请刷新', client_target_changed: '更新目标已变化，请重新检查',
  client_core_download_failed: '下载或校验失败', client_core_invalid: '更新包校验失败',
  client_not_associated: '当前桌面用户未关联此安装', desktop_no_active_session: '这台设备尚无人登录桌面',
  client_runtime_mismatch: '需要在本机安装新版运行环境', client_version_not_newer: '请刷新并核对运行版本',
  client_core_blocked: '此版本曾启动失败或已回退。请等待新版本，或在本机手动处理。',
  client_core_unavailable: '更新包已不可用', desktop_session_changed: '登录用户已变化',
};
function status(c) {
  if (c.phase === 'withdrawn') return '待启用版本已撤回，请在客户端重新检查';
  if (c.phase === 'trial') return `${c.version} 正在试运行，等待启动确认`;
  if (c.error === 'client_report_stale') return '超过 7 天未上报，请打开客户端重新连接';
  if (c.phase === 'queued') return c.online ? `正在准备 ${c.requested}` : `已排队 · 节点上线后准备 ${c.requested}`;
  if (c.phase === 'staged') return `节点已准备 ${c.pending} · 待启用`;
  if (c.phase === 'pending') return `${c.pending} 待启用 · 下次启动生效`;
  if (c.phase === 'failed') return reasons[c.error] || '未能确认准备结果，请检查设备和桌面登录状态';
  if (c.state === 'current') return '已是目标版本';
  if (c.state === 'runtime') return `${c.target} 需要完整安装包，由客户端按更新设置处理`;
  if (c.state === 'ahead') return '比目标版本新，不降级';
  if (c.state === 'withdrawn') return '运行版本已撤回，暂无可用升级';
  if (!c.target) return '暂时没有可用的客户端版本';
  const change = c.state === 'mismatch' ? `同版本有不同构建 · ${c.targetBuild}` : `可更新至 ${c.target}`;
  return c.error ? `${change} · ${reasons[c.error] || '节点暂不可用'}` : change;
}
async function check() {
  if (busy.value) return;
  busy.value = 'check';
  try {
    const {error} = ok(await Api.checkClientRelease());
    emit('changed');
    if (error === 'github_unreachable') ElMessage.warning('暂时无法刷新公开版本，请稍后重试');
    else ElMessage.success('已检查客户端更新');
  } catch (e) { ElMessage.error(safeError(e)); }
  finally { busy.value = ''; }
}
async function prepare(list) {
  if (busy.value || !list.length) return;
  busy.value = list.length === 1 ? list[0].id : 'all';
  const devices = list.map(c => ({serverId: c.id, ticket: c.ticket}));
  try {
    const results = [];
    for (let i = 0; i < devices.length; i += 50) results.push(...ok(await Api.prepareServerClients(devices.slice(i, i + 50))).items);
    const staged = results.filter(i => i.phase === 'staged').length;
    const queued = results.filter(i => i.phase === 'queued').length;
    const failed = results.filter(i => !i.ok);
    const message = [staged && `${staged} 台已准备，待客户端下次启动`, queued && `${queued} 台已排队`,
      failed.length && `${failed.length} 台未确认：${reasons[failed[0].error] || '请查看设备状态'}`].filter(Boolean).join('；');
    ElMessage[failed.length ? 'warning' : 'success'](message);
  } catch (e) { ElMessage.error(`未确认准备结果，请刷新后核对。${safeError(e)}`); }
  finally { emit('changed'); busy.value = ''; }
}
</script>

<template>
  <section v-if="clients.length" class="sv-clients" aria-label="桌面客户端更新" :aria-busy="Boolean(busy)">
    <header v-if="!single">
      <button class="cl-toggle" type="button" :aria-expanded="expanded" @click="expanded = !expanded">
        <Monitor class="ob-action-icon" aria-hidden="true" />
        <span class="cl-caption"><strong>桌面客户端 · {{ clients.length }} 台</strong><span v-if="summary">{{ summary }}</span></span>
        <ChevronDown class="ob-action-icon" aria-hidden="true" />
      </button>
      <button class="ix-text-button cl-check" type="button" :disabled="Boolean(busy)" @click="check">
        <RefreshCw class="ob-action-icon" aria-hidden="true" />{{ busy === 'check' ? '检查中…' : '检查更新' }}
      </button>
    </header>
    <template v-if="single || expanded">
      <div v-if="!single" class="cl-intro">
        <span class="instance-muted">只准备核心更新，离线时排队，下次启动生效。<span>不会自动重启。</span></span>
        <el-button v-if="ready.length > 1" size="small" :disabled="Boolean(busy)" :loading="busy === 'all'" @click="prepare(ready)">全部准备（{{ ready.length }}）</el-button>
      </div>
      <div v-for="c in clients" :key="c.id" class="cl-row" :data-phase="c.phase || c.state">
        <div class="cl-info">
          <strong>{{ single ? '桌面客户端' : c.name }}</strong>
          <span class="cl-version" :title="`构建 ${c.build} · ${timeLabel(c.reportedAtMs)}`">运行版本 {{ c.version }} <time>· {{ relativeTime(c.reportedAtMs, now) }}上报</time></span>
          <span class="cl-status">{{ status(c) }}</span>
        </div>
        <div v-if="single || c.canPrepare" class="instance-actions">
          <button v-if="single" class="ix-text-button cl-check" type="button" aria-label="检查客户端更新" :disabled="Boolean(busy)" @click="check"><RefreshCw class="ob-action-icon" aria-hidden="true" /></button>
          <el-button v-if="c.canPrepare" size="small" :disabled="Boolean(busy)" :loading="busy === c.id" @click="prepare([c])">{{ c.online ? '准备更新' : '上线后准备' }}</el-button>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.sv-clients { min-width: 0; padding: 4px 10px; border: 1px solid var(--ob-border-strong); border-radius: 10px; background: var(--ob-surface); color: var(--ob-text); font-size: var(--ob-size-control); line-height: var(--ob-line-control); }
.sv-clients header, .cl-toggle, .cl-check, .cl-intro, .cl-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.cl-toggle, .cl-check { min-height: 34px; border-radius: 6px; line-height: var(--ob-line-control); }
.cl-toggle { flex: 1; padding: 3px 6px; text-align: left; }
.cl-toggle:hover { background: var(--ob-hover); }
.cl-toggle[aria-expanded=true] > svg:last-child { transform: rotate(180deg); }
.cl-caption, .cl-info { display: flex; align-items: baseline; flex-wrap: wrap; min-width: 0; gap: 2px 14px; overflow-wrap: anywhere; }
.cl-caption > span, .cl-version { color: var(--ob-text-subtle); }
.sv-clients strong { color: var(--ob-text-strong); font-weight: var(--ob-weight-title); }
.cl-intro, .cl-row { justify-content: space-between; padding: 7px 4px; border-top: 1px solid var(--ob-border); }
.cl-intro { margin-top: 3px; }
.cl-row:only-child { border: 0; padding-block: 4px; }
.cl-row .instance-actions { flex: none; gap: 4px; }
.cl-row .cl-check { width: 36px; justify-content: center; }
.cl-version { font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); }
.cl-version time, .cl-intro .instance-muted > span { display: inline-block; }
.sv-clients .el-button {
  padding-block: 5px; line-height: var(--ob-line-control);
  --el-button-hover-text-color: var(--ob-text-strong); --el-button-hover-bg-color: var(--ob-surface-soft); --el-button-hover-border-color: var(--ob-border-strong);
}
@container probe (min-width: 720px) {
  .cl-row .cl-info { display: grid; width: calc(100% - 110px); grid-template-columns: 31% 31% minmax(0, 1fr); }
}
[data-phase='failed'] .cl-status, [data-phase='withdrawn'] .cl-status { color: var(--ob-danger); }
[data-phase='queued'] .cl-status, [data-phase='runtime'] .cl-status { color: var(--ob-warning); }
[data-phase='staged'] .cl-status, [data-phase='pending'] .cl-status { color: var(--ob-success); }
@media (max-width: 760px) {
  .sv-clients { padding-inline: 6px; }
  .cl-toggle, .cl-check { min-height: 40px; gap: 5px; }
  .cl-row .cl-check { width: 40px; }
  .cl-caption, .cl-info { flex-direction: column; gap: 0; }
  .cl-caption > span { font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); }
  .cl-row .instance-actions { flex-direction: column-reverse; align-items: flex-end; }
  .sv-clients .el-button { min-height: 36px; padding-inline: 8px; }
  .cl-intro .el-button { flex: none; }
}
</style>
