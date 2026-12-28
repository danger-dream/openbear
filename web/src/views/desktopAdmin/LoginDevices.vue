<script setup>
import {computed, ref, watch} from 'vue';
import {LogOut, Monitor, ShieldCheck, Smartphone} from '@lucide/vue';
import {describeSessionUserAgent, formatSessionTime, relativeSessionTime} from '../../sessionPresentation.js';
import PropertyDialog from './PropertyDialog.vue';
import {native} from '../../native/index.js';

const props = defineProps({items: Array, active: Boolean, loading: Boolean, failed: Boolean, revokingId: String});
const emit = defineEmits(['revoke']);
const groups = computed(() => {
  const rows = props.items.map(item => {
    const device = describeSessionUserAgent(item.userAgent);
    const label = device.browser.startsWith('OpenBear Desktop') ? `${device.os} 客户端` : device.os;
    return {item, device, label};
  });
  // Ordering, UA and IP never determine which session belongs to this window.
  return [
    {title: '这台电脑', current: true, rows: rows.filter(row => row.item.current)},
    {title: '其他设备', current: false, rows: rows.filter(row => !row.item.current)},
  ];
});
const list = ref(null), review = ref(null);
watch(() => props.active, visible => { if (!visible) review.value = null; });
watch(() => props.revokingId, (id, previous) => {
  if (!id && previous && review.value) review.value.open = false;
});
function reviewDevice(row, index) {
  // Only the shell can check for unsaved edits in all windows before signing out.
  const {requestLogout} = native().session;
  if (row.item.current && requestLogout) return requestLogout();
  review.value = {...row, index, open: true};
}
function confirm() {
  const item = review.value?.item;
  if (props.active && !props.loading && !props.revokingId && props.items.includes(item)) emit('revoke', item);
}
function restoreFocus() {
  const previous = review.value;
  review.value = null;
  if (!props.active || !previous || previous.item.current || props.items.includes(previous.item)) return;
  const buttons = list.value?.querySelectorAll('.other-devices button');
  const target = buttons?.length ? buttons[Math.min(previous.index, buttons.length - 1)] : list.value?.closest('.obd-admin')?.querySelector('.obd-admin-head button');
  target?.focus({preventScroll: true});
}
</script>

<template>
  <p v-if="!items.length && !failed" class="obd-empty">{{ loading ? '正在获取登录设备…' : '没有有效会话，刷新后仍为空时请重新登录。' }}</p>
  <div v-if="items.length" ref="list" class="login-groups">
    <section v-for="group in groups" :key="group.title" :aria-label="group.title">
      <h2 class="obd-title">{{ group.title }}<small v-if="!group.current">{{ group.rows.length }}</small></h2>
      <div class="obd-group" :class="group.current ? 'current-device' : 'other-devices'">
        <article v-for="(row, index) in group.rows" :key="row.item.id" class="login-row" :aria-label="row.device.label">
          <div class="login-main">
            <span class="obd-glyph"><Smartphone v-if="row.device.deviceKind === 'mobile'" aria-hidden="true"/><Monitor v-else aria-hidden="true"/></span>
            <div class="identity" :title="row.item.userAgent || 'User-Agent 未记录'">
              <strong>{{ row.label }}</strong><span>{{ row.device.browser }}</span>
            </div>
            <button class="obd-button" :class="{'danger': !group.current}" type="button" :disabled="!!revokingId || loading || failed" @click="reviewDevice(row, index)">
              <LogOut v-if="group.current" class="ob-action-icon" aria-hidden="true"/>
              {{ revokingId === String(row.item.id) ? '处理中…' : group.current ? '退出本机' : '撤销登录' }}
            </button>
          </div>
          <dl>
            <div><dt>IP 地址</dt><dd><code>{{ row.item.ip || '未记录' }}</code></dd></div>
            <div><dt>最近活动</dt><dd class="last-active" :title="formatSessionTime(row.item.lastSeenAt)">{{ relativeSessionTime(row.item.lastSeenAt) }}</dd></div>
            <div><dt>登录时间</dt><dd>{{ formatSessionTime(row.item.createdAt) }}</dd></div>
            <div><dt>有效期至</dt><dd>{{ formatSessionTime(row.item.expiresAt) }}</dd></div>
          </dl>
        </article>
        <p v-if="!group.rows.length" class="obd-empty">
          <ShieldCheck v-if="!group.current" :size="21" aria-hidden="true"/>
          {{ group.current ? '列表中未识别到本机登录。' : '没有其他已登录的设备' }}
        </p>
      </div>
    </section>
    <p class="obd-hint"><ShieldCheck class="ob-action-icon" aria-hidden="true"/><span><template v-if="groups[1].rows.length">撤销只影响所选登录，不会删除聊天记录。</template>最近活动时间最多每 5 分钟更新一次。</span></p>
  </div>
  <PropertyDialog v-if="active" :open="!!review?.open" :title="review?.item.current ? '退出本机登录？' : '撤销这台设备的登录？'"
    :confirm="review?.item.current ? '退出本机' : '撤销登录'" compact danger :busy="!!revokingId"
    @close="review.open = false" @closed="restoreFocus" @confirm="confirm">
    <template v-if="review">
      <div class="device-review">
        <div class="login-main">
          <span class="obd-glyph"><Smartphone v-if="review.device.deviceKind === 'mobile'" aria-hidden="true"/><Monitor v-else aria-hidden="true"/></span>
          <div class="identity"><strong>{{ review.label }}</strong><span>{{ review.device.browser }}</span></div>
        </div>
        <div class="review-info"><code>{{ review.item.ip || 'IP 未记录' }}</code><span>最近活动：{{ relativeSessionTime(review.item.lastSeenAt) }}</span></div>
        <div>登录时间：{{ formatSessionTime(review.item.createdAt) }}</div>
      </div>
      <p>{{ review.item.current ? '退出后，这台电脑将回到登录页，需要重新登录。其他设备不受影响。' : '这台设备将失去访问权限，需要重新登录。你的聊天记录、本机和其他设备不受影响。' }}</p>
    </template>
  </PropertyDialog>
</template>

<style scoped>
.login-groups, .device-review { font-size: var(--ob-size-control); line-height: var(--ob-line-control); font-variant-numeric: tabular-nums; }
.login-groups section + section { margin-top: 23px; }
.obd-title small, .identity span, dt { color: var(--ob-text-subtle); font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); font-weight: var(--ob-weight-regular); }
.current-device.obd-group { background: var(--ob-surface-raised); }
.login-row { min-width: 0; padding: 16px 18px 17px; }
.login-row + .login-row { border-top: 1px solid var(--ob-border); }
.login-main { display: grid; align-items: center; gap: 13px; grid-template-columns: auto minmax(0,1fr) auto; }
.login-main .obd-glyph { display: grid; place-items: center; width: 38px; height: 38px; border-radius: 11px; background: var(--ob-surface-soft); color: var(--ob-text-subtle); }
.login-main .obd-glyph svg { width: var(--ob-icon-touch); height: var(--ob-icon-touch); stroke-width: var(--ob-icon-stroke); }
.current-device .obd-glyph { background: var(--ob-blue-soft); color: var(--ob-blue); }
.current-device .last-active { color: var(--ob-success); }
.identity { display: grid; gap: 1px; }
.identity strong { color: var(--ob-text-strong); font-size: var(--ob-size-body); line-height: var(--ob-line-body); font-weight: var(--ob-weight-title); }
.login-main .obd-button { min-width: 96px; background: transparent; }
dl { display: grid; grid-template-columns: 1.15fr 1fr 1.15fr 1.15fr; margin: 14px 0 0 51px; gap: 8px 20px; }
dt { margin-bottom: 3px; }
dd, .review-info code { user-select: text; }
.device-review { padding: 12px 14px; margin-bottom: 13px; background: var(--ob-surface-raised); border-radius: 8px; border: 1px solid var(--ob-border); }
.review-info { display: flex; flex-wrap: wrap; gap: 4px 8px; justify-content: space-between; border-top: 1px solid var(--ob-border); padding-top: 8px; margin: 10px 0 4px; }
@container admin-content (min-width: 940px) {
  .other-devices { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); }
  .other-devices > :only-child { grid-column: 1 / -1; }
  .other-devices .login-row:nth-child(even) { border-left: 1px solid var(--ob-border); }
  .other-devices .login-row:nth-child(2) { border-top: 0; }
  .other-devices .login-row:not(:only-child) dl { margin-left: 0; grid-template-columns: repeat(2,minmax(0,1fr)); }
}
@container admin-content (max-width: 685px) {
  .login-row { padding: 14px; }
  dl { margin-left: 0; column-gap: 10px; grid-template-columns: 1fr .8fr 1.15fr 1.15fr; }
}
@container admin-content (max-width: 510px) {
  .login-groups section + section { margin-top: 17px; }
  .login-row { padding: 12px; }
  .login-main { gap: 8px; }
  .login-main .obd-glyph { width: 34px; height: 34px; }
  .login-main .obd-button { min-width: 74px; padding-inline: 7px; }
  dl { grid-template-columns: repeat(2,minmax(0,1fr)); margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--ob-border); }
  dt { margin-bottom: 1px; }
}
@container admin-content (max-width: 350px) { dd { font-size: var(--ob-size-caption); } }
@media (max-height: 660px) {
  .login-groups section + section { margin-top: 14px; }
  .login-row { padding-block: 11px; }
  dl { margin-top: 8px; }
}
</style>
