// Run with Electron and a disposable OBD_FIXTURE_DIR against the built controller UI.
const {app,BrowserWindow,dialog}=require('electron');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const {createFeatureState,featureApi}=require('../../web/src/featureTogglesFixture.mjs');
const {createSelectionBackend}=require('../../web/src/conversationSelectionFixture.mjs');
const {createServersBackend}=require('../../web/src/servers/testing/serversBackend.mjs');
const base=path.resolve(process.env.OBD_TEST_WEB||path.join(__dirname,'../../web/dist'));
const root=process.env.OBD_FIXTURE_DIR;
if(!root||!path.isAbsolute(root))throw Error('OBD_FIXTURE_DIR required');
fs.mkdirSync(root,{recursive:true});
fs.mkdirSync(path.join(root,'profile'));app.setPath('userData',path.join(root,'profile'));
const log=s=>fs.appendFileSync(path.join(root,'workspace.log'),s+'\n');
function done(error){log(error?String(error.stack||error):'PASS');app.exit(error?1:0)}
process.on('uncaughtException',done);process.on('unhandledRejection',done);
setTimeout(()=>done(Error('workspace timeout')),160000);
const features=createFeatureState(),chat=createSelectionBackend();
features.values={'features.instances':true,'features.servers':true,'assistant.enabled':true};
const demo={appId:'disk',title:'备份中心 · 工作区布局验证',view:'html',version:8,latest:8,starred:true,
  trusted:true,summary:'使用情况',snapshot:'disk8',html:'<h2>备份概况</h2><button>刷新</button>'};
const budget={...demo,appId:'budget',title:'月费试算',snapshot:'budget8',html:'<h2>月费试算</h2>'};
const uuid='00000000-0000-4000-8000-000000000001';
const pageId='00000000-0000-4000-8000-000000000002';
const artifact=`/api/conversations/${uuid}/artifacts/${pageId}`;
const markup='<!doctype html><title>Demo</title><button onclick="this.textContent=42">试算</button>';
const photo={sizeBytes:fs.statSync(path.join(__dirname,'../.generated/icon.png')).size,id:'photo',fileName:'桌面布局验收.png',mimeType:'image/png',group:'generated',image:true,canOpen:true,createdAt:Math.floor(Date.now()/1000)};
const note={noteUuid:'sample',title:'桌面布局验收',path:'文档/桌面布局验收',content:'验收记录',childCount:0};
const skill={name:'示例工具',enabled:true,description:'示例'};
const servers=createServersBackend({tweak(items){
  const item=items.find(r=>r.id==='srv-papa');
  item.node.info.platform='windows';
  Object.assign(item.live,{desktopReady:true,features:['desktop.builtin','jobs'],desktopStatus:{installed:true,state:'ready'}});
}});
const types={'.css':'text/css','.js':'text/javascript','.svg':'image/svg+xml','.html':'text/html','.png':'image/png','.json':'application/json','.wasm':'application/wasm','.webmanifest':'application/manifest+json','.woff2':'font/woff2'};
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1');
  const name=url.pathname;
  if(name===artifact||name===artifact+'/content'){
    if(name===artifact){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,artifact:{
      artifactUuid:pageId,conversationUuid:uuid,fileName:'demo.html',mimeType:'text/html',sizeBytes:Buffer.byteLength(markup)}}))}
    else {res.writeHead(200,{'Content-Type':'text/html','Content-Disposition':'attachment; filename=demo.html'});res.end(markup)}
    return;
  }
  if(name==='/api/conversations/manual/artifacts/document/content'){
    res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8'});res.end('OpenBear');return;
  }
  if(/^\/api\/conversations\/manual\/resources\/photo\/(content|thumbnail)$/.test(name)){
    res.writeHead(200,{'Content-Type':'image/png'});fs.createReadStream(path.join(__dirname,'../.generated/icon.png')).pipe(res);return;
  }
  if(name===`/api/conversations/${uuid}/resources/photo/content`){
    res.writeHead(200,{'Content-Type':'image/png'});fs.createReadStream(path.join(__dirname,'../.generated/icon.png')).pipe(res);return;
  }
  if(name.startsWith('/api/')){
    const query=Object.fromEntries(url.searchParams);
    const params={path:name,url,method:req.method,body:{},query};
    let result;
    if(name==='/api/auth/mode')result={json:{ok:true,mode:'controller'}};
    else if(name==='/api/auth/session')result={json:{ok:true,authenticated:true,mode:'controller',chatId:123}};
    else if(name==='/api/system/version'){
      const frontend=JSON.parse(fs.readFileSync(path.join(base,'build-info.json')));
      result={json:{ok:true,version:frontend.version,frontend}};
    }
    else if(name==='/api/conversations/manual/resources')result={json:{ok:true,view:'files',items:[photo]}};
    else if(name===`/api/conversations/${uuid}/resources/photo`||name==='/api/conversations/manual/resources/photo')
      result={json:{ok:true,artifact:{...photo,source:'resource',conversationUuid:name.split('/')[3]}}};
    else if(name==='/api/kb-notes/tree')result={json:{ok:true,items:[note]}};
    else if(name==='/api/kb-notes/items/sample')result={json:{ok:true,note}};
    else if(name.startsWith('/api/skills'))result={json:{ok:true,items:[skill],item:skill}};
    else if(name.startsWith('/api/memory/render-logs'))result={json:{ok:true,items:[{id:1}],total:1,item:{id:1}}};
    else if(name==='/api/mcp/status')result={json:{ok:true,enabled:true,servers:[{key:'test',name:'test',enabled:true,status:'connected'}],tools:[]}};
    else if(name==='/api/inner-apps'){
      let raw='';for await(const chunk of req)raw+=chunk;
      const input=JSON.parse(raw||'{}');
      const doc=input.appId==='budget'?budget:input.version===7?{...demo,version:7,snapshot:'disk7'}:demo;
      const selection={kind:'app_selection',id:doc.appId,itemId:'sel_'+'a'.repeat(32),version:doc.version,snapshot:doc.snapshot,indices:[],values:{},label:doc.title};
      result={json:input.action==='selection'?{ok:true,...selection}:{ok:true,apps:[demo,budget],doc,pinned:[],versions:[demo],lastOpenedAt:Date.now(),stateRevision:0}};
    }
    else if(name.startsWith('/api/settings')||name==='/api/rath/options')result=await featureApi(features,params);
    else if(name.startsWith('/api/servers'))result=await servers.handle(params);
    else result=chat.handle(params);
    if(name==='/api/settings/specs')result.json.domains.push({key:'notifications',title:'通知',sections:[{key:'notifications',paths:[]}]});
    if(name==='/api/conversations/manual/state'){
      result.json.operations=['user_message','assistant_message'].map((opType,i)=>({opId:'op'+i,displaySeq:i+1,opType,turnId:'turn1',status:'completed',
        payload:{text:i?demo.summary+'\n\n[交互演示 demo.html]('+artifact+'/content)':'查看备份',complete:true,...(i?{presentations:[{...demo,displayId:'disk8',intent:'inline'}]}:{})}}));
      result.json.frameSeq=2;
    }
    res.writeHead(result.status||200,{'Content-Type':'application/json'});res.end(JSON.stringify(result.json));return;
  }
  const file=path.resolve(base,path.extname(name)?'.'+name:'index.html');
  if(!file.startsWith(base+path.sep)||!fs.existsSync(file)){res.writeHead(404);res.end();return}
  res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream'});
  fs.createReadStream(file).pipe(res);
});
let deskTransport=false;
server.on('upgrade',(req,socket)=>{
  if(req.url.startsWith('/api/servers/srv-papa/desktop/native'))deskTransport=true;
  socket.destroy();
});
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(test){for(let i=0;i<120;i++){const result=await test();if(result)return result;await pause(70)}throw Error('missing '+test)}
const find=pattern=>BrowserWindow.getAllWindows().find(w=>w.isVisible()&&w.webContents.getURL().includes(pattern));
async function capture(win,name){
  const image=await win.webContents.capturePage();
  fs.writeFileSync(path.join(root,name+'.png'),image.toPNG());
}
function geometry(){
  const one=s=>document.querySelector(s);
  const r=one('#obd-controls').getBoundingClientRect();
  const box=one('.app-main').getBoundingClientRect();
  const hits=[...document.querySelectorAll('.app-main button,.app-main input,.app-main select,.app-main a,.sidebar-rail button')].filter(el=>{
    const b=el.getBoundingClientRect();
    if(!b.width||!b.height||b.right<=r.left||b.left>=r.right||b.top>=r.bottom||b.bottom<=r.top)return false;
    // A scrolled child can have a matching bounding box outside its scrollport.
    const x=(Math.max(b.left,r.left)+Math.min(b.right,r.right))/2;
    const y=(Math.max(b.top,r.top)+Math.min(b.bottom,r.bottom))/2;
    return document.elementsFromPoint(x,y).some(target=>el.contains(target));
  });
  const region=s=>one(s)&&getComputedStyle(one(s)).webkitAppRegion;
  return {page:location.pathname,width:innerWidth,gap:[innerWidth-box.right,innerHeight-box.bottom],radius:getComputedStyle(one('.app-main')).borderRadius,
    hits:hits.map(el=>el.className),brand:region('.sidebar-heading'),rail:region('.sidebar-rail'),button:region('.sidebar-new-session'),
    header:region('.console-header,.admin-page-header,.settings-header,.statistics-header,.kb-tree-header'),restart:region('.settings-restart')};
}
dialog.showMessageBox=async(_,o)=>{log('dialog '+o.message);return {response:0}};
require(path.resolve(__dirname,process.env.OBD_TEST_CORE||'..','src/main.cjs'));
server.listen(0,'127.0.0.1',async()=>{
  const origin='http://127.0.0.1:'+server.address().port;
  const auth=await until(()=>find('login.html'));
  await auth.webContents.executeJavaScript(`document.querySelector('#origin').value=${JSON.stringify(origin)};document.querySelector('.main').click()`);
  const win=await until(()=>find(origin));const wc=win.webContents;
  const js=code=>wc.executeJavaScript(code);
  const check=async(file)=>{
    await until(()=>js(`!!document.querySelector('.app-main')`));await pause(540);
    const info=await js(`(${geometry})()`);log(file+' '+JSON.stringify(info));
    await capture(win,file);
    assert.deepEqual(info.hits,[],file);assert.equal(info.radius,'0px',file);
    assert.ok(info.gap.every(n=>Math.abs(n)<1),file);
    if(info.width>760){
      assert.equal(info.brand,'drag',file);assert.equal(info.rail,'drag',file);assert.equal(info.button,'no-drag',file);
      assert.equal(info.header,'drag',file);
      if(file.startsWith('settings'))assert.equal(info.restart,'no-drag',file);
    }
  };
  const visit=async name=>{
    if(name.startsWith('settings?')){
      // History entries and deep links still support the legacy in-page view.
      await js(`history.pushState({},'',${JSON.stringify('/'+name)});window.dispatchEvent(new PopStateEvent('popstate'))`);
    }else await js(`window.dispatchEvent(new CustomEvent('openbear:open-page',{detail:{path:${JSON.stringify('/'+name)}}}))`);
    await until(()=>js(`location.pathname===${JSON.stringify('/'+name.split('?')[0])}`));
    await check(name.startsWith('settings?')?name.slice(17):name.split('?')[0]||'apps');
  };
  await until(()=>js(`!!document.querySelector('.console-header')`));await pause(300);await visit('chat?id=manual');
  if(process.env.OBD_TEST_INNER){
    await require('./inner-app-window.cjs')({win,js,until,pause,log,capture,visit});
    return done();
  }
  if(win.isFocused()){
    const tap=async selector=>{
      const xy=await until(()=>js(`(()=>{const e=document.querySelector('${selector}');if(!e)return;
        e.scrollIntoView({block:'center',behavior:'instant'});const r=e.getBoundingClientRect();
        const x=Math.floor(r.left+r.width/2),y=Math.floor(r.top+r.height/2);
        if(e.contains(document.elementFromPoint(x,y)))return {x,y}})()`));
      for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({type,...xy,button:'left',clickCount:1});
    };
    await tap('.artifact-card--html .artifact-card-open');
    const html=await until(()=>find('https://preview.invalid/'));
    const view=html.webContents;
    assert.notEqual(view.session,wc.session);
    assert.ok(await view.executeJavaScript(`origin==='null'&&!opener&&!window.obd&&!window.require&&!window.process`));
    assert.equal(await view.executeJavaScript(`const b=document.querySelector('button');b.click();b.textContent`),'42');
    html.close();await until(()=>html.isDestroyed());win.focus();await until(()=>win.isFocused());
    await tap('.rail-downloads');
    const files=await until(()=>find('downloads.html'));
    assert.equal(await files.webContents.executeJavaScript('typeof window.obd'),'undefined');
    files.close();await until(()=>files.isDestroyed());win.focus();await until(()=>win.isFocused());
    for(const type of ['keyDown','keyUp'])wc.sendInputEvent({type,keyCode:'J',modifiers:[process.platform==='darwin'?'meta':'control']});
    const opened=await until(()=>find('downloads.html'));opened.close();await until(()=>opened.isDestroyed());
    win.focus();log('isolated interactive HTML + downloads button and shortcut OK');
  }
  const initial=win.getSize();
  win.setSize(510,640);await pause(550);
  const narrow=await js(`(()=>{
    const ball=document.querySelector('.assistant-ball').getBoundingClientRect();
    const box=document.querySelector('.composer-box').getBoundingClientRect();
    return {ballBottom:ball.bottom,composerTop:box.top};
  })()`);
  await capture(win,'chat-snap');log('snap '+JSON.stringify(narrow));
  assert.ok(narrow.ballBottom<=narrow.composerTop-8,'assistant covers the composer');
  win.setSize(...initial);await pause(550);
  const tools=await require('./layers.cjs')({win,js,until,pause,log,capture,visit});
  await js(`document.querySelector('.work-items-entry').click()`);
  await until(()=>js(`!!document.querySelector('.wi-head')?.checkVisibility()`));await pause(420);
  await capture(win,'drawer');
  const covered=await js(`(()=>{const e=document.querySelector('.wi-head button');const b=e.getBoundingClientRect();return !e.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2))})()`);
  log('drawer close covered='+covered);
  assert.equal(covered,false);
  await js(`document.querySelector('.wi-head button').click()`);await pause(370);
  await wc.executeJavaScript(`document.querySelector('.sidebar-footer-settings').click()`,true);
  const preferences=await until(()=>find('settings.html'));
  assert.ok(wc.getURL().includes('/chat'));
  preferences.close();await until(()=>preferences.isDestroyed());win.focus();
  await visit('settings?section=channels');
  await until(()=>js(`!!document.querySelector('.settings-restart')`));await check('settings');
  assert.ok(!await js(`document.querySelector('.settings-header').textContent.includes('PWA')`));
  assert.ok(await js(`!!document.querySelector('.settings-client-menu')`));
  await js(`document.querySelectorAll('.settings-tab')[3].click()`);
  await until(()=>js(`[...document.querySelectorAll('.settings-domain')].find(b=>b.textContent.includes('通知'))?.click()||!!document.querySelector('[role=switch][aria-label=桌面通知]')`));
  await pause(250);await capture(win,'notices');
  if(win.isFocused()){
    for(const enabled of [false,true]){
      const pt=await js(`(()=>{const b=document.querySelector('[role=switch][aria-label=桌面通知]').getBoundingClientRect();return {x:Math.floor(b.left+b.width/2),y:Math.floor(b.top+b.height/2)}})()`);
      for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({type,...pt,button:'left',clickCount:1});
      await until(()=>js(`window.obd.notificationsEnabled()===${enabled}`));
      assert.equal(JSON.parse(fs.readFileSync(path.join(root,'profile/desktop.json'))).notices,enabled);
    }
    log('native notifications off + on');
  }else log('notification toggle requires a focused window');
  await js(`document.querySelector('.settings-tab').click()`);
  const [w,h]=win.getSize();win.setSize(820,640);await check('settings-compact');
  win.setSize(510,640);await check('settings-snap');win.setSize(w,h);
  await js(`document.documentElement.classList.add('dark');document.documentElement.dataset.theme='dark';document.documentElement.style.colorScheme='dark'`);
  for(const page of ['settings?section=agents','settings?section=logs','memory','secrets','docs','notes','?page=apps','cron','skills','mcp','instances','statistics','webhooks','servers']){
    await visit(page);await tools.admin(page);
    if(process.platform==='linux'){
      win.setMinimumSize(390,360);
      for(const width of [820,390]){
        win.setSize(width,660);await pause(520);
        const info=await js(`(${geometry})()`);
        log('compact '+page+' '+width+' '+JSON.stringify(info.hits));
        await capture(win,'compact-'+width+'-'+page.replace(/[^a-z]/g,'_'));
        assert.deepEqual(info.hits,[],page+' '+width);
      }
      win.setSize(w,h);await pause(300);
    }
  }
  const selector=`a[href*="desktop=srv-papa"]`;
  await until(()=>js(`!!document.querySelector('${selector}')`));
  await js(`document.querySelector('${selector}').click()`);
  const desktop=await until(()=>find('desktop=srv-papa'));
  const remote=code=>desktop.webContents.executeJavaScript(code);
  await until(()=>remote(`!!document.querySelector('.bd-root,.desktop-status')`));await pause(750);
  await capture(desktop,'remote');
  assert.equal(desktop.webContents.session,wc.session);
  assert.equal(await remote('window.obd===undefined&&window.opener===null'),true);
  const bounds=await remote(`(()=>{const r=document.querySelector('.bd-root,.desktop-status').getBoundingClientRect();return [r.top,innerHeight-r.bottom,document.title]})()`);
  log('desktop '+JSON.stringify(bounds));assert.ok(bounds[0]>=38&&Math.abs(bounds[1])<=1);
  assert.ok(win.isVisible()&&wc.getURL().includes('/servers')&&!wc.getURL().includes('desktop='));
  await js(`document.querySelector('${selector}').click()`);await pause(300);
  assert.equal(BrowserWindow.getAllWindows().length,2);
  await until(()=>deskTransport);
  log('desktop transport requested');
  let entered=false,exited=false;
  desktop.once('enter-full-screen',()=>{entered=true;log('system fullscreen entered')});
  desktop.once('leave-full-screen',()=>{exited=true;log('system fullscreen left')});
  await desktop.webContents.executeJavaScript(`document.querySelector('.bd-root,.desktop-status').requestFullscreen()`,true);
  await until(()=>remote(`document.fullscreenElement&&getComputedStyle(document.getElementById('obd-controls')).display==='none'`));
  log('desktop fullscreen');
  // The DOM event can precede the asynchronous macOS Space transition.
  if(process.platform==='darwin')await until(()=>entered);
  await remote('document.exitFullscreen();void 0');
  await until(()=>remote(`!document.fullscreenElement`));
  if(process.platform==='darwin')await until(()=>exited);
  await pause(450);
  await remote(`setTimeout(()=>[...document.querySelectorAll('button')].find(b=>b.textContent.includes('返回服务器'))?.click(),120)`);
  await until(()=>desktop.isDestroyed());assert.ok(win.isVisible());
  await js(`window.open('/api/conversations/manual/artifacts/document/content','_blank','noopener');void 0`);
  const preview=await until(()=>find('viewer.html'));
  await until(()=>preview.webContents.executeJavaScript(`document.getElementById('obd-drag')?.textContent==='附件预览'`));
  const toolbar=await preview.webContents.executeJavaScript(`document.getElementById('obd-controls').getBoundingClientRect().bottom`);
  const content=preview.contentView.children.at(-1);
  assert.ok(toolbar<=content.getBounds().y);assert.equal(content.getBounds().y,38);
  preview.close();await until(()=>preview.isDestroyed());assert.ok(win.isVisible());
  log('preview title + close OK');
  win.focus();
  for(const type of ['keyDown','keyUp'])wc.sendInputEvent({type,keyCode:'N',modifiers:[process.platform==='darwin'?'meta':'control']});
  await until(()=>js(`new URLSearchParams(location.search).get('id')==='local:new' && document.activeElement.matches('.reference-editor-content')`));
  wc.insertText('第一行');await pause(100);
  for(const type of ['keyDown','keyUp'])wc.sendInputEvent({type,keyCode:'Enter',modifiers:['shift']});
  wc.insertText('第二行');await pause(180);
  assert.match(await js('document.activeElement.innerText'),/第一行\s+第二行/);
  log('new session + multiline input OK');done();
});
