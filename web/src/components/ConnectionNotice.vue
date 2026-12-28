<script setup>
import {computed, ref, watch} from 'vue';
import {Check, RefreshCw, WifiOff} from '@lucide/vue';
import {referenceCatalog, reconnectReferenceCatalog} from '../references/catalog.js';
import {reconnecting} from '../references/controllerLink.js';

const props = defineProps({state: String, label: String, pending: Boolean, inline: Boolean});
const visible = ref(false), seconds = ref(0);
const waiting = computed(() => referenceCatalog.retryAt > 0 || props.state === 'offline');
const detail = computed(() => {
  if (props.state === 'offline') return '联网后重连';
  if (referenceCatalog.syncing) return '正在同步';
  if (seconds.value) return `${seconds.value} 秒后重连`;
  return '正在重连';
});
watch(() => referenceCatalog.retryAt, (deadline, _, cleanup) => {
  let timer;
  function tick() {
    const remaining = Math.max(0, deadline - Date.now());
    seconds.value = Math.ceil(remaining / 1000);
    if (seconds.value > 1) timer = setTimeout(tick, remaining - (seconds.value - 1) * 1000);
  }
  tick();
  cleanup(() => clearTimeout(timer));
}, {immediate:true});
watch(() => props.state, (state, previous, cleanup) => {
  let timer;
  if (state === 'online') {
    visible.value = ['restarting', 'retrying', 'offline'].includes(previous);
    if (visible.value) timer = setTimeout(() => { visible.value = false; }, 2000);
  } else if (state === 'connecting') {
    visible.value = false;
    timer = setTimeout(() => { visible.value = true; }, 1500);
  } else {
    visible.value = !!state && state !== 'idle';
  }
  cleanup(() => clearTimeout(timer));
}, {immediate:true});
</script>

<template>
  <div :class="[inline ? 'controller-inline' : 'controller-notice', {'below-pending': pending}]">
    <Transition name="controller-link">
      <div v-if="visible" class="controller-message" :data-state="state">
        <Check v-if="state === 'online'" class="ob-action-icon" aria-hidden="true" />
        <WifiOff v-else-if="state === 'offline' || state === 'expired'" class="ob-action-icon" aria-hidden="true" />
        <RefreshCw v-else class="ob-action-icon" :class="{'is-active': !waiting}" aria-hidden="true" />
        <span role="status" aria-live="polite" aria-atomic="true">{{ state === 'online' ? '连接已恢复' : label }}</span>
        <template v-if="reconnecting">
          <span class="controller-detail" aria-live="off">{{ detail }}</span>
          <button type="button" :disabled="!waiting" @mousedown.prevent @click="reconnectReferenceCatalog">立即重连</button>
        </template>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.controller-notice {
  position: fixed; z-index: 1800; top: calc(env(safe-area-inset-top, 0px) + 64px); left: 50%;
  transform: translateX(-50%); max-width: calc(100vw - 24px); width: max-content;
  pointer-events: none; user-select: none;
}
body:has(.controller-inline .controller-message) .controller-notice { visibility: hidden; }
.controller-message {
  display: flex; align-items: center; gap: 8px; min-height: 38px; padding: 2px 14px; border-radius: 22px;
  border: 1px solid var(--ob-border); box-shadow: var(--ob-shadow-popover);
  font-size: var(--ob-size-control); font-weight: var(--ob-weight-medium); line-height: var(--ob-line-control);
  background: var(--ob-surface-raised); color: var(--ob-text);
}
.controller-message:has(button) { padding-right: 3px; }
.controller-message svg { color: var(--connection-color, var(--ob-warning)); flex: none; }
.controller-detail { min-width: 5.35em; color: var(--ob-text-subtle); font-weight: var(--ob-weight-regular); font-variant-numeric: tabular-nums; }
.controller-message button {
  min-height: 32px; flex: none; padding: 0 12px; border-radius: 18px; font: inherit; font-weight: var(--ob-weight-title);
  color: var(--ob-chat-button-text); background: var(--ob-chat-button); pointer-events: auto; -webkit-app-region: no-drag;
}
.controller-message button:hover:not(:disabled) { opacity: .87; }
.controller-message button:focus-visible { outline: 2px solid var(--ob-focus); outline-offset: 1px; }
.controller-message button:disabled {
  background: var(--ob-hover); color: var(--ob-text-muted); cursor: default;
  /* A refused handshake can finish within a frame. Disable immediately without flashing the button. */
  transition: background-color 0s 150ms, color 0s 150ms;
}
.controller-inline .controller-message { background: var(--ob-hover); border: 0; border-radius: 10px; box-shadow: none; padding-left: 10px; margin: 10px 0; }
.controller-inline .controller-message:is([data-state="offline"], [data-state="expired"]) { --connection-color: var(--ob-danger); }
.controller-inline .controller-message[data-state="online"] { --connection-color: var(--ob-success); }
.controller-inline .controller-detail { flex: 1; min-width: 0; }
@media (max-width: 760px) {
  .controller-notice { top: calc(env(safe-area-inset-top, 0px) + 66px); }
  .controller-notice.below-pending { top: calc(env(safe-area-inset-top, 0px) + 104px); }
  .controller-message { gap: 6px; padding-left: 11px; border-radius: 24px; }
  .controller-message button { min-height: 40px; border-radius: 21px; padding: 0 10px; }
}
@media (max-width: 370px) {
  .controller-inline .controller-message svg { display: none; }
}
@media (prefers-reduced-motion: no-preference) {
  .controller-link-enter-active, .controller-link-leave-active { transition: opacity var(--ob-reveal) ease; }
  .controller-link-enter-from, .controller-link-leave-to { opacity: 0; }
  .is-active { animation: connecting 1.5s linear 150ms infinite; }
  @keyframes connecting { to { transform: rotate(1turn); } }
}
</style>
