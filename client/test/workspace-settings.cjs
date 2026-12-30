// Electron fixture: real file/preload/IPC surfaces with disposable data and no live controller.
'use strict';
const {app,BrowserWindow,nativeTheme,session}=require('electron');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const assert=require('node:assert/strict');
const {settingsWindow}=require('../src/settings-window.cjs');
const {profile}=require('../src/workspaces.cjs');
const {controllerOrigin}=require('../src/policy.cjs');
const root=process.env.OBD_FIXTURE_DIR;
if(!root||!path.isAbsolute(root)||fs.readdirSync(root).length)throw Error('OBD_FIXTURE_DIR must be an empty directory');
app.setPath('appData',root);app.setPath('userData',root);app.setPath('sessionData',root);
app.on('window-all-closed',()=>{});
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check){for(let i=0;i<100;i++){if(await check())return;await pause(45)}throw Error('timeout '+check)}
let win;
function windowFor(options,preload,extra){
  win=new BrowserWindow({show:false,frame:false,autoHideMenuBar:true,...options,webPreferences:{...extra,
    sandbox:true,contextIsolation:true,nodeIntegration:false,preload:path.resolve(__dirname,'../src',preload)}});
  win.webContents.on('console-message',event=>{if(event.level==='error')console.error(event.message)});
  return win;
}
const js=script=>win.webContents.executeJavaScript(script);
const visible=selector=>until(()=>js(`!!document.querySelector(${JSON.stringify(selector)})?.getClientRects().length`));
async function click(selector){
  await visible(selector);
  const point=await js(`(()=>{const b=document.querySelector(${JSON.stringify(selector)});b.scrollIntoView({block:'nearest'});
    const r=b.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
  for(const type of ['mouseDown','mouseUp'])win.webContents.sendInputEvent({type,...point,button:'left',clickCount:1});
  await pause(90);
}
async function capture(name){
  await pause(160);
  assert.equal(await js(`document.body.scrollWidth<=innerWidth&&[...document.querySelectorAll('main,form')].every(el=>el.scrollWidth<=el.clientWidth)`),true,name);
  fs.writeFileSync(path.join(root,name+'.png'),(await win.webContents.capturePage()).toPNG());
}
async function login(){
  nativeTheme.themeSource='light';
  windowFor({width:430,height:600},'local-preload.cjs');
  let request,ready=false;
  win.webContents.ipc.on('obd:login-ready',()=>{ready=true});
  win.webContents.ipc.handle('login',(_e,method,address,options)=>{
    assert.ok(ready,'the offline form must be usable before a login or resume can replace it');
    request={method,address,options};
    try{profile(controllerOrigin(address),options,[])}catch(e){return {error:e.message}}
    return {code:'AB24'};
  });
  await win.loadFile(path.resolve(__dirname,'../ui/login.html'));
  const render=data=>win.webContents.send('obd:render',{canChangeSource:true,...data});
  render({first:true});win.show();await until(()=>win.isFocused()&&ready);
  await capture('first');
  assert.equal(await js(`document.querySelector('form').clientHeight>=document.querySelector('form').scrollHeight`),true);
  assert.equal(await js('document.getElementById("source").disabled'),true);
  await js(`document.querySelector('#origin').value='work.example.org';document.querySelector('.main').click()`);
  await visible('#pending');
  assert.deepEqual(request.options,{name:'work',icon:'briefcase',autoConnect:true,keepAlive:true,source:false});
  await click('#cancel');
  nativeTheme.themeSource='dark';render({first:false});
  await js(`const originInput=document.querySelector('#origin');originInput.value='daily.example.org';originInput.dispatchEvent(new Event('input'))`);
  await click('[value=home]');await click('#autoConnect');await click('#source');await capture('add');
  assert.equal(await js(`document.querySelector('#name').value`),'daily');
  request=null;await click('.main');await visible('dialog[open]');assert.equal(request,null);
  await click('#confirm');await visible('#pending');
  assert.deepEqual(request.options,{name:'daily',icon:'home',autoConnect:false,keepAlive:true,source:true});
  await capture('pin');
  render({origin:'https://daily.example.org',profile:request.options,source:true});await visible('#setup');
  assert.equal(await js(`document.querySelector('#origin').readOnly&&document.querySelector('#source').disabled`),true);
  await js(`document.querySelector('#name').value='👩‍💻';document.querySelector('.main').click()`);
  await visible('#status');assert.equal(await js(`document.activeElement.id`),'name');
  assert.equal(request.options.source,false,'a checked read-only source is not a new selection');
  win.destroy();
}
const server=http.createServer((_,res)=>res.end(`<script>obdSettings.connect(r=>{window.route=r;obdSettings.rendered(r.serial)})</script>`));
async function run(){
  await login();
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const current='http://127.0.0.1:'+server.address().port,other='https://example.org';
  const items=[{...profile(current,{name:'工作'},[]),version:'1.0.0',latest:'1.0.2',online:true,unread:12},
    {...profile(other,{name:'测试长名称 <example>',icon:'flask'},[]),version:'1.0.1',online:true,detached:true},
    {...profile('https://home.example.org',{name:'日常',icon:'home',keepAlive:false},[]),expired:true,online:false}];
  const snapshot={current,source:current,deviceOrigin:other,canChangeSource:true,items,publicBytes:null};
  const calls=[];
  const opts={windowFor,prefs:require('../src/preferences.cjs').preferences(app),hotkeys:{suspend(){}},dark:()=>false,
    updates:{snapshot:()=>({version:'1.0.0',runtime:1,state:'idle'}),subscribe:()=>()=>{}},
    controller:()=>({theme:'auto',status:{state:'online',version:'1.0.0'},connection}),
    workspaces:()=>snapshot,quitting:()=>false,checkEditor:async()=>false,
    async apply(name,value){
      assert.equal(name,'workspace');calls.push(value);await pause(30);
      if(value.action==='edit'){
        try{Object.assign(items[0],profile(current,value,items))}catch(e){return {error:e.message}}
      }
      if(value.action==='source')snapshot.source=value.origin;
      if(value.action==='cacheSizes')setTimeout(()=>{
        snapshot.publicBytes=2<<20;items.forEach((item,i)=>{item.cacheBytes=(i+1)<<20});api.publish();
      },70);
    }};
  const connection={origin:current,session:session.fromPartition('workspace-test')};
  const api=settingsWindow(opts);api.open('workspaces');await until(()=>api.visible()&&api.focused());
  assert.equal(win.getTitle(),'工作 · 设置');await capture('manager');
  const row=(n,action)=>`.workspace-row:nth-child(${n}) [data-workspace-action=${action}]`;
  await click(row(2,'merge'));assert.deepEqual(calls.at(-1),{action:'merge',origin:other});
  await click(row(1,'more'));await capture('menu');
  assert.equal(await js(`document.querySelector('.workspace-menu:popover-open').getBoundingClientRect().right===document.querySelector('[data-workspace-action=more]').getBoundingClientRect().right`),true);
  await click(row(1,'edit'));
  const save=async name=>{await js(`document.querySelector('#workspaceName').value=${JSON.stringify(name)}`);await click('#workspaceSubmit')};
  await save('日常');await visible('#workspaceError');assert.match(await js(`document.querySelector('#workspaceError').innerText`),/名称/);
  await capture('edit');await click('#workspaceMarks [value=server]');await click('#workspaceKeep');await save('工作主控');
  await until(()=>win.getTitle()==='工作主控 · 设置');
  assert.deepEqual(calls.at(-1),{action:'edit',origin:current,name:'工作主控',icon:'server',autoConnect:true,keepAlive:false});
  await click(row(1,'more'));await click(row(1,'remove'));await click('#workspaceSubmit');await visible('#about');
  assert.equal(calls.some(call=>call.action==='remove'),false);
  const change=`const select=document.querySelector('#updateOrigin');select.value=${JSON.stringify(other)};select.dispatchEvent(new Event('change'))`;
  await js(`{${change}}`);await click('#workspaceCancel');assert.equal(snapshot.source,current);
  await js(`{${change}}`);await click('#workspaceSubmit');await until(()=>snapshot.source===other);
  snapshot.canChangeSource=false;api.publish();await until(()=>js(`document.querySelector('#updateOrigin').disabled`));
  await capture('about');await click('#versionList .row:nth-child(2) button');assert.deepEqual(calls.at(-1),{action:'version',origin:other});
  assert.equal(win.getTitle(),'工作主控 · 设置');
  api.open('cache');await until(()=>js(`document.querySelector('#cacheTotal').textContent==='8 MB'`));await capture('cache');
  await click('#cacheList .row:nth-child(2) button');await click('#workspaceSubmit');assert.deepEqual(calls.at(-1),{action:'clearCache',origin:other});
  await click('#clearAllCache');await click('#workspaceSubmit');assert.deepEqual(calls.at(-1),{action:'clearCache',origin:''});
  nativeTheme.themeSource='light';win.setContentSize(390,590);
  for(const tab of ['cache','about','workspaces']){api.open(tab);await capture(tab+'-small')}
  await click(row(1,'more'));await click(row(1,'edit'));await capture('edit-small');await click('#workspaceCancel');
  await click('#navToggle');await capture('rail');await click('[data-section=notifications]');await visible('#notifications');
  win.setMinimumSize(320,360);win.setContentSize(320,420);api.open('workspaces');await capture('compact');
  assert.equal(await js(`document.querySelector('#pairDevice').hidden`),true);
  snapshot.deviceOrigin='';api.publish();await click('#pairDevice');assert.deepEqual(calls.at(-1),{action:'pair',origin:current});
  win.setContentSize(390,590);
  api.open('controller-version');await until(()=>api.contents()?.executeJavaScript(`window.route?.section==='controller-version'`));
  assert.equal(await api.contents().executeJavaScript(`'workspaces' in window.route||!!window.settings`),false);
  await capture('scope');api.destroy();await until(()=>win.isDestroyed());assert.ok(!api.visible()&&!api.focused()&&!api.contents());
  const legacy=settingsWindow({...opts,workspaces:undefined});legacy.open('about');await until(()=>legacy.visible());
  assert.equal(await js(`document.querySelector('[data-section=workspaces], [data-section=cache]')===null`),true);
  await visible('#legacyVersion');legacy.destroy();
  const empty=settingsWindow({...opts,controller:()=>({}),workspaces:()=>({...snapshot,current:'',items:[],source:'',deviceOrigin:''})});
  empty.open('workspaces');await until(()=>empty.focused());await click('#addWorkspace');assert.equal(calls.at(-1).action,'add');empty.destroy();
}
app.whenReady().then(run).then(()=>{console.log('PASS: profile login, local settings IPC, update source, cache, owner and legacy UI');app.exit(0)},e=>{console.error(e);app.exit(1)});
