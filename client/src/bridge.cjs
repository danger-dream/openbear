const {contextBridge,ipcRenderer}=require('electron');
const origin=process.argv.find(s=>s.startsWith('--obd-origin='))?.slice('--obd-origin='.length);
const viewer=process.argv.includes('--obd-viewer') && location.protocol==='file:';
if (process.isMainFrame && (viewer || (origin === location.origin && /^https?:$/.test(location.protocol)))) {
  const child=process.argv.includes('--obd-child');
  const desktop=process.argv.includes('--obd-desktop');
  let device=null,notices,newChat,clientUpdate=null,mayHaveDraft=false;
  if(!viewer&&!desktop){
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
    settingsStatus:state=>ipcRenderer.send('obd:settings-status',state),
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
