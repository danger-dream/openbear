'use strict';
const path=require('node:path');
const {randomBytes}=require('node:crypto');
const {fs,MAX,hash,read,decode,version,compare,digest,requireValid,signed,inspect}=require('./verify.cjs');

function json(file,max=16384){
  try{return JSON.parse(read(file,max).toString())}catch{return null}
}
function write(file,data){
  const tmp=file+'.'+randomBytes(12).toString('hex');
  try{
    fs.writeFileSync(tmp,JSON.stringify(data)+'\n',{flag:'wx',mode:0o600,flush:true});
    fs.renameSync(tmp,file);
  }finally{fs.rmSync(tmp,{force:true})}
}
// The node's strict identity schema has no origin field. Bind the random install ID
// to the selected controller locally, without changing the node or report protocol.
function deviceKey(origin,device,installId){
  return digest(JSON.stringify([origin,device.serverId,device.enrolledAtMs,installId]));
}
function sameDevice(a,b){
  return a&&b&&a.serverId===b.serverId&&a.enrolledAtMs===b.enrolledAtMs;
}
function store(root,factory,trust){
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  const directory=path.join(root,'cores');
  fs.mkdirSync(directory,{recursive:true,mode:0o700});
  requireValid(fs.lstatSync(directory).isDirectory());
  const desktopFile=path.join(root,'desktop.json');
  const stateFile=path.join(root,'core-state.json');
  const identityFile=path.join(root,'client-identity.json');
  const inbox=path.join(root,'core-inbox.json');
  const canDev=!!trust.keys[1];
  const initial=json(stateFile)||{};
  const state={current:trust.factory,previous:'',pending:'',pendingFrom:'',binding:'',trial:'',blocked:'',dev:canDev,auto:initial.auto!==false};
  if(initial.runtimeHash===trust.runtimeHash){
    for(const name of ['current','previous','pending','pendingFrom','binding','trial','blocked'])if(hash(initial[name]))state[name]=initial[name];
    state.dev=canDev&&initial.dev!==false;
  }
  state.runtimeHash=trust.runtimeHash;
  let running,notice='';
  function save(change){
    const next={...state,...change};
    if(!next.pending)next.pendingFrom='';
    write(stateFile,next);Object.assign(state,next);
  }
  function get(id){
    if(!hash(id))return null;
    try{
      const meta=inspect(id===trust.factory?factory:path.join(directory,id),trust);
      if(meta.sha256===id)return meta;
    }catch{}
    return null;
  }
  function cleanup(){
    const keep=new Set([running?.sha256,state.current,state.previous,state.pending,state.trial]);
    for(const item of fs.readdirSync(directory,{withFileTypes:true})){
      if(!item.isDirectory()||!hash(item.name)||keep.has(item.name))continue;
      const dir=path.join(directory,item.name);
      for(const name of ['core.asar','manifest.sig','manifest.json'])fs.rmSync(path.join(dir,name),{force:true});
      try{fs.rmdirSync(dir)}catch{}
    }
  }
  function source(){
    // Only missing fields in a legacy profile inherit the last workspace. An
    // explicit empty updateOrigin (or unreadable preferences) denies all sources.
    const cfg=json(desktopFile,4<<20)||{};
    const {updateOrigin=cfg.origin,deviceOrigin=cfg.origin,device}=cfg;
    let origin='';
    try{
      const url=new URL(updateOrigin);
      if(url.origin===updateOrigin&&(url.protocol==='https:'||url.protocol==='http:'&&
          /^(?:localhost|\[::1\]|127\.[0-9.]+)$/.test(url.hostname)))origin=updateOrigin;
    }catch{}
    if(Array.isArray(cfg.workspaces)&&!cfg.workspaces.some(row=>row?.origin===origin))origin='';
    // Honor the no-resume fence even if the process exited between saving
    // logout and removing the marker (the origin-only partition in policy.cjs).
    const paired=origin&&origin===deviceOrigin&&!cfg.accounts?.['persist:obd-'+digest(origin)]?.signedOut&&
      typeof device?.serverId==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(device.serverId)&&
      Number.isSafeInteger(device.enrolledAtMs)&&device.enrolledAtMs>0;
    return {origin,device:paired?device:null};
  }
  function stage(envelope,expected='',manual=false,origin,device=null){
    const selected=source();
    requireValid(origin&&origin===selected.origin&&(!device||sameDevice(device,selected.device)));
    const {manifest,signature,core}=envelope;
    const m=signed(manifest,signature,trust);
    requireValid(!expected||m.sha256===expected);
    if(!state.dev&&version(m.version)[3]===0)throw Error('没有开启开发构建。');
    if(!manual&&state.blocked===m.sha256)throw Error('已跳过上次启动失败或已回退的版本。');
    const current=running||get(state.current)||get(trust.factory);
    if(current&&compare(m.version,current.version)<0)throw Error('不能自动安装较旧版本。');
    const pending=get(state.pending);
    if(pending&&compare(m.version,pending.version)<0)throw Error('已有较新的版本在等待启用。');
    const bytes=decode(core,m.bytes);
    requireValid(digest(bytes)===m.sha256);
    if(m.sha256===current?.sha256)return current;
    const dest=path.join(directory,m.sha256);
    if(!get(m.sha256)){
      const temp=fs.mkdtempSync(path.join(directory,'.receiving-'));
      try{
        fs.writeFileSync(path.join(temp,'core.asar'),bytes,{mode:0o600,flush:true});
        fs.writeFileSync(path.join(temp,'manifest.json'),manifest,{mode:0o600});
        fs.writeFileSync(path.join(temp,'manifest.sig'),signature,{mode:0o600});
        inspect(temp,trust);
        if(fs.existsSync(dest)){
          requireValid(fs.lstatSync(dest).isDirectory());
          for(const f of ['core.asar','manifest.json','manifest.sig'])fs.rmSync(path.join(dest,f),{force:true});
          fs.rmdirSync(dest);
        }
        fs.renameSync(temp,dest);
      }finally{fs.rmSync(temp,{recursive:true,force:true})}
    }
    save({pending:m.sha256,pendingFrom:device?state.binding:digest(origin),blocked:manual?'':state.blocked});
    return m;
  }
  function bound(marker,{origin,device}){
    return sameDevice(marker,device)&&marker.runtimeHash===trust.runtimeHash&&marker.runtime===trust.runtime&&
      /^[0-9a-f]{32}$/.test(marker.installId)&&state.binding===deviceKey(origin,device,marker.installId);
  }
  function reverting(){return state.pending&&!state.pendingFrom&&state.blocked===state.current&&state.pending===state.previous}
  function pendingAllowed(){
    const selected=source();
    return selected.origin&&(state.pendingFrom===digest(selected.origin)||
      state.pendingFrom===state.binding&&bound(json(identityFile),selected));
  }
  function receive(){
    const selected=source();
    if(!bound(json(identityFile),selected)){
      try{identity(null)}catch{}
      return false;
    }
    if(!fs.existsSync(inbox))return false;
    const claim=inbox+'.'+randomBytes(8).toString('hex');
    try{
      fs.renameSync(inbox,claim);
      const msg=json(claim,Math.ceil(MAX*4/3)+16384),marker=json(identityFile);
      requireValid(!reverting()&&bound(marker,selected)&&sameDevice(marker,msg)&&marker.installId===msg.installId);
      stage(msg,'',false,selected.origin,selected.device);return true;
    }catch(e){notice='未采用远程准备的更新，仍使用本机版本。';return false}
    finally{try{fs.unlinkSync(claim)}catch{}}
  }
  function identity(device,origin){
    const selected=device&&source();
    if(!selected||origin!==selected.origin||!sameDevice(device,selected.device)){
      try{if(state.binding)save({binding:''})}
      finally{fs.rmSync(identityFile,{force:true});fs.rmSync(inbox,{force:true})}
      return null;
    }
    const {serverId,enrolledAtMs}=device;
    const old=json(identityFile);
    const installId=bound(old,selected)?old.installId:randomBytes(16).toString('hex');
    const binding=deviceKey(origin,device,installId);
    if(state.binding!==binding)save({binding});
    const data={serverId,enrolledAtMs,installId,version:running.version,sha256:running.sha256,
      runtime:trust.runtime,runtimeHash:trust.runtimeHash,dev:state.dev};
    const marker={...data,keys:trust.keys};
    if(JSON.stringify(old)!==JSON.stringify(marker))write(identityFile,marker);
    return {...data,pending:get(state.pending)?.version||''};
  }
  function choose(){
    // An unacknowledged trial cannot become the default on the next launch.
    if(state.trial){
      save({blocked:state.trial,trial:'',pending:''});notice='上次更新未能正常启动，已恢复到可用版本。';
    }
    // Check already-staged downloads as well as the inbox, before loading any
    // core. An explicit local rollback is independent of controller availability.
    if(state.pending&&!reverting()&&!pendingAllowed()){
      save({pending:''});notice='更新来源已改变，已保留原版本。';
    }
    receive();
    const builtin=get(trust.factory);
    // Reinstalling with the same runtimeHash can replace the old factory files
    // without touching the user profile. Reconcile *before* attempting a trial.
    const olderThanFactory=m=>builtin&&compare(m.version,builtin.version)<0;
    let current=get(state.current);
    if(!current||olderThanFactory(current)){
      const previous=!current&&state.previous!==state.blocked&&get(state.previous);
      if(!current)notice='本地版本不可用，已切换到可用版本。';
      current=previous&&!olderThanFactory(previous)?previous:builtin;
      requireValid(current);save({current:current.sha256,previous:''});
    }else if(state.previous&&builtin){
      const previous=get(state.previous);
      if(!previous||olderThanFactory(previous))save({previous:''});
    }
    const next=get(state.pending);
    if(state.pending&&(!next||next.sha256===state.current||next.sha256===state.blocked||olderThanFactory(next)||
        !reverting()&&compare(next.version,current.version)<0)){
      if(!next)notice='更新文件校验未通过，已保留原版本。';
      save({pending:''});
    }
    if(state.pending){
      save({trial:next.sha256,pending:''});running=next;
    }else running=current;
    return running;
  }
  function healthy(){
    if(state.trial&&state.trial===running?.sha256)save({current:state.trial,previous:state.current,trial:''});
    try{cleanup()}catch{}
  }
  function rollback(){
    const previous=get(state.previous);
    if(!previous||state.trial)throw Error('没有可恢复的上一版本。');
    save({pending:previous.sha256,pendingFrom:'',blocked:state.current});
  }
  function configure(name,value){
    requireValid((name==='auto'||name==='dev'&&canDev)&&typeof value==='boolean');
    const target=get(state.pending);
    save({[name]:value,...(name==='dev'&&!value&&target&&version(target.version)[3]===0?{pending:''}:{})});
  }
  return {choose,healthy,rollback,configure,stage,identity,receive,get,canDev,state,trust,compare,updateOrigin:()=>source().origin,
    get notice(){return notice},get running(){return running}};
}
module.exports={store};
