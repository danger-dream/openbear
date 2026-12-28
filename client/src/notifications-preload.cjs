'use strict';
const {contextBridge,ipcRenderer}=require('electron');
if(process.isMainFrame&&location.protocol==='file:'&&location.pathname.endsWith('/notifications.html')){
  // No command or URL bridge. Only real button activations in the local window
  // can return a handle already issued by the main process.
  const send=(action,key)=>ipcRenderer.send('obd:center-action',action,key);
  window.addEventListener('click',event=>{
    if(!event.isTrusted||event.button!==0||!navigator.userActivation.isActive)return;
    const button=event.target.closest('button[data-action]:enabled');
    if(!button)return;
    const {action,key}=button.dataset;
    if(['min','max','close','read','readAll','open','settings'].includes(action))send(action,key);
  },true);
  window.addEventListener('keydown',event=>{
    if(!event.isTrusted||event.repeat||event.isComposing)return;
    if(event.key==='Escape'||event.key==='w'&&(process.platform==='darwin'?event.metaKey:event.ctrlKey))send('close');
  });
  const listen=channel=>callback=>ipcRenderer.on(channel,(_, ...args)=>callback(...args));
  contextBridge.exposeInMainWorld('noticeCenter',{
    platform:process.platform,onState:listen('obd:center-state'),onSize:listen('obd:size'),onFeedback:listen('obd:center-feedback'),
  });
}
