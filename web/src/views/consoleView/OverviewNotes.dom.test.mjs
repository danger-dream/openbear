import '../../domTestEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp, h, nextTick, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { registerVueLoader } from '../../testing/vueLoader.mjs';
import { Api } from '../../api.js';
import { createUserNotesStore } from './notesStore.js';

registerVueLoader();
const OverviewNotes = (await import('./OverviewNotes.vue')).default;
const settle = () => new Promise(resolve => setImmediate(resolve));
const get = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
async function click(selector) {
  const button = typeof selector === 'string' ? get(selector) : selector;
  assert.ok(button, `missing ${selector}`);
  button.click();
  await settle();
}
async function fill(text) {
  const input = get('.note-detail textarea');
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await nextTick();
}

async function mount(t, read) {
  t.mock.method(Api, 'notes', read);
  const conversation = ref('a'), visible = ref(true), panel = ref(null);
  const events = [];
  let store;
  const host = document.body.appendChild(document.createElement('div'));
  const app = createApp({
    setup() {
      store = createUserNotesStore(conversation);
      return () => h(OverviewNotes, {
        ref: panel, conversationUuid: conversation.value, visible: visible.value, expanded: true,
        onDetail: title => events.push(['detail', title]),
        onInsertText: text => events.push(['insert', text]),
        onLocate: payload => events.push(['locate', payload]),
        onManage: () => store.openPanel({ pin: true }),
      });
    },
  });
  app.mount(host);
  t.after(() => { app.unmount(); host.remove(); });
  await settle();
  return { store, conversation, visible, panel, events };
}

test('overview notes: expand, locate, insert, edit across a rail hide/show, and confirm deletion', async t => {
  const note = { scope: 'session', noteUuid: '1', content: '批注', quote: '摘录\n第二行', opId: 'op', turnNumber: 3 };
  const { store, panel, visible, events } = await mount(t, async () => ({
    sessionNotes: [note, { noteUuid: '2', content: '二' }, { noteUuid: '3', content: '三' }],
  }));
  t.mock.method(Api, 'updateNote', async (id, changes) => ({ note: { ...note, ...changes, noteUuid: id } }));
  const remove = t.mock.method(Api, 'deleteNote', async () => ({}));
  assert.equal(all('.note-preview').length, 2);
  await click('.ov-more');
  assert.equal(all('.note-preview').length, 3);
  await click('.note-row .ov-icon');
  assert.deepEqual(events.at(-1), ['locate', { opId: 'op', conversationUuid: 'a', turnNumber: 3, reopenMobile: false }]);
  await click('.note-preview');
  await click('.note-tools .ov-action');
  assert.deepEqual(events.at(-1), ['insert', '> 摘录\n> 第二行\n批注']);
  await click('[aria-label="编辑便签"]');
  await fill('修改批注');
  visible.value = false;
  await nextTick();
  visible.value = true;
  await nextTick();
  assert.equal(get('textarea').value, '修改批注');
  await click('.ov-action.primary');
  assert.equal(get('.note-body').textContent, '修改批注');
  panel.value.back();
  await settle();
  assert.deepEqual(events.at(-1), ['detail', '']);
  assert.equal(document.activeElement.dataset.note, '1');
  await click('.note-preview');
  await click('[aria-label="删除便签"]');
  assert.equal(remove.mock.callCount(), 0);
  await click('.ov-action.note-danger');
  assert.deepEqual(store.state.sessionNotes.map(n => n.noteUuid), ['2', '3']);
});

test('overview notes: share the chosen global sheet, cross-chat destination and full-panel management', async t => {
  const { store, conversation, events } = await mount(t, async () => ({ globalSheets: [
    { sheetUuid: 's1', title: '默认', notes: [] },
    { sheetUuid: 's2', title: '资料', notes: [{ noteUuid: 'x', quote: '摘录', opId: 'op2', conversationUuid: 'b', conversationExists: true }] },
  ] }));
  t.mock.method(Api, 'createNote', async data => ({ note: { ...data, noteUuid: 'new' } }));
  await click('.note-scope');
  await click(all('.note-option').find(item => item.textContent.includes('资料')));
  assert.equal(store.activeSheet.value.sheetUuid, 's2');
  await click('.note-row .ov-icon');
  assert.deepEqual(events.at(-1), ['locate', { opId: 'op2', conversationUuid: 'b', turnNumber: 0, reopenMobile: false }]);
  await click('[aria-label="新增便签"]');
  await fill('  记在资料页  ');
  await click('.ov-action.primary');
  assert.equal(store.activeSheet.value.notes[0].content, '记在资料页');
  assert.equal(store.state.sessionNotes.length, 0);
  await click('.note-scope');
  await click(all('.note-option').find(item => item.textContent === '管理便签'));
  assert.ok(store.desktopOpen.value && store.desktopPinned.value);
  const pending = store.createNote({ scope: 'global', content: '另一张便签' });
  store.state.activeSheetUuid = 's1';
  await pending;
  assert.equal(store.activeSheet.value.sheetUuid, 's1');
  await click('[aria-label="新增便签"]');
  await fill('未提交');
  conversation.value = 'b';
  await settle();
  assert.equal(get('.note-detail'), null);
});

test('overview note actions reuse the chosen global sheet, keep the original and forward its source for notebook capture', async t => {
  const source = { conversationUuid: 'a', conversationTitle: '旅程', quote: '摘录', content: '批注', opId: 'msg:1', turnUuid: 't1', turnNumber: 1 };
  const note = { ...source, noteUuid: 'n1', scope: 'session' };
  const { store, events, panel } = await mount(t, async () => ({ sessionNotes: [note], globalSheets: [
    { sheetUuid: 'other', title: '默认', notes: [] }, { sheetUuid: 'chosen', title: '资料', notes: [] },
  ] }));
  const captures = [];
  const capture = event => captures.push(event.detail);
  window.addEventListener('openbear:capture-to-kb-note', capture);
  t.after(() => window.removeEventListener('openbear:capture-to-kb-note', capture));
  t.mock.method(ElMessage, 'success', () => {});
  const copy = t.mock.method(Api, 'copyNoteToGlobal', async () => ({ note: { ...note, noteUuid: 'n2', sheetUuid: 'chosen', scope: 'global' } }));
  copy.mock.mockImplementationOnce(async () => { throw new Error('转存失败'); });
  store.state.activeSheetUuid = 'chosen';
  await click('[aria-label="管理便签"]');
  assert.ok(store.desktopOpen.value && store.desktopPinned.value);
  await click('[aria-label="引用到输入框"]');
  assert.deepEqual(events.at(-1), ['insert', '> 摘录\n批注']);
  await click('.note-preview');
  await click('[aria-label="存入全局笔记"]');
  assert.deepEqual(captures, [source]);
  await click('[aria-label="转存到全局便签"]');
  assert.match(get('.note-error').textContent, /转存失败/);
  await click('[aria-label="转存到全局便签"]');
  assert.deepEqual(copy.mock.calls[1].arguments, ['n1', { sheetUuid: 'chosen' }]);
  assert.equal(store.state.sessionNotes[0].noteUuid, 'n1');
  assert.equal(store.state.activeScope, 'session');
  assert.equal(store.activeSheet.value.notes[0].noteUuid, 'n2');
  assert.equal(get('.note-error'), null);
  panel.value.back();
  store.state.activeScope = 'global';
  await settle();
  await click('.note-preview');
  assert.equal(get('[aria-label="转存到全局便签"]'), null);
  await click('[aria-label="存入全局笔记"]');
  assert.deepEqual(captures, [source, source]);
});

test('shared notes isolate delayed captures and reads, including local chats and a return while saving', async t => {
  const reads = [], writes = [];
  const { store, conversation, visible } = await mount(t, () => new Promise(resolve => reads.push(resolve)));
  t.mock.method(Api, 'createNote', () => new Promise(resolve => writes.push(resolve)));
  const capture = store.createNote({ scope: 'session', quote: '摘录 A' });
  conversation.value = 'b';
  await nextTick();
  reads[1]({ sessionNotes: [{ noteUuid: 'b1', content: 'B' }] });
  reads[0]({ sessionNotes: [{ noteUuid: 'a1', content: 'A' }] });
  writes[0]({ note: { noteUuid: 'a2', scope: 'session', quote: '摘录 A' } }); // legacy response without conversationUuid
  await capture;
  assert.deepEqual(store.state.sessionNotes.map(n => n.noteUuid), ['b1']);

  const saving = store.createNote({ scope: 'session', quote: '摘录 B' });
  const refresh = store.refresh(true);
  visible.value = false;
  conversation.value = 'local:next';
  await nextTick();
  reads[2]({ sessionNotes: [{ noteUuid: 'b1', content: 'B' }] });
  await refresh;
  assert.equal(store.sessionCount.value, 0);
  assert.equal(store.state.loading, false);
  conversation.value = 'b';
  visible.value = true;
  await nextTick();
  writes[1]({ note: { noteUuid: 'b2', scope: 'session', quote: '摘录 B' } });
  await saving;
  reads[3]({ sessionNotes: [{ noteUuid: 'b1', content: 'B' }] });
  await settle();
  assert.deepEqual(all('.note-preview').map(row => row.textContent), ['摘录 B', 'B']);
});
