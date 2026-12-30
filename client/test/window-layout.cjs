// Run twice with Electron and the same disposable OBD_FIXTURE_DIR. No live controller or user profile.
const {app,BrowserWindow,dialog,Tray,globalShortcut,screen}=require('electron');
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const assert=require('node:assert/strict');
const root=process.env.OBD_FIXTURE_DIR;
if(!root||!path.isAbsolute(root))throw Error('Missing OBD_FIXTURE_DIR');
const profile=path.join(root,'profile'),checkpoint=path.join(root,'layout-check.json');
const cold=fs.existsSync(checkpoint),expected=cold?JSON.parse(fs.readFileSync(checkpoint)):{};
if(!cold){assert.equal(fs.readdirSync(root).length,0);fs.mkdirSync(profile)}
app.setPath('appData',root);app.setPath('userData',profile);app.setPath('sessionData',profile);
app.setPath('downloads',root);
const core=path.resolve(__dirname,process.env.OBD_TEST_CORE||'..');
const log=line=>fs.appendFileSync(path.join(root,'layout.log'),line+'\n');
let menu,previews,expired=cold;
const previewModule=require(path.join(core,'src/html-preview.cjs'));
const {htmlPreviews}=previewModule;
previewModule.htmlPreviews=(...args)=>{previews=htmlPreviews(...args);return previews};
Tray.prototype.setContextMenu=value=>{menu=value};
globalShortcut.register=()=>true;globalShortcut.unregister=()=>{};
dialog.showMessageBox=async()=>({response:0});
const server=http.createServer((req,res)=>{
  if(req.url.startsWith('/api/auth/')){
    res.setHeader('Content-Type','application/json');
    if(expired&&req.url==='/api/auth/session'){expired=false;res.writeHead(401);return res.end('{}')}
    return res.end('{"ok":true,"mode":"controller","chatId":123}');
  }
  if(req.url==='/files/save'){
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="layout.txt"'});
    return res.end('sample');
  }
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.end('<!DOCTYPE html><title>窗口测试</title><div id="app"><div class="app-main"></div></div>');
});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const js=(win,script)=>win.webContents.executeJavaScript(script,true);
const find=label=>BrowserWindow.getAllWindows().find(w=>w.isVisible()&&w.webContents.getURL().includes(label));
async function until(fn){
  for(let i=0;i<150;i++){const value=await fn();if(value)return value;await pause(40)}
  throw Error('Timeout: '+fn);
}
const first=new WeakMap();
app.on('browser-window-created',(_,win)=>win.once('show',()=>first.set(win,win.getBounds())));
function checkFirstFrame(win,name,target){
  const actual=win.getBounds();
  for(const bounds of [first.get(win)||actual,actual]){
    for(const k of ['x','y','width','height'])assert.ok(Math.abs(target[k]-bounds[k])<=1,
      `${name}: ${k} was ${target[k]}, now ${bounds[k]}`);
  }
}
let owner;
function aligned(name,{width,height},area=owner.getBounds()){
  const x=['downloads','notifications'].includes(name)?area.x+area.width-width-16:area.x+Math.floor((area.width-width)/2);
  const y=['downloads','notifications'].includes(name)?area.y+area.height-height-16:area.y+Math.floor((area.height-height)/2);
  return {x,y,width,height};
}
function layouts(){
  const data=JSON.parse(fs.readFileSync(path.join(profile,'desktop.json')));
  return {...data.windowLayouts,...Object.values(data.workspaceLayouts||{})[0]};
}
async function check(win,name,x,y,width,height){
  await pause(110);
  const area=screen.getDisplayMatching(win.getBounds()).workArea;
  const start=win.getBounds();
  if(name!=='main'){
    const anchor=name==='login'?area:owner.getBounds();
    const target=aligned(name,cold?expected[name]:start,anchor);
    if(name==='desktop'){
      if(first.has(win))assert.deepEqual(first.get(win),aligned(name,first.get(win)),'remote first paint');
      assert.deepEqual(start,target,'center after first video frame');
    }else checkFirstFrame(win,name,target);
  }
  log(name+' opened '+JSON.stringify(start));
  if(!cold){
    if(width)win.setBounds({x:area.x+x,y:area.y+y,width,height});
    else win.setPosition(area.x+x,area.y+y);
    await pause(110);
    expected[name]=win.getBounds();
    assert.ok(Math.abs(expected[name].x-area.x-x)<=1&&Math.abs(expected[name].y-area.y-y)<=1,name+' did not move');
  }else if(name==='main')checkFirstFrame(win,name,expected[name]);
  log(name+' '+JSON.stringify(win.getBounds()));
  if(name==='settings'||name==='downloads'){
    const image=await win.webContents.capturePage();
    fs.writeFileSync(path.join(root,name+(cold?'-cold':'')+'.png'),image.toPNG());
  }
}
async function close(win){win.close();await until(()=>win.isDestroyed())}
async function refreshedLayout(tray,previous){
  const file=path.join(core,'src/surface.cjs');
  if(process.env.OBD_TEST_CORE&&!fs.existsSync(file))return; // The N-1 core has no surface contract.
  const surface=require(file),read=surface.rules;
  const next=structuredClone(read('windows'));
  const open=async()=>{
    tray('客户端设置');
    const win=await until(()=>find('/settings.html'));
    await pause(110);
    return win;
  };
  const area=screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const initial=aligned('settings',{width:644,height:460});
  Object.assign(next.windows.settings,{width:initial.width,height:initial.height,memoryKey:'settings-v2',
    position:{x:0,y:0,offsetX:43,offsetY:60}});
  try{
    surface.rules=name=>name==='windows'?next:read(name);
    const win=await open();
    checkFirstFrame(win,'new settings rule',initial);
    assert.equal(await open(),win,'tray must reuse the same settings window');
    win.setBounds({x:area.x+98,y:area.y+92,width:612,height:439});await pause(110);
    const moved=win.getBounds();await close(win);
    assert.deepEqual(layouts().settings,previous.settings);
    assert.ok(layouts()['settings-v2']);
    const reopened=await open();checkFirstFrame(reopened,'new memory key',aligned('settings',moved));await close(reopened);
    const remembered=layouts()['settings-v2'];
    next.windows.settings.memory=null;
    const fresh=await open();checkFirstFrame(fresh,'memory disabled',initial);
    fresh.setPosition(area.x+117,area.y+79);await close(fresh);
    assert.deepEqual(layouts()['settings-v2'],remembered);
    log('PASS: new surface placement, key, tray reuse and disabled memory');
  }finally{surface.rules=read}
}
async function run(){
  const origin='http://127.0.0.1:'+server.address().port;
  expected.port=server.address().port;
  log(`${process.platform} ${require(path.join(core,'package.json')).version} ${cold?'cold':'first'}`);
  const login=await until(()=>find('/login.html'));
  await check(login,'login',36,78);
  await js(login,`document.querySelector('#origin').value=${JSON.stringify(origin)};document.querySelector('.main').click()`);
  const main=await until(()=>find(origin+'/'));
  await until(()=>login.isDestroyed());
  owner=main;await check(main,'main',94,102,1100,824);
  const open=async url=>js(main,`window.open(${JSON.stringify(url)});void 0`);
  const tray=label=>menu.items.find(i=>i.label.startsWith(label)).click();
  tray('添加主控');
  const add=await until(()=>find('/login.html'));
  checkFirstFrame(add,'add',aligned('add',add.getBounds()));await close(add);
  tray('通知中心');
  const center=await until(()=>find('/notifications.html'));
  await check(center,'notifications',162,85,480,490);await close(center);
  tray('客户端设置');
  const settings=await until(()=>find('/settings.html'));
  await check(settings,'settings',80,58,718,525);await close(settings);
  for(const [name,url,x,y] of [['notes','/notes?note=private',45,88],['servers','/servers',66,90],
    ['file','/files/inline?file=private',99,114],['guest','/inner-app-share#private',160,65]]){
    await open(url);
    const win=await until(()=>find(['file','guest'].includes(name)?'/viewer.html':origin+url));
    await check(win,name,x,y,652+x,422+y);await close(win);
  }
  main.focus();await pause(130);
  if(main.isFocused()){
    assert.ok(await js(main,`obd.createWindow({route:'/docs',id:'testPage',width:624,height:477,remember:false})`));
    const page=await until(()=>find(origin+'/docs'));
    checkFirstFrame(page,'custom page',aligned('custom',{width:624,height:477}));await close(page);
    main.focus();await pause(100);
  }
  if(main.isFocused()&&await js(main,`typeof obd.onInnerEvent==='function'`)){
    for(const [name,x,y,width,height] of [['alpha',63,81,763,510],['beta',264,135,584,465]]){
      const spec={id:'inner-'+name,route:'/?page=inner-app&appId='+name+'#conversation=private',width:810,height:610};
      assert.ok(await js(main,`obd.createWindow(${JSON.stringify(spec)})`));
      const tool=await until(()=>find('page=inner-app&appId='+name));await pause(120);
      if(cold)checkFirstFrame(tool,name,expected[name]);
      else{
        checkFirstFrame(tool,name,aligned('app',spec));
        tool.setBounds({x,y,width,height});await pause(120);expected[name]=tool.getBounds();
      }
      log('inner '+name+' '+JSON.stringify(tool.getBounds()));
      await close(tool);main.focus();await until(()=>main.isFocused());
    }
  }
  if(main.isFocused())assert.ok(await js(main,`obd.previewHtml('private.html','<button>试算</button>')`));
  else{
    // A locked Mac cannot focus the opener. Exercise only the isolated preview in that case.
    log('No focused opener: HTML component only');
    assert.ok(await previews.open(main,'private.html','<button>试算</button>'));
  }
  const html=await until(()=>find('https://preview.invalid/'));
  assert.ok(await previews.open(main,'private.html','<button>试算</button>'));
  assert.equal(find('https://preview.invalid/'),html);
  await check(html,'html',88,104,746,480);await close(html);
  const remote='/servers?desktop=layout&protocol=native';
  await open(remote);
  const desktop=await until(()=>find(origin+remote));
  await js(desktop,`obdDesktop.reportSize('native',640,360,0,40,false)`);
  await check(desktop,'desktop',144,121);await close(desktop);
  const saved=new Promise(resolve=>main.webContents.session.once('will-download',(_,item)=>{
    item.setSavePath(path.join(root,cold?'cold.txt':'sample.txt'));
    item.once('done',(_,state)=>resolve(state));
  }));
  await open('/files/save');
  assert.equal(await saved,'completed');
  assert.equal(find('/downloads.html'),undefined);
  tray('下载记录');
  const history=await until(()=>find('/downloads.html'));
  tray('下载记录');assert.equal(find('/downloads.html'),history);
  await check(history,'downloads',108,146,508,372);await close(history);
  const windowLayouts=layouts();
  const apps=expected.alpha?['page:@inner-alpha','page:@inner-beta']:[];
  assert.deepEqual(Object.keys(windowLayouts).sort(),['login','notifications','settings','page:/servers','page:/notes','html','file','guest','downloads',...apps].sort());
  assert.ok(!JSON.stringify(windowLayouts).includes('private'));
  if(!cold)fs.writeFileSync(checkpoint,JSON.stringify(expected));
  else await refreshedLayout(tray,windowLayouts);
}
let done=false;
function finish(error){
  if(done)return;done=true;
  log(error?'FAIL '+(error.stack||error):'PASS');
  if(error)console.error(error);
  server.close();if(error)app.exit(1);else app.quit();
}
process.on('uncaughtException',finish);process.on('unhandledRejection',finish);
setTimeout(()=>finish(Error('Window test timeout')),45000);
require(path.join(core,'src/main.cjs'));
server.listen(expected.port||0,'127.0.0.1',()=>run().then(()=>finish(),finish));
