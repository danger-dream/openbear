'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const schema=1;
const context=Buffer.from('OpenBear Desktop Web UI\0v1\0');
const maximum=2*1024*1024;
const digest=b=>crypto.createHash('sha256').update(b).digest('hex');
const component=/^(?:ui\/[a-z][a-z0-9-]*\.(?:html|css|js)|rules\/[a-z][a-z0-9-]*\.json|\.generated\/(?:theme\.css|icon\.png))$/;
const packaged=path.resolve(__dirname,'..');
function development(){
  const {desktopFiles}=require('../../web/desktopFiles.cjs');
  const files=desktopFiles(),hash=crypto.createHash('sha256');
  for(const [key,bytes] of files)hash.update(key).update(bytes);
  const root=path.join(__dirname,'../.generated/dev-ui',hash.digest('hex').slice(0,16));
  if(!fs.existsSync(root))materialize(root,files);
  return root;
}
const builtin=fs.existsSync(path.join(packaged,'offline'))?packaged:development();
const pages=root=>root===packaged?'offline':'ui';
const listeners=new Set();
const offline={root:builtin,rules:new Map(),id:builtin===packaged?fs.readFileSync(path.join(builtin,'.generated/surface.id'),'utf8'):null};
let current=offline,scope,serial=0;
function file(name){return path.join(current.root,pages(current.root),name)}
function text(name){return (current.files?.get('ui/'+name)||fs.readFileSync(file(name))).toString('utf8')}
function rules(key){
  if(!current.rules.has(key))current.rules.set(key,JSON.parse(fs.readFileSync(path.join(current.root,'rules',key+'.json'),'utf8')));
  return current.rules.get(key);
}
function status(documentFile){
  return {builtin:current===offline,development:current.signer===1,changed:documentFile!==file('settings.html')};
}
function onChange(listener){listeners.add(listener);return ()=>listeners.delete(listener)}
function select(surface){
  if(current.root===surface.root)return;
  const previous=current;
  current=surface;
  try{for(const changed of listeners)changed()}
  catch(error){current=previous;throw error}
}
function verify(bytes,trust,id){
  if(!Buffer.isBuffer(bytes)||bytes.length>maximum||!trust?.keys)throw Error('Invalid UI resource');
  const {body,signature}=JSON.parse(bytes);
  if(typeof body!=='string'||typeof signature!=='string'||signature.length!==88)throw Error('Invalid UI signature');
  const raw=Buffer.from(body,'base64');
  const signed=Buffer.concat([context,raw]);
  const sig=Buffer.from(signature,'base64');
  // A development installation never lends its channel's trust to a retail install.
  const signer=trust.keys.findIndex((key,i)=>{
    if(!key||i>1||i===1&&!trust.dev)return false;
    const pub=crypto.createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:Buffer.from(key,'base64').toString('base64url')}});
    return crypto.verify(null,signed,pub,sig);
  });
  if(signer<0)throw Error('Untrusted UI');
  const data=JSON.parse(raw);
  if(data.schema!==schema||!/^([a-f0-9]{16})$/.test(data.build)||id&&id!==data.build||!data.files||Array.isArray(data.files))throw Error('Incompatible UI');
  const files=new Map(),rules=new Map();
  for(const [name,value] of Object.entries(data.files)){
    if(!component.test(name)||typeof value!=='string'||files.size>=96)throw Error('Invalid UI input');
    const content=Buffer.from(value,'base64');
    if(!content.length)throw Error('Empty UI file');
    files.set(name,content);
    if(name.startsWith('rules/'))rules.set(path.basename(name,'.json'),JSON.parse(content));
  }
  // Newer pages can add resources, but must still supply the current contract.
  for(const dir of ['ui','rules','.generated'])for(const name of fs.readdirSync(path.join(builtin,dir==='ui'?pages(builtin):dir))){
    const key=dir+'/'+name;
    if(component.test(key)&&!files.has(key))throw Error('Incomplete UI');
  }
  return {files,rules,signer,id:data.build,digest:digest(bytes)};
}
function materialize(root,files){
  const parent=path.dirname(root);
  fs.mkdirSync(parent,{recursive:true,mode:0o700});
  const tmp=fs.mkdtempSync(path.join(parent,'.ui-'));
  try{
    for(const [key,bytes] of files){
      const target=path.join(tmp,key);
      fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
      fs.writeFileSync(target,bytes,{mode:0o600,flag:'wx'});
    }
    try{fs.renameSync(tmp,root)}catch(e){if(!fs.existsSync(root))throw e}
  }finally{fs.rmSync(tmp,{force:true,recursive:true})}
}
let scratch;
function reset(){
  ++serial;
  scope=null;
  select(offline);
}
function close(){
  ++serial;
  scope=null;
  if(scratch)try{fs.rmSync(scratch,{recursive:true,force:true})}catch{}
  scratch=null;
}
function activate(bytes,trust,id){
  const next=verify(bytes,trust,id);
  // Never execute scripts from the persistent cache. Recreate the exact
  // verified files in this process's private directory, pinned per window.
  scratch??=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'obd-ui-'));
  const root=path.join(scratch,next.digest);
  if(!fs.existsSync(root))materialize(root,next.files);
  select({root,id:next.id,rules:next.rules,files:next.files,signer:next.signer});
}
const receipts=cache=>[cache,cache+'.previous',cache+'.public'];
async function cacheFiles(directory){
  const folder=path.join(directory,'desktop-ui');
  const entries=await fs.promises.readdir(folder,{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return [];throw e});
  return entries.filter(d=>d.isFile()&&/^[a-f0-9]{64}\.json(?:\.(?:previous|public))?$/.test(d.name)).map(d=>path.join(folder,d.name));
}
async function cacheBytes(directory){
  const sizes=await Promise.all((await cacheFiles(directory)).map(async file=>(await fs.promises.lstat(file)).size));
  return sizes.reduce((n,size)=>n+size,0);
}
async function clearCache(directory){
  ++serial;
  // Active windows reference the verified scratch copy, never these disk receipts.
  for(const file of await cacheFiles(directory))await fs.promises.rm(file,{force:true});
}
function connect({directory,account,trust}){
  reset();
  const policy=trust?.();
  if(!policy?.keys)return;
  const cache=path.join(directory,'desktop-ui',digest(account)+'.json');
  scope={cache,trust,dev:!!policy.dev};
  restore();
}
function receipt(file){
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.size>maximum)throw Error('Invalid UI receipt');
  return fs.readFileSync(file);
}
function cachedSigner(file,policy){
  try{return verify(receipt(file),policy).signer}catch{return -1}
}
function restore(id){
  const {cache,trust}=scope;
  for(const file of receipts(cache))try{
    activate(receipt(file),file===cache+'.public'?{...trust(),dev:false}:trust(),id);
    scope.last=file;
    return true;
  }catch{} // A truncated file or a different trust channel cannot replace the fallback.
  return false;
}
function channelChanged(id){
  const dev=!!scope?.trust().dev;
  if(!scope||scope.dev===dev)return false;
  ++serial;
  scope.dev=dev;
  // Recheck only this account's receipts. Turning development off must not
  // discard the last public UI; turning it on may restore the advertised build.
  if(scope.dev)restore(id);
  else if(current.signer===1&&!restore())select(offline);
  return true;
}
async function refresh(id,session,origin){
  const attempt=++serial;
  if(!scope||typeof id!=='string'||!/^[a-f0-9]{16}$/.test(id))return false;
  const {trust,cache}=scope;
  if(id===offline.id){
    // The built-in revision has no cache file of its own. Retaining the old
    // one would undo a rollback the next time this account starts offline.
    const changed=current.root!==offline.root;
    select(offline);
    for(const file of receipts(cache))try{fs.rmSync(file,{force:true})}catch{}
    scope.last=null;
    return changed;
  }
  if(current.id===id)return false;
  try{
    const url=new URL(`/assets/desktop-${id}.json`,origin);
    const res=await session.fetch(url.href,{credentials:'omit',redirect:'error',signal:AbortSignal.timeout(2200)});
    if(res.status!==200||!res.body||Number(res.headers.get('content-length'))>maximum)return false;
    const parts=[];
    let size=0;
    for await(const part of res.body){
      size+=part.byteLength;
      if(attempt!==serial||size>maximum)return false;
      parts.push(part);
    }
    if(attempt!==serial)return false;
    const data=Buffer.concat(parts);
    activate(data,trust(),id);
    const temp=cache+'.'+crypto.randomUUID();
    try{
      fs.mkdirSync(path.dirname(cache),{recursive:true,mode:0o700});
      fs.writeFileSync(temp,data,{flag:'wx',mode:0o600});
      const [,previous,pinned]=receipts(cache);
      // Keep the immediate predecessor for a damaged latest download. Pin
      // the displaced public receipt separately so disabling development can
      // still restore it. Never rotate a failed read over a working fallback.
      const signer=cachedSigner(cache,trust());
      if(signer>=0&&(scope.last===cache||current.signer===1&&signer===0)){
        if(cachedSigner(previous,trust())===0)fs.renameSync(previous,pinned);
        fs.renameSync(cache,previous);
      }
      fs.renameSync(temp,cache);scope.last=cache;
    }catch{try{fs.unlinkSync(temp)}catch{}}
    return true;
  }catch{return false}
}
module.exports={file,text,rules,status,onChange,verify,connect,refresh,reset,close,channelChanged,cacheBytes,clearCache};
