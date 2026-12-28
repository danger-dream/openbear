'use strict';
const crypto=require('node:crypto');
const fs=process.versions.electron?require('original-fs'):require('node:fs');
const path=require('node:path');
const MAX=8<<20;
const digest=data=>crypto.createHash('sha256').update(data).digest('hex');
const hash=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const requireValid=ok=>{if(!ok)throw new Error('客户端更新文件不完整或不受信任。')};
function read(file,max){
  const st=fs.lstatSync(file);
  requireValid(st.isFile()&&st.size<=max);
  return fs.readFileSync(file);
}
function decode(value,size){
  requireValid(typeof value==='string'&&value.length===4*Math.ceil(size/3));
  const data=Buffer.from(value,'base64');
  requireValid(data.length===size&&data.toString('base64')===value);
  return data;
}
function version(value){
  const m=typeof value==='string'&&value.length<=64&&/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(dev|beta|rc)\.([1-9]\d*))?$/.exec(value);
  requireValid(m);
  return [BigInt(m[1]),BigInt(m[2]),BigInt(m[3]),['dev','beta','rc',undefined].indexOf(m[4]),BigInt(m[5]||0)];
}
function compare(a,b){
  const x=version(a),y=version(b);
  for(let i=0;i<x.length;i++)if(x[i]!==y[i])return x[i]>y[i]?1:-1;
  return 0;
}
function signed(manifest,signature,trust){
  requireValid(typeof manifest==='string'&&manifest.length<=4096&&typeof signature==='string');
  const m=JSON.parse(manifest);
  const dev=version(m.version)[3]===0;
  const raw=decode(trust.keys[dev?1:0],32);
  requireValid(m.schema===1&&hash(m.sha256)&&Number.isInteger(m.bytes)&&m.bytes>0&&m.bytes<=MAX&&
    m.keyId===digest(raw)&&Number.isSafeInteger(m.runtime)&&m.runtime>=1&&hash(m.runtimeHash)&&compare(m.version,m.runtimeVersion)>=0);
  const key=crypto.createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:raw.toString('base64url')}});
  requireValid(crypto.verify(null,Buffer.from(manifest),key,decode(signature.trim(),64)));
  if(m.runtime!==trust.runtime||m.runtimeHash!==trust.runtimeHash)throw new Error('此版本需要更新客户端基础环境。');
  return m;
}
function inspect(folder,trust){
  requireValid(fs.lstatSync(folder).isDirectory());
  const m=signed(read(path.join(folder,'manifest.json'),4096).toString(),read(path.join(folder,'manifest.sig'),128).toString(),trust);
  const filename=path.join(folder,'core.asar');
  const content=read(filename,m.bytes);
  requireValid(content.length===m.bytes&&digest(content)===m.sha256);
  return {...m,filename};
}
module.exports={fs,MAX,hash,read,decode,version,compare,digest,requireValid,signed,inspect};
