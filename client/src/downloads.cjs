const {app,dialog,screen,shell}=require('electron');
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {pathToFileURL}=require('node:url');
const surface=require('./surface.cjs');
const {windowOptions,bindFrame}=require('./frame.cjs');
const {bindInput}=require('./window-actions.cjs');
const {auxiliaryLayout,showWindow,popupRegion}=require('./main-layout.cjs');
const maxRecords=1000,suggestionLifetime=5000;
function historyLimit(){
  const limit=surface.rules('downloads')?.historyLimit;
  return Number.isSafeInteger(limit)&&limit>=0?Math.min(limit,maxRecords):maxRecords;
}
// Unknown formats (including shortcuts, scripts and installers) are reveal-only.
const documents=new Set(('txt md log json csv pdf docx xlsx pptx odt ods odp png jpg jpeg gif webp bmp heic avif tif tiff '+
  'mp3 wav flac ogg m4a aac mp4 mov webm mkv avi zip 7z rar tar gz').split(' '));
const plainName=name=>name.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'�');
function localPath(file){
  if(typeof file!=='string'||!path.isAbsolute(file)||path.normalize(file)!==file||file.includes('\0'))return false;
  if(process.platform==='win32')return /^[a-z]:\\/i.test(file)&&!file.slice(2).includes(':')&&!/[. ](\\|$)/.test(file);
  return !file.startsWith('//');
}
// A hint is one leaf, never a path, URL, device name or alternate data stream.
function safeName(name){
  if(typeof name!=='string'||!name||name.length>255||Buffer.byteLength(name)>255)return false;
  const leaf=name.normalize('NFKC');
  return leaf===leaf.trim()&&!leaf.endsWith('.')&&leaf===plainName(leaf)&&
    !/[<>:"/\\|?*\u2028\u2029]/.test(leaf)&&!/^(?:con|prn|aux|nul|conin\$|conout\$|com\d|lpt\d) *(?:\.|$)/i.test(leaf);
}
// A conflict rule can suggest a numbered sibling in a known system folder.
// Probe only bounded, validated leaf names, not a directory listing. This is
// not a reservation: the user still chooses the final path and replacements.
function suggestPath(folder,leaf,conflict){
  const original=path.join(folder,leaf),suffix=conflict?.suffix;
  if(typeof suffix!=='string'||suffix.length>64||!suffix.includes('{n}'))return original;
  const {name,ext}=path.parse(leaf);
  try{
    for(let n=0;n<32;n++){
      const candidate=n?name+suffix.replace('{n}',n)+ext:leaf;
      if(!safeName(candidate))break;
      const file=path.join(folder,candidate);
      if(!fs.lstatSync(file,{throwIfNoEntry:false}))return file;
    }
  }catch{} // On lookup failure keep the original system suggestion.
  return original;
}
function saveOptions(item,development,hint){
  const save=surface.rules('downloads')?.save;
  // Never let GTK put the request URL (possibly with credentials) in the title bar.
  const options={title:typeof save?.title==='string'&&save.title.trim()?save.title:app.getName()};
  if(development)return options;
  const directory=hint?.directory&&hint.directory!=='ask'?hint.directory:save?.directory;
  const name=save?.name==='suggested'&&hint?.name;
  if(name)options.defaultPath=name;
  if(directory==='downloads'||directory==='documents'){
    const leaf=name||item.getFilename();
    let folder;
    try{folder=app.getPath(directory)}catch{} // A system folder may be unavailable.
    if(localPath(folder)&&safeName(leaf))options.defaultPath=suggestPath(folder,leaf,save?.conflict);
  }
  return options;
}
function canOpen(entry){
  return entry.file&&!entry.blocked&&entry.name===path.basename(entry.file)&&documents.has(path.extname(entry.name).slice(1).toLowerCase());
}
function record({state,file,name,size,time}){
  if(!['completed','cancelled','interrupted'].includes(state)||!Number.isSafeInteger(time)||!Number.isFinite(new Date(time).getTime()))return;
  if(state!=='completed'||!localPath(file))file=undefined;
  if(file)name=path.basename(file);
  if(typeof name!=='string'||!name||name!==path.basename(name))return;
  return {id:randomUUID(),name:plainName(name),file,state,size:Number.isSafeInteger(size)&&size>0?size:0,time};
}

function downloadsWindow({windowFor,settings,prefs,dark,main,changed,moved,partition,name}){
  const legacy=!partition||prefs.state.downloadsOwner===partition;
  const storage=path.join(app.getPath('userData'),legacy?'downloads.json':`downloads-${partition.slice('persist:'.length)}.json`);
  const tasks=new Map(),requested=new Map(),suggestions=new Map();
  let meter={received:0,total:0,completedAt:0},completedAt=0;
  let history=[],cleared=[],warning='',session,window,windowURL,count=0;
  try{
    // The active surface may arrive after startup. Apply its retention policy
    // to each snapshot and write, not destructively at bootstrap.
    history=JSON.parse(fs.readFileSync(storage,'utf8')).slice(0,maxRecords).filter(Boolean).map(record).filter(Boolean);
  }catch(e){if(e.code!=='ENOENT')warning='read'}
  function save(){
    const limit=historyLimit();
    history=history.slice(0,limit);
    cleared=cleared.slice(0,limit-history.length);
    // Never persist DownloadItem, its source, request headers or session information.
    const data=history.map(({name,file,state,size,time})=>({name,file,state,size,time}));
    const temp=storage+'.'+randomUUID();
    try{
      fs.writeFileSync(temp,JSON.stringify(data),{flag:'wx',mode:0o600});
      fs.renameSync(temp,storage);warning='';
    }catch{
      try{fs.unlinkSync(temp)}catch{}
      warning='save';
    }
  }
  function publish(full=true,terminal=false){
    const active=[];
    let received=0,total=0,unknown=false;
    for(const {id,name,size,bytes,speed} of tasks.values()){
      if(!name)continue; // The system Save dialog hasn't returned a destination yet.
      active.push({id,name,size,bytes,speed});
      received+=bytes;total+=size;if(!size)unknown=true;
    }
    const target=main();
    if((count||active.length)&&target&&!target.isDestroyed())target.setProgressBar(!active.length?-1:unknown?2:Math.min(1,received/total));
    const updated={received,total:unknown?0:total,completedAt};
    const advanced=meter.received!==updated.received||meter.total!==updated.total||meter.completedAt!==completedAt;
    meter=updated;
    if(count!==active.length){count=active.length;changed()}
    else if(advanced||terminal)(moved||changed)();
    if(!windowURL||!window||window.isDestroyed()||window.webContents.getURL()!==windowURL)return;
    const records=full?history.slice(0,historyLimit()).map(entry=>({...entry,openable:!!canOpen(entry)})):undefined;
    window.webContents.send('obd:downloads-state',{active,count,records,cleared:cleared.length,warning,dark:dark(),workspace:name?.()});
  }
  function release(task){
    tasks.delete(task.id);
    task.item.off('updated',task.update);
    task.item.off('done',task.done);
  }
  // Reserve no path and start no request. Bind one short-lived hint to the
  // initiating document; a duplicate must neither queue nor extend it.
  function prepareSave(wc,options){
    if(!session||!wc||wc.isDestroyed()||wc.session!==session||!options||typeof options!=='object'||Array.isArray(options))return false;
    const {name='',directory='ask'}=options;
    if(!['ask','downloads','documents'].includes(directory)||name!==''&&!safeName(name))return false;
    const url=URL.parse(wc.getURL());
    if(!url||!['http:','https:'].includes(url.protocol))return false;
    const previous=suggestions.get(wc),now=performance.now();
    if(previous&&now<previous.expires)return false;
    previous?.drop();
    const timer=setTimeout(drop,suggestionLifetime);
    function navigate(e){if(e.isMainFrame)drop()}
    function drop(){
      clearTimeout(timer);suggestions.delete(wc);
      wc.off('did-start-navigation',navigate);wc.off('destroyed',drop);wc.off('render-process-gone',drop);
    }
    wc.on('did-start-navigation',navigate);wc.once('destroyed',drop);wc.once('render-process-gone',drop);
    suggestions.set(wc,{name,directory,origin:url.origin,expires:now+suggestionLifetime,drop});
    return true;
  }
  function development(wc,url,headers,filename,allowed){
    if(!session||wc.session!==session||requested.has(url))return false;
    return new Promise(resolve=>{
      const timer=setTimeout(()=>finish(false),30000);
      function finish(ok){clearTimeout(timer);requested.delete(url);resolve(ok)}
      requested.set(url,{wc,filename,allowed,finish});
      try{wc.downloadURL(url,{headers})}catch{finish(false)}
    });
  }
  function start(event,item,wc){
    const hint=suggestions.get(wc);
    hint?.drop();
    if(event.defaultPrevented)return;
    const chain=item.getURLChain(),source=chain[0];
    const dev=/^https?:\/\/[^/]+\/api\/client\/development\//.test(source);
    if(dev){
      // Chromium will otherwise offer to save a 404 JSON body as core.asar.
      const request=requested.get(source);
      const ok=!!request&&request.wc===wc&&request.allowed()&&chain.length===1&&
        item.getInitiatorOrigin()===new URL(source).origin&&item.getTotalBytes()>0&&
        item.getContentDisposition()===`attachment; filename="${request.filename}"`;
      request?.finish(ok);
      if(!ok){event.preventDefault();return}
    }
    if(completedAt){completedAt=0;publish(false)}
    const useHint=!dev&&hint&&performance.now()<hint.expires&&item.getInitiatorOrigin()===hint.origin&&
      chain.every(url=>URL.parse(url)?.origin===hint.origin);
    item.setSaveDialogOptions(saveOptions(item,dev,useHint?hint:null));
    const task={id:randomUUID(),item};
    tasks.set(task.id,task);
    // Only Electron's normal Save dialog can authorize a destination.
    function read(){
      const file=item.getSavePath();
      if(file){task.file=file;task.name=plainName(path.basename(file))}
      task.bytes=Math.max(0,item.getReceivedBytes());
      task.size=Math.max(0,item.getTotalBytes());
      task.speed=item.getCurrentBytesPerSecond();
    }
    task.done=(_,state)=>{
      read();release(task);
      if(!task.name)return;
      const time=Date.now();
      const entry=record({state,file:task.file,name:task.name,size:task.bytes,time});
      if(entry){history.unshift(entry);save()}
      // A small file can finish before the first progress event. Report the
      // actual completion instant, not a display duration or a guessed success.
      completedAt=state==='completed'&&!tasks.size?time:0;
      publish(true,true);
    };
    task.update=(_,state)=>{
      if(state==='interrupted'){
        // Chromium may resume or emit done during this dispatch. Never re-enter
        // its DownloadItem observers by cancelling from inside an update.
        setImmediate(()=>{
          if(tasks.has(task.id)&&item.getState()==='interrupted'){
            task.done(null,state);item.cancel();
          }
        });
        return;
      }
      read();
      if(!task.name)return;
      publish(false);
    };
    item.on('updated',task.update);item.on('done',task.done);
    task.update();
  }
  function detach(){
    session?.off('will-download',start);session=null;
    completedAt=0;
    for(const hint of suggestions.values())hint.drop();
    for(const request of requested.values())request.finish(false);
    for(const task of tasks.values()){
      release(task);
      task.item.cancel();
    }
    if(window&&!window.isDestroyed())window.destroy();
    publish();
  }
  function attach(ses){
    if(session===ses)return;
    if(session)detach();
    session=ses;session.on('will-download',start);
  }
  const trusted=win=>window===win&&!win.isDestroyed()&&win.isFocused();
  async function act(win,action,id){
    if(action==='cancel')return tasks.get(id)?.item.cancel();
    // Keep one undo batch in this window only. Later downloads always take
    // precedence, including when they fill the history limit before undo.
    if(action==='clearUndoable'&&history.length){
      cleared=history;history=[];save();publish();return;
    }
    if(action==='undoClear'&&cleared.length){
      history.push(...cleared);cleared=[];save();publish();return;
    }
    // Older signed pages cannot offer undo; keep their confirmation.
    if(action==='clear'&&history.length){
      const batch=new Set(history);
      const {title,message,detail,buttons}=surface.rules('downloads').clear;
      if(!Array.isArray(buttons)||buttons.length!==2||!buttons.every(label=>typeof label==='string'&&label.trim()))return 'failed';
      const answer=await dialog.showMessageBox(win,{type:'question',title,message,detail,buttons,defaultId:0,cancelId:0});
      if(win.isDestroyed()||answer.response!==1)return;
      history=history.filter(entry=>!batch.has(entry));save();publish();return;
    }
    const entry=history.find(row=>row.id===id);
    if(!entry)return;
    if(action==='remove'){
      history=history.filter(row=>row!==entry);save();publish();return;
    }
    if(!entry.file||!['open','reveal'].includes(action))return;
    let stat;
    try{stat=await fs.promises.lstat(entry.file)}catch(e){
      if(!['ENOENT','ENOTDIR'].includes(e.code))return 'inaccessible';
    }
    if(!trusted(win)||!history.includes(entry))return;
    if(!stat?.isFile()){
      entry.missing=true;publish();return 'missing';
    }
    if(entry.missing){entry.missing=false;publish()}
    if(action==='reveal')return shell.showItemInFolder(entry.file);
    if(!canOpen(entry)||(process.platform!=='win32'&&(stat.mode&0o111))){
      entry.blocked=true;publish();return 'blocked';
    }
    if(await shell.openPath(entry.file))return 'open';
  }
  function show(){
    if(window.isMinimized())window.restore();
    showWindow(window);window.focus();
  }
  function open(){
    if(window&&!window.isDestroyed()){
      if(windowURL)show();
      return;
    }
    const {display}=popupRegion(screen,main());
    const options=windowOptions('downloads',display.workArea);
    const page=surface.file('downloads.html'),url=pathToFileURL(page).href;
    const bindLayout=auxiliaryLayout('downloads',options,screen,prefs,'',main);
    const win=window=windowFor(options,'downloads-preload.cjs',{partition:'obd-downloads'},true);
    bindLayout(win);
    const wc=win.webContents;
    wc.session.setPermissionRequestHandler((_,__,allow)=>allow(false));
    wc.session.setPermissionCheckHandler(()=>false);
    bindFrame(win);bindInput(win,wc,settings);
    for(const event of ['will-navigate','will-redirect','will-frame-navigate'])wc.on(event,e=>e.preventDefault());
    const local=e=>trusted(win)&&e.sender===wc&&e.senderFrame===wc.mainFrame&&e.senderFrame.url===url;
    wc.ipc.on('obd:downloads-action',async(e,action,id)=>{
      if(!local(e))return;
      if(action==='close')return win.close();
      if(action==='min')return win.minimize();
      if(action==='max')return win.isMaximized()?win.unmaximize():win.maximize();
      let error;
      try{error=await act(win,action,id)}catch{error='failed'}
      if(error&&!win.isDestroyed())wc.send('obd:downloads-error',error);
    });
    win.once('closed',()=>{window=null;windowURL=null;cleared=[]});
    wc.on('did-finish-load',()=>{if(window===win&&wc.getURL()===url){windowURL=url;publish();show()}});
    void win.loadFile(page).catch(()=>{if(!win.isDestroyed())win.destroy()});
  }
  return {attach,detach,development,prepareSave,open,count:()=>count,progress:()=>meter,publish,
    // A pending Save dialog has no visible progress row yet but is interrupted too.
    visible:()=>!!window&&!window.isDestroyed()&&window.isVisible(),
    busy:()=>tasks.size>0||requested.size>0};
}
module.exports={downloadsWindow};
