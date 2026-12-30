'use strict';
const {WebContentsView}=require('electron');
const path=require('node:path');
const {bindInput}=require('./window-actions.cjs');
const {formats}=require('./installer.cjs');
const surface=require('./surface.cjs');
const {themes}=require('./preferences.cjs');
const coreFiles=['core.asar','manifest.json','manifest.sig'];
const links=new Set(['idle','connecting','online','offline','retrying','restarting','expired']);
function target(section,setting,controllerOnly=false,rules=surface.rules('settings')){
  if(typeof section!=='string')return null;
  const {local,controller}=rules;
  const panel=controller.find(item=>item.id===section);
  if(!panel&&(controllerOnly||!local.some(item=>item.id===section)))return null;
  return {section,setting:panel?.indexed&&typeof setting==='string'?setting.slice(0,180):''};
}
function status(data){
  if(!links.has(data?.state))return null;
  const text=value=>typeof value==='string'?value.slice(0,80):'';
  return {state:data.state,retryAt:Number.isFinite(data.retryAt)?data.retryAt:0,
    version:text(data.version),latest:text(data.latest),updating:data.updating===true};
}

// The account view owns web credentials. It can never invoke the file window's settings IPC.
function settingsHost(win,settings,{controller,external,expired,sessionChanged,logout,developmentKey}){
  // The local settings document stays open across source/channel changes.
  // Recreating its controller view must not import a different set of keys or routes.
  const routes=surface.rules('settings'),keys=surface.text('settings-keys.js');
  const localContents=win.webContents;
  let view,conn,ready=false,timer,selected=null,serial=0,shown=0,hostState='idle',bounds;
  const send=(name,data)=>{if(!localContents.isDestroyed())localContents.send('obd:panel-'+name,data)};
  function reset(){
    clearTimeout(timer);ready=false;conn=null;shown=0;hostState='idle';
    const old=view;view=null;
    if(!old)return;
    if(!win.isDestroyed())win.contentView.removeChildView(old);
    if(!old.webContents.isDestroyed())old.webContents.close({waitForBeforeUnload:false});
    send('index',[]);
  }
  function place(){
    if(!view)return;
    // A route change within the same account reuses the live surface. Hiding
    // and reattaching it for every selection exposes the bare window for a frame.
    const active=!!(ready&&selected&&bounds&&(shown===serial||view.getVisible())&&controller().status?.state==='online');
    if(active){
      const [w,h]=win.getContentSize(),scale=localContents.getZoomFactor();
      const x=Math.round(bounds.x*scale),y=Math.round(bounds.y*scale);
      if(x<0||y<0||w<=x||h<=y)return view.setVisible(false);
      view.setBounds({x,y,width:w-x,height:h-y});
    }
    if(active!==view.getVisible()){
      view.setVisible(active);
      if(active)send('display',selected.section);
    }
  }
  function push(){
    const state=controller();
    if(conn&&conn!==state.connection)reset();
    if(!state.connection||!state.status)return;
    if(!view&&state.status.state==='online'&&hostState!=='error')create(state.connection);
    if(ready)view.webContents.send('obd:panel-route',{section:selected?.section||'',setting:selected?.setting||'',serial,
      online:state.status.state==='online',theme:state.theme,version:state.status,
      developmentDownloads:selected?.section==='client'&&state.updateSource!==false&&!!developmentKey?.()});
    place();
  }
  function select(data){
    selected=target(data?.section,data?.setting,true,routes);
    serial++;push();
  }
  function create(connection){
    conn=connection;
    const origin=conn.origin,url=origin+'/settings?desktop=1';
    const panel=view=new WebContentsView({webPreferences:{session:conn.session,sandbox:true,contextIsolation:true,
      nodeIntegration:false,webSecurity:true,preload:path.join(__dirname,'settings-controller-preload.cjs'),
      additionalArguments:['--obd-settings-origin='+origin]}});
    const wc=panel.webContents;
    panel.setVisible(false);win.contentView.addChildView(panel);
    const current=()=>panel===view&&controller().connection===connection&&!win.isDestroyed()&&!wc.isDestroyed();
    const trusted=e=>current()&&e.sender===wc&&e.senderFrame===wc.mainFrame&&e.senderFrame.url===url;
    function fail(){
      if(!current())return;
      reset();hostState='error';send('state',hostState);
    }
    wc.on('will-attach-webview',e=>e.preventDefault());
    function stop(e){
      e.preventDefault();
      if(current()&&e.isMainFrame!==false&&e.url?.split(/[?#]/)[0]===origin+'/login')expired();
    }
    for(const name of ['will-frame-navigate','will-navigate','will-redirect'])wc.on(name,stop);
    wc.setWindowOpenHandler(({url:raw,postBody})=>{
      if(!postBody&&current()&&win.isFocused()&&wc.getURL()===url){
        let link;try{link=new URL(raw)}catch{}
        if(link?.protocol==='https:'&&!link.username&&!link.password&&link.origin!==origin){
          if(link.hostname==='github.com'&&/^\/[\w.-]+\/[\w.-]+\/releases\/download\/client-v[\w.-]+\/(?:core\.asar|manifest\.(?:json|sig)|OBd-[\w.-]+)$/.test(link.pathname)&&!link.search&&!link.hash)wc.downloadURL(link.href);
          else if(!link.search&&!link.hash)void external(link.href);
        }
      }
      return {action:'deny'};
    });
    bindInput(win,wc,settings);
    wc.on('render-process-gone',fail);
    wc.ipc.on('obd:panel-ready',e=>{
      if(!trusted(e)||ready)return;
      void wc.executeJavaScriptInIsolatedWorld(1001,[{code:keys}]).catch(()=>{});
      clearTimeout(timer);ready=true;hostState='ready';send('state',hostState);push();
    });
    wc.ipc.on('obd:panel-rendered',(e,n)=>{
      if(!trusted(e)||n!==serial)return;
      shown=n;place();
    });
    wc.ipc.on('obd:panel-index',(e,items)=>{
      if(!trusted(e)||!Array.isArray(items))return;
      const index=[];
      for(const row of items.slice(0,1000)){
        if(!Array.isArray(row)||row.length!==3||!row.every(x=>typeof x==='string'))continue;
        index.push(row.map(x=>x.slice(0,180)));
      }
      send('index',index);
    });
    // New catalog entries grant navigation only. Privileged operations stay bound to their original roles.
    const activeKey=e=>trusted(e)&&controller().updateSource!==false&&selected?.section==='client'&&controller().status?.state==='online'&&developmentKey?.();
    const headers=key=>({'X-OpenBear-Development-Key':key});
    let catalog,lookup=0;
    wc.ipc.handle('obd:development-files',async e=>{
      const key=activeKey(e),page=serial;
      if(!key)return null;
      catalog=null;
      const request=++lookup;
      try{
        const result=await connection.request('/api/client/development',{headers:headers(key)});
        if(request!==lookup||page!==serial||activeKey(e)!==key)return null;
        if(result.error==='no_development_build')return {error:result.error};
        const {sha256,version,runtimeVersion,files}=result;
        if(typeof sha256!=='string'||!/^[a-f0-9]{64}$/.test(sha256)||!Array.isArray(files)||
          ![version,runtimeVersion].every(v=>typeof v==='string'&&v.length<=64&&/^\d+\.\d+\.\d+-dev\.[1-9]\d*$/.test(v)))return null;
        catalog={sha256,version,runtimeVersion,files:formats.filter(name=>files.includes(name))};
        return catalog;
      }catch(error){return {error:error.status===404?'unsupported':'unavailable'}}
    });
    wc.ipc.handle('obd:development-download',(e,sha,name)=>{
      const key=activeKey(e);
      if(!key||shown!==serial||!panel.getVisible()||!win.isFocused()||!wc.isFocused()||!catalog||catalog.sha256!==sha||
        !(coreFiles.includes(name)||catalog.files.includes(name)))return false;
      // Only a name from the checked catalog crosses the bridge, never a URL or a local path.
      const filename=coreFiles.includes(name)?name:`OBd-${catalog.runtimeVersion}-${name}`;
      return settings.downloadDevelopment(wc,`${origin}/api/client/development/${sha}/${name}`,headers(key),filename,
        ()=>current()&&controller().updateSource!==false&&developmentKey()===key);
    });
    wc.ipc.on('obd:panel-toggle',e=>{if(trusted(e)&&win.isFocused()&&panel.getVisible())send('toggle')});
    wc.ipc.on('obd:panel-logout',(e,clicked)=>{
      if(trusted(e)&&selected?.section==='sessions'&&shown===serial&&panel.getVisible()&&win.isFocused()&&wc.isFocused())logout(clicked===true);
    });
    wc.ipc.on('obd:panel-return',e=>{if(trusted(e))settings.open(routes.updateSection)});
    wc.ipc.on('obd:panel-expired',e=>{if(trusted(e))expired()});
    wc.ipc.on('obd:panel-changed',(e,kind)=>{if(trusted(e))sessionChanged(kind)});
    hostState='loading';send('state',hostState);
    timer=setTimeout(fail,25000);
    void wc.loadURL(url).catch(fail);
  }
  function retry(){if(!view){hostState='idle';push()}}
  function layout(rect){
    bounds=rect&&Number.isFinite(rect.x)&&Number.isFinite(rect.y)?rect:null;
    place();
  }
  win.on('resize',place);
  win.once('closed',reset);
  return {push,select,layout,retry,reset,contents:()=>view?.webContents,
    hasFocus:wc=>wc===view?.webContents&&shown===serial&&!!selected&&!!bounds&&win.isFocused()&&wc.isFocused()};
}
module.exports={settingsHost,target,status,themes};
