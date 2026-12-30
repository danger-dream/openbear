const {contextBridge,ipcRenderer}=require('electron');
const origin=process.argv.find(s=>s.startsWith('--obd-origin='))?.slice('--obd-origin='.length);
const viewer=process.argv.includes('--obd-viewer') && location.protocol==='file:';
if (process.isMainFrame && (viewer || (origin === location.origin && /^https?:$/.test(location.protocol)))) {
  const child=process.argv.includes('--obd-child');
  const desktop=process.argv.includes('--obd-desktop');
  const inner=child&&process.argv.includes('--obd-inner-app');
  let device=null,notices,newChat,clientUpdate=null,mayHaveDraft=false,siteClick,legacyRecovery=false;
  let closeTerminals;
  if(!viewer&&!desktop&&!child){
    // webRequest completes at HTTP 101, not when the shell exits. Follow the
    // actual sockets from construction through close, including older pages.
    // Neither the activity callback nor the socket set is exposed on window.
    closeTerminals=contextBridge.executeInMainWorld({args:[busy=>ipcRenderer.send('obd:terminals',busy)],func:report=>{
      const sockets=new Set(),owner=location.origin.replace(/^http/,'ws');
      const readUrl=Object.getOwnPropertyDescriptor(WebSocket.prototype,'url').get;
      const close=WebSocket.prototype.close;
      window.WebSocket=new Proxy(WebSocket,{construct(target,args,type){
        const socket=Reflect.construct(target,args,type),url=new URL(readUrl.call(socket));
        if(url.origin===owner&&/^\/api\/servers\/[^/]+\/terminal$/.test(url.pathname)){
          sockets.add(socket);
          if(sockets.size===1)report(true);
          socket.addEventListener('close',()=>{
            if(sockets.delete(socket)&&!sockets.size)report(false);
          },{once:true});
        }
        return socket;
      }});
      return ()=>{for(const socket of sockets)close.call(socket);sockets.clear()};
    }});
    // Transient activation outlives a click. Only allow one site window during
    // dispatch of the trusted click itself, including keyboard activation.
    window.addEventListener('click',event=>{siteClick=event.isTrusted&&event.button===0?event:null},true);
  }
  if(!viewer&&!desktop){
    // Keep the original document (including its beforeunload guards) mounted
    // behind a modal, not a replacement login document. Only a verified IPC
    // from the owning main process can restore this account's editor.
    let lock,close,quit=false;
    const closeLabel=()=>child?'关闭窗口':quit?'退出客户端':'关闭到托盘';
    ipcRenderer.on('obd:controls',(_,state)=>{quit=state.quit;if(close)close.textContent=closeLabel()});
    window.addEventListener('keydown',event=>{if(lock)event.stopImmediatePropagation()},true);
    function lockWorkspace(){
      if(lock||!document.body)return;
      document.getSelection()?.removeAllRanges();
      lock=document.createElement('dialog');
      lock.className='session-boundary';
      lock.setAttribute('aria-label','工作区已锁定');
      lock.style.cssText='position:fixed;inset:0;box-sizing:border-box;margin:0;border:0;width:100%;height:100%;max-width:none;max-height:none;padding:clamp(24px,8vw,96px);background:rgb(var(--ob-surface-rgb,255 255 255));color:rgb(var(--ob-text-rgb,37 38 35));font-family:var(--ob-font-ui,sans-serif);-webkit-app-region:drag';
      lock.oncancel=event=>event.preventDefault();
      const text=document.createElement('p');
      text.textContent='登录已失效，工作区已暂停。请用原账号重新登录，继续处理未保存的编辑。';
      lock.append(text);
      for(const [label,run] of [['前往登录页',()=>ipcRenderer.send('obd:reauthenticate')],[closeLabel(),()=>ipcRenderer.send('window','close')]]){
        const button=document.createElement('button');
        button.textContent=label;button.onclick=run;
        button.style.cssText='-webkit-app-region:no-drag;cursor:pointer;min-height:44px;padding:8px 14px;margin:16px 12px 0 0';
        lock.append(button);
      }
      close=lock.lastElementChild;
      document.body.append(lock);lock.showModal();
    }
    // Older pages permanently stop their catalog on a 1008 close. Refresh a
    // clean document, but leave a dirty one available for saving first.
    function recoverLegacy(){
      legacyRecovery=true;
      const clean=()=>window.dispatchEvent(new Event('beforeunload',{cancelable:true}));
      if(!mayHaveDraft&&clean()){location.reload();return}
      const button=document.createElement('button');
      button.textContent='已重新登录，保存编辑后点此恢复实时连接';
      button.style.cssText='position:fixed;top:48px;left:50%;transform:translateX(-50%);z-index:2147483647;min-height:44px;max-width:95%;padding:8px 14px;background:rgb(var(--ob-surface-rgb,255 255 255));color:rgb(var(--ob-text-rgb,37 38 35));border:1px solid currentColor;border-radius:8px;cursor:pointer;-webkit-app-region:no-drag';
      button.onclick=()=>{
        if(clean())location.reload();
        else button.textContent='还有未保存的编辑，请保存后重试';
      };
      document.body.append(button);
    }
    window.addEventListener('openbear:session-ended',event=>{
      event.stopImmediatePropagation();ipcRenderer.send('obd:expired');lockWorkspace();
    },true);
    ipcRenderer.on('obd:workspace-state',(_,state)=>{
      if(state==='resume'){
        const reauthenticated=!!lock;
        if(lock){lock.close();lock.remove();close=lock=null}
        const legacy=window.dispatchEvent(new Event('obd:workspace-resume',{cancelable:true}));
        if(reauthenticated&&legacy&&document.querySelector('.app-shell'))recoverLegacy();
        window.dispatchEvent(new Event('online'));
      }else{
        if(state==='expired'){lockWorkspace();closeTerminals?.()}
        window.dispatchEvent(new Event('offline'));
        window.dispatchEvent(new Event('obd:workspace-pause'));
      }
    });
    // Older workspaces don't report volatile drafts through beforeunload.
    function edited({target,type}){
      if(target.closest?.('[data-native-draft-guard]'))return;
      if(target.isContentEditable||target.matches?.('textarea,input[type=file]')||type==='drop'||type==='attach-media')mayHaveDraft=true;
    }
    for(const name of ['input','paste','drop','attach-media'])window.addEventListener(name,edited,true);

    // No page-callable URL opener. A physical press and the uncancelled
    // click must agree on one anchor and destination in this document.
    let pressed;
    function press(event){
      const link=event.target.closest?.('a[href][target="_blank"]:not([download])');
      pressed=event.isTrusted&&link instanceof HTMLAnchorElement&&link.protocol==='https:'&&link.origin!==origin
        ?{link,href:link.href}:null;
    }
    window.addEventListener('pointerdown',press,true);
    window.addEventListener('keydown',event=>{if(event.key==='Enter')press(event)},true);
    window.addEventListener('click',event=>{
      const intent=pressed;pressed=null;
      if(!intent||!event.isTrusted||event.defaultPrevented||event.button!==0||!navigator.userActivation.isActive||!document.hasFocus())return;
      const {link,href}=intent;
      if(!link.isConnected||link!==event.target.closest?.('a[href][target="_blank"]:not([download])')||link.href!==href)return;
      event.preventDefault();
      ipcRenderer.send('obd:external-click',href);
    });
  }
  // Keep foreign markup and original image bytes in the isolated world.
  // Only a small raster of an automatic, saved bookmark crosses the bridge.
  async function siteIcon(id,address){
    try{
      if(typeof id!=='string'||!/^site-[a-f0-9-]{36}$/.test(id))return null;
      const saved=JSON.parse(localStorage.getItem('openbear.sidebar.shortcuts.v1'));
      const site=saved?.sites?.find(row=>row.key===id&&row.icon==='auto');
      if(!site||typeof site.url!=='string'||site.url.length>4096)return null;
      const url=new URL(site.url);
      if(!/^https?:$/.test(url.protocol)||url.username||url.password)return null;
      url.search=url.hash='';
      const page=/(?:\/|\.html?)$/i.test(url.pathname)?url:new URL('.',url);
      if(page.href!==address)return null;
      const read=href=>ipcRenderer.invoke('obd:site-icon-resource',page.href,href);
      const html=await read();
      const template=document.createElement('template');
      template.innerHTML=html||'';
      const root=template.content;
      const base=URL.parse(root.querySelector('base[href]')?.getAttribute('href')||'',page);
      const links=[...root.querySelectorAll('link[rel][href]')].filter(link=>
        /(?:^|\s)(?:icon|apple-touch-icon(?:-precomposed)?)(?:\s|$)/i.test(link.rel));
      const rank=link=>!/\bicon\b/i.test(link.rel)||/apple-touch/i.test(link.rel)?3:
        link.sizes.contains('32x32')||link.sizes.contains('any')?0:link.sizes.contains('64x64')?1:2;
      const sources=new Set();
      for(const link of links.sort((a,b)=>rank(a)-rank(b))){
        const raw=link.getAttribute('href').trim();
        if(!raw)continue;
        const src=URL.parse(raw,base?.origin===page.origin?base:page);
        if(src?.origin===page.origin||/^data:image\/(?:svg\+xml|png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon)[;,]/i.test(raw))sources.add(src.href);
        if(sources.size===5)break;
      }
      for(const file of ['favicon.ico','favicon.png','apple-touch-icon.png']){
        sources.add(new URL(file,page).href);sources.add(new URL('/'+file,page).href);
      }
      const deadline=performance.now()+4000;
      for(const src of sources){
        if(performance.now()>deadline)break;
        const data=src.startsWith('data:')?src:await read(src);
        if(!data)continue;
        try{
          const image=new Image(32,32);
          image.src=data;
          await image.decode();
          const canvas=document.createElement('canvas');canvas.width=canvas.height=32;
          canvas.getContext('2d').drawImage(image,0,0,32,32);
          return canvas.toDataURL();
        }catch{ /* Try the next declared size if the preferred one is unusable. */ }
      }
    }catch{ /* Missing storage, an obsolete bookmark or a closing workspace. */ }
    return null;
  }
  let downloadState={count:0,shortcut:false,received:0,total:0,completedAt:0,completed:false};
  // The isolated document world has no IPC or Node access. Replay events which
  // may have arrived between navigation commit and the first frame.
  function track(name){
    let last,notify;
    ipcRenderer.on(name,(_, ...args)=>{last=args;notify?.(...args)});
    return callback=>{notify=callback;if(last)notify(...last)};
  }
  const onClose=track('obd:close-mode'),onTransfer=track('obd:transfers');
  ipcRenderer.on('obd:controls',(_,{newChat:current,downloadsShortcut})=>{
    newChat=current;
    const changed=downloadState.shortcut!==downloadsShortcut;
    downloadState.shortcut=downloadsShortcut;
    window.dispatchEvent(new Event('obd:shortcuts'));
    if(changed)window.dispatchEvent(new Event('obd:transfers'));
  });
  ipcRenderer.on('obd:transfers',(_,snapshot)=>{
    Object.assign(downloadState,snapshot);
    window.dispatchEvent(new Event('obd:transfers'));
  });
  contextBridge.exposeInIsolatedWorld(1001,'nativeFrame',{
    platform:process.platform,child,desktop,viewer,onTransfer,onClose,mayHaveDraft:()=>mayHaveDraft,
    onWorkspaces:track('obd:workspaces'),
    workspace:(action,id)=>{
      if(!child&&navigator.userActivation.isActive&&document.hasFocus())ipcRenderer.send('obd:workspace-action',action,id);
    },
    onSize:track('obd:size'),onTitle:track('obd:title'),
    control:action=>{if(['close','max','min'].includes(action))ipcRenderer.send('window',action)},
    painted:()=>ipcRenderer.send('obd:painted'),
    ready:()=>ipcRenderer.send('ready'),
    theme:dark=>ipcRenderer.send('theme',dark===true),
    indicate:enabled=>{downloadState.completed=enabled===true;window.dispatchEvent(new Event('obd:shortcuts'))},
  });
  ipcRenderer.on('obd:notifications',(_,enabled)=>{notices=enabled;window.dispatchEvent(new Event('obd:notifications'))});
  ipcRenderer.on('obd:device',(_,data)=>{device=data;window.dispatchEvent(new Event('obd:device'))});
  ipcRenderer.on('obd:open',(_,data)=>window.dispatchEvent(new CustomEvent('obd:open',{detail:data})));
  if(desktop)contextBridge.exposeInMainWorld('obdDesktop',{
    reportSize:(protocol,width,height,padX,padY,follow)=>{
      if(typeof protocol!=='string'||![width,height,padX,padY].every(Number.isFinite))return;
      ipcRenderer.send('obd:desktop-size',{protocol,width,height,padX,padY,follow:follow===true});
    },
  });
  if(!viewer&&!desktop)ipcRenderer.on('obd:client-update',(_,data)=>{
    clientUpdate=data;
    window.dispatchEvent(new Event('obd:client-update'));
  });
  const previewHtml=(name,source)=>typeof name==='string'&&name.length<=512&&typeof source==='string'&&source.length<=16*1024*1024
    ? ipcRenderer.invoke('obd:html-preview',name,source):Promise.resolve(false);
  if(!viewer&&!desktop)contextBridge.exposeInMainWorld('obd',{
    platform:process.platform,
    version:process.argv.find(s=>s.startsWith('--obd-version='))?.slice('--obd-version='.length),
    openUnifiedSettings:(section,setting)=>{
      if(!navigator.userActivation.isActive)return false;
      ipcRenderer.send('obd:settings-open',section,setting);return true;
    },
    settingsStatus:state=>{
      // A stale catalog can republish its final state on every theme update.
      if(legacyRecovery&&state?.state==='expired')return;
      if(state?.state==='online')legacyRecovery=false;
      ipcRenderer.send('obd:settings-status',state);
    },
    setAppearance:value=>{if(navigator.userActivation.isActive)ipcRenderer.send('obd:appearance',value)},
    onSettingsEvent:callback=>{
      const listener=(_,name,value)=>callback(name,value);
      ipcRenderer.on('obd:workspace-settings',listener);
      return ()=>{ipcRenderer.off('obd:workspace-settings',listener)};
    },
    notificationsEnabled:()=>notices,
    setNotificationsEnabled:enabled=>navigator.userActivation.isActive && typeof enabled==='boolean'
      ? ipcRenderer.invoke('notifications',enabled) : Promise.resolve(null),
    openMenu:()=>{if(navigator.userActivation.isActive)ipcRenderer.send('window','menu')},
    openSettings:()=>{if(navigator.userActivation.isActive)ipcRenderer.send('window','settings')},
    clientUpdate:()=>clientUpdate,
    openClientUpdate:()=>{if(navigator.userActivation.isActive)ipcRenderer.send('window','client-update')},
    previewHtml:(name,source)=>navigator.userActivation.isActive?previewHtml(name,source):Promise.resolve(false),
    // Metadata and content each have a 30 s timeout. Capture the click now;
    // the resulting callback belongs to this document and can open one preview.
    reserveHtmlPreview:()=>{
      if(!navigator.userActivation.isActive||!document.hasFocus())return null;
      let expires=performance.now()+65000;
      return (name,source)=>{
        if(performance.now()>=expires)return Promise.resolve(false);
        expires=0;
        return previewHtml(name,source);
      };
    },
    openDownloads:()=>{if(navigator.userActivation.isActive)ipcRenderer.send('window','downloads')},
    downloadState:()=>({...downloadState}),
    createWindow:spec=>navigator.userActivation.isActive&&document.hasFocus()
      ?ipcRenderer.invoke('obd:create-window',spec):Promise.resolve(false),
    ...inner?{
      onInnerTarget:track('obd:inner-target'),
      postInnerEvent:message=>ipcRenderer.send('obd:inner-event',message),
    }:{},
    ...!child?{
      onInnerEvent:callback=>{
        const listener=(_,data)=>callback(data);
        ipcRenderer.on('obd:inner-event',listener);
        return ()=>ipcRenderer.off('obd:inner-event',listener);
      },
      openSite:({id,url,keep}={})=>{
        const click=siteClick;siteClick=null;
        if(!click?.eventPhase||!navigator.userActivation.isActive||!document.hasFocus())return Promise.resolve(false);
        let label,icon;
        try{
          const saved=JSON.parse(localStorage.getItem('openbear.sidebar.shortcuts.v1'));
          const site=saved?.sites?.find(row=>row.key===id&&row.url===url);
          if(site)({label,icon}=site);
        }catch{ /* Use the host name when local storage is unavailable. */ }
        const opening=ipcRenderer.invoke('obd:open-site',{id,url,keep,label,icon});
        if(icon==='auto'){
          const page=URL.parse(url);
          if(page){
            page.search=page.hash='';
            const address=/(?:\/|\.html?)$/i.test(page.pathname)?page.href:new URL('.',page).href;
            void siteIcon(id,address).then(png=>{if(png)ipcRenderer.send('obd:site-image',id,url,png)});
          }
        }
        return opening;
      },
      siteIcon,
      forgetSite:id=>ipcRenderer.invoke('obd:forget-site',id),
      syncPreferences:packet=>ipcRenderer.send('obd:sync-preferences',packet),
    }:{},
    prepareSave:request=>{
      if(!navigator.userActivation.isActive||!document.hasFocus())return false;
      ipcRenderer.send('obd:save-hint',request);return true;
    },
    newChatShortcut:()=>newChat,
    currentDevice:()=>device,
    chooseDirectory:()=>navigator.userActivation.isActive ? ipcRenderer.invoke('directory') : Promise.resolve(null),
    activity:row=>ipcRenderer.send('activity',row),
  });
}
