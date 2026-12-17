import {computed, h, shallowReactive} from 'vue';
import {ElMessage, ElMessageBox} from 'element-plus';
import {Trash2} from '@lucide/vue';
import {Api} from '../api.js';
import ConversationDeleteNotice from './ConversationDeleteNotice.vue';

export function cleanupPreviewExpired(error) {
  return error?.response?.status === 409 && error.response.data?.error === 'cleanup_preview_expired';
}

// Never derive targets from paths or replace the first page's consent tokens with
// tokens from a continuation, even if a server ignores the supplied offset.
function mergeCleanupPage(titles, data, previous) {
  if (!data?.ok || !Number.isSafeInteger(data.count) || data.count < 0) throw new Error('Invalid cleanup preview');
  // The server's grouping order can differ from the user's selection order.
  const tokens = Object.fromEntries(Object.entries(data.tokens || {}).filter(([id, token]) => titles.has(id) && typeof token === 'string' && token));
  if (previous && (previous.count !== data.count || previous.sizeBytes !== data.sizeBytes ||
    [...titles.keys()].some(id => tokens[id] !== previous.tokens[id]))) {
    throw new Error('Cleanup snapshot changed');
  }
  if (!data.count) return {count: 0};
  if (!Array.isArray(data.items) || !data.items.length || data.items.some(item => !Object.hasOwn(tokens, item.conversationUuid))) throw new Error('Invalid cleanup items');
  const items = previous ? previous.items.concat(data.items) : data.items;
  if (items.length > data.count || Boolean(data.truncated) !== (items.length < data.count)) throw new Error('Invalid cleanup offset');
  return {...(previous || data), tokens: previous?.tokens || tokens, items, truncated: data.truncated};
}

export async function confirmConversationDeletion(titles, batch = false, expired = false) {
  const ids = [...titles.keys()];
  const controller = new AbortController();
  const {signal} = controller;
  const state = shallowReactive({preview: null, busy: false, failed: false, clean: true, expired});
  // An unavailable initial preview (including on older servers) permits a plain
  // deletion. Once consent expires, require a successful new preview instead.
  const disabled = computed(() => state.busy || (state.expired && !state.preview));
  async function readPage() {
    if (state.busy || signal.aborted) return;
    state.busy = true;
    state.failed = false;
    const previous = state.preview;
    try {
      if (previous) {
        try {
          const data = await Api.previewConversationCleanup(ids, {tokens: previous.tokens, offset: previous.items.length, signal});
          state.preview = mergeCleanupPage(titles, data, previous);
          return;
        } catch (error) {
          if (!cleanupPreviewExpired(error) || signal.aborted) throw error;
          state.expired = true;
          state.preview = null;
        }
      }
      state.preview = mergeCleanupPage(titles, await Api.previewConversationCleanup(ids, {signal}));
    } catch { state.failed = true; }
    finally { state.busy = false; }
  }

  let waiting;
  const timer = setTimeout(() => { waiting = ElMessage({message: '正在检查可清理的文件…', duration: 0}); }, 500);
  try { await readPage(); }
  finally { clearTimeout(timer); waiting?.close(); }

  const message = () => h(ConversationDeleteNotice, {titles, batch, ...state, onChange: value => { state.clean = value; }, onLoad: readPage});
  try {
    await ElMessageBox.confirm(message, batch ? '批量删除会话' : '删除会话', {
      customClass: 'conversation-delete-box', icon: Trash2, center: true, autofocus: false,
      confirmButtonText: '删除', cancelButtonText: '取消', confirmButtonType: 'danger', confirmButtonDisabled: disabled,
      beforeClose(action, instance, done) {
        if (action === 'confirm' && disabled.value) return;
        done();
      },
    });
    return state.clean && state.preview?.count ? state.preview.tokens : null;
  } finally { controller.abort(); }
}

export function showDeletionResult(message, items, tokens) {
  if (!tokens) return ElMessage[message.type](message.text);
  let deleted = 0, skipped = 0, failed = 0, unknown = 0;
  for (const item of items) {
    if (!item.ok || !tokens[item.conversationUuid]) continue;
    if (!item.cleanup) { unknown++; continue; }
    deleted += Number(item.cleanup.deleted) || 0;
    skipped += Number(item.cleanup.skipped) || 0;
    failed += Number(item.cleanup.failed) || 0;
  }
  const details = [deleted && `清理 ${deleted} 项`, skipped && `跳过 ${skipped} 项`, failed && `${failed} 项清理失败`, unknown && `${unknown} 个会话未返回清理结果`].filter(Boolean);
  const warning = skipped || failed || unknown || message.type === 'warning';
  ElMessage({type: warning ? 'warning' : 'success', message: [message.text, ...details].join('，'), duration: warning ? 6000 : 3000});
}
