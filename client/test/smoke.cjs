// Run only as an Electron entry point with a fresh, disposable profile.
const {app, BrowserWindow,dialog}=require('electron');
const http=require('node:http');
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const root=process.env.OBD_FIXTURE_DIR;
if (!root || !path.isAbsolute(root))throw new Error('Set OBD_FIXTURE_DIR to an empty temp directory');
const profile=path.join(root,'profile');
fs.mkdirSync(root,{recursive:true});fs.mkdirSync(profile);
app.setPath('userData',profile);
let posted=false,session=false,terminated=false;
const record=s=>fs.appendFileSync(path.join(root,'steps.log'),s+'\n');
function end(err){
  if(terminated)return;
  terminated=true;
  if(err)record(String(err.stack||err));else record('PASS');
  app.exit(err?1:0);
}
process.on('uncaughtException',end);process.on('unhandledRejection',end);
setTimeout(()=>end(Error('smoke timeout')),30000);
const testServer=http.createServer((req,res)=>{
  const p=req.url;
  const send=(body,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body))};
  if(p==='/api/auth/mode')return send({ok:true,mode:'controller'});
  if(p==='/api/auth/login/start'){
    assert.equal(req.method,'POST');posted=true;
    res.setHeader('Set-Cookie','localnonce=fake; HttpOnly; SameSite=Lax; Path=/');
    return send({ok:true,requestUuid:'fixture',expiresIn:45,confirmCode:'2CM6'});
  }
  if(p==='/api/auth/login/status/fixture' && posted)return send({status:'approved'});
  if(p==='/api/auth/login/consume/fixture'){
    assert.match(req.headers.cookie||'',/localnonce=fake/);assert.equal(session,false);session=true;
    res.setHeader('Set-Cookie','openbear_web_session=approved; HttpOnly; SameSite=Lax; Path=/');return send({ok:true});
  }
  if(p==='/api/auth/session')return session?send({ok:true,mode:'controller',chatId:123}):send({ok:false},401);
  if(p==='/favicon.ico')return send({},404);
  if(p==='/'){
    assert.match(req.headers.cookie||'',/openbear_web_session=approved/);
    res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
    res.end('<!DOCTYPE html><title>OBd fixture</title><style>:root{--ob-sidebar:#f8f8f7}html,body,#app,.app-shell{height:100%;margin:0;background:#f7f7f6}body{font:16px sans-serif;color:#333}header{padding:24px}button{background:none;border:0}</style><div id="app"><div class="app-shell is-console"><div class="app-main"><header class="console-header">OpenBear · 设备工作区</header></div></div></div><script>window.addEventListener("obd:open",e=>window.opened=e.detail.conversationUuid)</script>');return;
  }
  send({},404);
});
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(f){for(let i=0;i<160;i++){const v=await f();if(v)return v;await pause(80)}throw new Error('missing '+f.toString())}
const find=s=>BrowserWindow.getAllWindows().find(w=>w.isVisible()&&w.webContents.getURL().includes(s));
async function capture(w,file){
  await pause(300);
  const image=await w.webContents.capturePage();
  fs.writeFileSync(path.join(root,file+'.png'),image.toPNG());
  if(process.platform!=='win32')return;
  // capturePage reads the compositor surface before the Windows region is applied.
  const native=await w.webContents.executeJavaScript(`document.documentElement.classList.contains('obd-native')`);
  if(['chat','maximized','restored'].includes(file)){
    assert.ok(native&&w.isResizable()&&w.isMaximizable());
    assert.equal(w.isMaximized(),file==='maximized');
  }
  const pixels=image.toBitmap();
  const {width,height}=image.getSize();
  const alpha=(x,y)=>pixels[(y*width+x)*4+3];
  for(const x of [0,width-1])for(const y of [0,height-1]){
    const opacity=alpha(x,y);
    assert.ok(native?opacity===255:opacity<=8,`${file} corner ${x},${y}: alpha=${opacity}`);
  }
  assert.equal(alpha(Math.floor(width/2),Math.floor(height/2)),255,`${file} content`);
}
dialog.showMessageBox=async(_,opts)=>{record('dialog: '+opts.message);return {response:0}};
require('../src/main.cjs');
testServer.listen(0,'127.0.0.1',async()=>{
  const host='http://127.0.0.1:'+testServer.address().port;
  const auth=await until(()=>find('login.html'));
  await capture(auth,'login');
  const local=src=>auth.webContents.executeJavaScript(src);
  const mark=()=>local(`document.querySelector('h1').getBoundingClientRect().top`);
  const original=await mark();
  await local(`document.querySelector('#origin').value='bad host';document.querySelector('.main').click()`);
  await until(()=>local(`document.querySelector('#status').textContent.includes('格式')`));
  assert.equal(await local('document.activeElement.id'),'origin');
  await capture(auth,'invalid');
  assert.equal(await mark(),original);
  if(process.platform==='darwin')assert.deepEqual(auth.getWindowButtonPosition(),{x:14,y:14});
  await auth.webContents.executeJavaScript(`document.getElementById('origin').value=${JSON.stringify(host)};document.querySelector('.main').click()`);
  await until(()=>posted);
  await capture(auth,'confirm');
  assert.equal(await mark(),original);
  assert.equal(await local(`document.querySelector('#code').textContent`),'2CM6');
  for(const type of ['keyDown','keyUp'])auth.webContents.sendInputEvent({type,keyCode:'Escape'});
  await until(()=>local(`!document.querySelector('#setup').hidden`));
  assert.equal(await local('document.activeElement.id'),'origin');
  await local(`document.querySelector('.main').click()`);
  await until(()=>local(`!document.querySelector('#pending').hidden`));
  const main=await until(()=>find(host));record('login OK');
  await capture(main,'chat');
  assert.ok(await main.webContents.executeJavaScript(`!!window.obd&&!!document.getElementById('obd-controls')&&typeof require==='undefined'`));
  if(process.platform==='win32'){
    const expanded=()=>main.webContents.executeJavaScript(`document.documentElement.classList.contains('obd-max')`);
    assert.equal(main.isMaximized(),false);
    main.maximize();await until(expanded);await capture(main,'maximized');
    await main.loadURL(host+'/');await until(expanded);await capture(main,'maximized');
    main.unmaximize();await until(async()=>!await expanded());await capture(main,'restored');
  }
  if(process.platform==='darwin')assert.deepEqual(main.getWindowButtonPosition(),{x:12,y:13});
  for(const type of ['keyDown','keyUp'])main.webContents.sendInputEvent({type,keyCode:'W',modifiers:[process.platform==='darwin'?'meta':'control']});
  await until(()=>!main.isVisible());assert.ok(!main.isDestroyed());
  await main.webContents.executeJavaScript(`for (const kind of ['completed','completed','waiting'])window.obd.activity({kind,title:'整理桌面文件',conversationUuid:'case1',interactionId:'abc',version:12})`);
  const toast=await until(()=>find('notice.html'));await capture(toast,'toast');
  assert.equal(BrowserWindow.getAllWindows().length,3);assert.equal(toast.isFocused(),false);
  await toast.webContents.executeJavaScript(`setTimeout(()=>document.getElementById('open').click(),60)`);
  await until(()=>main.webContents.executeJavaScript('window.opened==="case1"'));
  assert.ok(main.isVisible());record('tray + notifications OK');end();
});
