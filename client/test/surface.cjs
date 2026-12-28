// Real signatures and an isolated profile. No local signing identity or online controller.
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {desktopFiles,identity}=require('../../web/desktopFiles.cjs');
const surface=require('../src/surface.cjs');
const {windowOptions}=require('../src/frame.cjs');
const {updateLabel}=require('../src/menus.cjs');
const {normalize}=require('../src/notices.cjs');
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'obd-surface-'));
const keys=[0,1].map(()=>crypto.generateKeyPairSync('ed25519'));
const trust={keys:keys.map(k=>Buffer.from(k.publicKey.export({format:'jwk'}).x,'base64url').toString('base64')),dev:true};
const origin='https://test.example';
const profile={directory,account:'one',trust:()=>trust};
const area={x:0,y:0,width:1680,height:980};
const width=()=>windowOptions('downloads',area).width;
function variant(change,key=0){
  const files=desktopFiles();
  const edit=(name,fn)=>{
    const file=`rules/${name}.json`,data=JSON.parse(files.get(file));
    fn(data);files.set(file,Buffer.from(JSON.stringify(data)));
  };
  change(files,edit);
  const id=identity(files);
  const data=Buffer.from(JSON.stringify({build:id,files:Object.fromEntries([...files.keys()].sort().map(k=>[k,files.get(k).toString('base64')])),schema:1}));
  const signature=crypto.sign(null,Buffer.concat([Buffer.from('OpenBear Desktop Web UI\0v1\0'),data]),keys[key].privateKey);
  const bytes=Buffer.from(JSON.stringify({body:data.toString('base64'),signature:signature.toString('base64')}));
  return {id,bytes,session:{fetch:async(url,options)=>{
    assert.equal(url,`${origin}/assets/desktop-${id}.json`);assert.equal(options.redirect,'error');assert.equal(options.credentials,'omit');
    return new Response(bytes);
  }}};
}
async function run(){
  const baseline=width(),file=surface.file('settings.html'),entry=surface.text('chrome.js');
  const receive=v=>surface.refresh(v.id,v.session,origin);
  const v=variant((files,edit)=>{
    edit('windows',r=>r.windows.downloads.width=baseline+20);
    edit('downloads',r=>r.save.directory='documents');
    edit('settings',r=>r.controller.push({id:'extra',title:'新分区'}));
    edit('commands',r=>r.update=[{text:'新版菜单'}]);
    edit('notices',r=>r.activity.types.completed.body='新版通知');
    files.set('ui/chrome.js',Buffer.from(entry+'\n// Second build'));
  });
  let changes=0;
  const stop=surface.onChange(()=>changes++);
  surface.connect(profile);
  assert.equal(await receive(v),true);
  assert.equal(changes,1);assert.equal(width(),baseline+20);
  assert.equal(surface.rules('downloads').save.directory,'documents');
  assert.equal(surface.rules('settings').controller.at(-1).id,'extra');
  assert.equal(updateLabel({}),'新版菜单');
  assert.equal(normalize({conversationUuid:'chat',kind:'completed',version:1}).body,'新版通知');
  assert.notEqual(surface.file('settings.html'),file);assert.notEqual(surface.text('chrome.js'),entry);
  assert.equal(await receive(v),false);assert.equal(changes,1);
  surface.connect({...profile,account:'two'});assert.equal(width(),baseline);
  surface.connect(profile);assert.equal(width(),baseline+20);
  const dev=variant((_,edit)=>edit('windows',r=>r.windows.downloads.width=baseline+30),1);
  assert.equal(await receive(dev),true);assert.equal(width(),baseline+30);
  trust.dev=false;surface.channelChanged();assert.equal(width(),baseline);
  assert.equal(await receive(dev),false);
  const changed=JSON.parse(v.bytes);changed.signature=Buffer.alloc(64).toString('base64');
  assert.throws(()=>surface.verify(Buffer.from(JSON.stringify(changed)),trust));
  assert.throws(()=>surface.verify(v.bytes,trust,dev.id));
  assert.throws(()=>surface.verify(variant(f=>f.delete('ui/notice.html')).bytes,trust));
  assert.throws(()=>surface.verify(variant(f=>f.set('ui/../bad.js',Buffer.from('bad'))).bytes,trust));
  assert.equal(await surface.refresh(v.id,{fetch:()=>new Response(Buffer.alloc((2<<20)+1))},origin),false);
  assert.equal(await receive(v),true);
  const failed=variant(f=>f.delete('ui/notice.html'));
  assert.equal(await receive(failed),false);assert.equal(width(),baseline+20);
  const cache=path.join(directory,'desktop-ui');
  for(const name of fs.readdirSync(cache))fs.writeFileSync(path.join(cache,name),'partial');
  surface.connect(profile);assert.equal(width(),baseline);
  const slow=receive(v);surface.reset();assert.equal(await slow,false);assert.equal(width(),baseline);
  stop();
  console.log('Desktop UI: signed Web changes, profile separation, cache restoration and offline fallback OK');
}
run().catch(err=>{console.error(err);process.exitCode=1}).finally(()=>{surface.close();fs.rmSync(directory,{recursive:true,force:true})});
