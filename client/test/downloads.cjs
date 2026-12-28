// Electron entry point. Use a fresh, empty OBD_FIXTURE_DIR and a window manager.
const electron=require('electron');
const {app,BrowserWindow,dialog,session,shell,nativeTheme}=electron;
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const {once}=require('node:events');
const {downloadsWindow}=require('../src/downloads.cjs');
const surface=require('../src/surface.cjs');
const {preferences}=require('../src/preferences.cjs');
const {createNavigation}=require('../src/navigation.cjs');
const root=process.env.OBD_FIXTURE_DIR;
if(!root||!path.isAbsolute(root)||fs.readdirSync(root).length)throw Error('Set OBD_FIXTURE_DIR to an empty temp directory');
const profile=path.join(root,'profile'),files=path.join(root,'saved'),documents=path.join(root,'documents');
fs.mkdirSync(profile);fs.mkdirSync(files);fs.mkdirSync(documents);app.setPath('documents',documents);
app.setPath('appData',root);app.setPath('userData',profile);app.setPath('sessionData',profile);app.setPath('downloads',files);
const store=path.join(profile,'downloads.json');
const saved=()=>JSON.parse(fs.readFileSync(store,'utf8'));
const calls=[],counts=[],progress=[],finished=[],meters=[],signals=[],suggestions=[];
let question,failOpen=false,offline=false;
shell.openPath=async file=>{calls.push(['open',file]);return failOpen?'simulated error':''};
shell.showItemInFolder=file=>{calls.push(['reveal',file])};
shell.openExternal=()=>assert.fail('unexpected external launch');
dialog.showMessageBox=async(win,options)=>{question=options;return {response:0}};
const mb=1024*1024;
const route='/api/conversations/chat/artifacts/attachment/content';
const server=http.createServer((req,res)=>{
  if(req.url==='/')return res.end('<!doctype html><title>Fixture</title>');
  if(req.url.startsWith('/api/client/development/')){
    if(req.url.endsWith('/manifest.json')){
      res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':2,
        'Content-Disposition':'attachment; filename="manifest.json"'});
      return res.end('{}');
    }
    res.writeHead(404,{'Content-Type':'application/json'});
    return res.end('{"ok":false,"error":"client_development_unavailable"}');
  }
  assert.ok(req.url.startsWith(route));
  if(offline)return res.destroy();
  res.setHeader('Content-Type','application/octet-stream');
  res.setHeader('Content-Disposition','attachment; filename=suggested.bin');
  if(req.url.includes('known-size'))res.setHeader('Content-Length',8*mb);
  res.write(Buffer.alloc(mb));
  reply=res;
});
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(check){
  for(let i=0;i<150;i++){const result=await check();if(result)return result;await wait(40)}
  throw Error('Timed out: '+check);
}
let main,win,manager,reply,target,dark=false;
const settings={recording:()=>false,shortcut:()=> 'CommandOrControl+,',open:()=>{}};
function windowFor(options,preload,extra,child){
  assert.equal(child,true);
  assert.ok(!win||win.isDestroyed(),'one local window');
  win=new BrowserWindow({frame:false,show:false,transparent:true,backgroundColor:'#00000000',autoHideMenuBar:true,...options,
    webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,backgroundThrottling:false,
      preload:path.resolve(__dirname,'../src',preload),...extra}});
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('preload-error',(_,__,error)=>{throw error});
  win.webContents.on('console-message',details=>{if(details.level==='error')throw Error(details.message)});
  return win;
}
const read=code=>win.webContents.executeJavaScript(code);
const web=code=>main.webContents.executeJavaScript(code,true);
const exists=selector=>read(`!!document.querySelector(${JSON.stringify(selector)})`);
const visible=()=>win&&!win.isDestroyed()&&win.isVisible();
async function click(selector){
  win.focus();await until(()=>win.isFocused());
  const point=await read(`(()=>{const button=document.querySelector(${JSON.stringify(selector)});button.scrollIntoView({block:'nearest'});
    const r=button.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()`);
  for(const type of ['mouseDown','mouseUp'])win.webContents.sendInputEvent({type,...point,button:'left',clickCount:1});
  await wait(100);
}
async function checkCorners(label){
  const image=await win.webContents.capturePage();
  const {width,height}=image.getSize();
  const pixels=image.toBitmap({scaleFactor:1});
  const alpha=(x,y)=>pixels[(y*width+x)*4+3];
  for(const x of [0,width-1])for(const y of [0,height-1]){
    assert.ok(alpha(x,y)<=8,`${label} corner ${x},${y}: alpha=${alpha(x,y)}`);
  }
  assert.equal(alpha(Math.floor(width/2),height-2),255,`${label} content`);
}
async function capture(name,width,height){
  if(width)win.setSize(width,height);
  await wait(180);
  assert.ok(await read(`document.querySelector('main').scrollWidth<=innerWidth&&[...document.querySelectorAll('button')].every(b=>
    !b.offsetWidth||b.offsetWidth>=32&&b.offsetHeight>=32&&b.getBoundingClientRect().right<=innerWidth)`));
  assert.ok(await read(`[...document.querySelectorAll('.filename')].every(el=>el.scrollWidth<=el.clientWidth+1)`));
  if(name.startsWith('progress-')||name.startsWith('undo-')){
    const undo=name.startsWith('undo-');
    const selectors=undo?['#count','#undo','body']:['.filename','.meta','[data-action=open]','#active .status','main'];
    const styles=await read(`${JSON.stringify(selectors)}.map(selector=>{
      const el=document.querySelector(selector),s=getComputedStyle(el);return [s.fontSize,s.fontWeight,s.lineHeight,s.color,s.backgroundColor]})`);
    const fonts=[['14px','500','22px'],['12px','400','18px'],['13px','500','20px']];
    assert.deepEqual(styles.slice(0,undo?2:3).map(s=>s.slice(0,3)),undo?fonts.slice(1):fonts);
    const light=color=>color.match(/\d+/g).reduce((n,v,i)=>n+[.2126,.7152,.0722][i]*(v/255<=.04045?v/3294.6:((v/255+.055)/1.055)**2.4),.05);
    const bg=light(styles.at(-1)[4]);
    for(const style of styles.slice(0,-1))assert.ok(Math.max(light(style[3])/bg,bg/light(style[3]))>=4.5);
  }
  fs.writeFileSync(path.join(root,name+'.png'),(await win.webContents.capturePage()).toPNG());
  if(process.platform==='linux')await checkCorners(name);
}
const startBlob=size=>web(`{const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([new Uint8Array(${size})]));
  a.download='original.bin';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);void 0}`);
async function blob(name,size){
  target=path.join(files,name);
  await startBlob(size);
  await until(()=>finished.some(([file,state])=>file===target&&state==='completed'));
  assert.equal(fs.statSync(target).size,size);
  if(visible())await until(()=>read(`document.querySelector('#records .filename')?.textContent===${JSON.stringify(name)}`));
  return target;
}
async function stream(name,known=true){
  target=path.join(files,name);reply=null;
  const count=manager.count();
  await web(`window.open('${route}?token=fixture-private&${known?'known-size':'chunked'}');void 0`);
  await until(()=>manager.count()===count+1&&reply);
  if(visible())await until(()=>read(`document.querySelector('#active .filename')?.textContent===${JSON.stringify(name)}`));
  return reply;
}
async function run(){
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  const ses=session.fromPartition('downloads-test');
  ses.setPermissionRequestHandler((_,__,allow)=>allow(false));ses.setPermissionCheckHandler(()=>false);
  main=new BrowserWindow({show:false,width:840,height:640,webPreferences:{session:ses,sandbox:true,contextIsolation:true}});
  const setProgress=main.setProgressBar.bind(main);
  main.setProgressBar=value=>{progress.push(value);setProgress(value)};
  const navigation=createNavigation({electron,origin,isActive:()=>true,openViewer:()=>new BrowserWindow({show:false})});
  navigation.attach(main);await main.loadURL(origin+'/');main.show();main.focus();await until(()=>main.isFocused());
  const create=()=>downloadsWindow({windowFor,settings,prefs:preferences(app),dark:()=>dark,main:()=>main,
    changed:()=>{counts.push(manager.count());signals.push(manager.progress())},
    moved:()=>{meters.push(manager.progress());signals.push(manager.progress())}});
  manager=create();manager.attach(ses);manager.attach(ses);
  assert.equal(ses.listenerCount('will-download'),1);
  assert.equal(surface.rules('downloads').historyLimit,100);
  assert.deepEqual(manager.progress(),{received:0,total:0,completedAt:0});
  for(const name of ['..','../escape','..\\escape','/absolute','C:\\hidden','note.txt:stream','nul.txt','x\0y','abc\u202etxt','a'.repeat(256)]){
    assert.equal(manager.prepareSave(main.webContents,{name,directory:'downloads'}),false);
  }
  assert.equal(manager.prepareSave(main.webContents,{name:'safe.txt',directory:files}),false);
  const stale=origin+'/api/client/development/'+'b'.repeat(64)+'/core.asar';
  let rejected=false;
  ses.once('will-download',(event,item)=>{
    rejected=event.defaultPrevented;
    if(!rejected)event.preventDefault();
  });
  assert.equal(await manager.development(main.webContents,stale,{},'core.asar',()=>true),false);
  assert.ok(rejected&&!visible()&&!fs.existsSync(store),'a withdrawn asset must not be saved as a JSON file');
  const valid=stale.replace('core.asar','manifest.json');
  assert.equal(manager.prepareSave(main.webContents,{name:'wrong.bin',directory:'documents'}),true);
  ses.once('will-download',(event,item)=>{
    assert.equal(item.getFilename(),'manifest.json');
    assert.ok(!item.getSaveDialogOptions().defaultPath,'ordinary hints never rename a validated development download');
    event.preventDefault(); // Simulate closing the native save dialog; no files or history.
  });
  assert.equal(await manager.development(main.webContents,valid,{},'manifest.json',()=>true),true);
  // Only this fixture chooses a path, after the manager has observed the unmodified item.
  function choose(_event,item,wc){
    assert.equal(item.getSavePath(),'');
    assert.ok(manager.busy(),'pending Save dialogs are also interrupted by restarting');
    assert.equal(wc===main.webContents,item.getURL().startsWith('blob:'));
    assert.equal(item.getSaveDialogOptions().title,'保存文件');
    assert.equal(manager.progress().completedAt,0,'opening a new Save dialog clears the previous success');
    suggestions.push(item.getSaveDialogOptions().defaultPath||'');
    item.setSavePath(target);
    item.once('done',(_,state)=>finished.push([item.getSavePath(),state]));
  }
  ses.on('will-download',choose);
  const first=Date.now();
  const hint={name:'会议纪要.txt',directory:'documents'};
  assert.equal(manager.prepareSave(main.webContents,hint),true);
  assert.equal(manager.prepareSave(main.webContents,hint),false,'no second reservation for the same window');
  const file=await blob('项目设计评审会议纪要_需求说明与待办事项_v1.3.14.txt',12400);
  assert.equal(suggestions.at(-1),path.join(documents,hint.name));
  assert.deepEqual(fs.readdirSync(documents),[],'only the path explicitly chosen by the user is written');
  assert.equal(win,undefined,'a completed file must not create a download window');
  assert.equal(saved().length,1);
  assert.equal(manager.progress().completedAt,saved()[0].time,'a fast download must report success even without intermediate progress');
  assert.ok(manager.progress().completedAt>=first&&manager.progress().completedAt<=Date.now());
  assert.deepEqual(signals.at(-1),manager.progress(),'a fast download must publish its result');
  assert.ok(main.isFocused());
  manager.open();const history=win;manager.open();await until(()=>win.isFocused());
  assert.equal(win,history,'repeated opens use a single window');
  assert.equal(await web('typeof downloads'),'undefined');
  assert.notEqual(win.webContents.session,ses);
  assert.equal(manager.prepareSave(win.webContents,hint),false);
  assert.equal(await read('typeof require+typeof obd+typeof downloads.open'),'undefinedundefinedundefined');
  assert.equal(calls.length,0);
  await capture('first-download');
  assert.ok(await read(`document.querySelector('[data-action=reveal] span').innerText==='定位'`));
  dark=true;manager.publish();await capture('first-download-dark');dark=false;manager.publish();
  await read(`document.querySelector('[data-action=open]').click()`);await wait(60);assert.equal(calls.length,0);
  const {x,y}=electron.screen.getDisplayMatching(win.getBounds()).workArea;
  await read(`document.querySelector('[data-action=open]').click();document.querySelector('[data-action=reveal]').click()`);
  await wait(80);assert.deepEqual(calls,[],'script clicks must not launch anything');
  await click('[data-action=open]');await click('[data-action=reveal]');
  assert.deepEqual(calls,[['open',file],['reveal',file]]);
  main.focus();await until(()=>main.isFocused());
  let raised=0;
  const showInactive=win.showInactive.bind(win);
  win.showInactive=()=>{raised++;showInactive()};
  await blob('海边的日落.png',1847300);assert.equal(suggestions.at(-1),'','suggestions are single use');
  assert.equal(manager.prepareSave(main.webContents,{name:'评审.pdf',directory:'ask'}),true);
  await blob('产品设计评审.pdf',2897040);assert.equal(suggestions.at(-1),'评审.pdf');
  assert.equal(raised,0,'background history must not be raised by a new download');
  assert.ok(main.isFocused()&&!win.isFocused());
  manager.open();await until(()=>win.isFocused());assert.equal(win,history);
  win.setBounds({x:x+86,y:y+110,width:510,height:410});await wait(90);
  const historyBounds=win.getBounds();
  for(const type of ['keyDown','keyUp'])win.webContents.sendInputEvent({type,keyCode:'W',modifiers:[process.platform==='darwin'?'meta':'control']});
  await until(()=>win.isDestroyed());main.focus();await until(()=>main.isFocused());
  manager.open();await until(()=>win.isFocused());
  const owner=main.getBounds();
  const anchored={...historyBounds,x:owner.x+owner.width-historyBounds.width-16,y:owner.y+owner.height-historyBounds.height-16};
  assert.deepEqual(win.getBounds(),anchored,
    'download history keeps its own size and opens at the lower right of the workspace');
  win.close();await until(()=>win.isDestroyed());main.focus();await until(()=>main.isFocused());
  const archive='项目资料归档_第十二期_设计源文件与会议录音_2026-12-20.zip';
  const closed=win;
  const pending=await stream(archive);
  assert.equal(win,closed,'a transfer must not create a download window');
  await until(()=>progress.at(-1)===.125);
  pending.write(Buffer.alloc(2*mb));
  await until(()=>progress.at(-1)===.375);
  assert.deepEqual(meters.at(-1),{received:3*mb,total:8*mb,completedAt:0});
  assert.ok(main.isFocused()&&win.isDestroyed());
  manager.open();await until(()=>win.isFocused());
  await until(()=>read('document.querySelector("progress")?.value===37'));
  const reloaded=once(win.webContents,'did-finish-load');win.webContents.reload();await reloaded;
  await until(()=>read('document.querySelector("progress")?.value===37'));
  assert.equal(manager.count(),1,'reloading history must reconnect to the same transfer');
  assert.equal(await read(`getComputedStyle(document.querySelector('header')).webkitAppRegion`),'drag');
  assert.deepEqual(win.getBounds(),anchored,'reloading history should keep its workspace placement');
  dark=false;manager.publish();await capture('progress-light');
  dark=true;manager.publish();await capture('progress-dark',488,406);
  await capture('narrow-dark',390,390);
  dark=false;manager.publish();await capture('narrow-light',340,390);
  win.setSize(488,406);
  const chunked=await stream('会议资料内部存档_项目验收与原始素材_备份编号_00384',false);
  await until(()=>progress.at(-1)===2);
  assert.ok(await exists('progress:indeterminate'));
  assert.equal(manager.progress().total,0);
  await until(()=>read(`document.querySelector('#active .detail').textContent==='1 MB'`));
  await capture('concurrent');
  await click('[data-action=cancel]');
  await until(()=>finished.some(([file,state])=>file===target&&state==='cancelled'));
  assert.equal(manager.count(),1);assert.equal(progress.at(-1),.375);
  assert.deepEqual(manager.progress(),{received:3*mb,total:8*mb,completedAt:0});
  assert.ok(!fs.existsSync(target));chunked.end();
  assert.deepEqual(counts.slice(-3),[1,2,1]);
  if(process.platform!=='darwin'){
    await click('[data-action=max]');await until(()=>win.isMaximized());
    await click('[data-action=max]');await until(()=>!win.isMaximized());
    await click('[data-action=min]');await until(()=>win.isMinimized());
    manager.open();await until(()=>win.isFocused()&&!win.isMinimized());
    await click('[data-action=close]');
  }else win.close();
  await until(()=>win.isDestroyed());
  assert.equal(manager.count(),1);
  pending.end(Buffer.alloc(5*mb));await until(()=>manager.count()===0);
  assert.ok(win.isDestroyed(),'closing the window must not cancel a download or cause it to pop up again');
  assert.equal(progress.at(-1),-1);assert.equal(fs.statSync(path.join(files,archive)).size,8*mb);
  const completedAt=saved()[0].time;
  assert.deepEqual(manager.progress(),{received:0,total:0,completedAt});
  assert.deepEqual(signals.at(-1),manager.progress());
  assert.equal(manager.prepareSave(main.webContents,hint),true);
  await wait(5100);
  assert.equal(manager.progress().completedAt,completedAt,'the view, not the transfer, times out its checkmark');
  ses.off('will-download',choose);
  ses.once('will-download',(event,item)=>{
    assert.ok(!item.getSaveDialogOptions().defaultPath,'expired hint');
    assert.equal(manager.progress().completedAt,0);
    event.preventDefault();
  });
  await startBlob(1);await until(()=>!manager.progress().completedAt);
  assert.equal(meters.at(-1).completedAt,0);
  assert.ok(!/fixture-private|https?:|blob:|original.bin|suggested.bin/.test(JSON.stringify(saved())));
  if(process.platform!=='win32')assert.equal(fs.statSync(store).mode&0o777,0o600);
  manager.detach();manager.detach();assert.equal(ses.listenerCount('will-download'),0);
  manager=create();manager.attach(ses);ses.on('will-download',choose);manager.open();await until(visible);
  await until(()=>read(`document.querySelectorAll('#records li').length===5`));
  await capture('history');
  assert.ok(await read(`document.querySelector('#records .filename').lastChild.textContent.endsWith('2026-12-20.zip')`));
  dark=true;manager.publish();await capture('history-narrow',340,432);
  assert.ok(await read(`!document.querySelector('[data-action=reveal] span').offsetWidth&&document.querySelector('[data-action=reveal]').title.includes('文件夹')`));
  assert.ok(await read(`document.querySelector('#records li:nth-child(2) .filename').lastChild.textContent.endsWith('00384')`));
  dark=false;manager.publish();win.setSize(488,432);await wait(100);
  fs.unlinkSync(path.join(files,archive));await click('[data-action=open]');
  await until(()=>exists('[data-state=missing]'));assert.equal(calls.length,2);
  await capture('missing');
  await click('[data-action=remove]');assert.equal(saved().length,4);
  const binary=await blob('升级工具.exe',38100);
  assert.ok(!await exists('#records li:first-child [data-action=open]'));
  await click('[data-action=reveal]');assert.deepEqual(calls.at(-1),['reveal',binary]);
  if(process.platform!=='win32'){
    const marked=await blob('脚本.txt',48);fs.chmodSync(marked,0o700);
    await click('[data-action=open]');assert.equal(calls.length,3);assert.ok(!await exists('#records li:first-child [data-action=open]'));
  }
  failOpen=true;await click('[data-action=open]');assert.ok(await read(`document.getElementById('feedback').textContent.includes('无法直接打开')`));
  const broken=await stream('中断的下载.txt');offline=true;broken.destroy();
  await until(()=>manager.count()===0);assert.equal(saved()[0].state,'interrupted');offline=false;
  assert.equal(manager.progress().completedAt,0);
  const cancelled=await stream('取消的下载.txt');await click('[data-action=cancel]');
  await until(()=>manager.count()===0);cancelled.end();
  assert.equal(saved()[0].state,'cancelled');assert.equal(manager.progress().completedAt,0);
  assert.ok(!manager.busy());await until(()=>exists('#feedback[hidden]'));
  await stream('未完成的下载.txt');const batch=saved();
  // The preceding signed UI revision has no undo button and still asks.
  await read(`document.querySelector('#clear').dataset.action='clear'`);
  await click('#clear');assert.match(question.detail,/不会删除文件/);assert.deepEqual(saved(),batch);
  question=null;manager.publish();await until(()=>exists('#clear[data-action=clearUndoable]'));
  await read(`document.querySelector('#clear').click()`);await wait(70);assert.deepEqual(saved(),batch);
  await click('#clear');assert.deepEqual(saved(),[]);assert.equal(manager.count(),1);assert.ok(manager.busy());
  assert.equal(question,null);assert.ok(await exists('#undo:not([hidden])'));
  assert.ok(fs.existsSync(file)&&fs.existsSync(binary));
  await capture('undo-light');dark=true;manager.publish();await capture('undo-dark',390,390);
  await capture('undo-narrow',340,350);
  const undoPoint=await read(`(()=>{const r=document.querySelector('#undo').getBoundingClientRect();return {x:Math.floor(r.x+8),y:Math.floor(r.y+8)}})()`);
  win.webContents.sendInputEvent({type:'mouseMove',...undoPoint});await until(()=>exists('#undo:hover'));
  await read(`document.querySelector('#undo').click()`);await wait(70);assert.deepEqual(saved(),[]);
  const newest=await blob('清空之后.txt',60);const nextRecord=saved()[0];assert.equal(nextRecord.file,newest);
  await click('#undo');assert.deepEqual(saved(),[nextRecord,...batch]);assert.ok(await exists('#undo[hidden]'));
  await click('#clear');await read(`document.querySelector('#undo').focus()`);
  for(const type of ['keyDown','keyUp'])win.webContents.sendInputEvent({type,keyCode:'Space'});
  await until(()=>exists('#undo[hidden]'));assert.deepEqual(saved(),[nextRecord,...batch]);
  assert.equal(manager.count(),1);assert.equal(question,null);
  await click('#clear');assert.deepEqual(saved(),[]);assert.ok(fs.existsSync(newest));
  manager.detach();await until(()=>win.isDestroyed());await until(()=>finished.at(-1)[1]==='cancelled');
  assert.equal(manager.count(),0);assert.equal(progress.at(-1),-1);assert.equal(ses.listenerCount('will-download'),1);
  ses.off('will-download',choose);manager=create();dark=null;nativeTheme.themeSource='dark';manager.open();await until(visible);
  await until(()=>read(`document.documentElement.classList.contains('dark')&&!document.getElementById('empty').hidden`));
  assert.ok(await exists('#undo[hidden]'),'undo must not cross a closed window or session');
  await capture('empty-dark');nativeTheme.themeSource='light';
  await until(()=>read(`!document.documentElement.classList.contains('dark')`));await capture('empty-light');
  // Swap only the front-end policy. The manager and the open window stay live.
  const rules=surface.rules,base=rules('downloads');
  const next={...base,historyLimit:1,save:{...base.save,directory:'documents',name:'source',conflict:{suffix:' ({n})'}}};
  surface.rules=key=>key==='downloads'?next:rules(key);
  manager.attach(ses);ses.on('will-download',choose);
  try{
    const existing=path.join(documents,'original.bin');fs.writeFileSync(existing,'keep');
    const prior=await blob('第一份.txt',13);
    assert.equal(suggestions.at(-1),path.join(documents,'original (1).bin'));
    assert.equal(fs.readFileSync(existing,'utf8'),'keep');
    assert.ok(manager.prepareSave(main.webContents,{name:'忽略建议.txt',directory:'downloads'}));
    await click('#clear');assert.ok(await exists('#undo:not([hidden])'));
    const latest=await blob('第二份.txt',17);
    assert.ok(await exists('#undo[hidden]'),'newest records must retain their place at the cap');
    assert.equal(suggestions.at(-1),path.join(files,'original.bin'));
    assert.deepEqual(saved().map(row=>row.file),[latest]);assert.ok(fs.existsSync(prior));
    assert.equal(await read(`document.querySelectorAll('#records li').length`),1);
  }finally{surface.rules=rules;ses.off('will-download',choose)}
  manager.detach();navigation.clear();main.destroy();
}
let ended=false;
function end(error){
  if(ended)return;ended=true;
  if(error)console.error(error);else console.log('PASS: live attachment and blob downloads, local clicks, history, progress, cancellation, themes and window lifecycle');
  server.close();app.exit(error?1:0);
}
process.on('uncaughtException',end);process.on('unhandledRejection',end);
setTimeout(()=>end(Error('downloads timeout')),45000);
app.whenReady().then(run).then(()=>end(),end);
