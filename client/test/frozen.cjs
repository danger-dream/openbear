// Usage: OBD_FIXTURE_DIR=<empty> OBD_TEST_CORE=<core.asar> electron test/frozen.cjs
// Run the same client against two signed front-end revisions, without changing user profiles.
'use strict';
const {app,BrowserWindow,Tray,dialog,globalShortcut}=require('electron');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {once}=require('node:events');
const crypto=require('node:crypto');
const assert=require('node:assert/strict');
const original=require('original-fs');
const root=process.env.OBD_FIXTURE_DIR,core=process.env.OBD_TEST_CORE;
if(!path.isAbsolute(root)||!path.isAbsolute(core)||!core.endsWith('.asar')||fs.readdirSync(root).length)throw Error('Need empty fixture directory and core.asar');
const profile=path.join(root,'profile');fs.mkdirSync(profile);
for(const name of ['appData','userData','sessionData','downloads','documents'])app.setPath(name,profile);
const note=text=>fs.appendFileSync(path.join(root,'steps.log'),text+'\n');
const hash=data=>crypto.createHash('sha256').update(data).digest('hex');
const fingerprint=()=>hash(original.readFileSync(core));
const baseline=fingerprint(),pid=process.pid;
const panel=path.join(core,'offline');
const modern=fs.existsSync(panel);
const signing=crypto.generateKeyPairSync('ed25519');
const trust={keys:[Buffer.from(signing.publicKey.export({format:'jwk'}).x,'base64url').toString('base64')]};
let menu,bindings=new Map();
const setContext=Tray.prototype.setContextMenu;
Tray.prototype.setContextMenu=function(value){menu=value;return setContext.call(this,value)};
globalShortcut.register=(key,handler)=>{bindings.set(key,handler);return true};
globalShortcut.unregister=key=>bindings.delete(key);
dialog.showMessageBox=async()=>({response:0});
const initial=Date.now();
function revision(){
  const files={};
  for(const [prefix,base] of [['ui',panel],['rules',path.join(core,'rules')],['.generated',path.join(core,'.generated')]]){
    for(const name of fs.readdirSync(base).sort()){
      if(name.endsWith('.id'))continue;
      let value=fs.readFileSync(path.join(base,name));
      if(prefix==='rules'){
        const rule=JSON.parse(value);
        if(name==='windows.json')Object.assign(rule.windows.downloads,{width:586,height:444,position:{x:0,y:0,offsetX:42,offsetY:62},memoryKey:'second'});
        if(name==='downloads.json')rule.save.directory='documents';
        if(name==='commands.json'){
          rule.common.push({label:'新前端命令',command:'downloads'});
          rule.shortcuts.global.command='downloads';
        }
        if(name==='notices.json')rule.activity.types.completed.body='第二版通知';
        if(name==='settings.json')rule.local.find(i=>i.id==='general').title='第二版通用';
        value=Buffer.from(JSON.stringify(rule));
      }
      if(name==='chrome.js')value=Buffer.from(String(value)+"\ndocument.body.dataset.frozen='second';");
      files[prefix+'/'+name]=value.toString('base64');
    }
  }
  const id=hash(JSON.stringify(Object.fromEntries(Object.keys(files).sort().map(k=>[k,files[k]])))).slice(0,16);
  const data=Buffer.from(JSON.stringify({files,build:id,schema:1}));
  const sig=crypto.sign(null,Buffer.concat([Buffer.from('OpenBear Desktop Web UI\0v1\0'),data]),signing.privateKey);
  return {id,bytes:JSON.stringify({body:data.toString('base64'),signature:sig.toString('base64')})};
}
let second=false,assetRequests=0,requests=0,stream,done=false;
const v=modern?revision():null;
const server=http.createServer((req,res)=>{
  if(req.url.startsWith('/api/auth/')){
    res.writeHead(200,{'Content-Type':'application/json'});
    return res.end('{"ok":true,"mode":"controller","chatId":111}');
  }
  if(req.url==='/files/task'){
    requests++;stream=res;
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':8388608,'Content-Disposition':'attachment; filename="sample.txt"'});
    res.write(Buffer.alloc(1024*1024,65));return;
  }
  if(v&&req.url===`/assets/desktop-${v.id}.json`){
    assetRequests++;res.writeHead(200,{'Content-Type':'application/json'});
    setTimeout(()=>res.end(v.bytes),900);return;
  }
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
  res.end(`<!doctype html><title>OpenBear</title>${second?`<meta name="openbear-desktop" content="${v.id}">`:''}<style>html,body,#app{background:#eee;height:100%;margin:0}</style><div id="app"><div class="app-main"><div class="console-header">OpenBear</div></div></div><a download href="/files/task">文件</a>`);
});
function end(error){
  if(done)return;
  done=true;
  const log=error?String(error.stack||error):'PASS '+process.platform;
  note(log);
  if(error)console.error(log);
  if(modern)require(path.join(core,'src/surface.cjs')).close();
  server.close();app.exit(error?1:0);
}
process.on('uncaughtException',end);process.on('unhandledRejection',end);
setTimeout(()=>end(Error('frozen timeout')),55000);
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function until(check){for(let n=0;n<150;n++){const v=await check();if(v)return v;await pause(50)}throw Error('missing '+check)}
const js=(win,code)=>win.webContents.executeJavaScript(code,true);
const find=label=>BrowserWindow.getAllWindows().find(w=>!w.isDestroyed()&&w.isVisible()&&w.webContents.getURL().includes(label));
async function picture(win,name){
  await pause(330);
  const image=await win.webContents.capturePage();
  if(image.isEmpty())throw Error('Empty '+name);
  fs.writeFileSync(path.join(root,name+'.png'),image.toPNG());
}
const tray=name=>menu.items.find(item=>item.label.startsWith(name)).click();
const close=win=>{win.close();return until(()=>win.isDestroyed())};
async function run(){
  const origin='http://127.0.0.1:'+server.address().port;
  const login=await until(()=>find('login.html'));
  note('ready '+(Date.now()-initial)+' ms');
  await picture(login,'login');
  await js(login,`document.querySelector('#origin').value=${JSON.stringify(origin)};document.querySelector('.main').click()`);
  const main=await until(()=>find(origin));await until(()=>login.isDestroyed());
  await until(()=>js(main,`!!document.querySelector('#obd-controls')`));
  if(process.platform==='darwin')assert.deepEqual(main.getWindowButtonPosition(),{x:12,y:13});
  note('main '+JSON.stringify(main.getBounds()));
  const openStart=Date.now();
  tray('客户端设置');
  const settings=await until(()=>find('settings.html'));
  note('open '+(Date.now()-openStart)+' ms');
  await picture(settings,'settings');await close(settings);
  const file=path.join(profile,'sample.txt');
  const saved=new Promise(resolve=>main.webContents.session.once('will-download',(_,item)=>{
    assert.equal(item.getSaveDialogOptions().title,'保存文件');item.setSavePath(file);item.once('done',(_,status)=>resolve(status));
  }));
  await js(main,`document.querySelector('a').click();void 0`);
  await until(()=>js(main,`obd.downloadState().count===1`));
  assert.equal(find('downloads.html'),undefined);
  tray('下载');
  const history=await until(()=>find('downloads.html'));
  const first=history.getBounds();note('download '+JSON.stringify(first));
  await until(()=>js(main,'obd.downloadState().received===1048576'));
  await picture(history,'progress');await close(history);
  if(modern)second=true;
  const loaded=once(main.webContents,'did-finish-load');main.reload();await loaded;
  if(modern){
    await until(()=>assetRequests===1);
    await pause(260);
    assert.equal(await js(main,`document.querySelectorAll('#obd-controls').length`),1,'controls must not wait for the network');
    await until(()=>js(main,`document.body.dataset.frozen==='second'`));
    assert.equal(await js(main,`document.querySelectorAll('#obd-controls').length`),1);
  }
  await until(()=>js(main,`obd.downloadState().count===1`));
  assert.equal(requests,1);
  const transferStart=performance.now();
  stream.end(Buffer.alloc(7*1024*1024,66));assert.equal(await saved,'completed');
  note('flush '+Math.round(performance.now()-transferStart)+' ms');
  await until(()=>js(main,`obd.downloadState().count===0`));
  assert.equal(fs.statSync(file).size,8388608);
  const {partitionFor}=require(path.join(core,'src/policy.cjs'));
  const {workspaces}=JSON.parse(fs.readFileSync(path.join(profile,'desktop.json')));
  const historyFile=workspaces?
    `downloads-${partitionFor(origin).slice('persist:'.length)}.json`:'downloads.json';
  assert.equal(JSON.parse(fs.readFileSync(path.join(profile,historyFile))).length,1);
  assert.equal(find('downloads.html'),undefined);
  const memory=app.getAppMetrics().reduce((sum,item)=>sum+item.memory.workingSetSize,0);
  note('working set '+memory+' KiB');
  note('download + reload OK');
  if(!modern)return end();
  assert.ok(await js(main,'obd.downloadState().completedAt>0'));
  assert.equal(await js(main,'document.body.dataset.frozen'),'second');
  assert.equal(assetRequests,1);
  assert.ok(menu.items.some(item=>item.label==='新前端命令'));
  tray('新前端命令');
  const changed=await until(()=>find('downloads.html'));
  const secondBounds=changed.getBounds();note('second '+JSON.stringify(secondBounds));
  assert.ok(Math.abs(secondBounds.width-586)<=1&&Math.abs(secondBounds.height-444)<=1);
  tray('下载');assert.equal(find('downloads.html'),changed);
  await picture(changed,'changed');await close(changed);
  assert.ok(bindings.size>0);bindings.values().next().value();
  await close(await until(()=>find('downloads.html')));
  tray('客户端设置');
  const next=await until(()=>find('settings.html'));
  assert.ok(await js(next,`document.body.innerText.includes('第二版通用')`));await close(next);
  await js(main,`obd.activity({kind:'completed',title:'测试',version:2,conversationUuid:'test'})`);
  const alert=await until(()=>find('notice.html'));
  assert.equal(await js(alert,`!desktop.login&&!desktop.action&&typeof desktop.notification==='function'`),true);
  assert.ok(await js(alert,`document.body.innerText.includes('第二版通知')`));
  await picture(alert,'notice');
  main.focus();await pause(150);
  if(main.isFocused()){
    const spec={id:'new-view',route:'/notes?mode=sample',title:'前端新窗口',width:620,height:442,x:80,y:72};
    const create=async o=>js(main,`obd.createWindow(${JSON.stringify(o)})`);
    assert.equal(await create({...spec,route:'/api/secret'}),false);
    assert.equal(await create({...spec,route:'https://outside.example/'}),false);
    assert.equal(await create(spec),true);
    const child=await until(()=>find('/notes?mode=sample'));
    const prefix=workspaces?workspaces.find(row=>row.origin===origin).name+' · ':'';
    await until(()=>child.getTitle()===prefix+spec.title);
    assert.ok(Math.abs(child.getBounds().width-620)<=1);await close(child);
    note('SDK create and routing OK');
  }else note('inactive desktop: gesture-only SDK check skipped');
  const registry=require(path.join(core,'src/surface.cjs'));
  assert.equal(registry.rules('downloads').save.directory,'documents');
  const account={directory:profile,account:partitionFor(origin,111),trust:()=>trust};
  registry.connect(account);
  assert.equal(registry.rules('downloads').save.directory,'documents');
  const builtin=fs.readFileSync(path.join(core,'.generated/surface.id'),'utf8');
  assert.equal(await registry.refresh(builtin,main.webContents.session,origin),true);
  assert.equal(registry.rules('downloads').save.directory,'ask');
  registry.connect(account);
  assert.equal(registry.rules('downloads').save.directory,'ask','offline restart must retain the rollback');
  note('offline rollback OK');
  assert.equal(pid,process.pid);assert.equal(fingerprint(),baseline);
  note('same core '+baseline);end();
}
if(modern){
  // Only substitute the in-memory launcher fixture, not any Web behavior or IPC.
  globalThis.__obdRuntime={trust,state:{dev:false},running:{version:require(path.join(core,'package.json')).version},get:()=>null,healthy(){},identity(){},receive(){return false}};
}
require(path.join(core,'src/main.cjs'));
server.listen(0,'127.0.0.1',()=>run().catch(end));
