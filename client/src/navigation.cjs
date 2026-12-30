const {randomUUID}=require('node:crypto');
const {showWindow}=require('./main-layout.cjs');

// Only authenticated SPA entry points may receive the controller preload. In
// particular, sharing a host with the controller does not make a file a page.
const surface=require('./surface.cjs');
const routing=()=>surface.rules('navigation');
function appRoute(path){
  return /^\/[a-zA-Z0-9_-]*$/.test(path)&&!/^\/(api|assets|files|media|uploads|login|share|inner-app-share|guest)$/i.test(path)&&routing().routes.includes(path);
}
const files=[
  /^\/api\/conversations\/[^/]+\/(?:artifacts\/[^/]+\/content|resources\/[^/]+\/(?:content|thumbnail)|(?:operations|work-items)\/[^/]+\/file\/content)$/,
  /^\/api\/kb-notes\/(?:assets\/[^/]+(?:\/.*)?|items\/[^/]+\/export)$/,
  /^\/api\/servers\/[^/]+\/files\/download$/,
  /^\/(?:files|uploads|media)\//,
];
const privateKeys=new Set(['token','accesstoken','refreshtoken','idtoken','auth','authorization',
  'session','sessionid','password','secret','apikey','sig','signature','xamzsignature']);
const deny=()=>({action:'deny'});
const block=event=>event.preventDefault();
function webUrl(raw){
  try {
    const u=new URL(raw);
    if(['http:','https:'].includes(u.protocol)&&!u.username&&!u.password)return u;
  } catch {}
  return null;
}
function workspacePage(raw,origin){
  const url=webUrl(raw);
  return !!url&&url.origin===origin&&appRoute(url.pathname);
}
function publicLink(u){
  if(u.pathname==='/inner-app-share')return false;
  for(const params of [u.searchParams,new URLSearchParams(u.hash.slice(1))]){
    for(const [key,value] of params){
      const name=key.split('?').pop().toLowerCase();
      if(name.startsWith('_ob_')||privateKeys.has(name.replace(/[-_]/g,''))||/[?&#]_ob_(?:ctx|instance)=/i.test(value))return false;
    }
  }
  return true;
}
function desktopKey(u){
  const q=u.searchParams;
  if(u.pathname==='/servers'&&q.has('desktop'))return JSON.stringify([q.get('desktop'),q.get('protocol')||'native',q.get('_ob_instance')]);
  return null;
}
function show(win){
  if(win.isMinimized())win.restore();
  showWindow(win);win.focus();
}

function createNavigation({electron,origin,openPage,openViewer,external,isActive,returnToMain,isQuitting=()=>false}){
  const children=new Map();
  let main;
  const active=()=>main&&!main.isDestroyed()&&isActive();
  const owns=win=>active()&&!win.isDestroyed()&&(win===main||children.has(win));
  const page=u=>!!u&&u.origin===origin&&appRoute(u.pathname);

  function clear(){
    main=null;
    for(const win of children.keys())if(!win.isDestroyed())win.destroy();
    children.clear();
  }

  function viewer(win,guest){
    // A share uses a fragment token, not the owner's cookies or local storage.
    const session=guest?electron.session.fromPartition('obd-guest-'+randomUUID()):main.webContents.session;
    if(guest){
      session.setPermissionRequestHandler((_,__,allow)=>allow(false));
      session.setPermissionCheckHandler(()=>false);
    }
    // Let Chromium honor Content-Disposition (including downloads) with the
    // authenticated session. Unlike downloadURL, navigation can veto redirects.
    // Inline attachments have no bridge, opener or script execution.
    const view=new electron.WebContentsView({webPreferences:{session,javascript:guest,
      sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true}});
    const wc=view.webContents;
    win.emit('obd:viewer',wc);
    wc.setWindowOpenHandler(deny);
    wc.on('will-attach-webview',block);
    wc.on('will-navigate',block);
    wc.on('will-redirect',block);
    const bar=routing().viewer.bar;
    const resize=()=>{
      const [width,height]=win.getContentSize();
      view.setBounds({x:0,y:bar,width,height:Math.max(0,height-bar)});
    };
    win.contentView.addChildView(view);
    win.on('resize',resize);resize();
    win.once('closed',()=>{
      win.off('resize',resize);
      if(!wc.isDestroyed())wc.close({waitForBeforeUnload:false});
      if(guest)void session.clearData().catch(()=>{});
    });
    return wc;
  }

  function create(opener,spec){
    if(!owns(opener)||!opener.isFocused()||typeof spec?.route!=='string'||spec.route.length>4096||
       !/^\/(?![\/\\])/.test(spec.route)||typeof spec.id!=='string'||!/^[-a-zA-Z0-9_]{1,80}$/.test(spec.id))return false;
    let url;
    try{url=new URL(spec.route,origin)}catch{return false}
    if(!page(url)||url.username||url.password||url.searchParams.has('desktop')||!publicLink(url))return false;
    const innerApp=url.pathname==='/'&&url.searchParams.get('page')==='inner-app'?url.searchParams.get('appId'):null;
    if(innerApp!=null&&(spec.id!=='inner-'+innerApp||!/^[-a-zA-Z0-9_]{1,70}$/.test(innerApp)))return false;
    const options={};
    for(const field of ['width','height','minWidth','minHeight','x','y']){
      if(spec[field]===undefined)continue;
      const v=spec[field];
      if(!Number.isSafeInteger(v)||Math.abs(v)>65536||field.length>1&&v<1)return false;
      options[field]=v;
    }
    if(typeof spec.title==='string')options.title=spec.title.replace(/[\u0000-\u001f\u007f]/g,'').slice(0,160);
    if(typeof spec.resizable==='boolean')options.resizable=spec.resizable;
    return open(opener,url,'page',{id:spec.id,reuse:spec.reuse!==false,remember:spec.remember!==false,innerApp,options});
  }

  function open(opener,u,kind,spec){
    const key=desktopKey(u),mode=spec?(spec.reuse?'id':'never'):routing().reuse[kind];
    for(const [win,entry] of children){
      if(win.isDestroyed()||entry.kind!==kind||mode==='never'||entry.id!==spec?.id||entry.innerApp!==spec?.innerApp)continue;
      const same=mode==='id'||(mode==='session'?entry.key===key:(entry.wc.getURL()||entry.href)===u.href);
      if(same){
        if(spec?.innerApp){
          entry.target=u.hash;
          if(entry.ready)entry.wc.send('obd:inner-target',entry.target);
        }
        if(entry.ready)show(win);
        return true;
      }
    }
    const appPage=kind==='page'||kind==='desktop';
    if(!appPage&&!openViewer)return false;
    const win=appPage?openPage(u.href,kind,spec):openViewer(kind);
    const wc=appPage?win.webContents:viewer(win,kind==='guest');
    const entry={kind,key,wc,href:u.href,ready:false,id:spec?.id,innerApp:spec?.innerApp};
    children.set(win,entry);
    win.once('closed',()=>{
      children.delete(win);
      if(routing().returnToOpener.includes(kind)&&entry.ready&&active()){
        const target=opener.isDestroyed()?main:opener;
        if(target===main&&returnToMain)returnToMain();else show(target);
      }
    });
    if(appPage)guard(win,key);
    return wc.loadURL(u.href).then(()=>{
      if(win.isDestroyed())return false;
      if(!owns(win)){win.destroy();return false}
      entry.ready=true;
      if(entry.target!==undefined)wc.send('obd:inner-target',entry.target);
      show(win);return true;
    },()=>{
      // Attachment responses and cancelled redirects abort the hidden window.
      if(!win.isDestroyed())win.destroy();
      return false;
    });
  }

  function route(win,u,clicked=false){
    if(!u||!owns(win)||!page(webUrl(win.webContents.getURL())))return;
    if(u.origin!==origin){
      if(publicLink(u))void external(u.href,clicked);
    } else if(page(u))open(win,u,desktopKey(u)?'desktop':'page');
    else if(files.some(pattern=>pattern.test(u.pathname)))open(win,u,'file');
    else if(u.pathname==='/inner-app-share')open(win,u,'guest');
  }

  function guard(win,key){
    const wc=win.webContents;
    if(!key)wc.ipc.on('obd:external-click',(e,raw)=>{
      if(!owns(win)||e.sender!==wc||e.senderFrame!==wc.mainFrame||e.senderFrame.url!==wc.getURL()||!win.isFocused()||!wc.isFocused())return;
      const u=webUrl(raw);
      if(u?.protocol==='https:'&&u.origin!==origin)route(win,u,true);
    });
    wc.setWindowOpenHandler(({url,postBody})=>{
      // Never inherit renderer-supplied window options or window.opener.
      if(!postBody)route(win,webUrl(url));
      return deny();
    });
    const stays=u=>page(u)&&desktopKey(u)===key;
    function navigate(event,redirect){
      const u=webUrl(event.url);
      const login=u&&u.origin===origin&&u.pathname==='/login';
      if(owns(win)&&(stays(u)||(login&&win===main)))return;
      event.preventDefault();
      if(!owns(win)||!u||event.isMainFrame===false)return;
      if(login||(key&&u.origin===origin&&u.pathname==='/servers'&&!desktopKey(u))){
        // DesktopPage calls close(), then replace('/servers') as a fallback.
        // Neither should replace the opener or leave a second server list.
        setImmediate(()=>{if(!win.isDestroyed())win.close()});
      } else if(!redirect)route(win,u);
    }
    wc.on('will-navigate',event=>navigate(event,false));
    wc.on('will-redirect',event=>navigate(event,true));
  }

  function attach(win){
    main=win;
    guard(win,null);
    // Let Electron finish its normal unload sequence on an approved app quit.
    win.once('closed',()=>{if(!isQuitting())clear()});
  }
  return {attach,clear,create};
}
module.exports={createNavigation,workspacePage,webUrl,publicLink};
