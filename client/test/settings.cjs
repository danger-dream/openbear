// Standalone assertions: never call Electron, write real login items or register shortcuts.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {EventEmitter}=require('node:events');
const {preferences,startup,readStartup,backgroundLaunch,localPreferences,validPreference}=require('../src/preferences.cjs');
const surface=require('../src/surface.cjs');
const {defaults,descriptor,accelerator,shortcuts,validKeys}=require('../src/shortcuts.cjs');
const {fitMain,mainLayout,auxiliaryLayout,popupBounds,popupRegion,showWindow}=require('../src/main-layout.cjs');
const {desktopWindow}=require('../src/desktop-window.cjs');
const {Notices}=require('../src/notices.cjs');
// Desktop choices can change without replacing the host. Storage access cannot.
const rules=surface.rules,policy=rules('preferences');
assert.deepEqual(policy.defaults,{notices:true,start:false,background:false,closeMode:'hide',rememberMain:true,rememberAux:true,
  rememberDesktop:true,completed:true,failed:true,waiting:true,display:'cursor',position:'bottom-right',duration:8500,appearance:null});
assert.deepEqual({...localPreferences({}),appearance:null},policy.defaults);
assert.equal(localPreferences({display:'workspace'}).display,'cursor','recover the screen default for the temporary build');
assert.equal(localPreferences({display:'pointer'}).display,'cursor');
for(const [name,choices] of Object.entries(policy.options)){
  assert.ok(choices.some(([value])=>value===policy.defaults[name]));
  for(const [value] of choices)assert.ok(validPreference(name,value));
}
const variant={...policy,defaults:{...policy.defaults,duration:7000,device:true,accounts:true},
  options:{...policy.options,duration:[[7000,'7 秒']]}};
try{
  surface.rules=name=>name==='preferences'?variant:rules(name);
  assert.equal(localPreferences({}).duration,7000);
  assert.ok(validPreference('duration',7000));assert.ok(!validPreference('duration',8500));
  for(const field of ['device','accounts','origin','keys','layout','desktopSizes','windowLayouts','__proto__']){
    assert.ok(!Object.hasOwn(localPreferences({[field]:true}),field));
    assert.ok(!validPreference(field,true));
  }
}finally{surface.rules=rules}
const folder=fs.mkdtempSync(path.join(os.tmpdir(),'obd-settings-'));
try{
  const old={notices:false,start:true,display:'-1024',appearance:'dark',origin:'https://ob.test',
    device:{serverId:'abc',enrolledAtMs:42},desktopSizes:{abc:{manual:{width:960,height:520}}}};
  fs.writeFileSync(path.join(folder,'desktop.json'),JSON.stringify({...old,position:'center',duration:-2000,keys:{}}));
  let login;
  const app={getPath:()=>folder,setLoginItemSettings:item=>{login=item},getLoginItemSettings:()=>login};
  const prefs=preferences(app);
  assert.equal(prefs.state.position,'bottom-right');assert.equal(prefs.state.duration,8500);
  assert.equal(prefs.state.rememberDesktop,true);assert.deepEqual(prefs.state.keys,defaults);
  assert.equal(prefs.state.rememberAux,true);assert.deepEqual(prefs.state.windowLayouts,{});
  prefs.save({closeMode:'quit',background:true,position:'bottom-left'});
  const {state}=preferences(app);
  for(const key of Object.keys(old))assert.deepEqual(state[key],old[key]);
  assert.equal(validPreference('device',true),false);
  assert.equal(validPreference('duration','8500'),false);
  assert.equal(validPreference('display','-1024'),true);
  assert.equal(validPreference('position','bottom-left'),true);
  assert.equal(validPreference('closeMode','quit'),true);
  assert.equal(validPreference('start',1),false);
  assert.equal(validPreference(['start'],true),false);
  assert.equal(validPreference('display','12345678901234567'),false);
  const saved=fs.readFileSync(path.join(folder,'desktop.json'),'utf8');
  fs.mkdirSync(path.join(folder,'desktop.json.new'));
  assert.throws(()=>prefs.save({notices:true}));
  assert.equal(prefs.state.notices,false);
  assert.equal(fs.readFileSync(path.join(folder,'desktop.json'),'utf8'),saved);
  startup(app,true,'win32');assert.deepEqual(login,{openAtLogin:true,args:['--obd-autostart']});
  assert.equal(backgroundLaunch(app,state,login.args,'win32'),true);
  assert.equal(backgroundLaunch(app,state,[],'win32'),false);
  login.executableWillLaunchAtLogin=false;assert.equal(readStartup(app,'win32').enabled,false);
  startup(app,true,'darwin');assert.deepEqual(login,{openAtLogin:true});
  login.wasOpenedAtLogin=true;assert.equal(backgroundLaunch(app,state,[],'darwin'),true);
  login.status='requires-approval';assert.equal(readStartup(app,'darwin').enabled,false);
  startup(app,true,'linux');assert.equal(readStartup(app,'linux').enabled,true);
  const file=path.join(folder,'autostart/openbear-desktop.desktop');
  assert.match(fs.readFileSync(file,'utf8'),/Exec=".*" --obd-autostart/);
  fs.appendFileSync(file,'Hidden=true\n');assert.equal(readStartup(app,'linux').enabled,false);
  startup(app,false,'linux');assert.equal(readStartup(app,'linux').enabled,false);
}finally{fs.rmSync(folder,{recursive:true,force:true})}

// The installed 0.2 launcher must still see the selected source, even when
// snapshots of many accounts together exceed its desktop.json read limit.
const large=fs.mkdtempSync(path.join(os.tmpdir(),'obd-settings-large-'));
try{
  const {partitionFor}=require('../src/policy.cjs');
  const app={getPath:()=>large},desktop=path.join(large,'desktop.json');
  const sites=Array.from({length:200},(_,i)=>({key:'site-'+require('node:crypto').randomUUID(),label:'Site '+i,
    url:'https://example.invalid/'+i+'/'+'a'.repeat(3600),icon:'auto',keep:false,external:false}));
  const workspaces=Array.from({length:6},(_,i)=>({name:'主控'+i,origin:`https://test${i}.invalid`}));
  const origin=workspaces[0].origin,updateOrigin=workspaces[1].origin,syncSource=partitionFor(updateOrigin,2);
  const syncProfiles=Object.fromEntries(workspaces.map((w,i)=>[partitionFor(w.origin,i+1),
    {deviceId:'device-'+i,enabled:true,groups:{sites:true},base:{sites},retire:['old-'+i]}]));
  const runtime=require('../runtime/store.cjs').store(large,large,{keys:[''],runtimeHash:'b'.repeat(64),factory:'1'.repeat(64)});
  const read=()=>JSON.parse(fs.readFileSync(desktop));
  // dev.9 keeps each profile object but drops unknown top-level properties.
  function saveOld(edit=()=>{}){
    const {syncProfilesSlot:discarded,syncProfiles={},...known}=read();
    edit(syncProfiles);
    fs.writeFileSync(desktop,JSON.stringify({...known,notices:false,syncProfiles}));
  }
  const partial={[syncSource]:syncProfiles[syncSource]};
  const desktopFields={origin,updateOrigin,workspaces,syncSource};
  const dev11=path.join(large,'sync-profiles-1.json');
  fs.writeFileSync(dev11,JSON.stringify(partial));
  fs.writeFileSync(desktop,JSON.stringify({...desktopFields,syncProfilesSlot:1}));
  fs.mkdirSync(desktop+'.new');
  const retry=preferences(app);
  assert.deepEqual(retry.state.syncProfiles,partial);
  assert.equal(read().syncProfilesSlot,1);assert.ok(fs.existsSync(dev11));
  fs.rmdirSync(desktop+'.new');retry.save({notices:true});
  assert.deepEqual(read().syncProfiles,partial,'retry a failed migration on the next save');
  fs.writeFileSync(dev11,JSON.stringify(partial));
  fs.writeFileSync(desktop,JSON.stringify({...desktopFields,syncProfilesSlot:1}));
  assert.deepEqual(preferences(app).state.syncProfiles,partial);
  assert.ok(read().syncProfiles?.[syncSource]?.groups.sites,'a dev.11 profile must become readable by dev.9 before the first edit');
  assert.deepEqual(read().syncProfiles,partial);
  saveOld();assert.deepEqual(preferences(app).state.syncProfiles,partial);
  preferences(app).save({notices:true});assert.deepEqual(read().syncProfiles,partial);
  saveOld(p=>delete p[syncSource]);
  fs.writeFileSync(dev11,JSON.stringify(partial));
  assert.deepEqual(preferences(app).state.syncProfiles,{},'an unreferenced old slot must never undo a deletion');
  fs.writeFileSync(desktop,JSON.stringify({...desktopFields,syncProfilesSlot:1}));
  fs.writeFileSync(dev11,JSON.stringify(syncProfiles));
  assert.deepEqual(preferences(app).state.syncProfiles,syncProfiles);
  saveOld();assert.equal(runtime.updateOrigin(),updateOrigin);
  assert.deepEqual(preferences(app).state.syncProfiles,syncProfiles,'recover oversized dev.11 snapshots after an old-core save');
  const previous=JSON.stringify({...desktopFields,syncProfiles});
  fs.writeFileSync(desktop,previous);assert.ok(Buffer.byteLength(previous)>4<<20);assert.equal(runtime.updateOrigin(),'');
  fs.mkdirSync(desktop+'.new');
  const prefs=preferences(app);
  assert.deepEqual(prefs.state.syncProfiles,syncProfiles);
  assert.equal(fs.readFileSync(desktop,'utf8'),previous,'failed migration must preserve the legacy file');
  fs.rmdirSync(desktop+'.new');
  const migrated=preferences(app);
  assert.equal(runtime.updateOrigin(),updateOrigin);
  assert.ok(fs.statSync(desktop).size<4<<20);assert.equal(read().syncProfiles[syncSource].deviceId,'device-1');
  migrated.save({notices:false});saveOld();
  assert.equal(runtime.updateOrigin(),updateOrigin);
  const slot=read().syncProfiles[syncSource].snapshotSlot;
  const snapshot=n=>path.join(large,`sync-snapshots-${n}.json`);
  fs.renameSync(snapshot(slot),snapshot(slot)+'.offline');
  const unavailable=preferences(app);
  unavailable.save({notices:true});assert.equal(read().syncProfiles[syncSource].snapshotSlot,slot);
  assert.throws(()=>unavailable.save({syncProfiles:{}}));
  fs.renameSync(snapshot(slot)+'.offline',snapshot(slot));
  const after=preferences(app);
  assert.deepEqual(after.state.syncProfiles,syncProfiles);assert.equal(after.state.syncSource,syncSource);
  fs.mkdirSync(snapshot(1-slot)+'.new');
  assert.throws(()=>after.save({syncProfiles,syncSource:''}));
  assert.equal(after.state.syncSource,syncSource);
  fs.rmdirSync(snapshot(1-slot)+'.new');
  fs.mkdirSync(desktop+'.new');
  assert.throws(()=>after.save({syncProfiles:partial,syncSource:''}));
  assert.throws(()=>after.save({syncProfiles:{...syncProfiles,[syncSource]:{...partial[syncSource],enabled:false}}}));
  fs.rmdirSync(desktop+'.new');
  assert.deepEqual(preferences(app).state.syncProfiles,syncProfiles,'a failed pointer write must not change the active snapshot');
  after.save({syncProfiles:partial});
  assert.deepEqual(read().syncProfiles,partial);
  assert.deepEqual(preferences(app).state.syncProfiles,partial);
  after.save({syncProfiles:{},syncSource:''});
  assert.deepEqual(preferences(app).state.syncProfiles,{});
  assert.ok(!fs.readdirSync(large).some(name=>/^sync-(?:profiles|snapshots)-/.test(name)));
  after.save({syncProfiles,syncSource});
  assert.equal(runtime.updateOrigin(),updateOrigin);assert.deepEqual(preferences(app).state.syncProfiles,syncProfiles);
  const deleted=Object.keys(syncProfiles)[0];
  saveOld(p=>{delete p[deleted];p[syncSource].groups.sites=false});
  const recovered=preferences(app);
  assert.ok(!Object.hasOwn(recovered.state.syncProfiles,deleted),'do not restore a deleted account from a shared snapshot');
  assert.equal(recovered.state.syncProfiles[syncSource].groups.sites,false);
  assert.deepEqual(recovered.state.syncProfiles[Object.keys(syncProfiles)[2]],syncProfiles[Object.keys(syncProfiles)[2]]);
  assert.ok(read().syncProfiles[syncSource].base,'a deletion in dev.9 leaves enough space to inline all remaining snapshots');
  recovered.save({updateOrigin:''});assert.equal(runtime.updateOrigin(),'','explicit removal must still deny all sources');
}finally{fs.rmSync(large,{recursive:true,force:true})}

for(const mac of [false,true])for(const value of [...Object.values(defaults),'Alt+F10','CommandOrControl+Alt+Shift+3']){
  assert.equal(accelerator(descriptor(value,mac),mac),value);
}
assert.equal(descriptor(defaults.newChat,true).label,'⌘N');
assert.equal(accelerator({code:'KeyN',meta:true},false),undefined);
assert.ok(!validKeys({...defaults,settings:defaults.newChat}));
const held=new Set();let blocked='CommandOrControl+Shift+J';
const registry={register(k){if(blocked===k||held.has(k))return false;held.add(k);return true},unregister:k=>held.delete(k)};
const prefs={state:{keys:defaults,rememberMain:true},save(values){Object.assign(this.state,values)}};
const keys=shortcuts(registry,prefs,()=>{},()=>{});
keys.sync();assert.deepEqual([...held],[defaults.toggle]);
const assign=(key,value)=>keys.change({key,...descriptor(value)});
assert.match(keys.replace({...defaults,toggle:blocked}),/占用/);assert.ok(held.has(defaults.toggle));
assert.match(assign('toggle',blocked),/占用/);assert.ok(held.has(defaults.toggle));
assert.match(assign('settings','CommandOrControl+W'),/常用操作/);
assert.match(assign('newChat',defaults.settings),/客户端设置/);
assert.equal(assign('toggle','CommandOrControl+Shift+B'),undefined);
assert.ok(!held.has(defaults.toggle));
keys.suspend('remote',true);keys.suspend('recording',true);keys.suspend('remote',false);assert.equal(held.size,0);
blocked=prefs.state.keys.toggle;
keys.suspend('recording',false);assert.ok(keys.warning);
keys.change(null);assert.equal(keys.warning,'');assert.deepEqual([...held],[defaults.toggle]);
keys.close();assert.equal(held.size,0);

const left={id:22,scaleFactor:1.25,workArea:{x:-1600,y:30,width:1600,height:970}};
const right={id:77,scaleFactor:1,workArea:{x:0,y:0,width:1350,height:750}};
const bounds={x:-1300,y:165,width:1000,height:700};
const layout={bounds,area:left.workArea,displayId:left.id,maximized:true};
assert.deepEqual(fitMain(layout,left),bounds);
assert.deepEqual(fitMain(layout,right),{x:175,y:25,width:1000,height:700});
const scaled={id:22,scaleFactor:2,workArea:{x:-960,y:0,width:960,height:540}};
assert.deepEqual(fitMain(layout,scaled),scaled.workArea);
const screen=Object.assign(new EventEmitter(),{getAllDisplays:()=>[left,right],getPrimaryDisplay:()=>right,getDisplayMatching:()=>left});
prefs.state.layout=layout;
let current={...bounds},max=false;
const win=Object.assign(new EventEmitter(),{isDestroyed:()=>false,isVisible:()=>false,isMinimized:()=>false,isFullScreen:()=>false,isMaximized:()=>max,
  getNormalBounds:()=>current,getBounds:()=>current,setBounds:value=>{current=value},maximize:()=>{max=true},unmaximize:()=>{max=false}});
const options={minWidth:460,minHeight:360};
const controller=mainLayout(options,right,screen,prefs)(win);
assert.equal(options.x,bounds.x);assert.ok(!max);
win.emit('show');win.emit('hide');assert.ok(max&&prefs.state.layout.maximized);
controller.reset();assert.equal(prefs.state.layout.maximized,false);assert.equal(current.width,1240);
prefs.state.rememberMain=false;
current=bounds;win.emit('move');win.emit('closed');assert.equal(prefs.state.layout.bounds.width,1240);
assert.equal(screen.listenerCount('display-added'),0);

// Windows Snap can finish with 'moved'/'resized' and no more normal moves before quitting.
const tiled={x:-1600,y:30,width:800,height:970};
const snapped=Object.assign(new EventEmitter(),{isDestroyed:()=>false,isVisible:()=>false,isMinimized:()=>false,isFullScreen:()=>false,isMaximized:()=>false,
  getBounds:()=>current,setBounds:value=>{current=value}});
const deskPrefs={state:{rememberMain:true,layout:{...layout,maximized:false}},save: prefs.save};
current=bounds;
mainLayout({...options},right,screen,deskPrefs)(snapped);
snapped.emit('show');current=tiled;snapped.snapped=true;snapped.emit('resize');snapped.emit('moved');snapped.emit('close');snapped.emit('closed');
const reopen={minWidth:460,minHeight:360};
mainLayout(reopen,right,screen,deskPrefs);
for(const key of Object.keys(tiled))assert.equal(reopen[key],tiled[key],'restore snapped '+key);
assert.equal(screen.listenerCount('display-added'),0);
current=bounds;

// Cocoa can report isVisible() while the window is occluded and no 'show' was emitted.
const obscured=Object.assign(new EventEmitter(),{isDestroyed:()=>false,isMinimized:()=>false,isFullScreen:()=>false,isMaximized:()=>false,
  getBounds:()=>current,setBounds:value=>{current=value},isVisible:()=>true});
const quiet={state:{rememberMain:true},save:prefs.save};
const lifecycle=mainLayout({...options},left,screen,quiet)(obscured);
obscured.emit('resize');obscured.emit('hide');assert.equal(quiet.state.layout,undefined);
lifecycle.reveal();current=tiled;obscured.emit('resize');obscured.emit('close');obscured.emit('closed');
assert.deepEqual(quiet.state.layout?.bounds,tiled,'occluded windows must save their actual visible rectangle');
current=bounds;

// A silent attachment download creates and destroys a viewer without ever showing it.
const aux={state:{rememberAux:true,windowLayouts:{file:{...layout,maximized:false}}},save:prefs.save};
const fileOptions=()=>({x:120,y:90,width:680,height:510,minWidth:460,minHeight:360});
const viewer=fileOptions();
const hidden=auxiliaryLayout('file',viewer,screen,aux)(obscured);
assert.equal(viewer.x,bounds.x);
current=tiled;hidden.settle();obscured.emit('closed');
assert.deepEqual(aux.state.windowLayouts.file.bounds,bounds);
const link=fileOptions();aux.state.rememberAux=false;
auxiliaryLayout('file',link,screen,aux)(snapped);assert.deepEqual(link,fileOptions());
snapped.emit('show');current=tiled;snapped.emit('move');snapped.emit('closed');
assert.deepEqual(aux.state.windowLayouts.file.bounds,bounds);
aux.state.rememberAux=true;
const unplugged=fileOptions();
auxiliaryLayout('file',unplugged,{getAllDisplays:()=>[right],getDisplayMatching:()=>right},aux);
assert.deepEqual([unplugged.x,unplugged.y],[175,25]);
aux.state.windowLayouts.login={...layout};
const fixed={x:20,y:80,width:430,height:454,resizable:false};
auxiliaryLayout('login',fixed,screen,aux);assert.deepEqual([fixed.width,fixed.height],[430,454]);
assert.equal(screen.listenerCount('display-removed'),0);
current=bounds;

// The cursor and the last saved auxiliary layout are both on the other monitor.
{
  let owner={x:142,y:67,width:1030,height:620},hidden=false,minimized=false;
  const host={getBounds:()=>owner,getNormalBounds:()=>owner,isVisible:()=>!hidden,isMinimized:()=>minimized};
  const monitors=Object.assign(new EventEmitter(),{getAllDisplays:()=>[left,right],getDisplayMatching:rect=>rect.x<0?left:right,
    getCursorScreenPoint:()=>({x:-50,y:60}),getDisplayNearestPoint:()=>left});
  const region=popupRegion(monitors,host),size={width:440,height:350};
  assert.deepEqual(popupBounds(region,size,'login'),{...size,x:437,y:202});
  assert.deepEqual(popupBounds(region,size,'downloads'),{...size,x:716,y:321});
  assert.deepEqual(popupBounds(region,size,'notifications'),{...size,x:716,y:321});
  const opts=fileOptions(),pref={state:{windowLayouts:{file:{...layout,bounds:{...bounds,...size}}},rememberAux:true},save:prefs.save};
  const restoreTool=(id,displays=monitors)=>{
    const options=fileOptions();
    auxiliaryLayout('page',options,displays,pref,'@inner-'+id,()=>host,true,true);
    return Object.fromEntries(['x','y','width','height'].map(k=>[k,options[k]]));
  };
  pref.state.windowLayouts['page:@inner-alpha']={...layout,maximized:false};
  assert.deepEqual(restoreTool('alpha'),bounds,'independent app restores on its own screen');
  assert.deepEqual(restoreTool('beta'),{x:317,y:122,width:680,height:510},'a different app starts at the owner');
  assert.deepEqual(restoreTool('alpha',{...monitors,getAllDisplays:()=>[right]}),{x:175,y:25,width:1000,height:700});
  assert.deepEqual(restoreTool('alpha',{...monitors,getAllDisplays:()=>[right,scaled]}),scaled.workArea);
  pref.state.rememberAux=false;
  assert.deepEqual(restoreTool('alpha'),restoreTool('beta'));
  pref.state.rememberAux=true;
  const bind=auxiliaryLayout('file',opts,monitors,pref,'',()=>host);
  assert.deepEqual([opts.x,opts.y,opts.width,opts.height],[427,197,460,360]);
  let placed={...opts};
  const popup=Object.assign(new EventEmitter(),{isDestroyed:()=>false,isMinimized:()=>false,isFullScreen:()=>false,isMaximized:()=>false,
    setMinimumSize(){},getBounds:()=>placed,setBounds:b=>placed=b,show(){this.emit('show')},isVisible:()=>true});
  bind(popup);showWindow(popup);placed.x=18;showWindow(popup);assert.equal(placed.x,18,'focus must not undo a manual move');
  owner={x:-1550,y:45,width:1200,height:880};showWindow(popup);
  assert.deepEqual(placed,{x:-1180,y:305,width:460,height:360});
  popup.emit('closed');assert.equal(monitors.listenerCount('display-removed'),0);
  minimized=true;assert.equal(popupRegion(monitors,host).area,left.workArea);
  minimized=false;hidden=true;assert.equal(popupRegion(monitors,host).area,left.workArea);
  hidden=false;owner={x:-1750,y:0,width:450,height:300};
  assert.deepEqual(popupBounds(popupRegion(monitors,host),size,'settings'),{...size,x:-1600,y:30});
  assert.equal(popupRegion(monitors,null).area,left.workArea);
}

// Disabling memory must not disable native pixel fitting or overwrite the last manual size.
const url='https://ob.test/servers?desktop=demo';
const desktopOptions=()=>({width:1240,height:820,minWidth:460,minHeight:360});
Object.assign(win,{isKiosk:()=>false,getContentBounds:()=>current,webContents:{getZoomFactor:()=>1}});
const report=desktopWindow(url,desktopOptions(),right,prefs)(win,screen);
report({width:1250,height:750,padX:0,padY:38,protocol:'native'});
current={width:900,height:500};win.emit('resized');win.emit('close');
const remembered=desktopOptions();desktopWindow(url,remembered,right,prefs);assert.equal(remembered.width,900);
prefs.state.rememberDesktop=false;
const clean=desktopOptions();desktopWindow(url,clean,right,prefs);assert.equal(clean.width,1240);
current={width:680,height:420};win.emit('resized');win.emit('close');
prefs.state.rememberDesktop=true;
const again=desktopOptions();desktopWindow(url,again,right,prefs);assert.equal(again.width,900);

const filter={completed:false,waiting:false,failed:true,display:'22',position:'top-left'};
const notices=new Notices({screen},()=>{},filter);
const shown=[];notices.show=data=>shown.push(data.body);
for(const [index,kind] of ['completed','partial','failed','error','interrupted','waiting'].entries())
  notices.push({conversationUuid:'test',kind,interactionId:'demo',version:index+1},true,{isFocused:()=>false});
assert.deepEqual(shown,['任务执行失败','任务执行失败','任务已中断']);
notices.queue=[{win}];notices.arrange();assert.equal(current.x,-1586);assert.equal(current.y,48);
filter.display='99';filter.position='bottom-right';notices.arrange();assert.equal(current.x,994);assert.equal(current.y,650);
console.log('PASS: local preferences, login flags, shortcut conflicts, monitor migration, desktop size and notice filters');
