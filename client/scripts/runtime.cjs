'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const root=path.resolve(__dirname,'..');
const sha=data=>crypto.createHash('sha256').update(data).digest('hex');
const canonical=data=>JSON.stringify(data,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)
  ?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);

// The installed launcher compares the wire hash literally. Only the reviewed
// compatibility inputs of the 0.2.0 launcher inherit its pre-split identity.
const legacy=new Map([
  ['6436afafa64d31c79a146358d7da94fc6cd33597bc86a47007432d321d74e430',
   '2a7abb3955b66d6fc7c8ddf5842a1f5e44ad19c5929cb44644f0db963a55c866'],
]);

function read(name){
  const file=path.resolve(root,name);
  if(!fs.lstatSync(file).isFile())throw new Error('Invalid runtime input: '+name);
  return fs.readFileSync(file);
}
function runtimeInputs(){
  const {name,productName,desktopName,devDependencies,dependencies,optionalDependencies}=JSON.parse(read('package.json'));
  const {packages}=JSON.parse(read('package-lock.json'));
  const electron=devDependencies.electron;
  if(!electron||!packages['node_modules/electron'])throw Error('Missing pinned Electron');
  // Do not let version bumps or installer-only tooling enter the loader ABI.
  const locked=Object.fromEntries(Object.entries(packages).filter(([name,p])=>
    name==='node_modules/electron'||(name&&!p.dev)));
  const keys=[...read('../app/update/client_key.py').toString().matchAll(/RELEASE_KEY\s*=\s*['"]([A-Za-z0-9+/=]{44})['"]/g)];
  if(keys.length!==1)throw Error('Expected one pinned RELEASE_KEY');
  const key=Buffer.from(keys[0][1],'base64');
  if(key.length!==32||key.toString('base64')!==keys[0][1])throw Error('Invalid RELEASE_KEY');
  const inputs={
    'app/update/client_key.py':sha(key),
    'client/RUNTIME_VERSION':sha(read('RUNTIME_VERSION')),
    'client/package.json':sha(canonical({name,productName,desktopName,electron,dependencies,optionalDependencies})),
    'client/package-lock.json':sha(canonical(locked)),
  };
  const dir=path.join(root,'runtime');
  if(!fs.lstatSync(dir).isDirectory())throw Error('Invalid runtime directory');
  for(const name of fs.readdirSync(dir,{recursive:true})){
    const rel='runtime/'+name.split(path.sep).join('/');
    if(/\.test\.|\.md$/.test(name)||fs.lstatSync(path.join(root,rel)).isDirectory())continue;
    inputs['client/'+rel]=sha(read(rel));
  }
  return inputs;
}
function runtimeHash(){
  const digest=sha(canonical(runtimeInputs()));
  return legacy.get(digest)??digest;
}
if(require.main===module)console.log(process.argv[2]==='--inputs'?canonical(runtimeInputs()):runtimeHash());
module.exports={runtimeHash};
