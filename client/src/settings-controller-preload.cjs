'use strict';
const {contextBridge,ipcRenderer}=require('electron');
const origin=process.argv.find(v=>v.startsWith('--obd-settings-origin='))?.slice('--obd-settings-origin='.length);
if(process.isMainFrame&&origin&&location.href===origin+'/settings?desktop=1'){
  contextBridge.exposeInIsolatedWorld(1001,'nativeSettingsKeys',{
    platform:process.platform,toggle:()=>ipcRenderer.send('obd:panel-toggle'),
  });
  // Keep the legacy confirmation unless this request is being made by a
  // genuine click on the current-device action, not just recent activation.
  let signOut;
  window.addEventListener('click',event=>{
    const button=event.target.closest?.('.current-device button:enabled');
    signOut=event.isTrusted&&event.button===0&&button?.innerText.trim()==='退出本机'?event:null;
  },true);
  contextBridge.exposeInMainWorld('obdSettings',{
    platform:process.platform,
    connect(fn){
      ipcRenderer.on('obd:panel-route',(_,route)=>fn(route));
      ipcRenderer.send('obd:panel-ready');
    },
    rendered:serial=>ipcRenderer.send('obd:panel-rendered',serial),
    index:rows=>ipcRenderer.send('obd:panel-index',rows),
    developmentFiles:()=>ipcRenderer.invoke('obd:development-files'),
    downloadDevelopment:(sha,name)=>navigator.userActivation.isActive&&ipcRenderer.invoke('obd:development-download',sha,name),
    logout:()=>{
      if(navigator.userActivation.isActive)ipcRenderer.send('obd:panel-logout',!!signOut?.eventPhase);
      signOut=null;
    },
    back:()=>{if(navigator.userActivation.isActive)ipcRenderer.send('obd:panel-return')},
    expired:()=>ipcRenderer.send('obd:panel-expired'),
    changed:kind=>ipcRenderer.send('obd:panel-changed',kind),
  });
}
