'use strict';
const crypto=require('node:crypto');
const fs=process.versions.electron?require('original-fs'):require('node:fs');
const path=require('node:path');
const hash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const digest=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const formats=['win-x64.exe','mac-arm64.dmg','linux-amd64.deb','linux-x86_64.rpm','linux-x86_64.AppImage',
  'linux-arm64.deb','linux-aarch64.rpm','linux-arm64.AppImage'];
function valid(ok){if(!ok)throw Error('客户端安装包校验未通过。')}
function decode(value,size){
  valid(typeof value==='string'&&value.length===4*Math.ceil(size/3));
  const data=Buffer.from(value,'base64');
  valid(data.length===size&&value===data.toString('base64'));
  return data;
}
function verify(runtime,{manifest,signature},target,suffix){
  valid(formats.includes(suffix)&&typeof manifest==='string'&&Buffer.byteLength(manifest)<=8192&&hash(target.sha256));
  const dev=target.runtimeVersion.includes('-dev.');
  valid(!dev||runtime.canDev&&runtime.state.dev);
  const raw=decode(runtime.trust.keys[dev?1:0],32);
  const key=crypto.createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:raw.toString('base64url')}});
  valid(crypto.verify(null,Buffer.from(manifest),key,decode(signature.trim(),64)));
  const m=JSON.parse(manifest);
  valid(m.schema===1&&m.kind==='openbear-installers'&&m.keyId===digest(raw)&&hash(m.coreSha256)&&
    Number.isInteger(m.runtime)&&m.runtime>0&&m.runtime<=2147483647&&m.runtime===target.runtime&&
    hash(m.runtimeHash)&&m.runtimeHash===target.runtimeHash&&m.runtimeHash!==runtime.running.runtimeHash&&
    m.version===target.runtimeVersion&&runtime.compare(m.version,runtime.running.version)>0&&
    runtime.compare(target.version,m.version)>=0&&target.version.includes('-dev.')===dev&&
    (target.version!==m.version||target.sha256===m.coreSha256));
  const asset=m.files[suffix];
  valid(hash(asset.sha256)&&Number.isSafeInteger(asset.bytes)&&asset.bytes>=1<<20&&asset.bytes<=512<<20);
  return {suffix,version:m.version,sha256:asset.sha256,bytes:asset.bytes,coreSha256:m.coreSha256};
}
function remove(folder){try{fs.rmSync(folder,{recursive:true,force:true})}catch{}}
function installer(app,runtime,platform){
  const root=path.join(app.getPath('userData'),'installers');
  const blocked=path.join(root,'failed.json');
  let failed='',finishing=false;
  function read(file){
    try{
      const st=fs.lstatSync(file);
      if(st.isFile()&&st.size<=512)return JSON.parse(fs.readFileSync(file,'utf8'));
    }catch{}
    return null;
  }
  function collect(){
    if(!fs.existsSync(root)||!fs.lstatSync(root).isDirectory())return;
    failed=read(blocked)?.sha256||'';
    // The next process, not an installer's exit code, confirms the new factory.
    for(const item of fs.readdirSync(root,{withFileTypes:true})){
      if(!item.isDirectory()||!/^update-[A-Za-z0-9]{6}$/.test(item.name))continue;
      const dir=path.join(root,item.name),last=read(path.join(dir,'install.json'));
      if(last&&hash(last.sha256)&&hash(last.factory)){
        if(last.factory!==runtime.trust.factory&&!read(path.join(dir,'result.json'))&&Date.now()-last.time<5*60000){
          // Someone may reopen the old client during the OS approval prompt.
          finishing=true;continue;
        }
        if(last.factory!==runtime.trust.factory){
          failed=last.sha256;
          fs.rmSync(blocked,{force:true});
          fs.writeFileSync(blocked,JSON.stringify({sha256:failed}),{mode:0o600,flag:'wx'});
        }else{failed='';fs.rmSync(blocked,{force:true})}
      }
      remove(dir);
    }
  }
  function inspect(){
    finishing=false;
    try{collect()}catch{}
  }
  inspect();
  async function stage(conn,asset,target,signal,progress,checkpoint){
    const origin=conn.origin;
    const selected=()=>origin&&origin===conn.origin&&runtime.updateOrigin()===origin;
    const query=new URLSearchParams({target:target.sha256,installer:asset.suffix,dev:runtime.state.dev?'1':'0'});
    const url=new URL('/api/client/installer/'+asset.sha256+'?'+query,origin);
    fs.mkdirSync(root,{mode:0o700,recursive:true});
    valid(fs.lstatSync(root).isDirectory());
    const dir=fs.mkdtempSync(path.join(root,'update-'));
    const file=path.join(dir,'OBd-'+asset.version+'-'+asset.suffix);
    let output,reader;
    try{
      output=await fs.promises.open(file,'wx',0o600);
      signal.throwIfAborted();valid(selected());
      const res=await conn.session.fetch(url.href,{headers:{Origin:origin},credentials:'include',redirect:'error',cache:'no-store',signal});
      reader=res.body?.getReader();
      const length=res.headers.get('Content-Length');
      valid(res.status===200&&reader&&(!length||Number(length)===asset.bytes));
      const sum=crypto.createHash('sha256');
      let size=0;
      for(;;){
        if(checkpoint)await checkpoint();
        const {value,done}=await reader.read();
        if(checkpoint)await checkpoint();
        signal.throwIfAborted();
        if(done)break;
        size+=value.byteLength;valid(size<=asset.bytes);
        sum.update(value);await output.writeFile(value);
        progress(size,asset.bytes);
      }
      if(checkpoint)await checkpoint();
      progress(size,asset.bytes,true);
      valid(size===asset.bytes&&sum.digest('hex')===asset.sha256);
      await output.sync();await output.close();output=null;
      signal.throwIfAborted();
      const resultPath=path.join(dir,'result.json');
      const prepare=async relaunch=>{
        valid(await platform.detect()===asset.suffix&&selected());
        const launch=await platform.prepare({...asset,dir,file,resultPath,exe:process.execPath,pid:process.pid,relaunch});
        valid(typeof launch==='function'&&selected());
        const receipt=path.join(dir,'install.json');
        fs.writeFileSync(receipt,JSON.stringify({sha256:asset.sha256,factory:asset.coreSha256,time:Date.now()}),{flag:'wx',mode:0o600,flush:true});
        return launch;
      };
      return {asset,prepare,discard:()=>remove(dir)};
    }catch(e){
      try{await reader?.cancel()}catch{}
      try{await output?.close()}catch{}
      remove(dir);throw e;
    }
  }
  return {stage,get failed(){return failed},get finishing(){if(finishing)inspect();return finishing},
    verify:(envelope,target,suffix)=>verify(runtime,envelope,target,suffix)};
}
module.exports={installer,formats};
