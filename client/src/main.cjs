const electron = require('electron');
const {app,BrowserWindow,dialog,globalShortcut,ipcMain,Menu,nativeImage,screen,session,shell,Tray}=electron;
const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {bindInput}=require('./window-actions.cjs');
const surface=require('./surface.cjs');
const menus=require('./menus.cjs');
const mac=process.platform==='darwin';
const {Login}=require('./login.cjs');
const {Notices}=require('./notices.cjs');
const {windowOptions,bindFrame}=require('./frame.cjs');
const {desktopWindow}=require('./desktop-window.cjs');
const {createNavigation,workspacePage}=require('./navigation.cjs');
const {htmlPreviews}=require('./html-preview.cjs');
const {downloadsWindow}=require('./downloads.cjs');
const {isControllerPage,partitionFor}=require('./policy.cjs');
const {accountPartition,resumePartition,openAccount,clearAccount}=require('./accounts.cjs');
const {preferences,startup,backgroundLaunch,validPreference}=require('./preferences.cjs');
const {settingsWindow}=require('./settings-window.cjs');
const {status:settingsStatus,themes}=require('./settings-host.cjs');
const {shortcuts,descriptor}=require('./shortcuts.cjs');
const {mainLayout,auxiliaryLayout,showWindow}=require('./main-layout.cjs');
const updates=require('./updates.cjs');
const ui=file=>path.join(__dirname,'../ui',file);
const icon=path.join(__dirname,'../.generated/icon.png');
const authUrl=pathToFileURL(ui('login.html')).href;
let settings,hotkeys,layout,downloads,previews,installOnExit,healthy=false;
let hostStatus,expireSettings;
function workspaceEvent(name,value){
  if(connection&&main&&!main.isDestroyed()&&!closing&&!leaving)main.webContents.send('obd:workspace-settings',name,value);
}
let main, auth, resuming, connection, prefs, tray, desktopMenu, alerts, navigation, closing=false, pairing=false, leaving=false, checking=false, relaunch;
const children=new Set(), viewers=new Set(),remotes=new Set();
const viewerUrl=pathToFileURL(ui('viewer.html')).href;
function loginSession(partition){
  const ses=session.fromPartition(partition);
  ses.setUserAgent(ses.getUserAgent().replace(/ OpenBearDesktop\/[\w.-]+/g,'')+' OpenBearDesktop/'+updates.version);
  const desktopFullscreen=(wc,permission,details)=>{
    if(permission!=='fullscreen'||!connection||!wc||!details.isMainFrame)return false;
    const win=BrowserWindow.fromWebContents(wc);
    if(!children.has(win)||win.webContents!==wc)return false;
    const url=new URL(wc.getURL());
    return url.origin===connection.origin&&url.pathname==='/servers'&&url.searchParams.has('desktop');
  };
  ses.setPermissionRequestHandler((wc,permission,allow,details)=>{
    if(permission!=='clipboard-sanitized-write')return allow(desktopFullscreen(wc,permission,details));
    const win=wc&&!wc.isDestroyed()&&BrowserWindow.fromWebContents(wc);
    const trusted=()=>connection?.session===ses&&!leaving&&!closing&&details.isMainFrame&&
      (settings?.hasFocus(wc)||win&&!win.isDestroyed()&&win.isFocused()&&win.webContents===wc&&(win===main||children.has(win)))&&
      workspacePage(details.requestingUrl,connection.origin)&&workspacePage(wc.getURL(),connection.origin);
    if(!trusted())return allow(false);
    // The page cannot supply its own activation flag. Keep read/check permissions
    // denied, and recheck the focused controller window when the reply arrives.
    void wc.executeJavaScriptInIsolatedWorld(1001,[{code:'document.hasFocus() && navigator.userActivation.isActive'}])
      .then(active=>allow(active===true&&trusted()),()=>allow(false));
  });
  ses.setPermissionCheckHandler((wc,permission,_origin,details)=>desktopFullscreen(wc,permission,details));
  return ses;
}
const login=new Login(loginSession,origin=>resumePartition(prefs.state.accounts,origin));
const current=()=>auth||main;
function openMenu(win){
  const target=win||current();
  if(target&&!target.isDestroyed())desktopMenu.popup({window:target});
}
const owns=(event,win)=>win && !win.isDestroyed() && event.sender===win.webContents && event.senderFrame===win.webContents.mainFrame;
const local=event=>owns(event,auth)&&event.senderFrame.url===authUrl;
function controllerWindow(event){
  if(!connection)return;
  const win=BrowserWindow.fromWebContents(event.sender);
  if((win===main||children.has(win))&&owns(event,win)&&isControllerPage(event.senderFrame.url,connection.origin))return win;
}
function eventWindow(event){
  if(local(event))return auth;
  const win=BrowserWindow.fromWebContents(event.sender);
  if(viewers.has(win)&&owns(event,win)&&event.senderFrame.url===viewerUrl)return win;
  return controllerWindow(event);
}
const error=message=>dialog.showMessageBox(current(),{type:'warning',title:'OpenBear Desktop',message,buttons:['知道了']});
function show(){
  const win=current();
  if(!win)return;
  if(win.isMinimized())win.restore();
  if (!win.isMaximized()&&!win.isFullScreen()&&!screen.getAllDisplays().some(({workArea:b})=>{
    const a=win.getBounds();return a.x+80<b.x+b.width && a.x+a.width>b.x+80 && a.y>=b.y && a.y+32<b.y+b.height;
  })) win.center();
  if(resuming===win)resuming=null;
  showWindow(win);
  win.focus();
}
function windowFor(options,preload,extra={},child=false){
  const win=new BrowserWindow({frame:false,show:false,transparent:true,backgroundColor:'#00000000',autoHideMenuBar:true,
    icon,title:'OpenBear Desktop',...options,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,
      backgroundThrottling:false,webSecurity:true,preload:path.join(__dirname,preload),...extra}});
  if(!child)win.on('close',event=>{
    if(closing)return;
    event.preventDefault();
    // Quit only after this cancelled close has unwound; otherwise Electron cancels quit too.
    if(prefs.state.closeMode==='quit')setImmediate(()=>{if(!closing)app.quit()});
    else win.hide();
  });
  win.webContents.on('will-attach-webview',event=>event.preventDefault());
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  return win;
}
async function external(raw){
  let url;
  try {url=new URL(raw)}catch{return}
  if (!['https:','http:'].includes(url.protocol)||url.username||url.password||!main)return;
  const answer=await dialog.showMessageBox(main,{type:'question',message:'在系统浏览器中打开链接？',detail:url.href.slice(0,400),buttons:['取消','打开'],defaultId:0,cancelId:0});
  if(answer.response===1)await shell.openExternal(url.href);
}
function signIn(message='',resume=false,background=false,origin=prefs.state.origin){
  if(closing)return;
  hostStatus=null;expireSettings=null;settings.reset();
  if(connection){updates.disconnect();downloads.detach()}
  navigation?.clear();navigation=null;alerts.clear();login.cancel();connection=null;surface.reset();
  alerts.dark=electron.nativeTheme.shouldUseDarkColors;
  settings.publish();
  if(auth){
    if(main){main.destroy();main=null}
    auth.webContents.send('obd:render',{origin,message});
    refreshMenu();
    if(auth.isVisible()||resuming===auth)show();return;
  }
  const options=windowOptions('login',screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea);
  const bindLayout=auxiliaryLayout('login',options,screen,prefs);
  const win=auth=windowFor(options,'local-preload.cjs');
  bindLayout(win);
  bindInput(win,win.webContents,settings);
  win.webContents.on('will-navigate',e=>e.preventDefault());
  win.webContents.once('did-finish-load',()=>{
    win.webContents.send('obd:render',{origin:prefs.state.origin,message,resume:resume&&!!prefs.state.origin});
    sendControls();
    if(!healthy){updates.healthy();healthy=true}
    if(win!==auth||background)return;
    if(!resume||!prefs.state.origin){show();return}
    // A quick session resume should reveal only the restored workspace, not a centered sign-in flash.
    resuming=win;
    const timer=setTimeout(()=>{if(resuming===win&&auth===win&&!closing)show()},1200);
    function finish(){clearTimeout(timer);if(resuming===win)resuming=null}
    win.once('show',finish);win.once('closed',finish);
  });
  main?.destroy();main=null;
  void win.loadFile(ui('login.html'));
  refreshMenu();
}
async function queryDevice(conn,saved){
  try{
    const {item}=await conn.request('/api/servers/'+encodeURIComponent(saved.serverId));
    const enrolled=item?.node?.enrolledAtMs;
    if(!Number.isSafeInteger(enrolled)||enrolled<=0)return;
    if(enrolled!==saved.enrolledAtMs)return null;
    if(item.node.joinPending)return;
    return {...saved,name:item.name};
  }catch(e){
    if(e.status===401)throw e;
    if(e.status===404&&e.code==='server_not_found')return null;
  }
}
async function verifyDevice(conn,accounts){
  const saved=prefs.state.device;
  if(!saved||prefs.state.origin!==conn.origin)return {device:null};
  const base=partitionFor(conn.origin),old=prefs.state.accounts[base]?.last;
  const changed=old&&old!==accounts[base].last;
  // Never submit an unverified server ID: it may now refer to a replacement
  // node. Don't create a workspace with an implicit controller fallback either.
  let retried=false;
  while(auth&&login.serial===conn.serial&&!leaving&&!closing){
    const result=changed||!saved.enrolledAtMs?null:await queryDevice(conn,saved);
    if(result)return {device:result};
    if(result===undefined&&!retried){
      retried=true;await new Promise(resolve=>setTimeout(resolve,1500));continue;
    }
    if(!auth||login.serial!==conn.serial||leaving||closing)return;
    const invalid=result===null;
    if(resuming===auth)show();
    if(!auth.isVisible())return;
    const answer=await dialog.showMessageBox(auth,{type:'warning',
      message:invalid?'关联电脑或账号已改变':'暂时无法核对关联电脑',
      detail:'继续后，未指定工作设备的新会话将使用主控，不会在这台电脑上执行。'+
        (invalid?'将移除本机原关联，节点和组网不变。':'原关联会保留，下次登录时重新核对。'),
      buttons:invalid?['返回登录','移除关联并继续']:['返回登录','本次使用主控','重新核对'],defaultId:0,cancelId:0});
    if(answer.response===1)return {device:null,deferred:!invalid};
    if(answer.response!==2)return;
  }
}
function sendDevice(){
  const d=connection?.device;
  for(const win of [main,...children])if(win&&!win.isDestroyed())win.webContents.send('obd:device',d?{serverId:d.serverId,name:d.name,enrolledAtMs:d.enrolledAtMs}:null);
}
async function pair(){
  if(pairing||leaving||checking||!main||!connection||connection.deferred)return;
  const conn=connection;
  pairing=true;refreshMenu();
  try {
    const {response}=await dialog.showMessageBox(main,{type:'question',title:'OpenBear Desktop',message:'将这台电脑关联到主控？',
      detail:`${conn.origin}\n\n将核对已有节点。没有节点时会安装 OpenBear 系统服务，允许该主控管理整台电脑，包括文件、命令、浏览器和桌面。服务独立运行，退出或卸载客户端不会停止它。不会自动改变组网。`,
      buttons:['暂不关联','授权并关联'],defaultId:0,cancelId:0});
    if(response!==1||connection!==conn)return;
    const binary=app.isPackaged?path.join(process.resourcesPath,'node',process.platform==='win32'?'openbear-node.exe':'openbear-node'):
      path.join(__dirname,'../../node/bin',`openbear-node-${process.platform==='win32'?'windows':process.platform}-${process.arch==='x64'?'amd64':process.arch}${process.platform==='win32'?'.exe':''}`);
    const result=await require('../pair/index.cjs').pair({origin:conn.origin,request:conn.request,binary,resources:app.isPackaged?process.resourcesPath:path.join(__dirname,'..'),parent:main});
    if(connection!==conn)return;
    const {item}=await conn.request('/api/servers/'+encodeURIComponent(result.serverId));
    if(connection!==conn)return;
    if(!item?.node?.enrolledAtMs || item.node.joinPending)throw new Error('请先在服务器页面确认这台电脑的节点归属，再重新关联。');
    conn.device={serverId:result.serverId,name:item.name,enrolledAtMs:item.node.enrolledAtMs};
    prefs.save({device:conn.device});sendDevice();updates.connect(conn);
    await dialog.showMessageBox(main,{message:'已关联到「'+item.name+'」',detail:result.reused?'已复用原节点，组网配置未变。':'已登记为标准节点，可在服务器页面查看连接状态。',buttons:['知道了']});
  } catch(e){if(connection===conn)await error(e.code==='feature_disabled'?'主控尚未开启主机功能。':e.message||'无法关联这台电脑')}
  finally {pairing=false;refreshMenu()}
}
function workspaceWindow(conn,kind,raw,spec){
  const child=kind!=='main',viewer=kind==='file'||kind==='guest';
  const display=screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const area=display.workArea;
  const options=windowOptions(kind,area);
  if(spec){
    Object.assign(options,spec.options);
    for(const [axis,length,minimum,limit] of [['x','width','minWidth',240],['y','height','minHeight',160]]){
      options[minimum]=Math.min(area[length],Math.max(limit,options[minimum]));
      options[length]=Math.min(area[length],Math.max(options[minimum],options[length]));
      if(options[axis]!=null)options[axis]=Math.min(area[axis]+area[length]-options[length],Math.max(area[axis],options[axis]));
    }
  }
  const fit=kind==='desktop'?desktopWindow(raw,options,display,prefs,screen):null;
  const args=child?['--obd-child']:[];
  if(viewer){
    args.push('--obd-viewer');
  }else{
    args.push('--obd-origin='+conn.origin,'--obd-version='+updates.version);
    if(kind==='desktop')args.push('--obd-desktop');
  }
  const key=spec?'@'+spec.id:kind==='page'?new URL(raw).pathname:'';
  const bindLayout=!child?mainLayout(options,display,screen,prefs):fit||spec?.remember===false?null:auxiliaryLayout(kind,options,screen,prefs,key);
  const win=windowFor(options,'bridge.cjs',{session:viewer?session.defaultSession:conn.session,additionalArguments:args},child);
  if(child){
    const group=viewer?viewers:children;
    group.add(win);win.once('closed',()=>group.delete(win));
    bindLayout?.(win);
  }else layout=bindLayout(win);
  bindFrame(win,kind==='desktop',viewer);
  const wc=win.webContents;
  if(spec?.options.title)win.on('page-title-updated',event=>event.preventDefault());
  // A committed quit has already checked every editor, not just this one.
  if(!viewer)wc.on('will-prevent-unload',event=>{if(closing)event.preventDefault()});
  if(fit){
    const report=fit(win,screen);
    const target=new URL(raw);
    wc.ipc.on('obd:desktop-size',(event,data)=>{
      if(connection!==conn||!owns(event,win)||leaving)return;
      const page=new URL(event.senderFrame.url);
      if(page.origin===conn.origin&&page.pathname==='/servers'&&page.searchParams.get('desktop')===target.searchParams.get('desktop'))report(data);
    });
  }
  // Remote desktops own their key stream, including Ctrl+W and Ctrl+comma.
  if(kind!=='desktop')bindInput(win,wc,settings);
  else {
    if(mac)wc.setIgnoreMenuShortcuts(true);
    remotes.add(win);
    win.on('focus',()=>hotkeys.suspend(win,true,'remote'));
    win.on('blur',()=>hotkeys.suspend(win,false));
    win.once('closed',()=>{remotes.delete(win);hotkeys.suspend(win,false)});
  }
  let documentId=0;
  wc.on('did-start-navigation',event=>{if(event.isMainFrame&&!event.isSameDocument)documentId++});
  wc.on('dom-ready',async()=>{
    if(connection!==conn||win.isDestroyed())return;
    const document=documentId;
    const active=()=>document===documentId&&connection===conn&&!win.isDestroyed()&&!wc.isDestroyed();
    const sheets=kind==='desktop'?['frame.css','child.css']:['frame.css'];
    const style=()=>sheets.map(surface.text).join('\n');
    const inject=code=>wc.executeJavaScriptInIsolatedWorld(1001,[{code}]).catch(()=>null);
    const install=css=>wc.insertCSS(css,{cssOrigin:'author'}).catch(()=>null);
    // Window controls are usable even while a new Web asset is in flight.
    const css=style(),script=surface.text('chrome.js');
    const prior=install(css);
    void inject(script);
    if(child||!workspacePage(wc.getURL(),conn.origin))return;
    const id=await inject(`document.querySelector('meta[name="openbear-desktop"]')?.content`);
    if(!active()||!id||!await surface.refresh(id,conn.session,conn.origin)||!active())return;
    const next=surface.text('chrome.js');
    if(next!==script)void inject(next);
    if(style()!==css){
      const [key,replacement]=await Promise.all([prior,install(style())]);
      if(key&&replacement&&active())void wc.removeInsertedCSS(key).catch(()=>{});
    }
  });
  if(viewer){
    win.once('obd:viewer',content=>bindInput(win,content,settings));
    wc.on('will-navigate',e=>e.preventDefault());
    wc.once('did-finish-load',()=>{if(!win.isDestroyed())wc.send('obd:title',surface.rules('navigation').viewer[kind])});
    void win.loadURL(viewerUrl).catch(()=>{if(!win.isDestroyed())win.destroy()});
  }
  return win;
}
async function connected(conn){
  const accounts=await openAccount(conn,prefs.state.accounts,loginSession);
  if(login.serial!==conn.serial||!auth||leaving)return;
  const verified=await verifyDevice(conn,accounts);
  if(login.serial!==conn.serial||!auth||leaving||closing)return;
  if(!verified){signIn('关联尚未核对，请重新连接。');return}
  const {device,deferred}=verified;
  const offer=prefs.state.origin!==conn.origin||!prefs.state.origin;
  try{prefs.save({origin:conn.origin,device:deferred?prefs.state.device:device,accounts})}
  catch{signIn('无法保存本机设置，请检查存储权限后重试。',false,false,conn.origin);return}
  conn.device=device;conn.deferred=deferred;connection=conn;
  const runtime=globalThis.__obdRuntime;
  if(runtime?.trust)surface.connect({directory:app.getPath('userData'),account:partitionFor(conn.origin,conn.chatId),
    trust:()=>({keys:runtime.trust.keys,dev:!!runtime.state?.dev})});
  const win=main=workspaceWindow(conn,'main');
  const wc=win.webContents;
  navigation=createNavigation({electron,origin:conn.origin,external,isQuitting:()=>closing,
    isActive:()=>main===win&&connection===conn&&!leaving&&!closing,
    openPage:(url,kind,spec)=>workspaceWindow(conn,kind,url,spec),openViewer:kind=>workspaceWindow(conn,kind)});
  downloads.attach(conn.session);
  navigation.attach(win);
  win.once('closed',previews.clear);
  async function expired(message){
    if(win!==main||leaving||closing||checking)return;
    checking=true;
    try{if((auth||await canLeave())&&win===main)signIn(message)}
    finally{checking=false}
  }
  expireSettings=()=>void expired('登录已失效，请重新登录。');
  wc.on('will-navigate',event=>{
    const url=new URL(event.url);
    if(url.origin!==conn.origin||url.pathname!=='/login')return;
    event.preventDefault();void expired('登录已失效，请重新登录。');
  });
  wc.on('did-navigate',(_,url)=>{
    if(new URL(url).pathname==='/login')void expired('登录已失效，请重新登录。');
  });
  wc.on('did-fail-load',(_,code,_text,_url,top)=>{if(top&&code!==-3)void expired('加载主控失败，请检查网络后重试。')});
  const loginWindow=auth;
  const painted=new Promise(resolve=>{
    const ipc=wc.ipc;
    let timer;
    function finish(){
      clearTimeout(timer);ipc.off('obd:painted',ready);win.off('closed',finish);resolve();
    }
    function ready(event){if(owns(event,win))finish()}
    ipc.on('obd:painted',ready);win.once('closed',finish);
    // A slow or older controller must still expose its own error and retry view.
    timer=setTimeout(finish,4500);
  });
  try {await win.loadURL(conn.origin+'/');await painted}catch{if(win===main)signIn('主控页面未能打开。');return}
  if(win!==main||auth!==loginWindow)return;
  const visible=resuming===auth||auth.isVisible()&&!auth.isMinimized();
  auth=null;refreshMenu();
  if(visible)show();
  loginWindow.destroy();
  updates.connect(conn);
  if(offer&&!device){
    if(visible)void pair();
    else win.once('show',()=>{if(win===main)void pair()});
  }
}
// Electron closes windows one at a time. Ask every editor *before* closing
// the first one, or cancelling a later window would lose all earlier edits.
async function canLeave(){
  const checked=new Set();
  for(;;){
    const win=[main,...children].find(w=>w&&!w.isDestroyed()&&!checked.has(w));
    if(!win)return settings?.canLeave()??true;
    checked.add(win);
    if(!await checkEditor(win,win.webContents))return false;
  }
}
async function checkEditor(win,wc){
  if(wc.isDestroyed()||!wc.getURL()||wc.isCrashed())return true;
  let clean=false,timer;
  try{
    clean=await Promise.race([
      wc.executeJavaScriptInIsolatedWorld(1001,[{code:`window.dispatchEvent(new Event('beforeunload',{cancelable:true}))`}]),
      new Promise(resolve=>{timer=setTimeout(()=>resolve(false),4000)}),
    ]);
  }catch{}finally{clearTimeout(timer)}
  if(clean||win.isDestroyed()||wc.isDestroyed())return true;
  if(win.isMinimized())win.restore();
  showWindow(win);win.focus();
  const answer=await dialog.showMessageBox(win,{type:'warning',message:'此窗口可能有未保存的修改',
    detail:'离开后，尚未保存的内容可能丢失。',buttons:['返回检查','放弃修改并继续'],defaultId:0,cancelId:0})
    .catch(()=>({response:0}));
  return answer.response===1;
}
async function quit(options){
  if(checking||closing||leaving)return;
  checking=true;
  try{
    if(!await canLeave())return;
    try{installOnExit=await updates.prepareQuit(!!options)}
    catch{await error('未能准备更新安装，已保留当前版本。请重新检查更新，或再次退出。');return}
    layout?.settle();
    closing=true;relaunch=options;
    app.quit();
  }finally{checking=false}
}
async function disconnect(forget){
  if(pairing||checking||leaving||closing)return;
  const conn=connection,origin=prefs.state.origin;
  if(!origin||!conn&&!forget)return;
  checking=true;
  try{
    const data=forget?'默认保留此账号的本机资料。若选择清除，文字草稿和未发送附件都无法恢复。':
      '已保存的草稿和未发送附件将保留在本机，只有原账号重新登录后才能访问。';
    const answer=await dialog.showMessageBox(current(),{message:forget?'解除本客户端与主控的关联？':'退出当前登录？',
      detail:`${origin}\n\n${data}仅存于内存的内容会丢失。节点和组网将继续运行。`,
      ...(forget?{checkboxLabel:'同时清除此账号在该主控的本机资料',checkboxChecked:false}:{}),
      buttons:['取消',forget?'解除绑定':'退出登录'],cancelId:0,defaultId:0});
    if(answer.response!==1||conn!==connection||!await canLeave()||conn!==connection||pairing)return;
    const base=partitionFor(origin),accounts=prefs.state.accounts;
    const ses=conn?.session||session.fromPartition(accountPartition(accounts,origin));
    // Commit a no-resume fence before changing windows, including offline logout.
    try{prefs.save({accounts:{...accounts,[base]:{...accounts[base],signedOut:true}},...(forget?{origin:'',device:null}:{})})}
    catch{await error('无法保存本机设置，未退出登录。请检查存储权限。');return}
    leaving=true;
    settings.reset();hostStatus=null;
    login.cancel();
    downloads.detach();updates.disconnect();
    navigation?.clear();navigation=null;main?.destroy();main=null;connection=null;alerts.clear();
    let revoked=true;
    if(conn)try{await conn.request('/api/auth/logout',{method:'POST',body:'{}'})}catch(e){revoked=e.status===401}
    await clearAccount(ses,forget&&answer.checkboxChecked);
    const alreadyOpen=!!auth;
    signIn(revoked?'':'本地已退出，主控未确认注销，请在登录设备页核对。');
    if(alreadyOpen)show();
  }catch{if(leaving)signIn('未能完成清理，请检查本地存储。')}
  finally{checking=false;leaving=false;refreshMenu()}
}
const downloadsShortcut=()=>menus.downloadsShortcut(prefs.state.keys);
function sendTransfers(){
  if(main&&!main.isDestroyed())main.webContents.send('obd:transfers',{count:downloads.count(),...downloads.progress()});
}
function sendControls(){
  const data={downloadsShortcut:!!downloadsShortcut(),quit:prefs.state.closeMode==='quit',newChat:descriptor(prefs.state.keys.newChat)};
  for(const win of [auth,main])if(win&&!win.isDestroyed()){
    win.webContents.send('obd:controls',data);
    if(win===main)win.webContents.send('obd:close-mode',data.quit);
  }
}
function sendNotices(){
  for(const win of [main,...children])if(win&&!win.isDestroyed())win.webContents.send('obd:notifications',prefs.state.notices);
}
function setNotices(enabled){
  prefs.save({notices:enabled});
  if(!enabled)alerts.clear();
  sendNotices();refreshMenu();settings.publish();
  return enabled;
}
function setStartup(name,value){
  const prev=prefs.state.start;
  if(!app.isPackaged||name==='background'&&!prev)throw Error();
  // Re-write the old login item when enabling background mode on pre-flag installations.
  if(name==='start'||!mac)startup(app,name==='start'?value:prev);
  prefs.refreshStartup();
  try{prefs.save(name==='start'?{start:prefs.state.start}:{background:value})}catch(e){
    if(name==='start'){startup(app,prev);prefs.refreshStartup()}
    throw e;
  }
  refreshMenu();settings.publish();
  if(name==='start'&&prefs.state.start!==value)throw Error();
}
function applySetting(name,value){
  if(name==='appearance'&&themes.has(value)){
    prefs.save({appearance:value});
    workspaceEvent('theme',value);
    settings.publish();
    return;
  }
  if(name==='resetWindow'){
    prefs.save({layout:null});
    if(main)layout.reset();
    return {message:main?'主窗口已重置':'下次打开主窗口时将使用默认布局'};
  }
  if(name==='test'){alerts.test();return}
  if(name==='resetKeys'||name==='shortcut'&&value){
    const error=hotkeys.change(name==='resetKeys'?null:value);
    return error?{error}:{message:name==='resetKeys'?'已恢复默认快捷键':'快捷键已更新'};
  }
  if(!validPreference(name,value))return {error:'设置值无效。'};
  if(name==='notices'){setNotices(value);return}
  if(name==='start'||name==='background'){setStartup(name,value);return}
  prefs.save({[name]:value});
  if(name==='closeMode')sendControls();
  if(name==='rememberMain'&&main&&value)layout.remember();
  if(name==='display'||name==='position')alerts.arrange();
}
function sendClientUpdate(win,{state,pending,target,skipped,received,total,packageUpdate,canInstall,verifying,paused}){
  if(!win||win.isDestroyed()||remotes.has(win))return;
  win.webContents.send('obd:client-update',{
    state:pending?'pending':skipped?'skipped':state,target:pending||target||'',
    received,total,packageUpdate,canInstall,verifying,...paused?{paused:true}:{},
  });
}
async function openExtension(){
  const source=path.join(app.isPackaged?process.resourcesPath:path.resolve(__dirname,'..'),'extension');
  let directory=source;
  try{
    if(process.platform==='linux'&&process.env.APPIMAGE){
      // Chromium stores an unpacked extension's absolute path. Keep that path
      // stable across AppImage unmounts and refresh bundled files on demand.
      const user=app.getPath('userData');
      directory=path.join(user,'browser-extension');
      fs.mkdirSync(directory,{recursive:true,mode:0o700});
      if(!fs.lstatSync(directory).isDirectory())throw Error();
      const temp=fs.mkdtempSync(path.join(user,'.extension-'));
      try{
        const files=fs.readdirSync(source,{withFileTypes:true});
        for(const file of files){
          if(!file.isFile())throw Error();
          fs.copyFileSync(path.join(source,file.name),path.join(temp,file.name));
        }
        for(const file of files)fs.renameSync(path.join(temp,file.name),path.join(directory,file.name));
      }finally{fs.rmSync(temp,{recursive:true,force:true})}
    }
    if(await shell.openPath(directory))throw Error();
  }catch{await error('无法打开浏览器扩展目录，请检查本机存储权限和安装文件。')}
}
let lastUpdateLabel='';
const about=()=>settings.open(surface.rules('settings').updateSection);
function refreshMenu(){
  const update=updates.snapshot();
  const state={mac,downloads:downloads.count(),downloadsShortcut:downloadsShortcut(),settingsShortcut:settings.shortcut(),
    version:updates.version,update,device:connection?.device,deferred:!!connection?.deferred,connected:!!connection,
    pairing,notices:prefs.state.notices,packaged:app.isPackaged,start:prefs.state.start,bound:!!prefs.state.origin};
  const actions={show,downloads:downloads.open,settings:()=>settings.open(),about,pair,extension:openExtension,
    logout:()=>disconnect(false),forget:()=>disconnect(true),quit:()=>app.quit(),
    notices:enabled=>{try{setNotices(enabled)}catch{refreshMenu();void error('无法保存桌面通知设置。')}},
    start:enabled=>{try{setStartup('start',enabled)}catch{void error('无法修改开机启动设置。');refreshMenu()}}};
  const {menu,application}=menus.buildMenus({state,actions});
  lastUpdateLabel=menus.updateLabel(update);
  desktopMenu=menu;
  tray?.setContextMenu(menu);
  Menu.setApplicationMenu(application);
}
function register(){
  function activeWorkspace(event){
    if(leaving||closing||!connection)return;
    const win=controllerWindow(event);
    if(win?.isFocused()&&!remotes.has(win)&&workspacePage(event.senderFrame.url,connection.origin))return win;
  }
  ipcMain.handle('obd:create-window',(event,spec)=>{
    const win=activeWorkspace(event);
    return win&&navigation?navigation.create(win,spec):false;
  });
  ipcMain.on('obd:save-hint',(event,request)=>{
    if(activeWorkspace(event))downloads.prepareSave(event.sender,request);
  });
  ipcMain.handle('login',async(e,action,address)=>{
    if(!local(e)||leaving)return {error:'请重新打开登录页'};
    if(action==='cancel'){login.cancel();return {}}
    const attempt=action==='poll'?login.poll():login.start(address,action==='start');
    const serial=login.serial;
    try{
      const result=await attempt;
      if(serial!==login.serial)return {};
      if(result.connected){
        if(!local(e))return {};
        void connected(result.connected).catch(err=>{
          if(serial===login.serial)signIn(err.status===401?'登录已失效，请重新登录。':'无法载入客户端，请核对账号和本机存储后重试。',false,false,result.connected.origin);
        });
        return {connected:true};
      }
      if(local(e)&&auth===resuming)show();
      return result;
    } catch(err){
      if(serial!==login.serial)return {};
      login.cancel();if(local(e)&&auth===resuming)show();return {error:err.message};
    }
  });
  ipcMain.on('window',(e,action)=>{
    const win=eventWindow(e);
    if(!win)return;
    if(action==='client-update'&&win.isFocused()&&controllerWindow(e)===win&&!remotes.has(win))about();
    else if(action==='settings'&&win.isFocused()&&controllerWindow(e)===win&&!remotes.has(win))settings.open();
    else if(action==='downloads'&&win.isFocused()&&controllerWindow(e)===win&&!remotes.has(win))downloads.open();
    else if(action==='menu'&&win.isFocused()&&controllerWindow(e)===win)openMenu(win);
    else if(action==='close')win.close();
    else if(action==='min')win.minimize();
    else if(action==='max' && win!==auth)win.isMaximized()?win.unmaximize():win.maximize();
  });
  ipcMain.on('obd:settings-status',(e,data)=>{
    if(!main||controllerWindow(e)!==main||leaving||closing)return;
    const next=settingsStatus(data);
    if(!next)return;
    if(!hostStatus&&prefs.state.appearance)workspaceEvent('theme',prefs.state.appearance);
    hostStatus={...next,theme:themes.has(data.theme)?data.theme:'auto'};
    settings.publish();
  });
  ipcMain.on('obd:settings-open',(e,section,setting)=>{
    const win=controllerWindow(e);
    if(!win?.isFocused()||remotes.has(win)||leaving||closing)return;
    settings.open(section,setting);
  });
  ipcMain.on('obd:appearance',(e,value)=>{
    if(!main||controllerWindow(e)!==main||!main.isFocused()||!themes.has(value))return;
    try{applySetting('appearance',value)}catch{void error('无法保存外观设置。')}
  });
  ipcMain.on('theme',(e,dark)=>{
    if(controllerWindow(e)===main&&main&&alerts.dark!==(dark===true)){alerts.dark=dark===true;settings.publish();downloads.publish()}
  });
  ipcMain.on('ready',e=>{
    const win=controllerWindow(e);
    if(!win)return;
    sendDevice();sendNotices();sendControls();sendTransfers();sendClientUpdate(win,updates.snapshot());
  });
  ipcMain.on('activity',(e,item)=>{if(controllerWindow(e)===main&&main)alerts.push(item,prefs.state.notices,main)});
  ipcMain.on('notice',(e,action)=>alerts.action(e.sender,action));
  ipcMain.handle('notifications', (e,enabled)=>{
    const win=controllerWindow(e);
    if(!win?.isFocused()||typeof enabled!=='boolean'||leaving)return null;
    return setNotices(enabled);
  });
  ipcMain.handle('obd:html-preview',(e,name,source)=>{
    const win=controllerWindow(e);
    if(!win?.isFocused()||remotes.has(win)||leaving||closing)return false;
    return previews.open(win,name,source);
  });
  ipcMain.handle('directory',async e=>{
    const win=controllerWindow(e);
    if(!win?.isFocused()||!connection.device)return null;
    const {filePaths,canceled}=await dialog.showOpenDialog(win,{title:surface.rules('navigation').directoryTitle,properties:['openDirectory']});
    return !canceled&&controllerWindow(e)===win?filePaths[0]:null;
  });
}
function boot(){
  prefs=preferences(app);
  alerts=new Notices(electron,data=>{if(main){show();main.webContents.send('obd:open',data)}},prefs.state,()=>main);
  alerts.dark=electron.nativeTheme.shouldUseDarkColors;
  electron.nativeTheme.on('updated',()=>{if(!connection)alerts.dark=electron.nativeTheme.shouldUseDarkColors});
  hotkeys=shortcuts(globalShortcut,prefs,{
    toggle:()=>{if(current()?.isFocused())current().hide();else show()},settings:()=>settings.open(),downloads:()=>downloads.open(),about,
  },()=>{
    tray.setToolTip(hotkeys.warning?'OpenBear Desktop · '+hotkeys.warning:'OpenBear Desktop');
    sendControls();refreshMenu();settings.publish();
  });
  previews=htmlPreviews(electron,(win,wc)=>bindInput(win,wc,settings),prefs);
  settings=settingsWindow({windowFor,prefs,updates,hotkeys,apply:applySetting,
    dark:()=>connection?alerts.dark:null,remoteCount:()=>remotes.size,external,checkEditor,quitting:()=>closing,
    controller:()=>({connection,status:hostStatus,theme:prefs.state.appearance||hostStatus?.theme||'auto'}),
    reconnect:()=>workspaceEvent('reconnect'),logout:()=>void disconnect(false),expired:()=>expireSettings?.(),
    sessionChanged:kind=>{if(['settings','models','version'].includes(kind))workspaceEvent(kind)}});
  downloads=downloadsWindow({windowFor,settings,prefs,main:()=>main,dark:()=>connection?alerts.dark:null,
    moved:()=>{if(!closing)sendTransfers()},
    changed:()=>{if(!closing){sendTransfers();refreshMenu()}}});
  settings.downloadsShortcut=downloadsShortcut;
  settings.openDownloads=downloads.open;
  settings.downloadDevelopment=downloads.development;
  register();
  app.on('browser-window-focus',()=>{if(prefs.refreshStartup()){refreshMenu();settings.publish()}});
  const trayIcon=nativeImage.createFromPath(icon).resize({width:mac?17:20,height:mac?17:20});
  tray=new Tray(trayIcon);
  tray.setToolTip('OpenBear Desktop');
  updates.subscribe(data=>{
    if(closing)return;
    surface.channelChanged();
    if(menus.updateLabel(data)!==lastUpdateLabel)refreshMenu();
    if(!connection||data.state==='offline')return;
    for(const win of [main,...children])sendClientUpdate(win,data);
    alerts.update(data,about);
  });
  if(process.platform!=='darwin')tray.on('click',show);
  surface.onChange(()=>{
    if(!closing){hotkeys.sync();refreshMenu();sendControls();settings.publish();downloads.publish()}
  });
  hotkeys.sync();
  signIn('',true,backgroundLaunch(app,prefs.state));
}
app.setName('OpenBear Desktop');
app.setAppUserModelId('de.openbear.desktop');
if(!globalThis.__obdRuntime&&!app.requestSingleInstanceLock())app.quit();
else {
  app.on('second-instance',show);
  app.on('activate',show);
  app.on('window-all-closed',()=>{});
  app.on('obd:restart',options=>void quit(options));
  app.on('before-quit',event=>{
    if(closing)return;
    event.preventDefault();
    void quit();
  });
  app.on('will-quit',()=>{
    downloads?.detach();hotkeys?.close();navigation?.clear();alerts?.clear();surface.close();
    if(installOnExit){
      try{installOnExit()}catch{dialog.showErrorBox('OpenBear Desktop','无法启动安装，请重新打开客户端检查更新。')}
    }else if(relaunch)app.relaunch(relaunch);
  });
  app.whenReady().then(boot);
}
