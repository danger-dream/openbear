// Start twice with Electron and the same disposable OBD_FIXTURE_DIR. Loopback only.
'use strict';
const {app,BrowserWindow,dialog,globalShortcut,Tray,shell}=require('electron');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const root=process.env.OBD_FIXTURE_DIR;
if(!root||!path.isAbsolute(root))throw Error('Missing OBD_FIXTURE_DIR');
const profile=path.join(root,'profile'),checkpoint=path.join(root,'sites-check.json');
const cold=fs.existsSync(checkpoint),ports=cold?JSON.parse(fs.readFileSync(checkpoint)):{};
if(!cold){assert.equal(fs.readdirSync(root).length,0);fs.mkdirSync(profile)}
app.setPath('appData',root);app.setPath('userData',profile);app.setPath('sessionData',profile);app.setPath('downloads',root);
let menu,account=1,erase=false;
Tray.prototype.setContextMenu=value=>{menu=value};
globalShortcut.register=()=>true;globalShortcut.unregister=()=>{};
const external=[],servers=[],requests=[];
shell.openExternal=async url=>external.push(url);
dialog.showMessageBox=async()=>({response:1,checkboxChecked:erase});
const tray=name=>menu.items.find(i=>i.label.startsWith(name)).click();
const page=w=>w.webContents.getURL().endsWith('/site.html')?w.contentView.children[0].webContents:w.webContents;
const js=(w,code)=>page(w).executeJavaScript(code);
const title=(w,code)=>w.webContents.executeJavaScript(code);
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check){for(let i=0;i<160;i++){const ok=await check();if(ok)return ok;await wait(50)}throw Error('Timeout: '+check)}
const find=url=>BrowserWindow.getAllWindows().find(w=>w.isVisible()&&page(w).getURL().startsWith(url));
function serve(name,handler){
  const server=http.createServer(handler);servers.push(server);
  return new Promise(resolve=>server.listen(ports[name]||0,'127.0.0.1',()=>{
    ports[name]=server.address().port;resolve('http://127.0.0.1:'+ports[name]);
  }));
}
function controller(req,res){
  const route=new URL(req.url,'http://localhost').pathname;
  const json=body=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,...body}))};
  if(route==='/api/auth/login/start')return json({confirmCode:'TEST',requestUuid:'test'});
  if(route==='/api/auth/login/status/test')return json({status:'approved'});
  if(route==='/api/auth/login/consume/test')res.setHeader('Set-Cookie','openbear_web_session=1; HttpOnly; Path=/');
  if(route.startsWith('/api/auth/'))return json({mode:'controller',chatId:account});
  if(route.startsWith('/api/')){res.writeHead(404);return res.end('{}')}
  if(/^\/native\/(?:index|sdk|obdAdapter|browserFiles)\.js$/.test(route)){
    res.setHeader('Content-Type','text/javascript');
    return res.end(fs.readFileSync(path.join(__dirname,'../../web/src',route)));
  }
  res.writeHead(200,{'Content-Type':'text/html','Set-Cookie':'controller=1; HttpOnly; Path=/'});
  res.end(`<!doctype html><style>html,body{height:100vh}</style><div id="app"><div class="app-main"><button id="launch" style="position:fixed;z-index:100;top:160px;left:100px;width:100px;height:50px">site</button></div></div>
    <script type="module">import {native} from '/native/index.js';window.host=native();
    document.querySelector('#launch').onclick=async()=>{
      window.result=await (window.raw?obd.openSite(window.spec):host.sites.open(window.spec));window.done=true;
    }</script>`);
}
const iconHits=[];
function icons(req,res){
  iconHits.push([req.url,req.headers.cookie,req.headers.referer]);
  const svg='<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="green"/></svg>';
  if(req.url==='/mark.svg'){
    res.writeHead(200,{'Content-Type':'image/svg+xml'});return res.end(svg);
  }
  const href={'/badge/':'../mark.svg','/inline/':'data:image/svg+xml,'+encodeURIComponent(svg),
    '/blocked/':'http://127.0.0.1:'+ports.site+'/not-an-icon'}[req.url];
  if(!href){res.writeHead(404);return res.end()}
  res.writeHead(200,{'Content-Type':'text/html','Set-Cookie':'icon=1; Path=/'});
  res.end(`<head><link rel="icon" href="${href}"><script>window.bad=true</script></head><img src="/not-an-icon">`);
}
let version=1,disconnected=false;
function sample(req,res){
  if(disconnected)return res.destroy();
  if(req.url==='/')return icons({url:'/inline/',headers:req.headers},res);
  if(req.url==='/download'){
    res.writeHead(200,{'Content-Disposition':'attachment; filename=sample.txt'});return res.end('not saved');
  }
  requests.push({url:req.url,cache:req.headers['cache-control'],cookie:req.headers.cookie||''});
  res.writeHead(200,{'Content-Type':'text/html','X-Frame-Options':'DENY','Content-Security-Policy':"frame-ancestors 'none'"});
  if(req.url==='/new')return res.end(`<script>location.replace('/redirected')</script>`);
  res.end(`<!doctype html><title>Misleading title</title><textarea></textarea><output>${version}</output>`);
}
async function open(main,spec,expected=true){
  main.focus();await until(()=>main.isFocused()&&js(main,'document.hasFocus() && !!window.host'));
  await js(main,`window.spec=${JSON.stringify(spec)};window.raw=${!expected};window.done=false;
    new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done())))`);
  const point=await js(main,`(()=>{const r=document.getElementById('launch').getBoundingClientRect();
    return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()`);
  assert.equal(await js(main,`document.elementFromPoint(${point.x},${point.y})?.id`),'launch');
  for(const type of ['mouseDown','mouseUp'])main.webContents.sendInputEvent({type,...point,button:'left',clickCount:1});
  await until(()=>js(main,'window.done'));
  assert.equal(await js(main,'window.result'),expected,JSON.stringify(spec));
}
async function run(){
  const a=await serve('a',controller),b=await serve('b',controller),site=await serve('site',sample);
  if(!cold)fs.writeFileSync(path.join(profile,'desktop.json'),JSON.stringify({origin:a,workspaces:[{origin:a,name:'一号'},{origin:b,name:'二号'}]}));
  const id='site-12345678-abcd-4123-b123-123456789abc',spec={id,url:site+'/start',keep:true};
  const last='/posts/7?view=all#/discussion';
  require(path.resolve(process.env.OBD_TEST_CORE||path.resolve(__dirname,'..'),'src/main.cjs'));
  const main=await until(()=>find(a));await until(()=>js(main,'!!window.host'));
  assert.equal(await js(main,`host.supports('sites.open')&&host.supports('sites.forget')`),true);
  assert.equal(await js(main,`obd.openSite(${JSON.stringify(spec)})`),false,'not a trusted click');
  if(!cold){
    const iconSite=await serve('icons',icons);
    const lookup=async(path,icon='auto')=>js(main,`(async()=>{
      const row=${JSON.stringify({key:id,url:iconSite+path,icon})};
      localStorage.setItem('openbear.sidebar.shortcuts.v1',JSON.stringify({sites:[row],more:[]}));
      return host.sites.icon(row.key,new URL(row.url).origin+new URL(row.url).pathname);
    })()`);
    assert.equal(await js(main,`host.supports('sites.icon')`),true);
    assert.equal(await js(main,`host.sites.icon('${id}','${iconSite}/')`),null);
    assert.equal(await lookup('/manual/','shield'),null);
    assert.equal(await lookup('/inline/?private=1#tab').then(v=>v?.startsWith('data:image/png;base64,')),true);
    assert.match(await lookup('/badge/'),/^data:image\/png;base64,/);
    assert.equal(await lookup('/blocked/'),null);
    assert.ok(iconHits.every(([,cookie,ref])=>!cookie&&!ref));
    assert.deepEqual(iconHits.map(([path])=>path).filter(path=>!/(?:favicon|apple-touch-icon)/.test(path)),
      ['/inline/','/badge/','/mark.svg','/blocked/']);
    assert.equal(requests.length,0);assert.equal(await js(main,'window.bad'),undefined);
    for(const bad of [{id:'site-abc'},{keep:1},{url:'file:///no'},{url:'https://user:pass@localhost'}])await open(main,{...spec,...bad},false);
    assert.equal(await js(main,`navigator.userActivation.isActive`),true);
    assert.equal(await js(main,`obd.openSite(${JSON.stringify(spec)})`),false,'cannot reuse the previous activation');
    await js(main,`window.open('/notes');void 0`);
    const child=await until(()=>find(a+'/notes'));
    assert.equal(await js(child,'typeof obd.openSite+typeof obd.forgetSite+typeof obd.siteIcon'),'undefinedundefinedundefined');child.close();
  }
  await js(main,`localStorage.setItem('openbear.sidebar.shortcuts.v1',JSON.stringify({sites:[{key:'${id}',url:'${spec.url}',label:'演示站点',icon:'compass'}]}))`);
  await open(main,spec);
  const first=await until(()=>find(site));
  assert.ok(await title(first,`document.querySelector('#brand b').textContent==='演示站点'&&!document.querySelector('#compass').hidden`));
  const session=page(first).session;
  assert.equal(page(first).getURL(),cold?site+last:spec.url);
  assert.notEqual(session,main.webContents.session);
  assert.equal(requests.some(r=>r.cookie.includes('controller=')),false);
  assert.equal(await js(first,'typeof obd+typeof require+typeof process'),'undefinedundefinedundefined');
  assert.equal(await js(first,'window.opener'),null);
  assert.equal(first.getTitle(),site);
  const forget=win=>js(win,`host.sites.forget('${id}')`);
  if(cold){
    assert.equal(await js(first,'localStorage.fixture'),'one');
    assert.ok(requests[0].cookie.includes('site=stored'),'persistent cookies remain under site control');
    assert.equal(await forget(main),true);assert.ok(first.isDestroyed());
    await open(main,spec);const reset=find(site);
    assert.equal(page(reset).getURL(),spec.url);assert.equal(await js(reset,'localStorage.fixture'),undefined);
    await js(reset,`localStorage.fixture='owner'; history.pushState({}, '', '/owner')`);
    tray('二号');const second=await until(()=>find(b));await open(second,spec);
    const temporary=find(site),file=path.join(page(temporary).session.storagePath,'address.json');
    assert.ok(fs.existsSync(file));erase=true;tray('解除客户端绑定');
    await until(()=>temporary.isDestroyed()&&!fs.existsSync(file)&&main.isFocused());
    await open(main,spec);assert.equal(find(site),reset);
    tray('退出登录');await until(()=>reset.isDestroyed()&&main.isDestroyed());
    account=2;
    const auth=await until(()=>BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('/login.html')));
    await js(auth,`document.querySelector('#origin').value='${a}';document.querySelector('.main').click()`);
    const other=await until(()=>find(a));await open(other,spec);const next=find(site);
    assert.notEqual(page(next).session,session);assert.equal(page(next).getURL(),spec.url);
    assert.equal(await js(next,'localStorage.fixture'),undefined);
    await js(other,`obd.settingsStatus({state:'expired'})`);await until(()=>next.isDestroyed());
    return;
  }
  await js(first,`document.cookie='site=stored;Max-Age=3600;Path=/';localStorage.fixture='one';
    document.querySelector('textarea').value='draft';history.pushState({},'','${last}')`);
  const count=requests.filter(r=>r.url==='/start').length;
  first.close();await until(()=>!first.isVisible());assert.ok(!first.isDestroyed());
  await open(main,spec);assert.equal(find(site),first);
  assert.equal(await js(first,`document.querySelector('textarea').value`),'draft');assert.equal(requests.filter(r=>r.url==='/start').length,count);
  async function update(modifiers=[],keyCode='F5'){
    version++;
    first.focus();await until(()=>first.isFocused());
    for(const type of ['keyDown','keyUp'])page(first).sendInputEvent({type,keyCode,modifiers});
    await until(()=>js(first,`document.querySelector('output')?.textContent === '${version}'`).catch(()=>false));
    assert.equal(page(first).getURL(),site+last);
    assert.equal(await js(first,'localStorage.fixture'),'one');
  }
  await update();await update(['control']);
  assert.equal(requests.findLast(r=>r.url===last.split('#')[0]).cache,'no-cache');
  await update([process.platform==='darwin'?'meta':'control','shift'],'R');
  async function click(id){
    const pos=await title(first,`(()=>{const r=document.getElementById('${id}').getBoundingClientRect();return {x:Math.floor(r.x+r.width/2),y:Math.floor(r.y+r.height/2)}})()`);
    for(const type of ['mouseDown','mouseUp'])first.webContents.sendInputEvent({type,...pos,button:'left',clickCount:1});
  }
  await js(main,`localStorage.setItem('openbear.sidebar.shortcuts.v1',JSON.stringify({sites:[{key:'${id}',url:'${spec.url}',label:'自动站点',icon:'auto'}]}))`);
  await open(main,spec);assert.equal(find(site),first);
  await until(()=>title(first,`document.querySelector('#brand img').naturalWidth===32`));
  if(process.env.OBD_CAPTURE_SITE){
    for(const dark of [false,true]){
      await main.webContents.executeJavaScriptInIsolatedWorld(1001,[{code:`nativeFrame.theme(${dark})`}]);
      first.setContentSize(dark?620:1100,560);await wait(160);
      fs.writeFileSync(path.join(root,'toolbar-'+dark+'.png'),(await first.capturePage()).toPNG());
    }
  }
  await click('home');await until(()=>page(first).getURL()===spec.url&&!page(first).isLoadingMainFrame());
  await click('back');await until(()=>page(first).getURL()===site+last&&!page(first).isLoadingMainFrame());
  await click('forward');await until(()=>page(first).getURL()===spec.url&&!page(first).isLoadingMainFrame());
  await click('back');await until(()=>page(first).getURL()===site+last&&!page(first).isLoadingMainFrame());
  for(const id of ['reload','force']){
    version++;await click(id);
    await until(()=>js(first,`document.querySelector('output')?.textContent === '${version}'`).catch(()=>false));
    assert.equal(page(first).getURL(),site+last);
  }
  await click('copy');await until(()=>title(first,`!document.querySelector('#copy i').hidden`));
  await click('external');await until(()=>external.length);assert.equal(external.pop(),site+last);
  disconnected=true;await click('force');await until(()=>title(first,`!document.getElementById('failure').hidden`));
  disconnected=false;version++;await click('retry');
  await until(()=>js(first,`document.querySelector('output')?.textContent === '${version}'`).catch(()=>false));
  assert.equal(await js(first,`navigator.permissions.query({name:'geolocation'}).then(p=>p.state)`),'denied');
  let prevented=false;session.once('will-download',event=>{prevented=event.defaultPrevented;event.preventDefault()});
  await js(first,`window.open('${a}/notes');location.href='/download';void 0`);await until(()=>prevented);
  assert.ok(!find(a+'/notes'));assert.deepEqual(external,[]);
  tray('二号');const second=await until(()=>find(b));await until(()=>!first.isVisible());
  await open(second,spec);const alternate=find(site);
  assert.notEqual(page(alternate).session,session);assert.equal(await js(alternate,'localStorage.fixture'),undefined);
  await open(second,{...spec,url:site+'/new'});assert.ok(alternate.isDestroyed());
  const changed=await until(()=>find(site+'/redirected'));
  await open(second,{...spec,keep:false});assert.ok(changed.isDestroyed());
  const once=find(site);assert.equal(page(once).session.isPersistent(),false);
  once.close();await until(()=>once.isDestroyed());
  await open(second,spec);const blank=find(site);
  await js(blank,`location.href='about:blank';void 0`);await until(()=>blank.isDestroyed());
  tray('一号');await until(()=>main.isVisible());await open(main,spec);assert.equal(find(site),first);
  await js(first,`history.pushState({},'','/oauth/callback?code=private');history.pushState({},'','/#access_token=private');
    void 0`);
  await until(()=>title(first,`document.getElementById('copy').title==='复制起始页链接'`));
  await click('external');await until(()=>external.length);assert.equal(external.pop(),spec.url);
  await js(first,`location.href='${b}/elsewhere';void 0`);
  await until(()=>page(first).getURL()===b+'/elsewhere');
  assert.equal(await js(first,'typeof obd'),'undefined');
  assert.ok(!fs.readFileSync(path.join(session.storagePath,'address.json'),'utf8').includes('private'));
  assert.ok(!fs.readFileSync(path.join(profile,'desktop.json'),'utf8').includes(last));
  first.close();await until(()=>!first.isVisible());
  fs.writeFileSync(checkpoint,JSON.stringify(ports));
}
let ended=false;
function finish(error){
  if(ended)return;ended=true;
  if(error){console.error(error);app.exit(1);return}
  app.on('will-quit',()=>{for(const server of servers)server.close();console.log('PASS: sites '+(cold?'restart':'first'))});
  app.quit();
}
process.on('uncaughtException',finish);process.on('unhandledRejection',finish);
setTimeout(()=>{console.error('Sites test timeout');app.exit(1)},45000);
run().then(()=>finish(),finish);
