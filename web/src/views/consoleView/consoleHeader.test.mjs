import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {parse} from '@vue/compiler-sfc';
import {compile, computed, createSSRApp, h, proxyRefs, reactive, ref} from 'vue';
import {renderToString} from 'vue/server-renderer';
import * as icons from '@lucide/vue';
import {ledgerTokenParts} from './ledgerUsage.js';

const read = path => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
const header = parse(read('./ConsoleHeader.vue')).descriptor;
const display = read('./display.js');
function between(source, start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}
const helpers = vm.createContext({});
vm.runInContext(between(display, 'export function fmtLiveElapsedMs(', 'export function fmtElapsedFromStart(').replaceAll('export ', ''), helpers);

function headerState(overrides = {}) {
  const props = reactive({title:'测试会话',titleIdentity:'chat',conversationPath:'OpenBear',running:false,runStartedAt:0,status:'就绪',tokensText:'128.4K',tokensDetail:'输入、输出及缓存明细',cachePercentText:'80.0%',durationMs:229000,costText:'$0.0832',...overrides});
  const script = header.scriptSetup.content.replace(/^import .*;\n/gm, '');
  const ctx = vm.createContext({computed,ref,watch(){},useAdminPhone:()=>ref(false),defineProps:()=>props,defineEmits:()=>()=>{},...helpers});
  vm.runInContext(script, ctx);
  return proxyRefs(vm.runInContext('({props,pathText,runStatusText,fmtElapsedClockMs,phone,titleOpen,titleTrigger,menuAvailable,closeTitleMenu})', ctx));
}
async function renderHeader(overrides) {
  const state = headerState(overrides), render = compile(header.template.content);
  state.$slots = {};
  const app = createSSRApp({render(){return render.call(this, state, []);}});
  app.component('ElTooltip', {inheritAttrs:false,render(){return this.$slots.default?.();}});
  for (const name of ['ElPopover','Pin','ChevronDown','ConversationTitleMenu','ConversationSheet']) app.component(name, {render(){return h('span');}});
  app.component('AnimatedConversationTitle', {props:['text'],render(){return h('span', this.text);}});
  app.directive('elapsed', {getSSRProps:()=>({})});
  return renderToString(app);
}

test('desktop header puts the current path before the animated title, with one live status and a usage entry instead of a second ledger', async () => {
  const html = await renderHeader({title:'长标题',conversationPath:'工程 / OpenBear'});
  assert.ok(html.indexOf('/工程/OpenBear') < html.indexOf('长标题'));
  assert.match(html, /class="header-separator"/);
  assert.match(html, /aria-label="运行状态：就绪，查看会话累计用量"/);
  assert.doesNotMatch(html, /总 Tokens|缓存命中|已压缩|总耗时|总花费|header-run-clock/);
  assert.match(header.template.content, /@click="emit\('open-usage'\)"/);
  assert.match(header.template.content, /<slot name="conversation-actions"\/>/);
});

test('title menu keeps the approved order and sends the shared action keys for the current row', async () => {
  const menu = parse(read('./ConversationTitleMenu.vue')).descriptor;
  const calls = [], row = {pinned:true, archived:true};
  const props = {menu:{row, disabled:(key,item,live)=>{assert.equal(item,row);assert.equal(live,true);return key==='duplicate';}},running:true};
  const ctx = vm.createContext({...icons,computed,ref,defineProps:()=>props,defineEmits:()=>((_,key)=>calls.push(key)),defineExpose(){}});
  vm.runInContext(menu.scriptSetup.content.replace(/^import .*;\n/gm, ''),ctx);
  const render=compile(menu.template.content), state=proxyRefs({...props,...vm.runInContext('({actions,emit})',ctx)});
  let tree;
  const html=await renderToString(createSSRApp({render(){tree=render.call(this,state,[]);return tree;}}));
  const buttons=nodes=>(nodes||[]).flatMap(node=>node?.type==='button'?[node]:Array.isArray(node?.children)?buttons(node.children):[]);
  const items=buttons([tree]);
  assert.deepEqual(html.replace(/<[^>]+>/g,' ').trim().split(/\s+/),['取消置顶','重命名','生成会话名称','复制会话','移动到…','在目录中定位','查看资源','会话属性','更新系统提示词…','取消归档','删除会话']);
  assert.equal(items[3].props.disabled,true);
  for (const button of items) if (!button.props.disabled) button.props.onClick();
  assert.deepEqual(calls,['pin','rename','generate-title','move','locate','view-resources','conversation-properties','refresh-prompt','archive','delete-conversation']);
});

test('completed turn snapshots and the live session ledger stay independent in the shared sheet', async () => {
  const source = read('./ConsoleView.vue');
  const dialog = between(source, '<ConversationSheet v-model="usageOpen"', '</ConversationSheet>');
  for (const label of ['总 Tokens','完整输入','输出','读取缓存','缓存命中率','已压缩','回复时间','耗时','费用']) assert.ok(dialog.includes(`<dt>${label}</dt>`));
  const render = compile(dialog.slice(dialog.indexOf('<dl'),dialog.indexOf('</dl>')+5));
  const ctx=vm.createContext({computed,turnUsage:ref(null),usageOpen:ref(false),totalTokenParts:ref({input:128000,output:400,cache:118272}),
    totalDurationMs:ref(229000),totalCostUsd:ref(0.0832),compactionCount:1});
  vm.runInContext(between(source,'function showUsage(', 'const resources =') + between(source,'const usageDetail =','const canSend =') +
    between(display,'export function fmtUsageCost(', 'export function fmtTps(').replaceAll('export ', '') +
    between(display,'export function cachePct(', 'export function tokenLine(').replaceAll('export ', ''),ctx);
  const html = async () => {
    const state=proxyRefs(vm.runInContext('({turnUsage,usageDetail,compactionCount,cachePct,fmtUsageDuration,fmtUsageCost})',ctx));
    return renderToString(createSSRApp({render(){return render.call(this,state,[]);}}));
  };
  ctx.showUsage();
  assert.equal(ctx.usageOpen.value,true);
  const session=await html();
  for(const value of ['128,400','128,000','400','118,272','92.4%','1 次','3 分 49 秒','$0.0832']) assert.ok(session.includes(`<dd>${value}</dd>`),value);
  ctx.showUsage({parts:{input:200,output:10,cache:0},durationMs:12002,costUsd:0.00132,timestamp:'2025-12-31 23:59:59'});
  ctx.totalTokenParts.value={input:0,output:400,cache:0};
  const turn=await html();
  for(const value of ['210','200','10','0.0%','12.002 秒','$0.00132','2025-12-31 23:59:59']) assert.ok(turn.includes(`<dd>${value}</dd>`),value);
  assert.doesNotMatch(turn,/已压缩|128,400/);
  ctx.showUsage();
  const updated=await html();
  assert.match(updated,/<dd>—<\/dd>/);assert.doesNotMatch(updated,/回复时间|128,400/);
});

test('running badge and current-run clock are separate from cumulative duration, idle retains status', async () => {
  const running = await renderHeader({running:true});
  assert.match(running,/header-status is-running/);
  assert.match(running,/class="header-run-clock"[^>]*>00:00/);
  assert.doesNotMatch(running,/总耗时|header-unit/);
  const idle = await renderHeader({status:'已停止'});
  assert.match(idle,/已停止/);
  assert.doesNotMatch(idle,/header-run-clock|header-status is-running/);
});

test('phone run line puts the run clock before the current phase under the title, and is absent while idle', async () => {
  const running = await renderHeader({running:true,status:'工具执行中'});
  const line = running.match(/<div class="header-mobile-run">([\s\S]*?)<\/div>/);
  assert.ok(line, 'the run line renders while running');
  assert.ok(running.indexOf('header-title-row') < running.indexOf('header-mobile-run'), 'the line sits below the title');
  assert.match(line[1], /<i aria-hidden="true"><\/i><span class="header-mobile-run-clock"[^>]*>00:00<\/span><span class="header-mobile-run-sep" aria-hidden="true">·<\/span><span class="header-mobile-run-status" role="status">工具执行中<\/span>/);
  assert.match(header.template.content, /class="header-mobile-run-clock"[^>]*v-elapsed="\{ startAt: props.runStartedAt, active: props.running, format: 'hours-clock', fallback: '00:00' \}"/, 'same start as the desktop clock');
  for (const status of ['就绪', '']) assert.match(await renderHeader({running:true,status}), /class="header-mobile-run-status" role="status">运行中</);
  assert.doesNotMatch(await renderHeader({status:'已停止'}), /header-mobile-run/);
});

test('path, duration and clock formatting covers nested directories, missing values and minute boundaries', () => {
  for (const [input, expected] of [['OpenBear','/OpenBear'],['项目 / OpenBear','/项目/OpenBear'],['/OpenBear','/OpenBear'],['临时会话','/临时会话'],['','—']]) {
    assert.equal(helpers.conversationPathText(input), expected);
  }
  for (const [ms, expected] of [[0,'00:00'],[42999,'00:42'],[60000,'01:00'],[3601000,'60:01']]) assert.equal(helpers.fmtElapsedClockMs(ms), expected);
  for (const [ms, expected] of [[0,'00:00'],[-5,'00:00'],[NaN,'00:00'],[83000,'01:23'],[3599999,'59:59'],[3600000,'1:00:00'],[3735000,'1:02:15'],[36061000,'10:01:01']]) assert.equal(helpers.fmtElapsedHoursClockMs(ms), expected);
  const parts = ms => JSON.parse(JSON.stringify(helpers.headerDurationParts(ms)));
  assert.deepEqual(parts(59999),[{value:'1',unit:'分'},{value:'0',unit:'秒'}]);
  assert.deepEqual(parts(0),[{value:'—',unit:''}]);
  assert.deepEqual(parts(42),[{value:'42',unit:'ms'}]);
});

test('shared elapsed directive uses header clock only when requested, updates and releases its ticker', () => {
  let now = 100000, tick, timers = 0, clears = 0;
  const ctx = vm.createContext({...helpers,Date:{now:()=>now},window:{setInterval:fn=>{tick=fn;timers++;return 1;},clearInterval:()=>{clears++;}}});
  vm.runInContext(read('./elapsedDirective.js').replace(/^import .*;\n/, '').replace('export const vElapsed', 'var vElapsed'),ctx);
  const writes = [];
  const clock = {get textContent() {return writes.at(-1);}, set textContent(value) {writes.push(value);}};
  const legacy = {}, hours = {}, unknown = {}, directive = ctx.vElapsed;
  directive.mounted(clock,{value:{startAt:58000,active:true,format:'clock'}});
  directive.mounted(legacy,{value:{startAt:58000,active:true}});
  directive.mounted(hours,{value:{startAt:58000,active:true,format:'hours-clock'}});
  directive.mounted(unknown,{value:{startAt:58000,active:true,format:'toString'}});
  assert.equal(clock.textContent,'00:42'); assert.equal(legacy.textContent,'42.0s'); assert.equal(hours.textContent,'00:42'); assert.equal(unknown.textContent,'42.0s'); assert.equal(timers,1);
  for (let i = 0; i < 3; i++) {now += 250; tick();}
  assert.deepEqual(writes,['00:42'], 'unchanged seconds leave the clock text node alone');
  assert.equal(legacy.textContent,'42.7s');
  now += 250; tick(); assert.deepEqual(writes,['00:42','00:43']);
  now += 17000; tick(); assert.equal(clock.textContent,'01:00'); assert.equal(legacy.textContent,'1m00s'); assert.equal(hours.textContent,'01:00');
  now += 3600000; tick(); assert.equal(clock.textContent,'61:00'); assert.equal(hours.textContent,'1:01:00');
  directive.beforeUnmount(hours); directive.beforeUnmount(unknown);
  directive.updated(clock,{value:{active:false,fallback:'00:00'}}); assert.equal(clock.textContent,'00:00');
  directive.beforeUnmount(legacy); assert.equal(clears,1);
  directive.beforeUnmount(clock); assert.equal(clears,1);
});

test('header path reads current conversation, follows cached rename/move and draft folder without requests', () => {
  const tree = read('../../components/ConversationTree.vue'), app = read('../../App.vue');
  const rootFolders = ref([{kind:'folder',folderId:'a',name:'OpenBear',path:'工程 / OpenBear'}]);
  const recentItems = ref([{kind:'conversation',conversationUuid:'chat',folderId:'a',path:'工程 / OpenBear'}]);
  const props = reactive({draftConversation:{conversationUuid:'local:new',folderId:'a'}});
  const ctx = vm.createContext({ref,computed,rootFolders,recentItems,activityItems:ref([]),branchState:reactive({}),allFolders:ref([]),props,
    defineExpose: value=>{ctx.exposed=value;},openRootMenu(){},showSearch(){},showProperties(){},revealDraft(){},revealFolder(){},forgetConversation(){}});
  vm.runInContext(between(tree,'function everyKnownNode()', 'function emitRows()') + between(tree,'function folderPath(', 'function invalidateBranch('), ctx);
  vm.runInContext(between(tree,'defineExpose({', 'const activityItems'),ctx);
  ctx.conversationTreeRef = ref(ctx.exposed); ctx.activeConversationUuid = ref('chat');
  vm.runInContext(between(app,'const activeConversationPath =', 'const activeConversationTitle ='),ctx);
  const path = () => vm.runInContext('activeConversationPath.value',ctx);
  assert.equal(path(),'工程 / OpenBear');
  recentItems.value[0].path = '重命名 / OpenBear'; assert.equal(path(),'重命名 / OpenBear');
  recentItems.value[0] = {...recentItems.value[0],folderId:'b',path:'移动目标'}; assert.equal(path(),'移动目标');
  ctx.activeConversationUuid.value = 'local:new'; assert.equal(path(),'工程 / OpenBear');
  rootFolders.value[0].path = '新工程 / OpenBear'; assert.equal(path(),'新工程 / OpenBear');
  props.draftConversation.folderId = ''; assert.equal(path(),'临时会话');
  ctx.activeConversationUuid.value = 'missing'; assert.equal(path(),'');
});

test('compact total includes full input plus output once, retaining input/cache breakdown in tooltip', () => {
  const source = read('./ConsoleView.vue');
  const ctx = vm.createContext({computed,ledgerTokenParts,sessionLedgerUsage:ref({input_tokens:100,output_tokens:20,cache_read_tokens:30,cache_write_tokens:5}),fmtTokens:vm.runInNewContext(between(display,'function trimCompactNumber(', 'export function fmtBytes(').replace('export ', '')+'\nfmtTokens'),tokenLine:parts=>`${parts.input}/${parts.output}/${parts.cache}`});
  vm.runInContext(between(source,'const totalTokenParts =', 'const totalDurationMs ='),ctx);
  assert.equal(vm.runInContext('totalTokensDisplay.value',ctx),'155');
  assert.match(vm.runInContext('totalTokensDetail.value',ctx),/155 Tokens.*\n135\/20\/30/);
  ctx.sessionLedgerUsage.value={input_tokens:7500,output_tokens:2882,cache_read_tokens:33216,cache_write_tokens:1000};
  assert.equal(vm.runInContext('totalTokensDisplay.value',ctx),'44.6K');
  assert.match(vm.runInContext('totalTokensDetail.value',ctx),/^44,598 Tokens/);
  ctx.sessionLedgerUsage.value={input_tokens:3899999,cache_read_tokens:231052906,cache_write_tokens:100001,output_tokens:597001};
  assert.equal(vm.runInContext('totalTokensDisplay.value',ctx),'235.65M');
  assert.match(vm.runInContext('totalTokensDetail.value',ctx),/^235,649,907 Tokens.*\n235052906\/597001\/231052906/);
});

test('only the summary compresses long session duration to hours:minutes:seconds', () => {
  const ctx = vm.createContext({...helpers,computed,totalDurationMs:ref(0)});
  vm.runInContext(between(read('./ConsoleView.vue'),'const totalDurationDisplay =','watch(activeConversationUuid,'),ctx);
  for (const [ms, expected] of [[0,'—'],[153,'153ms'],[44000,'44秒'],[962000,'16分2秒'],[3600000,'1:00:00'],[12164000,'3:22:44']]) {
    ctx.totalDurationMs.value=ms;
    assert.equal(vm.runInContext('totalDurationDisplay.value',ctx),expected);
  }
});

test('header retains full path and animated title in a keyboard-accessible current conversation trigger', async () => {
  const html = await renderHeader({title:'需要完整保留的长会话标题',titleMenu:{row:{conversationUuid:'chat'}},conversationPath:'工程 / OpenBear / 界面优化'});
  assert.match(html, /title="\/工程\/OpenBear\/界面优化" aria-label="所在目录 \/工程\/OpenBear\/界面优化"/);
  assert.match(html, /header-title-row flex min-w-0 items-center gap-2/);
  assert.match(html, /title="需要完整保留的长会话标题"/);
  assert.match(html, /<button[^>]*class="header-title-trigger" aria-label="需要完整保留的长会话标题，会话操作" aria-haspopup="dialog" aria-expanded="false"/);
  assert.match(header.template.content, /<AnimatedConversationTitle :text="props.title" :identity="props.titleIdentity"/);
  assert.match(await renderHeader({titleIdentity:''}), /class="header-title-trigger" disabled/);
  assert.match(header.template.content, /<slot name="mobile-actions"\/>/);
});
