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
const {siteWindows,eraseSites}=require('./sites.cjs');
const {downloadsWindow}=require('./downloads.cjs');
const {isControllerPage,partitionFor,controllerOrigin,requestFor}=require('./policy.cjs');
const {accountPartition,resumePartition,openAccount,clearAccount}=require('./accounts.cjs');
const {preferences,startup,backgroundLaunch,validPreference}=require('./preferences.cjs');
const {settingsWindow}=require('./settings-window.cjs');
const {preferenceSync}=require('./preference-sync.cjs');
const {status:settingsStatus,themes}=require('./settings-host.cjs');
const {shortcuts,descriptor}=require('./shortcuts.cjs');
const {mainLayout,auxiliaryLayout,showWindow,popupRegion}=require('./main-layout.cjs');
const updates=require('./updates.cjs');
const ui=file=>path.join(__dirname,'../ui',file);
const icon=path.join(__dirname,'../.generated/icon.png');
const authUrl=pathToFileURL(ui('login.html')).href;
const {profile,scopedPreferences}=require('./workspaces.cjs');
const {noticeCenter}=require('./notice-center.cjs');
const {cacheManager}=require('./workspace-cache.cjs');
const rooms=new Map(),attempts=new Map(),owners=new WeakMap(),retries=new Map();
let auth,authOwner,resuming,loginOptions,active,primary,localSettings,cache,center,prefs,hotkeys,tray,desktopMenu,alerts;
let closing=false,pairing=false,checking=false,healthy=false,installOnExit,relaunch,source,loginOrigin='';
let sourceSelection=0,preferenceHub,foreground=0;
const viewerUrl=pathToFileURL(ui('viewer.html')).href;
const current=()=>auth?.isVisible()?auth:active?.main||auth;
const itemFor=origin=>prefs.state.workspaces.find(row=>row.origin===origin);
const owns=(event,win)=>win&&!win.isDestroyed()&&event.sender===win.webContents&&event.senderFrame===win.webContents.mainFrame;
const local=event=>owns(event,auth)&&event.senderFrame.url===authUrl;
const live=r=>!!r&&rooms.get(r.origin)===r&&!r.leaving&&!closing;
const all=fn=>{for(const r of rooms.values())if(!r.leaving)fn(r)};
function controller(event){
  const win=BrowserWindow.fromWebContents(event.sender),r=owners.get(win);
  if(live(r)&&!r.expired&&owns(event,win)&&(win===r.main||r.children.has(win))&&isControllerPage(event.senderFrame.url,r.origin))return r;
}
function warn(message,win=current()){
  const options={type:'warning',title:'OpenBear Desktop',message,buttons:['知道了']};
  return win&&!win.isDestroyed()?dialog.showMessageBox(win,options):dialog.showMessageBox(options);
}
function publish(){
  if(closing)return;
  refreshMenu();localSettings?.publish();sendControls();
  all(r=>{r.settings.publish();sendControls(r)});
}
function workspaceEvent(r,name,value){
  if(live(r)&&r.main&&!r.main.isDestroyed())r.main.webContents.send('obd:workspace-settings',name,value);
}
function loginSession(partition){
  const ses=session.fromPartition(partition);
  ses.setUserAgent(ses.getUserAgent().replace(/ OpenBearDesktop\/[\w.-]+/g,'')+' OpenBearDesktop/'+updates.version);
  const owner=()=>Array.from(rooms.values()).find(r=>r.session===ses&&!r.expired&&!r.leaving);
  const desktopFullscreen=(wc,permission,details)=>{
    const connection=owner();
    if(permission!=='fullscreen'||!connection||!wc||!details.isMainFrame)return false;
    const win=BrowserWindow.fromWebContents(wc);
    if(!connection.children.has(win)||win.webContents!==wc)return false;
    const url=new URL(wc.getURL());
    return url.origin===connection.origin&&url.pathname==='/servers'&&url.searchParams.has('desktop');
  };
  ses.setPermissionRequestHandler((wc,permission,allow,details)=>{
    if(permission!=='clipboard-sanitized-write')return allow(desktopFullscreen(wc,permission,details));
    const win=wc&&!wc.isDestroyed()&&BrowserWindow.fromWebContents(wc);
    const connection=owner();
    const trusted=()=>connection&&owner()===connection&&!closing&&details.isMainFrame&&
      (connection.settings.hasFocus(wc)||win&&!win.isDestroyed()&&win.isFocused()&&win.webContents===wc&&(win===connection.main||connection.children.has(win)))&&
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
// A locked document can be resumed only after a fresh approval for its original account.
const login=new Login(loginSession,origin=>rooms.get(origin)?.expired?null:resumePartition(prefs.state.accounts,origin));
function reveal(win){
  if(!win||win.isDestroyed())return;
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
    if(auth===win&&rooms.size){setImmediate(()=>{if(auth===win)cancelAuth()});return}
    // Quit only after this cancelled close has unwound; otherwise Electron cancels quit too.
    if(prefs.state.closeMode==='quit')setImmediate(()=>{if(!closing)app.quit()});
    else win.hide();
  });
  win.webContents.on('will-attach-webview',event=>event.preventDefault());
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  return win;
}
async function external(main,raw,clicked=false){
  let url;
  try {url=new URL(raw)}catch{return}
  if (!['https:','http:'].includes(url.protocol)||url.username||url.password||!main)return;
  // Window-open/navigation callbacks cannot attest a real click. Keep the
  // existing prompt for those and for links with parameters or local targets.
  const plain=clicked===true&&url.protocol==='https:'&&!url.port&&!url.search&&!url.hash&&
    /\.[a-z]{2,}$/.test(url.hostname)&&!/(?:\.localhost|\.local|\.internal|\.lan|\.home\.arpa)$/.test(url.hostname);
  if(!plain){
    const answer=await dialog.showMessageBox(main,{type:'question',message:'在系统浏览器中打开链接？',detail:url.href.slice(0,400),buttons:['取消','打开'],defaultId:0,cancelId:0});
    if(answer.response!==1)return;
  }
  await shell.openExternal(url.href);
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
async function verifyDevice(conn,accounts,valid,interactive){
  const saved=prefs.state.device;
  if(!saved||prefs.state.deviceOrigin!==conn.origin)return {device:null};
  const base=partitionFor(conn.origin),old=prefs.state.accounts[base]?.last;
  const changed=old&&old!==accounts[base].last;
  // Never submit an unverified server ID: it may now refer to a replacement
  // node. Don't create a workspace with an implicit controller fallback either.
  let retried=false;
  while(valid()){
    const result=changed||!saved.enrolledAtMs?null:await queryDevice(conn,saved);
    if(result)return {device:result};
    if(result===undefined&&!retried){
      retried=true;await new Promise(resolve=>setTimeout(resolve,1500));continue;
    }
    if(!valid()||!interactive||!auth)return;
    const invalid=result===null;
    if(resuming===auth)reveal(auth);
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
function cancelAuth(){
  login.cancel();loginOptions=null;loginOrigin='';
  const win=auth;auth=null;authOwner=null;resuming=null;
  if(win&&!win.isDestroyed())win.destroy();
}
function signIn(message='',resume=false,background=false,origin='',owner=active){
  if(closing)return;
  if(auth&&login.pending){reveal(auth);return}
  if(!background)foreground++;
  login.cancel();loginOptions=null;loginOrigin=origin;
  authOwner=rooms.get(origin)?.main||owner?.main;
  const data={origin,message,resume:resume&&!!origin,first:!prefs.state.workspaces.length,profile:itemFor(origin),
    source:!!origin&&origin===prefs.state.updateOrigin,canChangeSource:updates.canChangeSource()};
  if(auth){auth.webContents.send('obd:render',data);sendControls();if(!background)reveal(auth);return}
  const area=popupRegion(screen,authOwner).display.workArea;
  const options=windowOptions('login',area);
  options.height=Math.min(area.height,Math.max(600,options.height));
  const bindLayout=auxiliaryLayout('login',options,screen,prefs,'',()=>authOwner);
  const win=auth=windowFor(options,'local-preload.cjs');
  bindLayout(win);bindInput(win,win.webContents,localSettings);
  win.webContents.on('will-navigate',e=>e.preventDefault());
  win.webContents.once('did-finish-load',()=>{
    if(auth!==win)return;
    win.webContents.send('obd:render',data);sendControls();
    if(background)return;
    if(!data.resume){reveal(win);return}
    resuming=win;
    const timer=setTimeout(()=>{if(resuming===win&&auth===win&&!closing)reveal(win)},1200);
    const finish=()=>{clearTimeout(timer);if(resuming===win)resuming=null};
    win.once('show',finish);win.once('closed',finish);
  });
  void win.loadFile(ui('login.html'));refreshMenu();
}
const pendingOpens=new Map();
function focusRoom(r){
  if(!live(r)||active===r||!r.main?.isVisible())return;
  active=r;
  if(prefs.state.origin!==r.origin)try{prefs.save({origin:r.origin})}catch{}
  publish();
}
function show(){
  if(auth&&!active)return reveal(auth);
  if(active)return void activate(active.origin);
  if(prefs.state.origin)return void activate(prefs.state.origin);
  signIn();
}
// Network emulation does not stop open sockets, session.fetch or every
// renderer. Pause this account's connections and reject new work at source;
// only native authentication/verification may run while an editor is locked.
function pauseNetwork(r){
  r.session.webRequest.onBeforeRequest((details,next)=>{
    const url=URL.parse(details.url);
    const verify=!details.webContentsId&&r.expired&&loginOrigin===r.origin&&url?.origin===r.origin&&
      (url.pathname==='/api/auth/session'||url.pathname==='/api/servers/'+encodeURIComponent(prefs.state.device?.serverId));
    next({cancel:!verify});
  });
  for(const win of [r.main,...r.children])if(win&&!win.isDestroyed())
    win.webContents.send('obd:workspace-state',r.expired?'expired':'paused');
  void r.session.closeAllConnections().catch(()=>{});
}
function resumeNetwork(r){
  r.session.webRequest.onBeforeRequest(null);
  r.suspended=false;
  for(const win of [r.main,...r.children])if(win&&!win.isDestroyed())win.webContents.send('obd:workspace-state','resume');
}
function resumeRoom(r){
  clearTimeout(r.idle);
  if(!live(r)||r.expired)return;
  if(r.suspended){resumeNetwork(r);publish()}
  center.attach(r);
  if(r.origin===prefs.state.updateOrigin&&r!==source)syncSource();
}
function scheduleBackground(r){
  clearTimeout(r.idle);
  if(!live(r)||r.keepAlive||r.expired||r.suspended)return;
  r.idle=setTimeout(()=>{
    if(!live(r)||r.keepAlive||r.main?.isVisible()||r.expired||r.suspended||r.terminalActive)return;
    if(r.children.size||r.viewers.size||r.settings.visible()||r.downloads.busy()||r.downloads.visible()||
      r===source&&!updates.canChangeSource())return scheduleBackground(r);
    center.detach(r.origin);r.suspended=true;
    if(r===source)syncSource();
    pauseNetwork(r);publish();
  },1500);
}
// Focus is asynchronous on X11 and Cocoa. Wait for the actual OS focus before
// using the same checked navigation entry as a controller window.
async function openNotification(r,route){
  const win=r.main,selection=foreground;
  if(!win.isFocused())await new Promise(resolve=>{
    function finish(){clearTimeout(timer);win.off('focus',finish);win.off('closed',finish);resolve()}
    const timer=setTimeout(finish,2000);
    win.once('focus',finish);win.once('closed',finish);
  });
  if(selection!==foreground||!live(r)||r.expired||r.main!==win||active!==r||win.isDestroyed()||!win.isFocused())return false;
  return r.navigation.create(win,{id:'notification',route,reuse:false});
}
function selectRoom(r){
  if(!live(r)||r.expired||!r.ready||r.failed)return;
  resumeRoom(r);
  if(!r.detached&&primary!==r){
    const from=primary?.main,to=r.main;
    primary=r;
    if(from&&!from.isDestroyed()&&!from.isFullScreen()){
      const maximized=from.isMaximized();
      if(!maximized){if(to.isMaximized())to.unmaximize();to.setBounds(from.getNormalBounds())}
      if(maximized&&!to.isMaximized())to.maximize();
    }
    reveal(to);if(from&&!from.isDestroyed())from.hide();
  }else reveal(r.main);
  focusRoom(r);
  const pending=pendingOpens.get(r.origin);
  if(!pending)return;
  pendingOpens.delete(r.origin);
  if(pending.account!==r.chatId||pending.selection!==foreground)return;
  pending.selected=true;
  const {conversationUuid,interactionId,path:route}=pending.item;
  if(conversationUuid){
    const wc=r.main.webContents;
    wc.send('obd:open',{conversationUuid,interactionId});
    pending.opened=new Promise(resolve=>{
      const atTarget=()=>{
        if(!live(r)||wc.isDestroyed()||r.expired)return false;
        const url=URL.parse(wc.getURL());
        return url?.origin===r.origin&&url.pathname==='/chat'&&url.searchParams.get('id')===conversationUuid;
      };
      function finish(){clearTimeout(timer);wc.off('did-navigate-in-page',navigate);resolve(atTarget())}
      function navigate(){if(atTarget())finish()}
      const timer=setTimeout(finish,4000);
      wc.on('did-navigate-in-page',navigate);navigate();
    });
  }
  else if(pending.item.type==='update')r.settings.open('controller-version');
  else if(route==='/settings?section=notification-management'||pending.item.type==='test')r.settings.open('notification-management');
  else if(typeof route==='string'&&/^\/(?:cron|webhooks|instances|servers|ddns|settings)(?:\?|$)/.test(route)){
    pending.opened=openNotification(r,route);
  }
}
function syncSource(){
  const next=rooms.get(prefs.state.updateOrigin);
  const target=live(next)&&!next.expired&&!next.suspended?next:null;
  if(source===target)return;
  if(source)updates.disconnect();
  source=target;
  surface.reset();
  if(!source)return;
  const runtime=globalThis.__obdRuntime;
  if(runtime?.trust){
    surface.connect({directory:app.getPath('userData'),account:partitionFor(source.origin,source.chatId),
      trust:()=>({keys:runtime.trust.keys,dev:!!runtime.state?.dev})});
    if(source.surfaceId)void surface.refresh(source.surfaceId,source.session,source.origin);
  }
  updates.connect(source);
}
function expire(r){
  if(!live(r)||r.expired)return;
  r.expired=true;r.terminalActive=false;r.sync?.detach();r.sites?.clear();center.detach(r.origin);syncSource();
  r.status={...r.status,state:'expired'};
  for(const win of [r.main,...r.children])if(win&&!win.isDestroyed())win.setTitle(r.name+' · 登录失效');
  pendingOpens.delete(r.origin);
  for(const win of [...r.remotes,...r.viewers])if(!win.isDestroyed())win.destroy();
  r.previews.clear();r.downloads.detach();
  pauseNetwork(r);
  publish();
  if(r===active&&r.main?.isVisible()&&!auth)signIn('登录已失效，请重新登录。',false,false,r.origin);
}
function release(r){
  r.leaving=true;r.sync?.detach();clearTimeout(r.idle);
  rooms.delete(r.origin);center.detach(r.origin);
  if(r.suspended||r.expired)r.session.webRequest.onBeforeRequest(null);
  if(r===source)syncSource();
  if(active===r)active=null;
  if(primary===r)primary=null;
  r.settings.destroy();r.downloads.detach();r.previews.clear();
  r.navigation?.clear();r.main?.destroy();
}
async function activate(origin){
  if(!itemFor(origin)||closing||leaving.has(origin))return;
  const selection=++foreground,existing=rooms.get(origin);
  if(auth&&origin===loginOrigin){
    if(loginOptions)loginOptions.foreground=selection;
    reveal(auth);return;
  }
  if(existing?.expired){signIn('登录已失效，请重新登录。',false,false,origin);return}
  if(existing){
    existing.requested=selection;
    if(existing.failed)await retryPage(existing);
    else if(existing.ready)selectRoom(existing);
    else await mount(existing);
    return;
  }
  if(!await restore(origin,selection)&&selection===foreground&&!closing&&itemFor(origin)&&!leaving.has(origin))signIn('',false,false,origin);
}
function retryConnection(origin,delay){
  const row=itemFor(origin);
  if(!row?.keepAlive||!row.autoConnect||rooms.has(origin)||closing||leaving.has(origin)||loginOrigin===origin)return;
  const timer=setTimeout(()=>{
    retries.delete(origin);
    const next=itemFor(origin);
    if(next?.autoConnect&&next.keepAlive&&!rooms.has(origin)&&origin!==loginOrigin&&!closing&&!leaving.has(origin))
      void restore(origin,false,Math.min(delay*2,30000));
  },delay);
  timer.unref();retries.set(origin,timer);
}
function restore(origin,requested=false,delay=2000){
  clearTimeout(retries.get(origin));retries.delete(origin);
  const pending=attempts.get(origin);
  if(pending){if(requested)pending.requested=requested;return pending.result}
  const attempt={requested};attempts.set(origin,attempt);
  const access=new Login(loginSession,address=>resumePartition(prefs.state.accounts,address));
  const valid=()=>!closing&&attempts.get(origin)===attempt&&!!itemFor(origin)&&!rooms.has(origin);
  attempt.result=(async()=>{
    try{
      const {connected:conn}=await access.start(origin,false);
      if(!conn||!valid())return false;
      return await connect(conn,itemFor(origin),valid,()=>attempt.requested===foreground&&foreground,false);
    }catch(e){
      if(valid()&&attempt.requested!==foreground&&(!e.status||e.status>=500))retryConnection(origin,delay);
      return false;
    }
    finally{if(attempts.get(origin)===attempt)attempts.delete(origin);refreshMenu()}
  })();
  return attempt.result;
}
function workspaceWindow(conn,kind,raw,spec){
  const {prefs,children,viewers,settings,remotes}=conn;
  const child=kind!=='main',viewer=kind==='file'||kind==='guest';
  const main=()=>conn.main;
  const region=child&&popupRegion(screen,main());
  const display=region?.display||screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const area=display.workArea;
  const options=windowOptions(kind,child&&kind!=='desktop'?region.area:area);
  if(spec){
    Object.assign(options,spec.options);
    for(const [axis,length,minimum,limit] of [['x','width','minWidth',240],['y','height','minHeight',160]]){
      options[minimum]=Math.min(area[length],Math.max(limit,options[minimum]));
      options[length]=Math.min(area[length],Math.max(options[minimum],options[length]));
      if(options[axis]!=null)options[axis]=Math.min(area[axis]+area[length]-options[length],Math.max(area[axis],options[axis]));
    }
  }
  const fit=kind==='desktop'?desktopWindow(raw,options,display,prefs,screen,main):null;
  const args=child?['--obd-child']:[];
  if(viewer){
    args.push('--obd-viewer');
  }else{
    args.push('--obd-origin='+conn.origin,'--obd-version='+updates.version);
    if(kind==='desktop')args.push('--obd-desktop');
    if(spec?.innerApp)args.push('--obd-inner-app');
  }
  const key=spec?'@'+spec.id:kind==='page'?new URL(raw).pathname:'';
  const bindLayout=!child?mainLayout(options,display,screen,prefs):fit?null:
    auxiliaryLayout(kind,options,screen,prefs,key,main,spec?.remember!==false,!!spec?.innerApp);
  const win=windowFor(options,'bridge.cjs',{session:viewer?session.defaultSession:conn.session,additionalArguments:args,backgroundThrottling:!child},child);
  owners.set(win,conn);
  if(child){
    const group=viewer?viewers:children;
    group.add(win);win.once('closed',()=>{group.delete(win);scheduleBackground(conn)});
    bindLayout?.(win);
  }else{
    conn.layout=bindLayout(win);
    win.on('focus',()=>focusRoom(conn));
    win.on('hide',()=>scheduleBackground(conn));
    win.on('show',()=>resumeRoom(conn));
    win.webContents.on('before-input-event',(event,key)=>{
      if(key.type!=='keyDown'||key.isComposing||!key.alt||key.shift||key.control||key.meta||!/^Digit[1-9]$/.test(key.code))return;
      const row=prefs.state.workspaces[Number(key.code.at(-1))-1];
      if(!row||Object.values(prefs.state.keys).includes('Alt+'+key.code.at(-1)))return;
      event.preventDefault();if(!key.isAutoRepeat)void activate(row.origin);
    });
  }
  bindFrame(win,kind==='desktop',viewer);
  const wc=win.webContents;
  win.on('page-title-updated',(event,title)=>{
    event.preventDefault();win.setTitle(conn.name+' · '+(conn.expired?'登录失效':spec?.options.title||title||'OpenBear'));
  });
  if(spec?.innerApp){
    wc.ipc.on('obd:inner-event',(event,message)=>{
      if(controller(event)!==conn||!conn.main||conn.main.isDestroyed())return;
      const url=new URL(event.senderFrame.url);
      if(url.pathname!=='/'||url.searchParams.get('page')!=='inner-app'||url.searchParams.get('appId')!==spec.innerApp)return;
      if(!['ask','changed','opened','saved'].includes(message?.type))return;
      if(message.type==='ask'){
        if(!win.isFocused())return;
        selectRoom(conn);
      }
      conn.main.webContents.send('obd:inner-event',{...message,appId:spec.innerApp});
    });
  }
  // A committed quit has already checked every editor, not just this one.
  if(!viewer)wc.on('will-prevent-unload',event=>{if(closing)event.preventDefault()});
  if(fit){
    const report=fit(win,screen);
    const target=new URL(raw);
    wc.ipc.on('obd:desktop-size',(event,data)=>{
      if(!live(conn)||!owns(event,win))return;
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
  wc.on('did-start-navigation',event=>{
    if(event.isMainFrame&&!event.isSameDocument){documentId++;if(win===conn.main)conn.sync?.resetWeb()}
  });
  wc.on('dom-ready',async()=>{
    if(!live(conn)||win.isDestroyed())return;
    const document=documentId;
    const active=()=>document===documentId&&live(conn)&&!win.isDestroyed()&&!wc.isDestroyed();
    const sheets=kind==='desktop'?['frame.css','child.css']:viewer?['frame.css']:['frame.css','conversation-rows.css'];
    const style=()=>sheets.map(surface.text).join('\n');
    const inject=code=>wc.executeJavaScriptInIsolatedWorld(1001,[{code}]).catch(()=>null);
    // Install the whole document from one revision without waiting for the network.
    const css=style(),script=surface.text('chrome.js');
    void wc.insertCSS(css,{cssOrigin:'author'}).catch(()=>{});
    void inject(script);
    if(child||!workspacePage(wc.getURL(),conn.origin))return;
    const workspace=surface.text('workspace-switch.js');
    let revision=surface.file('chrome.js'),needsReload=false,applied=script;
    conn.frameChanged=()=>{
      const next=surface.file('chrome.js');
      if(revision!==next){
        revision=next;
        needsReload=surface.text('workspace-switch.js')!==workspace||style()!==css||surface.text('chrome.js')!==applied;
      }
      return needsReload;
    };
    conn.settings?.publish();
    void inject(workspace);
    const id=await inject(`document.querySelector('meta[name="openbear-desktop"]')?.content`);
    if(!active())return;
    conn.surfaceId=id;
    if(conn!==source||!id||!await surface.refresh(id,conn.session,conn.origin)||!active())return;
    // Only chrome.js has a disposal contract. Keep changed styles and workspace
    // controls together with their original frame until a normal reload.
    const next=surface.text('chrome.js');
    if(next!==script&&style()===css&&surface.text('workspace-switch.js')===workspace){
      const changed=await inject(next+'\n;true');
      if(changed&&active()){applied=next;revision=null;conn.settings?.publish()}
    }
  });
  if(!viewer&&!fit){
    wc.ipc.on('obd:expired',event=>{if(controller(event)===conn)expire(conn)});
    wc.ipc.on('obd:reauthenticate',event=>{
      if(live(conn)&&conn.expired&&owns(event,win)&&win.isFocused())void activate(conn.origin);
    });
    wc.on('will-navigate',event=>{
      const url=URL.parse(event.url);
      if(url?.origin!==conn.origin||url.pathname!=='/login'||event.isMainFrame===false)return;
      event.preventDefault();
      if(conn.expired){if(win.isFocused())void activate(conn.origin)}else expire(conn);
    });
    wc.on('dom-ready',()=>{
      if(conn.expired||conn.suspended)wc.send('obd:workspace-state',conn.expired?'expired':'paused');
    });
  }
  if(viewer){
    win.once('obd:viewer',content=>bindInput(win,content,settings));
    wc.on('will-navigate',e=>e.preventDefault());
    wc.once('did-finish-load',()=>{if(!win.isDestroyed())wc.send('obd:title',surface.rules('navigation').viewer[kind])});
    void win.loadURL(viewerUrl).catch(()=>{if(!win.isDestroyed())win.destroy()});
  }
  return win;
}
function mount(r){
  if(r.loading)return r.loading;
  if(!live(r)||r.ready||r.expired)return;
  if(r.failed&&r.main)return retryPage(r);
  return r.loading=mountPage(r).finally(()=>{r.loading=null});
}
async function mountPage(r){
  resumeRoom(r);
  const win=r.main=workspaceWindow(r,'main');
  const wc=win.webContents;
  // A shell belongs to this document, not to the selected SPA route. A
  // committed reload or renderer loss need not deliver any socket close IPC.
  function terminalsEnded(){
    if(r.main!==win||!r.terminalActive)return;
    r.terminalActive=false;
    if(live(r)&&!win.isDestroyed()&&!win.isVisible())scheduleBackground(r);
  }
  wc.on('did-navigate',terminalsEnded);
  wc.on('render-process-gone',terminalsEnded);
  wc.once('destroyed',terminalsEnded);
  wc.ipc.on('obd:terminals',(event,busy)=>{
    if(r.main!==win||!owns(event,win))return;
    if(busy===false)return terminalsEnded();
    if(busy===true&&!r.suspended&&controller(event)===r&&workspacePage(event.senderFrame.url,r.origin))r.terminalActive=true;
  });
  r.navigation=createNavigation({electron,origin:r.origin,external:(...args)=>external(win,...args),isQuitting:()=>closing,
    isActive:()=>live(r)&&!r.expired&&r.main===win,
    returnToMain:()=>{foreground++;selectRoom(r)},
    openPage:(url,kind,spec)=>workspaceWindow(r,kind,url,spec),openViewer:kind=>workspaceWindow(r,kind)});
  r.navigation.attach(win);
  r.sites=siteWindows(electron,{main:win,account:partitionFor(r.origin,r.chatId),reveal,external,dark:()=>alerts.dark,
    bind:(site,wc)=>bindInput(site,wc,r.settings)});
  win.once('closed',r.previews.clear);
  wc.on('did-navigate',(_,url)=>{if(r.main===win&&new URL(url).pathname==='/login')expire(r)});
  // loadURL only covers the first navigation. Never reveal a Chromium error
  // document as a ready workspace after a subsequent full-page reload.
  wc.on('did-fail-load',(_,code,_description,url,top)=>{
    if(!top||code===-3||!live(r)||r.main!==win||!r.ready||r.expired)return;
    const visible=win.isVisible();
    r.failed=workspacePage(url,r.origin)?url:r.origin+'/';r.ready=false;
    win.hide();publish();
    if(visible)void offerRetry(r);
  });
  const painted=new Promise(resolve=>{
    const ipc=wc.ipc;
    const timer=setTimeout(finish,4500);
    function finish(){clearTimeout(timer);ipc.off('obd:painted',ready);win.off('closed',finish);resolve()}
    function ready(event){if(owns(event,win))finish()}
    ipc.on('obd:painted',ready);win.once('closed',finish);
  });
  try{
    await win.loadURL(r.origin+'/');await painted;
  }catch{
    if(!live(r)||win!==r.main)return;
    win.destroy();r.main=null;r.failed=r.origin+'/';publish();
    if(r.requested===foreground)void offerRetry(r);
    return;
  }
  if(!live(r)||r.main!==win)return;
  r.failed=null;r.ready=true;
  if(r.expired){if(r.requested===foreground)signIn('登录已失效，请重新登录。',false,false,r.origin);return}
  if(r.requested===foreground)selectRoom(r);
  else scheduleBackground(r);
  publish();
}
async function offerRetry(r){
  const selection=foreground;
  const answer=await dialog.showMessageBox({type:'warning',message:`「${r.name}」加载失败`,
    detail:'请检查主控连接后重试。也可以稍后从托盘重新打开。',buttons:['稍后再试','重新打开'],cancelId:0});
  if(answer.response===1&&live(r)&&r.failed&&foreground===selection)void activate(r.origin);
}
function retryPage(r){
  if(!r.main)return mount(r);
  if(r.loading)return r.loading;
  resumeRoom(r);
  const win=r.main;
  return r.loading=win.loadURL(r.failed).then(()=>{
    if(!live(r)||win!==r.main)return;
    r.failed=null;r.ready=true;
    if(r.requested===foreground){
      if(r.expired)void activate(r.origin);else selectRoom(r);
    }else scheduleBackground(r);
    publish();
  },()=>{
    if(live(r)&&r.requested===foreground)void offerRetry(r);
  }).finally(()=>{r.loading=null});
}
function createSettings(r){
  const settings=settingsWindow({windowFor,prefs:r?.prefs||prefs,updates,hotkeys,main:()=>r?.main||active?.main,
    apply:(name,value)=>applySetting(r,name,value),workspaces:()=>snapshot(r),dark:()=>r?alerts.dark:null,
    sync:()=>r?.sync?.snapshot(),
    interruption,external:(...args)=>external(r?.main,...args),checkEditor,quitting:()=>closing||r?.leaving,
    controller:()=>({connection:r,updateSource:r===source,status:r?.status,frameChanged:r?.frameChanged?.(),
      theme:prefs.state.appearance||r?.status?.theme||'auto'}),
    reconnect:()=>workspaceEvent(r,'reconnect'),logout:clicked=>void disconnect(r.origin,false,clicked),expired:()=>expire(r),
    sessionChanged:kind=>{if(['settings','models','version'].includes(kind))workspaceEvent(r,kind)}});
  settings.downloadsShortcut=downloadsShortcut;
  // Settings and downloads may be opened directly from a shortcut or the
  // tray, without raising the main window. Recheck idleness once shown.
  function wake(){if(r?.suspended&&!r.expired){resumeRoom(r);scheduleBackground(r)}}
  const open=settings.open;
  settings.open=(...args)=>{wake();return open(...args)};
  settings.openDownloads=()=>{
    if(r?.expired)return void activate(r.origin);
    wake();r?.downloads.open();
  };
  settings.downloadDevelopment=(...args)=>r===source&&r.downloads.development(...args);
  return settings;
}
async function connect(conn,options,valid,requested,interactive){
  const {origin}=conn,base=partitionFor(origin);
  const previous=rooms.get(origin);
  if(previous){
    if(!previous.expired||!interactive)return false;
    // Do not throw away a locked editor just to begin an approval. A different
    // owner cannot see it, even while the leave confirmation is displayed.
    if(previous.chatId!==conn.chatId&&(!await canLeave(previous,true)||!valid()||!live(previous))){
      if(conn.fresh)await conn.session.clearData();
      return false;
    }
  }
  const accounts=await openAccount(conn,prefs.state.accounts,loginSession);
  if(!valid())return false;
  const verified=await verifyDevice(conn,accounts,valid,interactive);
  if(!valid()||!verified||rooms.get(origin)!==previous)return false;
  const unlock=previous&&previous.chatId===conn.chatId&&previous.session===conn.session;
  if(previous&&!unlock&&previous.chatId===conn.chatId)throw Error('无法核对原账号分区');
  const state=prefs.state,first=!state.workspaces.length;
  const row=profile(origin,interactive?options:itemFor(origin),state.workspaces);
  const workspaces=itemFor(origin)?state.workspaces.map(x=>x.origin===origin?row:x):[...state.workspaces,row];
  const own=state.deviceOrigin===origin;
  // A login may be waiting for approval while another window changes the source.
  // Only an explicit, still-current request can supersede the saved selection.
  const requestedSource=interactive&&options.sourceSelection!==undefined&&origin!==state.updateOrigin&&!first;
  let sourceError='';
  if(requestedSource){
    if(options.sourceSelection!==sourceSelection)sourceError='等待登录时已另选更新来源';
    else if(!updates.canChangeSource())sourceError='当前更新尚未完成，无法切换更新来源';
  }
  const updateOrigin=first||requestedSource&&!sourceError?origin:state.updateOrigin;
  if(updateOrigin!==state.updateOrigin&&!source)updates.disconnect();
  // Concurrent resumes may have verified other accounts since openAccount took its snapshot.
  prefs.save({workspaces,updateOrigin,accounts:{...state.accounts,[base]:accounts[base]},
    ...(own&&!verified.deferred?{device:verified.device,deviceOrigin:verified.device?origin:''}:{}),
    ...(first?{origin}:{})});
  if(previous&&!unlock)release(previous);
  const r=Object.assign(unlock?previous:conn,row,verified,{requested:requested()});
  if(unlock){
    r.expired=false;r.request=conn.request;r.status={...r.status,state:'connecting'};
    for(const win of [r.main,...r.children])if(win&&!win.isDestroyed())win.setTitle(r.name+' · '+(win.webContents.getTitle()||'OpenBear'));
    resumeNetwork(r);sendConnection(r);
  }else{
    Object.assign(r,{main:null,prefs:scopedPreferences(prefs,origin),children:new Set(),viewers:new Set(),remotes:new Set()});
    r.settings=createSettings(r);
    r.previews=htmlPreviews(electron,(win,wc)=>bindInput(win,wc,r.settings),r.prefs,()=>r.main);
    r.downloads=downloadsWindow({windowFor,settings:r.settings,prefs:r.prefs,partition:accountPartition(state.accounts,origin),
      name:()=>r.name,main:()=>r.main,dark:()=>alerts.dark,moved:()=>{if(live(r))sendTransfers(r)},
      changed:()=>{if(live(r)){sendTransfers(r);refreshMenu()}}});
  }
  rooms.set(origin,r);r.sync=preferenceHub.attach(r);r.downloads.attach(r.session);
  syncSource();center.attach(r);publish();
  if(interactive)cancelAuth();
  if(sourceError)void warn(`已登录「${row.name}」，但${sourceError}。如需更换，请在「关于与更新」中选择。`,null);
  if(!active&&interactive&&!r.requested)active=r;
  if(unlock&&r.main){
    workspaceEvent(r,'preferences-request');
    if(r.main.webContents.getURL().startsWith(r.origin+'/login')){r.failed=r.origin+'/';r.ready=false}
    if(r.failed)await retryPage(r);
    else if(r.requested)selectRoom(r);else scheduleBackground(r);
  }else if(r.requested||r===source||interactive)await mount(r);
  else if(!r.keepAlive)scheduleBackground(r);
  else void r.request('/api/system/version').then(info=>{
    if(live(r)&&typeof info.version==='string'){r.backgroundVersion=info.version.slice(0,80);publish()}
  }).catch(()=>{});
  return true;
}
function interruption(room){
  const list=room?[room]:[...rooms.values()],effects=[];
  const remotes=list.reduce((n,r)=>n+r.remotes.size,0);
  if(remotes)effects.push(`关闭 ${remotes} 个远程桌面窗口`);
  if(list.some(r=>r.downloads.busy()))effects.push('中断文件传输');
  if((!room||room===source)&&updates.snapshot().state==='downloading')effects.push('中断更新下载');
  return effects.join('，并');
}
async function canLeave(r,checkDrafts=false){
  const checked=new Set();
  for(;;){
    const win=[r.main,...r.children].find(w=>w&&!w.isDestroyed()&&!checked.has(w));
    if(!win)return r.settings.canLeave();
    checked.add(win);
    if(!await checkEditor(win,win.webContents,checkDrafts))return false;
  }
}
async function checkEditor(win,wc,checkDrafts=false){
  if(wc.isDestroyed()||!wc.getURL()||wc.isCrashed())return true;
  let clean=false,timer;
  try{
    const code=`window.dispatchEvent(new Event('beforeunload',{cancelable:true}))`+
      (checkDrafts?' && !window.nativeFrame.mayHaveDraft()':'');
    clean=await Promise.race([
      wc.executeJavaScriptInIsolatedWorld(1001,[{code}]),
      new Promise(resolve=>{timer=setTimeout(()=>resolve(false),4000)}),
    ]);
  }catch{}finally{clearTimeout(timer)}
  if(clean||win.isDestroyed()||wc.isDestroyed())return true;
  const room=owners.get(win);
  if(room?.main===win&&!room.expired){foreground++;selectRoom(room)}
  else if(!room?.expired)reveal(win);
  const answer=await dialog.showMessageBox(win,{type:'warning',message:'此窗口可能有未保存的修改',
    detail:room?.expired?'原账号的编辑已锁定。请用原账号重新登录后检查，或明确放弃修改。':'离开后，尚未保存的内容可能丢失。',
    buttons:['返回检查','放弃修改并继续'],defaultId:0,cancelId:0})
    .catch(()=>({response:0}));
  return answer.response===1;
}
async function quit(options){
  if(checking||closing||pairing||[...rooms.values()].some(r=>r.leaving))return;
  checking=true;
  try{
    const checked=new Set();
    for(;;){
      const room=[...rooms.values()].find(r=>!checked.has(r));
      if(!room)break;
      if(!await canLeave(room,true))return;
      checked.add(room);
    }
    // An update restart has already disclosed interruptions in settings.
    if(!options&&updates.snapshot().state==='downloading'){
      const parent=BrowserWindow.getFocusedWindow();
      const prompt={type:'warning',title:'OpenBear Desktop',message:'退出客户端？',
        detail:'退出会中断更新下载。要保留当前进度，请取消退出。',buttons:['取消','退出客户端'],defaultId:0,cancelId:0};
      const answer=await (parent?dialog.showMessageBox(parent,prompt):dialog.showMessageBox(prompt)).catch(()=>null);
      if(answer?.response!==1)return;
    }
    try{installOnExit=await updates.prepareQuit(!!options)}
    catch{await warn('未能准备更新安装，已保留当前版本。请重新检查更新，或再次退出。');return}
    all(r=>r.layout?.settle());
    closing=true;relaunch=options;
    all(r=>r.sites?.clear());
    app.quit();
  }finally{checking=false}
}
const leaving=new Set();
async function disconnect(origin,forget,clicked=false){
  const r=rooms.get(origin),row=itemFor(origin);
  if(!row||pairing||checking||closing||leaving.has(origin))return;
  if(forget&&origin===prefs.state.updateOrigin&&!updates.canChangeSource())return warn('请先完成当前更新，再移除更新来源。');
  if(forget&&origin===prefs.state.updateOrigin&&prefs.state.workspaces.length>1)return warn('请先在「关于与更新」为客户端选择另一个更新来源。');
  checking=true;
  try{
    const risk=r?interruption(r):'',direct=clicked&&!forget&&!risk;
    let erase=false;
    if(!direct){
      const data=forget?'默认保留此账号的本机资料。若选择清除，文字草稿和未发送附件都无法恢复。':
        '已保存的草稿和未发送附件将保留在本机，只有原账号重新登录后才能访问。';
      const options={message:forget?'解除本客户端与主控的关联？':'退出当前登录？',
        detail:`${row.name} · ${origin}\n\n${risk?'此操作会'+risk+'。':''}${data}仅存于内存的内容会丢失。节点和组网将继续运行。`,
        ...(forget?{checkboxLabel:'同时清除此账号在该主控的本机资料',checkboxChecked:false}:{}),
        buttons:['取消',forget?'解除绑定':'退出登录'],cancelId:0,defaultId:0};
      const parent=BrowserWindow.getFocusedWindow()||current();
      const answer=await (parent?dialog.showMessageBox(parent,options):dialog.showMessageBox(options));
      if(answer.response!==1)return;
      erase=forget&&answer.checkboxChecked;
    }
    if(r&&(!await canLeave(r,true)||!live(r))||rooms.get(origin)!==r||pairing)return;
    const state=prefs.state,base=partitionFor(origin),accounts=state.accounts;
    const ses=r?.session||session.fromPartition(accountPartition(accounts,origin));
    const workspaces=forget?state.workspaces.filter(row=>row.origin!==origin):state.workspaces;
    const next=[...rooms.values()].find(x=>x!==r&&live(x)&&!x.expired);
    const wasCurrent=active===r||!active;
    if(forget&&origin===state.updateOrigin&&!updates.canChangeSource())return;
    if(origin===state.updateOrigin&&!source)updates.disconnect();
    const syncProfiles={...state.syncProfiles},owner=accounts[base]?.last;
    if(erase&&owner)delete syncProfiles[owner];
    prefs.save({accounts:{...accounts,[base]:{...accounts[base],signedOut:true}},workspaces,
      ...(erase?{syncProfiles}:{}),...(forget&&owner&&owner===state.syncSource?{syncSource:''}:{}),
      ...(state.origin===origin?{origin:next?.origin||workspaces[0]?.origin||''}:{}),
      ...(forget&&state.updateOrigin===origin?{updateOrigin:''}:{}),
      ...(forget&&state.deviceOrigin===origin?{deviceOrigin:'',device:null}:{})});
    clearTimeout(retries.get(origin));retries.delete(origin);
    leaving.add(origin);attempts.delete(origin);pendingOpens.delete(origin);
    if(auth&&loginOrigin===origin)cancelAuth();
    if(r)release(r);
    if(forget&&workspaces.length===1&&next?.detached){
      next.detached=false;
      if(next.ready)primary=next;
    }
    if(next&&wasCurrent){
      const pending=loginOptions?.foreground===foreground;
      void activate(next.origin);
      // The automatic fallback is not a user choice that cancels a still
      // pending request to open a different workspace after approval.
      if(pending&&loginOptions)loginOptions.foreground=foreground;
    }
    publish();
    // A saved but unmounted profile may still have a live server session.
    let revoked=true;
    if(r||resumePartition(accounts,origin))try{
      await requestFor(ses,origin)('/api/auth/logout',{method:'POST',body:'{}'});
    }catch(e){revoked=e.status===401}
    await clearAccount(ses,erase);
    if(erase&&accounts[base]?.last)await eraseSites(electron,accounts[base].last);
    const message=revoked?'':'本地已退出，主控未确认注销，请在登录设备页核对。';
    if(!next&&wasCurrent&&!auth&&!active&&!rooms.size)signIn(message,false,false,forget?'':origin);
    else if(message)await warn(row.name+' · '+message);
  }catch{await warn('未能完成退出，请检查本地存储和登录设备。')}
  finally{leaving.delete(origin);checking=false;publish()}
}
const downloadsShortcut=()=>menus.downloadsShortcut(prefs.state.keys);
function sendTransfers(r){
  if(r.main&&!r.main.isDestroyed())r.main.webContents.send('obd:transfers',{count:r.downloads.count(),...r.downloads.progress()});
}
function sendControls(r){
  const data={downloadsShortcut:!!downloadsShortcut(),quit:prefs.state.closeMode==='quit',newChat:descriptor(prefs.state.keys.newChat)};
  const win=r?.main||(!r&&auth);
  if(!win||win.isDestroyed())return;
  if(!r)data.closeWindow=rooms.size>0;
  win.webContents.send('obd:controls',data);
  if(!r)return;
  win.webContents.send('obd:close-mode',data.quit);
  const list=prefs.state.workspaces;
  win.webContents.send('obd:workspaces',{name:r.name,legacy:!!r.legacy,detached:!!r.detached,unread:list.reduce((n,x)=>n+center.unread(x.origin),0),
    items:list.map(({origin,name,icon},id)=>{
      const host=rooms.get(origin);
      return {id,name,icon,current:origin===r.origin,unread:center.unread(origin),online:online(origin),
        detached:!!host?.detached,version:host?.status?.version||host?.backgroundVersion||''};
    })});
}
function sendConnection(r){
  const d=r.device;
  for(const win of [r.main,...r.children])if(win&&!win.isDestroyed()){
    win.webContents.send('obd:device',d?{serverId:d.serverId,name:d.name,enrolledAtMs:d.enrolledAtMs}:null);
    win.webContents.send('obd:notifications',prefs.state.notices);
  }
}
function setNotices(enabled){
  prefs.save({notices:enabled});
  if(!enabled)alerts.clear();
  all(sendConnection);center.refresh();publish();
  return enabled;
}
async function pair(conn){
  if(!live(conn)||pairing||checking||!conn.main||conn.deferred||conn.device||conn.expired)return;
  if(prefs.state.deviceOrigin&&prefs.state.deviceOrigin!==conn.origin)return warn('这台电脑已经关联到其他主控。');
  const main=conn.main;
  pairing=true;refreshMenu();
  try {
    const {response}=await dialog.showMessageBox(main,{type:'question',title:'OpenBear Desktop',message:'将这台电脑关联到主控？',
      detail:`${conn.origin}\n\n将核对已有节点。没有节点时会安装 OpenBear 系统服务，允许该主控管理整台电脑，包括文件、命令、浏览器和桌面。服务独立运行，退出或卸载客户端不会停止它。不会自动改变组网。`,
      buttons:['暂不关联','授权并关联'],defaultId:0,cancelId:0});
    if(response!==1||!live(conn))return;
    const binary=app.isPackaged?path.join(process.resourcesPath,'node',process.platform==='win32'?'openbear-node.exe':'openbear-node'):
      path.join(__dirname,'../../node/bin',`openbear-node-${process.platform==='win32'?'windows':process.platform}-${process.arch==='x64'?'amd64':process.arch}${process.platform==='win32'?'.exe':''}`);
    const result=await require('../pair/index.cjs').pair({origin:conn.origin,request:conn.request,binary,resources:app.isPackaged?process.resourcesPath:path.join(__dirname,'..'),parent:main});
    if(!live(conn))return;
    const {item}=await conn.request('/api/servers/'+encodeURIComponent(result.serverId));
    if(!live(conn))return;
    if(!item?.node?.enrolledAtMs || item.node.joinPending)throw new Error('请先在服务器页面确认这台电脑的节点归属，再重新关联。');
    conn.device={serverId:result.serverId,name:item.name,enrolledAtMs:item.node.enrolledAtMs};
    prefs.save({device:conn.device,deviceOrigin:conn.origin});sendConnection(conn);if(conn===source)updates.connect(conn);
    await dialog.showMessageBox(main,{message:'已关联到「'+item.name+'」',detail:result.reused?'已复用原节点，组网配置未变。':'已登记为标准节点，可在服务器页面查看连接状态。',buttons:['知道了']});
  } catch(e){if(live(conn))await warn(e.code==='feature_disabled'?'主控尚未开启主机功能。':e.message||'无法关联这台电脑')}
  finally {pairing=false;publish()}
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
  publish();
  if(name==='start'&&prefs.state.start!==value)throw Error();
}
function applySynced(r,group,values,fields){
  if(!values||!fields.every(k=>Object.hasOwn(values,k)))return '当前版本不支持该偏好。';
  if(group==='keys'){
    const error=hotkeys.replace(Object.fromEntries(fields.map(k=>[k,values[k]])));
    if(error)return '快捷键未同步，已保留本机组合。'+error;
  }else{
    if(fields.some(k=>k==='appearance'?!themes.has(values[k]):!validPreference(k,values[k])))return '当前版本不支持该偏好。';
    for(const key of fields)if(prefs.state[key]!==values[key])applySetting(r,key,values[key],true);
  }
}
function applySetting(r,name,value,remote=false){
  if(name==='sync')return r?.sync?r.sync.action(value):{error:'请先连接主控。'};
  if(name==='workspace')return workspaceAction(value,r);
  const main=r?.main,layout=r?.layout;
  if(name==='appearance'&&themes.has(value)){
    prefs.save({appearance:value});
    if(!remote)preferenceHub.changed();
    all(room=>workspaceEvent(room,'theme',value));
    publish();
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
    if(!error)preferenceHub.changed();
    return error?{error}:{message:name==='resetKeys'?'已恢复默认快捷键':'快捷键已更新'};
  }
  if(!validPreference(name,value))return {error:'设置值无效。'};
  if(name==='notices'){setNotices(value);return}
  if(name==='start'||name==='background'){setStartup(name,value);return}
  prefs.save({[name]:value});
  if(!remote&&name!=='display')preferenceHub.changed();
  if(name==='rememberMain'&&main&&value)layout.remember();
  if(name==='display'||name==='position')alerts.arrange();
  publish();
}
function sendClientUpdate(win,{state,pending,target,skipped,received,total,packageUpdate,canInstall,verifying,paused}){
  if(!win||win.isDestroyed()||owners.get(win)?.remotes.has(win))return;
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
  }catch{await warn('无法打开浏览器扩展目录，请检查本机存储权限和安装文件。')}
}
function online(origin){
  const r=rooms.get(origin);
  return live(r)&&!r.expired&&!r.failed&&!r.suspended&&!(!r.main&&r.feedOffline)&&!['offline','expired','restarting','retrying'].includes(r.status?.state);
}
function snapshot(room){
  return {current:room?.origin||'',source:prefs.state.updateOrigin,deviceOrigin:prefs.state.deviceOrigin,
    canChangeSource:updates.canChangeSource(),publicBytes:cache.publicBytes(),items:prefs.state.workspaces.map(row=>{
      const r=rooms.get(row.origin);
      return {...row,online:online(row.origin),expired:!!r?.expired,detached:!!r?.detached,unread:center.unread(row.origin),
        legacy:!!r?.legacy,version:r?.status?.version||r?.backgroundVersion||'',latest:r?.status?.latest||'',cacheBytes:cache.bytes(row.origin)};
    })};
}
async function workspaceAction(value,owner){
  const {origin,action}=value||{};
  if(closing||checking||leaving.has(origin))return {error:'操作尚未完成，请稍后再试。'};
  if(action==='add'){signIn('',false,false,'',owner);return}
  if(action==='cacheSizes'){void cache.measure();return}
  const row=itemFor(origin),r=rooms.get(origin);
  if(!row&&!(action==='clearCache'&&origin===''))return {error:'主控不存在。'};
  switch(action){
    case 'activate':await activate(origin);return;
    case 'logout':case 'remove':await disconnect(origin,action==='remove');return;
    case 'clearCache':await cache.clear(origin);return {message:'已清理普通缓存，草稿和未发送附件已保留。'};
    case 'edit':{
      let next;
      try{next=profile(origin,value,prefs.state.workspaces)}catch(e){return {error:e.message}}
      prefs.save({workspaces:prefs.state.workspaces.map(x=>x===row?next:x)});
      if(r){
        for(const win of [r.main,...r.children,...r.viewers])if(win&&!win.isDestroyed()){
          const title=win.getTitle();win.setTitle(next.name+' · '+(title.startsWith(r.name+' · ')?title.slice(r.name.length+3):title));
        }
        Object.assign(r,next);r.downloads.publish();
        if(next.keepAlive)resumeRoom(r);else scheduleBackground(r);
        center.refresh();
      }
      break;
    }
    case 'source':
      if(!updates.canChangeSource())return {error:'暂时不能切换更新来源，请先完成当前客户端更新。'};
      if(origin===prefs.state.updateOrigin)return;
      if(!source)updates.disconnect();
      prefs.save({updateOrigin:origin});sourceSelection++;syncSource();
      if(!r&&row.autoConnect)void restore(origin);
      if(source&&!source.main)void mount(source);
      break;
    case 'merge':case 'split':{
      if(prefs.state.workspaces.length<2)return;
      if(!live(r)||r.expired)return {error:'请先连接主控。'};
      r.detached=action==='split';
      if(r.detached&&primary===r){
        primary=null;
        const other=[...rooms.values()].find(x=>x!==r&&!x.detached&&!x.expired&&x.ready);
        if(other)selectRoom(other);
      }
      await activate(origin);break;
    }
    case 'pair':case 'version':{
      if(!r||r.expired){await activate(origin);return}
      if(!r.ready||r.suspended){resumeRoom(r);await mount(r)}
      if(!r.ready)return {error:'正在连接主控，请稍后再试。'};
      if(action==='pair')await pair(r);else r.settings.open('controller-version');
      break;
    }
    default:return {error:'操作不可用。'};
  }
  publish();return {};
}
const settingsFor=()=>[...rooms.values()].find(r=>r.settings.focused())?.settings||active?.settings||localSettings;
const about=()=>settingsFor().open(surface.rules('settings').updateSection);
let lastUpdateLabel='';
function refreshMenu(){
  if(!prefs||!localSettings||closing)return;
  const update=updates.snapshot(),r=active,settings=r?.settings||localSettings,origin=r?.origin||prefs.state.origin;
  const state={mac,downloads:r?.downloads.count()||0,downloadsShortcut:downloadsShortcut(),settingsShortcut:settings.shortcut(),
    version:updates.version,update,device:r?.device,deferred:!!r?.deferred,connected:!!r&&!r.expired,
    canPair:!prefs.state.deviceOrigin||prefs.state.deviceOrigin===origin,pairing,notices:prefs.state.notices,packaged:app.isPackaged,
    start:prefs.state.start,bound:!!origin,workspace:prefs.state.workspaces.length>1&&r?.name.replaceAll('&','&&')};
  const actions={show,downloads:()=>r?r.settings.openDownloads():show(),settings:()=>settings.open(),about,pair:()=>pair(r),extension:openExtension,
    logout:()=>{if(r===active)void disconnect(origin,false,true)},forget:()=>{if(r===active)void disconnect(origin,true)},quit:()=>app.quit(),
    notices:enabled=>{try{setNotices(enabled)}catch{refreshMenu();void warn('无法保存桌面通知设置。')}},
    start:enabled=>{try{setStartup('start',enabled)}catch{void warn('无法修改开机启动设置。');refreshMenu()}}};
  let total=0;
  const workspaces=prefs.state.workspaces.map(row=>{
    const count=center.unread(row.origin);total+=count;
    const detail=online(row.origin)?count?`${count} 条未读`:rooms.get(row.origin)?.detached?'独立窗口':'在线':rooms.get(row.origin)?.expired?'登录失效':'未连接';
    return {label:`${row.name.replaceAll('&','&&')}　${detail}`,type:'checkbox',checked:row.origin===origin,click:entry=>{
      // Native checkbox items toggle before invoking click, even on the current item.
      entry.checked=row.origin===(active?.origin||prefs.state.origin);
      void activate(row.origin);
    }};
  });
  workspaces.push({type:'separator'},{label:'添加主控…',click:()=>signIn()},
    {label:'管理主控…',click:()=>settings.open('workspaces')},
    {label:'通知中心'+(total?` · ${total}`:''),click:()=>center.show(origin)},{type:'separator'});
  const {menu,application}=menus.buildMenus({state,actions,workspaces});
  lastUpdateLabel=menus.updateLabel(update);desktopMenu=menu;
  tray?.setToolTip('OpenBear Desktop'+(total?` · ${total} 条未读`:'')+(hotkeys.warning?' · '+hotkeys.warning:''));
  tray?.setContextMenu(menu);Menu.setApplicationMenu(application);
}
async function handleLogin(e,action,address,options){
  if(!local(e)||closing)return {error:'请重新打开登录页'};
  if(action==='cancel'){login.cancel();loginOptions=null;return {}}
  if(!['start','resume','poll'].includes(action))return {error:'无法连接主控。'};
  // Keep a pending approval alive across an unrelated room's leave checks.
  if(checking&&!(action==='poll'&&leaving.size&&!leaving.has(loginOrigin)))
    return action==='poll'?{waiting:true}:{error:'正在检查退出，请稍后再试。'};
  if(action!=='poll'){
    try{
      const origin=controllerOrigin(address),previous=rooms.get(origin);
      clearTimeout(retries.get(origin));retries.delete(origin);
      if(leaving.has(origin)||attempts.has(origin))return {error:'该主控正在连接或退出，请稍后再试。'};
      const change=action==='start'&&options?.source===true&&origin!==prefs.state.updateOrigin;
      if(previous&&!previous.expired){
        if(change){
          const result=await workspaceAction({action:'source',origin});
          if(result?.error)return result;
        }
        cancelAuth();void activate(origin);return {connected:true};
      }
      const selection=change?sourceSelection:undefined;
      const row=profile(origin,options||itemFor(origin),prefs.state.workspaces);
      loginOrigin=origin;loginOptions={...row,sourceSelection:selection,foreground:++foreground};
    }catch(e){return {error:e.message}}
  }
  const attempt=action==='poll'?login.poll():login.start(loginOrigin,action==='start');
  const serial=login.serial,valid=()=>local(e)&&login.serial===serial&&!closing&&!leaving.has(loginOrigin);
  try{
    const result=await attempt;
    if(!valid())return {};
    if(result.connected){
      const requested=()=>loginOptions.foreground===foreground&&(resuming===auth||auth.isVisible()&&!auth.isMinimized())&&foreground;
      const hidden=()=>!requested();
      const locked=rooms.get(loginOrigin)?.expired;
      const origin=loginOrigin;
      void connect(result.connected,loginOptions,valid,requested,true).then(ok=>{
        if(!ok&&valid())signIn(locked?'未切换账号。请用原账号重新登录以恢复编辑。':'关联尚未核对，请重新连接。',false,hidden(),origin);
      }).catch(err=>{
        if(valid())signIn(err.status===401?'登录已失效，请重新登录。':'无法保存或载入客户端，请核对账号和本机存储后重试。',false,hidden(),origin);
      });
      return {connected:true};
    }
    if(auth===resuming)reveal(auth);
    return result;
  }catch(err){
    if(!valid())return {};
    login.cancel();if(auth===resuming)reveal(auth);return {error:err.message};
  }
}
function register(){
  function activeWorkspace(e){
    const r=controller(e),win=BrowserWindow.fromWebContents(e.sender);
    return r&&win.isFocused()&&!r.remotes.has(win)&&workspacePage(e.senderFrame.url,r.origin)?r:null;
  }
  ipcMain.handle('obd:create-window',(e,spec)=>{
    const r=activeWorkspace(e);
    return r?r.navigation.create(BrowserWindow.fromWebContents(e.sender),spec):false;
  });
  ipcMain.handle('obd:open-site',(e,request)=>{
    const r=activeWorkspace(e);
    return r&&owns(e,r.main)&&e.sender.isFocused()?r.sites.open(request):false;
  });
  ipcMain.handle('obd:site-icon-resource',(e,address,href)=>{
    const r=controller(e);
    return r&&owns(e,r.main)&&workspacePage(e.senderFrame.url,r.origin)?r.sites.resource(address,href):null;
  });
  ipcMain.handle('obd:forget-site',(e,id)=>{
    // A settings save may finish after focus has moved away from the main page.
    const r=controller(e);
    return r&&owns(e,r.main)&&workspacePage(e.senderFrame.url,r.origin)?r.sites.forget(id):false;
  });
  ipcMain.on('obd:save-hint',(e,request)=>activeWorkspace(e)?.downloads.prepareSave(e.sender,request));
  // A loaded HTML file alone does not prove the preload and login UI work.
  // The local form acknowledges initialization even on an offline launch.
  ipcMain.on('obd:login-ready',e=>{
    if(!healthy&&!closing&&local(e)){updates.healthy();healthy=true}
  });
  ipcMain.handle('login',handleLogin);
  ipcMain.on('window',(e,action)=>{
    const win=BrowserWindow.fromWebContents(e.sender),owner=owners.get(win),r=controller(e);
    if(!r&&!local(e)&&!(owner&&owns(e,win)&&(owner.expired||owner.viewers.has(win)&&e.senderFrame.url===viewerUrl)))return;
    if(action==='close')win.close();
    else if(action==='min')win.minimize();
    else if(action==='max'&&win!==auth)win.isMaximized()?win.unmaximize():win.maximize();
    else if(r&&win.isFocused()&&!r.remotes.has(win)){
      if(action==='client-update')r.settings.open(surface.rules('settings').updateSection);
      else if(action==='settings')r.settings.open();
      else if(action==='downloads')r.settings.openDownloads();
      else if(action==='menu'){focusRoom(r);desktopMenu.popup({window:win})}
    }
  });
  ipcMain.on('obd:workspace-action',(e,action,id)=>{
    const r=activeWorkspace(e);
    if(!r||!owns(e,r.main))return;
    if(action==='center')center.show(r.origin);
    if(action==='manage')r.settings.open('workspaces');
    if(action==='switch')desktopMenu.popup({window:r.main});
    if(action==='add')signIn('',false,false,'',r);
    if(action==='version')r.settings.open(surface.rules('settings').updateSection);
    const target=Number.isInteger(id)?prefs.state.workspaces[id]?.origin:r.origin;
    if(!target)return;
    if(action==='split'||action==='merge')void workspaceAction({action,origin:target});
    if(action==='activate'&&Number.isInteger(id))void activate(target);
  });
  ipcMain.on('obd:sync-preferences',(e,packet)=>{
    const r=controller(e);
    if(r&&owns(e,r.main))r.sync.packet(packet);
  });
  ipcMain.on('obd:settings-status',(e,data)=>{
    const r=controller(e);
    if(!r||!owns(e,r.main))return;
    const next=settingsStatus(data);if(!next)return;
    if(!r.status&&prefs.state.appearance)workspaceEvent(r,'theme',prefs.state.appearance);
    const changed=r.status?.state!==next.state||r.status?.version!==next.version||r.status?.latest!==next.latest;
    r.status={...next,theme:themes.has(data.theme)?data.theme:'auto'};
    if(next.state==='expired')expire(r);
    else if(changed)publish();else r.settings.publish();
  });
  ipcMain.on('obd:settings-open',(e,section,setting)=>activeWorkspace(e)?.settings.open(section,setting));
  ipcMain.on('obd:appearance',(e,value)=>{
    const r=activeWorkspace(e);if(!r||!owns(e,r.main)||!themes.has(value))return;
    try{applySetting(r,'appearance',value)}catch{void warn('无法保存外观设置。')}
  });
  ipcMain.on('theme',(e,dark)=>{
    const r=controller(e);if(!r||!owns(e,r.main))return;
    if(alerts.dark!==(dark===true)){
      alerts.dark=dark===true;all(x=>{x.settings.publish();x.downloads.publish();x.sites?.publish()});
    }
  });
  ipcMain.on('ready',e=>{
    const r=controller(e);if(!r)return;
    sendConnection(r);sendControls(r);sendTransfers(r);sendClientUpdate(BrowserWindow.fromWebContents(e.sender),updates.snapshot());
  });
  ipcMain.on('activity',(e,item)=>{
    const r=controller(e);if(r&&!r.suspended&&owns(e,r.main))center.activity(r.origin,item);
  });
  ipcMain.on('notice',(e,action)=>alerts.action(e.sender,action));
  ipcMain.handle('notifications',(e,enabled)=>activeWorkspace(e)&&typeof enabled==='boolean'?setNotices(enabled):null);
  ipcMain.handle('obd:html-preview',(e,name,content)=>{
    const r=activeWorkspace(e);
    return r?r.previews.open(BrowserWindow.fromWebContents(e.sender),name,content):false;
  });
  ipcMain.handle('directory',async e=>{
    const r=activeWorkspace(e);
    if(!r?.device)return null;
    const {filePaths,canceled}=await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender),{
      title:surface.rules('navigation').directoryTitle,properties:['openDirectory']});
    return !canceled&&controller(e)===r?filePaths[0]:null;
  });
}
function boot(){
  prefs=preferences(app);
  alerts=new Notices(electron,()=>{},prefs.state,()=>active?.main);
  alerts.dark=electron.nativeTheme.shouldUseDarkColors;
  electron.nativeTheme.on('updated',()=>{if(!active)alerts.dark=electron.nativeTheme.shouldUseDarkColors});
  hotkeys=shortcuts(globalShortcut,prefs,{
    toggle:()=>{if(current()?.isFocused())current().hide();else show()},settings:()=>settingsFor().open(),
    downloads:()=>active?.settings.openDownloads(),about,
  },()=>{sendControls();publish()});
  center=noticeCenter({electron,alerts,prefs,windowFor,changed:publish,active:()=>active?.origin,
    capability:(r,mode,offline)=>{
      if(!live(r))return;
      r.legacy=mode==='legacy';r.feedOffline=offline;
      if(r.legacy&&!r.main&&r.keepAlive)void mount(r);
      publish();
    },
    expired:origin=>expire(rooms.get(origin)),open:async(origin,item)=>{
      const r=rooms.get(origin);if(!live(r))return false;
      const request={account:r.chatId,item,selection:foreground+1};
      pendingOpens.set(origin,request);await activate(origin);
      if(pendingOpens.get(origin)===request)pendingOpens.delete(origin);
      return live(r)&&r.ready&&!r.expired&&request.selected===true&&(request.opened??true);
    }});
  cache=cacheManager({app,session,rooms,prefs,changed:publish});
  preferenceHub=preferenceSync({prefs,notify:publish,send:workspaceEvent,apply:applySynced,live});
  localSettings=createSettings(null);register();
  app.on('browser-window-focus',()=>{if(prefs.refreshStartup())publish()});
  const trayIcon=nativeImage.createFromPath(icon).resize({width:mac?17:20,height:mac?17:20});
  tray=new Tray(trayIcon);
  updates.subscribe(data=>{
    if(closing)return;
    if(surface.channelChanged(source?.surfaceId)&&source?.surfaceId)void surface.refresh(source.surfaceId,source.session,source.origin);
    if(menus.updateLabel(data)!==lastUpdateLabel)refreshMenu();
    all(r=>{for(const win of [r.main,...r.children])sendClientUpdate(win,data)});
    if(source&&data.state!=='offline')alerts.update(data,about);
  });
  if(!mac)tray.on('click',show);
  surface.onChange(()=>{
    if(!closing){hotkeys.sync();publish();all(r=>r.downloads.publish())}
  });
  hotkeys.sync();
  const list=prefs.state.workspaces,background=backgroundLaunch(app,prefs.state);
  const reconnect=x=>x.autoConnect&&resumePartition(prefs.state.accounts,x.origin);
  const first=list.find(x=>x.origin===prefs.state.origin&&reconnect(x))||list.find(reconnect);
  signIn('',!!first,background,first?.origin||prefs.state.origin);
  for(const row of list)if(row!==first&&reconnect(row)&&row.keepAlive)void restore(row.origin);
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
    for(const timer of retries.values())clearTimeout(timer);
    center?.close();hotkeys?.close();alerts?.clear();surface.close();
    for(const r of rooms.values()){clearTimeout(r.idle);r.downloads.detach();r.navigation?.clear()}
    if(installOnExit){
      try{installOnExit()}catch{dialog.showErrorBox('OpenBear Desktop','无法启动安装，请重新打开客户端检查更新。')}
    }else if(relaunch)app.relaunch(relaunch);
  });
  app.whenReady().then(boot);
}
