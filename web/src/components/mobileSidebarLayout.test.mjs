import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import postcss from 'postcss';
import {parse} from '@vue/compiler-sfc';
import {baseParse} from '@vue/compiler-dom';
import {compile,computed,createSSRApp,h,ref} from 'vue';
import {renderToString} from 'vue/server-renderer';
import {sidebarOrder,moveInSidebar} from './sidebarOrder.js';
import {clientUpdateLabel} from '../desktopClient.js';
const app=fs.readFileSync(new URL('../App.vue',import.meta.url),'utf8');
const component=fs.readFileSync(new URL('./MobileSidebarResources.vue',import.meta.url),'utf8');
const desktop=fs.readFileSync(new URL('./SidebarDesktopNav.vue',import.meta.url),'utf8');
const descriptor=parse(component).descriptor;
const appCSS=postcss.parse(parse(app).descriptor.styles.map(s=>s.content).join('\n'));
const gridCSS=postcss.parse(fs.readFileSync(new URL('./sidebarResources.css',import.meta.url),'utf8'));
const walk=nodes=>(nodes||[]).flatMap(n=>[n,...walk(Array.isArray(n.children)?n.children:[])]);
const appNodes=walk(baseParse(parse(app).descriptor.template.content).children);
const hasClass=(n,name)=>n.props?.some(p=>p.name==='class'&&p.value?.content.split(/\s+/).includes(name));
function phoneRules(selector){const out={};appCSS.walkRules(rule=>{if(rule.parent.name==='media'&&rule.parent.params==='(max-width: 760px)'&&rule.selectors.includes(selector))rule.walkDecls(d=>{out[d.prop]=d.value;});});return out;}

test('mobile sidebar devotes the flex remainder to the same conversation tree, rather than six management rows',()=>{
  assert.equal(phoneRules('.app-sidebar')['--rail-width'],'56px');
  assert.ok(appNodes.find(n=>hasClass(n,'sidebar-rail')));
  for(const selector of ['.app-sidebar .sidebar-heading','.app-sidebar .sidebar-new-session'])assert.equal(phoneRules(selector).flex,'0 0 44px');
  const treeArea=appNodes.find(n=>hasClass(n,'sidebar-conversations'));
  const classes=treeArea.props.find(p=>p.name==='class').value.content;
  assert.match(classes,/min-h-0 flex-1 flex-col/);
  assert.equal(walk(treeArea.children).filter(n=>n.tag==='ConversationTree').length,1);
  assert.ok(treeArea.loc.end.offset<appNodes.find(n=>n.tag==='MobileSidebarResources').loc.start.offset,'resource launcher is below, not above, the tree');
  assert.ok(appNodes.find(n=>hasClass(n,'sidebar-pane')).loc.source.includes('sidebar-conversations'));
});

test('the shared header retains a single new-conversation action and a phone-sized touch target',()=>{
  const phone=phoneRules('.app-sidebar .sidebar-new-session');
  assert.equal(phone.height,'44px');
  assert.equal(phone.flex,'0 0 44px');
  const buttons=appNodes.filter(n=>hasClass(n,'sidebar-new-session'));
  assert.equal(buttons.length,1,'keep one responsive button rather than duplicate actions');
  assert.match(buttons[0].loc.source,/@click="startConsoleNewSession"/);
  assert.match(buttons[0].loc.source,/aria-label="新会话"/);
  assert.ok(appNodes.find(n=>hasClass(n,'sidebar-heading')).loc.source.includes('sidebar-new-session'));
});

test('desktop navigation/source order, new-conversation ownership, theme and version actions remain intact',()=>{
  const rail=appNodes.find(n=>n.tag==='SidebarDesktopNav').loc.source;
  assert.match(rail,/:items="desktopNav".*@select="selectRailPage"/);
  assert.match(rail,/@shelf-enter="showReferenceShelf" @shelf-leave="leaveReferenceShelf" @shelf-key="referenceNavKey"/);
  assert.match(desktop,/<draggable tag="nav" class="sidebar-desktop-nav sidebar-resource-grid text-sm"/);
  assert.doesNotMatch(desktop+gridCSS.toString(),/data-pinned|rail-pin-action/);
  const newButton=appNodes.find(n=>hasClass(n,'sidebar-new-session'));
  assert.match(newButton.loc.source,/@click="startConsoleNewSession"/);
  assert.match(app,/@command="chooseThemeMode"/);assert.match(app,/@click="openVersionDialog"/);
  assert.match(app,/<MobileSidebarResources :items="listedNav\.filter\(item => !item\.headerOnly && item\.key !== 'innerApps'\)" :active="active" :sidebar-open="sidebarOpen" @select="closeReferenceShelf\(\); selectNav\(\$event\)">/);
  assert.match(app,/<template #footer>[\s\S]*?class="sidebar-mobile-status"/);
  const closeButton=appNodes.find(n=>hasClass(n,'sidebar-close'));
  assert.match(closeButton.loc.source,/@click="closeSidebar"/);
  assert.match(app,/data-testid="statistics-entry"[\s\S]*@click="selectNav\('statistics'\)"/);
  for(const selector of ['.app-sidebar :deep(.sidebar-desktop-nav)','.app-sidebar .sidebar-heading','.app-sidebar .sidebar-new-session']){
    appCSS.walkRules(rule=>{
      if (!rule.selectors.includes(selector)) return;
      const phoneOnly = rule.parent.params === '(max-width: 760px)' || rule.parent.parent?.params === '(max-width: 760px)';
      assert.ok(phoneOnly, 'even the narrow layout must stay inside the phone media query');
    });
  }
});

test('desktop and phone share one version action and no numeric sidebar footer', async()=>{
  assert.equal(appNodes.some(n=>hasClass(n,'sidebar-desktop-footer')||hasClass(n,'sidebar-count')),false);
  const desktop=walk([appNodes.find(n=>hasClass(n,'sidebar-rail'))]).find(n=>hasClass(n,'sidebar-version'));
  let clicked=0,tree;
  const scope={...versionBinding(null,{updateAvailable:true,latest:{version:'0.8.0'}}),openVersionDialog:()=>clicked++};
  const draw=compile(desktop.loc.source);
  const ssr=createSSRApp({render(){tree=draw.call(this,scope,[]);return tree;}});
  ssr.component('TransferProgress',{render:()=>h('progress')});
  const html=await renderToString(ssr);
  assert.match(html,/aria-label="版本与更新/);
  assert.match(html,/aria-expanded="false"/);
  assert.match(html,/data-icon="CircleArrowUp"/);
  const step=scope.versionRail.versions[0];
  assert.equal(step.from,'v0.7.0');assert.equal(step.to,'v0.8.0');
  assert.doesNotMatch(html,/\btitle=|>v0\.8\.0/);
  assert.match(html,/version-dot/);
  tree.props.onClick();assert.equal(clicked,1);
  const mobile=appNodes.find(n=>hasClass(n,'sidebar-mobile-status'));
  assert.match(mobile.loc.source,/channelStatsText/);
  assert.match(mobile.loc.source,/status-indicator-dot/);
  assert.doesNotMatch(mobile.loc.source,/appVersion|sidebar-version/);
  assert.equal(appNodes.filter(n=>hasClass(n,'sidebar-version')).length,1);
  assert.doesNotMatch(desktop.loc.source,/!isPhone|!sidebarVisible/);
});

function versionBinding(update,controller={}){
  const icons=Object.fromEntries(['CircleArrowUp','CircleAlert','RotateCw','Loading','Info'].map(name=>[name,()=>h('svg',{'data-icon':name})]));
  const source=app.slice(app.indexOf('const versionIcons ='),app.indexOf('function openClientVersion()'));
  const context={...icons,computed,desktopClient:!!update,clientVersion:update?'0.1.0-dev.10':'',clientUpdate:ref(update),
    clientHint:ref(clientUpdateLabel(update)),versionInfo:ref(controller),appVersion:ref('0.7.0')};
  return {...icons,sidebarHint:null,...vm.runInNewContext(source+'; ({versionIcons,versionRail:versionRail.value})',context)};
}

test('client status owns one stable icon and badge, even alongside a controller update',async()=>{
  const button=appNodes.find(n=>hasClass(n,'sidebar-version'));
  assert.doesNotMatch(button.loc.source,/client-update-label|\btitle=/);
  const draw=compile(button.loc.source);
  for(const [state,icon] of [['available','CircleArrowUp'],['mismatch','CircleArrowUp'],['downloading','Loading'],['pending','RotateCw'],['runtime','CircleArrowUp'],['error','CircleAlert'],['current','Info']]){
    const update={state,target:'0.1.0-dev.11'};
    const scope={...versionBinding(update),sidebarHint:{kind:'version'},openVersionDialog(){}};
    const ssr=createSSRApp({render(){return draw.call(this,scope,[])}});
    ssr.component('TransferProgress',{render:()=>h('progress')});
    const html=await renderToString(ssr);
    assert.ok(html.includes(`data-icon="${icon}"`),state);
    assert.match(html,/aria-expanded="true"/);
    assert.equal((html.match(/version-dot/g)||[]).length,state==='current'?0:1);
    assert.equal(html.includes('<progress'),state==='downloading');
    if(!['current','error'].includes(state))assert.ok(clientUpdateLabel(update).text.includes(update.target));
  }
  const both=versionBinding({state:'pending',target:'0.1.0-dev.11'},{updateAvailable:true,latest:{version:'0.8.0'}}).versionRail;
  assert.match(both.status,/重启/);
  assert.equal(both.versions[0].from,'v0.1.0-dev.10');assert.equal(both.versions[0].to,'v0.1.0-dev.11');
  assert.equal(both.versions[1].label,'主控');assert.equal(both.versions[1].from,'v0.7.0');assert.equal(both.versions[1].to,'v0.8.0');
});

test('navigation icons stay unadorned; connection feedback lives in the notice and version dialog',()=>{
  const logo=appNodes.find(n=>hasClass(n,'sidebar-brand-logo'));
  assert.match(logo.loc.source,/<BearLogo /);
  assert.doesNotMatch(logo.loc.source,/BearLogoPreview|button|@click|tabindex|connectionTitle|linkState/);
  appCSS.walkRules(rule=>assert.doesNotMatch(rule.selector,/\.(?:sidebar-brand-logo|mobile-sidebar-toggle)::(?:after|before)/));
  assert.match(appNodes.find(n=>n.tag==='ConnectionNotice').loc.source,/:label="connectionTitle"/);
  assert.match(appNodes.find(n=>hasClass(n,'version-dialog-kicker')).loc.source,/connectionTitle/);
});

function baseGridRules(selector) {
  const out={};
  gridCSS.walkRules(rule=>{if(rule.parent.type==='root'&&rule.selectors.includes(selector))rule.walkDecls(d=>{out[d.prop]=d.value;});});
  return out;
}

test('both resource surfaces share three columns, quiet vertical tiles, inherited type and theme-aware states',()=>{
  const grid=baseGridRules('.sidebar-resource-grid');
  assert.equal(grid.display,'grid');
  assert.equal(grid['grid-template-columns'],'repeat(3, minmax(0, 1fr))');
  assert.equal(grid.flex,'0 0 auto');
  const tile=baseGridRules('.sidebar-resource-grid > .sidebar-resource-tile');
  assert.equal(tile['flex-direction'],'column');
  assert.equal(tile['align-items'],'center');
  assert.equal(tile['min-height'],'60px');
  assert.equal(tile.font,'inherit');
  assert.equal(tile.background,'transparent');
  assert.equal(tile.border,'0');
  assert.equal(tile['box-shadow'],undefined);
  assert.equal(baseGridRules(".sidebar-resource-grid > .sidebar-resource-tile[aria-current='page']").background,'var(--ob-chat-selected)');
  assert.equal(baseGridRules('.sidebar-resource-grid > .sidebar-resource-tile:focus-visible').outline,'2px solid var(--ob-chat-subtle)');
  assert.match(component,/sidebar-resources-grid sidebar-resource-grid/);
  assert.match(component,/font-size: 13px/);
  assert.match(desktop,/sidebar-desktop-nav sidebar-resource-grid text-sm/);
  assert.match(app,/import "\.\/components\/sidebarResources.css"/);
  assert.match(component,/import "\.\/sidebarResources.css"/);
  let reduced=false;
  gridCSS.walkAtRules('media',rule=>{if(rule.params==='(prefers-reduced-motion: reduce)')reduced=rule.toString().includes('transition: none');});
  assert.equal(reduced,true);
});

test('role-aware shortcuts use a single rail without changing the mobile resource grid',()=>{
  assert.equal(baseGridRules('.sidebar-desktop-nav.sidebar-resource-grid')['flex-direction'],'column');
  assert.equal(baseGridRules('.sidebar-desktop-nav > .sidebar-resource-tile')['min-height'],'36px');
  assert.equal(baseGridRules('.sidebar-desktop-nav > .sidebar-resource-tile').padding,'0');
  assert.equal(baseGridRules('.sidebar-resource-grid')['grid-template-columns'],'repeat(3, minmax(0, 1fr))');
});

test('a reordered rail keeps disabled features in place and does not mutate on boundary moves',()=>{
  const all=['console','memory','servers','docs','instances','cron'];
  const visible=['console','memory','docs','cron'];
  assert.deepEqual(moveInSidebar(all,visible,3,0),['cron','console','servers','memory','instances','docs']);
  assert.deepEqual(moveInSidebar(all,visible,0,3),['memory','docs','servers','cron','instances','console']);
  assert.equal(moveInSidebar(all,visible,0,-1),all);
  assert.equal(moveInSidebar(all,visible,3,4),all);
});

async function renderDesktop(items,active){
  const calls=[],buttons=[];
  const desktopDescriptor=parse(desktop).descriptor;
  const context=vm.createContext({defineProps:()=>({items,active,allKeys:items.map(item=>item.key)}),defineEmits:()=>((...args)=>calls.push(args)),
    ref,computed,sidebarOrder,moveInSidebar,onBeforeUnmount(){},window:{matchMedia:()=>({matches:false})}});
  vm.runInContext(desktopDescriptor.scriptSetup.content.replace(/^import .*;\n/gm,''),context);
  const binding=vm.runInContext('({active:props.active,shown:shown.value,emit,actionKey,press,select,beginDrag,endDrag,dragging,animation})',context);
  const compiled=compile(desktopDescriptor.template.content);
  const ssr=createSSRApp({render(){return compiled.call(this,binding,[]);}});
  ssr.component('RailIcon',{render:()=>h('svg')});
  ssr.component('SiteIcon',{render:()=>h('img')});
  ssr.component('draggable',{props:['modelValue'],render(){
    for(const [index,element] of this.modelValue.entries()) buttons.push(...this.$slots.item({element,index}));
    return h('nav',buttons);
  }});
  ssr.config.warnHandler=message=>assert.fail(message);
  const html=await renderToString(ssr);
  return {html,calls,buttons};
}
test('desktop dock shows every enabled destination and keeps routing and reference gestures intact',async()=>{
  const r=runtime();
  const items=r.nav.filter(item=>!item.headerOnly);
  assert.deepEqual(Array.from(items,item=>item.key),['memory','secrets','docs','notes','innerApps','cron','skills','mcp','instances','servers','settings']);
  const desktopItems=[{key:'console',label:'会话'},...items.filter(item=>item.key!=='settings')];
  const view=await renderDesktop(desktopItems,'docs');
  const keys=['console','memory','secrets','docs','notes','servers','innerApps','cron','skills','mcp','instances'];
  assert.deepEqual(view.buttons.map(b=>b.props['data-page']),keys);
  assert.doesNotMatch(view.html,/更多入口/);
  for(const [index,key] of keys.entries()){
    const item=desktopItems.find(n=>n.key===key);
    const button=view.buttons[index];
    assert.ok(button.props.class.includes('sidebar-resource-tile'));
    assert.equal(button.props['aria-current'],item.key==='docs'?'page':undefined);
    assert.ok(view.html.includes(item.shortLabel||item.label));
    button.props.onClick({detail:1});assert.deepEqual(view.calls.at(-1),['select',item.key]);
    const event={key:'ArrowRight',currentTarget:{}};
    button.props.onPointerenter(event);assert.deepEqual(view.calls.at(-1),['shelf-enter',event,item.key]);
    button.props.onPointerleave();assert.deepEqual(view.calls.at(-1),['shelf-leave']);
    button.props.onKeydown(event);assert.deepEqual(view.calls.at(-1),['shelf-key',event,item.key]);
  }
  const few=await renderDesktop(desktopItems.filter(item=>!['instances','servers','mcp','innerApps'].includes(item.key)),'docs');
  assert.equal(few.buttons.length,7);assert.doesNotMatch(few.html,/更多/);
  const apps=appNodes.find(n=>hasClass(n,'sidebar-apps'));
  assert.equal(apps, undefined, 'the app launcher belongs in the sidebar tabs, not the settings footer');
  const footerButton=appNodes.find(n=>hasClass(n,'sidebar-footer-settings') && n!==apps);
  assert.ok(footerButton,'footer contains dedicated desktop settings action');
  assert.match(footerButton.loc.source,/@click="closeReferenceShelf\(\); selectNav\('settings'\)"/);
  r.unmount.forEach(fn=>fn());
});

test('reference shelf anchors outside the whole launcher, retaining desktop hover delay and keyboard-only touch access',()=>{
  const shelf={value:{open:false}},active={value:'console'},timers=[];
  let hover=true;
  const grid={},target={closest:selector=>{assert.equal(selector,'.sidebar-desktop-nav');return grid;}};
  const context=vm.createContext({referenceShelf:shelf,active,referenceShelfTimer:null,window:{
    matchMedia:()=>({matches:hover}),clearTimeout(){},setTimeout:(fn,delay)=>{timers.push({fn,delay});return timers.length;},
  }});
  const source=app.slice(app.indexOf('function showReferenceShelf('),app.indexOf('function insertShelfReference('));
  vm.runInContext(source,context);
  for(const [index,[key,kind]] of [['memory','mem'],['secrets','secret'],['docs','doc'],['notes','note']].entries()){
    context.showReferenceShelf({currentTarget:target},key);
    assert.equal(timers.at(-1).delay,index===0?220:500);timers.at(-1).fn();
    assert.equal(shelf.value.kind,kind);assert.equal(shelf.value.anchor,grid);
  }
  const count=timers.length;
  context.showReferenceShelf({currentTarget:target},'settings');
  active.value='docs';context.showReferenceShelf({currentTarget:target},'memory');active.value='console';
  hover=false;context.showReferenceShelf({currentTarget:target},'memory');
  assert.equal(timers.length,count,'unsupported destinations, inactive chat and touch hover stay closed');
  let prevented=false;
  context.referenceNavKey({currentTarget:target,key:'ArrowRight',preventDefault:()=>{prevented=true;}},'memory');
  assert.equal(prevented,true);assert.equal(timers.at(-1).delay,0);timers.at(-1).fn();
  assert.equal(shelf.value.anchor,grid);
});

function runtime(){
  const nav=vm.runInNewContext(app.slice(app.indexOf('const allNav = ['),app.indexOf('const nav = computed')).replace('const allNav =','result ='),{InstancesView:null,ServersView:null,MemoryView:null,SecretsView:null,DocsView:null,NotesView:null,AppLibrary:null,CronView:null,SkillsView:null,McpView:null,SettingsHubView:null,StatisticsView:null,WebhooksView:null});
  const props={items:nav.filter(item=>!item.headerOnly && item.key!=='innerApps'),active:'docs',sidebarOpen:true},calls=[],mount=[],unmount=[],watchers=[];
  const media={matches:true,addEventListener(){},removeEventListener(){}};
  const context=vm.createContext({defineProps:()=>props,defineEmits:()=>((...args)=>calls.push(args)),ref,onMounted:fn=>mount.push(fn),onBeforeUnmount:fn=>unmount.push(fn),watch:(getter,fn)=>watchers.push(fn),window:{matchMedia:()=>media}});
  vm.runInContext(descriptor.scriptSetup.content.replace(/^import .*;\n/gm,''),context);mount.forEach(fn=>fn());
  return{nav,props,calls,context,media,watchers,unmount};
}
async function render(r){
  const binding=vm.runInContext('({props,phone:phone.value,menuOpen:menuOpen.value,selectPage,$slots:{}})',r.context),slots=[];
  const compiled=compile(descriptor.template.content);let tree;
  const app=createSSRApp({render(){tree=compiled.call(this,binding,[]);return tree;}});
  app.component('ElPopover',{inheritAttrs:false,props:['visible'],render(){const nodes=[...(this.$slots.reference?.()||[]),...(this.visible?(this.$slots.default?.()||[]):[])];slots.push(...nodes);return nodes;}});
  app.component('ElIcon',{inheritAttrs:false,render:()=>h('i')});
  for(const name of ['Grid','ArrowUp'])app.component(name,{render:()=>h('svg')});
  const html=await renderToString(app);return{html,nodes:walk([tree,...slots])};
}
test('collapsed resource footer is one entry; expanded controller grid keeps all destinations, active page and click routing',async()=>{
  const r=runtime();let view=await render(r);
  assert.match(view.html,/资源与设置/);assert.doesNotMatch(view.html,/记忆管理|凭证库|MCP 管理/);
  vm.runInContext('menuOpen.value=true',r.context);view=await render(r);
  assert.doesNotMatch(view.html,/内应用/);
  const buttons=view.nodes.filter(n=>n.type==='button');assert.equal(buttons.length, r.props.items.length + 1);
  for(const [index,item] of r.props.items.entries()){
    assert.ok(view.html.includes(item.label));
    assert.equal(buttons[index+1].props['aria-current'],item.key==='docs'?'page':undefined);
    buttons[index+1].props.onClick();assert.deepEqual(r.calls.at(-1),['select',item.key]);
    assert.equal(vm.runInContext('menuOpen.value',r.context),false);
  }
});
test('closing sidebar or changing page/viewport dismisses the resource popup, without desktop markup',async()=>{
  const r=runtime();vm.runInContext('menuOpen.value=true',r.context);r.props.sidebarOpen=false;r.watchers.forEach(fn=>fn());
  assert.equal(vm.runInContext('menuOpen.value',r.context),false);
  vm.runInContext('menuOpen.value=true',r.context);r.media.matches=false;vm.runInContext('updateMedia()',r.context);
  assert.equal(vm.runInContext('phone.value||menuOpen.value',r.context),false);
  assert.doesNotMatch((await render(r)).html,/<footer|资源与设置/);r.unmount.forEach(fn=>fn());
});
