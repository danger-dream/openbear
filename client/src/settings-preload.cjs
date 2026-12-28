const {contextBridge,ipcRenderer}=require('electron');
if(process.isMainFrame&&location.protocol==='file:'&&process.argv.includes('--obd-settings-url='+location.href)){
  function listen(channel,callback){ipcRenderer.on(channel,(_event,...args)=>callback(...args))}
  // A restart/rollback must be the synchronous handler of its own local
  // button, not a script borrowing activation from another click.
  let activation;
  window.addEventListener('click',event=>{
    activation=event.isTrusted&&event.button===0&&navigator.userActivation.isActive?event:null;
  },true);
  function change(name,value){
    if(name==='restart'||name==='rollback'){
      const event=activation;activation=null;
      const button=name==='restart'?'#updateAction':'[data-command=rollback]';
      if(!event?.eventPhase||!event.target.closest(`button:enabled${button}`))return null;
    }
    return ipcRenderer.invoke('obd:settings-change',name,value);
  }
  contextBridge.exposeInMainWorld('settings',{
    platform:process.platform,
    load:()=>ipcRenderer.invoke('obd:settings-read'),
    change,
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
