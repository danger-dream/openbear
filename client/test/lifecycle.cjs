// Electron entry point. Run one scenario per fresh OBD_FIXTURE_DIR. No real controller, OS shortcuts, clipboard or updates.
'use strict';
const {app,BrowserWindow,dialog,globalShortcut,Tray,nativeTheme,session,shell}=require('electron');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const root=process.env.OBD_FIXTURE_DIR,scenario=process.argv.at(-1);
if(!root||!path.isAbsolute(root)||fs.readdirSync(root).length)throw Error('Use an empty OBD_FIXTURE_DIR');
const profile=path.join(root,'profile');fs.mkdirSync(profile);
app.setPath('appData',root);app.setPath('userData',profile);app.setPath('sessionData',profile);app.setPath('downloads',root);
const file=path.join(profile,'desktop.json'),prefs=()=>JSON.parse(fs.readFileSync(file));
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(test){for(let i=0;i<175;i++){const v=await test();if(v)return v;await wait(50)}throw Error('Timeout: '+test)}
const windowAt=url=>BrowserWindow.getAllWindows().find(w=>w.isVisible()&&w.webContents.getURL().includes(url));
const js=(w,script)=>w.webContents.executeJavaScript(script);
let origin,menu,reset,late,finishDownload,active=1,starts=0,checks=0,logouts=0,exits=0,restarts=0,detachments=0;
const shortcuts=new Set(),dialogs=[];
Tray.prototype.setContextMenu=value=>{menu=value};
globalShortcut.register=key=>{shortcuts.add(key);return true};globalShortcut.unregister=key=>shortcuts.delete(key);
app.relaunch=()=>restarts++;
app.on('will-quit',event=>{event.preventDefault();exits++});
const tray=label=>menu.items.find(item=>item.label.startsWith(label)).click();
let confirm=false,erase=false,identityCalls=0;
dialog.showMessageBox=async(_,options)=>{
  dialogs.push(options);
  return {response:/退出当前登录|解除本客户端/.test(options.message)||confirm||scenario==='device-accept'?1:0,checkboxChecked:erase};
};
const downloads=require('../src/downloads.cjs'),makeDownloads=downloads.downloadsWindow;
downloads.downloadsWindow=options=>{
  const api=makeDownloads(options),detach=api.detach;
  api.detach=()=>{detachments++;detach()};return api;
};
const device={serverId:'pc',name:'本机',enrolledAtMs:23};
const server=http.createServer((req,res)=>{
  const route=new URL(req.url,'http://localhost').pathname;
  const json=(obj,code=200)=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(obj))};
  const loginId=Number(/openbear_web_session=(\d+)/.exec(req.headers.cookie||'')?.[1]);
  if(route==='/api/auth/mode')return json({ok:true,mode:'controller'});
  if(route==='/api/auth/session')return loginId?json({ok:true,mode:'controller',chatId:loginId}):json({ok:false},401);
  if(route==='/api/auth/logout'){logouts++;return logouts===1?json({ok:false},503):json({ok:true})} // Deliberately do not expire cookies on the server.
  if(route==='/api/auth/login/start'){
    const key=String(++starts);res.setHeader('Set-Cookie',`nonce=${key}; HttpOnly; SameSite=Lax; Path=/`);
    return json({ok:true,confirmCode:'ABC'+key,requestUuid:key});
  }
  if(route==='/api/auth/login/status/1'&&scenario==='cancel'){late=()=>json({status:'approved'});return}
  if(route.startsWith('/api/auth/login/status/'))return json({status:'approved'});
  if(route.startsWith('/api/auth/login/consume/')){
    assert.ok(req.headers.cookie.includes('nonce='+route.split('/').at(-1)));
    res.setHeader('Set-Cookie',`openbear_web_session=${active}; HttpOnly; SameSite=Lax; Max-Age=3600; Path=/`);
    return json({ok:true});
  }
  if(route==='/api/servers/pc'){
    checks++;
    if(scenario==='device-lost')return json({ok:false,error:'server_not_found'},404);
    if(['device-down','device-accept'].includes(scenario)||checks===1&&scenario==='device')return json({ok:false},503);
    return json({ok:true,item:{name:device.name,node:{enrolledAtMs:23}}});
  }
  if(route==='/stream'){
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename=stub.txt','Content-Length':65538});
    res.write('test '.padEnd(65536));finishDownload=()=>res.end('ok');return;
  }
  if(scenario==='preview'){
    if(/^\/native\/(?:index|sdk|obdAdapter|browserFiles)\.js$/.test(route)){
      res.setHeader('Content-Type','text/javascript');
      return res.end(fs.readFileSync(path.join(__dirname,'../../web/src',route)));
    }
    if(route==='/artifacts.js'){
      res.setHeader('Content-Type','text/javascript');
      return res.end(fs.readFileSync(path.join(__dirname,'../../web/src/artifacts/artifactFiles.js')));
    }
    if(['/api.js','/sessionBoundary.js','/deps.js'].includes(route)){
      res.setHeader('Content-Type','text/javascript');
      return res.end(`export const Api={},shallowReactive=x=>x,onSessionEnd=()=>{},contextFetch=fetch,contextResourceUrl=x=>x;
        export default class MarkdownIt{use(){return this}}`);
    }
    if(route==='/fixture')return json({artifact:{artifactUuid:'a',conversationUuid:'c',fileName:'test.html',sizeBytes:3<<20}});
    if(route==='/fixture/content')return setTimeout(()=>res.end('<!doctype html><title>Slow HTML</title><p>预览完成</p>'.padEnd(3<<20)),5700);
  }
  if(route.startsWith('/api/'))return json({ok:false},404);
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
  res.end('<!doctype html><title>离开保护</title><script type="importmap">{"imports":{"vue":"/deps.js","markdown-it":"/deps.js","markdown-it-cjk-friendly":"/deps.js"}}</script><body><div id="app"><div class="app-main">工作区</div></div></body>');
});
async function login(){
  const auth=await until(()=>windowAt('login.html'));
  await js(auth,`document.querySelector('#origin').value=${JSON.stringify(origin)};document.querySelector('.main').click()`);
  return auth;
}
async function open(main,route){
  await js(main,`window.open('${route}');void 0`);
  return until(()=>windowAt(origin+route));
}
const dirty=`window.onbeforeunload=event=>{event.preventDefault();event.returnValue=''};void 0`;
async function checkQuit(main){
  const target=path.join(root,'stub.txt');
  let download;
  main.webContents.session.once('will-download',(_,item)=>{
    item.setSavePath(target);download='started';item.once('done',(_,state)=>{download=state});
  });
  main.webContents.downloadURL(origin+'/stream');await until(()=>download==='started');
  const notes=await open(main,'/notes');
  await js(notes,dirty);
  const before=shortcuts.size;
  app.quit();await wait(450);
  assert.equal(exits,0,'child must be able to cancel quit');assert.ok(!main.isDestroyed()&&!notes.isDestroyed());
  await js(notes,'window.onbeforeunload=null');await js(main,dirty);
  app.quit();await wait(450);
  assert.ok(!main.isDestroyed()&&!notes.isDestroyed());assert.ok(before>0);assert.equal(shortcuts.size,before);
  assert.equal(detachments,0);assert.equal(logouts,0);
  const settings=await open(main,'/settings');
  tray('退出登录');await wait(450);
  assert.ok(!main.isDestroyed()&&!settings.isDestroyed());assert.equal(logouts,0);assert.equal(detachments,0);
  const updates=require('../src/updates.cjs');
  await updates.action('restart');await wait(450);
  assert.equal(restarts,0);assert.equal(exits,0);assert.equal(detachments,0);
  assert.equal(download,'started');finishDownload();await until(()=>download==='completed');
  assert.equal(fs.readFileSync(target,'utf8'),'test '.padEnd(65536)+'ok');
  confirm=true;await updates.action('restart');await until(()=>exits===1);
  assert.equal(restarts,1);assert.equal(logouts,0);assert.equal(detachments,1);assert.equal(shortcuts.size,0);
  assert.equal((await reset.cookies.get({name:'openbear_web_session'})).length,1);
}
async function drafts(win,write=false){
  return js(win,`(async()=>{
    const key='openbear.console.drafts';
    const request=indexedDB.open('openbear.console.attachmentDrafts',1);
    const db=await new Promise(resolve=>{request.onupgradeneeded=()=>request.result.createObjectStore('drafts');request.onsuccess=()=>resolve(request.result)});
    if(${write}){
      localStorage.setItem(key,JSON.stringify({a:'未发文字',b:'另一个会话'}));
      const tx=db.transaction('drafts','readwrite');tx.objectStore('drafts').put(new File(['未发附件'],'example.txt'),'a');
      await new Promise(resolve=>tx.oncomplete=resolve);
    }
    const get=db.transaction('drafts').objectStore('drafts').get('a');
    const attachment=await new Promise(resolve=>get.onsuccess=()=>resolve(get.result));db.close();
    return [JSON.parse(localStorage.getItem(key)),attachment?await attachment.text():null];
  })()`);
}
async function checkLogout(main){
  const initial=await drafts(main,true);
  main.close();await until(()=>!main.isVisible());assert.equal(logouts,0);tray('显示 OpenBear');await until(()=>main.isVisible());
  async function relogin(id,forget=false){
    const ses=main.webContents.session;
    tray(forget?'解除客户端绑定':'退出登录');await until(()=>windowAt('/login.html'));
    if(logouts===1)await until(()=>js(windowAt('login.html'),`document.getElementById('status').textContent.includes('未确认注销')`));
    assert.deepEqual(await ses.cookies.get({}),[],'clear local session even when the server did not expire it');
    const issued=starts;active=id;await login();main=await until(()=>windowAt(origin+'/'));
    assert.equal(starts,issued+1,'must obtain a fresh approval');return drafts(main);
  }
  assert.deepEqual(await relogin(1),initial,'same account should recover local text and files');
  assert.deepEqual(await relogin(2),[null,null],'new owner cannot see previous owner drafts');
  assert.deepEqual(await relogin(1,true),initial,'unbind without wiping data');
  assert.ok(dialogs.some(d=>d.checkboxLabel&&!d.checkboxChecked));
  erase=true;assert.deepEqual(await relogin(1,true),[null,null],'explicit wipe');
  assert.equal(logouts,4);
}
async function click(main,action){
  main.setSize(900,600);main.focus();await wait(250);
  await js(main,`(async()=>{
    const b=document.createElement('button');b.textContent='操作';b.style.cssText='position:absolute;left:50px;top:120px;width:105px;height:50px';
    document.body.style.height=document.documentElement.style.height='100vh';
    document.body.append(b);window.done=false;
    ${action}
  })()`);await wait(200);
  assert.equal(await js(main,`document.elementFromPoint(77,140)?.textContent`),'操作');
  for(const type of ['mouseDown','mouseUp'])main.webContents.sendInputEvent({type,x:77,y:140,button:'left',clickCount:1});
  await until(()=>js(main,'window.done'));
}
async function checkClipboard(main){
  assert.equal(app.commandLine.getSwitchValue('ozone-platform'),'headless');
  assert.ok(!process.env.DISPLAY&&!process.env.WAYLAND_DISPLAY&&process.platform==='linux');
  await click(main,`
    window.before=await navigator.clipboard.writeText('unrequested').then(()=>true,()=>false);
    const frame=document.createElement('iframe');frame.srcdoc='<p>embedded</p>';
    await new Promise(resolve=>{frame.onload=resolve;document.body.append(frame)});
    b.onclick=async event=>{
      const text=await navigator.clipboard.writeText('fixture').then(()=>true,()=>false);
      const png=await new Promise(r=>document.createElement('canvas').toBlob(r));
      const image=await navigator.clipboard.write([new ClipboardItem({'image/png':png})]).then(()=>true,()=>false);
      const read=await navigator.permissions.query({name:'clipboard-read'});
      const nested=await frame.contentWindow.navigator.clipboard.writeText('nested').then(()=>true,()=>false);
      window.result={trusted:event.isTrusted,text,image,nested,read:read.state,before:window.before};window.done=true;
    }`);
  assert.deepEqual(await js(main,'window.result'),{trusted:true,text:true,image:true,nested:false,read:'denied',before:false});
}
async function checkPreview(main){
  assert.equal(await js(main,'obd.reserveHtmlPreview()'),null);
  await click(main,`
    const {openArtifactPreview}=await import('/artifacts.js');
    window.fallback=false;window.addEventListener('openbear:preview-artifact',()=>window.fallback=true);
    b.onclick=async event=>{
      window.activeAtClick=event.isTrusted&&navigator.userActivation.isActive;
      await openArtifactPreview({conversationUuid:'c',artifactUuid:'a',key:'c:a',metadataUrl:'/fixture',contentUrl:'/fixture/content'},'',b);
      window.done=true;
    }`);
  assert.deepEqual(await js(main,'[activeAtClick,navigator.userActivation.isActive,fallback]'),[true,false,false]);
  const page=await until(()=>windowAt('https://preview.invalid/'));
  assert.notEqual(page.webContents.session,main.webContents.session);
  assert.deepEqual(await js(page,'[document.title,self.origin,typeof window.obd,typeof require]'),['Slow HTML','null','undefined','undefined']);
}
async function checkSelection(){
  const page=new BrowserWindow({width:900,height:600});await page.loadURL(origin+'/');page.setSize(900,600);await wait(250);
  const reader=fs.readFileSync(path.join(__dirname,'../extension/selection.js'),'utf8').trim().replace(/;$/,'');
  const select=(width,text)=>js(page,`(()=>{
    const p=document.getElementById('app');p.style.cssText='width:${width}px;font:18px/26px sans-serif;margin:90px 20px;';p.innerHTML=${JSON.stringify(text)};
    getSelection().setBaseAndExtent(p.firstChild,0,p.lastChild,p.lastChild.length);return (${reader});
  })()`);
  const english='The selected public paragraph fits on this page, even when it is wrapped.';
  const mixed='Only the selected visible article. 这一段是公开的。';
  for(const [width,text] of [[700,english],[320,english],[180,mixed]])assert.deepEqual(await select(width,text),{text});
  for(const attr of ['hidden','data-private','style="font-size:0"','style="opacity:0"']){
    assert.deepEqual(await select(180,`plain <span ${attr}>not shown</span> text`),{error:'unsafe'});
  }
}
async function checkExtension(){
  assert.equal(process.platform,'linux');
  const opened=[];
  shell.openPath=async directory=>{opened.push(directory);return ''};
  Object.defineProperty(app,'isPackaged',{value:true});
  for(const id of ['A','B']){
    const mount=path.join(root,'.mount_'+id),resources=path.join(mount,'resources');
    fs.cpSync(path.join(__dirname,'../extension'),path.join(resources,'extension'),{recursive:true});
    process.env.APPIMAGE=path.join(root,'fixture.AppImage');Object.defineProperty(process,'resourcesPath',{value:resources});
    const n=opened.length;tray('浏览器扩展目录');await until(()=>opened.length>n);
    fs.rmSync(mount,{recursive:true,force:true});
    const directory=opened.at(-1);assert.ok(directory.startsWith(profile+path.sep),directory);
    assert.ok(fs.existsSync(path.join(directory,'manifest.json')));
    assert.ok(fs.readFileSync(path.join(directory,'selection.js')).equals(fs.readFileSync(path.join(__dirname,'../extension/selection.js'))));
  }
  assert.equal(opened[0],opened[1]);
}
async function run(){
  origin='http://127.0.0.1:'+server.address().port;
  const legacy=require('../src/policy.cjs').partitionFor(origin);
  if(scenario!=='cancel')fs.writeFileSync(file,JSON.stringify({origin,device:scenario.startsWith('device')?device:null}));
  if(scenario==='prefs')fs.mkdirSync(file+'.new');
  if(scenario==='device-accept')globalThis.__obdRuntime={running:{version:'1.0.0'},state:{},trust:{},get:()=>null,healthy(){},receive(){},identity(){identityCalls++}};
  if(scenario==='quit')globalThis.__obdRuntime={running:{version:'1.0.0'},state:{pending:'next'},trust:{},get:()=>({version:'2.0.0'}),healthy(){},receive(){},identity(){}};
  app.whenReady().then(async()=>{
    reset=session.fromPartition(legacy);
    if(scenario!=='cancel')await reset.cookies.set({url:origin,name:'openbear_web_session',value:'1',httpOnly:true,path:'/',expirationDate:Date.now()/1000+3600});
  });
  require('../src/main.cjs');
  if(scenario==='cancel'){
    const auth=await login();await until(()=>late);
    await js(auth,`document.getElementById('cancel').click();document.querySelector('.main').click()`);
    await until(()=>js(auth,`document.getElementById('code').textContent==='ABC2'`));late();await wait(250);
    assert.ok(await js(auth,`!document.getElementById('pending').hidden`),'late approval cancelled new login');
  }
  if(scenario==='prefs'){
    const auth=await until(()=>windowAt('login.html'));await wait(420);
    assert.ok(await js(auth,`!document.querySelector('.main').disabled&&document.getElementById('status').textContent.includes('保存')`));
    for(const theme of ['light','dark']){
      nativeTheme.themeSource=theme;await wait(250);
      const ui=await js(auth,`(()=>{
        const status=document.getElementById('status'),style=getComputedStyle(status),box=document.querySelector('.main').getBoundingClientRect();
        return {focus:document.activeElement.id,font:style.fontSize,line:style.lineHeight,weight:style.fontWeight,text:style.color,
          background:getComputedStyle(document.body).backgroundColor,height:box.height,visible:box.bottom<=innerHeight&&status.scrollHeight<=status.clientHeight};
      })()`);
      assert.ok(ui.visible&&ui.height>=40);assert.equal(ui.focus,'origin');console.log(theme,ui);
      fs.writeFileSync(path.join(root,theme+'.png'),(await auth.webContents.capturePage()).toPNG());
    }
    fs.rmdirSync(file+'.new');await login();
  }
  if(['device-lost','device-down'].includes(scenario)){
    await until(()=>dialogs.length);
    const invalid=scenario==='device-lost';
    assert.equal(checks,invalid?1:2);assert.equal(dialogs[0].buttons.includes('重新核对'),!invalid);
    assert.ok(dialogs[0].detail.includes('主控'));assert.deepEqual(prefs().device,device);
    assert.ok(!windowAt(origin+'/'),'no implicit fallback to a controller workspace');return;
  }
  const main=await until(()=>windowAt(origin+'/'));
  if(scenario==='quit')await checkQuit(main);
  if(scenario==='clipboard')await checkClipboard(main);
  if(scenario==='preview')await checkPreview(main);
  if(scenario==='selection')await checkSelection();
  if(scenario==='extension')await checkExtension();
  if(scenario==='logout')await checkLogout(main);
  if(scenario==='device-accept'){
    assert.deepEqual(prefs().device,device);assert.equal(checks,2);assert.equal(identityCalls,0);
    assert.equal(await js(main,'obd.currentDevice()'),null);
    assert.ok(menu.items.some(item=>item.label.includes('本次使用主控')));
  }
  if(scenario==='device'){
    assert.deepEqual(prefs().device,device);assert.ok(checks>=2);
    assert.deepEqual(await js(main,'obd.currentDevice()'),device);
  }
}
let ended=false;
function end(err){
  if(ended)return;ended=true;server.close();server.closeAllConnections();
  if(err)console.error(err);else console.log('PASS: '+scenario);
  app.exit(err?1:0);
}
assert.ok(['logout','quit','device','device-lost','device-down','device-accept','prefs','cancel','clipboard','preview','selection','extension'].includes(scenario));
process.on('uncaughtException',end);process.on('unhandledRejection',end);setTimeout(()=>end(Error('timeout')),40000);
server.listen(0,'127.0.0.1',()=>run().then(()=>end(),end));
