'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const root=path.resolve(__dirname,'..');
function runtimeHash(){
  const {devDependencies,dependencies,name,productName,desktopName}=require('../package.json');
  const files=['RUNTIME_VERSION','scripts/package.cjs','scripts/runtime.cjs','pair/install.sh','pair/install.ps1','../app/update/client_key.py'];
  for(const dir of ['runtime','extension']){
    for(const name of fs.readdirSync(path.join(root,dir),{recursive:true})){
      const rel=dir+'/'+name.split(path.sep).join('/');
      if(rel.startsWith('extension/test/')||/\.test\.|\.md$/.test(name))continue;
      const stat=fs.lstatSync(path.resolve(root,rel));
      if(stat.isDirectory())continue;
      if(!stat.isFile())throw new Error('Invalid runtime input: '+rel);
      files.push(rel);
    }
  }
  const hash=crypto.createHash('sha256');
  hash.update(JSON.stringify({name,productName,desktopName,electron:devDependencies.electron,dependencies}));
  for(const file of files.sort())hash.update('\0'+file+'\0').update(crypto.createHash('sha256').update(fs.readFileSync(path.resolve(root,file))).digest());
  return hash.digest('hex');
}
if(require.main===module)console.log(runtimeHash());
module.exports={runtimeHash};
