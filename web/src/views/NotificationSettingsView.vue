<script setup>
import {computed, nextTick, onBeforeUnmount, ref, shallowRef} from 'vue';
import {ChevronDown, Ellipsis, History, RefreshCw, Trash2} from '@lucide/vue';
import {ElMessage, ElMessageBox} from 'element-plus';
import {Api, apiError} from '../api.js';
import {native} from '../native/index.js';
import {createPushClient} from '../pwa/pushClient.js';
import AdminPage from './desktopAdmin/AdminPage.vue';
import {useAdminPage} from './desktopAdmin/useAdminPage.js';
import TargetChoices from '../notifications/TargetChoices.vue';
import {eventIcon, noticeTime, targetKinds, targetName} from '../notifications/presentation.js';

const props = defineProps({desktopSettings:Boolean});
const {panel, active} = useAdminPage(refresh, props.desktopSettings);
const tabs = [['targets','接收目标'], ['rules','推送规则'], ['history','投递记录']];
const tab = ref('targets');
const statusNames = {sent:'已发送', failed:'失败', skipped:'已跳过', merged:'已合并', pending:'待投递'};
const settings = shallowRef(null), loading = ref(false), writing = ref(false), error = ref('');
const busy = computed(() => loading.value || writing.value);
const locked = computed(() => busy.value || !!error.value);
const push = !props.desktopSettings && native().role === 'browser' ? createPushClient(window) : null;
const local = shallowRef(null);
const targetGroups = computed(() => targetKinds.map(group => ({...group, rows:settings.value.targets.filter(row => row.kind === group.kind)})));
const typeGroups = computed(() => {
  const groups = new Map();
  for (const type of settings.value.types) {
    const name = type.group || '其他';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(type);
  }
  return [...groups];
});
const editing = ref(''), name = ref(''), selected = ref([]);
let disposed = false, feedback;
onBeforeUnmount(() => { disposed = true; feedback?.close(); });

async function refresh() {
  if (!active.value || loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    const [data, browser] = await Promise.all([Api.notificationSettings(), push?.status().catch(() => ({reason:'无法确认本机订阅状态，请刷新重试。'}))]);
    if (!Array.isArray(data.targets) || !Array.isArray(data.types) || !data.rules || !Array.isArray(data.records)) throw new Error('当前主控暂不支持通知管理');
    settings.value = data;
    local.value = browser;
    // Don't re-add a removed device from an open editor after a refresh.
    selected.value = selected.value.filter(id => data.targets.some(target => target.id === id));
  } catch (exception) {
    error.value = [404,405].includes(exception?.response?.status) ? '当前主控暂不支持通知管理，请更新主控后重试。' : `无法读取通知设置：${apiError(exception)}`;
  } finally { loading.value = false; }
}
function switchTab(next) {
  if (tab.value === next || writing.value) return;
  feedback?.close();
  editing.value = '';
  tab.value = next;
  panel.value?.scrollToStart();
  if (next === 'history') void refresh();
}
async function manage(target, event) {
  if (editing.value === target.id) { editing.value = ''; return; }
  const row = event.currentTarget.closest('article');
  name.value = targetName(target);
  editing.value = target.id;
  await nextTick();
  row.querySelector('input[type="text"]')?.focus();
}
function editRule(type) {
  if (editing.value === type.id) { editing.value = ''; return; }
  selected.value = [...(settings.value.rules[type.id] || [])];
  editing.value = type.id;
}
function summary(type) {
  const chosen = settings.value.targets.filter(target => settings.value.rules[type.id]?.includes(target.id));
  if (!chosen.length) return '不推送';
  return chosen.map(target => targetName(target) + (target.enabled ? '' : '（已停用）')).join('、');
}
function retryBlocked(record) {
  if (record.retryable === false) return true;
  // Older responses may have only a display name. Never infer a destination for
  // a retry: the server rechecks the original ID and master switch at send time.
  const targets = settings.value.targets.filter(target => record.targetId ? target.id === record.targetId : target.name === record.targetName);
  return (record.targetId || targets.length) && !targets.some(target => target.enabled);
}
async function change(data, message = '已保存') {
  if (locked.value || !active.value) return;
  writing.value = true;
  feedback?.close();
  try {
    if (data.action === 'subscribe') await push.enable(); // user gesture, before any other await
    else await Api.changeNotification(data);
    editing.value = '';
    if (!disposed && active.value) feedback = ElMessage.success({message, duration:message === '已保存' ? 1500 : 3000});
  } catch (exception) {
    if (!disposed && active.value) feedback = ElMessage.error(apiError(exception));
  } finally {
    if (!disposed) await refresh();
    writing.value = false;
  }
}
async function remove(target) {
  try {
    await ElMessageBox.confirm(`移除后将不再向「${targetName(target)}」推送。再次接收需在该设备上重新开启。`, '移除接收目标？',
      {type:'warning', confirmButtonText:'移除', cancelButtonText:'取消', closeOnClickModal:false});
  } catch { return; }
  await change({action:'remove', id:target.id}, '已移除接收目标');
}
</script>

<template>
  <AdminPage ref="panel" title="通知管理" class="notice-admin" :class="{'web-notices':!desktopSettings}" :busy="loading" :disabled="writing" :error="error" @refresh="refresh">
    <template #primary>
      <nav class="notice-tabs" aria-label="通知管理分区">
        <button v-for="[id,title] in tabs" :key="id" type="button" :aria-pressed="tab === id" :disabled="writing" @click="switchTab(id)">{{ title }}</button>
      </nav>
    </template>
    <p v-if="!settings && loading" class="obd-empty" role="status">正在读取通知设置…</p>
    <div v-if="settings" class="notice-settings">
      <template v-if="tab === 'targets'">
        <p class="hint">停用目标后不再投递，单独设置的定时任务和触发器也不例外。重新启用会恢复原有规则。</p>
        <section v-for="group in targetGroups" :key="group.kind">
          <h2 class="obd-title"><component :is="group.icon" class="ob-action-icon" aria-hidden="true" />{{ group.name }}</h2>
          <div class="obd-group">
            <article v-for="target in group.rows" :key="target.id" class="entry">
              <div class="line">
                <div class="identity">
                  <strong>{{ targetName(target) }}</strong>
                  <p class="hint"><template v-if="target.current">本机 · </template>{{ target.localOff ? '设备本机已关闭' : !target.enabled ? '已停用' : target.lastSeenAt ? `最近在线 ${noticeTime(target.lastSeenAt)}` : '已启用' }}</p>
                </div>
                <button type="button" class="obd-button" :disabled="locked || !target.enabled" :aria-label="`测试 ${targetName(target)}`" @click="change({action:'test',id:target.id}, '已提交测试，请在目标设备或投递记录中确认')">测试</button>
                <button v-if="target.kind !== 'tg'" class="obd-button quiet" type="button" :disabled="locked" :aria-label="`管理 ${targetName(target)}`" :aria-expanded="editing === target.id" @click="manage(target, $event)"><Ellipsis class="ob-action-icon" aria-hidden="true"/></button>
                <el-switch :model-value="target.masterEnabled ?? target.enabled" :disabled="locked" :aria-label="`接收目标 ${targetName(target)}`" @change="change({action:'target',id:target.id,enabled:$event})" />
              </div>
              <form v-if="editing === target.id" class="rename" @submit.prevent="name.trim() && change({action:'target',id:target.id,name:name.trim()})" @keydown.esc.stop="editing = ''">
                <input v-model="name" type="text" class="obd-field" required maxlength="80" placeholder="设备名称" aria-label="设备名称" :disabled="locked" />
                <div class="actions">
                  <button type="button" class="obd-button danger" :disabled="locked" @click="remove(target)"><Trash2 class="ob-action-icon" aria-hidden="true"/>移除</button>
                  <button type="button" class="obd-button quiet" :disabled="writing" @click="editing = ''">取消</button>
                  <button type="submit" class="obd-button primary" :disabled="locked || !name.trim() || name.trim() === target.name">保存名称</button>
                </div>
              </form>
            </article>
            <div v-if="group.kind === 'browser' && local && !local.enabled" class="entry line subscribe">
              <p class="hint identity">{{ local.reason || (local.permission === 'denied' ? '通知权限已关闭，请先在浏览器或系统设置中允许。' : '当前浏览器还未开启系统通知。') }}</p>
              <button v-if="local.supported && local.permission !== 'denied'" class="obd-button" type="button" :disabled="locked" @click="change({action:'subscribe'}, '本浏览器已开启，请检查推送规则')">开启本浏览器</button>
            </div>
            <p v-else-if="!group.rows.length" class="entry hint">{{ group.empty }}</p>
          </div>
        </section>
        <p class="hint">关闭 Telegram 业务通知不影响登录验证和主动对话回复。接收通知不会转移审批权限。</p>
      </template>
      <template v-else-if="tab === 'rules'">
        <p class="hint">保存后只向选中的目标推送，留空则不推送。固定渠道或单独指定了目标的任务不跟随这里的规则。</p>
        <section v-for="[group,types] in typeGroups" :key="group">
          <h2 class="obd-title">{{ group }}</h2>
          <div class="obd-group">
            <article v-for="type in types" :key="type.id" class="rule" @keydown.esc.stop="editing = ''">
              <button class="line rule-head" type="button" :disabled="locked" :aria-expanded="editing === type.id" @click="editRule(type)">
                <component :is="eventIcon(type.id)" class="ob-action-icon" aria-hidden="true" />
                <strong>{{ type.name }}</strong><span class="hint" :title="summary(type)">{{ summary(type) }}</span><ChevronDown class="ob-action-icon arrow" aria-hidden="true" />
              </button>
              <div v-if="editing === type.id" class="rule-choices">
                <TargetChoices v-model="selected" :targets="settings.targets" :disabled="locked" />
                <div class="actions">
                  <span class="hint">{{ selected.length ? '停用的目标保留选择，但不投递。' : '当前不推送' }}</span>
                  <button type="button" class="obd-button quiet" :disabled="writing" @click="editing = ''">取消</button>
                  <button type="button" class="obd-button primary" :disabled="locked" @click="change({action:'rule',type:type.id,targets:selected})">保存</button>
                </div>
              </div>
            </article>
          </div>
        </section>
      </template>
      <section v-else>
        <h2 class="obd-title"><History class="ob-action-icon" aria-hidden="true" />最近投递</h2>
        <p class="hint">已发送表示推送服务已接受，不代表设备已显示。重试只重新投递通知，不会再次执行任务。</p>
        <p v-if="!settings.records.length" class="obd-empty">暂无投递记录</p>
        <div v-else class="obd-group deliveries">
          <article v-for="row in settings.records" :key="row.id" class="entry line">
            <div class="identity">
              <strong>{{ row.title }}</strong><p class="hint">{{ row.targetName }} · {{ noticeTime(row.createdAt) }}</p>
              <p v-if="row.reason" class="hint">{{ row.reason }}</p>
            </div>
            <div class="delivery-state">
              <span :class="['hint',row.status]">{{ statusNames[row.status] || '未知状态' }}</span>
              <button v-if="row.status === 'failed'" type="button" class="obd-button" :aria-label="`重试 ${row.title}`" :disabled="locked || retryBlocked(row)" @click="change({action:'retry',id:row.id},'已提交重试，请查看投递记录')"><RefreshCw class="ob-action-icon" aria-hidden="true" />重试</button>
            </div>
          </article>
        </div>
      </section>
    </div>
  </AdminPage>
</template>

<style scoped>
.notice-admin :deep(.admin-header-actions) { order:1; }
.web-notices :deep(.admin-header-identity) { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); }
.web-notices :deep(.admin-header-primary) { margin-right:auto; }
@container admin (min-width:920px) { .web-notices :deep(.obd-admin-head) { padding-inline:calc((100% - 860px) / 2); } }
.notice-admin :deep(.admin-header-title) { font-size:var(--ob-size-title); line-height:var(--ob-line-title); }
.notice-tabs { display:flex; align-items:center; padding:3px; gap:2px; border-radius:10px; background:var(--ob-surface-soft); }
.notice-tabs button { color:var(--ob-text-subtle); padding:4px 10px; min-height:30px; font-size:var(--ob-size-control); line-height:var(--ob-line-control); border-radius:7px; white-space:nowrap; }
.notice-tabs button:hover { color:var(--ob-text); }
.notice-tabs button[aria-pressed=true] { background:var(--ob-surface); color:var(--ob-text); font-weight:var(--ob-weight-medium); box-shadow:var(--ob-shadow-panel); }
.notice-settings { max-width:860px; margin-inline:auto; padding-bottom:env(safe-area-inset-bottom,0px); }
.notice-settings section { margin:20px 0; }
.notice-settings section:first-child { margin-top:0; }
.notice-settings h2 { font-size:var(--ob-size-section); }
.notice-settings strong { font-weight:var(--ob-weight-medium); }
.hint { color:var(--ob-text-subtle); font-size:var(--ob-size-caption); line-height:var(--ob-line-caption); }
.notice-settings > .hint, section > .hint { font-size:var(--ob-size-control); line-height:var(--ob-line-control); }
.entry { padding:12px 14px; }
.entry + .entry, .rule + .rule { border-top:1px solid var(--ob-border); }
.line, .actions, .delivery-state, .rename { display:flex; min-width:0; align-items:center; gap:8px; }
.line .identity { flex:1; min-width:0; overflow-wrap:anywhere; }
.identity strong + p { margin-top:2px; }
.actions { justify-content:flex-end; }
.actions .danger, .actions .hint { margin-right:auto; }
.rename { margin-top:10px; flex-wrap:wrap; }
.rename input { flex:1 1 220px; }
.rename .actions { margin-left:auto; }
.rule-head { padding:10px 14px; width:100%; min-height:46px; text-align:left; }
.rule-head:hover, .rule-head[aria-expanded=true] { background:var(--ob-hover); }
.rule-head strong { flex:none; max-width:54%; }
.rule-head .hint { text-overflow:ellipsis; white-space:nowrap; overflow:hidden; margin-left:auto; font-size:var(--ob-size-control); }
.rule-head .arrow { color:var(--ob-text-subtle); }
.rule-head[aria-expanded=true] .arrow { transform:rotate(180deg); }
.rule-choices { padding:8px 14px 12px; }
.rule-choices .actions { margin-top:8px; }
.deliveries { margin-top:12px; }
.sent { color:var(--ob-success); }
.failed { color:var(--ob-danger); }
.pending { color:var(--ob-warning); }
.delivery-state { flex:none; }
@container admin (max-width:490px) {
  .notice-admin :deep(.admin-header-identity) { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); }
  .notice-admin :deep(.admin-header-primary) { flex:1; min-width:0; }
  .notice-tabs { width:100%; }
  .notice-tabs button { flex:1; min-height:36px; padding-inline:3px; }
  .entry, .rule-head, .rule-choices { padding-inline:10px; }
  .line, .actions { gap:5px; }
  .line .obd-button { padding-inline:7px; }
  .rename input { font-size:16px; min-height:40px; }
  .rename .actions { width:100%; }
  .delivery-state { flex-direction:column; gap:4px; }
  .notice-settings section { margin:16px 0; }
  .notice-settings h2 { font-size:var(--ob-size-body); }
  .line :deep(.el-switch) { height:40px; }
}
@media (max-width:760px) { .notice-admin :deep(.obd-admin-head) { padding-top:0; } }
</style>
