// Exercise the real installed sidebar surface and isolated-world bridge on a controller without a notification feed.
'use strict';
const {app,BrowserWindow,Tray,globalShortcut,dialog}=require('electron');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const root=process.env.OBD_FIXTURE_DIR;
if(!root||!path.isAbsolute(root)||fs.readdirSync(root).length)throw Error('Empty OBD_FIXTURE_DIR required');
for(const key of ['appData','userData','sessionData','downloads'])app.setPath(key,root);
globalShortcut.register=()=>true;globalShortcut.unregister=()=>{};
let trayCount=0;Tray.prototype.setContextMenu=function(){if(!this.seen){this.seen=true;trayCount++}};
dialog.showMessageBox=async()=>({response:0});
const js=(win,code)=>win.webContents.executeJavaScript(code);
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<120;i++){const value=await fn();if(value)return value;await pause(50)}throw Error('timeout: '+fn)}
const find=part=>BrowserWindow.getAllWindows().find(w=>w.isVisible()&&w.webContents.getURL().includes(part));
async function click(win,selector,dx=0,dy=0){
  win.focus();await until(()=>win.isFocused());
  const [x,y]=await js(win,`(()=>{const r=document.querySelector('${selector}').getBoundingClientRect();return [Math.round(r.left+r.width/2),Math.round(r.top+r.height/2)]})()`);
  for(const type of ['mouseDown','mouseUp'])win.webContents.sendInputEvent({type,x:x+dx,y:y+dy,clickCount:1,button:'left'});
  await pause(180);
}
const server=http.createServer((req,res)=>{
  if(req.url.startsWith('/api/')){
    if(req.url.startsWith('/api/notifications'))res.statusCode=404;
    res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({ok:true,mode:'controller',chatId:123}));
  }
  res.setHeader('Content-Type','text/html;charset=utf-8');
  res.end(`<!doctype html><html><head><style>body{margin:0}.app-sidebar{display:flex}.sidebar-rail{width:56px}.sidebar-pane{width:252px;display:flex;flex-direction:column}.sidebar-heading{display:flex;height:56px;align-items:center}.sidebar-brand-logo{width:30px;height:30px;margin:15px}.tree{height:120px;overflow:auto}</style></head>
    <body><div id="app"><aside class="app-sidebar"><div class="sidebar-rail"><div class="sidebar-brand-logo">OB</div><div class="rail-controls"></div></div>
    <div class="sidebar-pane"><div class="sidebar-heading"><strong>OpenBear</strong><span>搜索 · 新建</span></div><div class="tree"><div style="height:500px">目录</div></div></div></aside><main class="app-main"><textarea></textarea></main></div>
    <script>obd.settingsStatus({state:'online',version:'0.19.1'})</script></body></html>`);
});
async function run(){
  const origin='http://127.0.0.1:'+server.address().port;
  fs.writeFileSync(path.join(root,'desktop.json'),JSON.stringify({origin}));
  require(path.resolve(process.env.OBD_TEST_CORE||path.resolve(__dirname,'..'),'src/main.cjs'));
  const win=await until(()=>find(origin));
  await until(()=>js(win,`!!document.querySelector('.obd-label')`));
  assert.equal(await js(win,`!!document.querySelector('.obd-spaces,.obd-space-footer')`),false,'single workspace keeps the sidebar compact');
  const opened=()=>js(win,`!!document.querySelector('.obd-workspace-menu:popover-open')`);
  await click(win,'.obd-label');assert.ok(await opened(),'dedicated switch menu');
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
  await until(async()=>!await opened());
  await click(win,'.sidebar-brand-logo');assert.ok(!await opened(),'the bear is a drag region, not a switch');
  assert.equal(await js(win,`(()=>{
    const logo=document.querySelector('.sidebar-brand-logo');
    return logo.tabIndex<0&&!logo.hasAttribute('role')&&!logo.hasAttribute('aria-expanded')&&
      getComputedStyle(logo).webkitAppRegion!=='no-drag'&&getComputedStyle(logo.parentElement).webkitAppRegion==='drag';
  })()`),true);
  if(process.platform==='linux'&&process.env.OBD_TEST_POINTER){
    const mouse=(...args)=>require('node:child_process').execFileSync('xdotool',args.map(String));
    const [x,y]=await js(win,`(()=>{const r=document.querySelector('.sidebar-brand-logo').getBoundingClientRect();return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)]})()`);
    const start=win.getContentBounds();
    mouse('mousemove',start.x+x,start.y+y,'click',1);await pause(400);
    assert.ok(!await opened());
    mouse('mousedown',1);
    try{for(let i=0;i<8;i++){mouse('mousemove_relative','--',-9,5);await pause(30)}}
    finally{mouse('mouseup',1)}
    await pause(200);
    const end=win.getContentBounds();
    console.log(`Bear drag: ${start.x},${start.y} -> ${end.x},${end.y}`);
    assert.ok(start.x-end.x>30&&end.y>start.y&&!await opened());
  }
  await click(win,'.obd-label');assert.ok(await opened());
  await click(win,'.obd-label');assert.ok(!await opened(),'same trigger toggles closed');
  await click(win,'.obd-label');assert.ok(await opened());
  await click(win,'.tree',300);await until(async()=>!await opened());
  await js(win,`document.querySelector('textarea').value='草稿';document.querySelector('.tree').scrollTop=130`);
  await click(win,'.obd-label');
  // On a single host, Add immediately follows the current row; there is no split action.
  for(const keyCode of ['Down','Enter']){
    win.webContents.sendInputEvent({type:'keyDown',keyCode});
    if(keyCode==='Enter')win.webContents.sendInputEvent({type:'char',keyCode:'\r'});
    win.webContents.sendInputEvent({type:'keyUp',keyCode});
  }
  const auth=await until(()=>find('/login.html'));
  assert.equal(await js(auth,`document.querySelector('h1').textContent`),'添加主控');
  assert.equal(await js(auth,`!!document.querySelector('[data-action=min]')?.getClientRects().length`),false);
  assert.equal(await js(auth,`document.querySelector('[data-action=close]').title`),'关闭窗口');
  // sendInputEvent bypasses the native window's drag-region hit test.
  assert.equal(await js(auth,`(()=>{
    const button=document.querySelector('[data-action=close]');
    for(let el=button;el;el=el.parentElement)if(getComputedStyle(el).webkitAppRegion==='drag')return false;
    const header=document.querySelector('header'),drag=getComputedStyle(header,'::after');
    return drag.webkitAppRegion==='drag'&&header.getBoundingClientRect().right-parseFloat(drag.right)<=button.getBoundingClientRect().left;
  })()`),true,'native drag strip excludes the close control');
  await click(auth,'[data-action=close]');await until(()=>auth.isDestroyed());
  assert.ok(win.isVisible());
  assert.deepEqual(await js(win,`[document.querySelector('textarea').value,document.querySelector('.tree').scrollTop]`),['草稿',130]);
  assert.equal(trayCount,1);console.log('PASS: migrated single workspace, selector, bear, dismissal, compact Add and Close, preserved drafts/tree, one tray');
}
function end(err){if(err)console.error(err);server.close();app.exit(err?1:0)}
process.on('uncaughtException',end);process.on('unhandledRejection',end);setTimeout(()=>end(Error('timeout')),23000);
server.listen(0,'127.0.0.1',()=>run().then(()=>end(),end));
