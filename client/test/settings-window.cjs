// Electron entry point. Disposable profile, loopback HTML and simulated OS shortcuts/updater only.
const {app,BrowserWindow,dialog,Tray,screen,nativeTheme}=require('electron');
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const assert=require('node:assert/strict');
const root=process.env.OBD_FIXTURE_DIR;
if(!root||!path.isAbsolute(root)||fs.readdirSync(root).length)throw Error('OBD_FIXTURE_DIR must be an empty temp directory');
const profile=path.join(root,'profile');
fs.mkdirSync(profile);
app.setPath('appData',root);app.setPath('userData',profile);app.setPath('sessionData',profile);
const prefs=()=>JSON.parse(fs.readFileSync(path.join(profile,'desktop.json')));
const held=new Map(),calls=[],subscribers=new Set();
let menu,answer=0,question,quitting=false;
const register=(key,callback)=>{
  if(held.has(key)||key==='CommandOrControl+Shift+P')return false;
  held.set(key,callback);return true;
};
const shortcutModule=require('../src/shortcuts.cjs'),{shortcuts}=shortcutModule;
shortcutModule.shortcuts=(_, ...args)=>shortcuts({register,unregister:key=>held.delete(key)},...args);
Tray.prototype.setContextMenu=current=>{menu=current};
app.setLoginItemSettings=()=>assert.fail('real login item');
app.requestSingleInstanceLock=()=>assert.fail('second lock');
app.on('will-quit',event=>{event.preventDefault();quitting=true});
dialog.showMessageBox=async(_,options)=>{question=options;return {response:answer}};
const clearMeter={received:0,total:0,packageUpdate:false,canInstall:false,verifying:false};
const update={...clearMeter,version:'1.2.3-dev.8',sha256:'a'.repeat(64),runtime:1,dev:false,canDev:true,auto:false,state:'offline',
  target:'',notes:'',message:'',previous:'1.2.2',pending:'',installerUrl:''};
function emit(changes){Object.assign(update,changes);for(const f of subscribers)f({...update})}
const fake={version:update.version,snapshot:()=>({...update}),subscribe(fn){subscribers.add(fn);return ()=>subscribers.delete(fn)},
  developmentKey:()=>update.dev?'fixture-only':null,canChangeSource:()=>!['checking','downloading','pending'].includes(update.state),
  prepareQuit:async()=>null,healthy:()=>calls.push('healthy'),connect:()=>{calls.push('connect');emit({state:'idle'})},
  disconnect:()=>{calls.push('disconnect');emit({state:'offline'})},async action(name,value){
    calls.push(name);
    if(name==='pause'||name==='resume')emit({paused:name==='pause'});
    if(name==='check')emit({state:'mismatch',target:update.version,notes:'<script>alert(1)</script>'});
    if(name==='download'||name==='rollback')emit({state:'pending',pending:name==='download'?update.target:update.previous});
    if(name==='cancel'&&value===update.pendingId)emit({state:'idle',pending:'',pendingId:'',canCancel:false});
    if(['dev','auto'].includes(name))emit({[name]:value});
    return fake.snapshot();
  }};
globalThis.__obdRuntime={};
require.cache[require.resolve('../src/updates.cjs')]={loaded:true,exports:fake};
const server=http.createServer((req,res)=>{
  if(['/api/auth/session','/api/auth/mode'].includes(req.url)){
    res.setHeader('Content-Type','application/json');return res.end('{"ok":true,"mode":"controller","chatId":123}');
  }
  if(req.url==='/api/client/development'){
    assert.equal(req.headers['x-openbear-development-key'],'fixture-only');
    res.setHeader('Content-Type','application/json');
    return res.end(JSON.stringify({version:fake.version,runtimeVersion:fake.version,sha256:update.sha256,files:['win-x64.exe','unlisted.exe']}));
  }
  res.setHeader('Content-Type','text/html; charset=utf-8');
  if(req.url==='/settings?desktop=1')return res.end(`<!DOCTYPE html><button id="tryLogout" onclick="obdSettings.logout()">退出</button>
    <script>obdSettings.connect(route=>{window.route=route;obdSettings.rendered(route.serial)})</script>`);
  res.end(`<!DOCTYPE html><div id="app"><div class="app-main"><button id="clientSettings" onclick="obd.openSettings()">客户端</button><button id="clientUpdate" onclick="obd.openClientUpdate()">客户端更新</button>
    <button id="newPanel" onclick="obd.openUnifiedSettings('extra-panel','ignored')">新分区</button></div></div>`);
});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<100;i++){const value=await fn();if(value)return value;await pause(55)}throw Error('timeout: '+fn)}
const find=url=>BrowserWindow.getAllWindows().find(w=>w.isVisible()&&w.webContents.getURL().includes(url));
const js=(win,script)=>win.webContents.executeJavaScript(script);
async function capture(win,name){
  await pause(220);
  fs.writeFileSync(path.join(root,name+'.png'),(await win.webContents.capturePage()).toPNG());
}
const mac=process.platform==='darwin';
if(!mac){
  fs.writeFileSync(path.join(profile,'desktop.json'),JSON.stringify({start:true,background:true}));
  process.argv.push('--obd-autostart');
}
async function key(win,keyCode,shift=false){
  win.focus();await until(()=>win.isFocused());
  const modifiers=[mac?'meta':'control',...shift?['shift']:[]];
  for(const type of ['keyDown','keyUp'])win.webContents.sendInputEvent({type,keyCode,modifiers});
  await pause(100);
}
async function click(win,selector){
  win.focus();await until(()=>win.isFocused());
  const point=await js(win,`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.scrollIntoView({block:'nearest'});
    const r=el.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()`);
  for(const type of ['mouseDown','mouseUp'])win.webContents.sendInputEvent({type,...point,button:'left',clickCount:1});
  await pause(110);
}
async function run(){
  await until(()=>calls.includes('healthy'));
  if(!mac){
    assert.equal(find('/login.html'),undefined,'background login must not reveal a window');
    menu.items.find(i=>i.label==='显示 OpenBear').click();
  }
  const auth=await until(()=>find('/login.html'));
  assert.deepEqual(calls,['healthy']);
  assert.equal(held.size,1);
  assert.ok(menu.items.some(i=>i.label.includes(fake.version)));
  const trayListeners=subscribers.size;
  assert.equal(trayListeners,1);
  emit({state:'available'});
  assert.ok(menu.items.some(i=>i.label==='有可用更新…'));
  emit({state:'offline'});
  await key(auth,',');
  const win=await until(()=>find('/settings.html'));
  const read=src=>js(win,src),tap=selector=>click(win,selector);
  await until(()=>read('document.getElementById("notices").checked'));
  const open=()=>menu.items.find(i=>i.label==='客户端设置…').click();
  open();open();assert.equal(BrowserWindow.getAllWindows().length,2);
  assert.equal(subscribers.size,trayListeners+1);
  assert.equal(await read('typeof require+typeof obd+typeof desktop'),'undefinedundefinedundefined');
  assert.equal(await js(auth,'typeof settings'),'undefined');
  assert.equal(await read('document.getElementById("start").disabled'),true);
  assert.deepEqual(await read(`Array.from(document.querySelectorAll('nav [data-section]:not([hidden])'),b=>b.textContent)`),
    ['主控管理','通用','外观','通知','快捷键','存储与缓存','关于与更新']);
  assert.deepEqual(await read(`Array.from(document.querySelector('#duration').options,o=>o.label)`),
    ['3 秒','5 秒','8.5 秒（默认）','15 秒','30 秒']);
  assert.equal(await read(`document.querySelector('#closeMode').selectedOptions[0].label`),mac?'隐藏主窗口':'隐藏到托盘');
  assert.deepEqual(await read(`Array.from(document.querySelector('#display').options,o=>o.label)`),
    ['鼠标所在屏幕','主显示器','主窗口所在屏幕',...screen.getAllDisplays().map((d,i)=>`${i+1} · ${d.label||'显示器'} (${d.size.width} × ${d.size.height})`)]);
  assert.equal(await read(`!!document.querySelector('[data-section="extra-panel"]')`),false);
  await capture(win,'offline');
  assert.equal(await read('document.querySelector("#rememberAux").checked'),true);
  await tap('#rememberAux');assert.equal(prefs().rememberAux,false);
  await tap('#rememberAux');assert.equal(prefs().rememberAux,true);
  await tap('#rememberDesktop');assert.equal(prefs().rememberDesktop,false);
  await key(win,'F');await until(()=>read(`document.activeElement.id==='query'`));
  await win.webContents.insertText('停留时间');
  await until(()=>read(`document.querySelectorAll('nav [data-section]:not([hidden])').length===1`));
  await tap('[data-section=notifications]');await tap('#failed');assert.equal(prefs().failed,false);
  await tap('#notices');assert.equal(prefs().notices,false);
  assert.equal(menu.items.find(i=>i.label==='桌面通知').checked,false);
  assert.equal(await read('document.querySelector("#waiting").disabled'),true);
  await tap('#notices');
  await read(`for(const [id,value] of [['duration','3000'],['position','top-left'],['display','primary']]){
     const el=document.getElementById(id);el.value=value;el.dispatchEvent(new Event('change'))}`);
  await until(()=>prefs().position==='top-left'&&prefs().display==='primary');
  await tap('[data-command=test]');
  const toast=await until(()=>find('/notice.html'));
  assert.equal(toast.isFocused(),false);
  const area=screen.getPrimaryDisplay().workArea;
  assert.equal(toast.getBounds().x,area.x+14);
  await js(toast,`document.body.dispatchEvent(new MouseEvent('mouseenter'))`);
  await capture(win,'notices');await capture(toast,'test-notification');
  await pause(3100);assert.ok(!toast.isDestroyed(),'hover keeps toast');
  await js(toast,`document.body.dispatchEvent(new MouseEvent('mouseleave'))`);
  await until(()=>toast.isDestroyed());
  await tap('[data-section=shortcuts]');await tap('[data-key=toggle]');
  assert.equal(held.size,0);
  await key(win,'P',true);assert.ok(held.has('CommandOrControl+Shift+Space'));
  assert.match(await read('document.querySelector("#feedback").textContent'),/占用/);
  await tap('[data-key=settings]');await key(win,'N');assert.equal(prefs().keys.settings,'CommandOrControl+,');
  await tap('[data-key=settings]');await key(win,'J',true);assert.equal(prefs().keys.settings,'CommandOrControl+Shift+J');
  await tap('[data-key=newChat]');await key(win,'B',true);assert.equal(prefs().keys.newChat,'CommandOrControl+Shift+B');
  const desktop=screen.getDisplayMatching(win.getBounds()).workArea;
  win.setBounds({x:desktop.x+54,y:desktop.y+46,width:730,height:520});await pause(100);
  const placement=win.getBounds();
  open();assert.deepEqual(win.getBounds(),placement);
  await key(win,'W');await until(()=>win.isDestroyed());assert.equal(subscribers.size,trayListeners);
  await key(auth,',');assert.equal(find('/settings.html'),undefined);
  assert.deepEqual(prefs().windowLayouts.settings.bounds,placement);
  await key(auth,'J',true);const again=await until(()=>find('/settings.html'));
  // X11 reparents a window between show and focus, briefly reporting the WM's title bar offset.
  await until(()=>again.isFocused());
  assert.deepEqual(again.getBounds(),{...placement,x:desktop.x+Math.floor((desktop.width-placement.width)/2),
    y:desktop.y+Math.floor((desktop.height-placement.height)/2)});
  nativeTheme.themeSource='dark';await capture(again,'general-dark');
  await click(again,'[data-section=shortcuts]');await capture(again,'shortcuts-dark');
  await click(again,'[data-command=resetKeys]');assert.equal(prefs().keys.settings,'CommandOrControl+,');
  again.close();await until(()=>again.isDestroyed());
  const origin='http://127.0.0.1:'+server.address().port;
  await js(auth,`document.getElementById('origin').value=${JSON.stringify(origin)};document.querySelector('.main').click()`);
  const main=await until(()=>find(origin+'/'));await until(()=>calls.includes('connect'));
  const web=script=>js(main,script);
  assert.equal(await web('obd.version'),fake.version);assert.ok((await web('navigator.userAgent')).includes(fake.version));
  assert.equal(await web('typeof window.settings+typeof obd.update+typeof obd.change'),'undefinedundefinedundefined');
  await web('obd.openSettings()');await pause(100);assert.equal(find('/settings.html'),undefined);
  await until(()=>web(`obd.clientUpdate()?.state==='idle'`));
  await web(`window.updateCount=0;window.addEventListener('obd:client-update',()=>window.updateCount++)`);
  emit({state:'available',target:'1.2.4'});
  await until(()=>web(`window.updateCount===1`));
  assert.deepEqual(await web('obd.clientUpdate()'),{state:'available',target:'1.2.4',...clearMeter});
  const offered=await until(()=>find('/notice.html'));
  offered.close();await until(()=>offered.isDestroyed());
  await click(main,'#clientUpdate');
  const about=await until(()=>find('/settings.html'));
  await until(()=>js(about,'!document.getElementById("about").hidden'));
  const transfer={state:'downloading',target:'1.2.4',received:5<<20,total:20<<20,packageUpdate:true,canInstall:true,verifying:false};
  emit({...transfer,file:'/not-for-renderer'});
  await until(()=>web('obd.clientUpdate()?.received===5*1024*1024'));
  assert.deepEqual(await web('obd.clientUpdate()'),transfer);
  await until(()=>js(about,`document.getElementById('updatePercent').textContent==='25%'`));
  await capture(about,'install-progress');
  await click(about,'[data-command=check]');
  assert.equal(update.paused,true);
  assert.equal(await web('obd.clientUpdate().paused'),true);
  assert.equal(await js(about,`document.querySelector('[data-command=check]').textContent`),'继续下载');
  await click(about,'[data-command=check]');assert.equal(update.paused,false);
  emit({...clearMeter,state:'idle',target:''});
  assert.ok(!calls.includes('restart'));about.close();await until(()=>about.isDestroyed());
  emit({state:'idle',target:''});main.focus();await until(()=>main.isFocused());
  await click(main,'#clientSettings');
  const local=await until(()=>find('/settings.html'));
  const press=selector=>click(local,selector);
  assert.notEqual(main.webContents.session,local.webContents.session);
  await press('[data-section=shortcuts]');await press('[data-key=newChat]');await key(local,'B',true);
  await until(()=>web(`obd.newChatShortcut()?.code==='KeyB' && obd.newChatShortcut()?.shift`));
  await press('[data-section=notifications]');await press('#notices');assert.equal(await web('obd.notificationsEnabled()'),false);
  await press('#notices');
  await web(`obd.activity({kind:'failed',conversationUuid:'id1',version:1})`);await pause(150);assert.equal(find('/notice.html'),undefined);
  await press('[data-section=about]');await press('#auto');assert.equal(update.auto,true);
  emit({canDev:false});
  assert.ok((await js(local,`settings.change('dev',true)`)).error);assert.equal(update.dev,false);
  emit({canDev:true});await until(()=>js(local,`!document.querySelector('#dev').disabled`));
  await press('#dev');assert.equal(update.dev,true);
  emit({state:'runtime',target:'1.2.4'});await until(()=>js(local,`document.querySelector('#message').textContent.includes('安装包')`));
  assert.match(await js(local,`document.querySelector('#message').textContent`),/1\.2\.4/);
  const packageId='e'.repeat(64);
  emit({state:'runtime',packageId,packageBytes:119974647,canInstall:true,packageUpdate:true,changesTrust:true});
  await until(()=>js(local,`document.querySelector('#autoHint').textContent.includes('自动下载')`));
  await until(()=>js(local,`document.getElementById('target').textContent.includes('114')`));
  await capture(local,'package');
  const prior=calls.filter(x=>x==='download').length;
  question=null;answer=0;await press('#updateAction');
  assert.match(question.message,/114\.4/);assert.match(question.detail,/开发通道/);
  assert.equal(calls.filter(x=>x==='download').length,prior);
  answer=1;await press('#updateAction');answer=0;
  assert.equal(calls.filter(x=>x==='download').length,prior+1);
  emit({state:'pending',canCancel:true,pendingId:packageId});
  await until(()=>js(local,`!document.getElementById('cancelUpdate').hidden`));
  await capture(local,'cancel-package');await press('#cancelUpdate');assert.equal(update.pending,'');
  emit({...clearMeter,state:'idle',target:'',packageId:'',changesTrust:false,packageBytes:0});
  await press('[data-command=check]');assert.equal(update.state,'mismatch');
  assert.equal(await js(local,`document.querySelector('#notes').children.length`),0);
  await capture(local,'about');
  await press('#updateAction');assert.equal(update.state,'pending');
  await until(()=>web(`obd.clientUpdate()?.state==='pending'`));
  const ready=await until(()=>find('/notice.html'));
  assert.match(await js(ready,'document.body.textContent'),/重启客户端/);
  await js(ready,`document.querySelector('#open').click()`);
  await until(()=>ready.isDestroyed());
  question=null;
  const restarts=()=>calls.filter(name=>name==='restart').length;
  assert.equal(await js(local,`settings.change('restart')`),null,'scripted action is not a button press');
  await press('#updateAction');assert.equal(restarts(),1);assert.equal(question,null);
  update.pending='1.2.5'; // Click the old rendered action before the next state publish.
  await press('#updateAction');assert.equal(restarts(),1,'do not restart into an unseen version');
  assert.match(await js(local,`document.querySelector('#feedback').textContent`),/版本状态已改变/);
  emit({state:'idle',pending:''});
  assert.equal(await js(local,`settings.change('rollback')`),null);
  assert.match(await js(local,`document.querySelector('#previous').textContent`),/下次启动生效/);
  await press('[data-command=rollback]');assert.equal(update.pending,update.previous);assert.equal(question,null);
  local.close();await until(()=>local.isDestroyed());
  await web(`window.open('/servers?desktop=demo');void 0`);
  const remote=await until(()=>find('desktop=demo'));await until(()=>remote.isFocused());
  assert.equal(held.size,0);assert.equal(await js(remote,'typeof obd'),'undefined');
  await key(remote,',');assert.equal(find('/settings.html'),undefined);
  await click(main,'#clientUpdate');
  const retry=await until(()=>find('/settings.html'));
  await until(()=>js(retry,`!document.querySelector('#about').hidden`));
  await click(retry,'#updateAction');assert.equal(restarts(),1);
  assert.match(question.detail,/1 个远程桌面窗口.*保存/);assert.doesNotMatch(question.detail,/文件传输/);
  answer=1;await click(retry,'#updateAction');assert.equal(restarts(),2);answer=0;
  const bounds=retry.getBounds();retry.setContentSize(390,560);nativeTheme.themeSource='light';
  await js(retry,`document.querySelector('#previous').scrollIntoView({block:'nearest'})`);
  await capture(retry,'about-narrow-light');nativeTheme.themeSource='dark';await capture(retry,'about-narrow-dark');
  retry.setBounds(bounds);await pause(150);retry.close();await until(()=>retry.isDestroyed());
  remote.close();await until(()=>held.size===1);
  main.setBounds({x:60,y:70,width:920,height:610});await until(()=>prefs().layout?.bounds.width===920);
  main.maximize();await until(()=>prefs().layout?.maximized);
  assert.equal(prefs().layout.bounds.width,920);
  main.unmaximize();await until(()=>!prefs().layout?.maximized);
  await key(main,'W');await until(()=>!main.isVisible());assert.ok(!quitting);
  held.values().next().value();await until(()=>main.isVisible());
  open();const reset=await until(()=>find('/settings.html'));
  await click(reset,'[data-command=resetWindow]');assert.notEqual(main.getBounds().width,920);
  await js(reset,`const select=document.querySelector('#closeMode');select.value='quit';select.dispatchEvent(new Event('change'));void 0`);
  await until(()=>prefs().closeMode==='quit');
  await until(()=>web(`document.querySelector('[data-action=close]')?.title==='退出客户端'`));
  // Same process, new front-end catalog: a normal section works but has no local privileges.
  reset.close();await until(()=>reset.isDestroyed());
  const surface=require('../src/surface.cjs'),rules=surface.rules,catalog=rules('settings');
  const extra={id:'extra-panel',title:'新分区',terms:'额外页面'};
  surface.rules=name=>name==='settings'?{...catalog,controller:[...catalog.controller,extra]}:rules(name);
  try{
    await web(`obd.settingsStatus({state:'online',theme:'dark'})`);
    await click(main,'#newPanel');
    const changed=await until(()=>find('/settings.html'));
    const view=await until(()=>changed.contentView.children.find(v=>v.getVisible()&&v.webContents?.getURL()===origin+'/settings?desktop=1'));
    const panel=view.webContents,route=await panel.executeJavaScript('window.route');
    assert.equal(route.section,extra.id);assert.equal(route.setting,'');assert.equal(route.developmentDownloads,false);
    for(const field of ['device','accounts','display','displays','keys','update','preferences','catalog','workspaces'])assert.ok(!Object.hasOwn(route,field));
    assert.equal(await panel.executeJavaScript(`typeof settings+typeof obd+typeof require+typeof nativeSettingsKeys`),'undefinedundefinedundefinedundefined');
    assert.equal(await panel.executeJavaScript(`obdSettings.developmentFiles()`),null);
    const before=question,account={webContents:panel,focus:()=>panel.focus(),isFocused:()=>panel.isFocused()};
    await click(account,'#tryLogout');
    assert.equal(question,before,'a new section cannot request sign-out');
    for(const collapsed of [true,false]){
      await key(account,'B');
      await until(()=>js(changed,`document.querySelector('#sidebar').inert===${collapsed}`));
    }
    await click(changed,'[data-section="client"]');
    await until(()=>panel.executeJavaScript('window.route.developmentDownloads'));
    const listing=await panel.executeJavaScript('obdSettings.developmentFiles()');
    assert.deepEqual(listing,{version:fake.version,runtimeVersion:fake.version,sha256:update.sha256,files:['win-x64.exe']});
    panel.focus();await until(()=>panel.isFocused());
    assert.equal(await panel.executeJavaScript(`obdSettings.downloadDevelopment('a'.repeat(64),'unlisted.exe')`,true),false);
    assert.equal(await panel.executeJavaScript(`obdSettings.downloadDevelopment('b'.repeat(64),'core.asar')`,true),false);
    await click(changed,'[data-section="extra-panel"]');
    await until(()=>panel.executeJavaScript(`window.route.section==='extra-panel'`));
    changed.setContentSize(390,540);await until(()=>js(changed,`document.querySelector('#sidebar').inert`));
    assert.equal(await js(changed,`document.querySelector('#sectionTitle').textContent`),extra.title);
    await click(changed,'#navToggle');await changed.webContents.insertText(extra.terms);
    await until(()=>js(changed,`document.querySelector('nav [data-section]:not([hidden])')?.textContent==='新分区'`));
    await click(changed,'[data-section="extra-panel"]');await until(()=>view.getVisible());
    await panel.executeJavaScript(`window.guard=e=>e.preventDefault();window.addEventListener('beforeunload',guard)`);
    await web(`obd.settingsStatus({state:'offline'})`);await until(()=>!view.getVisible());
    changed.close();await until(()=>question.message.includes('未保存'));
    assert.ok(!changed.isDestroyed(),'the hidden account editor can still veto closing');
    await panel.executeJavaScript(`window.removeEventListener('beforeunload',guard)`);
  }finally{surface.rules=rules}
  main.close();await until(()=>quitting);
  // Assigning the first update source may clear stale updater state before connecting.
  assert.ok(!calls.slice(calls.indexOf('connect')).includes('disconnect'));assert.equal(held.size,0);
}
let ended=false;
function end(error){
  if(ended)return;ended=true;
  if(error)console.error(error);else console.log('PASS: isolated native settings, offline, notices, recording, update IPC, web entry, remote focus, catalog swap, privileged roles and draft guard');
  server.close();app.exit(error?1:0);
}
process.on('uncaughtException',end);process.on('unhandledRejection',end);
setTimeout(()=>end(Error('settings timeout')),45000);
require('../src/main.cjs');
server.listen(0,'127.0.0.1',()=>run().then(()=>end(),end));
