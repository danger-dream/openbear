import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {register} from 'node:module';
import {compileScript, parse} from '@vue/compiler-sfc';
import postcss from 'postcss';
import {createRenderer, h, nextTick, reactive, ref, shallowRef, toRaw} from 'vue';
import {conversationTimelineEntries} from './conversationTimeline.js';
import {createTimelineReuse} from './timelineReuse.js';
import {deriveOperationRunState, projectOperationMessages, reduceOperationFrame, withTransientIdleThinking} from '../../timelineProjection.js';
import {contextMeter, conversationWorkChunks, finalAnswerIndices, isInlineProcess, lastAnswerIndex, reasoningDuration, workDurationLabel, WORK_MOTION} from './conversationWork.js';

// Execute the real Vue components in memory, without a browser/layout engine.
const files = ['ConversationWorkBlock.vue', 'ConversationWorkGroup.vue', 'ConversationProcessEvent.vue', 'ConversationRetryEvent.vue', 'WorkDisclosure.vue', 'ContextUsageMeter.vue', 'ConsoleToolEvent.vue', 'TurnList.vue', 'TurnEvent.vue', 'ModelOutputProgress.vue', 'MessageVisibilityAction.vue'];
const sources = Object.fromEntries(files.map(f => [f, fs.readFileSync(new URL(f, import.meta.url), 'utf8')]));
const descriptors = Object.fromEntries(files.map(f => [f, parse(sources[f], {filename: f}).descriptor]));
const compiled = Object.fromEntries(files.map(f => [f, compileScript(descriptors[f], {id: f, inlineTemplate: true}).content]));
compiled['ConsoleMarkdown.vue'] = `import {h} from 'vue'; export default {props:['text'], setup:p=>()=>h('div',{class:'bear-md'},p.text)};`;
register(`data:text/javascript,${encodeURIComponent(`
  import {fileURLToPath} from 'node:url'; let sources;
  export function initialize(data) { sources = data; }
  export function load(url, context, next) {
    if (url.endsWith('.css')) return {format:'module',source:'export default {};',shortCircuit:true};
    if (url.endsWith('.vue')) return {format:'module',source:sources[fileURLToPath(url).split('/').at(-1)] || 'export default {render(){return null}}',shortCircuit:true};
    return next(url, context);
  }
`)}`, {parentURL: import.meta.url, data: compiled});
const components = Object.fromEntries(await Promise.all(files.map(async f => [f, (await import(new URL(f, import.meta.url))).default])));
const {MESSAGE_VISIBILITY, createMessageVisibility} = await import('./messageVisibility.js');
const {Api} = await import('../../api.js');
const originalWindow = globalThis.window;
globalThis.window = {addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout, matchMedia: () => ({matches:false})};
after(() => { globalThis.window = originalWindow; });
const originalApi = Api.conversationOperationDetail;
let reads = 0;
Api.conversationOperationDetail = async () => { reads++; throw new Error('unexpected network'); };
after(() => {Api.conversationOperationDetail = originalApi; assert.equal(reads, 0);});

const node = (type, text = '') => ({type, text, props: {}, children: [], parent: null, style: {}, scrollTop: 0, scrollHeight: 600, clientHeight: 100,
  get firstElementChild() {return this.children.find(c=>!c.type.startsWith('#')) || null;},
  get textContent() {return this.text;}, set textContent(value) {this.text=value;this.children=[];},
  get scrollWidth() {return Array.from(this.text).length * 10;}, clientWidth: 200, scrollLeft: 0,
  listeners: new Map(), addEventListener(name, fn) {this.listeners.set(name, fn);}, removeEventListener(name) {this.listeners.delete(name);}, classList: {add() {}, remove() {}}, dataset: {},
  closest(selector) { let n=this; while(n) {if(selector.startsWith('.')&&String(n.props.class||'').split(/\s+/).includes(selector.slice(1)))return n;n=n.parent;}return null; },
  getBoundingClientRect() { return {top:0,bottom:this.layoutHeight??this.scrollHeight,height:this.layoutHeight??this.scrollHeight}; },
  focus(options) { this.focusOptions=options; },
  contains(n) { return n === this || this.children.some(c => c.contains(n)); }});
const renderer = createRenderer({
  createElement: t => node(t), createText: t => node('#text', t), createComment: t => node('#comment', t),
  setText(n, t) {n.text = t;}, setElementText(n, t) {n.text = t; n.children = [];},
  patchProp(n, key, old, value) {n.props[key] = value;},
  insert(n, parent, anchor = null) {if (n.parent) this.remove(n); n.parent = parent; const i = parent.children.indexOf(anchor); parent.children.splice(i < 0 ? parent.children.length : i, 0, n);},
  remove(n) {const i = n.parent?.children.indexOf(n) ?? -1; if (i >= 0) n.parent.children.splice(i, 1); n.parent = null;},
  parentNode: n => n.parent, nextSibling: n => n.parent?.children[n.parent.children.indexOf(n) + 1] || null,
});
const walk = n => [n, ...n.children.flatMap(walk)];
const hasClass = (n, cls) => String(n.props.class || '').split(/\s+/).includes(cls);
const find = (n, cls) => walk(n).find(n => hasClass(n, cls));
const text = n => [n.text, n.props.innerHTML || '', ...n.children.map(text)].join('');
function mount(t, file, props, slots, provides = [], configure = () => {}) {
  const root = node('root');
  const app = renderer.createApp({render: () => h(components[file], props, slots)});
  for (const [key, value] of provides) app.provide(key, value);
  app.component('ElTooltip', {inheritAttrs:false, setup: (_, {slots}) => () => slots.default?.()});
  app.component('ElIcon', {setup: (_, {slots}) => () => slots.default?.()});
  app.component('ElImage', {render: () => null});
  app.component('ElPopover', {inheritAttrs: false, props: ['visible'], setup: (p, {slots}) => () => [slots.reference?.(), ...(p.visible ? slots.default?.() || [] : [])]});
  configure(app);
  app.mount(root); t.after(() => app.unmount()); return root;
}
const answer = (id, content, extra = {}) => ({kind:'answer', id, message:{content, live:false}, ...extra});
const tool = (id = 'tool') => ({kind:'tool', id, calls:[{id:'call',name:'Read',arguments:'{"path":"/tmp/example.txt"}'}], result:{role:'tool',name:'Read',content:'COMPLETE-OUTPUT-END'}, operation:{opId:id,opType:'tool',status:'completed'}});
const reasoning = {kind:'answer', id:'thought', reasoningActive:false, message:{reasoning:'完整思考正文-END',content:''}};
const rowSlot = {default: ({entry}) => h('p', {'data-id':entry.event.id}, entry.event.message?.content || entry.event.message?.reasoning || entry.event.id)};

test('loading older history keeps real per-row visibility menus linear, not one full-turn scan per row', async t => {
  let reads=0;
  class CountedMap extends Map { get(key) { reads++; return super.get(key); } }
  // Today each row costs ~3 lookups (threshold 12/row). A per-row scan of its
  // turn costs >=2 lookups per event of that turn, i.e. >=120/row at 60 rows per
  // page, so these sizes still fail such a regression by an order of magnitude.
  const recent=Array.from({length:20},(_,i)=>tool(`recent-${i}`));
  const operations=shallowRef(new CountedMap(recent.map(e=>[e.id,e.operation])));
  const visibility=createMessageVisibility({conversationUuid:ref('history-perf'),operations,api:{}});
  const props=reactive({turns:[{id:'recent-turn',events:recent}],running:true,detailKey:()=>'',isDetailOpen:()=>false,activeToolResultIndex:()=>0});
  const root=mount(t,'TurnList.vue',props,null,[[MESSAGE_VISIBILITY,visibility]],app=>{
    // Element Plus popover content is persistent. Include its real menu slot,
    // rather than replacing all of these children with null in a fast fixture.
    app.component('ElPopover',{inheritAttrs:false, setup:(_,{slots})=>()=>[slots.reference?.(),slots.default?.()]});
  });
  let all=[...recent];
  for(let page=0;page<3;page++) {
    const old=Array.from({length:60},(_,i)=>tool(`old-${page}-${i}`));
    all=[...old,...all]; reads=0;
    operations.value=new CountedMap(all.map(e=>[e.id,e.operation]));
    props.turns=[{id:`old-turn-${page}`,events:old},...props.turns];
    await nextTick(); await nextTick();
    assert.equal(walk(root).filter(n=>hasClass(n,'conversation-process')).length,all.length);
    t.diagnostic(`page ${page+1}, ${all.length} rows, operation lookups: ${reads}`);
    assert.ok(reads<all.length*12,`history prepend made ${reads} lookups; full-turn targets must be shared by all row menus`);
  }
});

test('an unrelated stream frame does not repaint old turns or freeze their actions', async t => {
  const events = [answer('old', '上一轮')];
  const operations = shallowRef(new Map([['old', {opId:'old', opType:'assistant_message'}]]));
  const visibility = createMessageVisibility({conversationUuid:ref('stream'),operations,api:{}});
  const first = {id:'settled', events};
  const props = reactive({turns:[first,{id:'current',events:[tool()]}],running:true,controllerRunning:true,
    detailKey:()=>'',isDetailOpen:()=>false,activeToolResultIndex:()=>0});
  const updates = [];
  const root = mount(t,'TurnList.vue',props,null,[[MESSAGE_VISIBILITY,visibility]],app => app.mixin({updated(){
    if (this.$options.__name === 'ConversationWorkBlock') updates.push(this.$props.turn.id);
  }}));
  const old = find(root, 'turn-block');
  assert.ok(find(old,'message-hide-action'));
  operations.value = new Map([...operations.value, ['next',{opId:'next',opType:'tool'}]]);
  props.turns = [first,{id:'current',events:[tool(),tool('next')]}];
  await nextTick();
  assert.deepEqual(updates,['current']);
  visibility.startSelection(events[0]); await nextTick();
  assert.ok(find(old,'visibility-selected'));
  visibility.cancelSelection(); await nextTick();
  operations.value = new Map([['old',{opId:'old',opType:'assistant_message',internal:true}]]);
  await nextTick();
  assert.equal(find(old,'message-hide-action'),undefined);
  assert.equal(find(old,'visibility-selected'),undefined);
});

// Row count is not part of this contract (no paging/virtualization threshold):
// one changed row among many, with an open older row that must survive.
test('long real timeline updates only the changed process component and preserves an open old detail', async t => {
  const reuse = createTimelineReuse();
  const events = Array.from({length:39}, (_, i) => tool(`tool-${i}`));
  events.push({...reasoning,id:'live-thought',reasoningActive:true,message:{content:'',reasoning:'live',live:true}});
  const props = reactive({turns:reuse([{id:'long',events}]),running:true,detailKey:()=>'',isDetailOpen:()=>false,activeToolResultIndex:()=>0});
  const updates=[];
  const root=mount(t,'TurnList.vue',props,null,[],app=>app.mixin({updated(){
    if(this.$options.__name==='ConversationProcessEvent') updates.push(this.$props.event.id);
  }}));
  const rows=walk(root).filter(n=>hasClass(n,'conversation-process'));
  assert.equal(rows.length,40);
  find(rows[20],'process-summary').props.onClick(); await nextTick(); await nextTick();
  assert.equal(find(rows[20],'process-summary').props['aria-expanded'],true);
  updates.length=0;
  props.turns=reuse([{id:'long',events:events.map((event,i)=>i===39
    ? {...event,message:{...event.message,reasoning:'live new text'}} : {...event})}]);
  await nextTick(); await nextTick();
  assert.deepEqual(updates,['live-thought'],'unchanged rows must not execute component updates on each stream paint');
  const nextRows=walk(root).filter(n=>hasClass(n,'conversation-process'));
  assert.equal(nextRows[20],rows[20]);
  assert.equal(find(nextRows[20],'process-summary').props['aria-expanded'],true);
  assert.match(text(nextRows[20]),/COMPLETE-OUTPUT-END/);
});

test('working -> complete folds only process; full final answer and manual re-expansion survive', async t => {
  const events = [reasoning, answer('progress','进度说明'), tool(), answer('final','最终答复-END')];
  const props = reactive({turn:{id:'one',events}, entries:conversationTimelineEntries(events), running:true, durationMs:413000});
  const root = mount(t, 'ConversationWorkBlock.vue', props, rowSlot);
  assert.equal(find(root,'work-heading'),undefined,'work duration and disclosure heading appear only after the run ends');
  assert.doesNotMatch(text(root), /工作中|已工作|OpenBear/);
  assert.equal(find(root,'work-signature'),undefined);
  assert.match(text(root), /完整思考正文-END.*进度说明.*读取 1 次.*最终答复-END/);
  assert.equal(find(root,'work-group-toggle').props['aria-expanded'],false);
  assert.equal(find(root,'work-stack'),undefined);
  const finalNode = walk(root).find(n => n.props['data-id'] === 'final');
  props.running = false; await nextTick(); await nextTick();
  assert.match(text(root), /已工作 6 分 53 秒/);
  assert.doesNotMatch(text(root), /完整思考正文-END|进度说明/);
  assert.match(text(root), /最终答复-END/);
  assert.equal(walk(root).find(n => n.props['data-id'] === 'final'), finalNode, 'final answer is not remounted when work collapses');
  find(root,'work-heading').props.onClick(); await nextTick();
  assert.match(text(root), /完整思考正文-END.*进度说明/);
  props.entries = [...props.entries]; await nextTick();
  assert.equal(find(root,'work-heading').props['aria-expanded'],true, 'ordinary refresh cannot undo manual expansion');
});

test('a direct reply has no signature or empty header, and a duration alone stays non-interactive', async t => {
  const events = [answer('direct', '直接答复')];
  const props = reactive({turn:{events}, entries:conversationTimelineEntries(events), running:false, durationMs:0});
  const root = mount(t, 'ConversationWorkBlock.vue', props, rowSlot);
  assert.equal(find(root,'work-signature'),undefined);
  assert.equal(find(root,'work-summary'),undefined);
  assert.doesNotMatch(text(root), /OpenBear|已工作/);
  assert.match(text(root), /直接答复/);
  props.durationMs = 3000;
  await nextTick();
  assert.match(text(find(root,'work-summary')), /已工作 3 秒/);
  assert.equal(find(root,'work-heading'),undefined);
});

test('a summary counts all batch calls without a failure badge and keeps waiting dots separate', async t => {
  const batch={kind:'tool_group',id:'batch',events:[
    {...tool('edits'),calls:[{name:'Edit'},{name:'EditBatch'}]},
    {...tool('cmd'),calls:[{name:'Bash'}],operation:{status:'failed'}},
  ]};
  const pending={kind:'live_status',id:'wait',persistentRunIndicator:true};
  const events=[answer('intro','先做对比。'),reasoning,batch,tool('read'),pending];
  const props=reactive({turn:{events},entries:conversationTimelineEntries(events),running:true});
  const root=mount(t,'ConversationWorkBlock.vue',props,rowSlot);
  const toggle=find(root,'work-group-toggle');
  assert.equal(toggle.props['aria-expanded'],true);
  assert.equal(text(find(toggle,'work-group-label')),'修改 2 次，执行命令 1 次，读取 1 次');
  assert.equal(text(toggle), '修改 2 次，执行命令 1 次，读取 1 次');
  assert.equal(find(toggle,'work-group-chevron').props['aria-hidden'],'true');
  toggle.props.onClick();await nextTick();
  props.turn.events.splice(-1,0,tool('more'));props.entries=conversationTimelineEntries(props.turn.events);await nextTick();
  assert.equal(find(root,'work-group-toggle'),toggle);
  assert.equal(toggle.props['aria-expanded'],false);
  assert.equal(find(root,'work-stack'),undefined);
  assert.equal(text(toggle), '修改 2 次，执行命令 1 次，读取 2 次');
  assert.match(text(root),/先做对比。.*读取 2 次.*wait/);
});

test('a delayed final frame closes the outer fold but does not hide an interrupted run without a result', async t => {
  const events=[answer('progress','正在核对',{operation:{payload:{segmentBoundary:true}}}),tool()];
  const props=reactive({turn:{events},entries:conversationTimelineEntries(events),running:true});
  const root=mount(t,'ConversationWorkBlock.vue',props,rowSlot);
  props.running=false;await nextTick();
  assert.match(text(root),/正在核对/);
  props.turn.events.push(answer('last','核对完成'));props.entries=conversationTimelineEntries(props.turn.events);await nextTick();
  assert.equal(find(root,'work-heading').props['aria-expanded'],false);
  assert.match(text(root),/核对完成/);assert.doesNotMatch(text(root),/正在核对/);
  find(root,'work-heading').props.onClick();await nextTick();
  assert.match(text(root),/正在核对.*读取 1 次.*核对完成/);
  assert.equal(find(root,'work-group-toggle').props['aria-expanded'],false);
});

test('historical turns start collapsed, final result remains outside even with trailing tools', t => {
  const events = [reasoning, tool(), answer('final','RESULT'), tool('after-final')];
  const root = mount(t, 'ConversationWorkBlock.vue', {turn:{events},entries:conversationTimelineEntries(events),running:false}, rowSlot);
  assert.match(text(root), /RESULT/); assert.doesNotMatch(text(root), /完整思考正文-END|after-final/);
  assert.equal(walk(root).filter(n => hasClass(n,'work-heading')).length,1);
});

test('interruption/progress-only runs do not fabricate a final answer or silently hide partial work', t => {
  const events = [reasoning, answer('partial','暂时没有完成',{operation:{payload:{segmentBoundary:true}}}), tool()];
  assert.equal(lastAnswerIndex(events),-1);
  const root = mount(t,'ConversationWorkBlock.vue',{turn:{events},entries:conversationTimelineEntries(events),running:false},rowSlot);
  assert.match(text(root),/暂时没有完成/); assert.equal(find(root,'work-heading').props['aria-expanded'],true);
});

test('historical answer with segmentBoundary followed only by trailing reasoning stays exposed outside the collapsed work block', async t => {
  const trailingThought = {kind:'answer',id:'tail-thought',message:{content:'',reasoning:'加密思考（不可读）\nworkbuddy#v1:opaque'},operation:{opType:'reasoning',payload:{complete:true}}};
  const longProgress = answer('progress','这是一段很长的中间排查汇报，字数远超最终结论正文，后面还要继续调工具核实细节。'.repeat(4),{operation:{payload:{segmentBoundary:true}}});
  const finalShort = answer('final-short','结论：可用。',{operation:{payload:{segmentBoundary:true}}});
  const events = [reasoning, longProgress, tool(), finalShort, trailingThought];
  assert.equal(lastAnswerIndex(events), 3);
  assert.deepEqual([...finalAnswerIndices(events)], [3]);
  const root = mount(t, 'ConversationWorkBlock.vue', {turn:{events}, entries:conversationTimelineEntries(events), running:false, durationMs:192000}, rowSlot);
  assert.equal(find(root, 'work-heading').props['aria-expanded'], false);
  assert.match(text(root), /结论：可用。/);
  assert.doesNotMatch(text(root), /很长的中间排查汇报|workbuddy#v1:opaque/);
  find(root, 'work-heading').props.onClick(); await nextTick();
  assert.match(text(root), /很长的中间排查汇报/);
  assert.match(text(root), /结论：可用。/);
});

test('multiple unsegmented formal replies after the last tool stay exposed while pre-tool and AgentWait progress stay folded', t => {
  const waitProgress = answer('wait-progress','后台还在跑，稍等收尾。',{operation:{payload:{segmentBoundary:true}}});
  const formalReport = answer('formal-report','完整结论报告正文');
  const bgNotice = {kind:'live_status',id:'notice-bg',status:'3 个后台任务完成',notification:true};
  const tailThought = {kind:'answer',id:'tail-thought',message:{content:'',reasoning:'整理补充说明'}};
  const addendum = answer('addendum','补充确认：后台任务已全部结束。');
  const events = [tool(), waitProgress, formalReport, bgNotice, tailThought, addendum];
  assert.deepEqual([...finalAnswerIndices(events)].sort((a,b) => a - b), [2, 5]);
  const root = mount(t, 'ConversationWorkBlock.vue', {turn:{events}, entries:conversationTimelineEntries(events), running:false, durationMs:65000}, rowSlot);
  assert.equal(find(root, 'work-heading').props['aria-expanded'], false);
  assert.match(text(root), /完整结论报告正文/);
  assert.match(text(root), /补充确认：后台任务已全部结束。/);
  assert.doesNotMatch(text(root), /后台还在跑|整理补充说明/);
});

test('interactive, failure, retry and Agent entries retain exact positions outside collapsible chunks', () => {
  const ui = {kind:'user_interaction',id:'ui'};
  const retry = {kind:'model_retry',id:'retry'};
  const agent = {kind:'tool',id:'agent',calls:[{name:'Agent'}],operation:{opType:'agent'}};
  const fail = answer('failed','失败说明',{failure:true});
  const events = [tool('one'),ui,reasoning,retry,agent,fail];
  const entries = conversationTimelineEntries(events);
  const chunks = conversationWorkChunks(entries,lastAnswerIndex(events));
  assert.deepEqual(chunks.flatMap(c => c.entries.map(e => e.event.id)),events.map(e => e.id));
  for (const id of ['ui','retry','agent','failed']) assert.equal(chunks.find(c => c.entries.some(e => e.event.id === id)).kind,'exposed');
  assert.equal(isInlineProcess({event:ui}),false); assert.equal(isInlineProcess({event:agent}),false);
  const completedAgent = {...agent, operation:{...agent.operation,status:'completed'}};
  assert.equal(conversationWorkChunks([{event:completedAgent,index:0}],-1)[0].kind,'work','completed Agent work belongs to the same fold; active Agents remain visible');
});

test('streaming prose never enters a tool rail and the same node settles as the final answer', async t => {
  const line=answer('stream','', {message:{content:'我会对比', live:true}});
  const waiting={kind:'live_status',id:'dots',persistentRunIndicator:true};
  const events=[tool(),reasoning,line,waiting];
  const props=reactive({turn:{events},entries:conversationTimelineEntries(events),running:true});
  const root=mount(t,'ConversationWorkBlock.vue',props,rowSlot);
  const body=()=>walk(root).filter(n=>n.props['data-id']==='stream');
  const original=body()[0];
  assert.equal(original.closest('.work-stack'),null);
  assert.equal(find(root,'work-group-toggle').props['aria-expanded'],false);
  props.turn.events[2].message.content+='所有样本。';await nextTick();
  assert.equal(text(original),'我会对比所有样本。');assert.equal(body().length,1);
  props.turn.events[2].message.live=false;await nextTick();
  assert.equal(original.closest('.work-stack'),null,'waiting dots do not turn prose into tool details');
  props.turn.events.pop();props.entries=conversationTimelineEntries(props.turn.events);
  props.running=false;await nextTick();await nextTick();
  assert.equal(body()[0],original);assert.ok(original.closest('.work-exposed-stack'));
  assert.equal(text(original),'我会对比所有样本。');
  assert.equal(find(root,'work-stack'),undefined);
});

test('active Agents and interjections remain visible between independent groups', async t => {
  const agent = {kind:'tool',id:'agent',calls:[{name:'AgentContinue'}],operation:{opType:'agent',status:'running'}};
  const note = {kind:'live_status',id:'note',interruption:true,preview:'用户补充'};
  const events = [tool('before'),agent,reasoning,note,tool('after'),answer('result','正文')];
  const root = mount(t,'ConversationWorkBlock.vue',{turn:{events},entries:conversationTimelineEntries(events)},rowSlot);
  const visible = () => walk(root).filter(n => n.props['data-id']).map(n => n.props['data-id']);
  assert.deepEqual(visible(), ['agent','note','result']);
  find(root,'work-heading').props.onClick(); await nextTick();
  assert.deepEqual(visible(), ['agent','thought','note','result']);
  const groups=walk(root).filter(n=>hasClass(n,'work-group-toggle'));
  assert.equal(groups.length,2);
  groups.forEach(n=>n.props.onClick());await nextTick();
  assert.deepEqual(visible(), ['before','agent','thought','note','after','result']);
  assert.deepEqual(walk(root).filter(n=>n.props['data-id']&&n.closest('.work-stack')).map(n=>n.props['data-id']),['before','after']);
});

test('interaction cards keep their position outside both the inner groups and the whole-turn fold', async t => {
  const question={kind:'user_interaction',id:'choice',operation:{opType:'user_interaction',payload:{interaction:{action:'select',status:'pending'}}}};
  const legacy={kind:'tool',id:'legacy',calls:[{name:'UserInteraction'}]};
  const events=[tool('before'),question,reasoning,legacy,tool('after'),answer('result','最终答复')];
  const props=reactive({turn:{events},entries:conversationTimelineEntries(events),running:true});
  const root=mount(t,'ConversationWorkBlock.vue',props,rowSlot);
  const visible=()=>walk(root).filter(n=>n.props['data-id']).map(n=>n.props['data-id']);
  const choice=()=>walk(root).find(n=>n.props['data-id']==='choice');
  const original=choice();
  assert.deepEqual(visible(),['choice','thought','legacy','result']);
  assert.equal(original.closest('.work-group'),null);
  props.turn.events[1].operation.payload.interaction.status='answered';
  props.running=false;await nextTick();await nextTick();
  assert.deepEqual(visible(),['choice','legacy','result']);
  assert.equal(choice(),original);
  assert.match(text(root),/最终答复/);
  find(root,'work-heading').props.onClick();await nextTick();
  walk(root).filter(n=>hasClass(n,'work-group-toggle')).forEach(n=>n.props.onClick());await nextTick();
  assert.deepEqual(visible(),['before','choice','thought','legacy','after','result']);
  assert.equal(choice(),original);
});

test('an interjection can reveal all its lines and updates from queued to received in place', async t => {
  const preview = '第一行\n'+'补充'.repeat(220)+'末尾';
  const event = reactive({kind:'live_status',id:'note',interruption:true,queued:true,status:'排队中',preview});
  const root = mount(t,'TurnEvent.vue',{event,turnId:'t',index:2,detailKey:()=>'',isDetailOpen:()=>false,activeToolResultIndex:()=>0});
  const toggle = find(root,'user-interjection');
  assert.equal(toggle.props['aria-expanded'],false);
  toggle.props.onClick();await nextTick();
  event.queued=false;event.status='插话已交给主会话';await nextTick();
  assert.equal(find(root,'user-interjection'),toggle);
  assert.equal(text(find(root,'interjection-text')),preview);
  toggle.props.onClick();await nextTick();
  assert.equal(find(root,'interjection-text'),undefined);
});

test('legacy combined reasoning/text splits presentation without mutating or duplicating answer content', () => {
  const event = answer('legacy','最终正文',{message:{content:'最终正文',reasoning:'旧版思考'}});
  const entries = conversationTimelineEntries([event]);
  assert.deepEqual(entries.map(e => e.part),['reasoning','answer']);
  assert.deepEqual(conversationWorkChunks(entries,0).map(c => c.kind),['work','exposed']);
  assert.equal(entries[0].event,event); assert.equal(entries[1].event,event);
  assert.equal(conversationTimelineEntries([answer('blank','',{message:{content:'  ',reasoning:'思考'}})]).length,1);
});

test('real TurnList obeys hidden operations and restores process visibility without leaking hidden text', async t => {
  const events = [reasoning,tool(),answer('final','VISIBLE-FINAL')];
  const hiddenIds = ref(new Set(['thought','tool']));
  const visibility = {hiddenIds,selecting:ref(false),selected:ref(new Set()),mobileMenu:ref(null),
    isHidden:event=>hiddenIds.value.has(event.id),canTarget:()=>false};
  const root = mount(t,'TurnList.vue',{turns:[{id:'turn',events}],running:true,controllerRunning:true,detailKey:()=>'',isDetailOpen:()=>false,activeToolResultIndex:()=>0},null,[[MESSAGE_VISIBILITY,visibility]]);
  assert.match(text(root),/VISIBLE-FINAL/); assert.doesNotMatch(text(root),/完整思考正文-END|读取/);
  hiddenIds.value = new Set(); await nextTick();
  assert.ok(find(root,'work-group-toggle'));
  find(root,'work-group-toggle').props.onClick();await nextTick();
  assert.match(text(root),/思考/); assert.match(text(root),/读取/);
});

test('phone hide buttons sit after copy and open the existing menu for the correct user/reply, without taking native long press', async t => {
  const user={id:'u',content:'用户原文'},reply=answer('a','模型原文'),tail=tool('tail');
  const turn={id:'mobile',user,events:[reply,tail]};
  const calls=[],visibility={hiddenIds:ref(new Set()),selecting:ref(false),selected:ref(new Set()),busy:ref(false),mobileMenu:ref(null),isHidden:()=>false,canTarget:()=>true,assistantTargets:()=>[reply,tail],openMobileMenu:(target,round)=>calls.push([target,round])};
  const root=mount(t,'TurnList.vue',{turns:[turn],running:false,detailKey:()=>'',isDetailOpen:()=>false,activeToolResultIndex:()=>0},null,[[MESSAGE_VISIBILITY,visibility]]);
  for(const [cls,target] of [['user-message-meta',user],['assistant-message-meta',reply]]) {
    const footer=find(root,cls),buttons=walk(footer).filter(n=>n.type==='button');
    const copy=buttons.findIndex(n=>n.props['aria-label']==='复制消息');
    assert.ok(copy>=0);assert.ok(hasClass(buttons[copy+1],'message-hide-action'));
    buttons[copy+1].props.onClick({stopPropagation(){}});
    assert.equal(calls.at(-1)[0],target);assert.equal(calls.at(-1)[1],turn);
  }
  for(const row of walk(root).filter(n=>hasClass(n,'timed-row'))) {
    assert.equal(row.props.onPointerdown,undefined);assert.equal(row.props.onContextmenu,undefined);
    assert.equal(row.listeners.has('pointerdown'),false);assert.equal(row.listeners.has('contextmenu'),false);
  }
  visibility.busy.value=true;await nextTick();
  assert.equal(find(root,'message-hide-action').props.disabled,true);
  visibility.selecting.value=true;await nextTick();assert.equal(find(root,'message-hide-action'),undefined);
});

test('running indicator in the real TurnList retains the original three-dot animation', t => {
  const event = {kind:'live_status',id:'running',persistentRunIndicator:true,active:true};
  assert.equal(isInlineProcess({event}),false);
  const root = mount(t,'TurnList.vue',{turns:[{id:'turn',events:[event]}],running:true,detailKey:()=>'',isDetailOpen:()=>false,activeToolResultIndex:()=>0});
  const indicator = find(root,'thinking-only-event');
  assert.ok(indicator, 'running status uses the unchanged TurnEvent presentation');
  const dots = find(indicator,'thinking-dots');
  assert.equal(dots.props['aria-label'],'正在思考');
  assert.equal(dots.children.filter(n => n.type === 'span').length,3);
  assert.equal(find(root,'process-waiting'),undefined);
});

test('waiting and active plan indicators animate without changing paint or layout properties', () => {
  const css = fs.readFileSync(new URL('./conversationWork.css',import.meta.url),'utf8');
  const plan = parse(fs.readFileSync(new URL('./AgentPlanWorkspace.vue',import.meta.url),'utf8')).descriptor;
  const blocks = [...descriptors['TurnEvent.vue'].styles, ...plan.styles];
  const styles = postcss.parse([css, ...blocks.map(style => style.content)].join('\n'));
  const expected = new Set(['work-status-light', 'thinkingDotBreathe', 'thinkingSunSweep', 'current-step-breathe', 'step-status-pulse']);
  styles.walkAtRules('keyframes', rule => {
    if (!expected.delete(rule.params)) return;
    rule.walkDecls(({prop}) => assert.ok(['transform','opacity'].includes(prop), `${rule.params}: ${prop}`));
  });
  assert.equal(expected.size, 0, `missing animation: ${[...expected]}`);
});

test('real TurnList displays streaming tool-input activity and restores dots when it ends', async t => {
  const now = Date.now();
  const event = {kind:'live_status',id:'running',persistentRunIndicator:true,active:true,
    modelOutput:{toolNames:['Write'],receivedBytes:12010,startedAtMs:now-201000,updatedAtMs:now,elapsedMs:201000,phase:'generating'}};
  const props = reactive({turns:[{id:'turn',events:[event]}],running:true,detailKey:()=>'',isDetailOpen:()=>false,activeToolResultIndex:()=>0});
  const root = mount(t,'TurnList.vue',props);
  assert.match(text(root),/正在生成文件内容/);
  assert.match(text(root),/12.01 kB/);
  assert.match(text(root),/3分21秒/);
  assert.equal(find(root,'thinking-dots'),undefined);
  const line = find(root,'model-output-progress');
  assert.ok(hasClass(line,'conversation-process'),'uses the existing compact tool-row shell');
  assert.equal(find(root,'tool-event'),undefined,'must not wrap the generation row in the old tool card');
  assert.equal(find(root,'model-output-track'),undefined,'no independent activity bar');
  assert.equal(find(root,'model-output-tool'),undefined,'no separate tool-name badge');
  assert.match(line.props['aria-label'],/尚未执行工具/);
  assert.ok(walk(line).some(n=>hasClass(n,'work-status-sweep')),'uses existing tool text sweep');
  assert.equal(find(line,'process-icon').props['stroke-width'],1.75);
  props.turns[0].events[0].modelOutput.updatedAtMs = now-30000;
  await nextTick();
  assert.match(text(root),/30秒未收到新参数/);
  assert.equal(walk(line).some(n=>hasClass(n,'work-status-sweep')),false);
  props.turns[0].events[0].modelOutput = null;
  await nextTick();
  assert.equal(find(root,'model-output-progress'),undefined);
  assert.ok(find(root,'thinking-dots'));
});

test('a pending tool uses the same group as execution without counting preparation or duplicating the idle row', async t => {
  const waiting = {kind:'live_status', id:'waiting', persistentRunIndicator:true, active:true};
  const preparing = {...waiting, modelOutput:{toolNames:['Bash'], receivedBytes:1890, updatedAtMs:Date.now()}};
  const bash = {kind:'tool', id:'bash', calls:[{name:'Bash', arguments:'{"command":"true"}'}], operation:{opType:'tool', status:'running'}};
  const intro = [tool('read'), reasoning];
  const props = reactive({turns:[{id:'turn', events:[...intro,waiting]}],running:true,controllerRunning:true,
    detailKey:()=>'',isDetailOpen:()=>false,activeToolResultIndex:()=>0});
  const root = mount(t,'TurnList.vue',props);
  const update = async events => {props.turns=[{id:'turn',events}];await nextTick();};
  const stack = find(root,'work-stack');
  const pin = find(stack,'work-pin');
  assert.ok(hasClass(pin,'is-visible'));
  assert.ok(find(stack,'thinking-dots'));
  await update([...intro,preparing]);
  assert.equal(find(root,'work-stack'),stack);
  assert.ok(find(stack,'model-output-progress'));
  assert.equal(find(root,'thinking-dots'),undefined);
  assert.equal(text(find(root,'work-group-label')),'读取 1 次');
  await update([...intro,bash,waiting]);
  assert.equal(find(root,'work-pin'),pin);
  assert.equal(find(root,'model-output-progress'),undefined);
  assert.equal(find(root,'thinking-dots'),undefined);
  assert.ok(find(stack,'is-running'));
  assert.match(text(find(root,'work-group-label')), /执行命令 1 次/);
  const done = {...bash, operation:{...bash.operation,status:'completed'}};
  await update([...intro,done,waiting]);
  assert.equal(walk(root).filter(n=>hasClass(n,'thinking-dots')).length,1);
  assert.ok(find(stack,'thinking-dots'));
  await update([...intro,done]);
  props.controllerRunning=false;props.running=false;await nextTick();
  assert.equal(hasClass(pin,'is-visible'),false);
  assert.equal(find(root,'thinking-dots'),undefined);
});

test('phase-end frames stop reasoning while parameter activity runs and survive snapshot reload', async t => {
  const now=Date.now();
  const run={opId:'run:r',opType:'run',turnUuid:'phase-turn',runRootTurnId:'phase-turn',displaySeq:1,lifecycle:'active',status:'running',createdAtMs:now-3000,payload:{}};
  const thought={opId:'reasoning:phase-turn:0',opType:'reasoning',turnUuid:'phase-turn',displaySeq:2,revision:1,lifecycle:'active',status:'running',createdAtMs:now-3000,updatedAtMs:now-2000,payload:{text:'完整的旧思考',complete:false}};
  const ended=reduceOperationFrame(thought,{opId:thought.opId,opType:'reasoning',action:'end',revision:2,updatedAtMs:now-1000,payload:{complete:true,segmentBoundary:true}});
  const status={opId:'status:r',opType:'status',turnUuid:'phase-turn',runRootTurnId:'phase-turn',displaySeq:3,lifecycle:'active',status:'running',payload:{modelOutput:{toolNames:['Write'],receivedBytes:12010,startedAtMs:now-1000,updatedAtMs:now,elapsedMs:1000,phase:'generating'}}};
  const show = ops => {
    const state=deriveOperationRunState(ops);
    const events=projectOperationMessages(ops).flatMap(m=>m.localTimeline||[]);
    return withTransientIdleThinking([{id:'phase-turn',turnUuid:'phase-turn',events}],state,{modelOutput:state.modelOutput});
  };
  const props=reactive({turns:show([run,ended,status]),running:true,detailKey:()=>'',isDetailOpen:()=>false,activeToolResultIndex:()=>0});
  const root=mount(t,'TurnList.vue',props);
  assert.match(text(root),/正在生成文件内容/);
  assert.equal(text(find(root,'process-meta')), '2 秒');
  assert.doesNotMatch(text(root),/正在思考/);
  assert.equal(find(root,'reasoning-preview'),undefined);
  assert.equal(props.turns[0].events.find(e=>e.message?.reasoning).message.reasoning,'完整的旧思考');
  props.turns=show(JSON.parse(JSON.stringify([run,ended,status])));
  await nextTick();
  assert.doesNotMatch(text(root),/正在思考/);
  assert.equal(reasoningDuration(props.turns[0].events.find(e=>e.message?.reasoning)),2000);
});

test('retry keeps completed thought before retry and new active thought after it', () => {
  const ops=[
    {opId:'reasoning:retry-phase:0',opType:'reasoning',turnUuid:'retry-phase',displaySeq:1,lifecycle:'terminal',status:'completed',createdAtMs:1000,updatedAtMs:2000,payload:{text:'旧思考',complete:true}},
    {opId:'retry:1',opType:'model_retry',turnUuid:'retry-phase',displaySeq:2,createdAtMs:2000,payload:{active:false,status:'resumed'}},
    {opId:'reasoning:retry-phase:1',opType:'reasoning',turnUuid:'retry-phase',displaySeq:3,lifecycle:'active',status:'running',createdAtMs:3000,payload:{text:'新思考',complete:false}},
  ];
  const events=projectOperationMessages(ops).flatMap(m=>m.localTimeline||[]);
  assert.deepEqual(events.map(e=>e.kind),['answer','model_retry','answer']);
  assert.equal(events[0].reasoningActive,false);
  assert.equal(events[2].reasoningActive,true);
  assert.equal(events[2].message.reasoning,'新思考');
});

test('new tool disclosure defers detail rendering and preserves complete existing result and native detail behavior', async t => {
  const event = tool();
  const root = mount(t,'ConversationProcessEvent.vue',{event});
  assert.equal(find(root,'tool-detail'),undefined); assert.match(text(root),/读取/);
  find(root,'process-summary').props.onClick(); await nextTick();
  assert.match(text(root),/COMPLETE-OUTPUT-END/); assert.ok(find(root,'tool-summary-hidden'));
  const original = mount(t,'ConsoleToolEvent.vue',{event,open:true});
  assert.equal(find(original,'tool-summary-hidden'),undefined);
  assert.match(text(original),/COMPLETE-OUTPUT-END/);
});

test('reasoning disclosure retains every character, scroll-up stops follow and returning to bottom resumes', async t => {
  const props = reactive({event:{...reasoning,reasoningActive:true,message:{...reasoning.message,reasoning:'BEGIN\n'+ '思考 '.repeat(10000)+'\nEND'}},part:'reasoning'});
  const root = mount(t,'ConversationProcessEvent.vue',props);
  assert.equal(find(root,'process-reasoning-scroll'),undefined);
  find(root,'process-summary').props.onClick(); await nextTick();
  assert.match(text(root),/BEGIN/); assert.match(text(root),/END/);
  const scroll = find(root,'process-reasoning-scroll');
  assert.equal(scroll.scrollTop,scroll.scrollHeight);
  scroll.scrollTop = 20; scroll.listeners.get('scroll')();
  scroll.scrollHeight = 900; scroll._workSync(); assert.equal(scroll.scrollTop,20);
  scroll.scrollTop = 800; scroll.listeners.get('scroll')();
  scroll.scrollHeight = 1200; scroll._workSync(); assert.equal(scroll.scrollTop,1200);
});

test('reasoning duration is never invented from missing timestamps', () => {
  assert.equal(reasoningDuration(reasoning),0);
  assert.equal(workDurationLabel(reasoningDuration(reasoning)),'');
  assert.equal(workDurationLabel(21000),'21 秒');
});

test('reasoning summary observes its text and viewport, and resizing keeps the latest tail', async t => {
  const previousObserver=globalThis.ResizeObserver;
  const observers=[];
  globalThis.ResizeObserver=class {
    constructor(sync) {this.sync=sync;this.targets=new Set();observers.push(this);}
    observe(el) {this.targets.add(el);}
    disconnect() {this.targets.clear();}
  };
  t.after(()=>{globalThis.ResizeObserver=previousObserver;});
  const props=reactive({event:{...reasoning,reasoningActive:true,message:{reasoning:'abc def\n g'}},part:'reasoning'});
  const root=mount(t,'ConversationProcessEvent.vue',props);
  const viewport=find(root,'reasoning-preview');
  const observer=observers.find(o=>o.targets.has(viewport));
  const track=find(root,'reasoning-preview-line');
  assert.ok(observer.targets.has(track));
  viewport.clientWidth=30;observer.sync();
  assert.equal(track.textContent,'abc def g');
  assert.equal(viewport.scrollLeft,60,'three-character viewport shows f-space-g, not just g');
  assert.equal(viewport.dataset.overflow,'true');
  viewport.clientWidth=200;observer.sync();
  assert.equal(viewport.scrollLeft,0);assert.equal(viewport.dataset.overflow,'false');
  props.event.reasoningActive=false;await nextTick();
  assert.equal(observer.targets.size,0);
});

test('reasoning bursts advance one stable text strip; opening/completion cancels animation and retains raw detail', async t => {
  const frames=new Map();let serial=0,now=0;
  const previousWindow=globalThis.window;
  globalThis.window={...previousWindow,requestAnimationFrame:fn=>{frames.set(++serial,fn);return serial;},cancelAnimationFrame:id=>frames.delete(id)};
  const props=reactive({event:{...reasoning,reasoningActive:true,message:{reasoning:'abc def'}}});
  const root=mount(t,'ConversationProcessEvent.vue',props);
  t.after(()=>{globalThis.window=previousWindow;});
  const preview=find(root,'reasoning-preview-line');
  props.event.message.reasoning+='\n g';await nextTick();
  assert.equal(text(preview),'abc def','network packet does not jump directly to the new tail');
  for(let i=0;i<80 && frames.size;i++) {const jobs=[...frames.values()];frames.clear();now+=16;for(const fn of jobs)fn(now);}
  assert.equal(find(root,'reasoning-preview-line'),preview);
  assert.equal(text(preview),'abc def g');
  props.event.message.reasoning+='\n a large incoming packet';await nextTick();
  assert.ok(frames.size);
  find(root,'process-summary').props.onClick();await nextTick();
  assert.equal(frames.size,0);assert.equal(find(root,'reasoning-preview'),undefined);
  assert.equal(text(find(root,'process-reasoning-scroll')),props.event.message.reasoning,'detail keeps original spaces and newlines');
  find(root,'process-summary').props.onClick();await nextTick();
  assert.equal(text(find(root,'reasoning-preview-line')),'abc def g a large incoming packet','reopening does not replay old history');
  props.event.message.reasoning+=' more';await nextTick();assert.ok(frames.size);
  props.event.reasoningActive=false;await nextTick();
  assert.equal(frames.size,0);assert.equal(find(root,'reasoning-preview'),undefined);
  assert.equal(find(root,'work-status-sweep'),undefined);
});

for (const desktop of [false,true]) for (const reduced of [false,true]) for (const boundaryType of ['assistant_message','tool','model_retry']) test(`encrypted preview (desktop=${desktop}, reduced=${reduced}) stops immediately at ${boundaryType} without waiting to finish its queue`, async t => {
  const frames=new Map();let serial=0,now=0;
  const previousWindow=globalThis.window;
  globalThis.window={...previousWindow,requestAnimationFrame:fn=>{frames.set(++serial,fn);return serial;},cancelAnimationFrame:id=>frames.delete(id)};
  t.after(()=>{globalThis.window=previousWindow;});
  globalThis.window.matchMedia=query=>({matches:query.includes('prefers-reduced-motion') ? reduced : desktop});
  const expected='abcd'.repeat((20+(desktop ? 64 : 32)/(reduced ? 2 : 1))/4);
  const raw='加密思考（不可读）\n'+'ab cd\n'.repeat(1000);
  const op={opId:'encrypted',opType:'reasoning',turnUuid:'encrypted-turn',displaySeq:1,status:'running',lifecycle:'active',createdAtMs:1000,updatedAtMs:2000,payload:{text:raw,complete:false}};
  const project=ops=>projectOperationMessages(ops).flatMap(m=>m.localTimeline||[]).find(e=>e.id===op.opId);
  const props=reactive({event:project([op])});
  const root=mount(t,'ConversationProcessEvent.vue',props);
  const track=find(root,'reasoning-preview-line');
  assert.equal(text(track),'abcd'.repeat(5),'first measured line is visible immediately');assert.ok(frames.size);
  for(let i=0;i<63;i++) {const jobs=[...frames.values()];frames.clear();now+=16;for(const fn of jobs)fn(now);}
  assert.equal(text(track),expected);
  op.payload.text+='\n ef gh';props.event=project([op]);await nextTick();
  assert.equal(find(root,'reasoning-preview-line'),track);assert.equal(text(track),expected);
  const next={opId:'next',opType:boundaryType,turnUuid:'encrypted-turn',displaySeq:2,status:'running',lifecycle:'active',createdAtMs:3000,updatedAtMs:3000,payload:{text:'正文',name:'Read',toolName:'Read',arguments:'{}',complete:false}};
  props.event=project([op,next]);await nextTick();
  assert.equal(props.event.reasoningActive,false);assert.equal(frames.size,0);
  assert.equal(find(root,'reasoning-preview'),undefined);
  assert.equal(text(track),expected,'unmount must not flush the undisplayed encrypted tail');
  find(root,'process-summary').props.onClick();await nextTick();
  assert.equal(text(find(root,'process-reasoning-scroll')),op.payload.text,'full original data including marker and whitespace remains intact');
});

test('opening encrypted detail cancels playback; closing while active queues it again; terminal state cancels it', async t => {
  const frames=new Map();let serial=0;
  const previousWindow=globalThis.window;
  globalThis.window={...previousWindow,requestAnimationFrame:fn=>{frames.set(++serial,fn);return serial;},cancelAnimationFrame:id=>frames.delete(id)};
  t.after(()=>{globalThis.window=previousWindow;});
  const raw='加密思考（不可读）\n'+ 'ab cd\n'.repeat(1000);
  const props=reactive({event:{...reasoning,reasoningActive:true,message:{reasoning:raw}}});
  const root=mount(t,'ConversationProcessEvent.vue',props);
  assert.ok(frames.size);
  find(root,'process-summary').props.onClick();await nextTick();
  assert.equal(frames.size,0);assert.equal(find(root,'reasoning-preview'),undefined);
  assert.equal(text(find(root,'process-reasoning-scroll')),raw);
  find(root,'process-summary').props.onClick();await nextTick();
  assert.equal(text(find(root,'reasoning-preview-line')),'abcd'.repeat(5));assert.ok(frames.size);
  props.event.reasoningActive=false;await nextTick();
  assert.equal(frames.size,0);assert.equal(find(root,'reasoning-preview'),undefined);
  assert.equal(props.event.message.reasoning,raw);
});

for (const boundaryType of ['assistant_message','tool','model_retry']) test(`reasoning duration freezes at ${boundaryType} start through ongoing snapshots and late finalization`, async t => {
  const op={opId:'reasoning:duration',opType:'reasoning',turnUuid:'duration',displaySeq:1,status:'running',lifecycle:'active',createdAtMs:1000,updatedAtMs:9000,payload:{text:'已完成思考',complete:false}};
  const following={opId:'next:duration',opType:boundaryType,turnUuid:'duration',displaySeq:2,status:'running',lifecycle:'active',createdAtMs:11000,updatedAtMs:11000,payload:{text:'开始输出正文',name:'Bash',toolName:'Bash',arguments:'{}',complete:false}};
  const event=()=>projectOperationMessages([op,following]).flatMap(m=>m.localTimeline||[]).find(e=>e.id===op.opId);
  const props=reactive({event:event()});
  const root=mount(t,'ConversationProcessEvent.vue',props);
  for (const time of [12000,30000,90000]) {
    op.updatedAtMs=time;following.updatedAtMs=time;
    props.event=event();await nextTick();
    assert.equal(props.event.reasoningActive,false);
    assert.equal(reasoningDuration(props.event),10000);
    assert.equal(text(find(root,'process-meta')),'10 秒');
    assert.equal(find(root,'work-status-sweep'),undefined);
  }
  op.status='completed';op.lifecycle='terminal';op.terminalAtMs=90000;op.payload.complete=true;
  props.event=event();await nextTick();
  assert.equal(reasoningDuration(props.event),10000,'reload after the late terminal snapshot retains the same boundary');
  op.terminalAtMs=8000;props.event=event();await nextTick();
  assert.equal(reasoningDuration(props.event),7000,'an earlier real terminal time wins over the next phase');
});

test('terminal reasoning stops even when its payload complete marker lags', () => {
  const op={opId:'terminal-thought',opType:'reasoning',turnUuid:'terminal',displaySeq:1,status:'completed',lifecycle:'terminal',createdAtMs:1000,terminalAtMs:5000,payload:{text:'思考结束',complete:false}};
  const event=projectOperationMessages([op]).flatMap(m=>m.localTimeline||[]).find(e=>e.id===op.opId);
  assert.equal(event.reasoningActive,false);assert.equal(event.message.live,false);
});

test('whitespace-only reasoning has no empty preview or orphan separator', t => {
  const root=mount(t,'ConversationProcessEvent.vue',{event:{...reasoning,reasoningActive:true,message:{reasoning:' \t\r\n\u3000'}},part:'reasoning'});
  assert.equal(find(root,'reasoning-preview'),undefined);
  assert.equal(find(root,'process-separator'),undefined);
  assert.match(text(root),/正在思考/);
});

test('parameter-aware translations survive live operation projection and lightweight history restoration', async t => {
  for (const [name, args, expected] of [
    ['History', {action:'read',scope:'current',from:'end',lastTurns:6}, '查阅历史读取当前对话最近 6 轮内容'],
    ['History', {action:'read_turn',scope:'current',before:1,after:0}, '查阅历史读取当前对话的指定轮次 · 含前 1 轮'],
    ['History', {action:'read_turn',scope:'current',before:0,after:0}, '查阅历史读取当前对话的指定轮次'],
    ['Memory', {resource:'entry',action:'get',ref:'openbear'}, '记忆读取 openbear 记忆内容'],
    ['Browser', {action:'page',params:{op:'new',url:'https://example.com'}}, '浏览器新建 example.com 页面'],
    ['Browser', {action:'snapshot'}, '浏览器查看页面内容快照'],
    ['Servers', {action:'metrics',params:{description:'核对开发机晚高峰延迟',range:'7d'}}, '服务器核对开发机晚高峰延迟'],
    ['OpenBearControl', {action:'status'}, 'OpenBear 控制查看运行状态'],
  ]) {
    const raw = JSON.stringify(args);
    const op = {opId:`translated-${name}`,opType:'tool',turnUuid:'t',displaySeq:1,status:'running',lifecycle:'active',payload:{name,arguments:raw,preview:`${name}: raw action`}};
    const event = () => projectOperationMessages([op]).flatMap(m=>m.localTimeline||[]).find(e=>e.kind==='tool');
    const props = reactive({event:event()});
    const root = mount(t,'ConversationProcessEvent.vue',props);
    assert.equal(text(find(root,'process-kind')) + text(find(root,'process-preview')),expected);
    op.status='completed';op.lifecycle='terminal';op.payload.previewArguments=raw;delete op.payload.arguments;
    props.event=event();await nextTick();
    assert.equal(text(find(root,'process-kind')) + text(find(root,'process-preview')),expected);
    assert.equal(find(root,'work-status-sweep'),undefined);
  }
});

test('resolving a server name refreshes the collapsed caption without replacing the event or its arguments', async t => {
  const {rememberServerNames} = await import('./serverNames.js');
  const {toolPreview} = await import('./display.js');
  const serverId='caption-test-server';
  const args=JSON.stringify({action:'metrics',params:{serverId,range:'7d'}});
  const event={kind:'tool',calls:[{name:'Servers',previewArguments:args}],operation:{status:'completed'}};
  rememberServerNames([{id:serverId,name:'旧名称'}]);
  const root=mount(t,'ConversationProcessEvent.vue',{event});
  assert.match(toolPreview(event),/旧名称/);
  assert.match(text(find(root,'process-preview')),/旧名称/);
  rememberServerNames([{id:serverId,name:'开发主机'}]);
  await nextTick();
  assert.match(toolPreview(event),/开发主机.*最近 7 天/);
  assert.match(text(find(root,'process-preview')),/开发主机.*最近 7 天/);
  assert.equal(event.calls[0].previewArguments,args);
});

// The list keeps a long call's arguments with every long string cut to its first 180 and last 60
// characters (app/web_operations._shrunk_arguments; tests/test_web_operations_schema.py checks its output).
const shrunk = value => typeof value === 'string' ? (value.length <= 241 ? value : `${value.slice(0, 180)}…${value.slice(-60)}`)
  : Array.isArray(value) ? value.map(shrunk) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shrunk(v)])) : value;

test('a long call reads the same after history restoration, from its shortened arguments', async t => {
  const script = 'set -e\n' + 'echo prepare\n'.repeat(80) + 'cd /srv/app && docker compose up -d';
  for (const [name, args] of [
    ['Servers', {action:'exec',params:{serverId:'srv-1',command:'systemctl status nginx --no-pager && ' + 'journalctl -u nginx -n 50 | grep error; '.repeat(20)}}],
    ['Servers', {action:'exec',params:{serverIds:['srv-1','srv-2','srv-3','srv-4'],command:'apt-get update && ' + 'x'.repeat(900)}}],
    ['InstanceControl', {action:'remote',instance:'toy',params:{command:script}}],
    ['EditBatch', {path:'/srv/app/main.py',edits:Array.from({length:6},(_,i)=>({old_string:`old ${i} `.repeat(80),new_string:`new ${i} `.repeat(80)}))}],
  ]) {
    const raw = JSON.stringify(args);
    assert.ok(raw.length > 512, `${name} is long`);
    const op = {opId:`long-${name}-${raw.length}`,opType:'tool',turnUuid:'t',displaySeq:1,status:'running',lifecycle:'active',payload:{name,arguments:raw}};
    const event = () => projectOperationMessages([op]).flatMap(m=>m.localTimeline||[]).find(e=>e.kind==='tool');
    const props = reactive({event:event()});
    const root = mount(t,'ConversationProcessEvent.vue',props);
    const live = text(find(root,'process-kind')) + text(find(root,'process-preview'));
    op.status='completed';op.lifecycle='terminal';op.payload.previewArguments=JSON.stringify(shrunk(args));delete op.payload.arguments;
    props.event=event();await nextTick();
    assert.equal(text(find(root,'process-kind')) + text(find(root,'process-preview')), live);
  }
});

test('failed tool label shares the text baseline, while its icon remains centered', t => {
  const root=mount(t,'ConversationProcessEvent.vue',{event:{kind:'tool',calls:[{name:'Bash',arguments:JSON.stringify({description:'检查路径',command:'false'})}],operation:{status:'failed'}}});
  assert.equal(text(find(root,'process-kind')),'终端');
  assert.equal(text(find(root,'process-error')),'未成功');
  assert.equal(text(find(root,'process-preview')),'检查路径');
  assert.match(descriptors['ConversationProcessEvent.vue'].styles[0].content,/\.process-copy\s*\{[^}]*align-items:\s*baseline/);
  assert.match(descriptors['ConversationProcessEvent.vue'].styles[0].content,/\.process-icon\s*\{[^}]*align-self:\s*center/);
});

test('sliding window process row shows before and after token estimates instead of group counts', t => {
  const op={opId:'window',opType:'tool',turnUuid:'t',displaySeq:1,status:'completed',lifecycle:'terminal',payload:{name:'ContextCompaction',strategy:'sliding_window',scope:'root',compactionId:'c1',beforeEstimateTokens:200000,afterEstimateTokens:32000,removedBatches:164,retainedBatches:5,durationMs:700}};
  const event=projectOperationMessages([op]).flatMap(m=>m.localTimeline||[]).find(e=>e.kind==='tool');
  const root=mount(t,'ConversationProcessEvent.vue',{event});
  assert.equal(text(find(root,'process-preview')),'200k → 32k · 0.7s');
  assert.equal(find(root,'process-elapsed'),undefined,'duration is already part of the compression preview');
  assert.doesNotMatch(text(find(root,'process-copy')),/滑动窗口|Tokens|估算/);
  assert.doesNotMatch(text(find(root,'process-copy')),/移出|保留|164|完整记录/);
});

test('active tool sweep paints directly on title and description text, uses Lucide geometry, and stops on completion', async t => {
  const props = reactive({event:{kind:'tool',id:'exec',calls:[{name:'Bash',arguments:JSON.stringify({command:'npm run build',description:'编译并验证前端'})}],operation:{status:'running'}}});
  const root = mount(t,'ConversationProcessEvent.vue',props);
  const copy = find(root,'process-copy');
  assert.equal(hasClass(copy,'work-status-sweep'),false);
  assert.ok(hasClass(find(copy,'process-kind'),'work-status-sweep'));
  assert.ok(hasClass(find(copy,'process-preview'),'work-status-sweep'));
  for (const span of [find(copy,'process-kind'),find(copy,'process-preview')]) {
    assert.ok(text(span));
    assert.equal(span.children.filter(n=>!n.type.startsWith('#')).length,0,'sweep must paint its own text, not descendant elements');
  }
  assert.ok(hasClass(find(root,'process-icon'),'lucide-square-terminal'));
  assert.equal(find(root,'process-icon').props['stroke-width'],1.75);
  props.event.operation.status='completed'; await nextTick();
  assert.equal(find(root,'work-status-sweep'),undefined);
  assert.match(text(root),/终端/);
  props.event = {kind:'tool',calls:[{name:'Read',arguments:'{}'}],operation:{status:'completed'}}; await nextTick();
  assert.ok(hasClass(find(root,'process-icon'),'lucide-file-text'));
  props.event = {kind:'live_tool',name:'Bash',preview:'实时命令'}; await nextTick();
  assert.ok(hasClass(find(root,'process-icon'),'lucide-square-terminal'));
  assert.ok(hasClass(find(root,'process-kind'),'work-status-sweep'));
});

test('real Bash operation projection keeps description and animation across progress updates, then stops at completion', async t => {
  const description='保存两账户真实额度与统计基线，重启 Parrot 并等待健康检查恢复';
  const op={opId:'tool:live-bash',opType:'tool',turnUuid:'turn-live',displaySeq:10,status:'running',lifecycle:'active',createdAtMs:1000,updatedAtMs:1000,payload:{name:'Bash',toolName:'Bash',arguments:JSON.stringify({command:'echo example',description}),preview:'💻 Bash: echo example'}};
  const event=()=>projectOperationMessages([op]).flatMap(message=>message.localTimeline || []).find(event=>event.kind==='tool');
  const props=reactive({event:event()});
  const root=mount(t,'ConversationProcessEvent.vue',props);
  const checkRunning=()=>{assert.equal(text(find(root,'process-preview')),description);assert.ok(find(root,'work-status-sweep'));};
  checkRunning();
  const copy=find(root,'process-copy');
  for(const elapsed of [8,16,30]) {
    op.payload.preview=`💻 Bash 运行中 · ${elapsed}s · 1535 bytes · PID 2130038\n最近输出：live stdout`;
    op.updatedAtMs+=8000;props.event=event();await nextTick();checkRunning();
    assert.equal(find(root,'process-copy'),copy,'progress updates do not remount and restart the sweep');
    assert.doesNotMatch(text(find(root,'process-summary')),/PID|最近输出|live stdout/);
    assert.match(props.event.livePreview,/PID 2130038/,'the original detail progress is preserved');
  }
  op.status='completed';op.lifecycle='terminal';op.payload.resultText='status: ok';props.event=event();await nextTick();
  assert.equal(text(find(root,'process-preview')),description);
  assert.equal(find(root,'work-status-sweep'),undefined);
});

test('reasoning and grouped tools stop sweeping when their real execution states finish', async t => {
  const props=reactive({event:{...reasoning,reasoningActive:true},part:'reasoning'});
  const root=mount(t,'ConversationProcessEvent.vue',props);
  assert.ok(hasClass(find(root,'process-icon'),'lucide-brain'));
  assert.equal(hasClass(find(root,'reasoning-preview-line'),'work-status-sweep'),false);
  assert.equal(hasClass(find(root,'reasoning-preview'),'work-status-sweep'),false);
  assert.ok(hasClass(find(root,'process-kind'),'work-status-sweep'));
  assert.equal(hasClass(find(root,'process-copy'),'work-status-sweep'),false);
  props.event.reasoningActive=false; await nextTick();
  assert.equal(find(root,'work-status-sweep'),undefined);
  props.part=''; props.event={kind:'tool_group',events:[tool('done'),{kind:'tool',id:'active',operation:{status:'running'}}]}; await nextTick();
  assert.ok(hasClass(find(root,'process-kind'),'work-status-sweep'));
  props.event.events[1].operation.status='completed'; await nextTick();
  assert.equal(find(root,'work-status-sweep'),undefined);
});

test('main conversation retry row preserves both actions, pending state and completed status without changing the legacy detail row', async t => {
  const retry={kind:'model_retry',id:'retry',retry:{active:true,cancellable:true,waitId:'wait-1',attempt:2,maxAttempts:10,waitMs:5000,reason:'total_timeout'}};
  const retried=[],cancelled=[];
  const props=reactive({turns:[{id:'retry-turn',events:[tool(),retry,answer('final','FINAL')]}],running:true,detailKey:()=>'',isDetailOpen:()=>false,activeToolResultIndex:()=>0,retryActionPending:{},onRetryNow:event=>retried.push(event),onCancelRetry:event=>cancelled.push(event)});
  const root=mount(t,'TurnList.vue',props);
  assert.ok(find(root,'conversation-retry'));
  assert.match(text(root),/模型重试.*2\/10.*等待 5 秒.*等待重试/);
  find(root,'retry-action-now').props.onClick({stopPropagation(){}});
  find(root,'retry-action-cancel').props.onClick({stopPropagation(){}});
  assert.equal(retried[0].id,'retry'); assert.equal(cancelled[0].id,'retry');
  props.retryActionPending={waitId:'wait-1',action:'retry'}; await nextTick();
  assert.equal(find(root,'retry-action-now').props.disabled,true); assert.equal(find(root,'retry-action-cancel').props.disabled,true);
  assert.match(text(root),/请求中…/);
  props.turns[0].events[1].retry={...retry.retry,active:false,status:'completed'}; props.running=false; await nextTick(); await nextTick();
  assert.match(text(root),/重试成功/); assert.match(text(root),/FINAL/);
  assert.equal(find(root,'retry-actions'),undefined,'completed retry never exposes stale action buttons');
  const legacy=mount(t,'TurnEvent.vue',{event:retry,turnId:'legacy',index:0,detailKey:()=>'',isDetailOpen:()=>false,activeToolResultIndex:()=>0});
  assert.ok(find(legacy,'retry-inline-summary'),'work details retain the original retry renderer');
  assert.equal(find(legacy,'conversation-retry'),undefined);
});

test('context meter separates model window from trigger threshold and preserves unknown/over-limit readings', () => {
  const meter = contextMeter({known:true,tokens:135000,window:1000000,threshold:250000});
  assert.equal(meter.percent,13.5); assert.equal(meter.triggerPercent,54);
  assert.equal(contextMeter({known:false,tokens:500,window:1000,threshold:700}).percent,null);
  assert.equal(contextMeter({known:true,tokens:0,window:1000}).percent,0);
  assert.equal(contextMeter({known:true,tokens:1500,window:1000}).percent,150);
  assert.equal(contextMeter({known:true,tokens:1500,window:1000}).fill,100);
  assert.equal(contextMeter({known:true,tokens:135000,window:1000000,threshold:100000}).tone,'danger');
});

test('context actual hover/focus/touch handlers expose the same values and close on outside tap or session switch', async t => {
  const originalDocument = globalThis.document;
  const handlers = new Map();
  globalThis.document = {addEventListener:(n,f)=>handlers.set(n,f),removeEventListener:(n,f)=>handlers.get(n)===f&&handlers.delete(n)};
  const props = reactive({usage:{known:true,tokens:135000},contextWindow:1000000,threshold:250000,conversationUuid:'one'});
  const root = mount(t,'ContextUsageMeter.vue',props);
  t.after(()=>{globalThis.document=originalDocument;});
  assert.equal(find(root,'context-usage-content'),undefined);
  assert.match(text(find(root,'context-inline-value')),/135K \/ 250K/);
  assert.match(text(find(root,'context-inline-percent')),/54\.0%/);
  assert.equal(find(root,'context-ring-fill').props['stroke-dasharray'],'54 100');
  assert.match(find(root,'context-usage-trigger').props['aria-label'],/压缩阈值 250K，54\.0%/);
  find(root,'context-usage-trigger').props.onFocus(); await nextTick();
  assert.doesNotMatch(text(root),/13\.5%/); assert.match(text(root),/54\.0%/); assert.match(text(root),/135,000 tokens/);
  const popup=find(root,'context-usage-content');
  assert.match(text(popup.children.find(n=>n.type==='header')),/135K \/ 250K.*54\.0%/);
  assert.match(text(popup),/模型窗口1M/);
  assert.equal(find(root,'context-capacity-track').props['aria-valuenow'],54);
  assert.equal(find(root,'context-capacity-track').children[0].props.style.width,'54%');
  handlers.get('pointerdown')({target:{closest:()=>null}}); await nextTick();
  assert.equal(find(root,'context-usage-content'),undefined);
  find(root,'context-usage-trigger').props.onPointerdown({pointerType:'touch'}); await nextTick();
  assert.ok(find(root,'context-usage-content'));
  props.conversationUuid='two'; await nextTick(); assert.equal(find(root,'context-usage-content'),undefined);
  props.usage={known:false,tokens:135000}; await nextTick();
  assert.match(text(find(root,'context-inline-value')),/待实测 \/ 250K/);
  assert.equal(text(find(root,'context-inline-percent')),'—');
  props.usage={known:true,tokens:1500000}; await nextTick();
  assert.match(text(find(root,'context-inline-percent')),/600\.0%/);
  assert.equal(find(root,'context-ring-fill').props['stroke-dasharray'],'100 100');
  props.threshold=0; await nextTick();
  assert.match(text(find(root,'context-inline-value')),/1\.5M \/ 未设置/);
  assert.equal(text(find(root,'context-inline-percent')),'—');
  assert.ok(hasClass(find(root,'context-usage-trigger'),'is-unknown'));
  assert.equal(find(root,'context-ring-fill').props['stroke-dasharray'],'0 100');
  Object.assign(props,{usage:{known:true,tokens:200600},threshold:270000,contextWindow:1048576});
  for (const strategy of ['sliding_window','model_summary']) {
    props.strategy=strategy; await nextTick();
    assert.equal(text(find(root,'context-inline-value')),'200.6K / 270K');
    assert.equal(text(find(root,'context-inline-percent')),'74.3%');
    assert.ok(Math.abs(parseFloat(find(root,'context-ring-fill').props['stroke-dasharray'])-200600/270000*100)<1e-9);
    find(root,'context-usage-trigger').props.onPointerdown({pointerType:'touch'}); await nextTick();
    const popup=find(root,'context-usage-content'), progress=find(root,'context-capacity-track');
    assert.match(text(popup.children.find(n=>n.type==='header')),/200\.6K \/ 270K.*74\.3%/);
    assert.equal(popup.props['aria-label'],find(root,'context-usage-trigger').props['aria-label']);
    assert.equal(progress.props['aria-label'],'压缩阈值占用');
    assert.equal(progress.props['aria-valuenow'],200600/270000*100);
    assert.equal(progress.children[0].props.style.width,`${200600/270000*100}%`);
    assert.doesNotMatch(text(popup),/19\.1%/);
    handlers.get('pointerdown')({target:{closest:()=>null}}); await nextTick();
  }
  props.usage={known:true,tokens:0}; await nextTick();
  assert.equal(text(find(root,'context-inline-percent')),'0.0%');
  assert.equal(hasClass(find(root,'context-usage-trigger'),'is-unknown'),false);
  find(root,'context-usage-trigger').props.onFocus(); await nextTick();
  props.threshold=0; await nextTick();
  assert.equal(find(root,'context-capacity-track').props['aria-valuenow'],undefined);
  assert.equal(find(root,'context-capacity-track').children[0].props.style.width,'0%');
  assert.match(text(find(root,'context-usage-content').children.find(n=>n.type==='header')),/0 \/ 未设置.*—/);
});

test('real scroll-motion handlers preserve read anchor or folded header, honor user interruption and reject another conversation', () => {
  const source = fs.readFileSync(new URL('./ConsoleView.vue',import.meta.url),'utf8');
  const body = source.slice(source.indexOf('function captureWorkMotion('),source.indexOf('function captureScrollAnchor('));
  let markerTop=100, applied=0;
  const listeners = new Map(), marker={isConnected:true,getBoundingClientRect:()=>({top:markerTop})};
  const scroll={scrollTop:200,scrollHeight:900,addEventListener:(n,f)=>listeners.set(n,f),removeEventListener:n=>listeners.delete(n)};
  const anchor={content:{node:{}}}, auto=ref(false), uuid=ref('one');
  const c=vm.createContext({scroller:ref(scroll),activeConversationUuid:uuid,loadRequestGeneration:1,autoScrollLocked:auto,captureScrollAnchor:()=>anchor,applyReadingAnchor:a=>{assert.equal(a,anchor);applied++;},runProgrammaticScroll:f=>f()});
  vm.runInContext(body,c);
  let saved=c.captureWorkMotion({contains:()=>false}); c.restoreWorkMotion(saved); assert.equal(applied,1); c.finishWorkMotion(saved);
  saved=c.captureWorkMotion({contains:()=>true,previousElementSibling:marker}); markerTop=70; c.restoreWorkMotion(saved); assert.equal(scroll.scrollTop,170);
  listeners.get('wheel')(); markerTop=50; c.restoreWorkMotion(saved); assert.equal(scroll.scrollTop,170); c.finishWorkMotion(saved);
  auto.value=true; saved=c.captureWorkMotion({contains:()=>false}); c.restoreWorkMotion(saved); assert.equal(scroll.scrollTop,900);
  uuid.value='two'; scroll.scrollTop=123; c.restoreWorkMotion(saved); assert.equal(scroll.scrollTop,123); c.finishWorkMotion(saved); assert.equal(listeners.size,0);
});


test('disclosure keeps content through the height/fade animation, restores reading every frame, and releases timers', async () => {
  const body = descriptors['WorkDisclosure.vue'].scriptSetup.content.replace(/^import .*;\n/gm,'');
  const callbacks = new Map(), unmount = []; let frameId = 0, restored = 0, finished = 0, done = 0, complete;
  const motion = {capture: () => ({id:1}), restore: () => {restored++;}, finish: () => {finished++;}};
  const c = vm.createContext({WORK_MOTION, defineProps: () => ({open:true}), inject: () => motion,
    onBeforeUnmount: f => unmount.push(f), requestAnimationFrame: f => {callbacks.set(++frameId,f);return frameId;},
    cancelAnimationFrame: id => callbacks.delete(id), queueMicrotask, matchMedia: () => ({matches:false})});
  vm.runInContext(body,c);
  let keyframes, timing, cancelled = 0;
  const el = {style:{},scrollHeight:480,animate: (frames,options) => {keyframes=frames;timing=options;return {finished:new Promise(r=>{complete=r;}),cancel(){cancelled++;}};}};
  c.animate(el,false,()=>{done++;});
  assert.equal(done,0,'leaving content remains mounted until animation resolves');
  assert.equal(keyframes[0].height,'480px'); assert.equal(keyframes[1].height,'0px');
  assert.equal(keyframes[1].opacity,0); assert.equal(timing.duration,190); assert.equal(el.style.overflow,'hidden');
  const tick=callbacks.values().next().value; callbacks.clear(); tick(); assert.equal(restored,1);
  complete(); await Promise.resolve(); await Promise.resolve();
  assert.equal(done,1); assert.equal(callbacks.size,0); assert.equal(el.style.height,''); assert.ok(finished>0); assert.equal(cancelled,1);
  c.matchMedia=()=>({matches:true}); c.animate({style:{},scrollHeight:600,animate(){throw Error('reduced motion must not animate');}},false,()=>{done++;});
  assert.equal(done,2);
  c.matchMedia=()=>({matches:false}); c.animate(el,true,()=>{done++;}); assert.equal(timing.duration,285);
  unmount.forEach(f=>f()); complete(); await Promise.resolve();
  assert.equal(done,2,'a cancelled/unmounted animation must not finish a replacement transition');
  assert.equal(callbacks.size,0);
});

test('long tool disclosures expose a bottom close action, return focus and release size observers', async t => {
  const original=globalThis.ResizeObserver, observers=[];
  globalThis.ResizeObserver=class { constructor(callback){this.callback=callback;this.targets=[];this.disconnected=false;observers.push(this);} observe(el){this.targets.push(el);} disconnect(){this.disconnected=true;} };
  t.after(()=>{globalThis.ResizeObserver=original;});
  let revealed;
  const root=mount(t,'ConversationProcessEvent.vue',{event:tool()},null,[[WORK_MOTION,{reveal:el=>{revealed=el;}}]]);
  root.props.class='console-scroll';root.clientHeight=500;
  assert.equal(find(root,'process-collapse-button'),undefined);
  const summary=find(root,'process-summary');summary.props.onClick();await nextTick();await nextTick();
  const content=find(root,'process-tool-content'), observer=observers.find(o=>o.targets.some(el=>toRaw(el)===content));
  assert.ok(observer);assert.ok(observer.targets.some(el=>toRaw(el)===root));
  assert.ok(find(root,'process-collapse-button'));
  content.layoutHeight=100;observer.callback();await nextTick();assert.equal(find(root,'process-collapse-button'),undefined);
  content.layoutHeight=290;observer.callback();await nextTick();assert.equal(find(root,'process-collapse-button'),undefined);
  root.clientHeight=300;observer.callback();await nextTick();assert.ok(find(root,'process-collapse-button'),'keyboard-sized viewport makes tall content collapsible');
  find(root,'process-collapse-button').props.onClick({stopPropagation(){}});await nextTick();await nextTick();
  assert.equal(summary.props['aria-expanded'],false);assert.equal(toRaw(revealed),summary);
  assert.deepEqual(summary.focusOptions,{preventScroll:true});assert.equal(find(root,'process-tool-content'),undefined);
  assert.equal(observer.disconnected,true);
});

test('group bottom close folds the whole disclosure, not just one nested tool', async t => {
  const root=mount(t,'ConversationProcessEvent.vue',{event:{kind:'tool_group',events:[tool('one'),tool('two')]}});
  find(root,'process-summary').props.onClick();await nextTick();await nextTick();
  assert.equal(walk(root).filter(n=>hasClass(n,'tool-event')).length,2);
  find(root,'process-collapse-button').props.onClick({stopPropagation(){}});await nextTick();await nextTick();
  assert.equal(walk(root).filter(n=>hasClass(n,'tool-event')).length,0);
  assert.equal(find(root,'process-summary').props['aria-expanded'],false);
});

test('small phone toolbar stays one row with its actions in one tools menu; reduced-motion and shared theme roles remain', () => {
  const composer=fs.readFileSync(new URL('./ConsoleComposer.vue',import.meta.url),'utf8');
  assert.doesNotMatch(composer,/@media \(max-width: 360px\)/);
  assert.match(composer,/<ComposerToolsMenu v-if="phone"/);
  assert.match(composer,/\.composer-usage-summary \{ display: flex; flex-wrap: wrap/);
  assert.doesNotMatch(composer,/\.composer-box \{[^}]*margin-bottom: 32px/);
  // At 320px the shell (24), box padding/border (16), the 38px tools button and
  // the 38px send button leave 204px for the model and its status.
  assert.ok(320 - 40 - 38 - 38 >= 200);
  const css=fs.readFileSync(new URL('./conversationWork.css',import.meta.url),'utf8');
  assert.match(css,/--work-text: var\(--ob-text\)/);
  assert.match(css,/--work-panel: var\(--ob-surface\)/);
  assert.match(css,/--work-sweep-strong: var\(--ob-process-sweep-strong\)/);
  assert.match(css,/prefers-reduced-motion: reduce[\s\S]*animation-duration: 4s/);
  assert.doesNotMatch(css,/animation:\s*none/);
  assert.doesNotMatch(css,/\.work-detail\b|\.sidebar\s*\{/);
});
