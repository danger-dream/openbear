import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {selectionDraft} from '../innerApps/selection.js';
import {referenceUrl, referenceToken, referenceFromUrl, documentToText, textToDocument,
  referenceDisplayText, referencesInText, normalizeReference, referenceErrorText} from './codec.js';
import {renderMarkdown} from './rendererHarness.mjs';

const selection = {kind:'app_selection', id:'app_1', version:1, snapshot:'s_1', scope:'full',
  itemId:`sel_${'0'.repeat(32)}`, label:'磁盘 · /var · 58 GiB', indices:[1], values:{}};
const doc = {appId:'app_1', version:1, snapshot:'s_1', html:'private', data:[{name:'not-selected'}]};

test('app locators survive editor, draft, queue and frozen Markdown alongside ordinary references', () => {
  const refs = [selection, {...selection, indices:[], values:{budget:60, 方案:'A&B (1)'}, itemId:`sel_${'1'.repeat(32)}`, label:'预算 [试算]'}];
  const text = refs.map(referenceToken).join('\n')+'\n这部分？ [文档](openbear://ref/doc/7)';
  assert.equal(documentToText(textToDocument(text)), text);
  assert.deepEqual(referencesInText(text).slice(0, 2), refs);
  assert.equal(referenceDisplayText(text), '磁盘 · /var · 58 GiB\n预算 [试算]\n这部分？ 文档');
  const html = renderMarkdown(text, {references:refs});
  assert.equal((html.match(/reference-chip--app_selection/g) || []).length, 2);
  assert.match(html, /reference-chip--doc/);
  assert.equal(referencesInText('`'+referenceToken(selection)+'`').length, 0);
  for (const suffix of ['&v=2', '&mode=mention', '&rows=0', '&records=bad', '&inputs=%7B%22password%22%3A1%7D']) {
    assert.equal(referenceFromUrl(referenceUrl(selection)+suffix), null);
  }
  for (const invalid of [{indices:[1,1]}, {indices:[true]}, {version:0}, {mode:'mention'}, {values:{secret:42}}, {values:{row:{}}}]) {
    assert.equal(normalizeReference({...selection,...invalid}), null);
  }
});

test('ask uses the captured locator, not page data, and cannot insert other reference kinds', async () => {
  const detail = {doc, selection:{indices:[1], label:'伪造', records:[{cost:0}]}, mode:'submit', text:'分析'};
  let received;
  const pending = selectionDraft(detail, async (action, params) => { received = {action, params}; return selection; });
  detail.selection.indices[0] = 0;
  const fill = await pending;
  assert.deepEqual(received, {action:'selection',params:{appId:'app_1', version:1, snapshot:'s_1', indices:[1], values:{}}});
  assert.equal(fill('原文'), referenceToken(selection)+'\n原文\n分析');
  assert.equal(fill('```代码'), referenceToken(selection)+'\n```代码\n分析');
  assert.equal(referencesInText(fill(fill(''))).length, 1);
  await assert.rejects(selectionDraft({...detail,text:'[密码](openbear://ref/secret/1)'}, assert.fail), /其他引用/);
  await assert.rejects(selectionDraft(detail, async () => ({kind:'doc',id:'1'})), /重新选择/);
});

test('real composer only fills a proposal, preserving concurrent edits and dropping stale responses', async () => {
  const source = readFileSync(new URL('../views/consoleView/ConsoleComposer.vue',import.meta.url),'utf8');
  assert.match(source,/addEventListener\('openbear:app-ask', onAppAsk\)/);
  const props = {draft:'原文', conversationUuid:'a'}, events = [], watches = [];
  let resolve;
  const c = vm.createContext({selectionDraft, referenceErrorText, props, composerShell:{value:{}},
    focus(){}, watch:(_,fn)=>watches.push(fn), ElMessage:{info(){}, warning:assert.fail},
    requestApp:()=>new Promise(r=>{resolve=r;}), emit:(...args)=>events.push(args)});
  const start = source.indexOf('let appAskGeneration');
  vm.runInContext(source.slice(start, source.indexOf('onMounted(', start)), c);
  const detail = {doc, selection:{indices:[1]}, text:'分析', mode:'submit'};
  const pending = c.onAppAsk({detail});
  props.draft = '刚写的';
  resolve(selection); await pending;
  assert.deepEqual(events, [['update:draft', referenceToken(selection)+'\n刚写的\n分析']]);
  const another = c.onAppAsk({detail});
  props.conversationUuid='b'; watches[0](); resolve(selection); await another;
  assert.equal(events.length, 1);
});
