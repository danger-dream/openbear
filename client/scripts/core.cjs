'use strict';
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const vm=require('node:vm');
const asar=require('@electron/asar');
const root=path.resolve(__dirname,'..');

async function pack(dest,version){
  require('./assets.cjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'obd-core-'));
  try{
    const files=[];
    for(const name of ['.generated','src','ui','pair']){
      const parent=path.join(root,name);
      if(!fs.lstatSync(parent).isDirectory())throw new Error('Invalid input directory: '+name);
      const allowed={'.generated':/^(icon\.png|theme\.css)$/,src:/^[\w.-]+\.cjs$/,pair:/^index\.cjs$/,ui:/^[\w.-]+\.(css|html|js|svg|png)$/}[name];
      for(const file of fs.readdirSync(parent).sort()){
        if(!allowed.test(file))continue;
        const input=path.join(parent,file);
        if(!fs.lstatSync(input).isFile())throw new Error('Invalid input: '+input);
        if(file.endsWith('.cjs'))new vm.Script(fs.readFileSync(input,'utf8'),{filename:input});
        files.push(path.join(name,file));
      }
    }
    for(const required of ['src/main.cjs','src/accounts.cjs','src/updates.cjs','src/bridge.cjs','ui/login.html','pair/index.cjs','.generated/icon.png']){
      if(!files.includes(path.normalize(required)))throw new Error('Missing '+required);
    }
    for(const file of files){
      const output=path.join(dir,file);
      fs.mkdirSync(path.dirname(output),{recursive:true});
      fs.writeFileSync(output,fs.readFileSync(path.join(root,file)),{mode:0o644});
    }
    // Offline fallback for first launch and pre-SDK controllers. Its source of
    // truth and normal refresh path are Web, never the host input fingerprint.
    const {desktopFiles,identity}=require('../../web/desktopFiles.cjs');
    const fallback=desktopFiles();
    fs.writeFileSync(path.join(dir,'.generated/surface.id'),identity(fallback));
    for(const [name,data] of fallback){
      if(name.startsWith('.generated/'))continue;
      const output=path.join(dir,name.replace(/^ui\//,'offline/'));
      fs.mkdirSync(path.dirname(output),{recursive:true});
      if(name.endsWith('.js'))new vm.Script(data.toString('utf8'),{filename:name});
      fs.writeFileSync(output,data,{mode:0o644});
    }
    const {name,productName,main}=require('../package.json');
    fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({name,productName,version,main})+'\n');
    await asar.createPackageWithOptions(dir,dest,{dot:true});
    const meta=JSON.parse(asar.extractFile(dest,'package.json'));
    if(meta.version!==version||!asar.extractFile(dest,meta.main).length)throw new Error('Invalid core');
  }finally{fs.rmSync(dir,{recursive:true,force:true})}
}
pack(process.argv[2],process.argv[3]).catch(e=>{console.error(e);process.exitCode=1});
