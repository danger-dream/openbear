const {contextBridge,ipcRenderer}=require('electron');
if(process.isMainFrame&&location.protocol==='file:'){
  const render=callback=>{ipcRenderer.on('obd:render',(_e,data)=>callback(data))};
  if(location.pathname.endsWith('/site.html')){
    contextBridge.exposeInMainWorld('desktop',{render,platform:process.platform});
    window.addEventListener('click',event=>{
      const button=event.target.closest?.('button');
      if(event.isTrusted&&button&&!button.disabled)ipcRenderer.send('obd:site-action',button.id);
    });
  }else if(location.pathname.endsWith('/notice.html')){
    contextBridge.exposeInMainWorld('desktop',{
      render,notification:name=>{if(name==='open'||name==='dismiss')ipcRenderer.send('notice',name)},
    });
  }else if(location.pathname.endsWith('/login.html')){
    if(process.platform==='win32')window.addEventListener('DOMContentLoaded',()=>document.documentElement.classList.add('obd-win'),{once:true});
    ipcRenderer.on('obd:controls',(_,{quit,closeWindow})=>{
      const close=document.querySelector('.controls [data-action=close]');
      if(close){close.title=closeWindow?'关闭窗口':quit?'退出客户端':'关闭到托盘';close.setAttribute('aria-label',close.title)}
    });
    contextBridge.exposeInMainWorld('desktop',{
      render,platform:process.platform,ready:()=>ipcRenderer.send('obd:login-ready'),
      login:(method,address,options)=>ipcRenderer.invoke('login',method,address,options),
      action:name=>{if(name==='min'||name==='close')ipcRenderer.send('window',name)},
    });
  }
}
