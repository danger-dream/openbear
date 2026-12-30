const {app,dialog,screen}=require('electron');
const {pathToFileURL}=require('node:url');
const surface=require('./surface.cjs');
const {windowOptions,bindFrame}=require('./frame.cjs');
const {bindInput}=require('./window-actions.cjs');
const {format}=require('./menus.cjs');
const {localPreferences}=require('./preferences.cjs');
const {auxiliaryLayout,showWindow,popupRegion}=require('./main-layout.cjs');
const {settingsHost,target:destination}=require('./settings-host.cjs');
const updateActions=['check','pause','resume','download','auto','dev','installer','rollback','restart','cancel'];

function settingsWindow({windowFor,main=()=>null,prefs,updates,hotkeys,apply,dark,interruption,controller,workspaces,sync,external,expired,sessionChanged,quitting,reconnect,checkEditor,logout}){
  let host,catalog,rules,documentFile;
  let window,ready=false,recording=false,section;
  function snapshot(){
    const active=controller();
    const displays=screen.getAllDisplays().map(({id,label,size},i)=>[String(id),format(rules.displayLabel.template,
      {index:i+1,name:label||rules.displayLabel.unnamed,width:size.width,height:size.height})]);
    return {...localPreferences(prefs.state,rules),targetedNotices:true,keys:prefs.state.keys,keyWarning:hotkeys.warning,
      controller:active.status,appearance:active.theme,displays,canStart:app.isPackaged,startHint:prefs.startHint,dark:dark(),
      update:updates.snapshot(),sync:sync?.(),workspaces:workspaces?.(),surface:{...surface.status(documentFile),frameChanged:active.frameChanged}};
  }
  function publish(){
    if(!ready||!window||window.isDestroyed())return;
    window.webContents.send('obd:settings-state',snapshot());
    host?.push();
  }
  function reveal(){
    if(!window||!ready||window.isDestroyed())return;
    if(window.isMinimized())window.restore();
    if(section)window.webContents.send('obd:settings-section',section);
    section=null;showWindow(window);window.focus();
  }
  async function update(win,name,value){
    const data=updates.snapshot();
    if(['auto','dev'].includes(name)&&(typeof value!=='boolean'||name==='dev'&&!data.canDev))return {error:'该设置不可用。'};
    if(name==='download'&&data.state==='runtime'){
      const stale={error:'安装包已变更，请重新检查更新。'};
      if(!data.packageId||!data.canInstall||value&&value!==data.packageId)return stale;
      const mb=(data.packageBytes/1048576).toFixed(1);
      const detail=['当前启动器无法直接使用新核心。确认后将获取完整安装包，退出客户端时安装。',
        data.changesTrust?'这是公开版安装包。安装后将无法再开启开发通道；要保留开发能力，请改用可信的开发安装包。':'',
        '恢复上个核心版本不能撤销完整安装。'].filter(Boolean).join('\n\n');
      const {response}=await dialog.showMessageBox(win,{type:'warning',title:'OpenBear Desktop',
        message:`下载 ${data.target} 完整安装包（${mb} MB）？`,detail,buttons:['取消','下载并在退出时安装'],cancelId:0,defaultId:0});
      if(response!==1||win.isDestroyed())return {};
      const next=updates.snapshot();
      if(next.packageId!==data.packageId||!next.canInstall||next.state!=='runtime'||next.pending)return stale;
      value=data.packageId;
    }
    if(name==='restart'||name==='rollback'){
      const restart=name==='restart';
      const version=restart?data.pending:data.previous;
      const stale={error:'版本状态已改变，请重试。'};
      if(!version||!restart&&data.pending||value!==undefined&&value!==version)return stale;
      // Rollback only stages the previous core for the next launch.
      const risk=restart&&interruption();
      if(risk){
        const {response}=await dialog.showMessageBox(win,{type:'warning',title:'OpenBear Desktop',
          message:`重启客户端，切换到 ${version}？`,detail:`重启会${risk}。请先保存未完成的工作。`,
          buttons:['取消','重启客户端'],cancelId:0,defaultId:0});
        if(response!==1||win.isDestroyed())return {};
        if(updates.snapshot().pending!==version)return stale;
      }
    }
    const result=await updates.action(name,value);
    return result.runtime?{}:{message:result.message};
  }
  function open(target,setting){
    if(!alive()){
      catalog=surface.rules('settings');rules=surface.rules('preferences');
      documentFile=surface.file('settings.html');
    }
    const request=destination(target,setting,false,catalog);
    if(request)section=request;
    if(window&&!window.isDestroyed())return reveal();
    const {area}=popupRegion(screen,main());
    const file=documentFile,url=pathToFileURL(file).href;
    const options=windowOptions('settings',area);
    const bindLayout=auxiliaryLayout('settings',options,screen,prefs,'',main);
    const win=window=windowFor(options,'settings-preload.cjs',{partition:'obd-settings',additionalArguments:['--obd-settings-url='+url]},true);
    bindLayout(win);
    const wc=win.webContents;
    bindFrame(win,false,true);bindInput(win,wc,api);
    // Keep privileged actions scoped to this local file's main frame, never the controller session.
    const local=e=>window===win&&!win.isDestroyed()&&e.sender===wc&&e.senderFrame===wc.mainFrame&&e.senderFrame.url===url;
    for(const event of ['will-navigate','will-redirect','will-frame-navigate'])wc.on(event,e=>e.preventDefault());
    host=settingsHost(win,api,{controller,external,expired,sessionChanged,logout,developmentKey:updates.developmentKey});
    wc.ipc.on('obd:panel-select',(e,route)=>{if(local(e))host.select(route)});
    wc.ipc.on('obd:panel-layout',(e,rect)=>{if(local(e))host.layout(rect)});
    wc.ipc.on('obd:panel-retry',e=>{if(local(e)){host.retry();reconnect()}});
    let approved=false,asking=false;
    win.on('close',e=>{
      const contents=host?.contents();
      if(approved||!contents||quitting())return;
      e.preventDefault();
      if(asking)return;
      asking=true;
      void checkEditor(win,contents).then(ok=>{
        if(ok&&!win.isDestroyed()){approved=true;win.close()}
      }).finally(()=>{asking=false});
    });
    wc.ipc.handle('obd:settings-read',e=>{
      if(!local(e))return null;
      const initialSection=section;section=null;
      return {...snapshot(),initialSection,catalog,preferences:rules};
    });
    wc.ipc.handle('obd:settings-change',async(e,name,value)=>{
      if(!local(e)||!win.isFocused())return null;
      let result;
      try{
        result=updateActions.includes(name)?await update(win,name,value):await apply(name,value);
      }catch{result={error:'未能保存设置，请检查本机权限。'}}
      return {state:snapshot(),...result};
    });
    let revealTimer;
    function painted(){
      if(ready||window!==win||win.isDestroyed())return;
      clearTimeout(revealTimer);ready=true;publish();reveal();
    }
    wc.ipc.on('obd:settings-window',(e,action)=>{
      if(!local(e))return;
      if(action==='painted')painted();
      else if(action==='close')win.close();
      else if(action==='min')win.minimize();
      else if(action==='max')win.isMaximized()?win.unmaximize():win.maximize();
    });
    function record(enabled){
      recording=enabled;
      if(!wc.isDestroyed())wc.setIgnoreMenuShortcuts(enabled);
      hotkeys.suspend(win,enabled);
    }
    wc.ipc.on('obd:recording',(e,active)=>{if(local(e))record(active===true&&win.isFocused())});
    win.on('blur',()=>record(false));
    const unsubscribe=updates.subscribe(publish);
    const events=['display-added','display-removed','display-metrics-changed'];
    for(const event of events)screen.on(event,publish);
    win.once('closed',()=>{
      clearTimeout(revealTimer);ready=false;window=null;host=null;unsubscribe();record(false);
      for(const event of events)screen.off(event,publish);
    });
    // Occluded windows may not receive animation frames until they are shown.
    wc.once('did-finish-load',()=>{if(!ready&&window===win)revealTimer=setTimeout(painted,1500)});
    void win.loadFile(file).catch(()=>{if(!win.isDestroyed())win.destroy()});
  }
  const alive=()=>!!window&&!window.isDestroyed();
  const api={open,publish,reset:()=>host?.reset(),hasFocus:wc=>host?.hasFocus(wc),
    destroy:()=>{if(alive())window.destroy()},contents:()=>host?.contents(),
    visible:()=>alive()&&window.isVisible(),focused:()=>alive()&&window.isFocused(),
    canLeave:async()=>{const wc=host?.contents();return !wc||await checkEditor(window,wc)},recording:win=>recording&&window===win,shortcut:()=>prefs.state.keys.settings};
  return api;
}
module.exports={settingsWindow};
