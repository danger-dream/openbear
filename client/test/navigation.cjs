// Run with Electron and a fresh OBD_FIXTURE_DIR, as for test/smoke.cjs.
const electron=require('electron');
const {app,BrowserWindow,session}=electron;
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const {createNavigation}=require('../src/navigation.cjs');
const root=process.env.OBD_FIXTURE_DIR;
if(!root||!path.isAbsolute(root))throw Error('Set OBD_FIXTURE_DIR to a fresh absolute path');
fs.mkdirSync(root,{recursive:true});
fs.mkdirSync(path.join(root,'profile'));
app.setPath('userData',path.join(root,'profile'));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const js=(w,code)=>w.webContents.executeJavaScript(code,true);
async function until(check){
  for(let i=0;i<120;i++){
    const result=await check();if(result)return result;
    await delay(40);
  }
  throw Error(`Timed out: ${check}`);
}
function click(win,url,target='_blank',download=false){
  return js(win,`{
    const a=Object.assign(document.createElement('a'),${JSON.stringify({href:url,target,rel:'noopener noreferrer'})});
    if(${download})a.download='file.txt';a.click();
  }`);
}
const desktop='/servers?desktop=node-1&protocol=native&_ob_instance=test';
const file='/api/conversations/one/artifacts/abc/content';
const seen=[],external=[],opened=[],downloads=[];
const server=http.createServer((req,res)=>{
  const url=req.url;
  seen.push(url);
  const html=body=>{res.setHeader('content-type','text/html; charset=utf-8');res.end('<!doctype html><style>html,body{height:100%;margin:0}</style>'+body)};
  if(url==='/'){
    res.setHeader('Set-Cookie','auth=fixture; HttpOnly; Path=/; SameSite=Strict');
    return html(`<a style="position:absolute;top:80px;left:80px;width:120px;height:50px" href="${desktop}" target="_blank" rel="opener">远程桌面</a>`);
  }
  if(url==='/inner-app-share'){
    assert.equal(req.headers.cookie,undefined);
    return html('<title>Guest</title>');
  }
  assert.match(req.headers.cookie||'',/auth=fixture/);
  if(url==='/notes?redirect'||url===file+'?redirect'){
    res.writeHead(302,{Location:`http://${req.headers.host.replace('127.0.0.1','localhost')}/wrong-host`});
    return res.end();
  }
  if(url==='/settings?redirect'){
    res.writeHead(302,{Location:'/api/private'});return res.end();
  }
  if(url.startsWith('/servers?desktop='))return html(`<style>
    .bd-root {position:fixed;inset:var(--bd-top) 0 auto;height:var(--bd-vh)}
    .legacy-desktop {position:fixed;inset:var(--mobile-viewport-top,0px) 0 auto;height:var(--mobile-viewport-height,100dvh)}
    </style><div class="${url.includes('rdp')?'legacy-desktop':'bd-root'}" style="--bd-top:0px;--bd-vh:100dvh">
    <button onclick="window.close();location.replace('/servers')">返回服务器</button></div>`);
  if(url===file+'?preview=1&_ob_ctx=fixture')return html('<title>Attachment</title><script>document.title="Unexpected script"</script>');
  if(url===file+'?download=1'||url.startsWith('/api/servers/')){
    res.writeHead(200,{'Content-Disposition':'attachment; filename=file.txt','Content-Type':'text/plain'});return res.end('fixture');
  }
  if(url==='/docs?slow')return; // Logout with a pending load.
  return html('<title>Page</title>');
});
async function run(){
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const ses=session.fromPartition('navigation');
  ses.setPermissionRequestHandler((wc,p,allow,d)=>allow(p==='fullscreen'&&d.isMainFrame&&wc.getURL()===origin+desktop));
  ses.setPermissionCheckHandler(()=>false);
  ses.on('will-download',(_,item)=>{
    const save=path.join(root,item.getFilename());item.setSavePath(save);
    item.once('done',(_,state)=>{assert.equal(state,'completed');downloads.push([item.getURL(),fs.readFileSync(save,'utf8')])});
  });
  const surface=require('../src/surface.cjs');
  const css=file=>surface.text(file+'.css');
  function make(kind){
    const args=['--obd-origin='+origin];
    if(kind)args.push('--obd-child');
    if(kind==='desktop')args.push('--obd-desktop');
    const win=new BrowserWindow({width:1040,height:640,show:false,frame:false,
      webPreferences:{preload:path.resolve(__dirname,'../src/bridge.cjs'),session:ses,additionalArguments:args,
        nodeIntegration:false,sandbox:true,contextIsolation:true}});
    win.webContents.on('dom-ready',()=>{
      void win.webContents.insertCSS(css('frame')+(kind==='desktop'?css('child'):''));
      void win.webContents.executeJavaScriptInIsolatedWorld(1001,[{code:surface.text('chrome.js')}]);
    });
    return win;
  }
  let active=true;
  const viewers=[];
  const nav=createNavigation({electron,origin,openPage:(url,kind)=>{opened.push([url,kind]);return make(kind)},
    openViewer:kind=>{
      const win=new BrowserWindow({show:false,frame:false});
      viewers.push({kind,win});return win;
    },
    external:url=>external.push(url),isActive:()=>active});
  const main=make();nav.attach(main);await main.loadURL(origin+'/');main.show();
  const find=url=>BrowserWindow.getAllWindows().find(w=>w.isVisible()&&w.webContents.getURL()===origin+url);
  const count=()=>BrowserWindow.getAllWindows().length;
  main.focus();
  await js(main,'localStorage.marker="fixture"; new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))');
  for(const type of ['mouseDown','mouseUp'])main.webContents.sendInputEvent({type,x:110,y:95,button:'left',clickCount:1});
  const desk=await until(()=>find(desktop));
  assert.deepEqual(opened,[[origin+desktop,'desktop']]);
  assert.equal(await js(desk,'!window.obd&&!opener&&typeof require==="undefined"&&localStorage.marker==="fixture"'),true);
  const geometry=w=>js(w,`(()=>{
    const pane=document.querySelector('.bd-root,.legacy-desktop').getBoundingClientRect();
    const buttons=document.querySelector('#obd-controls').getBoundingClientRect();
    return [pane.top,innerHeight-pane.bottom,buttons.bottom<=pane.top];
  })()`);
  assert.deepEqual(await geometry(desk),[40,0,true]);
  await js(desk,'document.querySelector(".bd-root").requestFullscreen()');
  assert.deepEqual(await geometry(desk),[0,0,true]);
  await js(desk,'document.exitFullscreen()');
  assert.deepEqual(await geometry(desk),[40,0,true]);
  await click(main,'/servers?_ob_instance=test&desktop=node-1&protocol=native');
  const legacy=desktop.replace('native','rdp');
  await click(main,legacy,'_self');
  const rdp=await until(()=>find(legacy));
  assert.deepEqual(await geometry(rdp),[40,0,true]);
  assert.equal(opened.length,2);assert.equal(count(),3);
  const other=desktop.replace('instance=test','instance=other');
  await click(main,other);
  const second=await until(()=>find(other));
  second.close();await until(()=>second.isDestroyed());
  await js(rdp,`location.replace('/servers')`);await until(()=>rdp.isDestroyed());
  await js(desk,`document.querySelector('button').click()`);await until(()=>desk.isDestroyed());
  assert.equal(main.webContents.getURL(),origin+'/');assert.ok(main.isVisible());

  await js(main,`window.open('/notes?note=1','_blank','noopener,noreferrer');void 0`);
  const page=await until(()=>find('/notes?note=1'));
  assert.equal(opened.at(-1)[1],'page');assert.ok(await js(page,'!!window.obd'));
  await click(page,'https://example.org/help');await click(main,'https://example.org/about','_self');
  await until(()=>external.length===2);
  assert.deepEqual(external,['https://example.org/help','https://example.org/about']);
  await click(page,'/settings','_self');await until(()=>find('/settings'));
  for(const url of ['/api/private','/unknown','/assets/main.js','https://example.org/?_ob_ctx=x',
    'https://example.org/?access_token=x','https://example.org/#/page?_ob_ctx=x','https://user:pw@example.org/',
    'https://example.org/?url=%2Ffiles%2Ffoo%3F_ob_ctx%3Dx','file:///nothing','data:text/plain,stop'])await click(main,url);
  await click(main,'/settings?redirect');await click(main,'/notes?redirect');await click(main,file+'?redirect');
  await until(()=>seen.includes('/settings?redirect')&&seen.includes('/notes?redirect')&&seen.includes(file+'?redirect')&&count()===2);
  assert.ok(!seen.some(u=>['/wrong-host','/api/private','/unknown','/assets/main.js'].includes(u)));
  assert.equal(external.length,2);

  const preview=file+'?preview=1&_ob_ctx=fixture';await click(main,preview);
  const viewer=kind=>viewers.find(v=>v.kind===kind&&!v.win.isDestroyed()&&v.win.isVisible())?.win;
  const shell=await until(()=>viewer('file'));
  const attachment=shell.contentView.children.at(-1);
  const content=attachment.webContents;
  assert.equal(content.getURL(),origin+preview);
  assert.equal(content.getTitle(),'Attachment');
  const prefs=content.getLastWebPreferences();
  assert.equal(prefs.javascript,false);assert.ok(!prefs.preload);
  shell.setContentSize(700,460);await until(()=>attachment.getBounds().width===700);
  assert.deepEqual(attachment.getBounds(),{x:0,y:38,width:700,height:422});
  shell.close();await until(()=>content.isDestroyed());
  await click(main,file+'?download=1');await until(()=>downloads.length===1);
  const serverFile='/api/servers/a/files/download?path=test';await click(main,serverFile,'_blank',true);
  await until(()=>downloads.length===2);
  assert.deepEqual(downloads,[[origin+file+'?download=1','fixture'],[origin+serverFile,'fixture']]);
  await js(main,`{
    const blob=URL.createObjectURL(new Blob(['local data']));
    const a=Object.assign(document.createElement('a'),{href:blob,download:'local.txt'});
    a.click();setTimeout(()=>URL.revokeObjectURL(blob),500);
  }`);
  await until(()=>downloads.length===3);assert.equal(downloads[2][1],'local data');
  await click(main,'/inner-app-share#test');
  const guestShell=await until(()=>viewer('guest'));
  const guest=guestShell.contentView.children.at(-1), guestWc=guest.webContents;
  assert.ok(await js(guest,'!window.obd&&!opener&&!localStorage.marker&&location.hash==="#test"'));
  await click(guest,'https://example.org/blocked');
  await click(main,'/docs?slow');await until(()=>seen.includes('/docs?slow'));
  const beforeLogout=opened.length;
  active=false;nav.clear();
  await click(main,desktop);await click(main,'https://example.org/blocked');await delay(100);
  assert.ok(guestWc.isDestroyed());
  assert.equal(count(),1);assert.equal(external.length,2);assert.equal(opened.length,beforeLogout);
  main.destroy();console.log('PASS: 远控/兼容模式、全屏、返回、认证子页、外链、附件/下载、访客与注销清理');
}
function fail(err){console.error(err);app.exit(1)}
process.on('uncaughtException',fail);process.on('unhandledRejection',fail);
setTimeout(()=>fail(Error('navigation timeout')),25000);
app.whenReady().then(run).then(()=>app.exit(0),fail);
