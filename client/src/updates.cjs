'use strict';
const {app,shell}=require('electron');
const {createHash}=require('node:crypto');
const runtime=globalThis.__obdRuntime;
const version=runtime?.running.version||app.getVersion();
// Matching signed cores and launchers share runtimeHash. Never emulate missing
// launcher checks in the core: a legacy launcher reads its inbox before login.
const legacy=!!runtime&&typeof runtime.updateOrigin!=='function';
const upgrade='当前启动器不支持固定更新来源，已暂停客户端更新。请从选定主控下载完整安装包并覆盖安装。';
if(legacy)try{runtime.identity(null)}catch{}
const observers=new Set();
let connection=null,origin='',generation=0,poll,lastReport,busy=false,refresh;
let status={state:'offline',message:runtime?.notice||'',notes:'',target:'',installerUrl:''};
const platform=runtime&&app.isPackaged&&(process.platform==='win32'?require('./install-win.cjs'):
  process.platform==='darwin'?require('./install-mac.cjs'):process.platform==='linux'?require('./install-linux.cjs'):null);
const packages=platform&&require('./installer.cjs').installer(app,runtime,platform);
const reset={paused:false,received:0,total:0,verifying:false,packageUpdate:false,canInstall:false};
let offer,asset,queued,transfer,preparing=false;
function forgetPackage(){
  queued?.discard();queued=null;asset=null;
}
function invalidate(){
  generation++;transfer?.controller.abort();transfer=null;busy=false;offer=null;forgetPackage();
}
const settings=()=>runtime?.state||{};
function canChangeSource(){
  return !busy&&!transfer&&!preparing&&!queued&&!settings().pending&&!settings().trial&&!packages?.finishing;
}
// Pin the selected connection, never the currently visible workspace. Check at
// async boundaries too: an old response must not populate the next source.
function current(serial=generation){
  if(!connection||serial!==generation)return false;
  if(origin===connection.origin&&runtime.updateOrigin()===origin)return true;
  disconnect();return false;
}
function developmentKey(){
  if(!runtime?.canDev||!settings().dev)return '';
  return createHash('sha256').update(Buffer.from(runtime.trust.keys[1],'base64')).digest('hex');
}
const activate=['available','mismatch'];
function snapshot(){
  const cfg=settings();
  return {...reset,...status,version,sha256:runtime?.running.sha256||'',runtime:runtime?.trust.runtime||0,
    dev:!!cfg.dev,canDev:!!runtime?.canDev,auto:!!cfg.auto,previous:runtime?.get(cfg.previous)?.version||'',
    skipped:!!cfg.blocked&&offer?.sha256===cfg.blocked&&activate.includes(status.state),
    pending:queued?.asset.version||runtime?.get(cfg.pending)?.version||'',
    ...(legacy?{state:'offline',message:upgrade,previous:'',pending:''}:{})};
}
function emit(change={}){
  status={...status,...change};
  if(!observers.size)return;
  const data=snapshot();
  for(const fn of observers)try{fn(data)}catch{}
}
function subscribe(fn){observers.add(fn);return ()=>observers.delete(fn)}
function syncIdentity(){
  if(connection.deferred)return null;
  // Reconcile the *current* verified device before claiming a previous inbox.
  let data=runtime.identity(connection.device,origin);
  if(data&&!queued&&!preparing&&runtime.receive()){
    transfer?.controller.abort();
    lastReport=0;
    data=runtime.identity(connection.device,origin);
    emit({...reset,state:'pending',message:''});
  }
  return data;
}
async function report(force=false){
  if(!current())return;
  const conn=connection,serial=generation;
  try{
    const data=syncIdentity();
    if(!data||!force&&Date.now()-lastReport<120000||!current(serial))return;
    // This field belongs to the inventory request, never to the node's strict
    // on-disk identity. Older controllers reject any extra report fields.
    const send=body=>conn.request('/api/client/report',{method:'POST',body:JSON.stringify(body)});
    const {blocked}=settings();
    let response;
    try{response=await send(blocked?{...data,blockedSha256:blocked}:data)}
    catch(e){
      if(!blocked||e.code!=='invalid_client_report'||!current(serial))return;
      response=await send(data);
    }
    if(response.ok&&serial===generation)lastReport=Date.now();
  }catch{} // Older controllers have no client inventory.
}
function disconnect(){
  invalidate();connection=null;origin='';clearInterval(poll);clearTimeout(refresh);lastReport=0;
  try{runtime?.identity(null)}catch{}
  emit({...reset,state:'offline',target:'',installerUrl:'',notes:'',message:''});
}
function connect(conn){
  if(!runtime||legacy||!conn?.origin||conn.origin!==runtime.updateOrigin()||connection&&conn.origin!==origin)return;
  if(connection===conn){void report(true);return}
  clearInterval(poll);clearTimeout(refresh);
  invalidate();connection=conn;origin=conn.origin;lastReport=0;
  emit({...reset,state:settings().pending?'pending':'idle',target:'',installerUrl:'',notes:'',message:runtime.notice});
  void report(true);
  poll=setInterval(()=>void report(),30000);
  refresh=setTimeout(()=>check(false),3500);
}
function schedule(retry){
  clearTimeout(refresh);
  if(connection)refresh=setTimeout(()=>check(false),retry||settings().dev?5*60000:24*3600000);
}
async function check(manual){
  if(preparing||!current())return;
  if(busy){if(!manual)schedule(true);return}
  if(packages?.finishing){
    emit({...reset,state:'idle',message:'上次安装还在进行，请完成系统确认后再检查。'});
    schedule(true);return;
  }
  const conn=connection,serial=generation;
  let retry=false;
  busy=true;
  if(manual&&!queued)emit({...reset,state:'checking',message:''});
  try{
    const {sha256,runtime:level,runtimeHash}=runtime.running;
    const suffix=platform?await platform.detect().catch(()=>''):'';
    if(preparing||!current(serial))return;
    const query=new URLSearchParams({version,sha256,runtime:level,runtimeHash,dev:settings().dev?'1':'0',
      check:manual?'1':'0',installer:suffix||'none'});
    const result=await conn.request('/api/client/update?'+query,{signal:AbortSignal.timeout(55000)});
    if(preparing||!current(serial))return;
    const {target,state,notes}=result;
    retry=result.retryAfterSeconds===300;
    if(!['current','available','mismatch','ahead','runtime','unavailable','withdrawn'].includes(state))throw Error();
    if(target&&(!/^[0-9a-f]{64}$/.test(target.sha256)||typeof target.version!=='string'))throw Error();
    const full=state==='runtime';
    const url=full&&target?.runtimeVersion&&/^\d+\.\d+\.\d+(?:-(?:rc|beta)\.\d+)?$/.test(target.runtimeVersion)?
      `https://github.com/danger-dream/openbear/releases/tag/client-v${target.runtimeVersion}`:'';
    let next;
    if(full&&suffix&&result.installer){
      try{next=packages.verify(result.installer,target,suffix)}
      catch{forgetPackage();throw Error('invalid_installer')}
    }
    if(queued&&next?.sha256===queued.asset.sha256)return;
    if(queued&&retry&&(state==='unavailable'||full&&target?.sha256===offer?.sha256))return;
    forgetPackage();asset=next;offer=target;
    const pending=settings().pending;
    const ready=target&&(activate.includes(state)||!!asset)&&!pending;
    const transient=retry&&state==='unavailable'&&!pending;
    const failed=asset&&packages.failed===asset.sha256;
    const skipped=ready&&target.sha256===settings().blocked;
    const message=failed?'上次安装未完成，请检查权限和磁盘空间后重新下载。':
      skipped?'已跳过上次启动失败或已回退的版本。':
      transient?'主控暂时无法查询客户端版本，5 分钟后重试。':
      full&&!next&&suffix?(retry?'暂时无法获取安装包，5 分钟后重试。':'暂无可验证的自动安装包。'):!manual&&runtime.notice||'';
    emit({...reset,state:pending?'pending':transient?'error':state,notes:typeof notes==='string'?notes.slice(0,50000):'',
      target:next?.version||target?.version||'',installerUrl:url,message,packageUpdate:full&&!pending,canInstall:!!next&&!pending});
    if(ready&&settings().auto&&!manual&&!skipped&&!failed)retry=!await download(false)||retry;
  }catch(e){
    retry=!e?.status||e.status===408||e.status===429||e.status>=500;
    if(current(serial)&&!queued&&!preparing)emit({...reset,state:settings().pending?'pending':'error',
      message:e?.message==='invalid_installer'?'无法确认安装包的来源或版本，已停止自动更新。':
        e?.status===404?'当前主控尚不支持客户端更新。':'暂时无法检查更新，稍后可重试。'});
  }finally{
    if(serial===generation){
      busy=false;schedule(retry);
      // Observers also read canChangeSource() when rebuilding the settings UI.
      if(canChangeSource())emit();
    }
  }
}
// Suspend the reader, not the signing / installation step. The deadline counts active time only.
function downloadTransfer(manual,remaining){
  const controller=new AbortController(),signal=controller.signal;
  let resume,hold,timeout,started;
  function arm(){
    started=Date.now();timeout=setTimeout(()=>controller.abort(),remaining);
  }
  function pause(){
    if(hold||signal.aborted)return;
    clearTimeout(timeout);remaining=Math.max(0,remaining-Date.now()+started);
    hold=new Promise(resolve=>{resume=resolve});
    emit({paused:true});
  }
  function proceed(){
    if(!hold||signal.aborted)return;
    hold=null;arm();resume();emit({paused:false});
  }
  async function checkpoint(){
    while(hold&&!signal.aborted)await hold;
    signal.throwIfAborted();
  }
  const stop=()=>{clearTimeout(timeout);resume?.()};
  signal.addEventListener('abort',stop,{once:true});arm();
  return {manual,controller,pause,proceed,checkpoint,stop};
}
async function envelope(conn,id,signal,progress,checkpoint){
  const res=await conn.session.fetch(new URL('/api/client/core/'+id,conn.origin).href,{
    headers:{Origin:conn.origin},credentials:'include',redirect:'error',cache:'no-store',signal});
  const limit=12<<20;
  const total=res.headers.get('Content-Encoding')?0:Number(res.headers.get('Content-Length'))||0;
  if(!res.ok||total>limit)throw Error();
  const reader=res.body.getReader(),chunks=[];
  let size=0;
  for(;;){
    await checkpoint();
    const {value,done}=await reader.read();
    await checkpoint();if(done)break;
    size+=value.byteLength;
    if(size>limit){await reader.cancel();throw Error()}
    chunks.push(value);progress(size,total);
  }
  progress(size,total,true);
  return JSON.parse(Buffer.concat(chunks).toString());
}
async function download(manual){
  const full=status.state==='runtime'&&asset;
  if(!current()||!offer||!full&&!activate.includes(status.state)||manual&&busy||settings().pending||queued||preparing)return false;
  const conn=connection,serial=generation,target=offer;
  const task=transfer=downloadTransfer(manual,full?1800000:120000);
  const signal=task.controller.signal;
  busy=true;emit({paused:false,state:'downloading',message:'',received:0,total:full?.bytes||0,verifying:false});
  let last=0;
  function progress(received,total,verifying=false){
    if(serial!==generation||signal.aborted)return;
    if(!verifying&&received!==total&&Date.now()-last<100)return;
    last=Date.now();emit({received,total,verifying});
  }
  try{
    if(!current(serial))return false;
    if(full){
      const staged=await packages.stage(conn,full,target,signal,progress,task.checkpoint);
      if(!current(serial)||signal.aborted||settings().pending){staged.discard();return false}
      queued={...staged,manual};
      emit({...reset,state:'pending',message:'退出客户端时安装，关闭到托盘不会安装。',packageUpdate:true,canInstall:true});
    }else{
      const data=await envelope(conn,target.sha256,signal,progress,task.checkpoint);
      if(!current(serial)||signal.aborted||settings().pending)return false;
      if(!data.ok||JSON.parse(data.manifest).version!==target.version)throw Error();
      runtime.stage(data,target.sha256,manual,origin);
      emit({...reset,state:'pending',message:''});
      void report(true);
    }
    return true;
  }catch{
    if(current(serial)&&!settings().pending)emit({...reset,state:'error',message:'下载或校验失败，已保留原版本。请重新检查更新。'});
    return false;
  }finally{
    task.stop();
    if(serial===generation){busy=false;transfer=null;if(manual&&canChangeSource())emit()}
  }
}
async function prepareQuit(relaunch){
  if(!queued||!current())return null;
  const pending=queued;
  preparing=true;
  try{
    const launch=await pending.prepare(relaunch);
    if(pending!==queued||!current())throw Error();
    return ()=>{
      if(pending!==queued||!current())throw Error();
      return launch();
    };
  }catch(e){
    preparing=false;
    if(queued===pending){
      forgetPackage();
      emit({...reset,state:'error',message:'无法准备安装，请检查本机权限或重新下载。'});
    }
    throw e;
  }
}
async function action(name,value){
  if(preparing||legacy&&name!=='dev'&&name!=='auto')return snapshot();
  if(!runtime)return {...snapshot(),message:'请在已安装的客户端中管理更新。'};
  try{
    if(name==='check')await check(true);
    else if(name==='download')await download(true);
    else if(name==='pause'&&status.state==='downloading'&&!status.verifying)transfer?.pause();
    else if(name==='resume'&&current())transfer?.proceed();
    else if(name==='restart'&&(queued&&current()||settings().pending)){
      const args=process.argv.slice(1).filter(a=>a!=='--obd-autostart');
      const image=process.platform==='linux'&&process.env.APPIMAGE;
      app.emit('obd:restart',image?{args,execPath:image}:{args});
    }
    else if(name==='installer'&&status.installerUrl&&current())await shell.openExternal(status.installerUrl);
    else if(name==='rollback'&&!busy&&!queued&&!settings().pending){
      runtime.rollback();emit({state:'pending',message:'下次启动将恢复上一版本。'});void report(true);
    }else if(name==='dev'||name==='auto'){
      runtime.configure(name,value);
      if(connection&&(name==='dev'||!value&&(transfer&&!transfer.manual||queued&&!queued.manual))){
        invalidate();void report(true);await check(true);
      }else if(name==='auto'&&value&&!busy&&!queued&&offer&&offer.sha256!==settings().blocked&&(!asset||packages.failed!==asset.sha256)){
        await download(false);
      }
      emit();
    }
  }catch(e){emit({state:'error',message:name==='rollback'?'没有可恢复的版本。':'操作未完成，请检查本机文件权限。'})}
  return snapshot();
}
module.exports={version,connect,disconnect,canChangeSource,prepareQuit,healthy:()=>runtime?.healthy(),snapshot,subscribe,action,developmentKey};
