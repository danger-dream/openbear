'use strict';
const {createHash,randomUUID}=require('node:crypto');
const {auxiliaryLayout,showWindow,popupRegion}=require('./main-layout.cjs');
const {windowOptions,windowRule}=require('./frame.cjs');

const policy=["sandbox allow-scripts","default-src 'none'","script-src 'unsafe-inline'","style-src 'unsafe-inline'",
  'img-src data: blob:', 'font-src data:', 'media-src data: blob:', "connect-src 'none'", "frame-src 'none'",
  "object-src 'none'", "base-uri 'none'", "form-action 'none'"].join('; ');
const block=e=>e.preventDefault();

function htmlPreviews({BrowserWindow,session,screen},bind,prefs,main){
  const windows=new Map();
  async function open(opener,name,source){
    if(typeof source!=='string'||!source||source.length>16*1024*1024||typeof name!=='string'||name.length>512)return false;
    const {preview}=windowRule('html');
    const title=name.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'').trim()||preview.untitled;
    const key=preview.reuse==='titleAndContent'?createHash('sha256').update(title).update('\0').update(source).digest('hex'):randomUUID();
    const existing=windows.get(key);
    if(existing&&!existing.isDestroyed()){
      if(existing.isMinimized())existing.restore();
      showWindow(existing);existing.focus();return true;
    }
    // No controller session, file URL, preload or opener. CSP sandbox also gives the document an opaque origin.
    const isolated=session.fromPartition('obd-html-'+randomUUID(),{cache:false});
    const entry='https://preview.invalid/';
    isolated.setPermissionRequestHandler((_,__,allow)=>allow(false));
    isolated.setPermissionCheckHandler(()=>false);
    isolated.on('will-download',block);
    isolated.webRequest.onBeforeRequest((details,next)=>next({cancel:details.url!==entry&&!/^(data|blob):/.test(details.url)}));
    isolated.protocol.handle('https',req=>req.url===entry?new Response(source,{headers:{
      'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':policy,'Referrer-Policy':'no-referrer',
      'X-DNS-Prefetch-Control':'off','Cache-Control':'no-store',
    }}):new Response(null,{status:403}));
    const owner=main||(()=>opener);
    const {area:workArea}=popupRegion(screen,owner());
    const options={...windowOptions('html',workArea),title:title+preview.suffix,autoHideMenuBar:true,show:false,
      webPreferences:{session:isolated,sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,
        navigateOnDragDrop:false,webviewTag:false,disableDialogs:true}};
    const bindLayout=auxiliaryLayout('html',options,screen,prefs,'',owner);
    const win=new BrowserWindow(options);
    bindLayout(win);
    windows.set(key,win);
    const wc=win.webContents;
    wc.setWindowOpenHandler(()=>({action:'deny'}));
    for(const event of ['will-attach-webview','will-navigate','will-frame-navigate','will-redirect'])wc.on(event,block);
    win.on('page-title-updated',block);
    wc.on('will-prevent-unload',block);
    bind(win,wc);
    win.once('closed',()=>{
      windows.delete(key);
      isolated.protocol.unhandle('https');
      void isolated.clearData().catch(()=>{});
    });
    try{
      await wc.loadURL(entry);
      if(!win.isDestroyed())showWindow(win);
      return true;
    }catch{
      if(win.isDestroyed())return true;
      win.destroy();return false;
    }
  }
  function clear(){for(const win of windows.values())if(!win.isDestroyed())win.destroy()}
  return {open,clear};
}
module.exports={htmlPreviews};
