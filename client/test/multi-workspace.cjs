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
dialog.showMessageBox=async(_,options)=>({response:['退出当前登录？','解除本客户端与主控的关联？'].includes(options?.message)?1:0});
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
  const state={items:[],reads:0,registered:false,updates:0,loads:0,version};
  const listener=http.createServer((req,res)=>{
    const url=new URL(req.url,'http://localhost');
    function json(body){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true,...body}))}
    switch(url.pathname){
      case '/api/auth/mode':case '/api/auth/session':return json({mode:'controller',chatId:id});
      case '/api/auth/logout':return json({});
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
  return new Promise(resolve=>listener.listen(0,'127.0.0.1',()=>resolve(Object.assign(state,{origin:'http://127.0.0.1:'+listener.address().port}))));
}
async function run(){
  const [a,b]=await Promise.all([server(1,'0.19.8'),server(2,'0.20.1')]);
  const workspaces=[{origin:a.origin,name:'工作'},{origin:b.origin,name:'日常'}];
  fs.writeFileSync(file,JSON.stringify({origin:a.origin,workspaces,updateOrigin:a.origin,notices:true}));
  globalThis.__obdRuntime={running:{version:'1.0.0'},state:{},trust:{},get:()=>null,healthy(){},receive(){},identity(){},updateOrigin:()=>prefs().updateOrigin};
  require(path.resolve(process.env.OBD_TEST_CORE||path.resolve(__dirname,'..'),'src/main.cjs'));
  const first=await until(()=>find(a.origin));await until(()=>a.registered&&b.registered);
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
  await action(settingsA,'[data-section=about]');
  await js(settingsA,`const field=document.getElementById('updateOrigin');field.selectedIndex=1;field.dispatchEvent(new Event('change'))`);
  await action(settingsA,'#workspaceSubmit');await until(()=>prefs().updateOrigin===b.origin);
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
