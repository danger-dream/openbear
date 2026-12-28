<script setup>
import {ref} from 'vue';
import {RefreshCw} from '@lucide/vue';
import AdminPageHeader from '../../components/AdminPageHeader.vue';

const props = defineProps({
  title: {type: String, required: true},
  busy: Boolean,
  disabled: Boolean,
  count: String,
  error: String,
});
const emit = defineEmits(['refresh']);
const content = ref(null);
defineExpose({scrollToStart: () => content.value?.scrollTo({top: 0})});
</script>

<template>
  <section class="settings-ui obd-admin" :aria-label="props.title">
    <AdminPageHeader class="obd-admin-head" :title="props.title" inline-actions>
      <template #actions>
        <span v-if="count" class="obd-count">{{ count }}</span>
        <button type="button" class="obd-button quiet" :disabled="busy || disabled" :aria-busy="busy"
          :title="`刷新${title}`" :aria-label="`刷新${title}`" @click="emit('refresh')">
          <RefreshCw class="ob-action-icon" aria-hidden="true"/><span v-if="count">刷新</span>
        </button>
      </template>
      <template #primary><slot name="primary"/></template>
    </AdminPageHeader>
    <div ref="content" class="obd-admin-content" :aria-busy="busy">
      <p v-if="error" class="obd-load-error" role="alert">{{ error }}</p>
      <slot/>
    </div>
  </section>
</template>

<style>
/* The desktop window can be narrow even on a large monitor (resizable rail).
   Keep these rules local to this opt-in surface, not Web settings or drawers. */
.obd-admin {
  --admin-inset: clamp(14px, 1.8vw, 30px);
  container: admin / inline-size;
  width: 100%; height: 100%; min-width: 0; min-height: 0;
  display: flex; flex-direction: column; overflow: hidden;
  color: var(--ob-text); background: var(--ob-bg);
  font-size: var(--ob-size-body); line-height: var(--ob-line-body);
}
.obd-admin .obd-admin-head.admin-page-header {
  height: 52px; padding: 0 var(--admin-inset); gap: 6px;
  border-bottom: 1px solid var(--ob-border); background: var(--ob-bg);
}
.obd-admin .obd-admin-head .admin-header-title { font-size: var(--ob-size-section); line-height: var(--ob-line-body); }
.obd-admin .obd-admin-head .admin-header-navigation,
.obd-admin .obd-admin-head .admin-header-primary:empty { display: none; }
.obd-admin .obd-admin-head .admin-header-actions { gap: 6px; }
.obd-admin .obd-count { padding-right: 9px; color: var(--ob-text-subtle); border-right: 1px solid var(--ob-border); font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); }
.obd-admin .obd-admin-content {
  flex: 1; min-height: 0; min-width: 0; overflow: auto;
  padding: 16px var(--admin-inset) 20px; overscroll-behavior: contain;
  scroll-padding-block: 12px; overflow-wrap: anywhere;
  container: admin-content / inline-size;
}
.obd-admin .obd-load-error { color: var(--ob-danger); margin-bottom: 10px; font-size: var(--ob-size-control); }
.obd-admin .obd-empty { display: flex; align-items: center; justify-content: center; gap: 9px; padding: 30px 8px; color: var(--ob-text-subtle); font-size: var(--ob-size-control); }
.obd-admin .obd-group { min-width: 0; border: 1px solid var(--ob-border); border-radius: 8px; background: var(--ob-surface); }
.obd-admin .obd-title { display: flex; align-items: center; gap: 8px; margin-bottom: 9px; color: var(--ob-text-strong); font-size: var(--ob-size-body); font-weight: var(--ob-weight-title); line-height: var(--ob-line-body); }
.obd-admin .obd-hint { display: flex; align-items: flex-start; gap: 7px; margin-top: 12px; color: var(--ob-text-subtle); font-size: var(--ob-size-caption); line-height: var(--ob-line-caption); }
.obd-admin .obd-hint > svg { margin-top: 2px; }
.obd-admin .obd-glyph { display: grid; place-items: center; flex: none; width: 33px; height: 33px; border-radius: 9px; color: var(--ob-text-subtle); background: var(--ob-surface-soft); }
.obd-admin .obd-glyph svg { width: var(--ob-icon-toolbar); height: var(--ob-icon-toolbar); stroke-width: var(--ob-icon-stroke); }
:is(.obd-admin, .obd-admin-dialog) .obd-button {
  display: inline-flex; align-items: center; justify-content: center; flex: none; gap: 6px;
  min-height: 32px; min-width: 32px; padding: 4px 10px; border: 1px solid var(--ob-border-strong); border-radius: 6px;
  background: var(--ob-surface); color: var(--ob-text); white-space: nowrap; text-decoration: none;
  font-size: var(--ob-size-control); line-height: var(--ob-line-control); font-weight: var(--ob-weight-medium);
}
:is(.obd-admin, .obd-admin-dialog) .obd-button.quiet { padding-inline: 7px; background: transparent; border-color: transparent; color: var(--ob-text-subtle); }
:is(.obd-admin, .obd-admin-dialog) .obd-button:not(:disabled):hover { background: var(--ob-hover); color: var(--ob-text); }
:is(.obd-admin, .obd-admin-dialog) .obd-button.primary { background: var(--ob-chat-button); color: var(--ob-chat-button-text); border-color: transparent; }
:is(.obd-admin, .obd-admin-dialog) .obd-button.primary:not(:disabled):hover { background: color-mix(in srgb, var(--ob-chat-button) 87%, var(--ob-surface)); color: var(--ob-chat-button-text); }
:is(.obd-admin, .obd-admin-dialog) .obd-button.danger:not(:disabled):hover { background: var(--ob-danger-soft); color: var(--ob-danger); border-color: transparent; }
:is(.obd-admin, .obd-admin-dialog) .obd-button:disabled { color: var(--ob-text-disabled); cursor: not-allowed; }
:is(.obd-admin, .obd-admin-dialog) .obd-button.primary:disabled { background: var(--ob-surface-soft); }
:is(.obd-admin, .obd-admin-dialog) :is(button, a, input, select, textarea):focus-visible { outline: 2px solid var(--ob-blue); outline-offset: 1px; }
:is(.obd-admin, .obd-admin-dialog) .el-switch:not(.is-checked) .el-switch__core { background: var(--ob-surface-soft); border-color: var(--ob-text-muted); }
:is(.obd-admin, .obd-admin-dialog) .el-switch:not(.is-checked) .el-switch__action { background: var(--ob-text-subtle); }
:is(.obd-admin, .obd-admin-dialog) .el-switch.is-checked .el-switch__action { background: var(--ob-text-inverse); }
:is(.obd-admin, .obd-admin-dialog) .obd-field {
  width: 100%; min-width: 0; min-height: 34px; padding: 6px 9px; border-radius: 6px;
  border: 1px solid var(--ob-border-strong); background: var(--ob-surface); color: var(--ob-text);
  font-size: var(--ob-size-control); line-height: var(--ob-line-control); font-weight: var(--ob-weight-regular);
}
:is(.obd-admin, .obd-admin-dialog) .obd-field:disabled { color: var(--ob-text-disabled); background: var(--ob-surface-soft); }
:is(.obd-admin, .obd-admin-dialog) textarea.obd-field { display: block; resize: vertical; line-height: var(--ob-line-body); }
@media (prefers-reduced-motion: no-preference) {
  :is(.obd-admin, .obd-admin-dialog) .obd-button[aria-busy=true] > svg { animation: obd-admin-refresh 1s linear infinite; }
  @keyframes obd-admin-refresh { to { transform: rotate(360deg); } }
}
@container admin (max-width: 578px) {
  .obd-admin .obd-admin-head.admin-page-header { height: 46px; }
  .obd-admin .obd-admin-content { padding-top: 11px; }
  .obd-admin .obd-count { padding-right: 0; border-right: none; }
  .obd-admin .obd-button { min-height: 36px; min-width: 36px; }
}
@container admin (max-width: 350px) {
  .obd-admin .obd-admin-content, .obd-admin .obd-admin-head.admin-page-header { --admin-inset: 11px; }
  .obd-admin .obd-admin-head .obd-button { padding-inline: 6px; }
}
@media (pointer: coarse) {
  :is(.obd-admin, .obd-admin-dialog) .obd-button { min-height: 40px; min-width: 40px; }
}
</style>
