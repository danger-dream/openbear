const {windowOptions,windowPosition,windowRule}=require('./frame.cjs');
const surface=require('./surface.cjs');
const axes=['x','y','width','height'];
const valid=rect=>rect&&axes.every(key=>Number.isSafeInteger(rect[key]))&&rect.width>0&&rect.height>0;
const clamp=(value,lo,hi)=>Math.min(hi,Math.max(lo,value));

// Electron uses DIP for both the window and work area, even at fractional scales.
// Keep the size in DIP and the position relative to the free space on that monitor.
function fitBounds(layout,display,defaults,{restore=surface.rules('windows').restore,position}={}){
  const area=display.workArea;
  const saved=valid(layout?.bounds)?layout.bounds:null;
  const size=saved&&restore.size&&defaults.resizable!==false?saved:defaults;
  const bounds={width:clamp(size.width,defaults.minWidth??1,area.width),height:clamp(size.height,defaults.minHeight??1,area.height)};
  let anchor=position||restore.fallback;
  if(layout&&restore.position==='relative'){
    // An incomplete old record still uses the restore fallback, not first-open rounding.
    anchor={...restore.fallback};
    if(saved&&layout.displayId===display.id&&valid(layout.area)){
      for(const [axis,length] of [['x','width'],['y','height']]){
        const space=layout.area[length]-saved[length];
        if(space>0)anchor[axis]=clamp((saved[axis]-layout.area[axis])/space,0,1);
      }
    }
  }
  const {x,y}=windowPosition(area,bounds,anchor);
  return {x,width:bounds.width,y,height:bounds.height};
}
const fitMain=(layout,display)=>fitBounds(layout,display,windowOptions('main',display.workArea),windowRule('main'));
function savedDisplay(screen,layout,rule){
  if(layout&&rule.restore.display==='saved')return screen?.getAllDisplays().find(d=>d.id===layout.displayId);
}
function memoryEnabled(prefs,{memory}){
  return !!prefs&&!!memory&&(prefs.state[memory.preference]??memory.defaultEnabled)===true;
}
// Older window requests supply an address. Select only the declared fields, not a full URL, for the storage key.
function windowFields(address){
  const url=typeof address==='string'?new URL(address):address;
  return (selector,values={})=>{
    if(selector==='origin')return url.origin;
    if(selector.startsWith('query:'))return url.searchParams.get(selector.slice(6));
    return values[selector];
  };
}
const fractional=display=>process.platform==='linux'&&display.scaleFactor%1>0;
// At fractional scale X11 rounds both edges outwards. Never feed those rounded
// dimensions straight back into the next window creation.
function placeBounds(win,target,display,fixed=false){
  win.setBounds(target);
  if(!fractional(display))return;
  const adjusted={...target};
  // Moving the top-left corner also changes rounding on the opposite edge.
  // Only do the second correction before the window is visible.
  const passes=win.isVisible()?1:2;
  const fields=fixed?['x','y']:axes;
  for(let i=0;i<passes;i++){
    const actual=win.getBounds();
    if(fields.every(k=>target[k]===actual[k]))return;
    for(const k of fields){
      const delta=target[k]-actual[k];
      if(Math.abs(delta)>4)return;
      adjusted[k]+=delta;
    }
    if(valid(adjusted))win.setBounds(adjusted);
  }
}
// Window bounds and display work areas use the same DIP coordinate system, including negative origins.
function popupRegion(screen,main){
  const win=main&&!main.isDestroyed?.()?main:null;
  const minimized=win?.isMinimized?.();
  const bounds=minimized?win.getNormalBounds?.():win?.getBounds?.();
  const display=valid(bounds)?screen.getDisplayMatching(bounds):screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const work=display.workArea;
  if(valid(bounds)&&!minimized&&win.isVisible?.()!==false){
    const x=Math.max(work.x,bounds.x),y=Math.max(work.y,bounds.y);
    const width=Math.min(work.x+work.width,bounds.x+bounds.width)-x;
    const height=Math.min(work.y+work.height,bounds.y+bounds.height)-y;
    if(width>0&&height>0)return {display,area:{x,y,width,height},owner:win};
  }
  return {display,area:work,owner:null};
}
function popupBounds({area,display},size,kind){
  const work=display.workArea;
  const width=Math.min(size.width,work.width),height=Math.min(size.height,work.height);
  const corner=kind==='downloads'||kind==='notifications';
  const x=corner&&area.width>=width+32?area.x+area.width-width-16:area.x+Math.floor((area.width-width)/2);
  const y=corner&&area.height>=height+32?area.y+area.height-height-16:area.y+Math.floor((area.height-height)/2);
  return {x:clamp(x,work.x,work.x+work.width-width),y:clamp(y,work.y,work.y+work.height-height),width,height};
}
const reveals=new WeakMap(),placements=new WeakMap();
function bindPopup(win,screen,main,region,move){
  placements.set(win,()=>{
    if(win.isMaximized()||win.isFullScreen()||win.snapped)return;
    const next=popupRegion(screen,main());
    if(region.owner===next.owner&&region.display.id===next.display.id&&axes.every(k=>region.area[k]===next.area[k]))return;
    region=next;move(next);
  });
}
function showWindow(win,inactive=false){
  placements.get(win)?.();
  if(inactive)win.showInactive();else win.show();
  // Cocoa can omit 'show' while a window is occluded, including on the lock screen.
  reveals.get(win)?.();
}
function auxiliaryLayout(key,options,screen,prefs,pathname,main,remember=true,restorePosition=false){
  const region=main&&popupRegion(screen,main());
  const fallback=region?.display||(valid(options)?screen.getDisplayMatching(options):screen.getDisplayNearestPoint(screen.getCursorScreenPoint()));
  // Older callers pass a combined id:path. Never include query parameters or fragments in preferences.
  const [plain]=key.split(/[?#]/,1);
  const split=plain.indexOf(':');
  const prefix=split<0?null:plain.slice(0,split);
  const combined=prefix&&Object.hasOwn(surface.rules('windows').windows,prefix);
  const id=combined?prefix:plain;
  const path=pathname??(combined?plain.slice(split+1):'');
  return trackLayout(options,fallback,screen,remember?prefs:null,id,path.split(/[?#]/,1)[0],region,main,restorePosition);
}
function mainLayout(options,fallback,screen,prefs){return trackLayout(options,fallback,screen,prefs,'main')}
function trackLayout(options,fallback,screen,prefs,id,path='',region,main,restorePosition=false){
  function memoryKey(rule){
    let pattern=rule.memoryKey??rule.memory?.key;
    if(!path&&pattern?.includes('{path}'))pattern=rule.memory?.key;
    return pattern?.replace(/\{(id|path)\}/g,(_,name)=>name==='id'?id:path);
  }
  const opening=windowRule(id),key=memoryKey(opening);
  const saved=memoryEnabled(prefs,opening)?(key==null?prefs.state.layout:prefs.state.windowLayouts?.[key]):null;
  // Independent tools start near their owner, but a saved position belongs to the tool's display.
  if(restorePosition&&valid(saved?.bounds))region=null;
  const display=region?.display||savedDisplay(screen,saved,opening)||fallback;
  const defaults={...options},fixed=defaults.resizable===false;
  function fit(layout,monitor){
    const rule=windowRule(id);
    return fitBounds(layout,monitor,rule.fitOnOpen?windowOptions(id,monitor.workArea):defaults,rule);
  }
  const size=fit(saved,display);
  const target=region?popupBounds(region,size,id):size;
  if(region||opening.fitOnOpen||valid(saved?.bounds))Object.assign(options,target);
  const minWidth=defaults.minWidth??1,minHeight=defaults.minHeight??1;
  if(!fixed){
    options.minWidth=Math.min(minWidth,display.workArea.width);
    options.minHeight=Math.min(minHeight,display.workArea.height);
  }
  return win=>{
    if(fractional(display)){
      const {x,y,width,height}=valid(options)?options:target;
      placeBounds(win,{x,y,width,height},display,fixed);
    }
    if(region&&!restorePosition)bindPopup(win,screen,main,region,next=>{
      const monitor=next.display;
      if(!fixed)win.setMinimumSize(Math.min(minWidth,monitor.workArea.width),Math.min(minHeight,monitor.workArea.height));
      placeBounds(win,popupBounds(next,win.getBounds(),id),monitor,fixed);
    });
    let started=false,timer,pending,refitTimer,last,needsFit=false,restoreMax=!region&&!fixed&&valid(saved?.bounds)&&saved.maximized===true;
    let mapping,frameX=0,frameY=0;
    // On X11 the WM sends intermediate resizes before 'maximize' and even
    // getNormalBounds() can return the maximized rectangle. Keep the last settled one.
    let normal={bounds:target,displayId:display.id,area:display.workArea};
    function flush(){
      clearTimeout(timer);
      if(pending&&!pending.maximized)normal=pending;
      const rule=windowRule(id);
      if(pending&&memoryEnabled(prefs,rule))try{
        const key=memoryKey(rule);
        if(key==null)prefs.save({layout:pending});
        else prefs.save({windowLayouts:{...prefs.state.windowLayouts,[key]:pending}});
        last=pending;
      }catch{}
      pending=null;
    }
    function remember(){
      const rule=windowRule(id);
      if(!started||!memoryEnabled(prefs,rule)||win.isDestroyed()||win.isMinimized()||win.isFullScreen())return;
      const current=win.getBounds(),maximized=win.isMaximized();
      const monitor=screen.getDisplayMatching(current);
      const area=monitor.workArea;
      if(!valid(current)||current.x+current.width<=area.x||current.x>=area.x+area.width||
        current.y+current.height<=area.y||current.y>=area.y+area.height)return;
      // A native X11 frame can change the reported origin when the WM reparents it.
      // Measure that inset at first mapping, before recording a user move.
      if(mapping){
        if(!maximized&&Date.now()-mapping.time<100&&axes.every(k=>Math.abs(mapping[k]-current[k])<=4)){
          frameX=mapping.x-current.x;frameY=mapping.y-current.y;
        }else mapping=null;
      }
      const bounds=maximized?fit(normal,monitor):{...current,x:current.x+frameX,y:current.y+frameY};
      // An untouched second preview must not overwrite the window the user actually moved.
      if(last?.displayId===monitor.id&&last.maximized===maximized&&axes.every(k=>last.bounds[k]===bounds[k])){
        pending=null;return;
      }
      pending={bounds,displayId:monitor.id,area,maximized};
      clearTimeout(timer);timer=setTimeout(flush,rule.restore.delayMs);
    }
    function refit(){
      if(win.isDestroyed())return;
      needsFit=win.isMinimized()||win.isFullScreen()||win.isMaximized()||win.snapped;
      if(needsFit)return;
      const bounds=win.getBounds(),monitor=screen.getDisplayMatching(bounds);
      const area=monitor.workArea;
      if(!fixed)win.setMinimumSize(Math.min(minWidth,area.width),Math.min(minHeight,area.height));
      const target=fit({bounds,area,displayId:monitor.id},monitor);
      if(axes.some(k=>target[k]!==bounds[k]))placeBounds(win,target,monitor,fixed);
      remember();
    }
    function reset(){
      pending=last=null;restoreMax=false;
      if(win.isFullScreen()){
        win.once('leave-full-screen',reset);win.setFullScreen(false);return;
      }
      if(win.isMinimized())win.restore();
      if(win.isMaximized())win.unmaximize();
      const monitor=screen.getDisplayMatching(win.getBounds());
      normal={bounds:fit(null,monitor),displayId:monitor.id,area:monitor.workArea};
      placeBounds(win,normal.bounds,monitor);
      remember();flush();
    }
    // Maximizing a hidden BrowserWindow can show it. Wait for the first explicit reveal.
    function reveal(){
      if(started||win.isDestroyed())return;
      started=true;reveals.delete(win);
      const rule=windowRule(id);
      if(!rule.memory?.saveOnShow&&!restorePosition||fractional(display)&&saved){
        const bounds=win.getBounds(),monitor=screen.getDisplayMatching(bounds);
        normal={bounds,displayId:monitor.id,area:monitor.workArea};
        last={...normal,maximized:false};
        if(process.platform==='linux'&&defaults.frame)mapping={...bounds,time:Date.now()};
      }
      if(restoreMax&&rule.restore.maximized&&memoryEnabled(prefs,rule))win.maximize();
      remember();
    }
    reveals.set(win,reveal);
    win.once('show',reveal);
    for(const event of ['move','moved','resize','resized','maximize','unmaximize','restore','leave-full-screen'])win.on(event,()=>{
      remember();
      if(needsFit){clearTimeout(refitTimer);refitTimer=setTimeout(refit,100)}
    });
    const events=['display-added','display-removed','display-metrics-changed'];
    for(const event of events)screen.on(event,refit);
    function settle(){remember();flush()}
    win.on('hide',settle);win.on('close',settle);
    win.once('closed',()=>{clearTimeout(refitTimer);for(const event of events)screen.off(event,refit);flush()});
    return {reset,remember,reveal,settle};
  };
}
module.exports={mainLayout,auxiliaryLayout,showWindow,popupRegion,popupBounds,bindPopup,fitMain,fitBounds,placeBounds,fractional,savedDisplay,memoryEnabled,windowFields};
