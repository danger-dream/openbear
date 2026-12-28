import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import postcss from 'postcss';
import {parse, compileStyle} from '@vue/compiler-sfc';
import {baseParse} from '@vue/compiler-dom';
import {compile, createSSRApp, h, ref, nextTick, computed} from 'vue';
import {renderToString} from 'vue/server-renderer';

const paths=['../../App.vue','ConsoleHeader.vue','ConsoleView.vue','ConversationSheet.vue','ConsoleComposer.vue','TurnMinimap.vue','TaskMemoryDrawer.vue','MobileConversationTools.vue','TurnList.vue'];
const sources=Object.fromEntries(paths.map(path=>[path,fs.readFileSync(new URL(path,import.meta.url),'utf8')]));
const descriptors=Object.fromEntries(paths.map(path=>[path,parse(sources[path]).descriptor]));
const styles=Object.fromEntries(paths.map(path=>[path,postcss.parse(descriptors[path].styles.map(s=>s.content).join('\n'))]));
const phone={width:390,height:800,hover:'none',pointer:'coarse'},desktop={width:1440,height:900,hover:'hover',pointer:'fine'};
function matches(query,env){return query.split(',').some(part=>[...part.matchAll(/\(([^)]+)\)/g)].every(([,atom])=>{const[key,value]=atom.split(':').map(s=>s.trim());if(key==='max-width')return env.width<=parseFloat(value);if(key==='min-width')return env.width>=parseFloat(value);if(key==='max-height')return env.height<=parseFloat(value);return env[key]===value;}));}
// Parsed CSS boundaries and real component handlers, not browser screenshots.
function css(file,selector,env=phone){const out={};styles[file].walkRules(rule=>{if(!rule.selectors.includes(selector))return;for(let p=rule.parent;p;p=p.parent)if(p.type==='atrule'&&p.name==='media'&&!matches(p.params,env))return;rule.walkDecls(d=>{out[d.prop]=d.value;});});return out;}
const walk=nodes=>(nodes||[]).flatMap(n=>[n,...walk(Array.isArray(n.children)?n.children:[])]);
const nodes=file=>walk(baseParse(descriptors[file].template.content).children);
const hasClass=(n,name)=>n.props?.some(p=>p.name==='class'&&p.value?.content.split(/\s+/).includes(name));

test('phone header reserves its identity width for the title with no path or properties menu',()=>{
  const app='../../App.vue',header='ConsoleHeader.vue';
  assert.equal(css(app,'.app-shell.is-console .mobile-app-bar').display,'none');
  assert.equal(css(app,'.app-shell.is-console .app-main')['padding-top'],'0');
  assert.equal(css(app,'.mobile-app-bar').display,'flex','other app views retain navigation');
  assert.equal(css(header,'.console-header').height,'calc(52px + env(safe-area-inset-top, 0px))');
  for(const width of [320,360,390,430,760]){
    const env={...phone,width};
    assert.equal(css(header,'.header-title-stack',env).position,'relative');
    assert.equal(css(header,'.header-title-stack',env)['padding-right'],'12px','reserve the same tiny status space while idle and running');
    assert.equal(css(header,'.header-subtitle',env).display,'none');
    assert.equal(css(header,'.header-title-row',env).flex,'1');
    assert.equal(css(header,'.header-title-row',env).overflow,'hidden');
  }
  assert.equal(css(header,'.header-title-stack',desktop).display,'flex');
  assert.equal(css(header,'.header-title-stack',phone).display,'block');
  assert.equal(css(header,'.header-subtitle',desktop)['max-width'],'40%');
  assert.equal(css(header,'.header-title')['font-size'],'var(--ob-size-nav)');
  assert.equal(css(header,'.header-metrics').display,'none');
  assert.equal(css(header,'.header-mobile-actions').display,'flex');
  assert.equal(css(app,'.app-shell.is-console .mobile-sidebar-toggle').border,'0');
  const consoleNode=nodes(app).find(n=>n.tag==='ConsoleView');
  assert.match(consoleNode.loc.source,/#mobile-navigation/);assert.match(consoleNode.loc.source,/@click="toggleConversationList"/);
  assert.match(sources['ConsoleView.vue'],/<MobileConversationTools/);
  assert.match(sources[header],/<slot name="mobile-actions"\/>/);
});

test('phone portrait and touch landscape hide the bottom keyboard hints without hiding usage or changing desktop',()=>{
  for(const env of [320,360,390,430,760,844,932].map(width=>({...phone,width}))){
    assert.equal(css('ConsoleComposer.vue','.composer-hints',env).display,'none');
    if(env.width<=760)assert.equal(css('ConsoleComposer.vue','.composer-usage-summary',env).display,'flex');
  }
  assert.notEqual(css('ConsoleComposer.vue','.composer-hints',desktop).display,'none');
  const hint=nodes('ConsoleComposer.vue').find(n=>hasClass(n,'composer-hints'));
  assert.ok(hasClass(hint,'composer-hints'));assert.match(sources['ConsoleComposer.vue'], /<template #content>\s*<span v-if="desktopClient">Enter 发送 · Shift\+Enter 换行<\/span>\s*<span v-else class="composer-hints"/);assert.match(hint.loc.source,/Enter 发送 · Ctrl\/⌘\+Enter 也可发送/);
});

test('phone gives all width back to transcript, with no permanent number strip or floating tools',()=>{
  for(const width of [320,360,390,430,760]){
    const env={...phone,width};
    assert.equal(css('ConsoleView.vue','.console-controls',env).display,'none');
    assert.equal(css('ConsoleView.vue','.conversation-column',env).display,'flex');
    assert.equal(css('ConsoleView.vue','.conversation-column',env)['grid-template-columns'],undefined);
    assert.equal(css('TurnMinimap.vue','.turn-minimap',env).display,'none');
  }
  const controls=nodes('ConsoleView.vue').find(n=>hasClass(n,'console-controls'));
  assert.equal(walk(controls.children).filter(n=>n.tag==='TaskMemoryDrawer').length,1,'reuse one mounted memory owner');
  for(const event of ['open-memory','toggle-scroll-lock','scroll-to-turn'])assert.ok(sources['ConsoleView.vue'].includes(`@${event}=`));
});

test('phone places the jump above the composer without changing the transcript height',()=>{
  const file='ConsoleView.vue';
  for(const width of [320,390,760]){
    const env={...phone,width}, dock=css(file,'.scroll-controls',env), jump=css(file,'.scroll-controls .scroll-bottom-button',env);
    assert.equal(dock['align-self'],'center');
    assert.equal(dock.height,'0');
    assert.equal(dock.margin,'0');
    assert.equal(jump.position,'absolute');
    assert.equal(jump.bottom,'4px');
    assert.equal(css(file,'.console-page',env)['--console-float-control-size'],'44px');
    assert.equal(css(file,'.scroll-bottom-button',env).height,jump.width);
  }
  assert.deepEqual(css(file,'.scroll-controls .scroll-bottom-button',desktop),{});
  assert.equal(nodes(file).filter(n=>hasClass(n,'scroll-bottom-button')).length,1);
});

test('phone gives short user messages the full row to size naturally, and wraps long links inside the bubble',()=>{
  const row=css('TurnList.vue','.user-row',phone);
  const bubble=css('TurnList.vue','.message-user',phone);
  const group=css('TurnList.vue','.user-message-group',phone);
  assert.equal(css('TurnList.vue','.timed-row-user',phone)['align-items'],'flex-end');
  assert.equal(row.width,'100%','flex column must not shrink the user row to its footer width');
  assert.equal(group['max-width'],'94%','phone bubble retains the narrow leading inset');
  assert.equal(css('TurnList.vue','.user-message-group',desktop)['max-width'],'min(78%, 640px)','desktop width remains unchanged');
  assert.equal(bubble['min-width'],'0');
  assert.equal(bubble['max-width'],'100%');
  const markdown=parse(fs.readFileSync(new URL('./ConsoleMarkdown.vue',import.meta.url),'utf8')).descriptor;
  const compiled=compileStyle({source:markdown.styles[0].content,filename:'ConsoleMarkdown.vue',id:'data-v-markdown',scoped:true});
  assert.deepEqual(compiled.errors,[]);
  const rules=postcss.parse(compiled.code);
  let wrapping;
  rules.walkRules(rule=>{if(rule.selector==='.bear-md[data-v-markdown]')rule.walkDecls('overflow-wrap',decl=>{wrapping=decl.value;});});
  assert.equal(wrapping,'anywhere','long URLs have wrap opportunities even within a narrow phone bubble');
});

test('editor has primary vertical space and model is an unboxed secondary text entry',()=>{
  const f='ConsoleComposer.vue',link='.composer-toolbar button.run-config-chip';
  for(const width of [320,390,760]){
    const env={...phone,width};
    assert.equal(css(f,'.composer-toolbar',env)['flex-wrap'],'nowrap');
    assert.equal(css(f,link,env).border,'0');assert.equal(css(f,link,env).background,'transparent');
    assert.equal(css(f,link,env)['box-shadow'],'none');assert.equal(css(f,link,env).flex,'0 1 auto');
    assert.equal(css(f,link,env)['min-width'],'0','long model names shrink instead of pushing send off-screen');
    assert.equal(css(f,'.run-config-chip-model',env)['font-weight'],'500');
    assert.equal(css(f,'.run-config-chip-meta',env).display,'none','phone model entry must not repeat thinking/context metadata');
    assert.equal(css(f,'.composer-status .run-config-chip-strategy',env).display,'inline');
    assert.equal(css(f,'.composer-toolbar button.run-config-chip .chip-caret',env).display,'none','phone caret space goes to the model/status text');
    assert.equal(css(f,'.run-config-chip-status',env).display,'inline-flex','phone shows active thinking/Fast beside the model');
    assert.equal(css(f,'.run-config-chip-status',env)['font-size'],'11px');
    assert.equal(css(f,'.composer-status .run-config-chip-strategy',env)['font-size'],'11px','status matches the compression label size');
    assert.equal(css(f,'.composer-actions',env)['margin-left'],'-9px','move the whole action group and keep the first icon position');
    assert.equal(css(f,'.composer-actions .tool-btn',env).width,'38px','closer icon pitch keeps separate non-overlapping targets');
    assert.equal(css(f,'.composer-actions .tool-btn',env).transform,undefined,'icons are not translated independently of their controls');
    assert.equal(css(f,'.composer-actions .tool-btn:hover',env).background,'radial-gradient(circle at center, var(--ob-hover) 0 16px, transparent 16.5px)','phone feedback is a centered 32px circle inside the 44px target');
    assert.equal(css(f,':deep(.reference-editor-content)',env)['min-height'],'min(36px, calc(var(--mobile-viewport-height, 100dvh) * .22))');
    assert.equal(css(f,':deep(.reference-editor-content)',env)['font-size'],undefined);
    assert.equal(css(f,'.composer-clear:disabled',env).display,'none');
    assert.equal(css(f,'.tool-btn',env).height,'44px');
    assert.deepEqual([css(f,'.send-button',env).width,css(f,'.send-button',env).height],['44px','44px'],'keep the phone send target touch-sized');
  }
  assert.equal(css(f,'.composer-actions',desktop)['margin-left'],undefined,'desktop action geometry stays unchanged');
  assert.equal(css(f,'.composer-toolbar button.run-config-chip .chip-caret',desktop).display,undefined,'desktop menu caret stays visible');
  assert.equal(css(f,'.composer-actions .tool-btn',desktop).width,undefined);
  assert.deepEqual([css(f,'.send-button',desktop).width,css(f,'.send-button',desktop).height],['36px','36px'],'desktop send target');
  assert.equal(css(f,'.composer-toolbar',{...phone,width:360}).display,'flex','narrow phone keeps one toolbar row; its actions are in the tools menu');
  assert.equal(css(f,'.tool-btn:hover',desktop).background,'var(--ob-hover)','desktop feedback stays unchanged');
  assert.equal(css(f,'.composer-actions .tool-btn:hover',desktop).background,undefined);
  // The theme leakage that produced the outlined model pill has lower specificity
  // than this mobile scoped selector, independently of bundle load order.
  const compiled=compileStyle({source:descriptors[f].styles[0].content,filename:f,id:'data-v-composer',scoped:true}).code;
  assert.match(compiled,/\.composer-toolbar button\.run-config-chip\[data-v-composer\]/);
  assert.ok(css(f,link+':focus-visible').outline,'keyboard focus remains visible');
});

test('phone cumulative footer wraps in normal flow, retaining one context owner and all input actions',()=>{
  const file='ConsoleComposer.vue', all=nodes(file);
  const footer=all.find(n=>hasClass(n,'composer-usage-summary'));
  const box=all.find(n=>hasClass(n,'composer-box'));
  assert.equal(walk([footer]).filter(n=>n.tag==='ContextUsageMeter').length,1);
  assert.equal(walk([box]).filter(n=>n.tag==='ContextUsageMeter').length,0);
  assert.equal(all.filter(n=>n.tag==='ContextUsageMeter').length,1);
  for(const width of [320,360,390,430,760]){
    const env={...phone,width}, style=css(file,'.composer-usage-summary',env);
    assert.equal(style.display,'flex');
    assert.equal(style['flex-wrap'],'wrap');
    assert.equal(style.position,undefined);
    assert.equal(css(file,'.composer-box',env)['margin-bottom'],undefined);
    assert.equal(css(file,'.composer-total',env)['white-space'],'nowrap');
  }
  assert.equal(css(file,'.composer-usage-summary',desktop).display,'flex');
  assert.equal(css(file,'.usage-wide',phone).display,'none');
  assert.equal(css(file,'.usage-unit',phone).display,'none');
  assert.equal(css(file,'.composer-totals',phone).container,'totals / inline-size');
  const totals = all.find(n=>hasClass(n,'composer-totals'));
  assert.doesNotMatch(totals.loc.source,/<svg|ChartNoAxesCombined/);
  assert.equal(walk([totals]).filter(n=>hasClass(n,'composer-total')).length,7);
  const meter=fs.readFileSync(new URL('./ContextUsageMeter.vue',import.meta.url),'utf8');
  const trigger=walk(baseParse(parse(meter).descriptor.template.content).children).find(n=>hasClass(n,'context-usage-trigger'));
  assert.doesNotMatch(trigger.loc.source,/context-inline-strategy|滑窗压缩|摘要压缩/);
  assert.match(trigger.loc.source,/context-ring-fill/);
});

test('desktop breadcrumb and header tools coexist with the original model button and the turn rail',()=>{
  assert.deepEqual(css('../../App.vue','.app-shell.is-console .app-main',desktop),{});
  for(const s of ['.header-mobile-actions','.header-mobile-run'])assert.equal(css('ConsoleHeader.vue',s,desktop).display,'none');
  assert.equal(css('ConsoleHeader.vue','.header-mobile-navigation',desktop).display,'flex');
  assert.equal(css('ConsoleHeader.vue','.header-subtitle',desktop)['font-size'],'14px');
  assert.equal(css('ConsoleHeader.vue','.header-metrics',desktop).display,'flex');
  assert.equal(css('ConsoleHeader.vue','.console-header',desktop)['min-height'],'56px');
  assert.equal(css('ConsoleView.vue','.console-controls',desktop).display,'flex');
  assert.equal(css('ConsoleView.vue','.console-navigation',desktop).display,'contents');
  for(const s of ['.search-content-toggle','.hidden-content-toggle','.more-trigger']) assert.equal(css('ConsoleView.vue',s,desktop).position,'relative');
  assert.equal(css('TaskMemoryDrawer.vue','.task-memory-entry-wrap',desktop).position,'relative');
  assert.equal(css('TurnMinimap.vue','.turn-minimap',desktop).position,'fixed');
  assert.notEqual(css('ConsoleView.vue','.scroll-lock-toggle',desktop).position,'fixed','the lock belongs to the conversation, not the viewport');
  assert.equal(css('ConsoleView.vue','.scroll-controls .scroll-lock-toggle',phone).display,'none');
  assert.equal(css('ConsoleView.vue','.scroll-controls .scroll-lock-toggle',desktop).display,undefined);
  assert.equal(css('ConsoleComposer.vue','.composer-toolbar',desktop).display,'grid');
  assert.equal(css('ConsoleComposer.vue','.tool-btn',desktop).width,'2rem');
  assert.equal(css('ConsoleComposer.vue','.run-config-chip-meta',desktop).display,undefined,'desktop metadata remains unchanged');
  assert.equal(css('ConsoleComposer.vue','.run-config-chip-status',desktop).display,'none','desktop keeps the existing inline metadata');
  assert.deepEqual(css('ConsoleComposer.vue','.composer-toolbar button.run-config-chip',desktop),{});
  assert.deepEqual(css('ConsoleComposer.vue',':deep(.reference-editor-content)',desktop),{});
});

test('message hover timestamps stay hidden on phones and touch-only landscape screens',()=>{
  const file='TurnList.vue';
  const environments=[
    ...[320,390,760,844,1024,1440].map(width=>({...phone,width})),
    {...desktop,width:760},
  ];
  for(const env of environments){
    assert.equal(css(file,'.time-float',env).display,'none',`resting time badge at ${env.width}px`);
    assert.equal(css(file,'.timed-row:hover > .time-float',env).display,'none',`sticky touch hover at ${env.width}px`);
    for(const selector of ['.user-message-meta','.assistant-message-meta'])
      assert.equal(css(file,selector,env).display,selector==='.assistant-message-meta' && env.width<=760 ? 'grid' : 'flex','persistent message metadata and actions remain available in the compact phone footer');
  }
});

test('message hover timestamps keep desktop hover and compact-window behavior',()=>{
  for(const width of [761,900,1120,1440]){
    const env={...desktop,width};
    const resting=css('TurnList.vue','.time-float',env);
    const hovered=css('TurnList.vue','.timed-row:hover > .time-float',env);
    assert.equal(resting.opacity,'0');
    assert.equal(hovered.opacity,'1');
    assert.equal(hovered.display||resting.display,'inline-flex');
    assert.equal(resting.position,width<=1120?'static':'absolute');
  }
  const compiled=compileStyle({source:descriptors['TurnList.vue'].styles[0].content,filename:'TurnList.vue',id:'data-v-turn-list',scoped:true});
  assert.deepEqual(compiled.errors,[]);
  assert.match(compiled.code,/\.timed-row:hover > \.time-float\[data-v-turn-list\]/);
});

// Exercise the production formatters without importing the unrelated .vue icons in display.js.
const displaySource=fs.readFileSync(new URL('./display.js',import.meta.url),'utf8');
const formatterContext=vm.createContext({});
for(const name of ['trimCompactNumber','fmtTokens','cachePct','tokenLine','conversationPathText','fmtUsageCost','fmtUsageDuration']){
  const source=displaySource.match(new RegExp(`(?:export )?function ${name}\\([^]*?^}`, 'm'))?.[0];
  assert.ok(source,`production formatter ${name}`);
  vm.runInContext(source.replace(/^export /,''),formatterContext);
}
const {fmtTokens,cachePct,tokenLine,conversationPathText}=vm.runInContext('({fmtTokens,cachePct,tokenLine,conversationPathText})',formatterContext);

function mobileRuntime(summary = null){
  const calls=[],mounted=[],unmounted=[],watchers=[];
  const props={conversationUuid:'A',conversationPath:'工程 / OpenBear',running:false,turns:[{id:'1',user:{content:'first'}},{id:'2',user:{content:'second'}}],activeTurnIndex:1,autoScrollLocked:true,tokensText:'1.26M'};
  const media={matches:true,addEventListener(){},removeEventListener(){}};
  const context=vm.createContext({ref,computed,nextTick,useWorkItems:()=>summary ? {summary:()=>summary} : null,fmtTokens,cachePct,conversationPathText,useMessageVisibility:()=>({userContent:turn=>turn?.user?.content||''}),defineExpose:v=>{context.exposed=v;},defineProps:()=>props,defineEmits:()=>((...args)=>calls.push(args)),onMounted:fn=>mounted.push(fn),onBeforeUnmount:fn=>unmounted.push(fn),watch:(getter,fn)=>watchers.push(fn),window:{matchMedia:()=>media},shortText:(s,max)=>s.slice(0,max)});
  vm.runInContext(descriptors['MobileConversationTools.vue'].scriptSetup.content.replace(/^import .*;\n/gm,''),context);
  mounted.forEach(fn=>fn());
  return{context,props,media,calls,watchers,unmounted};
}
async function renderTools(runtime){
  const bindings=vm.runInContext('({props,workItemsSummary:workItemsSummary.value,fmtTokens,cachePct,conversationPathText,phone:phone.value,menuOpen:menuOpen.value,navigationOpen:navigationOpen.value,navigationList:null,menuClosed,chooseAction,openNavigation,chooseTurn,revealCurrentTurn,turnLabel,emit})',runtime.context);
  const slots=[],compiled=compile(descriptors['MobileConversationTools.vue'].template.content);let tree;
  const app=createSSRApp({render(){tree=compiled.call(this,bindings,[]);return tree;}});
  app.component('ElPopover',{inheritAttrs:false,props:['visible'],render(){const children=[...(this.$slots.reference?.()||[]),...(this.visible?(this.$slots.default?.()||[]):[])];slots.push(...children);return children;}});
  app.component('ConversationSheet',{inheritAttrs:false,props:['modelValue'],emits:['opened'],render(){const children=this.modelValue?(this.$slots.default?.()||[]):[];slots.push(...children);return children;}});
  for(const name of ['ChatLineRound','CollectionTag','DataAnalysis','EditPen','Layers','Lock','Money','MoreFilled','Timer','Unlock','Hide','Search','ListChecks','ListOrdered','Files','LayoutGrid','StickyNote'])app.component(name,{render:()=>h('svg')});
  const html=await renderToString(app);return{html,nodes:walk([tree,...slots])};
}

test('mobile summary uses the same desktop total parts and formatters, with no new fetch or timer',()=>{
  const all=nodes('ConsoleView.vue'),header=all.find(n=>n.tag==='ConsoleHeader'),tools=all.find(n=>n.tag==='MobileConversationTools'),composer=all.find(n=>n.tag==='ConsoleComposer');
  const binding=(node,name)=>node.props.find(p=>p.name==='bind'&&p.arg?.content===name)?.exp?.content;
  assert.equal(binding(header,'tokens-text'),undefined);
  assert.equal(binding(composer,'token-parts'),'totalTokenParts');
  assert.equal(binding(tools,'tokens-text'),'totalTokensDisplay');
  assert.equal(binding(tools,'conversation-path'),'props.conversationPath');
  assert.equal(binding(tools,'running'),'running');
  assert.equal(binding(composer,'tokens-detail'),'totalTokensDetail');
  assert.equal(binding(header,'cache-percent-text'),undefined);
  assert.equal(cachePct(30,135),'22.2%','cache is read hits / full prompt, not output or cache writes');
  assert.equal(cachePct(0,0),'—');
  assert.equal(cachePct(0,100),'0.0%');
  assert.match(sources['ConsoleView.vue'],/const totalTokens = computed\(\(\) => totalTokenParts.value.input \+ totalTokenParts.value.output\)/);
  assert.match(tools.loc.source, /@open-usage="showUsage"/);
  assert.equal(binding(composer,'duration-label'),undefined,'only one compact duration reaches the summary');
  assert.match(sources['ConsoleView.vue'],/headerDurationParts\(totalDurationMs.value\)/);
  assert.equal(binding(composer,'tokens-text'),'totalTokensDisplay');
  assert.equal(binding(composer,'cache-percent-text'),'cachePct(totalTokenParts.cache, totalTokenParts.input)');
  assert.equal(binding(composer,'duration-text'),'totalDurationDisplay');
  assert.match(sources['ConsoleView.vue'],/fmtElapsedHoursClockMs\(totalDurationMs.value\)/);
  assert.equal(binding(header,'cost-text'),undefined);
  assert.equal(binding(composer,'cost-text'),'totalCostDisplay');
  assert.doesNotMatch(descriptors['MobileConversationTools.vue'].scriptSetup.content,/\bApi\b|fetch\(|setInterval\(/);
  assert.equal(css('ConsoleView.vue','.session-usage-detail dd')['font-variant-numeric'],'tabular-nums');
  assert.equal(css('ConsoleView.vue','.session-usage-detail dd')['overflow-wrap'],'anywhere');
  assert.equal(css('ConversationSheet.vue','.conversation-sheet > .el-drawer__body')['overflow-y'],'auto');
  assert.match(css('ConversationSheet.vue','.conversation-sheet.el-drawer.btt')['max-height'],/mobile-viewport-height/);
});

test('More and the bottom total open the same sheet without a second ledger card',async()=>{
  const r=mobileRuntime();let view=await renderTools(r);
  assert.doesNotMatch(view.html,/会话累计用量|1.26M/);
  vm.runInContext('menuOpen.value=true',r.context);view=await renderTools(r);
  for(const text of ['会话累计用量','1.26M Tokens','会话资源','隐藏内容'])assert.ok(view.html.includes(text),text);
  assert.doesNotMatch(view.html,/工作详情|mobile-summary-metrics/);
  r.props.tokensText='2.52M';view=await renderTools(r);
  assert.doesNotMatch(view.html,/1.26M/);
  const item=view.nodes.find(n=>n.type==='button'&&n.children?.some(c=>c.children==='会话累计用量'));
  assert.ok(item.children.some(n=>n.children==='2.52M Tokens'));
  await item.props.onClick();
  assert.deepEqual(r.calls,[['open-usage']]);
  assert.equal(vm.runInContext('menuOpen.value',r.context),false);
});

test('full conversation path and running text stay available in More without taking header width',async()=>{
  const r=mobileRuntime();
  assert.doesNotMatch((await renderTools(r)).html,/所在目录|工程/);
  vm.runInContext('menuOpen.value=true',r.context);
  let view=await renderTools(r);
  assert.match(view.html,/所在目录/);assert.match(view.html,/\/工程\/OpenBear/);
  assert.doesNotMatch(view.html,/mobile-location-running/);
  Object.assign(r.props,{conversationPath:'项目 / 很长的目录名称 / 移动后的位置',running:true});
  view=await renderTools(r);
  assert.match(view.html,/\/项目\/很长的目录名称\/移动后的位置/);
  assert.match(view.html,/mobile-location-running[^>]*>运行中/);
  assert.doesNotMatch(view.html,/\/工程\/OpenBear/);
  r.props.conversationPath='';
  assert.match((await renderTools(r)).html,/<p>—<\/p>/);
  assert.equal(css('MobileConversationTools.vue','.mobile-conversation-location p')['overflow-wrap'],'anywhere');
  assert.equal(css('ConsoleHeader.vue','.header-title-stack',desktop)['padding-right'],undefined);
  assert.deepEqual(r.calls,[]);
});

test('the shared usage sheet never abbreviates precise input, output, read hits or cost',async()=>{
  const sheet=nodes('ConsoleView.vue').find(n=>n.tag==='ConversationSheet');
  assert.ok(sheet);
  const metrics=walk(sheet.children).find(n=>n.tag==='dl'&&hasClass(n,'session-usage-detail'));
  const render=compile(metrics.loc.source);
  for (const [parts,expected] of [
    [{input:618170000,output:2640000,cache:593500000},['620,810,000','618,170,000','2,640,000','593,500,000','96.0%']],
    [{input:1000000,output:1000,cache:1000000},['1,001,000','1,000,000','1,000','1,000,000','100.0%']],
    [{input:0,output:0,cache:0},['0','0','0','0','—']],
  ]) {
    const state={usageDetail:{parts,durationMs:757120,costUsd:3.4567},turnUsage:null,compactionCount:3,cachePct,
      ...vm.runInContext('({fmtUsageDuration,fmtUsageCost})',formatterContext)};
    const html=await renderToString(createSSRApp({render(){return render.call(this,state,[]);}}));
    assert.deepEqual([...html.matchAll(/<dd>(.*?)<\/dd>/g)].map(m=>m[1]),[...expected,'3 次','12 分 37.12 秒','$3.4567']);
  }
});

test('multi-turn phones retain one-tap navigation and an attention cue even when the task shortcut folds',async()=>{
  const r=mobileRuntime({total:4,done:1,attention:2});
  r.props.notesEnabled=true;
  let view=await renderTools(r);
  assert.match(view.html,/更多会话操作，2 项任务等你定/);
  assert.match(view.html,/mobile-more-dot menu-attention/);
  const nav=view.nodes.find(n=>n.props?.['aria-label']==='对话导航');
  nav.props.onClick();view=await renderTools(r);
  assert.match(view.html,/选择对话轮次/);
  assert.equal(vm.runInContext('menuOpen.value',r.context),false);
  assert.equal(css('MobileConversationTools.vue','.menu-attention',{...phone,width:320}).display,'block');
  assert.equal(css('MobileConversationTools.vue','.mobile-more-button',{...phone,width:320}).width,'44px');
  vm.runInContext('navigationOpen.value=false;menuOpen.value=true',r.context);
  view=await renderTools(r);
  assert.match(view.html,/mobile-attention[^>]*>2 项等你定/);
  const note=view.nodes.find(n=>n.type==='button'&&n.children?.some(c=>c.children==='便签'));
  await note.props.onClick();assert.deepEqual(r.calls,[['open-notes']]);
});

test('phone run line sits under the title inside the title stack, never beside it, and truncates only the phase',async()=>{
  const stack=nodes('ConsoleHeader.vue').find(n=>hasClass(n,'header-title-stack'));
  const transition=stack.children.find(n=>n.tag==='Transition');
  assert.equal(transition.props.find(p=>p.name==='name').value.content,'header-mobile-run');
  assert.ok(stack.children.indexOf(transition)>stack.children.findIndex(n=>hasClass(n,'header-title-row')),'below the title row, not competing for its width');
  const line=transition.children.find(n=>hasClass(n,'header-mobile-run'));
  assert.equal(line.props.find(p=>p.name==='if').exp.content,'props.running');
  assert.deepEqual(line.children.filter(n=>n.type===1).map(n=>n.tag==='i'?'i':n.props.find(p=>p.name==='class').value.content),['i','header-mobile-run-clock','header-mobile-run-sep','header-mobile-run-status']);
  for(const width of [320,390,760]){
    const env={...phone,width},row=css('ConsoleHeader.vue','.header-mobile-run',env);
    assert.equal(row.display,'flex');assert.equal(row['white-space'],'nowrap');assert.equal(row['line-height'],'15px');assert.equal(row.position,undefined);
    assert.equal(css('ConsoleHeader.vue','.header-mobile-run-clock',env).flex,'none');
    assert.equal(css('ConsoleHeader.vue','.header-mobile-run-clock',env).color,'var(--ob-success)');
    const status=css('ConsoleHeader.vue','.header-mobile-run-status',env);
    assert.equal(status['min-width'],'0');assert.equal(status['text-overflow'],'ellipsis');
    assert.equal(css('ConsoleHeader.vue','.header-mobile-run-enter-from',env)['max-height'],'0');
  }
  assert.equal(css('ConsoleHeader.vue','.header-mobile-run',desktop).display,'none');
  assert.equal(css('ConsoleHeader.vue','.header-mobile-run-enter-active',desktop).transition,undefined,'desktop never animates a hidden line');
  assert.equal(css('ConsoleHeader.vue','html.dark .header-mobile-run').color,undefined, 'the same semantic role follows the root theme instead of a local override');
});

test('More retains memory/follow actions and exposes titled turn navigation only on demand',async()=>{
  const r=mobileRuntime();
  let view=await renderTools(r);assert.match(view.html,/更多会话操作/);assert.doesNotMatch(view.html,/first|second/);
  vm.runInContext('menuOpen.value=true',r.context);view=await renderTools(r);
  const buttons=view.nodes.filter(n=>n.type==='button');
  assert.equal(buttons.length,12);
  assert.equal(buttons[0].props['aria-label'],'对话导航');
  assert.equal(buttons[1].props['aria-label'],'任务');
  buttons[1].props.onClick(); assert.deepEqual(r.calls.pop(),['open-work-items']);
  assert.equal(buttons[2].props['aria-label'],'搜索此会话');
  buttons[2].props.onClick(); assert.deepEqual(r.calls.at(-1),['open-search']);
  r.calls.pop();
  for(const event of ['open-work-items','open-resources','open-hidden','open-memory','open-context','toggle-scroll-lock']){
    await vm.runInContext(`chooseAction('${event}')`,r.context);
    assert.equal(vm.runInContext('menuOpen.value',r.context),false);
  }
  assert.deepEqual(r.calls,[['open-work-items'],['open-resources'],['open-hidden'],['open-memory'],['open-context'],['toggle-scroll-lock']]);
  vm.runInContext('openNavigation()',r.context);view=await renderTools(r);
  const rows=view.nodes.filter(n=>n.type==='button'&&n.props.class==='mobile-turn-row');
  assert.equal(rows.length,2);assert.equal(rows[1].props['aria-current'],'true');assert.match(view.html,/first/);assert.match(view.html,/second/);
  rows[0].props.onClick();assert.deepEqual(r.calls.at(-1),['scroll-to-turn',0]);assert.equal(vm.runInContext('navigationOpen.value',r.context),false);
});

test('new drafts disable scoped tools and empty navigation, and route/desktop changes close mobile panels',async()=>{
  const r=mobileRuntime();r.props.conversationUuid='local:draft';r.props.turns=[];
  vm.runInContext('menuOpen.value=true',r.context);const view=await renderTools(r);
  const buttons=view.nodes.filter(n=>n.type==='button');
  assert.doesNotMatch(view.html,/会话资源/);
  assert.equal(buttons[0].props.disabled,true,'local drafts cannot search the server');
  assert.equal(buttons[2].props.disabled,true,'local drafts have no tasks');
  assert.equal(buttons[3].props.disabled,undefined,'local session statistics are readable');
  assert.equal(buttons[4].props.disabled,true);assert.equal(buttons[5].props.disabled,true);assert.equal(buttons[6].props.disabled,true);
  assert.equal(buttons[7].props.disabled,true,'empty navigation remains disabled after context editor');
  assert.equal(buttons[8].props.disabled,undefined,'following messages remains available');
  vm.runInContext('navigationOpen.value=true',r.context);r.watchers.forEach(fn=>fn());assert.equal(vm.runInContext('navigationOpen.value',r.context),false);
  vm.runInContext('menuOpen.value=true;navigationOpen.value=true',r.context);r.media.matches=false;vm.runInContext('updateMedia()',r.context);
  assert.equal(vm.runInContext('phone.value||menuOpen.value||navigationOpen.value',r.context),false);
  assert.doesNotMatch((await renderTools(r)).html,/<button|mobile-conversation-tools|mobile-turn-list/);
  r.unmounted.forEach(fn=>fn());
});
