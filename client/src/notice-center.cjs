'use strict';
const {randomUUID,createHash}=require('node:crypto');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {partitionFor}=require('./policy.cjs');
const {workspacePage}=require('./navigation.cjs');
const {normalize}=require('./notices.cjs');
const {windowOptions,bindFrame}=require('./frame.cjs');
const {auxiliaryLayout,showWindow,popupRegion}=require('./main-layout.cjs');
const surface=require('./surface.cjs');

const base='/api/notifications',management='/settings?section=notification-management';
// Feed types can be newer than this machine's signed/offline activity rules.
const taskCategories={cron_completed:'completed',webhook_completed:'completed',agent:'completed',
  cron_failed:'failed',webhook_failed:'failed'};
const routes={cron_completed:'/cron',cron_failed:'/cron',webhook_completed:'/webhooks',webhook_failed:'/webhooks',
  server:'/servers',ddns:'/ddns',instance:'/instances',update:'/settings',test:management};
const page=path.join(__dirname,'../ui/notifications.html'),localURL=pathToFileURL(page).href;
const identifier=value=>typeof value==='string'&&/^[\w-]{1,128}$/.test(value);
const validId=value=>typeof value==='string'&&!!value&&value.length<=512;
const receipt=id=>createHash('sha256').update(id).digest('base64url');
const plain=(text,length)=>typeof text==='string'?text.slice(0,length).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,' ').trim():'';
const label=s=>plain(s.conn.name,100)||s.origin;
const unsupported=error=>[200,404,405,501].includes(error?.status);

// Only a controller response can supply a route. Never forward arbitrary fields
// (including origins, commands or URLs) from either renderer to the opener.
function destination(origin,item){
  if(identifier(item.conversationUuid)){
    const target={conversationUuid:item.conversationUuid};
    if(!item.resolved&&identifier(item.interactionId))target.interactionId=item.interactionId;
    return target;
  }
  const raw=item.path||(typeof item.type==='string'&&Object.hasOwn(routes,item.type)&&routes[item.type]);
  if(typeof raw!=='string'||raw.length>2048||!/^\/(?!\/)/.test(raw)||/[\\\x00-\x20\x7f]/.test(raw))return {};
  const url=URL.parse(raw,origin);
  if(!url||!workspacePage(url.href,origin)||!['/chat','/settings','/cron','/webhooks','/servers','/ddns','/instances'].includes(url.pathname))return {};
  const query=new URLSearchParams();
  for(const key of ['id','section','setting','domain','server','record','folderId']){
    if(url.searchParams.has(key))query.set(key,url.searchParams.get(key));
  }
  return {path:url.pathname+(query.size?'?'+query:'')};
}
function focused(s,item){
  const win=s.conn.main;
  if(!item.conversationUuid||!win||win.isDestroyed?.()||!win.isVisible()||!win.isFocused())return false;
  if(item.selected===true)return true;
  const url=URL.parse(win.webContents?.getURL?.()||s.conn.path||'/',s.origin);
  return url?.origin===s.origin&&url.pathname==='/chat'&&url.searchParams.get('id')===item.conversationUuid;
}

function noticeCenter({electron,alerts,prefs,windowFor,changed,open,expired,active,capability}){
  const sources=new Map();
  let window,here,last,serial=0,closed=false;
  const enabled=()=>prefs.state.notices===true;
  const live=s=>sources.get(s.origin)===s;
  const current=()=>sources.get(here)||sources.get(active());
  function count(s,number){
    if(s.unread===number)return;
    s.unread=number;changed();
  }
  function save(s){
    // Persist only the account-scoped device and deduplication receipts, not
    // titles, conversation identifiers, message bodies or session data.
    if(!live(s))return;
    const data={...s.device,seen:[...s.seen]};
    try{prefs.save({noticeDevices:{...prefs.state.noticeDevices,[s.account]:data}})}catch{/* keep this run's receipts */}
  }
  async function request(s,route,body){
    const signal=AbortSignal.any([s.abort.signal,AbortSignal.timeout(18000)]);
    try{
      signal.throwIfAborted();
      const data=await s.conn.request(route,body?{method:'POST',body:JSON.stringify(body),signal}:{signal});
      signal.throwIfAborted();
      return data;
    }catch(error){
      if(live(s)&&error?.status===401){detach(s.origin);expired(s.origin)}
      throw error;
    }
  }
  async function bind(s){
    const device=s.device,on=enabled();
    let resumeTarget;
    if(!on&&(!device.targetId||device.enabled===false))return;
    if(device.enabled===on&&(!s.checkBinding||device.removed))return;
    // On reconnect distinguish a new login from a remotely removed target.
    // A normal poll never recreates a removed device or changes its switches.
    if(device.targetId&&on&&device.enabled!==false){
      const {targets,desktopRebind}=await request(s,base+'/settings');
      if(!Array.isArray(targets))throw Error('无设备列表');
      const found=targets.find(t=>t.id===device.targetId&&t.kind==='desktop');
      if(!found&&desktopRebind===true)resumeTarget=device.targetId;
      else if(!found||found.current===true){
        if(!found){device.removed=true;save(s)}
        s.checkBinding=false;return;
      }else if(desktopRebind===true)resumeTarget=device.targetId;
    }
    if(!device.deviceId){device.deviceId=randomUUID();save(s)}
    const platform={darwin:'Mac',win32:'Windows',linux:'Linux'}[process.platform]||'Desktop';
    const name=`OpenBear ${platform} · ${device.deviceId.slice(0,4)}`;
    const {targetId}=await request(s,base+'/desktop',{deviceId:device.deviceId,name,enabled:on,resumeTarget});
    if(resumeTarget&&targetId===''){device.removed=true;s.checkBinding=false;save(s);return}
    if(!validId(targetId)&&!(targetId===''&&!on))throw Error('无桌面设备');
    Object.assign(device,{targetId,enabled:on,removed:false});
    s.checkBinding=false;save(s);
  }
  function allowed(s,item,opening=false){
    const category=surface.rules('notices').activity.types;
    const field=item.type==='agent'&&item.taskCategory==='failed'?'failed':
      Object.hasOwn(category,item.type)?category[item.type].category:
      Object.hasOwn(taskCategories,item.type)?taskCategories[item.type]:null;
    // Only an explicit delivery to this device supersedes its legacy category.
    return enabled()&&item.notify&&!item.read&&!item.resolved&&(opening||!focused(s,item))&&
      (item.explicitTarget||!field||prefs.state[field]!==false);
  }
  // Notices is shared with other controllers, test popups and client updates.
  // Use the queue's private replacement token, never a server-assigned ID.
  function withdraw(s,drop){
    for(const {win,replace} of [...alerts.queue]){
      if(replace?.owner===s&&drop(replace)&&!win.isDestroyed())win.destroy();
    }
  }
  function readScope(s,unread=s.unread){
    const rows=[...s.items.values()].filter(({item})=>!item.read);
    const ids=new Set(rows.filter(({item})=>!item.pending).map(({item})=>item.id));
    const more=s.mode==='feed'&&typeof s.through==='string'&&unread>rows.length;
    return {mode:s.mode,through:s.through,ids,more};
  }
  const canMarkAll=s=>s.opening?.mode===s.mode&&(s.opening.more||s.opening.ids.size>0)&&
    [...s.items.values()].some(({item})=>!item.pending&&!item.read);
  function sync(s,items,unread){
    if(!live(s))return;
    const previous=s.items;
    s.items=new Map();
    const show=[];
    let dirty=false;
    for(const item of items){
      if(s.items.has(item.id))continue;
      const old=previous.get(item.id);
      const key=old?.key||String(++serial);
      s.items.set(item.id,{key,item});
      if(item.pending||item.read)s.opening?.ids.delete(item.id);
      if(!item.notify&&enabled())continue;
      const id=receipt(item.id);
      if(s.seen.has(id))continue;
      s.seen.add(id);dirty=true;
      if(allowed(s,item))show.push({key,item});
    }
    s.synced=true;
    if(s.opening===null)s.opening=readScope(s,unread);
    if(dirty&&s.seen.size>800){
      // Never evict a receipt still present in the feed (in particular, an
      // outstanding question older than the recent history window).
      const visible=new Set([...s.items.keys()].map(receipt));
      for(const id of s.seen){
        if(s.seen.size<=800)break;
        if(!visible.has(id))s.seen.delete(id);
      }
    }
    if(dirty)save(s);
    withdraw(s,({id,key})=>{
      const row=s.items.get(id);
      return row?.key!==key||!allowed(s,row.item);
    });
    // A backlog must not construct a window per event just to evict it again.
    const limit=Math.min(16,Math.max(1,surface.rules('notices').layout.limit));
    for(const {key,item} of show.slice(0,limit).reverse()){
      alerts.show({title:`${label(s)} · ${item.title}`,body:item.body},()=>{
        const row=s.items.get(item.id);
        if(live(s)&&row?.key===key&&allowed(s,row.item,true))void visit(s,row);
      },{owner:s,id:item.id,key});
    }
    count(s,unread);publish();
  }
  function activity(origin,raw){
    const s=sources.get(origin);
    if(!s||s.mode==='feed')return;
    const data=normalize(raw);
    if(!data)return;
    const item={...data,id:'legacy:'+receipt(data.key),type:raw.kind,createdAt:Date.now(),selected:raw.selected===true,
      version:Number.isSafeInteger(raw.version)?raw.version:0,notify:true,read:false,pending:!!data.interactionId,resolved:false};
    if(s.mode==='legacy')return addLegacy(s,[item]);
    // Don't race the capability probe: a new server may already have delivered
    // this very same activity to the desktop target.
    s.buffer.set(item.id,item);
    if(s.buffer.size>100)s.buffer.delete(s.buffer.keys().next().value);
  }
  function addLegacy(s,added){
    const fresh=added.filter(item=>!s.items.has(item.id)&&!s.seen.has(receipt(item.id)));
    const rows=[...fresh,...Array.from(s.items.values(),row=>row.item)].filter((item,i)=>i<100||item.pending);
    sync(s,rows,rows.filter(item=>!item.read).length);
  }
  async function legacy(s){
    if(s.mode!=='legacy'){
      s.mode='legacy';s.offline=false;s.bindingError=false;s.delay=0;
      s.items.clear();withdraw(s,()=>true);
      addLegacy(s,[...s.buffer.values()].reverse());s.buffer.clear();
      return;
    }
    if(!s.unread){publish();return}
    // N−1 emits new activity only. While there are outstanding local receipts,
    // use its complete status snapshot solely to retract them, never to notify.
    const rows=[...s.items.values()];
    const status=await request(s,'/api/conversation-tree/status');
    if(!Array.isArray(status.items)||!Array.isArray(status.activityItems))return;
    const byChat=new Map([...status.activityItems,...status.items].map(r=>[r.conversationUuid,r]));
    for(const {item} of rows){
      const chat=byChat.get(item.conversationUuid);
      if(item.pending){
        if(!chat||Array.isArray(chat.activityPending)&&!chat.activityPending.some(p=>p.interactionId===item.interactionId))
          Object.assign(item,{pending:false,resolved:true,read:true,interactionId:undefined});
      }else if(!chat||chat.activityReadVersion>=item.version)item.read=true;
    }
    sync(s,Array.from(s.items.values(),r=>r.item),[...s.items.values()].filter(r=>!r.item.read).length);
  }
  async function feed(s,target){
    try{
      const data=await request(s,base+(target?'?targetId='+encodeURIComponent(target):''));
      if(Array.isArray(data?.items)&&Number.isSafeInteger(data.unread)&&data.unread>=0)return data;
    }catch(error){if(!unsupported(error))throw error}
    return null;
  }
  async function poll(s){
    if(!live(s))return;
    clearTimeout(s.timer);
    if(s.busy){s.again=true;return}
    s.busy=true;
    const revision=s.revision;
    try{
      let data;
      if(s.mode!=='feed'){
        data=await feed(s);
        s.offline=false;
        if(!data){await legacy(s);return}
        s.mode='feed';s.buffer.clear();
      }
      try{await bind(s);s.bindingError=false}catch{if(!live(s))return;s.bindingError=true}
      const target=enabled()&&s.device.enabled&&!s.device.removed&&s.device.targetId;
      if(target||!data)data=await feed(s,target);
      // A missing target is not a legacy server. Keep its feed usable but
      // don't POST again until the user explicitly re-enables this device.
      if(!data&&target){
        data=await feed(s);
        if(data){s.device.removed=true;save(s)}
      }
      if(!data){await legacy(s);return}
      if(!live(s)||revision!==s.revision)return;
      const items=data.items.filter(item=>validId(item?.id)).map(item=>({
        id:item.id,type:plain(item.type,64),taskCategory:item.taskCategory==='failed'?'failed':'',
        createdAt:Number.isSafeInteger(item.createdAt)?item.createdAt:0,
        title:plain(item.title,256)||'OpenBear',body:plain(item.body,1024),version:Number.isSafeInteger(item.version)?item.version:0,
        read:item.read===true,pending:item.pending===true&&item.resolved!==true,resolved:item.resolved===true,
        notify:!!target&&!s.device.removed&&item.notify===true,explicitTarget:item.explicitTarget===true,
        conversationUuid:item.conversationUuid,
        interactionId:item.interactionId,path:item.path,
      }));
      s.delay=0;s.offline=false;s.through=data.readThrough;
      sync(s,items,data.unread);
    }catch{
      if(!live(s))return;
      s.delay=Math.min(60000,(s.delay||4000)*2);s.offline=true;publish();
    }finally{
      s.busy=false;
      if(live(s)){
        if(s.reportedMode!==s.mode||s.wasOffline!==s.offline){
          s.reportedMode=s.mode;s.wasOffline=s.offline;
          capability?.(s.conn,s.mode,!!s.offline);
        }
        const delay=s.again?0:s.delay||(s.mode==='legacy'?(s.unread?20000:60000):5000);
        s.again=false;s.timer=setTimeout(()=>poll(s),delay);s.timer.unref();
      }
    }
  }
  async function mark(s,one){
    const batch=s.opening;
    if(!one&&!canMarkAll(s))return;
    const rows=[...s.items.values()].filter(({key,item})=>!item.pending&&!item.read&&
      (one?one.key===key:batch.ids.has(item.id)));
    const token=one?.key||'all';
    if((one&&!rows.length)||s.writing.has(token)||s.writing.has('all'))return;
    s.writing.add(token);
    try{
      if(s.mode==='feed'){
        if(one)await request(s,base+'/read',{id:one.item.id});
        else if(typeof batch.through==='string'&&typeof s.through==='string'){
          await request(s,base+'/read',{all:true,through:batch.through});
        }else for(const id of batch.ids)await request(s,base+'/read',{id});
      }
      if(!live(s))return;
      if(!one&&s.opening===batch)s.opening=undefined;
      let read=0;
      for(const row of rows){
        const entry=s.items.get(row.item.id);
        if(entry?.key!==row.key||entry.item.pending||entry.item.read)continue;
        entry.item.read=true;read++;
        s.opening?.ids.delete(entry.item.id);
      }
      s.revision++;
      withdraw(s,({id})=>s.items.get(id)?.item.read);
      count(s,Math.max(0,s.unread-read));publish();
      if(s.mode==='feed')void poll(s);
    }catch{if(live(s))feedback('未能标为已读，请稍后再试。')}
    finally{s.writing.delete(token)}
  }
  async function visit(s,row,fromCenter=false){
    withdraw(s,({key})=>key===row.key);
    const {id,type,version,pending,resolved}=row.item;
    try{
      if(await open(s.origin,{id,type,version,pending,resolved,...destination(s.origin,row.item)})===false)return;
      if(!live(s))return;
      if(fromCenter&&ready())window.hide();
      if(!pending)void mark(s,row);
    }catch{feedback('暂时无法打开这条通知。')}
  }
  function attach(conn){
    if(closed||!conn?.origin||!Number.isSafeInteger(conn.chatId)||!conn.chatId)return;
    const {origin,session}=conn,account=partitionFor(origin,conn.chatId),old=sources.get(origin);
    if(old&&old.account===account&&old.session===session){old.conn=conn;publish();return}
    if(old)detach(origin);
    const record=prefs.state.noticeDevices?.[account]||{};
    const device={deviceId:typeof record.deviceId==='string'?record.deviceId:undefined,
      targetId:validId(record.targetId)?record.targetId:undefined,enabled:record.enabled,removed:record.removed};
    const s={key:String(++serial),conn,session,origin,account,device,checkBinding:true,mode:'loading',
      abort:new AbortController(),seen:new Set(Array.isArray(record.seen)?record.seen:[]),buffer:new Map(),
      items:new Map(),writing:new Set(),unread:0,revision:0};
    sources.set(origin,s);publish();void poll(s);
  }
  function detach(origin){
    const s=sources.get(origin);
    if(!s)return;
    sources.delete(origin);clearTimeout(s.timer);s.abort.abort();withdraw(s,()=>true);
    count(s,0);publish();
  }
  function refresh(){
    for(const s of sources.values()){
      withdraw(s,({id})=>!s.items.has(id)||!allowed(s,s.items.get(id).item));
      void poll(s);
    }
    publish();
  }

  // The aggregate is confined to one local main frame. Give it display text
  // and ephemeral handles only. Even identical event IDs do not share handles.
  const ready=()=>window&&!window.isDestroyed()&&window.webContents.getURL()===localURL;
  function feedback(text){if(ready())window.webContents.send('obd:center-feedback',text)}
  function publish(reset=false){
    if(!ready())return;
    const hosts=Array.from(sources.values(),s=>({key:s.key,name:label(s),unread:s.unread,mode:s.mode,canMarkAll:canMarkAll(s),
      offline:s.offline,bindingError:s.bindingError,items:Array.from(s.items.values(),({key,item})=>{
        const {type,title,body,createdAt,read,pending,resolved}=item;
        return {key,type,title,body,createdAt,read,pending,resolved};
      })}));
    const snapshot={hosts,current:current()?.key,dark:alerts.dark};
    const text=JSON.stringify(snapshot);
    if(text===last&&!reset)return;
    last=text;window.webContents.send('obd:center-state',snapshot,reset);
  }
  function action(name,key){
    if(name==='close')return window.close();
    if(name==='min')return window.minimize();
    if(name==='max')return window.isMaximized()?window.unmaximize():window.maximize();
    const host=current();
    if(name==='settings'&&host&&key===host.key){
      void Promise.resolve().then(()=>live(host)&&open(host.origin,{path:management})).catch(()=>feedback('无法打开通知设置。'));
      return;
    }
    for(const s of sources.values()){
      if(name==='readAll'&&(key==='all'||s===host&&s.key===key))void mark(s);
      if(name!=='read'&&name!=='open')continue;
      const row=[...s.items.values()].find(r=>r.key===key);
      if(!row)continue;
      if(name==='read')void mark(s,row);else void visit(s,row,true);
      return;
    }
  }
  function show(origin){
    if(closed)return;
    here=origin||active();
    // Only controllers attached at opening belong to this batch. null waits
    // for their first successful sync; a later attach has no scope until reopen.
    if(!window||window.isDestroyed()||(!window.isVisible()&&!window.isMinimized())){
      for(const s of sources.values())s.opening=s.synced?readScope(s):null;
    }
    function reveal(){
      if(!ready())return;
      publish(true);
      if(window.isMinimized())window.restore();
      showWindow(window);window.focus();
    }
    if(window&&!window.isDestroyed())return reveal();
    const {screen}=electron,main=()=>current()?.conn.main;
    const {area}=popupRegion(screen,main());
    const options={...windowOptions('downloads',area),width:Math.min(510,area.width-32),height:Math.min(605,area.height-32),
      title:'通知中心 · OpenBear Desktop',minWidth:320,minHeight:280};
    const layout=auxiliaryLayout('notifications',options,screen,prefs,'',main);
    const win=window=windowFor(options,'notifications-preload.cjs',{partition:'obd-notifications'},true);
    layout(win);bindFrame(win);
    const wc=win.webContents;
    wc.session.setPermissionRequestHandler((_,__,allow)=>allow(false));
    wc.session.setPermissionCheckHandler(()=>false);
    wc.setWindowOpenHandler(()=>({action:'deny'}));
    for(const event of ['will-navigate','will-redirect','will-frame-navigate'])wc.on(event,e=>e.preventDefault());
    wc.ipc.on('obd:center-action',(e,name,key)=>{
      if(window===win&&ready()&&win.isFocused()&&e.sender===wc&&e.senderFrame===wc.mainFrame&&e.senderFrame.url===localURL)action(name,key);
    });
    win.once('closed',()=>{window=null;last=null});
    wc.on('did-finish-load',reveal);
    void win.loadFile(page).catch(()=>{if(!win.isDestroyed())win.destroy()});
  }
  function close(){
    closed=true;
    if(window&&!window.isDestroyed())window.destroy();
    for(const origin of sources.keys())detach(origin);
  }
  return {attach,detach,refresh,activity,unread:origin=>sources.get(origin)?.unread||0,show,close};
}
module.exports={noticeCenter};
