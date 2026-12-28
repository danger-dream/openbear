const os=require('node:os');
const surface=require('./surface.cjs');
const windows=process.platform==='win32';
const mac=process.platform==='darwin';
const legacyCorners=windows && Number(os.release().split('.')[2])<22000;

// Resolve the active surface at use time. Never pass an arbitrary rule object to BrowserWindow.
function windowRule(id,platform=process.platform){
  const table=surface.rules('windows');
  // Legacy auxiliaryLayout callers may bring their own options and only a storage key.
  const item=Object.hasOwn(table.windows,id)?table.windows[id]:table.layoutOnly;
  const rule={...table.profiles[item.profile],...item,...item[platform]};
  rule.memory=table.memory[rule.memory];
  rule.restore={...table.restore,...rule.restore};
  return rule;
}

// Anchors are fractions of the remaining space in DIP. No anchor means native placement.
function windowPosition(area,size,position){
  if(!position||!Number.isFinite(area?.x)||!Number.isFinite(area?.y))return {};
  const round=position.round==='floor'?Math.floor:Math.round;
  function axis(space,ratio,offset=0){
    const value=round(space*ratio)+offset;
    return space<0?value:Math.min(space,Math.max(0,value));
  }
  return {x:area.x+axis(area.width-size.width,position.x,position.offsetX),
    y:area.y+axis(area.height-size.height,position.y,position.offsetY)};
}
function windowOptions(id,area,platform=process.platform){
  const rule=windowRule(id,platform);
  if(!Number.isFinite(rule.width)||!Number.isFinite(rule.height))throw Error(`Unknown window: ${id}`);
  const options={};
  for(const axis of ['Width','Height']){
    const key=axis.toLowerCase(),min='min'+axis;
    options[key]=rule.margin==null?rule[key]:Math.min(rule[key],Math.max(rule['floor'+axis]??-Infinity,area[key]-rule.margin));
    if(rule[min]!=null)options[min]=rule.limitMinimum?Math.min(rule[min],options[key]):rule[min];
  }
  Object.assign(options,windowPosition(area,options,rule.position));
  if(rule.title)options.title=rule.title;
  if(rule.fixed)Object.assign(options,{resizable:false,maximizable:false,fullscreenable:false});
  if(rule.frame==='native')options.frame=true;
  // Transparent Windows HWNDs lack the resize frame needed for native double-click and Snap.
  if(rule.frame==='overlay'&&(platform==='win32'||platform==='darwin')){
    Object.assign(options,{transparent:false,backgroundColor:rule.backgroundColor});
    if(rule.roundedCorners!=null)options.roundedCorners=rule.roundedCorners;
    if(platform==='win32')options.thickFrame=true;
    else Object.assign(options,{frame:true,titleBarStyle:'hidden',trafficLightPosition:{...rule.buttons}});
  }
  return options;
}
function workspaceOptions({width,height}){return windowOptions('main',{width,height})}

// Windows 10 lacks compositor rounding. The OS region also excludes the corners from hit testing.
function outline(width,height,radius=12){
  const rows=[{x:0,y:radius,width,height:height-2*radius}];
  for(let y=0;y<radius;y++){
    const x=Math.round(radius-Math.sqrt(radius**2-(radius-y-.5)**2));
    rows.push({x,y,width:width-2*x,height:1},{x,y:height-y-1,width:width-2*x,height:1});
  }
  return rows;
}
function desktopOutline(width,height,radius=12){
  // The Windows 10 region starts at the HWND, while Electron returns the visible bounds.
  // The invisible resize margin occupies 8 DIP on each side and below the content.
  const edge=8;
  const rows=outline(width,height,radius).map(row=>({...row,x:row.x+edge}));
  rows.push({x:0,y:0,width:edge,height}, {x:width+edge,y:0,width:edge,height},
    {x:0,y:height,width:width+2*edge,height:edge});
  return rows;
}
function bindFrame(win,desktop=false,layered=false){
  // A sibling WebContentsView paints outside the document's rounded clip.
  const clipLayers=layered&&process.platform==='linux';
  if(mac)win.setWindowButtonVisibility(true);
  const wc=win.webContents;
  let lastShape,lastState,ready=false;
  function update(){
    if(win.isDestroyed()||win.isMinimized())return;
    const expanded=win.isMaximized()||win.isFullScreen()||(windows&&win.snapped);
    if(legacyCorners||clipLayers){
      const [width,height]=win.getSize();
      const shape=`${width}x${height}:${expanded}`;
      if(shape!==lastShape&&width>=24&&height>=24){
        lastShape=shape;
        // An empty region hides the entire window on X11, unlike Windows.
        if(expanded)win.setShape(clipLayers?[{x:0,y:0,width,height}]:[]);
        else win.setShape(desktop?desktopOutline(width,height):outline(width,height));
      }
    }
    const state=expanded?(win.isMaximized()?'maximized':'edge'):'normal';
    if(ready&&!wc.isDestroyed()&&state!==lastState){
      lastState=state;
      wc.send('obd:size',expanded,win.isMaximized());
    }
  }
  wc.on('dom-ready',()=>{ready=true;lastState=null;update()});
  for(const event of ['maximize','unmaximize','enter-full-screen','leave-full-screen','restore'])win.on(event,update);
  if(windows||clipLayers)win.on('resize',update);
  if(windows)win.on('moved',update);
}
module.exports={windowOptions,windowRule,windowPosition,workspaceOptions,bindFrame,outline,desktopOutline};
