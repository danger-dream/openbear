import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {compile, computed, createSSRApp, ref, reactive, watch, nextTick} from 'vue';
import {renderToString} from 'vue/server-renderer';
import {parse} from '@vue/compiler-sfc';
import postcss from 'postcss';

const read=file=>fs.readFileSync(new URL(file,import.meta.url),'utf8');
const source=read('./ConsoleView.vue');
function between(start,end){const a=source.indexOf(start),b=source.indexOf(end,a+start.length);assert.ok(a>=0&&b>a);return source.slice(a,b);}
function css(file,selector,width=390){const styles=parse(read(file)).descriptor.styles;const out={};
  postcss.parse(styles.map(s=>s.content).join('\n')).walkRules(rule=>{
    if(!rule.selectors.includes(selector))return;
    for(let p=rule.parent;p;p=p.parent)if(p.type==='atrule'&&p.name==='media'){
      if(/max-width:\s*(\d+)px/.test(p.params)&&width>Number(RegExp.$1))return;
      if(/min-width:\s*(\d+)px/.test(p.params)&&width<Number(RegExp.$1))return;
    }
    rule.walkDecls(d=>out[d.prop]=d.value);
  });return out;
}
test('turn navigation follows a new position, not every stream update to the same turn',async t=>{
  const script=parse(read('./TurnMinimap.vue')).descriptor.scriptSetup.content;
  const props=reactive({activeTurnIndex:2,turns:[{id:'a'},{id:'b'},{id:'c'}]});
  let calls=0;
  const rail=ref({querySelector:()=>({scrollIntoView(){calls++;}})});
  const stop=vm.runInNewContext(script.slice(script.indexOf('watch('),script.indexOf('function turnNavLabel')),{watch,props,nextTick,rail});
  t.after(stop);
  const settled=()=>new Promise(resolve=>setImmediate(resolve));
  await settled();assert.equal(calls,1);
  props.turns=props.turns.map(turn=>({...turn,events:[{}]}));
  await settled();assert.equal(calls,1);
  props.activeTurnIndex=0;
  await settled();assert.equal(calls,2);
  props.turns.push({id:'d'});
  await settled();assert.equal(calls,3);
});

function geometry(){
  const el={scrollHeight:2000,clientHeight:500,scrollTop:1500};
  const c=vm.createContext({scroller:ref(el),scrollerOverflow:ref(false),scrollerAwayFromBottom:ref(false),SCROLL_BOTTOM_THRESHOLD:80});
  vm.runInContext(between('function scrollerDistanceFromBottom(', 'function markUserScrollIntent('),c);
  return {c,el};
}

test('return-to-bottom visibility follows actual distance, including short pages and a missing scroller',()=>{
  const {c,el}=geometry();
  for(const [top,expected] of [[1500,false],[1420,false],[1419,true],[0,true]]){
    el.scrollTop=top;c.updateScrollerOverflow();assert.equal(c.scrollerAwayFromBottom.value,expected);
  }
  el.scrollHeight=300;c.updateScrollerOverflow();assert.equal(c.scrollerAwayFromBottom.value,false);assert.equal(c.scrollerOverflow.value,false);
  c.scroller.value=null;c.updateScrollerOverflow();assert.equal(c.scrollerAwayFromBottom.value,false);
});

test('desktop draft growth restores a displaced locked tail once, never an unlocked reader',async()=>{
  const {c,el}=geometry();
  const frames=[];
  Object.assign(c,{nextTick,props:{variant:'chat'},componentMounted:true,composerHeight:ref(162),autoScrollLocked:ref(true),scrollFrame:0,
    window:{matchMedia:()=>({matches:false}),requestAnimationFrame:fn=>frames.push(fn)},
    runProgrammaticScroll:fn=>fn(),scheduleActiveTurnFromScroll(){}});
  vm.runInContext(between('function onComposerHeightChange(', 'async function focusComposer(') + between('function scheduleScrollBottom(', 'function cancelScheduledUiWork('),c);
  c.onComposerHeightChange(165);assert.equal(frames.length,0,'already at the bottom');
  el.clientHeight-=264;c.onComposerHeightChange(336);c.onComposerHeightChange(429);
  assert.equal(frames.length,1);await frames.shift()();
  assert.equal(el.scrollTop,el.scrollHeight);assert.equal(c.scrollerAwayFromBottom.value,false);
  el.scrollTop=1000;c.onComposerHeightChange(440);c.autoScrollLocked.value=false;
  await frames.shift()();assert.equal(el.scrollTop,1000,'unlock cancels the queued follow');
  c.onComposerHeightChange(460);assert.equal(frames.length,0);
});

test('late media geometry follows only a locked transcript, cancelling even a queued frame on scroll-up',async()=>{
  const {c,el}=geometry(),frames=[];
  Object.assign(c,{nextTick,autoScrollLocked:ref(true),scrollFrame:0,window:{requestAnimationFrame:fn=>frames.push(fn)},
    runProgrammaticScroll:fn=>fn(),scheduleActiveTurnFromScroll(){}});
  vm.runInContext(between('function scheduleScrollBottom(', 'function cancelScheduledUiWork('),c);
  for(const type of ['load','loadedmetadata','resize']) assert.ok(source.includes(`@${type}.capture="onTranscriptMediaLoad"`));
  const media=tagName=>c.onTranscriptMediaLoad({target:{tagName}});
  el.scrollHeight+=180;media('IFRAME');assert.equal(frames.length,0);
  media('VIDEO');media('IMG');assert.equal(frames.length,1);
  await frames.shift()();assert.equal(el.scrollTop,el.scrollHeight);
  el.scrollTop=1200;media('VIDEO');c.autoScrollLocked.value=false;
  await frames.shift()();media('IMG');assert.equal(el.scrollTop,1200);assert.equal(frames.length,0);
});

test('content growth is observed without moving a history reader, and observers are released on replacement',()=>{
  const {c,el}=geometry();let callback,cleanup,disconnected=false,observed;
  Object.assign(c,{ref,watch:(_target,fn)=>{callback=fn;},ResizeObserver:class{constructor(fn){this.sync=fn;c.observer=this;}observe(node){observed=node;}disconnect(){disconnected=true;}}});
  vm.runInContext(between('const timelineContent = ref(null);','const activeTurnIndex ='),c);
  const content={};callback(content,null,fn=>{cleanup=fn;});assert.equal(observed,content);
  el.scrollHeight+=200;c.observer.sync();assert.equal(c.scrollerAwayFromBottom.value,true);assert.equal(el.scrollTop,1500);
  cleanup();assert.equal(disconnected,true);
});

test('the down button returns to real latest content, clears a search window and enables follow',async()=>{
  const {c,el}=geometry();el.scrollTop=0;
  Object.assign(c,{nextTick,autoScrollLocked:ref(false),pinnedActiveTurnIndex:3,searchNavigationGeneration:0,
    searchLocating:ref(true),searchReturnPosition:ref({savedBeforeDisplaySeq:10,savedHasMoreBefore:true}),
    searchWindowActive:ref(true),searchBaseOperationIds:new Set(['old']),nextBeforeDisplaySeq:ref(1),hasMoreBefore:ref(false),
    releaseSearchWindow:()=>{c.released=true;},runProgrammaticScroll:fn=>fn(),scheduleActiveTurnFromScroll:()=>{}});
  vm.runInContext(between('async function scrollBottom(', 'function scheduleScrollBottom('),c);
  vm.runInContext(between('function lockAutoScroll(', 'function unlockAutoScroll('),c);
  vm.runInContext(between('function returnToLatestFromSearch(', 'async function loadEarlierOperations('),c);
  c.returnToLatestFromSearch();await new Promise(setImmediate);
  assert.equal(el.scrollTop,el.scrollHeight);assert.equal(c.autoScrollLocked.value,true);assert.equal(c.scrollerAwayFromBottom.value,false);
  assert.equal(c.searchReturnPosition.value,null);assert.equal(c.searchWindowActive.value,false);assert.equal(c.released,true);
  assert.equal(c.nextBeforeDisplaySeq.value,10);assert.equal(c.hasMoreBefore.value,true);assert.equal(c.searchBaseOperationIds.size,0);
  assert.match(source,/class="scroll-bottom-button"[^>]+@click\.stop="replayingProgress \? skipPlayback\(\) : returnToLatestFromSearch\(\)"/);
});

test('bottom collapse reveals its own offscreen summary under a programmatic guard without changing follow',()=>{
  let top=-200,guards=0;
  const summary={getBoundingClientRect:()=>({top,bottom:top+32})};
  const scroll={scrollTop:600,contains:el=>el===summary,getBoundingClientRect:()=>({top:60,bottom:560})};
  const c=vm.createContext({scroller:ref(scroll),autoScrollLocked:ref(false),runProgrammaticScroll:(fn,duration)=>{guards++;assert.equal(duration,400);fn();}});
  vm.runInContext(between('function scrollerViewportRect(', 'function scrollerTurnBoxes(') + between('function revealWorkSummary(', '// Height animation preserves'),c);
  c.revealWorkSummary(summary);assert.equal(scroll.scrollTop,328);assert.equal(guards,1);assert.equal(c.autoScrollLocked.value,false);
  top=100;c.revealWorkSummary(summary);assert.equal(guards,1);
  top=-200;c.autoScrollLocked.value=true;c.revealWorkSummary(summary);assert.equal(guards,1);
  c.revealWorkSummary({});assert.equal(guards,1);
});

test('expanding an interjection reveals only the covered lines and keeps its heading reachable',()=>{
  const bounds={top:460,bottom:590};
  const row={getBoundingClientRect:()=>bounds};
  const scroll={scrollTop:100,contains:el=>el===row,getBoundingClientRect:()=>({top:60,bottom:560})};
  const c=vm.createContext({scroller:ref(scroll),autoScrollLocked:ref(false),runProgrammaticScroll:fn=>fn()});
  vm.runInContext(between('function scrollerViewportRect(', 'function scrollerTurnBoxes(') + between('function revealWorkSummary(', '// Height animation preserves'),c);
  c.revealWorkSummary(row,{nearest:true});assert.equal(scroll.scrollTop,142);
  bounds.bottom=1100;c.revealWorkSummary(row,{nearest:true});assert.equal(scroll.scrollTop,530);
  c.autoScrollLocked.value=true;c.revealWorkSummary(row,{nearest:true});assert.equal(scroll.scrollTop,530);
});

test('the visible reading area excludes content under the header, including collapse navigation',()=>{
  const summary={getBoundingClientRect:()=>({top:20,bottom:52})};
  const column={getBoundingClientRect:()=>({top:60})};
  const scroll={scrollTop:600,contains:el=>el===summary,closest:()=>column,
    getBoundingClientRect:()=>({top:0,bottom:560,height:560,left:0,right:390,width:390})};
  const c=vm.createContext({scroller:ref(scroll),autoScrollLocked:ref(false),runProgrammaticScroll:fn=>fn()});
  vm.runInContext(between('function scrollerViewportRect(', 'function scrollerTurnBoxes(') + between('function revealWorkSummary(', '// Height animation preserves'),c);
  assert.equal(c.scrollerViewportRect(scroll).top,60);assert.equal(c.scrollerViewportRect(scroll).height,500);
  c.revealWorkSummary(summary);assert.equal(scroll.scrollTop,548);
  for(const width of [320,390,760,1440]){
    const viewport=css('./ConsoleView.vue','.console-scroll',width),workspace=css('./ConsoleView.vue','.console-workspace',width);
    assert.equal(viewport['margin-top'],'calc(-1 * var(--console-header-height))');
    assert.equal(workspace['margin-top'],viewport['margin-top']);
    assert.equal(viewport['padding-top'],'var(--console-header-height)');
    assert.equal(workspace['padding-top'],viewport['padding-top']);
    assert.equal(viewport['scroll-padding-top'],'calc(var(--console-header-height) + 12px)');
  }
});

test('the real dock keeps a stable lock after the optional jump, with a distinct assistant shortcut',async()=>{
  const dock=compile(between('<div v-if="!contextEditorOpen && (replayingProgress ||', '<MessageVisibilityBar'));
  const ctx=vm.createContext({autoScrollLocked:ref(true),computed});
  vm.runInContext(between('const scrollLockLabel =','const scrollerOverflow ='),ctx);
  async function view(values) {
    const props={isAssistant:false,contextEditorOpen:false,scrollerOverflow:true,scrollerAwayFromBottom:false,replayingProgress:false,
      autoScrollLocked:ctx.autoScrollLocked.value,scrollLockLabel:vm.runInContext('scrollLockLabel.value',ctx),
      toggleAutoScrollLock(){},returnToLatestFromSearch(){},...values};
    const app=createSSRApp({render(){return dock.call(this,props,[]);}});
    app.component('ElTooltip',{inheritAttrs:false,render(){return this.$slots.default();}});
    for (const name of ['Lock','Unlock','ArrowDown']) app.component(name,{render:()=>null});
    return renderToString(app);
  }
  const latest=await view({});
  assert.match(latest,/role="group"[\s\S]*scroll-lock-toggle locked[^>]*已锁定[^>]*aria-pressed="true"/);
  assert.doesNotMatch(latest,/scroll-bottom-button/);
  assert.match(await view({scrollerOverflow:false,replayingProgress:true}),/scroll-bottom-button[\s\S]*已锁定/);
  ctx.autoScrollLocked.value=false;
  const history=await view({scrollerAwayFromBottom:true});
  assert.match(history,/scroll-bottom-button[\s\S]*scroll-lock-toggle[^>]*未锁定[^>]*aria-pressed="false"/);
  assert.equal((history.match(/<button/g)||[]).length,2);
  for (const values of [{contextEditorOpen:true},{scrollerOverflow:false},{isAssistant:true}]) assert.doesNotMatch(await view(values),/<button/);
  const assistant=await view({isAssistant:true,scrollerAwayFromBottom:true});
  assert.match(assistant,/scroll-bottom-button/);assert.doesNotMatch(assistant,/scroll-lock-toggle/);
});

test('wide controls anchor to composer height inside the column; split and narrow layouts take their own row',()=>{
  const dock=css('./ConsoleView.vue','.scroll-controls',1440);
  assert.equal(dock.display,'flex');assert.equal(dock['align-self'],'flex-end');assert.equal(dock.flex,'none');
  assert.match(dock.margin,/max\(64px/);
  const wide=css('./ConsoleView.vue','.console-main:not(.app-split) .scroll-controls',1440);
  assert.equal(wide.position,'absolute');
  assert.match(wide.right,/--console-content-max-width.*--console-float-control-size/);
  assert.match(wide.bottom,/--console-composer-height/);
  assert.match(css('./TurnMinimap.vue','.turn-minimap-rail',1440)['max-height'],/var\(--console-float-minimap-max-height/);
  assert.equal(css('./ConsoleView.vue','.console-controls',390).display,'none');
  assert.match(source,/@click\.stop="toggleAutoScrollLock"/);
});

test('only the header backdrop fades over the transcript; floating controls keep their hit areas clear of overlays',()=>{
  const header=css('./ConsoleHeader.vue','.console-header');
  const backdrop=css('./ConsoleHeader.vue','.console-header::before');
  assert.equal(header.background ?? 'transparent','transparent');
  assert.equal(backdrop['pointer-events'],'none');
  assert.match(backdrop['backdrop-filter'],/blur\(/);
  assert.match(backdrop['mask-image'],/linear-gradient\(to bottom,.*transparent\)/);
  assert.equal(header.height,'calc(52px + env(safe-area-inset-top, 0px))');
  assert.equal(css('./ConsoleView.vue','.console-page')['--console-header-height'],header.height);
  assert.equal(css('./ConsoleHeader.vue','.console-header',1440)['min-height'],css('./ConsoleView.vue','.console-page',1440)['--console-header-height']);
  for(const width of [320,390,760,1440]){
    const dock=css('./ConsoleView.vue','.scroll-bottom-dock',width);
    assert.equal(dock.position,'relative');assert.equal(dock['pointer-events'],'none');
    for (const selector of ['.scroll-bottom-button','.scroll-lock-toggle']) {
      const button=css('./ConsoleView.vue',selector,width);
      assert.equal(button.width,'var(--console-float-control-size)');assert.equal(button.height,button.width);
      assert.equal(button['pointer-events'],'auto');assert.notEqual(button.position,'fixed');
    }
  }
  assert.match(source,/<Transition name="scroll-jump">\s*<button v-if="replayingProgress \|\| scrollerAwayFromBottom"/);
  assert.equal(css('./ConsoleView.vue','.console-page.visibility-overlay-active .scroll-bottom-dock').display,'none');
  const collapse=css('./ConversationProcessEvent.vue','.process-collapse-dock');
  assert.equal(collapse.position,'sticky');assert.equal(collapse.bottom,'12px');assert.equal(collapse['justify-content'],'flex-end');
  assert.equal(css('./ConversationProcessEvent.vue','.process-collapse-dock',1440).display,'none');
});

test('minimap dots expose one keyboard-accessible list, with no overlapping tooltip',()=>{
  const tpl=parse(read('./TurnMinimap.vue')).descriptor.template.content;
  assert.doesNotMatch(tpl,/<el-tooltip|\btitle=/);
  assert.match(tpl,/class="turn-minimap-dot"[\s\S]*:aria-label="turnNavLabel\(turn, idx\)"/);
  for (const name of ['turn-minimap-dot','turn-nav-row']) {
    const button=tpl.match(new RegExp(`<button[^>]*class="${name}"[^>]*>`))?.[0] || '';
    assert.match(button,/:aria-current=/);
    assert.match(button,/@click\.stop="emit\('scroll-to-turn', idx\)"/);
  }
  assert.equal(css('./TurnMinimap.vue','.turn-minimap:focus-within .turn-minimap-popover',1440)['pointer-events'],'auto');
});
