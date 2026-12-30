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
  const legacy=path.join(root,'failed.json');
  const failures=new Set(),skips=new Set(),waiting=new Set(),cache=new Map(),proofs=new WeakMap();
  let finishing=false;
  function read(file){
    try{
      const st=fs.lstatSync(file);
      if(st.isFile()&&st.size<=512)return JSON.parse(fs.readFileSync(file,'utf8'));
    }catch{}
    return null;
  }
  function write(file,data){
    fs.writeFileSync(file,JSON.stringify(data),{flag:'wx',mode:0o600,flush:true});
  }
  function skip(sha,value){
    valid(hash(sha));
    const marker=path.join(root,'skip-'+sha);
    if(value){
      skips.add(sha);
      try{write(marker,{sha256:sha})}catch{}
    }else if(skips.delete(sha)){
      try{fs.rmSync(marker,{force:true})}catch{}
    }
  }
  function record(sha,failed){
    const marker=path.join(root,'failed-'+sha);
    if(failed){
      failures.add(sha);
      try{write(marker,{sha256:sha})}catch{} // Also idempotent on repeated failures.
    }else{
      failures.delete(sha);
      try{
        fs.rmSync(marker,{force:true});
        if(read(legacy)?.sha256===sha)fs.rmSync(legacy,{force:true});
      }catch{}
    }
  }
  // Only inactive directories go into this index. Their metadata is a hint,
  // never a source of paths, signed manifests, or authorization to install.
  function remember(dir){
    const entry=read(path.join(dir,'cache.json'));
    if(!hash(entry?.key)||!Number.isSafeInteger(entry.time)||Date.now()-entry.time>7*86400000)return remove(dir);
    cache.set(dir,entry);
    // Keep at most two recent payloads (e.g. one public, one development).
    if(cache.size>2){
      const [oldest]=[...cache].sort((a,b)=>a[1].time-b[1].time)[0];
      cache.delete(oldest);remove(oldest);
    }
  }
  function active(dir){
    const pid=read(path.join(dir,'helper.json'))?.pid;
    if(!Number.isInteger(pid)||pid<=0||pid>0x7fffffff||pid===process.pid)return false;
    // Signal 0 checks existence only. A live helper may still be in an OS
    // confirmation dialog; a timeout alone must not remove its input file.
    try{process.kill(pid,0);return true}catch(e){return e.code==='EPERM'}
  }
  function collect(){
    if(!fs.existsSync(root)||!fs.lstatSync(root).isDirectory())return;
    const old=read(legacy)?.sha256;
    if(hash(old))failures.add(old);
    const items=fs.readdirSync(root,{withFileTypes:true});
    for(const item of items){
      if(item.isFile()&&/^failed-[a-f0-9]{64}$/.test(item.name))failures.add(item.name.slice(7));
      if(item.isFile()&&/^skip-[a-f0-9]{64}$/.test(item.name))skips.add(item.name.slice(5));
    }
    for(const item of items){
      if(!item.isDirectory()||!/^update-[A-Za-z0-9]{6}$/.test(item.name))continue;
      const dir=path.join(root,item.name),last=read(path.join(dir,'install.json'));
      if(last&&hash(last.sha256)&&hash(last.factory)){
        const ok=read(path.join(dir,'result.json'))?.ok,matched=last.factory===runtime.trust.factory;
        // A client reopened during authorization still has the old trust
        // root in memory. Only a fresh process can confirm the new factory.
        const pending=typeof ok!=='boolean'&&(!matched&&Date.now()-last.time<5*60000||active(dir));
        if(pending||ok===true&&!matched&&waiting.has(dir)){
          waiting.add(dir);finishing=true;continue;
        }
        waiting.delete(dir);
        record(last.sha256,!matched||ok===false);
        if(matched){remove(dir);continue}
        fs.rmSync(path.join(dir,'install.json'),{force:true});
      }
      remember(dir);
    }
  }
  function inspect(){
    finishing=false;
    try{collect()}catch{}
  }
  inspect();
  function verified({manifest,signature},target,suffix){
    const proof={manifest,signature};
    const asset=Object.freeze(verify(runtime,proof,target,suffix));
    proofs.set(asset,proof);
    return asset;
  }
  function take(key,file,bytes){
    for(const [dir,entry] of cache){
      if(entry.key!==key)continue;
      cache.delete(dir);
      try{
        const saved=path.join(dir,path.basename(file));
        valid(fs.lstatSync(dir).isDirectory());
        const st=fs.lstatSync(saved);
        valid(st.isFile()&&st.nlink===1&&st.size>0&&st.size<=bytes);
        if(process.getuid)valid(st.uid===process.getuid()&&!(st.mode&0o022));
        // Never reuse a previous helper's ready/confirmation/result files.
        fs.renameSync(saved,file);
        return st.size;
      }catch{}finally{remove(dir)}
    }
    return 0;
  }
  async function stage(conn,asset,target,signal,progress,checkpoint){
    const origin=conn.origin,proof=proofs.get(asset);
    const selected=()=>origin&&origin===conn.origin&&runtime.updateOrigin()===origin;
    valid(!finishing&&selected()&&proof);
    verify(runtime,proof,target,asset.suffix);
    signal.throwIfAborted();
    const query=new URLSearchParams({target:target.sha256,installer:asset.suffix,dev:runtime.state.dev?'1':'0'});
    if(runtime.state.dev&&target.devKeyId)query.set('devKeyId',target.devKeyId);
    const url=new URL('/api/client/installer/'+asset.sha256+'?'+query,origin);
    fs.mkdirSync(root,{mode:0o700,recursive:true});
    valid(fs.lstatSync(root).isDirectory());
    const dir=fs.mkdtempSync(path.join(root,'update-'));
    const file=path.join(dir,'OBd-'+asset.version+'-'+asset.suffix);
    const key=digest(origin+'\n'+asset.sha256),total=asset.bytes;
    let output,reader,size=0,saved=0,corrupt=false;
    try{
      write(path.join(dir,'cache.json'),{key,time:Date.now()});
      saved=take(key,file,total);
      output=await fs.promises.open(file,saved?'r+':'wx+',0o600);
      let sum=crypto.createHash('sha256');
      if(saved){
        const st=await output.stat();
        valid(st.isFile()&&st.size===saved&&st.nlink===1);
        const buffer=Buffer.allocUnsafe(1<<20);
        while(size<saved){
          if(checkpoint)await checkpoint();
          signal.throwIfAborted();
          const {bytesRead}=await output.read(buffer,0,Math.min(buffer.length,saved-size),size);
          valid(bytesRead>0);sum.update(buffer.subarray(0,bytesRead));size+=bytesRead;
          progress(size,total,saved===total);
        }
        if(saved===total&&sum.copy().digest('hex')!==asset.sha256){
          await output.truncate(0);saved=size=0;sum=crypto.createHash('sha256');
        }
      }
      if(size<total){
        signal.throwIfAborted();valid(selected());
        const headers={Origin:origin};
        if(size){headers.Range=`bytes=${size}-`;headers['If-Range']=`"${asset.sha256}"`}
        const res=await conn.session.fetch(url.href,{headers,credentials:'include',redirect:'error',cache:'no-store',signal});
        reader=res.body?.getReader();
        const partial=res.status===206,length=res.headers.get('Content-Length');
        corrupt=res.status===416||partial&&(!size||res.headers.get('Content-Range')!==`bytes ${size}-${total-1}/${total}`);
        valid(!corrupt&&reader&&(res.status===200||partial));
        valid(!length||Number(length)===(partial?total-size:total));
        if(!partial&&size){
          // N-1 controllers can ignore Range. Consume this response from zero.
          await output.truncate(0);saved=size=0;sum=crypto.createHash('sha256');
        }
        for(;;){
          if(checkpoint)await checkpoint();
          const {value,done}=await reader.read();
          if(checkpoint)await checkpoint();
          signal.throwIfAborted();
          if(done)break;
          valid(size+value.byteLength<=total);
          for(let n=0;n<value.byteLength;){
            const {bytesWritten}=await output.write(value,n,value.byteLength-n,size+n);
            valid(bytesWritten>0);n+=bytesWritten;
          }
          sum.update(value);size+=value.byteLength;
          progress(size,total);
        }
      }
      if(checkpoint)await checkpoint();
      progress(size,total,true);
      valid(size===total);
      corrupt=sum.digest('hex')!==asset.sha256;
      valid(!corrupt);
      await output.sync();await output.close();output=null;
      signal.throwIfAborted();valid(selected());
    }catch(e){
      try{await reader?.cancel()}catch{}
      try{await output?.close()}catch{}
      if(!corrupt&&(saved||size))remember(dir);else remove(dir);
      throw e;
    }
    let discarded=false,committed=false;
    function discard({keep=false}={}){
      if(discarded||committed)return;
      discarded=true;
      if(keep)remember(dir);else remove(dir);
    }
    async function prepare(relaunch){
      try{
        valid(!discarded&&!committed&&selected());
        verify(runtime,proof,target,asset.suffix);
        valid(await platform.detect()===asset.suffix&&!discarded&&selected());
        const resultPath=path.join(dir,'result.json');
        const launch=await platform.prepare({...asset,dir,file,resultPath,previousFactory:runtime.trust.factory,
          exe:process.execPath,pid:process.pid,relaunch});
        valid(typeof launch==='function'&&!discarded&&selected());
        // Preparing a helper is not an installation attempt. Commit only on
        // will-quit, after the application has confirmed it will really exit.
        return ()=>{
          if(committed)return;
          valid(!discarded&&selected());
          const receipt=path.join(dir,'install.json');
          try{
            write(receipt,{sha256:asset.sha256,factory:asset.coreSha256,time:Date.now()});
            const pid=launch();committed=true;
            if(pid)try{write(path.join(dir,'helper.json'),{pid})}catch{}
          }catch(e){
            record(asset.sha256,true);
            try{fs.rmSync(receipt,{force:true})}catch{}
            throw e;
          }
        };
      }catch(e){
        if(!discarded&&selected())record(asset.sha256,true);
        throw e;
      }
    }
    return {asset,prepare,discard};
  }
  return {stage,skip,skipped:sha=>skips.has(sha),failedFor:sha=>failures.has(sha),get finishing(){if(finishing)inspect();return finishing},verify:verified};
}
module.exports={installer,formats};
