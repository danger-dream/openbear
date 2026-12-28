const {createHash}=require('node:crypto');
const {fitBounds,placeBounds,fractional,savedDisplay,memoryEnabled,windowFields,popupRegion,popupBounds,bindPopup}=require('./main-layout.cjs');
const {windowRule,windowPosition}=require('./frame.cjs');

const desktopRule=()=>windowRule('desktop');
const dimension=(n,policy)=>Number.isInteger(n)&&n>=1&&n<=policy.maxDimension;
const size=(s,policy)=>dimension(s?.width,policy)&&dimension(s?.height,policy);
const sameSize=(a,b)=>a?.width===b?.width&&a?.height===b?.height;
function keyFor(field,rule,protocol){
  const values=rule.remote.identity.map(selector=>field(selector,{protocol}));
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

// Desktop pixels are physical. Electron bounds and the work area are in device-independent pixels.
function fitDesktop(display,source,chrome,minimum,manual,layout,rule=desktopRule()){
  const area=display.workArea,policy=rule.remote;
  const clamp=(v,lo,hi)=>Math.min(hi,Math.max(lo,v));
  let w,h;
  if(policy.manualPriority&&size(manual,policy)){
    w=manual.width;h=manual.height;
  }else{
    const limit=policy.fit==='native'?1/display.scaleFactor:Infinity;
    const factor=Math.min(limit,(area.width-chrome.width)/source.width,(area.height-chrome.height)/source.height);
    w=chrome.width+Math.round(source.width*factor);
    h=chrome.height+Math.round(source.height*factor);
  }
  const width=clamp(w,minimum.width,area.width),height=clamp(h,minimum.height,area.height);
  if(layout)return fitBounds(layout,display,{width,height,resizable:false},rule);
  return {width,height,...windowPosition(area,{width,height},rule.position)};
}

function desktopWindow(raw,options,fallback,prefs,screens,main){
  const opening=desktopRule(),field=windowFields(raw);
  const requested=keyFor(field,opening,field(opening.remote.protocolField)||opening.remote.defaultProtocol);
  const saved=(key,rule)=>memoryEnabled(prefs,rule)?prefs.state.desktopSizes?.[key]:undefined;
  const previous=saved(requested,opening);
  let region=main&&popupRegion(screens,main());
  const display=region?.display||savedDisplay(screens,previous?.layout,opening)||fallback;
  const minimum={width:Math.min(display.workArea.width,options.minWidth),height:Math.min(display.workArea.height,options.minHeight)};
  options.minWidth=minimum.width;options.minHeight=minimum.height;
  if(opening.restore.size&&opening.remote.fit!=='none'&&size(previous?.source,opening.remote)&&
    Number.isInteger(previous.chrome?.width)&&previous.chrome.width>=0&&dimension(previous.chrome.height,opening.remote)){
    Object.assign(options,fitDesktop(display,previous.source,previous.chrome,minimum,previous.manual,previous.layout,opening));
  }else if(previous?.layout){
    Object.assign(options,fitBounds(previous.layout,display,options,opening));
  }else Object.assign(options,windowPosition(display.workArea,options,opening.position));
  if(region)Object.assign(options,popupBounds(region,options,'desktop'));
  return (win,screen)=>{
    if(fractional(display)){
      const {x,y,width,height}=options;
      placeBounds(win,{x,y,width,height},display);
    }
    let key=requested,layout=region?null:previous?.layout,source,chrome,manual,automatic=win.getBounds();
    let last=automatic,userSized=false,following=false,dirty=false,timer,lastDisplay,applying=false;
    const special=()=>win.isMaximized()||win.isMinimized()||win.isFullScreen()||win.isKiosk()||win.snapped;
    function save(){
      clearTimeout(timer);
      if(!dirty)return;
      const rule=desktopRule();
      if(!memoryEnabled(prefs,rule)){dirty=false;return}
      const {limit}=rule.memory;
      const entries=limit>1?Object.entries(prefs.state.desktopSizes||{}).filter(([id])=>id!==key).slice(1-limit):[];
      const desktopSizes=Object.fromEntries(entries);
      // Follow mode suppresses source fitting, not manual window resizing.
      desktopSizes[key]=source&&chrome?{source,chrome,manual,layout}:{...saved(key,rule),layout,...(manual?{manual}:{})};
      try{prefs.save({desktopSizes});dirty=false}catch{}
    }
    function queueSave(){
      const rule=desktopRule();
      clearTimeout(timer);dirty=memoryEnabled(prefs,rule);
      if(dirty)timer=setTimeout(save,rule.restore.delayMs);
    }
    function apply(target,monitor){
      applying=true;
      try{
        placeBounds(win,target,monitor);
        last=automatic=win.getBounds();
      }finally{applying=false}
    }
    if(region)bindPopup(win,screen,main,region,next=>{
      region=next;layout=null;
      apply(popupBounds(region,win.getBounds(),'desktop'),region.display);
    });
    function position(){
      if(applying||win.isDestroyed()||special())return;
      const bounds=win.getBounds();
      if(!Number.isInteger(bounds.x)||!Number.isInteger(bounds.y)||!size(bounds,desktopRule().remote))return;
      if(bounds.x===last.x&&bounds.y===last.y&&sameSize(bounds,last))return;
      const monitor=screen.getDisplayMatching(bounds);
      last=bounds;
      // Mapping a native window can emit several moves before it settles on the requested anchor.
      const anchor=region&&popupBounds(region,bounds,'desktop');
      layout=anchor&&Math.abs(anchor.x-bounds.x)<=1&&Math.abs(anchor.y-bounds.y)<=1?
        null:{bounds,area:monitor.workArea,displayId:monitor.id};
      queueSave();
    }
    function remember(){
      position();
      if(applying||win.isDestroyed()||special()||(!source&&!userSized&&!following))return;
      const {width,height}=win.getBounds();
      if(sameSize(automatic,{width,height})&&!userSized)return;
      userSized=true;manual={width,height};queueSave();
    }
    win.on('move',position);win.on('moved',position);
    win.on('will-resize',()=>{if(!applying)userSized=true});
    win.on('resized',remember);
    if(process.platform==='linux')win.on('resize',remember);
    win.on('close',()=>{position();save()});win.once('closed',save);
    return function report(data){
      const rule=desktopRule(),policy=rule.remote;
      if(!size(data,policy)||!policy.protocols.includes(data.protocol)||win.isDestroyed())return;
      if(!Number.isFinite(data.padX)||!Number.isFinite(data.padY)||data.padX<0||data.padY<0||
        data.padX>policy.maxPadX||data.padY>policy.maxPadY)return;
      const next=keyFor(field,rule,data.protocol);
      const switched=next!==key;
      if(switched){
        save();
        userSized=false;manual=undefined;
        key=next;source=chrome=null;layout=region?null:saved(key,rule)?.layout;
      }
      following=data.follow===true;
      if(special()||policy.fit==='none'||following&&!policy.fitWhileFollowing)return;
      const bounds=win.getBounds(),client=win.getContentBounds();
      const z=win.webContents.getZoomFactor();
      const extra={width:Math.round(data.padX*z)+bounds.width-client.width,
        height:Math.round(data.padY*z)+bounds.height-client.height};
      const preferred=switched&&savedDisplay(screen,layout,rule);
      const monitor=preferred||screen.getDisplayMatching(bounds);
      if(extra.width<0||extra.height<=0||extra.height>=monitor.workArea.height)return;
      const changed=!sameSize(source,data);
      const displayKey=[monitor.id,monitor.scaleFactor,monitor.workArea.width,monitor.workArea.height,
        policy.fit,policy.fitWhileFollowing,policy.manualPriority,policy.resetManualOnSourceChange].join(':');
      if(!changed&&sameSize(chrome,extra)&&displayKey===lastDisplay&&(!userSized||policy.manualPriority))return;
      lastDisplay=displayKey;
      const prior=saved(key,rule);
      if(changed){
        if(source&&policy.resetManualOnSourceChange){userSized=false;manual=undefined}
        if(!userSized)manual=rule.restore.size&&(!policy.resetManualOnSourceChange||sameSize(data,prior?.source))?prior?.manual:undefined;
        source={width:data.width,height:data.height};
      }
      chrome=extra;
      if(!policy.manualPriority){userSized=false;manual=undefined}
      queueSave();
      if(userSized)return;
      let target=fitDesktop(monitor,source,chrome,minimum,manual,layout,rule);
      // The first video frame may replace the provisional size. Keep it on the owner until the user moves it.
      if(region&&!layout&&monitor.id===region.display.id)target=popupBounds(region,target,'desktop');
      if(sameSize(bounds,target)&&!(switched&&layout))return;
      apply(target,monitor);
    };
  };
}
module.exports={desktopWindow,fitDesktop};
