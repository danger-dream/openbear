'use strict';
const {app,dialog}=require('electron');
const path=require('node:path');
const {store}=require('./store.cjs');
const trust=require('../.generated/trust.json');

function launch(){
  const runtime=store(app.getPath('userData'),path.join(process.resourcesPath,'factory'),trust);
  const selected=runtime.choose();
  globalThis.__obdRuntime=runtime;
  let restarting=false;
  function recover(){
    if(restarting)return;
    restarting=true;
    if(runtime.state.trial){
      app.relaunch();
    }else{
      dialog.showErrorBox('OpenBear Desktop','启动失败。请重新安装完整客户端，本机设置和登录资料不需要删除。');
    }
    app.exit(1);
  }
  if(runtime.state.trial){
    const timer=setTimeout(recover,30000);
    const failed=()=>recover();
    process.once('uncaughtException',failed);
    process.once('unhandledRejection',failed);
    const acknowledge=runtime.healthy;
    let done=false;
    runtime.healthy=()=>{
      if(done)return;
      done=true;
      clearTimeout(timer);
      const commit=()=>{
        process.off('uncaughtException',failed);
        process.off('unhandledRejection',failed);
        acknowledge();
      };
      // A renderer can report ready just before a fatal startup exception.
      const grace=setTimeout(commit,3000);
      // before-quit may be cancelled while checking unsaved work.
      app.once('will-quit',()=>{if(!restarting){clearTimeout(grace);commit()}});
    };
  }
  try{require(path.join(selected.filename,'src','main.cjs'))}catch{recover()}
}
app.setName('OpenBear Desktop');
app.setAppUserModelId('de.openbear.desktop');
if(!app.requestSingleInstanceLock())app.quit();
else{
  try{launch()}catch{
    dialog.showErrorBox('OpenBear Desktop','无法验证本地核心或写入本机配置。请检查磁盘权限，必要时重新安装客户端。');
    app.exit(1);
  }
}
