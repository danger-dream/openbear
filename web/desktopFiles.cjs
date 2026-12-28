'use strict';
const fs=require('node:fs');
const path=require('node:path');

// A desktop surface is a front-end resource, not a Node or Electron application.
function desktopFiles(root=__dirname){
  const files=new Map();
  const put=(name,source)=>{
    if(!fs.lstatSync(source).isFile())throw Error('Invalid desktop input: '+name);
    files.set(name,fs.readFileSync(source));
  };
  for(const [dir,allowed] of [['rules',/^[a-z][a-z0-9-]*\.json$/],['ui',/^[a-z][a-z0-9-]*\.(?:js|css|html)$/]]){
    const base=path.join(root,'desktop',dir);
    if(!fs.lstatSync(base).isDirectory())throw Error('Invalid desktop directory');
    for(const name of fs.readdirSync(base).sort()){
      if(!allowed.test(name))throw Error('Unexpected desktop file '+name);
      put(dir+'/'+name,path.join(base,name));
      if(dir==='rules')JSON.parse(files.get(dir+'/'+name));
    }
  }
  const logo=fs.readFileSync(path.join(root,'src/components/BearLogo.vue'),'utf8').match(/src="(\/assets\/brand\/[\w.-]+\.png)"/)[1];
  put('.generated/icon.png',path.join(root,'public',logo));
  put('.generated/theme.css',path.join(root,'src/theme-tokens.css'));
  return files;
}
function identity(files){
  const body=Object.fromEntries([...files.keys()].sort().map(name=>[name,files.get(name).toString('base64')]));
  return require('node:crypto').createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0,16);
}
function desktopSurface(build){
  let id;
  return {
    name:'openbear-desktop-pages',apply:'build',
    buildStart(){
      id=identity(desktopFiles());
      // Release builds attach the signature outside the build container. A
      // web-only checkout does not need a signing identity or a Python venv.
      if(!build.version.includes('-dev.'))return;
      const root=path.dirname(__dirname);
      const python=path.join(root,'.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python');
      const signer=path.join(root,'scripts/desktop_surface.py');
      if(!fs.existsSync(python)||!fs.existsSync(signer))return;
      const source=require('node:child_process').execFileSync(python,['-B',signer],{
        cwd:root,encoding:'utf8',maxBuffer:3<<20,env:{HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE,PATH:process.env.PATH},
      }).trim();
      if(!source)return;
      if(JSON.parse(Buffer.from(JSON.parse(source).body,'base64')).build!==id)throw Error('Desktop UI inputs changed');
      this.emitFile({type:'asset',fileName:`assets/desktop-${id}.json`,source});
    },
    transformIndexHtml(){return [{tag:'meta',attrs:{name:'openbear-desktop',content:id},injectTo:'head'}]},
  };
}
module.exports={desktopFiles,identity,desktopSurface};
