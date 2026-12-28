const path=require('node:path');
const surface=require('./surface.cjs');
const {windowOptions}=require('./frame.cjs');
const {matches,format}=require('./menus.cjs');
const policy=()=>surface.rules('notices');
const id=value=>typeof value==='string'&&/^[\w-]{1,128}$/.test(value);
const bounded=(value,min,max)=>Number.isSafeInteger(value)?Math.max(min,Math.min(max,value)):min;

function activity(item,rules){
  if(!id(item?.conversationUuid)||typeof item.kind!=='string'||!Object.hasOwn(rules.types,item.kind))return;
  const type=rules.types[item.kind];
  if(!Object.hasOwn(rules.groups,type.group))return;
  const group=rules.groups[type.group];
  if(group.field==='version'&&typeof item.version!=='string'&&!Number.isFinite(item.version))return;
  if(item.title!=null&&typeof item.title!=='string')return;
  const tag=group.field==='interactionId'?item.interactionId:group.field==='version'?String(item.version||''):null;
  if(!id(tag))return;
  const {conversationUuid,kind}=item;
  const title=String(item.title||rules.untitled).slice(0,bounded(rules.titleLimit,1,512));
  const values={conversationUuid,kind,tag,title};
  const data={key:format(group.key,values),conversationUuid,
    interactionId:group.open==='interaction'&&group.field==='interactionId'?tag:'',
    title:format(rules.title,values),body:format(type.body,values)};
  return {data,category:type.category,open:group.open};
}
function normalize(item){return activity(item,policy().activity)?.data}

class Notices {
  constructor({BrowserWindow,screen},open,settings={},main=()=>null){
    this.settings=settings;
    this.main=main;
    this.screen=screen;
    this.Window=BrowserWindow;
    this.open=open;
    this.queue=[];
    this.seen=new Set();
    this.dark=false;
    for(const event of ['display-added','display-removed','display-metrics-changed'])screen.on(event,()=>this.arrange());
  }
  push(raw,enabled,parent){
    const rules=policy().activity;
    const event=activity(raw,rules);
    if(!event||this.seen.has(event.data.key))return;
    const {data,category,open}=event;
    // Even a muted event has been consumed. Keep this receipt across page reloads.
    this.seen.add(data.key);
    const limit=bounded(rules.history,0,10000);
    while(this.seen.size>limit)this.seen.delete(this.seen.values().next().value);
    if(!enabled||this.settings[category]===false)return;
    if(matches({selected:raw.selected,focused:parent.isFocused(),visible:parent.isVisible?.()},rules.suppressWhen))return;
    this.show(data,open==='conversation'||open==='interaction'?()=>this.open(data):null);
  }
  update(snapshot,open){
    if(this.settings.notices===false)return;
    const rules=policy().updates;
    const variant=rules.variants.find(item=>matches(snapshot,item.when));
    if(!variant)return;
    const version=variant.version==='pending'?snapshot.pending:variant.version==='target'?snapshot.target:null;
    if(!version)return;
    const key=format(variant.key,{version});
    if(this.lastUpdate===key)return;
    this.lastUpdate=key;
    this.show({title:format(variant.title,{version}),body:format(variant.body,{version})},
      rules.open==='about'?open:null,rules.replace);
  }
  test(){
    const {title,body}=policy().test;
    this.show({title,body});
  }
  option(rules,key){
    return rules[key]==='preference'?this.settings[key]??surface.rules('preferences').defaults[key]:rules[key];
  }
  workArea(layout){
    const display=this.option(layout,'display');
    const main=this.main();
    let monitor;
    if(display==='cursor')monitor=this.screen.getDisplayNearestPoint(this.screen.getCursorScreenPoint());
    else if(display==='window'&&main&&!main.isDestroyed())monitor=this.screen.getDisplayMatching(main.getBounds());
    else if(display!=='primary')monitor=this.screen.getAllDisplays().find(d=>String(d.id)===display);
    return (monitor||this.screen.getPrimaryDisplay()).workArea;
  }
  show(data,onOpen,replace){
    const {layout,timing}=policy();
    if(replace)for(const row of [...this.queue])if(row.replace===replace)row.win.destroy();
    const limit=bounded(layout.limit,1,16);
    for(const row of this.queue.slice(0,Math.max(0,this.queue.length-limit+1)))row.win.destroy();
    const {width,height}=windowOptions('notice',this.workArea(layout));
    const win=new this.Window({width,height,frame:false,transparent:true,resizable:false,focusable:false,
      hasShadow:false,alwaysOnTop:true,show:false,skipTaskbar:true,fullscreenable:false,backgroundColor:'#00000000',
      webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false,preload:path.join(__dirname,'local-preload.cjs')}});
    // The page can only activate its own receipt, never supply a conversation, URL or command.
    const row={win,onOpen,replace};
    this.queue.push(row);
    win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    for(const event of ['will-navigate','will-frame-navigate','will-redirect'])win.webContents.on(event,e=>e.preventDefault());
    win.on('closed',()=>{this.queue=this.queue.filter(r=>r!==row);this.arrange()});
    win.webContents.once('did-finish-load',()=>{
      if(win.isDestroyed())return;
      win.webContents.send('obd:render',{title:data.title,body:data.body,dark:this.dark,canOpen:!!onOpen,
        duration:bounded(this.option(timing,'duration'),1,2147483647),pauseOnHover:timing.pauseOnHover});
      this.arrange();
      win.showInactive();
    });
    win.loadFile(surface.file('notice.html')).catch(()=>{if(!win.isDestroyed())win.destroy()});
  }
  action(sender,action){
    if(action!=='dismiss'&&action!=='open')return;
    const row=this.queue.find(r=>r.win.webContents===sender);
    if(!row||row.win.isDestroyed())return;
    row.win.destroy();
    if(action==='open')row.onOpen?.();
  }
  arrange(){
    if(!this.queue.length)return;
    const {layout}=policy();
    const area=this.workArea(layout);
    const position=this.option(layout,'position');
    const size=windowOptions('notice',area);
    const insetX=bounded(layout.insetX,0,Math.floor(area.width/2));
    const insetY=bounded(layout.insetY,0,area.height);
    const gap=bounded(layout.gap,0,area.height);
    const width=Math.max(1,Math.min(size.width,area.width-2*insetX)),height=size.height;
    const x=area.x+(position.endsWith('left')?insetX:area.width-width-insetX);
    const rows=layout.newestFirst?this.queue.slice().reverse():this.queue;
    rows.forEach(({win},index)=>{
      const offset=insetY+index*(height+gap);
      const y=area.y+(position.startsWith('top')?offset:area.height-height-offset);
      if(!win.isDestroyed())win.setBounds({x,y,width,height});
    });
  }
  clear(){for(const row of [...this.queue])row.win.destroy()}
}
module.exports={Notices,normalize};
