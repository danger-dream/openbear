// Run in Electron against a built web/ and a disposable profile. No live account needed.
'use strict';
const {app,BrowserWindow,dialog}=require('electron');
const fs=require('node:fs'),http=require('node:http'),path=require('node:path');
const assert=require('node:assert/strict');
const web=path.resolve(__dirname,'../../web');
const {WebSocketServer}=require('node:module').createRequire(path.join(web,'package.json'))('ws');
const {createFeatureState,featureApi}=require('../../web/src/featureTogglesFixture.mjs');
const root=process.env.OBD_FIXTURE_DIR,base=path.resolve(process.env.OBD_TEST_WEB||path.join(web,'dist'));
if(!root||!path.isAbsolute(root)||fs.readdirSync(root).length)throw Error('OBD_FIXTURE_DIR must be an empty directory');
const profile=path.join(root,'profile');fs.mkdirSync(profile);
app.setPath('appData',root);app.setPath('userData',profile);app.setPath('sessionData',profile);
const log=s=>fs.appendFileSync(path.join(root,'settings.log'),s+'\n');
const finish=error=>{log(error?String(error.stack||error):'PASS '+process.platform);app.exit(error?1:0)};
process.on('uncaughtException',finish);process.on('unhandledRejection',finish);
setTimeout(()=>finish(Error('settings timeout')),85000);
app.on('web-contents-created',(_,wc)=>{
  wc.on('console-message',details=>{if(details.level==='error')log('error: '+details.message.slice(0,190))});
  wc.on('did-fail-load',(_,code,text)=>log('load: '+code+' '+text));
});
const features=createFeatureState();
const stats={calls:210,ok_count:206,fail_count:4,input_tokens:21790,output_tokens:3160,cache_read_tokens:15470,cost_usd:2.76};
const models=['Atlas','Aspen','Coral'].map((name,i)=>({name,id:name.toLowerCase(),stats,input:['text','image'],contextWindow:400000,maxTokens:128000,
  thinkingLevels:['low','high'],defaultThinkingLevel:'low',cost:{input:i+1,output:3+i,cacheRead:0.25,cacheWrite:0},modelsDev:{}}));
const totals=Object.fromEntries(Object.entries(stats).map(([key,value])=>[key,value*models.length]));
const provider={name:'Demo',enabled:true,protocol:'responses',baseUrl:'https://api.example.org/v1',models,stats:totals};
const template={id:3,name:'观察笔记',content:'# 观测计划\n\n'+Array.from({length:140},(_,i)=>`第 ${i+1} 组观测记录`).join('\n')};
const frontend=JSON.parse(fs.readFileSync(path.join(base,'build-info.json')));
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost'),p=url.pathname;
  if(p.startsWith('/api/')){
    let data='',result;for await(const chunk of req)data+=chunk;
    const params={url,path:p,query:Object.fromEntries(url.searchParams),method:req.method,body:data?JSON.parse(data):{}};
    if(p==='/api/auth/mode'||p==='/api/auth/session')result={authenticated:true,mode:'controller',chatId:123};
    else if(p==='/api/client/update')result={state:'current'};
    else if(p==='/api/system/version')result={frontend,version:frontend.version};
    else if(p==='/api/channels')result={providers:[provider],primaryModel:'Demo/atlas',overview:{stats:totals}};
    else if(p==='/api/channels/Demo')result={provider};
    else if(p==='/api/auth/sessions')result={items:[{id:304,current:true,ip:'127.0.0.1',userAgent:'OpenBearDesktop/1.0'}]};
    else if(p==='/api/memory/templates')result={items:[template]};
    else if(p==='/api/memory/preview')result={prompt:params.body.templateContent};
    else result=(await featureApi(features,params)).json;
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true,...result}));return;
  }
  const file=path.resolve(base,path.extname(p)?'.'+p:'index.html');
  if(!file.startsWith(base+path.sep)||!fs.existsSync(file)){res.writeHead(404);res.end();return}
  const type={'.js':'text/javascript','.html':'text/html','.css':'text/css','.png':'image/png','.svg':'image/svg+xml','.json':'application/json','.woff2':'font/woff2','.wasm':'application/wasm'};
  res.writeHead(200,{'Content-Type':type[path.extname(file)]||'application/octet-stream'});fs.createReadStream(file).pipe(res);
});
let offline=false;
const sockets=new WebSocketServer({server});
sockets.on('connection',(ws,request)=>{
  if(!request.url.startsWith('/api/events/ws'))return;
  let seq=0;
  const snapshot=()=>ws.send(JSON.stringify({type:'snapshot',epoch:'fixture',seq:++seq,items:[],includeArchived:false}));
  if(offline)return ws.close(1012);
  snapshot();ws.on('message',body=>{const message=JSON.parse(body);if(message.type==='ping')ws.send('{"type":"pong"}');else if(message.type==='scope')snapshot()});
});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function until(test,reason){for(let i=0;i<140;i++){const value=await test();if(value)return value;await pause(60)}throw Error('missing '+(reason||test))}
const find=text=>BrowserWindow.getAllWindows().find(w=>w.isVisible()&&w.webContents.getURL().includes(text));
const js=(wc,script)=>wc.executeJavaScript(script);
const wait=(wc,selector)=>until(()=>js(wc,`!!document.querySelector(${JSON.stringify(selector)})?.getClientRects().length`),selector);
async function click(wc,selector){
  await wait(wc,selector);wc.focus();
  const point=await js(wc,`(()=>{const b=document.querySelector(${JSON.stringify(selector)});b.scrollIntoView({block:'nearest'});
    const r=b.getBoundingClientRect();return {x:Math.floor(r.x+r.width/2),y:Math.floor(r.y+r.height/2)}})()`);
  for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({type,...point,button:'left',clickCount:1});
  await pause(105);
}
let questions=0,signouts=0;
dialog.showMessageBox=async(_,options)=>{
  if(options.message.includes('未保存'))questions++;
  if(options.message==='退出当前登录？')signouts++;
  return {response:0};
};
require('../src/main.cjs');
server.listen(0,'127.0.0.1',async()=>{
  const origin='http://127.0.0.1:'+server.address().port;
  const login=await until(()=>find('login.html'));
  await js(login.webContents,`document.querySelector('#origin').value=${JSON.stringify(origin)};document.querySelector('.main').click()`);
  const win=await until(()=>find(origin));win.focus();await until(()=>win.isFocused());
  await click(win.webContents,'.sidebar-footer-settings');
  const settings=await until(()=>find('settings.html')),local=settings.webContents;
  const select=key=>click(local,`[data-section="${key}"]`);
  await until(()=>js(local,`document.querySelector('#connection').dataset.online==='true'`),'online');
  const view=await until(()=>settings.contentView.children.find(v=>v.webContents?.getURL()===origin+'/settings?desktop=1'));
  const panel=view.webContents;
  assert.notEqual(panel.session,local.session);assert.equal(panel.session,win.webContents.session);
  assert.equal(await js(panel,`typeof window.obd==='undefined'&&typeof window.require==='undefined'&&typeof window.settings==='undefined'`),true);
  assert.equal(await js(local,`typeof window.obdSettings`),'undefined');
  assert.deepEqual(await js(local,`Array.from(document.querySelectorAll('nav [data-host]:not([hidden])'),b=>b.textContent)`),
    ['渠道设置','提示词模板','Agent 预设','系统设置','登录设备','系统日志','客户端下载']);
  async function capture(name,visible=true){
    await pause(280);
    const rect=view.getBounds(),[w,h]=settings.getContentSize();
    log(`${name} ${w}x${h} ${JSON.stringify(rect)} visible=${view.getVisible()}`);
    assert.equal(view.getVisible(),visible);
    if(visible){assert.equal(rect.x+rect.width,w);assert.equal(rect.y+rect.height,h)}
    for(const [id,wc] of visible?[['window',local],['panel',panel]]:[['window',local]]){
      const image=await wc.capturePage();assert(!image.isEmpty());
      fs.writeFileSync(path.join(root,`${name}-${id}.png`),image.toPNG());
    }
  }
  await capture('general',false);
  await select('channels');await wait(panel,'.cw-record');await capture('channels');
  assert.equal(await js(panel,`window.obdSettings.developmentFiles()`),null);
  await click(panel,'.cw-record');
  for(const type of ['keyDown','keyUp'])panel.sendInputEvent({type,keyCode:'Down'});
  await wait(panel,'[data-ob-key="model:Demo/aspen"][aria-selected="true"]');
  for(const collapsed of [true,false]){
    for(const type of ['keyDown','keyUp'])panel.sendInputEvent({type,keyCode:'B',modifiers:[process.platform==='darwin'?'meta':'control']});
    await until(()=>js(local,`document.getElementById('sidebar').inert===${collapsed}`),'toggle rail from model list');
  }
  settings.setContentSize(576,560);await until(()=>js(panel,'innerWidth<=590'));await capture('small');
  await click(local,'#navToggle');await select('appearance');await click(local,'[data-theme=dark]');
  settings.setContentSize(1080,740);await wait(local,'[data-section=system-settings]');
  await click(local,'#query');await local.insertText('features.servers');await click(local,'#matches button');
  await wait(panel,'[data-path="features.servers"]');await capture('config');
  for(const [key,title] of [['sessions','登录设备'],['agents','Agent 预设'],['logs','系统日志'],['client','客户端下载']]){
    await select(key);await wait(panel,`.obd-admin[aria-label="${title}"]`);log('opened '+key);
  }
  await select('about');await click(local,'#controllerVersion button');await wait(panel,'.host-product');await capture('version');
  assert.equal(await js(local,`document.querySelector('nav [aria-current=page]').textContent`),'关于与更新');
  await until(()=>js(panel,`document.querySelector('.host-product').innerText.includes(${JSON.stringify(frontend.version)})`),'version on first visit');
  await click(panel,'.host-version header button');await wait(local,'#about');
  await select('templates');await click(panel,'[data-ob-key="template:3"]');await wait(panel,'.tpl-code .monaco-editor');
  await click(panel,'.tpl-code .view-line');await panel.insertText('测试草稿');
  await until(()=>js(panel,`document.querySelector('.tpl-code').innerText.includes('测试草稿')`),'type in template');
  await until(()=>js(panel,`document.querySelector('.tpl-result').innerText.includes('测试草稿')`),'new preview');
  await capture('editor');
  offline=true;for(const ws of sockets.clients)ws.close(1012);
  await wait(local,'#retry');await capture('offline',false);
  await select('notifications');await capture('notices',false);await select('templates');
  offline=false;await click(local,'#retry');await until(()=>view.getVisible(),'manual reconnect');
  await until(()=>js(panel,`document.querySelector('.tpl-code').innerText.includes('测试草稿')`),'restored draft');
  await select('channels');await wait(panel,'[data-ob-key="model:Demo/aspen"][aria-selected="true"]');await capture('restored');
  await select('sessions');await wait(panel,'.current-device button');
  panel.focus();await until(()=>panel.isFocused());
  await panel.executeJavaScript('obdSettings.logout()',true);
  await until(()=>signouts===1,'recent activation alone must not sign out');assert.equal(questions,0);
  await click(panel,'.current-device button');
  await until(()=>questions===1,'check unsaved edits before logging out');
  assert.equal(signouts,1,'a real current-device click only needs the draft warning');
  assert(!win.isDestroyed());assert(!settings.isDestroyed());
  win.focus();await until(()=>win.isFocused());await click(win.webContents,'.sidebar-version');await wait(local,'#about');
  assert.equal(find('settings.html'),settings);await capture('about',false);
  settings.close();await until(()=>questions===2,'draft warning');await pause(150);assert(!settings.isDestroyed());
  finish();
});
