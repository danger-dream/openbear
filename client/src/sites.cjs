'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const {popupBounds,popupRegion}=require('./main-layout.cjs');
const {windowOptions}=require('./frame.cjs');
const surface=require('./surface.cjs');
const {webUrl,publicLink}=require('./navigation.cjs');

const validId=id=>typeof id==='string'&&/^site-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);
const digest=value=>createHash('sha256').update(value).digest('hex');
const block=event=>event.preventDefault();
const root=(app,account)=>path.join(app.getPath('userData'),'Sites',digest(account));
const record=dir=>path.join(dir,'address.json');
const clearing=new Map();
const loginParts=new Set(['login','logout','signin','signout','oauth','oauth2','oidc','sso','saml','samlrequest','samlresponse',
  'auth','authorize','authorization','authentication','code','authcode','state','nonce','ticket','session','sessionid',
  'password','secret','signature','apikey']);

// Save one resumable address, never a navigation list. Check both when saving
// and when reading; a login redirect may also use a fragment or a hash route.
function resumeAddress(entry,raw){
  if(typeof raw!=='string'||raw.length>8192)return;
  const url=webUrl(raw);
  if(!url||url.origin!==entry.origin||!publicLink(url))return;
  let route;
  try{route=decodeURIComponent(url.pathname+url.search+url.hash).toLowerCase()}catch{return}
  const parts=route.replace(/(log|sign)[-_](in|out)/g,'$1$2').split(/[^a-z0-9]+/);
  if(parts.some(key=>loginParts.has(key)||key.endsWith('token')||key.endsWith('callback')))return;
  return url.href;
}

function read(dir){
  try{return JSON.parse(fs.readFileSync(record(dir),'utf8'))}catch{return null}
}
function save(dir,entry,address){
  fs.writeFileSync(record(dir),JSON.stringify({entry,address}),{mode:0o600});
}
function isolated(session,dir){
  const ses=dir?session.fromPath(dir,{cache:false}):session.fromPartition('obd-site-'+randomUUID(),{cache:false});
  ses.setPermissionRequestHandler((_,__,allow)=>allow(false));
  ses.setPermissionCheckHandler(()=>false);
  ses.setDevicePermissionHandler(()=>false);
  ses.off('will-download',block).on('will-download',block);
  return ses;
}
// Invalidate the address synchronously, then let Chromium erase its own data.
// A quick re-open must not race the previous session's cookie/storage removal.
function reset(session,dir){
  if(clearing.has(dir))return clearing.get(dir);
  if(!fs.existsSync(dir))return;
  fs.rmSync(record(dir),{force:true});
  const ses=isolated(session,dir);
  const pending=Promise.all([ses.clearData(),ses.clearAuthCache()]).then(()=>ses.cookies.flushStore())
    .finally(()=>clearing.delete(dir));
  clearing.set(dir,pending);
  return pending;
}
async function eraseSites({app,session},account){
  const base=root(app,account);
  if(!fs.existsSync(base))return;
  for(const file of fs.readdirSync(base,{withFileTypes:true})){
    if(file.isDirectory()&&validId(file.name))await reset(session,path.join(base,file.name));
  }
}

// Only the isolated preload receives the bounded document. Never use the
// controller session or a signed-in site's persistent partition for icons.
async function iconResource(ses,address,href){
  const page=webUrl(address),image=href!==undefined;
  if(!page||page.search||page.hash||!/(?:\/|\.html?)$/i.test(page.pathname))return null;
  const url=image?webUrl(href):page;
  if(!url||url.origin!==page.origin||url.href.length>4096||!publicLink(url))return null;
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),3000);
  try{
    const res=await ses.fetch(url.href,{credentials:'omit',redirect:'error',cache:'no-store',signal:controller.signal});
    const type=res.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if(!res.ok||!res.body||res.redirected)return null;
    if(image?!/^image\/(?:png|jpeg|webp|gif|svg\+xml|x-icon|vnd\.microsoft\.icon)$/.test(type):type!=='text/html')return null;
    const bytes=Buffer.alloc(image?256*1024:64*1024);
    let size=0;
    for await(const part of res.body){
      if(image&&size+part.length>bytes.length)return null;
      const start=size;
      size+=Buffer.from(part).copy(bytes,size);
      if(!image&&(size===bytes.length||bytes.includes('</head>',Math.max(0,start-7))))break;
    }
    return image?`data:${type};base64,${bytes.toString('base64',0,size)}`:bytes.toString('utf8',0,size);
  }catch{return null}finally{clearTimeout(timer);controller.abort()}
}

const mac=process.platform==='darwin';
const bar=44;
const overlay=dark=>({color:dark?'#131415':'#f8f8f7',symbolColor:dark?'#e8e8e5':'#252623',height:bar-1});
function siteShortcut(key){
  if(key.type!=='keyDown'||key.isComposing)return;
  if(key.alt&&!key.control&&!key.meta&&!key.shift)return {ArrowLeft:'back',ArrowRight:'forward'}[key.code];
  if(key.alt)return;
  if(key.code==='F5')return key.control||key.shift||key.meta?'force':'reload';
  if(key.code==='KeyR'&&(mac?key.meta&&!key.control:key.control&&!key.meta))return key.shift?'force':'reload';
}
function toolbar({win,view,entry,external,clipboard,dark,bind}){
  const chrome=win.webContents,wc=view.webContents,history=wc.navigationHistory;
  let ready=false,failed='',theme,brand={};
  const alive=()=>!win.isDestroyed()&&!wc.isDestroyed();
  const current=()=>webUrl(failed||wc.getURL());
  const share=()=>{
    const url=current();
    if(!url||failed)return;
    return resumeAddress(url,url.href)||(url.origin===entry.origin&&resumeAddress(entry,entry.href));
  };
  function render(copied=false){
    if(!ready||!alive())return;
    const {protocol,host}=current()||entry;
    const url=share();
    if(!mac&&theme!==dark())win.setTitleBarOverlay(overlay(theme=dark()));
    chrome.send('obd:render',{...brand,protocol,host,dark:dark(),copied,failed:!!failed,share:!!url,start:!!url&&url!==wc.getURL(),
      back:history.canGoBack(),forward:history.canGoForward(),busy:wc.isLoadingMainFrame()});
  }
  function error(url){
    if(!alive())return;
    failed=webUrl(url)?.href||entry.href;
    view.setVisible(false);render();
  }
  function load(url){
    return wc.loadURL(url).catch(e=>{if(e.code!=='ERR_ABORTED')error(url)});
  }
  function action(id){
    if(!alive())return;
    const url=share();
    if(id==='copy'&&url){clipboard.writeText(url);render(true);return}
    if(id==='external'&&url){void external(win,url,true).catch(()=>{});return}
    if(id==='back'&&history.canGoBack())history.goBack();
    else if(id==='forward'&&history.canGoForward())history.goForward();
    else if(id==='home')void load(entry.href);
    else if(id==='stop')wc.stop();
    else if(id==='force'||id==='reload'||id==='retry'){
      if(failed)void load(failed);
      else if(id==='force')wc.reloadIgnoringCache();
      else wc.reload();
    }
    if(view.getVisible())wc.focus();
  }
  function resize(){
    const [width,height]=win.getContentSize();
    view.setBounds({x:0,y:bar,width,height:Math.max(0,height-bar)});
  }
  win.contentView.addChildView(view);
  win.on('resize',resize);resize();
  chrome.setWindowOpenHandler(()=>({action:'deny'}));
  for(const name of ['will-attach-webview','will-navigate','will-redirect'])chrome.on(name,block);
  chrome.ipc.on('obd:site-action',(e,id)=>{
    if(alive()&&win.isFocused()&&e.senderFrame===chrome.mainFrame)action(id==='reload'&&wc.isLoadingMainFrame()?'stop':id);
  });
  chrome.on('did-finish-load',()=>{ready=true;render()});
  wc.on('did-fail-load',(_,code,_reason,url,top)=>{if(top&&code!==-3)error(url)});
  wc.on('did-navigate',()=>{if(alive()){failed='';view.setVisible(true);render()}});
  for(const event of ['did-start-loading','did-stop-loading','did-navigate-in-page'])wc.on(event,()=>render());
  for(const target of [chrome,wc]){
    bind(win,target);
    target.on('before-input-event',(event,key)=>{
      const command=siteShortcut(key);
      if(!command||event.defaultPrevented)return;
      event.preventDefault();if(!key.isAutoRepeat)action(command);
    });
  }
  return {load,render,identify({label,icon}){
    const name=typeof label==='string'&&label.trim()?label.trim().slice(0,255):entry.hostname;
    const manual=['globe','feather','shield','compass'].includes(icon);
    brand={label:name,icon:manual?icon:'globe',auto:!manual,png:manual?null:brand.png};render();
  },image(png){if(brand.auto){brand.png=png;render()}}};
}

function siteWindows({app,BrowserWindow,WebContentsView,screen,session,clipboard},{main,account,bind,reveal,external,dark}){
  const windows=new Map(),base=root(app,account);
  function clear(){for(const {win} of windows.values())if(!win.isDestroyed())win.destroy()}
  main.once('closed',clear);
  main.webContents.ipc.on('obd:site-image',(event,id,url,png)=>{
    const item=windows.get(id);
    if(item&&item.href===url&&event.senderFrame===main.webContents.mainFrame&&typeof png==='string'&&
       png.length<16384&&/^data:image\/png;base64,[a-z0-9+/]+=*$/i.test(png))item.header.image(png);
  });
  main.on('hide',()=>{
    for(const {win,keep} of windows.values())if(!win.isDestroyed())keep?win.hide():win.destroy();
  });
  async function forget(id){
    if(!validId(id))return false;
    windows.get(id)?.win.destroy();
    try{await reset(session,path.join(base,id));return true}catch{throw Error('未能清除站点资料')}
  }
  async function open(spec){
    const {id,url,keep}=spec||{};
    if(!validId(id)||typeof keep!=='boolean'||typeof url!=='string'||url.length>8192)return false;
    const entry=webUrl(url);
    if(!entry)return false;
    const old=windows.get(id);
    if(old&&keep&&old.keep&&old.href===entry.href){old.header.identify(spec);reveal(old.win);return true}
    old?.win.destroy();
    let win;
    try{
      const dir=path.join(base,id),key=digest(entry.href),previous=read(dir);
      const same=keep&&previous?.entry===key;
      const pending=!same&&(keep||previous)?reset(session,dir):clearing.get(dir);
      let address=same&&resumeAddress(entry,previous.address)||entry.href;
      if(keep)fs.mkdirSync(dir,{recursive:true,mode:0o700});
      const ses=isolated(session,keep?dir:null);
      const region=popupRegion(screen,main);
      // The toolbar is a trusted local document. The remote page never receives a preload.
      const size=windowOptions('html',region.area),minWidth=Math.min(region.display.workArea.width,mac?550:610);
      win=new BrowserWindow({...popupBounds(region,{...size,width:Math.max(minWidth,size.width)}),minWidth,minHeight:220,
        title:entry.origin,titleBarStyle:'hidden',...mac?{trafficLightPosition:{x:12,y:14}}:{titleBarOverlay:overlay(dark())},
        show:false,autoHideMenuBar:true,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,
          preload:path.join(__dirname,'local-preload.cjs')}});
      const view=new WebContentsView({webPreferences:{session:ses,sandbox:true,contextIsolation:true,
        nodeIntegration:false,webSecurity:true,webviewTag:false,navigateOnDragDrop:false,disableDialogs:true}});
      const wc=view.webContents;
      const header=toolbar({win,view,entry,external,clipboard,dark,bind});
      header.identify(spec);
      windows.set(id,{win,href:entry.href,keep,header});
      win.once('closed',()=>{
        if(windows.get(id)?.win===win)windows.delete(id);
        if(!wc.isDestroyed())wc.close({waitForBeforeUnload:false});
        if(!keep)void ses.clearData().catch(()=>{});
      });
      if(keep)win.on('close',event=>{event.preventDefault();win.hide()});
      win.on('page-title-updated',block);
      wc.on('will-prevent-unload',block);
      wc.on('will-attach-webview',block);
      wc.setWindowOpenHandler(()=>({action:'deny'}));
      for(const name of ['will-frame-navigate','will-redirect'])wc.on(name,event=>{if(!webUrl(event.url))event.preventDefault()});
      wc.on('render-process-gone',()=>{if(!win.isDestroyed())win.destroy()});
      function visit(raw){
        if(win.isDestroyed())return;
        const next=webUrl(raw);
        // Some internal pages (e.g. about:blank) commit without a cancellable
        // navigation event. Never retain such a page as a site window.
        if(!next)return setImmediate(()=>{if(!win.isDestroyed()&&!webUrl(wc.getURL()))win.destroy()});
        win.setTitle(next.origin);
        if(!keep||address===next.href||!resumeAddress(entry,raw))return;
        try{save(dir,key,next.href);address=next.href}catch{}
      }
      wc.on('did-navigate',(_,raw)=>visit(raw));
      wc.on('did-navigate-in-page',(_,raw,top)=>{if(top)visit(raw)});
      await Promise.all([win.loadFile(surface.file('site.html')),pending]);
      if(win.isDestroyed())return false;
      if(keep&&(!same||address===entry.href))save(dir,key,null);
      reveal(win);
      await header.load(address);
      return !win.isDestroyed();
    }catch{
      if(win&&!win.isDestroyed())win.destroy();
      return false;
    }
  }
  let icons;
  function resource(address,href){
    icons??=isolated(session,null);
    return iconResource(icons,address,href);
  }
  return {open,forget,clear,resource,publish(){for(const item of windows.values())item.header.render()}};
}
module.exports={siteWindows,eraseSites};
