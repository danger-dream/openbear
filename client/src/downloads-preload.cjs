const {contextBridge,ipcRenderer}=require('electron');
if(process.isMainFrame&&location.protocol==='file:'){
  // No command API. One genuine button activation (including keyboard) can
  // return one intent from the local UI, never a caller-supplied file path.
  let resolve;
  window.addEventListener('click',event=>{
    if(!resolve||!event.isTrusted||event.button!==0||!navigator.userActivation.isActive)return;
    const button=event.target.closest('button:enabled');
    if(!button)return;
    const {action,id}=resolve(button)||{};
    if(typeof action==='string'&&(id===undefined||typeof id==='string'))ipcRenderer.send('obd:downloads-action',action,id);
  },true);
  function listen(channel,callback){ipcRenderer.on(channel,(_event,...args)=>callback(...args))}
  contextBridge.exposeInMainWorld('downloads',{
    platform:process.platform,
    onActivate:callback=>{if(!resolve&&typeof callback==='function')resolve=callback},
    onState:callback=>listen('obd:downloads-state',callback),
    onError:callback=>listen('obd:downloads-error',callback),
    onSize:callback=>listen('obd:size',callback),
  });
}
