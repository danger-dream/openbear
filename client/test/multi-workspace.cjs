// Electron integration with isolated profiles and two loopback controllers; no real OS shortcuts or external delivery.
'use strict';
const {app,BrowserWindow,Tray,globalShortcut,dialog}=require('electron');
const http=require('node:http');
const path=require('node:path');
const fs=require('node:fs');
const assert=require('node:assert/strict');
const root=process.env.OBD_FIXTURE_DIR;
if(!root||!path.isAbsolute(root)||fs.readdirSync(root).length)throw Error('OBD_FIXTURE_DIR must be an empty directory');
for(const key of ['appData','userData','sessionData','downloads'])app.setPath(key,root);
globalShortcut.register=()=>true;globalShortcut.unregister=()=>{};
let menu;
Tray.prototype.setContextMenu=value=>{menu=value};
const prompts=[];
dialog.showMessageBox=async(...args)=>{
  const {message}=args.at(-1);prompts.push(message);
  return {response:['退出当前登录？','解除本客户端与主控的关联？'].includes(message)?1:0};
};
const log=message=>console.log(message);
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn){for(let n=0;n<200;n++){const value=await fn();if(value)return value;await pause(50)}throw Error('Timeout: '+fn)}
const js=(win,code)=>win.webContents.executeJavaScript(code);
const tray=name=>{const item=menu.items.find(i=>i.label.startsWith(name));assert.ok(item?.enabled,name);item.click()};
const file=path.join(root,'desktop.json'),prefs=()=>JSON.parse(fs.readFileSync(file));
const find=url=>BrowserWindow.getAllWindows().find(w=>w.isVisible()&&w.webContents.getURL().startsWith(url));
const list=name=>BrowserWindow.getAllWindows().filter(w=>w.isVisible()&&w.webContents.getURL().endsWith('/'+name+'.html'));
const action=async(w,selector)=>{
  w.focus();await until(()=>w.isFocused());
  const [x,y]=await js(w,`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.scrollIntoView({block:'nearest'});const r=el.getBoundingClientRect();return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)]})()`);
  for(const type of ['mouseDown','mouseUp'])w.webContents.sendInputEvent({type,x,y,button:'left',clickCount:1});
  await pause(90);
};
async function selectFromMenu(w,...keys){
  // The notification and its previous owner can still be losing X11 focus.
  await until(()=>w.isFocused()&&js(w,`new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(document.hasFocus()))))`));
  await action(w,'.obd-label');
  await until(()=>js(w,`!!document.querySelector('.obd-workspace-menu:popover-open')`));
  for(const keyCode of [...keys,'Enter']){
    w.webContents.sendInputEvent({type:'keyDown',keyCode});
    if(keyCode==='Enter')w.webContents.sendInputEvent({type:'char',keyCode:'\r'});
    w.webContents.sendInputEvent({type:'keyUp',keyCode});
    await pause(40);
  }
}
function server(id,version){
  const state={items:[],reads:0,registered:false,updates:0,loads:0,version,logouts:0,starts:0,polls:0};
  const listener=http.createServer((req,res)=>{
    const url=new URL(req.url,'http://localhost');
    function json(body){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true,...body}))}
    if(url.pathname==='/api/auth/session'&&state.delay){
      state.resume=()=>{state.delay=false;json({mode:'controller',chatId:id})};return;
    }
    if(url.pathname==='/api/auth/session'&&state.login&&!req.headers.cookie?.includes('openbear_web_session=')){
      res.writeHead(401,{'Content-Type':'application/json'});return res.end(JSON.stringify({ok:false}));
    }
    switch(url.pathname){
      case '/api/auth/login/start':state.starts++;return json({requestUuid:'new',confirmCode:'ABC1'});
      case '/api/auth/login/status/new':state.polls++;return json({status:'approved'});
      case '/api/auth/login/consume/new':res.setHeader('Set-Cookie',`openbear_web_session=${id}; HttpOnly; SameSite=Lax; Path=/`);return json({});
      case '/api/auth/mode':case '/api/auth/session':return json({mode:'controller',chatId:id});
      case '/api/auth/logout':
        state.logouts++;state.cookie=req.headers.cookie;
        if(state.waitLogout){state.complete=()=>json({});return}
        return json({});
      case '/api/system/version':return json({version});
      case '/api/notifications/desktop':state.registered=true;return json({targetId:'pc'});
      case '/api/notifications/settings':return json({targets:[{id:'pc',kind:'desktop',current:true}]});
      case '/api/notifications':return json({items:state.items,unread:state.items.filter(i=>!i.read).length});
      case '/api/notifications/read':state.reads++;for(const i of state.items)i.read=true;return json({});
      case '/api/client/update':state.updates++;return json({state:'current'});
    }
    res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});
    if(url.pathname==='/settings')return res.end('<script>obdSettings.connect(m=>obdSettings.rendered(m.serial))</script><textarea id="draft"></textarea>');
    state.loads++;
    res.end(`<!doctype html><title>工作区</title><div id="app"><aside class="app-sidebar" style="width:250px"><div class="sidebar-heading"><strong>OpenBear</strong></div></aside><section class="app-main"><textarea></textarea></section></div>
      <script>obd.settingsStatus({state:'online',version:'${state.version}'});window.addEventListener('obd:open',e=>{window.selected=e.detail;history.pushState(null,'','/chat?id='+e.detail.conversationUuid)});</script>`);
  });
  return new Promise(resolve=>listener.listen(0,'127.0.0.1',()=>resolve(Object.assign(state,{listener,origin:'http://127.0.0.1:'+listener.address().port}))));
}
async function terminals(){
  const {WebSocketServer}=require('node:module').createRequire(path.resolve(__dirname,'../../web/package.json'))('ws');
  const [a,b]=await Promise.all([server(1,'0.20.1'),server(2,'0.20.1')]);
  const workspaces=[{origin:a.origin,name:'工作',keepAlive:false},{origin:b.origin,name:'日常'}];
  fs.writeFileSync(file,JSON.stringify({origin:a.origin,workspaces,notices:false}));
  let accept,first,second;
  const sockets=new WebSocketServer({server:a.listener,verifyClient:({req},done)=>{
    if(req.url.includes('/slow/'))accept=done;
    else done(!req.url.includes('/failed/'));
  }});
  sockets.on('connection',(socket,req)=>{
    if(req.url.includes('/slow/'))second=socket;
    if(req.url.includes('/one/'))first=socket;
  });
  new WebSocketServer({server:b.listener});
  require('../src/main.cjs');
  const win=await until(()=>find(a.origin)),read=code=>js(win,code);
  const status=()=>read(`fetch('/api/auth/session').then(r=>r.status,()=>0)`);
  const away=async()=>{tray('日常');await until(()=>find(b.origin));await pause(1900)};
  const back=async()=>{tray('工作');await until(()=>win.isVisible());assert.equal(await status(),200)};
  // Use raw sockets: old pages have no host lifecycle hooks, and a terminal
  // can stay mounted while the user changes the selected SPA route.
  await read(`history.pushState(null,'','/servers');window.pauses=0;
    window.addEventListener('obd:workspace-pause',()=>pauses++);
    window.shell=id=>new WebSocket('ws://'+location.host+'/api/servers/'+id+'/terminal?cols=80&rows=24');
    window.one=shell('one');window.two=shell('slow');void 0`);
  await until(()=>accept&&first&&read('one.readyState===1'));await read(`history.pushState(null,'','/chat')`);
  await away();assert.equal(await status(),200);assert.equal(await read('pauses'),0);
  first.close();await pause(1900);assert.equal(await status(),200,'pending handshake alone must keep the room online');
  accept(true);await until(()=>second&&read('two.readyState===1'));await back();await away();
  assert.equal(await read('two.readyState'),1);assert.equal(await read('pauses'),0);
  second.terminate();await until(()=>read('pauses===1'));assert.equal(await status(),0);
  await back();
  await read(`window.failed=shell('failed');window.other=new WebSocket('${b.origin.replace('http:','ws:')}/api/servers/x/terminal');
    window.events=new WebSocket('ws://'+location.host+'/api/events/ws');
    const child=document.body.appendChild(document.createElement('iframe'));
    window.nested=new child.contentWindow.WebSocket('ws://'+location.host+'/api/servers/x/terminal');void 0`);
  await until(()=>read('failed.readyState===3&&other.readyState===1&&events.readyState===1&&nested.readyState===1'));
  await away();assert.equal(await status(),0,'failed, foreign, ordinary and subframe sockets must not pin the room');
  await back();await read(`window.old=shell('old');void 0`);await until(()=>read('old.readyState===1'));
  win.webContents.reload();await until(()=>a.loads===2&&!win.webContents.isLoading());
  await away();assert.equal(await status(),0,'reload must forget the previous document');
  await back();await read(`window.last=new WebSocket('ws://'+location.host+'/api/servers/last/terminal');void 0`);
  await until(()=>read('last.readyState===1'));
  await read(`window.dispatchEvent(new Event('openbear:session-ended'))`);
  await until(()=>read('last.readyState===3'));assert.equal(await status(),0,'expiry overrides active terminals');
  log('PASS: terminal handshake, multi-pane lifetime, final close, foreign sockets, reload and expiry');
}
async function switching(){
  const [a,b,c,d]=await Promise.all([1,2,3,4].map(id=>server(id,'0.20.1')));
  const workspaces=[a,b,c,d].map(({origin},i)=>({origin,name:['工作','日常','项目','其他'][i],autoConnect:!i,keepAlive:i!==3}));
  a.items=[{id:'alert',type:'server',title:'主机',createdAt:Date.now(),read:false,path:'/servers'}];
  fs.writeFileSync(file,JSON.stringify({origin:a.origin,workspaces,notices:false}));
  require('../src/main.cjs');
  const first=await until(()=>find(a.origin));
  const checked=()=>menu.items.filter(i=>i.checked).map(i=>i.label.split('　')[0]);
  b.delay=true;tray('日常');await until(()=>b.resume);tray('工作');
  assert.deepEqual(checked(),['工作']);assert.ok(menu.items.some(i=>i.label==='退出登录 · 工作'));
  tray('项目');const third=await until(()=>find(c.origin));b.resume();await pause(350);
  assert.deepEqual(checked(),['项目']);assert.equal(prefs().origin,c.origin);assert.ok(third.isVisible());
  tray('工作');await until(()=>first.isFocused());
  await js(first,`window.open('/servers?desktop=fixture');void 0`);
  const remote=await until(()=>find(a.origin+'/servers?desktop='));tray('日常');const second=await until(()=>find(b.origin));
  remote.close();await until(()=>first.isFocused());assert.ok(!second.isVisible());
  await js(first,`window.onbeforeunload=e=>e.preventDefault();void 0`);
  tray('日常');await until(()=>second.isFocused());app.quit();await until(()=>prompts.some(m=>m.includes('未保存')));
  await until(()=>first.isFocused());assert.ok(!second.isVisible());await js(first,'window.onbeforeunload=null');
  tray('通知中心');const center=await until(()=>list('notifications')[0]);
  await until(()=>js(center,`!!document.querySelector('[data-action=open][data-key]')`));
  await action(center,'[data-action=open][data-key]');const target=await until(()=>find(a.origin+'/servers'));
  await until(()=>a.reads===1);assert.ok(!center.isVisible());target.close();
  const {partitionFor}=require('../src/policy.cjs');
  const ses=require('electron').session.fromPartition(partitionFor(d.origin));
  await ses.cookies.set({url:d.origin,name:'openbear_web_session',value:'fixture',httpOnly:true,path:'/'});
  tray('管理主控');const settings=await until(()=>list('settings')[0]);
  await action(settings,'[aria-label="管理 · 其他"]');await action(settings,'[aria-label="退出此主控的登录 · 其他"]');
  await until(()=>d.logouts===1);assert.match(d.cookie,/openbear_web_session=fixture/);assert.equal(d.loads,0);
  await until(async()=>!(await ses.cookies.get({url:d.origin})).length);settings.close();
  d.login=true;tray('其他');const auth=await until(()=>list('login')[0]);
  await action(auth,'.main');await until(()=>d.starts===1);
  a.waitLogout=true;tray('退出登录');await until(()=>a.complete);await pause(2100);
  await until(()=>d.polls===1&&auth.isDestroyed()&&find(d.origin));a.complete();
  await pause(250);assert.equal(d.starts,1);assert.equal(b.logouts+c.logouts,0);assert.ok(find(d.origin));
  const last=find(d.origin),fetchSession=()=>js(last,`fetch('/api/auth/session').then(r=>r.status,()=>0)`);
  assert.equal(await fetchSession(),200);
  last.hide();await pause(2000);assert.equal(await fetchSession(),0);
  tray('客户端设置');await until(()=>list('settings').length);await until(async()=>await fetchSession()===200);
  assert.ok(!last.isVisible());tray('显示 OpenBear');await until(()=>last.isVisible());
  assert.equal(d.loads,1);
  log('PASS: slow switch, tray target, remote/quit return, notification focus, offline logout, simultaneous approval and suspension');
}
async function run(){
  if(process.argv.at(-1)==='switching')return switching();
  if(process.argv.at(-1)==='terminals')return terminals();
  const [a,b]=await Promise.all([server(1,'0.19.8'),server(2,'0.20.1')]);
  const workspaces=[{origin:a.origin,name:'工作'},{origin:b.origin,name:'日常'}];
  fs.writeFileSync(file,JSON.stringify({origin:a.origin,workspaces,updateOrigin:a.origin,notices:true}));
  let healthy=0;
  globalThis.__obdRuntime={running:{version:'1.0.0'},state:{},trust:{},get:()=>null,healthy(){healthy++},receive(){},identity(){},updateOrigin:()=>prefs().updateOrigin};
  require(path.resolve(process.env.OBD_TEST_CORE||path.resolve(__dirname,'..'),'src/main.cjs'));
  const first=await until(()=>find(a.origin));await until(()=>a.registered&&b.registered);
  assert.equal(healthy,1,'fast resume must acknowledge the initialized login form before closing it');
  first.setBounds({x:58,y:72,width:918,height:760});await pause(120);
  const corner=(win,main,dx,dy)=>{
    const m=main.getBounds(),p=win.getBounds();
    return Math.abs(p.x+p.width-m.x-m.width+dx)<=1&&Math.abs(p.y+p.height-m.y-m.height+dy)<=1;
  };
  assert.equal(b.loads,0);
  await until(()=>js(first,`!!document.querySelector('.obd-spaces')`));
  assert.equal(await js(first,`!!document.querySelector('.obd-space-footer')`),false);
  await js(first,`document.querySelector('textarea').value='保留输入';localStorage.setItem('fixture','工作');window.file=new File(['a'],'附件.txt')`);
  tray('管理主控');const settingsA=await until(()=>list('settings')[0]);
  await until(()=>js(settingsA,`!!document.querySelector('[data-workspace-action=split]')`));
  const panel=await until(()=>settingsA.contentView.children[0]);
  await until(()=>js(panel,`!!document.getElementById('draft')`));
  await js(panel,`document.getElementById('draft').value='未提交设置'`);
  b.items=[{id:'one',type:'cron_completed',title:'自动任务',createdAt:Date.now(),notify:true,read:false,conversationUuid:'result'}];
  const popup=await until(()=>list('notice')[0]);assert.match(await js(popup,'document.body.innerText'),/日常/);
  const {screen}=require('electron');
  const area=screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const toast=popup.getBounds();
  assert.equal(toast.x+toast.width,area.x+area.width-14,'automatic notifications stay on the display');
  assert.equal(toast.y+toast.height,area.y+area.height-18);
  await js(popup,`document.getElementById('open').click()`);
  const second=await until(()=>find(b.origin));await until(()=>b.reads===1);
  assert.equal(await js(second,`window.selected.conversationUuid`),'result');
  assert.equal(await js(second,`localStorage.getItem('fixture')`),null);
  assert.equal(first.isVisible(),false);assert.equal(prefs().updateOrigin,a.origin);
  assert.equal(await js(panel,`document.getElementById('draft').value`),'未提交设置');
  await selectFromMenu(second,'Home');await until(()=>first.isFocused()&&!second.isVisible());
  await selectFromMenu(first,'Down','Down','Down');
  await until(()=>first.isVisible()&&second.isFocused());
  second.setBounds({x:348,y:126,width:860,height:710});await pause(120);
  tray('通知中心');const center=await until(()=>list('notifications')[0]);
  await until(()=>center.isFocused()&&corner(center,second,16,16));
  tray('工作');await until(()=>first.isFocused());tray('通知中心');
  await until(()=>corner(center,first,16,16));assert.equal(list('notifications').length,1);
  center.close();await until(()=>center.isDestroyed());
  await selectFromMenu(first,'Down','Down','Down');
  await until(()=>!first.isVisible()&&second.isFocused());
  assert.equal(prefs().updateOrigin,a.origin);
  tray('管理主控');await until(()=>list('settings').length===2);
  const settingsB=list('settings').find(win=>win!==settingsA);
  await action(settingsB,'[aria-label="分离 · 日常"]');await until(()=>first.isVisible()&&second.isVisible());
  tray('工作');await until(()=>first.isFocused());
  assert.deepEqual(await js(first,`[document.querySelector('textarea').value,window.file.name]`),['保留输入','附件.txt']);
  await action(settingsA,'[data-section=cache]');await action(settingsA,'[aria-label="清理 · 工作"]');await action(settingsA,'#workspaceSubmit');
  assert.equal(await js(first,`localStorage.getItem('fixture')`),'工作');
  assert.equal(a.loads,1);assert.equal(b.loads,1);
  await action(settingsB,'[aria-label="合并 · 日常"]');await until(()=>!first.isVisible()&&second.isVisible());
  async function confirmSource(origin,lock=false){
    tray('添加主控');const auth=await until(()=>list('login')[0]);
    await until(()=>js(auth,`!document.getElementById('source').disabled`));
    await js(auth,`document.getElementById('origin').value=${JSON.stringify(origin)};
      document.getElementById('name').value='临时';document.getElementById('source').click();document.querySelector('.main').click()`);
    if(lock)globalThis.__obdRuntime.state.trial='fixture';
    await action(auth,'#confirm');
    if(lock){
      await until(()=>js(auth,`document.getElementById('status').textContent.includes('不能切换更新来源')`));
      delete globalThis.__obdRuntime.state.trial;
      auth.close();await until(()=>auth.isDestroyed());
    }
  }
  const c=await server(3,'0.20.2');c.delay=true;
  await confirmSource(c.origin);await until(()=>c.resume);
  await action(settingsA,'[data-section=about]');
  await js(settingsA,`const field=document.getElementById('updateOrigin');field.selectedIndex=1;field.dispatchEvent(new Event('change'))`);
  await action(settingsA,'#workspaceSubmit');await until(()=>prefs().updateOrigin===b.origin);
  c.resume();await until(()=>find(c.origin)&&prefs().origin===c.origin);
  assert.equal(prefs().updateOrigin,b.origin,'a waiting login cannot undo the newer selection');
  assert.ok(prompts.some(message=>message.includes('另选更新来源')));
  tray('解除客户端绑定');await until(()=>prefs().workspaces.length===2&&!find(c.origin));
  await confirmSource(a.origin,true);assert.equal(prefs().updateOrigin,b.origin,'a newly locked source must not switch');
  await confirmSource(a.origin);await until(()=>prefs().updateOrigin===a.origin&&first.isFocused());
  await confirmSource(b.origin);await until(()=>prefs().updateOrigin===b.origin&&second.isFocused());
  assert.equal(healthy,1,'rendering the login window again does not confirm the core twice');
  assert.equal(a.loads,1);assert.equal(b.loads,1);
  tray('工作');await until(()=>first.isFocused());
  assert.equal(prefs().updateOrigin,b.origin);assert.equal(prefs().device,null);
  tray('退出登录');await until(()=>first.isDestroyed()&&second.isVisible());
  assert.ok(settingsA.isDestroyed()&&!settingsB.isDestroyed());
  assert.equal(prefs().updateOrigin,b.origin);assert.equal(b.loads,1);
  await action(settingsB,'[data-section=workspaces]');
  await action(settingsB,'[aria-label="分离 · 日常"]');
  await until(()=>js(settingsB,`!!document.querySelector('[data-workspace-action=merge]')`));
  await action(settingsB,'[aria-label="管理 · 工作"]');
  await action(settingsB,'[aria-label="移除主控 · 工作"]');
  await until(()=>prefs().workspaces.length===1);
  await until(()=>js(second,`!document.querySelector('.obd-spaces,.obd-space-footer')`));
  assert.equal(await js(settingsB,`!!document.querySelector('[data-workspace-action=merge],[data-workspace-action=split]')`),false);
  assert.ok(!menu.items.find(item=>item.label.startsWith('日常')).label.includes('独立窗口'));
  assert.equal(b.loads,1);
  log('PASS: background notification, drafts, separate settings, split/merge, cache, pinned source, logout and return to a single workspace');
}
function failed(e){console.error(e);app.exit(1)}
process.on('uncaughtException',failed);process.on('unhandledRejection',failed);
setTimeout(()=>failed(Error('fixture timeout')),45000);
run().then(()=>app.exit(0),failed);
