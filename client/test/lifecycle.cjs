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
let confirm=false,erase=false,identityCalls=0,failPage=false;
dialog.showMessageBox=async(...args)=>{
  const options=args.at(-1);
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
  if(failPage&&route==='/')return req.socket.destroy();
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
    if(['device-lost','device-background'].includes(scenario))return json({ok:false,error:'server_not_found'},404);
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
async function press(win,selector){
  win.focus();await until(()=>win.isFocused());
  const point=await js(win,`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.scrollIntoView({block:'nearest'});
    const r=el.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()`);
  for(const type of ['mouseDown','mouseUp'])win.webContents.sendInputEvent({type,...point,button:'left',clickCount:1});
  await wait(120);
}
async function checkLinks(main){
  const opened=[],plain='https://example.org/help';
  shell.openExternal=async href=>opened.push(href);
  const prompts=()=>dialogs.filter(d=>d.message==='在系统浏览器中打开链接？');
  await js(main,`document.body.style.height=document.documentElement.style.height='100vh';
    const link=document.createElement('a');
    Object.assign(link,{href:'${plain}',target:'_blank',rel:'noreferrer noopener',textContent:'使用说明'});
    link.style.cssText='position:fixed;top:150px;left:50px;padding:20px';document.body.append(link);void 0`);
  const tap=async href=>{
    await js(main,`link.href=${JSON.stringify(href)}`);
    await press(main,'a');
  };
  await tap(plain);assert.deepEqual(opened,[plain]);assert.equal(prompts().length,0);
  // Even while Chromium reports activation, scripts cannot reuse the click.
  await js(main,`link.click();window.open('${plain}');void 0`);
  await until(()=>prompts().length===2);assert.deepEqual(opened,[plain]);
  await tap('https://example.org/?access_token=private');await tap('https://user:pw@example.org/');
  assert.equal(prompts().length,2);assert.deepEqual(opened,[plain]);
  await tap(plain+'?from=chat');await tap('http://example.org/help');await tap('https://localhost/');
  assert.equal(prompts().length,5);assert.deepEqual(opened,[plain]);
  await js(main,`link.onpointerdown=()=>{link.href='https://example.org/replaced'};void 0`);
  await tap(plain);assert.equal(prompts().at(-1).detail,'https://example.org/replaced');
  await js(main,`link.onpointerdown=null;link.onclick=e=>e.preventDefault();void 0`);
  await tap(plain);assert.equal(prompts().length,6);
  await js(main,`link.onclick=null;link.focus()`);
  for(const type of ['keyDown','keyUp'])main.webContents.sendInputEvent({type,keyCode:'Enter'});
  await until(()=>opened.length===2);
  confirm=true;
  const http='http://example.org/help',query=plain+'?from=site';
  await tap(http);await tap(query);confirm=false;
  assert.deepEqual(prompts().slice(-2).map(p=>p.detail),[http,query]);
  await js(main,`history.pushState({},'', '/api/private')`);
  await tap(plain);assert.equal(prompts().length,8);assert.deepEqual(opened,[plain,plain,http,query]);
}
const dirty=`window.onbeforeunload=event=>{event.preventDefault();event.returnValue=''};void 0`;
async function checkQuit(main){
  const updates=require('../src/updates.cjs'),snapshot=updates.snapshot;
  updates.snapshot=()=>({...snapshot(),state:'downloading',pending:'',paused:true});
  const count=dialogs.length;
  app.quit();await until(()=>dialogs.length>count);
  assert.match(dialogs.at(-1).detail,/中断更新下载/);
  assert.equal(dialogs.at(-1).defaultId,0);assert.equal(dialogs.at(-1).cancelId,0);
  assert.equal(exits,0);assert.equal(detachments,0);
  updates.snapshot=snapshot;
  const target=path.join(root,'stub.txt');
  let download;
  main.webContents.session.once('will-download',(_,item)=>{
    item.setSavePath(target);download='started';item.once('done',(_,state)=>{download=state});
  });
  main.webContents.downloadURL(origin+'/stream');await until(()=>download==='started');
  main.focus();await until(()=>main.isFocused());
  await main.webContents.executeJavaScript('obd.openClientUpdate()',true);
  const about=await until(()=>windowAt('/settings.html'));
  await until(()=>js(about,`!document.querySelector('#about').hidden`));
  await press(about,'#updateAction');assert.match(dialogs.at(-1).detail,/中断文件传输/);
  assert.doesNotMatch(dialogs.at(-1).detail,/远程桌面/);assert.equal(restarts,0);
  about.close();await until(()=>about.isDestroyed());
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
  assert.match(dialogs.find(d=>d.message==='退出当前登录？').detail,/中断文件传输/);
  assert.ok(!main.isDestroyed()&&!settings.isDestroyed());assert.equal(logouts,0);assert.equal(detachments,0);
  await updates.action('restart');await wait(450);
  assert.equal(restarts,0);assert.equal(exits,0);assert.equal(detachments,0);
  assert.equal(download,'started');finishDownload();await until(()=>download==='completed');
  assert.equal(fs.readFileSync(target,'utf8'),'test '.padEnd(65536)+'ok');
  main.focus();await until(()=>main.isFocused());
  await main.webContents.executeJavaScript('obd.openClientUpdate()',true);
  const retry=await until(()=>windowAt('/settings.html'));
  const beforeRetry=dialogs.length;
  await press(retry,'#updateAction');await until(()=>dialogs.length>beforeRetry);
  assert.match(dialogs.at(-1).message,/未保存/);assert.equal(exits,0);
  confirm=true;await press(retry,'#updateAction');await until(()=>exits===1);
  assert.equal(dialogs.length,beforeRetry+2,'after the transfer, only the editor needs a decision');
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
async function checkExpired(main){
  await js(main,`const draft=document.createElement('textarea');draft.value='未提交';document.body.append(draft);
    window.onbeforeunload=e=>e.preventDefault();
    window.addEventListener('openbear:session-ended',()=>document.body.replaceChildren());
    window.dispatchEvent(new Event('openbear:session-ended'))`);
  const auth=await until(()=>windowAt('login.html'));
  const locked=()=>js(main,`!!document.querySelector('dialog.session-boundary:modal')&&draft.isConnected`);
  assert.ok(await locked());
  assert.equal(await js(main,`fetch('/api/auth/session').then(r=>r.status,()=>0)`),0);
  auth.close();await until(()=>auth.isDestroyed());
  await press(main,'dialog.session-boundary button');
  active=2;const other=await login();
  await until(()=>dialogs.some(d=>d.message.includes('未保存')));
  assert.ok(await locked(),'a different account cannot see or silently replace this editor');
  await until(()=>js(other,`!document.querySelector('.main').disabled`));
  active=1;await login();await until(()=>other.isDestroyed());
  assert.equal(await locked(),false);
  assert.equal(await js(main,`draft.value`),'未提交');
  assert.equal(await js(main,`fetch('/api/auth/session').then(r=>r.status)`),200);
  assert.equal(starts,2);assert.equal(logouts,0);
}
async function checkReload(main){
  failPage=true;
  await js(main,'location.reload()').catch(()=>{});
  await until(()=>dialogs.some(d=>d.message.includes('加载失败')));
  assert.ok(!main.isVisible());assert.equal(logouts,0);
  failPage=false;tray('显示 OpenBear');await until(()=>main.isVisible());
  assert.equal(await js(main,`location.href==='${origin}/'&&!!window.obd&&!!document.getElementById('app')`),true);
  assert.equal(starts,0);
  const work=require('electron').screen.getDisplayMatching(main.getBounds()).workArea;
  main.setPosition(work.x+work.width-130,work.y+50);await wait(200);
  tray('下载记录');const downloads=await until(()=>windowAt('downloads.html'));
  const bounds=downloads.getBounds();
  assert.ok(bounds.width>=Math.min(work.width,340)&&bounds.x>=work.x&&bounds.x+bounds.width<=work.x+work.width);
  assert.ok(await js(downloads,`document.querySelector('#clear').getBoundingClientRect().right<=innerWidth`));
}
async function checkLogout(main){
  const initial=await drafts(main,true);
  await js(main,`const search=document.createElement('input');document.body.append(search);search.focus()`);
  await main.webContents.insertText('搜索过');
  await js(main,`const stored=document.createElement('textarea');stored.dataset.nativeDraftGuard='true';document.body.append(stored);stored.focus()`);
  await main.webContents.insertText('可恢复的文字');
  const noteRoot=fs.readFileSync(path.join(__dirname,'../../web/src/views/NotesView.vue'),'utf8').match(/<section class="kb-notes-page"[^>]*>/)[0];
  await js(main,`document.body.insertAdjacentHTML('beforeend',${JSON.stringify(noteRoot+'<textarea></textarea></section>')});
    const title=document.querySelector('.kb-notes-page textarea');title.focus()`);
  await main.webContents.insertText('已保存的标题');
  await js(main,`title.remove()`);
  assert.equal(await main.webContents.executeJavaScriptInIsolatedWorld(1001,[{code:'window.nativeFrame.mayHaveDraft()'}]),false);
  const editor=await open(main,'/chat');await until(()=>editor.isFocused());
  await js(editor,`const unsaved=document.createElement('textarea');document.body.append(unsaved);unsaved.focus()`);
  await editor.webContents.insertText('尚在内存中的草稿');
  tray('退出登录');await until(()=>dialogs.at(-1)?.message.includes('未保存'));
  assert.equal(logouts,0);assert.equal(detachments,0);assert.equal(await js(editor,'unsaved.value'),'尚在内存中的草稿');
  editor.close();await until(()=>editor.isDestroyed());
  const guardCount=dialogs.filter(d=>d.message.includes('未保存')).length;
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
  assert.equal(dialogs.filter(d=>d.message.includes('未保存')).length,guardCount,'search and stored edits should not prompt');
  assert.deepEqual(await relogin(2),[null,null],'new owner cannot see previous owner drafts');
  assert.equal(dialogs.some(d=>d.message==='退出当前登录？'),false,'no generic prompt for a local logout');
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
  if(scenario==='device-background'){
    fs.writeFileSync(file,JSON.stringify({origin,device,start:true,background:true}));
    process.argv.push('--obd-autostart');
  }
  if(scenario==='device-accept')globalThis.__obdRuntime={updateOrigin:()=>prefs().updateOrigin??origin,running:{version:'1.0.0'},state:{},trust:{},get:()=>null,healthy(){},receive(){},identity(){identityCalls++}};
  if(scenario==='quit')globalThis.__obdRuntime={updateOrigin:()=>prefs().updateOrigin??origin,running:{version:'1.0.0'},state:{pending:'next'},trust:{},get:()=>({version:'2.0.0'}),healthy(){},receive(){},identity(){}};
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
  if(scenario==='device-background'){
    await until(()=>checks);await wait(500);
    assert.equal(dialogs.length,0);assert.ok(!windowAt('login.html'));
    tray('显示 OpenBear');const auth=await until(()=>windowAt('login.html'));
    assert.ok(await js(auth,`!document.querySelector('.main').disabled`));
    assert.deepEqual(prefs().device,device);
    tray('客户端设置');const settings=await until(()=>windowAt('/settings.html'));
    await until(()=>settings.isFocused());
    await js(settings,`const field=document.querySelector('#closeMode');field.value='quit';field.dispatchEvent(new Event('change'))`);
    await until(()=>prefs().closeMode==='quit');
    await until(()=>js(auth,`document.querySelector('.controls [data-action=close]').title==='退出客户端'`));
    assert.equal(await js(auth,`document.querySelector('.controls [data-action=close]').getAttribute('aria-label')`),'退出客户端');
    return;
  }
  if(['device-lost','device-down'].includes(scenario)){
    await until(()=>dialogs.length);
    const invalid=scenario==='device-lost';
    assert.equal(checks,invalid?1:2);assert.equal(dialogs[0].buttons.includes('重新核对'),!invalid);
    assert.ok(dialogs[0].detail.includes('主控'));assert.deepEqual(prefs().device,device);
    assert.ok(!windowAt(origin+'/'),'no implicit fallback to a controller workspace');return;
  }
  const main=await until(()=>windowAt(origin+'/'));
  if(scenario==='expired')await checkExpired(main);
  if(scenario==='reload')await checkReload(main);
  if(scenario==='links')await checkLinks(main);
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
assert.ok(['expired','reload','device-background','logout','quit','links','device','device-lost','device-down','device-accept','prefs','cancel','clipboard','preview','selection','extension'].includes(scenario));
process.on('uncaughtException',end);process.on('unhandledRejection',end);setTimeout(()=>end(Error('timeout')),40000);
server.listen(0,'127.0.0.1',()=>run().then(()=>end(),end));
