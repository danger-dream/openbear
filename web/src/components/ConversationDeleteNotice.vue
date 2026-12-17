<script setup>
import {ref} from 'vue';
import {ChevronDown, ChevronRight, Copy, FileClock, ShieldCheck, SquareTerminal} from '@lucide/vue';
import {formatFileSize} from '../artifacts/artifactFiles.js';

defineProps({titles: {type: Map, required: true}, batch: Boolean, preview: Object, clean: Boolean, busy: Boolean, expired: Boolean, failed: Boolean});
const emit = defineEmits(['change', 'load']);
const expanded = ref(false);
const kinds = {log: '工具日志', temporary: '专属临时文件', cache: '临时副本'};
</script>

<template>
  <section class="deletion-notice">
    <p>确定删除<template v-if="batch">选中的 <b>{{ titles.size }}</b> 个会话</template><template v-else>会话「{{ titles.values().next().value }}」</template>吗？所有消息和历史记录将被清除，不可恢复。</p>
    <p v-if="expired" class="cleanup-expired" role="alert">清理清单已失效，尚未删除任何会话。请重新确认删除范围。</p>
    <template v-if="preview?.count">
      <div class="cleanup-box">
        <div class="cleanup-head">
          <label>
            <input :checked="clean" type="checkbox" @change="emit('change', $event.target.checked)">
            <span><b>同时清理工具日志和临时文件</b>
              <small v-if="clean">共 {{ preview.count }} 项，预计释放 {{ formatFileSize(preview.sizeBytes) }}</small>
              <small v-else>仅删除会话，不额外清理文件</small>
            </span>
          </label>
          <button v-if="preview.items?.length" type="button" :aria-expanded="expanded" @click="expanded = !expanded">
            {{ expanded ? '收起' : '明细' }}<component :is="expanded ? ChevronDown : ChevronRight" :size="15"/>
          </button>
        </div>
        <div v-if="expanded" class="cleanup-list" :class="{'is-long': preview.count > 6}" :aria-busy="busy">
          <div v-for="(item, index) in preview.items" :key="index" class="cleanup-row">
            <component :is="item.kind === 'log' ? SquareTerminal : item.kind === 'cache' ? Copy : FileClock" :size="16" />
            <div>{{ item.relativePath || item.fileName || kinds[item.kind] }}<small>{{ batch ? `${titles.get(item.conversationUuid) || '会话'} · ` : '' }}{{ kinds[item.kind] }}</small></div>
            <span>{{ formatFileSize(item.sizeBytes) }}</span>
          </div>
          <div v-if="preview.truncated" class="cleanup-more">
            <small role="status">{{ failed ? '明细加载失败' : `已显示 ${preview.items.length} / ${preview.count} 项` }}</small>
            <button type="button" :disabled="busy" @click="emit('load')">{{ busy ? '正在加载…' : failed ? '重试' : '加载更多' }}</button>
          </div>
        </div>
      </div>
      <div class="cleanup-note"><ShieldCheck :size="16"/><span>只清理{{ batch ? '所选会话' : '本会话' }}的工具日志、专属临时文件和临时副本，不影响普通原件和共享文件。删除后无法从{{ batch ? '这些会话' : '本会话' }}打开附件。</span></div>
    </template>
    <div v-else-if="expired" class="cleanup-more">
      <small role="status">{{ busy ? '正在重新检查…' : failed ? '未能更新清单，请重试。' : '没有可清理的文件，确认后仅删除会话。' }}</small>
      <button v-if="failed" type="button" @click="emit('load')">重试</button>
    </div>
    <div v-else-if="!preview" class="cleanup-note" role="status">未能检查可清理的文件。仅删除会话，不额外清理文件。</div>
  </section>
</template>

<style scoped>
.deletion-notice { text-align: left; line-height: 1.75; font-size: 14px; color: var(--ob-text); overflow-wrap: anywhere; word-break: normal; }
.deletion-notice p { margin: 0; line-height: inherit; }
.deletion-notice small, .cleanup-note { display: block; font-size: 12px; color: var(--ob-text-subtle); line-height: 1.65; margin-top: 3px; }
.deletion-notice .cleanup-expired { color: var(--ob-warning); font-size: 13px; margin-top: 10px; }
.cleanup-box { margin: 16px 0 12px; border: 1px solid var(--ob-border); border-radius: 10px; background: var(--ob-surface-raised); }
.cleanup-head, .cleanup-head label, .cleanup-head button, .cleanup-row, .cleanup-note { display: flex; gap: 9px; align-items: center; }
.cleanup-head { padding: 12px 10px 12px 13px; gap: 4px; }
.cleanup-head label { flex: 1; min-width: 0; align-items: flex-start; cursor: pointer; font-size: 13.5px; }
.cleanup-head b { display: block; text-wrap: balance; font-weight: 550; color: var(--ob-text-strong); }
.cleanup-head input { width: 16px; height: 16px; margin: 4px 0 0; flex: none; appearance: auto; accent-color: var(--ob-blue); cursor: pointer; }
.cleanup-head button { color: var(--ob-blue); gap: 0; flex: none; font-size: 13px; min-height: 36px; padding: 0 2px; }
.cleanup-head button:hover { text-decoration: underline; }
.cleanup-list { padding: 0 13px 6px; }
.cleanup-list.is-long { max-height: min(360px, 40dvh); overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }
.cleanup-more { display: flex; align-items: center; justify-content: space-between; gap: 10px; border-top: 1px solid var(--ob-border); }
.cleanup-more button { min-height: 42px; padding: 0 6px; color: var(--ob-blue); font-size: 13px; flex: none; cursor: pointer; }
.cleanup-more button:disabled { color: var(--ob-text-subtle); cursor: wait; }
.cleanup-row { padding: 8px 0; font-size: 13px; border-top: 1px solid var(--ob-border); line-height: 1.5; }
.cleanup-row div { flex: 1; min-width: 0; }
.cleanup-row span, .cleanup-row svg, .cleanup-note svg { color: var(--ob-text-subtle); flex: none; font-size: 12px; }
.cleanup-note { align-items: flex-start; gap: 7px; margin-top: 12px; }
.cleanup-note svg { margin-top: 2px; }
@media (max-width: 760px) {
  .cleanup-head { padding: 10px 6px 10px 9px; gap: 2px; }
  .cleanup-head label { gap: 7px; font-size: 13px; }
  .cleanup-head button { min-height: 42px; }
}
</style>

<style>
.el-message-box.conversation-delete-box {
  --pad: 23px; display: inline-flex; flex-direction: column; padding: 0; width: min(440px, 100%); max-width: none;
  max-height: calc(var(--mobile-viewport-height, 100dvh) - 32px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
  background: var(--ob-surface); border-radius: 15px; border: 0; box-shadow: var(--ob-shadow-dialog);
}
.conversation-delete-box .el-message-box__header { flex: none; padding: 20px var(--pad) 14px; }
.conversation-delete-box .el-message-box__headerbtn { width: 42px; height: 42px; top: 8px; right: 8px; }
.conversation-delete-box .el-message-box__title { justify-content: flex-start; gap: 10px; font-size: 17px; font-weight: 600; line-height: 1.5; }
.conversation-delete-box .el-message-box__title .el-message-box__status { margin: 0; color: var(--ob-danger); font-size: 19px; }
.conversation-delete-box .el-message-box__content { padding: 0 var(--pad); min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.conversation-delete-box .el-message-box__message { min-width: 0; flex: 1; }
.conversation-delete-box .el-message-box__btns { flex: none; justify-content: flex-end; padding: 20px var(--pad) var(--pad); }
.conversation-delete-box .el-message-box__btns button { height: 36px; min-width: 77px; border-radius: 8px; font-size: 13px; }
@media (max-width: 760px) {
  .el-message-box.conversation-delete-box { --pad: 17px; width: min(380px, 100%); }
  .conversation-delete-box .el-message-box__header { padding-top: 16px; }
  .conversation-delete-box .el-message-box__btns { padding-top: 14px; }
  .conversation-delete-box .el-message-box__btns button { height: 42px; }
}
@media (max-width: 340px) {
  .el-message-box.conversation-delete-box { --pad: 15px; }
}
</style>
