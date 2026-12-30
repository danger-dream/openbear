'use strict';
const {app,shell}=require('electron');
const {createHash}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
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
let offer,offeredCore=false,asset,queued,transfer,preparing=false,lastTrial=false;
let incompatible='',manualCore='';
function forgetPackage(keep=false){
  queued?.discard({keep});queued=null;asset=null;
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
function reverting(){
  const s=settings();
  return !!s.pending&&!s.pendingFrom&&s.blocked===s.current&&s.pending===s.previous;
}
// The 0.2 launcher has one blocked digest for failed trials/rollbacks.
// User cancellations have independent lifetimes; never reuse that slot.
const skipsFile=runtime&&!legacy&&path.join(app.getPath('userData'),'cancelled-cores.json');
let cancelledCores=new Set();
if(skipsFile)try{
  const ids=JSON.parse(fs.readFileSync(skipsFile,'utf8'));
  if(Array.isArray(ids))cancelledCores=new Set(ids.filter(id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id)));
}catch{}
function skipCore(id,skip){
  if(cancelledCores.has(id)===skip)return;
  const next=new Set(cancelledCores);
  if(skip)next.add(id);else next.delete(id);
  const temp=skipsFile+'.new';
  try{
    fs.writeFileSync(temp,JSON.stringify([...next]),{mode:0o600,flush:true});
    fs.renameSync(temp,skipsFile);
    cancelledCores=next;
  }catch(e){try{fs.unlinkSync(temp)}catch{}throw e}
}
function blockedCore(id){return !!id&&(settings().blocked===id||cancelledCores.has(id))}
function clearPending(expected,skip=false){
  const s=settings();
  if(!expected||s.pending!==expected||s.trial||reverting())return false;
  // The shipped 0.2 launcher owns the atomic state writer. Persist through
  // its existing preference API without editing or replacing the launcher.
  const prior={pending:s.pending,pendingFrom:s.pendingFrom};
  const remember=skip&&!cancelledCores.has(expected);
  if(remember)skipCore(expected,true);
  s.pending=s.pendingFrom='';
  try{runtime.configure('auto',s.auto)}catch(e){
    Object.assign(s,prior);
    if(remember)skipCore(expected,false);
    throw e;
  }
  manualCore='';
  return true;
}
function changesTrust(){return !!runtime?.canDev&&!!asset&&!asset.version.includes('-dev.')}
function canReplace(id,target){
  const s=settings();
  if(!id||s.pending!==id||id===manualCore||!s.auto||s.trial||reverting()||blockedCore(target.sha256)||
    s.pendingFrom!==createHash('sha256').update(origin).digest('hex'))return false;
  const prior=runtime.get(id);
  return !!prior&&target.runtime===prior.runtime&&target.runtimeHash===prior.runtimeHash&&
    target.version.includes('-dev.')===prior.version.includes('-dev.')&&runtime.compare(target.version,prior.version)>0;
}
function canAutoDownload(){
  if(!settings().auto||!offer||settings().trial||queued)return false;
  if(settings().pending)return offeredCore&&status.state==='pending'&&offer.sha256!==incompatible&&canReplace(settings().pending,offer);
  if(status.state==='runtime')return !!asset&&!changesTrust()&&!packages.failedFor(asset.sha256)&&!packages.skipped(asset.sha256);
  return activate.includes(status.state)&&!blockedCore(offer.sha256)&&offer.sha256!==incompatible;
}
function snapshot(){
  const cfg=settings();
  return {...reset,...status,version,sha256:runtime?.running.sha256||'',runtime:runtime?.trust.runtime||0,
    dev:!!cfg.dev,canDev:!!runtime?.canDev,auto:!!cfg.auto,previous:runtime?.get(cfg.previous)?.version||'',
    skipped:blockedCore(offer?.sha256)&&activate.includes(status.state),
    pending:queued?.asset.version||runtime?.get(cfg.pending)?.version||'',
    pendingId:queued?.asset.sha256||cfg.pending||'',canCancel:!preparing&&!busy&&!!(queued||cfg.pending&&!reverting()),
    packageBytes:asset?.bytes||0,packageId:asset?.sha256||'',changesTrust:changesTrust(),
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
  if(data&&!queued&&!preparing&&!settings().trial&&runtime.receive()){
    transfer?.controller.abort();
    lastReport=0;
    data=runtime.identity(connection.device,origin);
    emit({...reset,state:'pending',message:''});
  }
  return data;
}
async function report(force=false,rejected=''){
  if(!current())return;
  const conn=connection,serial=generation;
  try{
    const data=syncIdentity();
    const trial=!!settings().trial;
    if(!data||!force&&trial===lastTrial&&Date.now()-lastReport<120000||!current(serial))return;
    // Inventory extensions stay out of the node's strict on-disk marker.
    const send=body=>conn.request('/api/client/report',{method:'POST',body:JSON.stringify(body)});
    // Existing controllers accept one digest. Acknowledge an explicit
    // rejection immediately, then prefer the currently offered blocked core.
    const blocked=rejected||(blockedCore(offer?.sha256)?offer.sha256:settings().blocked||[...cancelledCores].at(-1));
    const devKeyId=developmentKey();
    const prior=blocked?{...data,blockedSha256:blocked}:data;
    const extended=devKeyId||trial?{...prior,...(devKeyId?{devKeyId}:{}),...(trial?{trial}:{})}:prior;
    for(const body of new Set([extended,prior,data])){
      try{
        const response=await send(body);
        if(response.ok&&current(serial)){lastReport=Date.now();lastTrial=trial}
        break;
      }catch(e){if(e.code!=='invalid_client_report'||!current(serial)||trial)break}
    }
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
    emit({...reset,state:'idle',message:'上次安装尚未确认。请完成系统提示；如已安装，请完全退出后重新打开。'});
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
    const devKeyId=developmentKey(),pendingId=settings().pending;
    const waiting=pendingId&&!reverting()?runtime.get(pendingId):null;
    const query=new URLSearchParams({version,sha256,runtime:level,runtimeHash,dev:settings().dev?'1':'0',
      check:manual?'1':'0',installer:suffix||'none',confirmPackage:'1'});
    if(devKeyId)query.set('devKeyId',devKeyId);
    if(waiting)query.set('pending',waiting.version);
    const result=await conn.request('/api/client/update?'+query,{signal:AbortSignal.timeout(55000)});
    if(preparing||!current(serial))return;
    const {target,state,notes}=result;
    retry=result.retryAfterSeconds===300;
    if(!['current','available','mismatch','ahead','runtime','unavailable','withdrawn'].includes(state))throw Error();
    if(target&&(!/^[0-9a-f]{64}$/.test(target.sha256)||typeof target.version!=='string'))throw Error();
    const cancelled=waiting&&result.pendingWithdrawn===waiting.version&&clearPending(pendingId);
    if(cancelled)void report(true);
    if(target&&devKeyId&&result.devKeyId===devKeyId)target.devKeyId=devKeyId;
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
    forgetPackage();asset=next;offer=target;offeredCore=activate.includes(state);
    const pending=settings().pending;
    const ready=target&&activate.includes(state)&&!pending&&!settings().trial;
    const transient=retry&&['unavailable','current','ahead'].includes(state)&&!pending;
    const failed=asset&&packages.failedFor(asset.sha256);
    const skipped=ready&&target.sha256===settings().blocked;
    const untrusted=ready&&target.sha256===incompatible;
    const message=cancelled?'待启用版本已撤回，已取消本次更新。':
      untrusted?'这台电脑不信任该开发版本，请检查更新来源。':
      asset&&packages.skipped(asset.sha256)?'已取消此安装包，可手动重新下载。':
      failed?'上次未完成安装，可在确认安装权限后重试。':
      skipped?'已跳过上次启动失败或已回退的版本。':
      ready&&cancelledCores.has(target.sha256)?'已取消此核心更新，可手动重新下载。':
      transient?'主控暂时无法查询客户端版本，5 分钟后重试。':
      full&&!next&&suffix?(retry?'暂时无法获取安装包，5 分钟后重试。':
        `暂无可验证的 ${target.runtimeVersion||target.version} 安装包（${suffix}）。`):
      retry?'暂时无法刷新全部版本，当前按已验证的目录判断。':!manual&&runtime.notice||'';
    emit({...reset,state:pending?'pending':transient?'error':state,notes:typeof notes==='string'?notes.slice(0,50000):'',
      target:next?.version||target?.version||'',installerUrl:url,message,packageUpdate:full&&!pending,canInstall:!!next&&!pending});
    if(!manual&&(!pending||pending===pendingId)&&canAutoDownload())retry=!await download(false)||retry;
  }catch(e){
    retry=!e?.status||e.status===408||e.status===429||e.status>=500;
    if(current(serial)&&!queued&&!preparing)emit({...reset,state:settings().pending?'pending':'error',
      message:e?.message==='invalid_installer'?'无法确认安装包的来源或版本，已停止自动更新。':
        e?.status===404?'当前主控尚不支持客户端更新。':'暂时无法检查更新，稍后可重试。'});
  }finally{
    if(serial===generation){
      busy=false;schedule(retry);
      // Observers also read canChangeSource() when rebuilding the settings UI.
      emit();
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
  const replacing=settings().pending;
  if(!current()||!offer||manual&&busy||settings().trial||queued||preparing)return false;
  if(replacing?manual||status.state!=='pending'||!offeredCore:!full&&!activate.includes(status.state))return false;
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
      if(manual)packages.skip(full.sha256,false);
      queued={...staged,manual};
      emit({...reset,state:'pending',message:'退出客户端时安装，关闭到托盘不会安装。',packageUpdate:true,canInstall:true});
    }else{
      const data=await envelope(conn,target.sha256,signal,progress,task.checkpoint);
      if(!current(serial)||signal.aborted)return false;
      if(replacing?!canReplace(replacing,target):settings().pending){
        emit({...reset,state:settings().pending?'pending':'idle',message:''});return false;
      }
      if(!data.ok)throw Error();
      const manifest=JSON.parse(data.manifest);
      if(manifest.version!==target.version)throw Error();
      if(target.version.includes('-dev.')&&manifest.keyId!==developmentKey()){
        incompatible=target.sha256;
        throw Error('wrong_developer');
      }
      // The launcher commits the pointer only after verifying and storing the new envelope.
      if(replacing&&runtime.get(replacing)?.keyId!==manifest.keyId)throw Error('wrong_developer');
      // Passing manual=true to the 0.2 launcher also clears its blocked
      // digest. Use that override only when retrying the protected core.
      const blocked=settings().blocked;
      runtime.stage(data,target.sha256,manual&&(!blocked||blocked===target.sha256),origin);
      if(manual)try{skipCore(target.sha256,false)}catch{}
      manualCore=manual?target.sha256:'';
      emit({...reset,state:'pending',message:''});
      void report(true);
    }
    return true;
  }catch(e){
    if(current(serial)&&settings().pending)emit({...reset,state:'pending',message:'未能获取更新版本，已保留待启用的核心。'});
    else if(current(serial))emit({...reset,state:'error',message:e.message==='wrong_developer'?
      '这台电脑不信任该开发版本，请检查更新来源。':'下载或校验失败，已保留原版本。请重新检查更新。'});
    return false;
  }finally{
    task.stop();
    if(serial===generation){busy=false;transfer=null;if(manual)emit()}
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
      forgetPackage(true);
      emit({...reset,state:'error',message:'无法准备安装，已保留当前版本。请检查本机权限后重试。'});
    }
    throw e;
  }
}
async function action(name,value){
  if(preparing||legacy&&name!=='dev'&&name!=='auto')return snapshot();
  if(!runtime)return {...snapshot(),message:'请在已安装的客户端中管理更新。'};
  try{
    if(name==='check')await check(true);
    else if(name==='download'&&(!value||value===asset?.sha256))await download(true);
    else if(name==='cancel'&&!busy&&value&&value===snapshot().pendingId){
      const core=!queued;
      if(queued){packages.skip(queued.asset.sha256,true);forgetPackage()}
      else if(!clearPending(value,true))return snapshot();
      emit({...reset,state:'idle',message:'已取消本次更新。',target:'',notes:'',installerUrl:''});
      void report(true,core?value:'');
    }
    else if(name==='pause'&&status.state==='downloading'&&!status.verifying)transfer?.pause();
    else if(name==='resume'&&current())transfer?.proceed();
    else if(name==='restart'&&(queued&&current()||settings().pending)){
      const args=process.argv.slice(1).filter(a=>a!=='--obd-autostart');
      const image=process.platform==='linux'&&process.env.APPIMAGE;
      app.emit('obd:restart',image?{args,execPath:image}:{args});
    }
    else if(name==='installer'&&status.installerUrl&&current())await shell.openExternal(status.installerUrl);
    else if(name==='rollback'&&!busy&&!queued&&!settings().pending){
      runtime.rollback();forgetPackage();emit({...reset,state:'pending',message:'下次启动将恢复上个核心版本。'});void report(true);
    }else if(name==='dev'||name==='auto'){
      runtime.configure(name,value);
      if(connection&&(name==='dev'||!value&&(transfer&&!transfer.manual||queued&&!queued.manual))){
        invalidate();void report(true);await check(true);
      }else if(name==='auto'&&value&&!busy&&canAutoDownload()){
        await download(false);
      }
      emit();
    }
  }catch(e){emit({state:'error',message:name==='rollback'?'没有可恢复的版本。':'操作未完成，请检查本机文件权限。'})}
  return snapshot();
}
module.exports={version,connect,disconnect,canChangeSource,prepareQuit,healthy:()=>runtime?.healthy(),snapshot,subscribe,action,developmentKey};
