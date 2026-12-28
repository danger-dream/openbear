const {contextBridge,ipcRenderer}=require('electron');
if(process.isMainFrame&&location.protocol==='file:'&&process.argv.includes('--obd-settings-url='+location.href)){
  function listen(channel,callback){ipcRenderer.on(channel,(_event,...args)=>callback(...args))}
  contextBridge.exposeInMainWorld('settings',{
    platform:process.platform,
    load:()=>ipcRenderer.invoke('obd:settings-read'),
    change:(name,value)=>ipcRenderer.invoke('obd:settings-change',name,value),
    window:action=>ipcRenderer.send('obd:settings-window',action),
    recording:active=>ipcRenderer.send('obd:recording',active),
    select:route=>ipcRenderer.send('obd:panel-select',route),
    layout:rect=>ipcRenderer.send('obd:panel-layout',rect),
    retry:()=>ipcRenderer.send('obd:panel-retry'),
    onDisplay:callback=>listen('obd:panel-display',callback),
    onToggle:callback=>listen('obd:panel-toggle',callback),
    onHost:callback=>listen('obd:panel-state',callback),
    onIndex:callback=>listen('obd:panel-index',callback),
    onChange:callback=>listen('obd:settings-state',callback),
    onSection:callback=>listen('obd:settings-section',callback),
    onSize:callback=>listen('obd:size',callback),
  });
}
