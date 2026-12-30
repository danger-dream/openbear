<script setup>
import { computed, nextTick, ref, watch } from 'vue';
import { ElDropdown, ElDropdownItem, ElDropdownMenu, ElMessage } from 'element-plus';
import { Check, ChevronDown, CornerUpRight, ExternalLink, FilePlus2, Globe, Maximize2, Pencil, Plus, StickyNote, TextQuote, Trash2 } from '@lucide/vue';
import { apiError } from '../../api.js';
import { notesSettings } from '../../notesSettings.js';
import { useUserNotes } from './notesStore.js';
import OverviewGroup from './OverviewGroup.vue';

const props = defineProps({ conversationUuid: String, expanded: Boolean, visible: Boolean });
const emit = defineEmits(['toggle', 'manage', 'locate', 'insert-text', 'detail']);
const store = useUserNotes();
const enabled = computed(() => Boolean(store && notesSettings.enabled));
const conversation = computed(() => store?.usableConversationUuid.value || '');
const session = computed(() => Boolean(conversation.value && store.state.activeScope === 'session'));
const sheet = computed(() => session.value ? null : store?.activeSheet.value);
const scopeName = computed(() => session.value ? '本会话' : sheet.value ? `全局 · ${sheet.value.title}` : '全局');
const notes = computed(() => session.value ? store.state.sessionNotes : sheet.value?.notes || []);
const previewCount = 2;
const showAll = ref(false);
const dropdown = ref(null);
const addButton = ref(null);
const rows = ref([]);
const editor = ref(null);
const cancelDelete = ref(null);
const detail = ref(null);
const selected = computed(() => detail.value?.uuid && notes.value.find(note => note.noteUuid === detail.value.uuid));
const busy = computed(() => detail.value?.pending || store.state.saving);
const canSave = computed(() => !busy.value && Boolean(detail.value?.text.trim() || selected.value?.quote));

// The store already refreshes real conversations. A local, unsent chat only has global sheets.
watch([enabled, () => props.visible, conversation], ([active, visible, uuid]) => {
  if (!visible) dropdown.value?.handleClose();
  if (active && visible && !uuid && !store.state.loading) void store.refresh();
}, { immediate: true });

function chooseScope(command) {
  if (command === 'manage') return emit('manage');
  if (command === 'session') {
    store.state.activeScope = 'session';
  } else {
    store.state.activeScope = 'global';
    store.state.activeSheetUuid = command;
  }
}

function openNote(note = null, editing = !note) {
  detail.value = { uuid: note?.noteUuid, text: note?.content || '', editing, confirming: false, pending: false, error: '' };
  emit('detail', !note ? '新增便签' : editing ? '编辑便签' : '便签详情');
  if (editing) nextTick(() => editor.value?.focus());
}

function back(restoreFocus = true) {
  if (!detail.value) return;
  const uuid = detail.value.uuid;
  detail.value = null;
  emit('detail', '');
  if (restoreFocus) nextTick(() => {
    if (!props.visible || detail.value) return;
    const origin = rows.value.find(row => row.dataset.note === uuid) || addButton.value;
    origin?.focus({ preventScroll: true });
  });
}
defineExpose({ back });

// The full floating panel can change scope, switch sheets or delete the selected note too.
watch([enabled, () => props.conversationUuid, session, () => sheet.value?.sheetUuid], () => {
  dropdown.value?.handleClose();
  showAll.value = false;
  back(false);
});
watch(selected, note => {
  if (!note && detail.value?.uuid) back(detail.value.confirming);
});

function confirmDelete() {
  detail.value.confirming = true;
  nextTick(() => cancelDelete.value?.focus());
}

async function submit() {
  const panel = detail.value;
  if (!panel || busy.value || (!panel.confirming && !canSave.value)) return;
  if (session.value && conversation.value !== props.conversationUuid) return;
  panel.pending = true;
  panel.error = '';
  const content = panel.text.trim();
  try {
    if (panel.confirming) {
      await store.removeNote(panel.uuid);
    } else if (panel.uuid) {
      await store.updateNote(panel.uuid, { content });
    } else {
      await store.createNote({ scope: session.value ? 'session' : 'global', sheetUuid: sheet.value?.sheetUuid, content });
    }
    if (panel !== detail.value) return;
    if (panel.editing && selected.value) openNote(selected.value);
    else back();
  } catch (err) {
    panel.error = apiError(err);
  } finally {
    panel.pending = false;
  }
}

function crossConversation(note) {
  return note.conversationUuid && note.conversationUuid !== conversation.value;
}
function locationLabel(note) {
  if (!note?.opId || (crossConversation(note) && !note.conversationExists)) return '';
  const target = crossConversation(note) ? `「${note.conversationTitle || '原会话'}」` : '';
  return `定位到${target}${note.turnNumber ? `第 ${note.turnNumber} 轮` : '原消息'}`;
}
function locate(note) {
  emit('locate', {
    opId: note.opId,
    conversationUuid: note.conversationUuid || conversation.value,
    turnNumber: note.turnNumber || 0,
    reopenMobile: false,
  });
}
async function copyToGlobal(note) {
  if (busy.value || !session.value || note.scope !== 'session' || conversation.value !== props.conversationUuid) return;
  const panel = detail.value;
  panel.pending = true;
  panel.error = '';
  try {
    const created = await store.copyToGlobal(note.noteUuid);
    if (panel !== detail.value) return;
    const target = store.state.globalSheets.find(page => page.sheetUuid === created?.sheetUuid);
    ElMessage.success(target ? `已转存到「${target.title}」` : '已转存到全局便签');
  } catch (err) {
    panel.error = apiError(err);
  } finally {
    panel.pending = false;
  }
}
function captureToNotebook(note) {
  window.dispatchEvent(new CustomEvent('openbear:capture-to-kb-note', {
    detail: {
      quote: note.quote || '', content: note.content || '',
      conversationUuid: note.conversationUuid || conversation.value, conversationTitle: note.conversationTitle || '',
      opId: note.opId || '', turnUuid: note.turnUuid || '', turnNumber: note.turnNumber || 0,
    },
  }));
}
function insertText(note) {
  const quote = note.quote?.split('\n').map(line => `> ${line}`).join('\n');
  const text = [quote, note.content].filter(Boolean).join('\n').trim();
  if (text) emit('insert-text', text);
}
</script>

<template>
  <section v-if="detail" class="ov-detail note-detail" aria-label="便签详情">
    <form v-if="detail.editing" @submit.prevent="submit">
      <span class="note-destination">{{ scopeName }}</span>
      <textarea
        ref="editor" v-model="detail.text" rows="6" maxlength="16000"
        aria-label="便签内容" :disabled="detail.pending" :placeholder="selected?.quote ? '写下批注（可留空）' : '写下便签内容…'"
        @keydown.ctrl.enter.prevent.stop="!$event.isComposing && submit()"
        @keydown.meta.enter.prevent.stop="!$event.isComposing && submit()"
      ></textarea>
      <div class="note-tools">
        <button type="button" class="ov-action" :disabled="detail.pending" @click="selected ? openNote(selected) : back()">取消</button>
        <button type="submit" class="ov-action primary" :disabled="!canSave" title="保存（Ctrl / ⌘ + Enter）">{{ detail.pending ? '保存中…' : '保存' }}</button>
      </div>
    </form>
    <div v-else-if="detail.confirming" class="note-tools">
      <span>删除这条便签？</span>
      <button ref="cancelDelete" type="button" class="ov-action" :disabled="detail.pending" @click="openNote(selected)">取消</button>
      <button type="button" class="ov-action note-danger" :disabled="busy" @click="submit">确认删除</button>
    </div>
    <div v-else-if="selected" class="note-tools note-actions">
      <button type="button" class="ov-action" @click="insertText(selected)"><TextQuote class="ob-action-icon" aria-hidden="true"/>插入会话</button>
      <button type="button" class="ov-icon" title="存入全局笔记" aria-label="存入全局笔记" aria-haspopup="dialog" @click="captureToNotebook(selected)"><FilePlus2 class="ob-action-icon" aria-hidden="true"/></button>
      <button v-if="session && selected.scope === 'session'" type="button" class="ov-icon" :disabled="busy" aria-label="转存到全局便签"
              :title="store.activeSheet.value ? `转存到全局便签「${store.activeSheet.value.title}」` : '转存到全局便签'" @click="copyToGlobal(selected)"><Globe class="ob-action-icon" aria-hidden="true"/></button>
      <button type="button" class="ov-icon" title="编辑便签" aria-label="编辑便签" :disabled="busy" @click="openNote(selected, true)"><Pencil class="ob-action-icon" aria-hidden="true"/></button>
      <button type="button" class="ov-icon note-danger" title="删除便签" aria-label="删除便签" :disabled="busy" @click="confirmDelete"><Trash2 class="ob-action-icon" aria-hidden="true"/></button>
    </div>
    <p v-if="detail.error" class="note-error" role="alert">{{ detail.error }}</p>
    <button v-if="locationLabel(selected)" type="button" class="note-source" @click="locate(selected)">
      <component :is="crossConversation(selected) ? ExternalLink : CornerUpRight" class="ob-action-icon" aria-hidden="true"/>
      {{ locationLabel(selected) }}
    </button>
    <p v-else-if="selected?.opId" class="ov-muted">原会话已删除</p>
    <blockquote v-if="selected?.quote">{{ selected.quote }}</blockquote>
    <p v-if="!detail.editing && selected?.content" class="note-body">{{ selected.content }}</p>
  </section>

  <OverviewGroup v-else-if="enabled" name="notes" title="便签" :icon="StickyNote" :count="notes.length" :expanded="expanded" @toggle="emit('toggle')">
    <template #actions>
      <ElDropdown ref="dropdown" trigger="click" placement="bottom-end" max-height="min(340px, 60vh)" @command="chooseScope">
        <button type="button" class="note-scope" :aria-label="`便签范围：${scopeName}`" :title="`${scopeName} · 切换范围或管理便签`">
          <template v-if="!session && sheet && store.state.globalSheets.length > 1">
            <Globe class="ob-action-icon" aria-hidden="true"/><span>{{ sheet.title }}</span>
          </template>
          <span v-else>{{ session ? '本会话' : '全局' }}</span>
          <ChevronDown class="ob-action-icon" aria-hidden="true"/>
        </button>
        <template #dropdown>
          <ElDropdownMenu>
            <ElDropdownItem command="session" :disabled="!conversation">
              <span class="note-option">{{ conversation ? '本会话' : '本会话（发送消息后可用）' }}</span>
              <Check v-if="session" class="ob-action-icon" aria-hidden="true"/>
            </ElDropdownItem>
            <ElDropdownItem v-for="page in store.state.globalSheets" :key="page.sheetUuid" :command="page.sheetUuid">
              <span class="note-option" :title="page.title">全局 · {{ page.title }}</span>
              <Check v-if="sheet?.sheetUuid === page.sheetUuid" class="ob-action-icon" aria-hidden="true"/>
            </ElDropdownItem>
            <ElDropdownItem divided command="manage"><span class="note-option">管理便签</span></ElDropdownItem>
          </ElDropdownMenu>
        </template>
      </ElDropdown>
      <button type="button" class="ov-icon" title="管理便签" aria-label="管理便签" aria-haspopup="dialog" @click="emit('manage')">
        <Maximize2 class="ob-action-icon" aria-hidden="true"/>
      </button>
      <button ref="addButton" type="button" class="ov-icon" aria-label="新增便签" title="新增便签" :disabled="store.state.loading || (!session && !sheet)" @click="openNote()">
        <Plus class="ob-action-icon" aria-hidden="true"/>
      </button>
    </template>
    <div v-if="store.state.error" class="ov-muted" role="alert">
      {{ store.state.error }} <button type="button" class="ov-action" @click="store.refresh(true)">重试</button>
    </div>
    <div v-else-if="!notes.length" class="ov-muted" role="status">{{ store.state.loading ? '正在加载便签…' : '暂无便签' }}</div>
    <div v-for="note in showAll ? notes : notes.slice(0, previewCount)" :key="note.noteUuid" class="note-row">
      <button ref="rows" type="button" class="note-preview" :data-note="note.noteUuid" @click="openNote(note)"><span>{{ note.content || note.quote }}</span></button>
      <button v-if="locationLabel(note)" type="button" class="ov-icon" :title="locationLabel(note)" :aria-label="locationLabel(note)" @click="locate(note)">
        <component :is="crossConversation(note) ? ExternalLink : CornerUpRight" class="ob-action-icon" aria-hidden="true"/>
      </button>
      <button type="button" class="ov-icon" title="引用到输入框" aria-label="引用到输入框" @click="insertText(note)">
        <TextQuote class="ob-action-icon" aria-hidden="true"/>
      </button>
    </div>
    <button v-if="notes.length > previewCount" type="button" class="ov-more" :aria-expanded="showAll" @click="showAll = !showAll">
      {{ showAll ? '收起' : `查看更多（${notes.length - previewCount}）` }}
    </button>
  </OverviewGroup>
</template>

<style scoped>
.note-scope, .note-source {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-height: 30px;
  padding: 0 5px;
  border-radius: 7px;
  color: var(--ob-text-subtle);
  font-size: var(--ob-size-caption);
  line-height: var(--ob-line-caption);
  text-align: left;
}
.note-scope { max-width: 82px; padding-inline: 2px; gap: 2px; }
.note-scope span, .note-option { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.note-option { flex: 1; max-width: 15em; margin-right: 8px; font-size: var(--ob-size-control); }
.note-scope:hover, .note-source:hover { background: var(--ob-hover); color: var(--ob-text-strong); }
.note-preview:hover { color: var(--ob-text-strong); }
.note-row { display: flex; align-items: center; gap: 2px; }
.note-preview {
  position: relative;
  min-width: 0;
  flex: 1;
  padding: 6px 5px 6px 12px;
  border-radius: 6px;
  color: var(--ob-text);
  font-size: var(--ob-size-control);
  line-height: 21px;
  text-align: left;
}
.note-preview::before {
  content: '';
  position: absolute;
  inset: 7px auto 7px 0;
  width: 3px;
  border-radius: 3px;
  background: rgb(var(--ob-apricot-rgb));
}
.note-row:nth-child(even) .note-preview::before { background: rgb(var(--ob-jade-rgb) / .75); }
.note-preview span {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
  white-space: pre-line;
}
.note-detail { display: flex; flex-direction: column; gap: 12px; }
.note-tools { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-size: var(--ob-size-control); }
.note-actions { gap: 4px; }
.note-tools > :first-child:not(:last-child) { margin-right: auto; }
.note-detail .note-tools .note-danger:not(:disabled):hover, .note-detail .ov-action.note-danger:not(:disabled) { color: var(--ob-danger); background: var(--ob-danger-soft); }
.note-source { margin-left: -5px; align-self: flex-start; max-width: 100%; }
.note-destination { display: block; margin-bottom: 6px; color: var(--ob-text-subtle); font-size: var(--ob-size-caption); }
.note-detail textarea, .note-body, .note-detail blockquote {
  font-size: var(--ob-size-body);
  line-height: var(--ob-line-body);
  color: var(--ob-text);
  white-space: pre-wrap;
}
.note-detail blockquote { border-left: 3px solid rgb(var(--ob-apricot-rgb)); padding-left: 10px; color: var(--ob-text-subtle); }
.note-detail textarea {
  display: block;
  width: 100%;
  min-height: 96px;
  resize: vertical;
  margin-bottom: 8px;
  padding: 8px 10px;
  border: 1px solid var(--ob-border-strong);
  border-radius: 8px;
  background: var(--ob-surface);
}
.note-detail textarea:focus { outline: 2px solid var(--ob-focus); border-color: var(--ob-text-muted); }
.note-error { color: var(--ob-danger); font-size: var(--ob-size-control); }
</style>
