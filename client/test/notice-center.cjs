'use strict';
// Plain Node replays the transport. An isolated Electron run with a fresh
// OBD_FIXTURE_DIR also exercises the real local page and preload (no network).
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const core=path.resolve(process.env.OBD_TEST_CORE||path.join(__dirname,'..'));
const {noticeCenter}=require(path.join(core,'src/notice-center.cjs'));
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const failure=status=>Object.assign(Error('fixture'),{status});
const item=(id,extra={})=>({id,type:'completed',title:'巡检完成',body:'核对最新结果',createdAt:Date.now(),
  conversationUuid:'private-conversation',version:9,read:false,pending:false,resolved:false,notify:true,...extra});
function room(id,items,chatId=17){
  const r={name:id==='a'?'日常':'工作',origin:`https://${id}.invalid`,chatId,session:{},main:null,
    items,registrations:[],reads:[],target:null,async request(route,options){
      const url=new URL(route,r.origin),body=options.body&&JSON.parse(options.body);
      if(r.error)throw failure(r.error);
      if(url.pathname==='/api/conversation-tree/status')return r.status;
      if(r.legacy)throw failure(r.legacy);
      if(url.pathname==='/api/notifications/desktop'){
        r.registrations.push(body);
        if(body.enabled&&!r.target)r.target={id:'desktop:'+id,current:true,enabled:true,kind:'desktop'};
        return {targetId:r.target?.id||''};
      }
      if(url.pathname==='/api/notifications/settings')return {targets:r.target?[r.target]:[]};
      if(url.pathname==='/api/notifications/read'){
        r.reads.push(body);
        const rows=body.all?r.items.slice(r.items.findIndex(i=>i.id===body.through)):r.items.filter(i=>i.id===body.id);
        for(const row of rows)if(!row.pending)row.read=true;
        return {ok:true};
      }
      if(url.pathname!=='/api/notifications')throw Error('unexpected route');
      const on=r.target?.enabled&&url.searchParams.get('targetId')===r.target.id;
      return {items:r.items.map(row=>({...row,notify:on&&row.notify&&!row.read&&!row.resolved})),unread:r.items.filter(row=>!row.read).length,
        readThrough:r.noBoundary?undefined:r.items[0]?.id||''};
    }};
  return r;
}
function fixture(options={}){
  const alerts={dark:false,queue:[],show(data,onOpen,replace){
    const entry={data,onOpen,replace,win:{isDestroyed:()=>!this.queue.includes(entry),destroy:()=>this.queue.splice(this.queue.indexOf(entry),1)}};
    this.queue.push(entry);
  }};
  const prefs={state:{notices:true,noticeDevices:{}},save(values){Object.assign(this.state,values)}};
  const visited=[],expired=[];
  let changes=0;
  const center=noticeCenter({alerts,prefs,active:()=>'',changed:()=>changes++,expired:origin=>expired.push(origin),
    open:(origin,row)=>{visited.push({origin,row})},...options});
  return {center,prefs,alerts,visited,expired,changes:()=>changes};
}
async function replay(){
  const {center,prefs,alerts,visited,expired,changes}=fixture();
  const a=room('a',[item('same')]),b=room('b',[item('same',{type:'waiting',pending:true,interactionId:'ask-1'})]);
  const old={kind:'completed',title:'旧界面事件',conversationUuid:'private-conversation',version:9};
  center.attach(a);center.attach(a);center.activity(a.origin,old);center.attach(b);await tick();
  assert.deepEqual([a.registrations.length,b.registrations.length,alerts.queue.length,changes()],[1,1,2,2]);
  assert.notEqual(a.registrations[0].deviceId,b.registrations[0].deviceId);
  assert.doesNotMatch(JSON.stringify(prefs.state.noticeDevices),/private-conversation|巡检|ask-1/);
  const find=name=>alerts.queue.find(p=>p.data.title.startsWith(name+' · '));
  find(a.name).win.destroy();center.refresh();center.activity(a.origin,old);await tick();
  assert.equal(changes(),2);assert.equal(center.unread(a.origin),1);assert.equal(alerts.queue.length,1);
  const ask=find(b.name);ask.onOpen();await tick();
  assert.equal(visited[0].origin,b.origin);assert.equal(visited[0].row.interactionId,'ask-1');
  assert.deepEqual(b.reads,[]);assert.equal(center.unread(b.origin),1);
  center.detach(a.origin);center.attach(a);await tick();
  assert.equal(alerts.queue.length,0);assert.equal(a.registrations.length,1);
  a.items.unshift(item('route',{conversationUuid:'',path:'/cron?folderId=42&desktop=ignored#ignored'}));
  b.items.unshift(item('pending',{type:'waiting',pending:true,interactionId:'ask-2'}));
  center.refresh();await tick();find(a.name).onOpen();await tick();
  assert.equal(visited.at(-1).row.path,'/cron?folderId=42');assert.deepEqual(a.reads,[{id:'route'}]);
  const pending=find(b.name);b.items[0].read=true;center.refresh();await tick();
  assert.ok(pending.win.isDestroyed());pending.onOpen();assert.equal(visited.length,2);
  b.items[1].resolved=b.items[1].read=true;b.items[1].pending=false;
  a.main={isVisible:()=>true,isFocused:()=>true,webContents:{getURL:()=>a.origin+'/chat?id=private-conversation'}};
  a.items.push(item('quiet'));center.refresh();await tick();a.main=null;center.refresh();await tick();
  assert.equal(alerts.queue.length,0);assert.equal(center.unread(a.origin),2);
  a.error=503;center.refresh();await tick();assert.equal(center.unread(a.origin),2);assert.deepEqual(expired,[]);
  a.error=null;a.items.push(item('new'));center.refresh();await tick();assert.equal(alerts.queue.length,1);
  prefs.state.notices=false;center.refresh();await tick();assert.equal(alerts.queue.length,0);
  assert.equal(a.registrations.at(-1).enabled,false);
  const c=room('c',[item('muted')]);center.attach(c);await tick();assert.equal(c.registrations.length,0);
  assert.equal(center.unread(c.origin),1);
  prefs.state.notices=true;center.refresh();await tick();assert.equal(alerts.queue.length,0);
  assert.equal(c.registrations.length,1);assert.equal(a.registrations.at(-1).deviceId,a.registrations[0].deviceId);
  a.target=null;center.detach(a.origin);center.attach(a);await tick();center.refresh();await tick();
  assert.equal(a.registrations.length,3,'removed target stays removed');
  b.error=401;center.refresh();await tick();assert.deepEqual(expired,[b.origin]);assert.equal(center.unread(b.origin),0);
  const account=room('a',[item('same',{conversationUuid:'',path:'//other.invalid/servers',origin:b.origin})],76);
  center.attach(account);await tick();
  find(account.name).onOpen();await tick();
  assert.equal(visited.at(-1).origin,a.origin);assert.equal(visited.at(-1).row.path,undefined);
  account.items.push(item('unread'));center.refresh();await tick();
  assert.notEqual(account.registrations[0].deviceId,a.registrations[0].deviceId);
  let reject,signal;
  const slow={...a,request:(_,opts)=>{signal=opts.signal;return new Promise((_,fail)=>reject=fail)}};
  center.attach(slow);center.attach(account);reject(failure(401));await tick();
  assert.equal(signal.aborted,true);assert.deepEqual(expired,[b.origin]);assert.equal(center.unread(a.origin),1);
  center.close();assert.equal(alerts.queue.length,0);

  const legacy=fixture(),other=room('old',[]);other.legacy=404;
  legacy.center.attach(other);legacy.center.activity(other.origin,old);await tick();
  legacy.center.activity(other.origin,old);legacy.center.activity(other.origin,{...old,kind:'waiting',interactionId:'ask'});
  assert.equal(legacy.alerts.queue.length,2);assert.equal(other.registrations.length,0);
  const waiting=legacy.alerts.queue.at(-1);
  legacy.prefs.state.completed=false;
  legacy.center.activity(other.origin,{...old,version:10,explicitTarget:true});
  assert.equal(legacy.alerts.queue.length,1);assert.equal(legacy.alerts.queue[0],waiting);
  legacy.prefs.state.completed=true;
  other.status={items:[],activityItems:[]};legacy.center.refresh();await tick();
  assert.equal(legacy.alerts.queue.length,0);assert.equal(legacy.center.unread(other.origin),0);
  other.legacy=false;other.items.push(item('upgraded'));legacy.center.refresh();await tick();
  assert.equal(other.registrations.length,1);assert.equal(legacy.alerts.queue.length,1);
  legacy.center.close();

  const local=fixture(),device=room('local',[]);
  Object.assign(local.prefs.state,{completed:false,failed:false,waiting:false});
  local.center.attach(device);await tick();
  for(const type of ['completed','failed','waiting','cron_completed','webhook_completed','agent','cron_failed','webhook_failed']){
    device.items.unshift(item(type,{type}));local.center.refresh();await tick();
    assert.equal(local.alerts.queue.length,0,type);
  }
  local.prefs.state.completed=true;local.center.refresh();await tick();
  assert.equal(local.alerts.queue.length,0,'unmuting does not replay suppressed receipts');
  device.items.unshift(item('new-failure',{type:'cron_failed'}),item('success',{type:'webhook_completed'}),
    item('failed-agent',{type:'agent',taskCategory:'failed'}));
  local.center.refresh();await tick();
  assert.deepEqual(local.alerts.queue.map(r=>r.replace.id),['success']);
  local.prefs.state.completed=false;local.prefs.state.failed=true;
  device.items.unshift(item('failed-now',{type:'webhook_failed'}),item('agent-now',{type:'agent'}),
    item('agent-failure-now',{type:'agent',taskCategory:'failed'}));
  local.center.refresh();await tick();
  assert.deepEqual(local.alerts.queue.map(r=>r.replace.id),['agent-failure-now','failed-now']);
  local.prefs.state.failed=false;device.items.unshift(item('unchanged',{type:'server'}));
  local.center.refresh();await tick();
  assert.deepEqual(local.alerts.queue.map(r=>r.replace.id),['unchanged']);
  local.center.close();

  const explicit=fixture(),chosen=room('chosen',[]);
  Object.assign(explicit.prefs.state,{completed:false,failed:false,waiting:false});
  explicit.center.attach(chosen);await tick();
  for(const type of ['completed','failed','waiting','cron_completed','webhook_completed','agent','cron_failed','webhook_failed']){
    chosen.items.unshift(item(type,{type,explicitTarget:true}));explicit.center.refresh();await tick();
    assert.deepEqual(explicit.alerts.queue.map(e=>e.replace.id),[type]);
    explicit.alerts.queue[0].win.destroy();
  }
  chosen.items.unshift(item('not-chosen',{explicitTarget:true,notify:false}),item('no-flag',{explicitTarget:'true'}));
  explicit.center.refresh();await tick();assert.equal(explicit.alerts.queue.length,0);
  chosen.main={isVisible:()=>true,isFocused:()=>true,webContents:{getURL:()=>chosen.origin+'/chat?id=private-conversation'}};
  chosen.items.unshift(item('foreground',{explicitTarget:true}));explicit.center.refresh();await tick();
  chosen.main=null;explicit.center.refresh();await tick();assert.equal(explicit.alerts.queue.length,0);
  chosen.target.enabled=false;chosen.items.unshift(item('disabled',{explicitTarget:true}));
  explicit.center.refresh();await tick();assert.equal(explicit.alerts.queue.length,0);
  explicit.prefs.state.notices=false;chosen.target.enabled=true;chosen.items.unshift(item('off',{explicitTarget:true}));
  explicit.center.refresh();await tick();assert.equal(explicit.alerts.queue.length,0);
  explicit.center.close();
  console.log('通知中心：多主控、多账号、重连、回收、免扰、同源定位、停用与旧版回退通过');
}

async function ui(electron,dir){
  const {BrowserWindow}=electron;
  let win;
  const {center,alerts,visited,prefs}=fixture({electron,windowFor:(options,preload,extra,child)=>{
    assert.equal(child,true);
    return win=new BrowserWindow({frame:false,show:false,transparent:true,autoHideMenuBar:true,...options,
      webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,preload:path.join(core,'src',preload),...extra}});
  }});
  const now=Date.now(),a=room('a',[item('same',{type:'cron_completed',conversationUuid:'',path:'/cron',createdAt:now,title:'每日备份巡检',body:'任务已完成 · 耗时 1 分 26 秒'}),
    item('history',{type:'server',read:true,createdAt:now-5000000,title:'家用服务器续费',body:'距离下次续费还有 7 天。'})]);
  const b=room('b',[item('same',{pending:true,type:'waiting',interactionId:'ask',createdAt:now-7000,title:'新版本验收计划',body:'需要确认验收时间。'}),
    item('done',{createdAt:now-400000,title:'接口联调清单',body:'4 个接口已核对，结果可查看。'})]);
  const js=code=>win.webContents.executeJavaScript(code);
  async function until(test){for(let i=0;i<120;i++){if(await test())return;await wait(35)}throw Error('timeout: '+test)}
  const rows=n=>until(()=>js(`document.querySelectorAll('li').length===${n}`));
  async function pointAt(selector){
    const point=await js(`(()=>{const b=document.querySelector('${selector}'),r=b.getBoundingClientRect();
      const x=Math.round(r.x+r.width/2),y=Math.round(r.y+r.height/2);if(b.disabled||!b.contains(document.elementFromPoint(x,y)))throw Error('target blocked');return {x,y}})()`);
    win.webContents.sendInputEvent({...point,type:'mouseMove'});
    return point;
  }
  async function click(selector){
    const point=await pointAt(selector);
    for(const type of ['mouseDown','mouseUp'])win.webContents.sendInputEvent({...point,type,button:'left',clickCount:1});
    await wait(60);
  }
  center.attach(a);center.attach(b);center.show(b.origin);
  await until(()=>win.isVisible()&&win.isFocused());await rows(4);
  assert.equal(await js('typeof require+typeof obd+typeof desktop'),'undefinedundefinedundefined');
  assert.equal(await js(`document.body.innerText.includes('private-conversation')`),false);
  await js(`document.querySelector('[data-action=readAll]').click()`);await wait(70);assert.deepEqual(a.reads,[]);
  function contrast(){
    const rgb=css=>css.match(/[\d.]+/g).map(Number);
    const luminance=values=>values.map(n=>n/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4)
      .reduce((l,v,i)=>l+v*[.2126,.7152,.0722][i],.05);
    return Math.min(...[...document.querySelectorAll('time,.pending .state,.detail,footer,[data-filter],[data-scope]')].map(el=>{
      const fg=luminance(rgb(getComputedStyle(el).color));
      let bg=rgb(getComputedStyle(document.body).backgroundColor);
      for(const ancestor of [el,el.parentElement,el.parentElement.parentElement].reverse()){
        const [r,g,b,a=1]=rgb(getComputedStyle(ancestor).backgroundColor);
        bg=[r,g,b].map((v,i)=>v*a+bg[i]*(1-a));
      }
      return Math.max(fg,luminance(bg))/Math.min(fg,luminance(bg));
    }));
  }
  for(const width of [510,390,320]){
    win.setContentSize(width,605);
    for(const dark of [false,true]){
      alerts.dark=dark;center.refresh();
      await until(()=>js(`window.innerWidth===${width}&&document.documentElement.classList.contains('dark')===${dark}`));
      await wait(80);
      const metrics=await js(`(()=>{const el=document.querySelector('.copy strong'),css=getComputedStyle(el);
        const controls=[...document.querySelectorAll('button:not([hidden])')].filter(b=>b.checkVisibility());
        return [document.body.scrollWidth<=innerWidth,document.querySelector('main').scrollWidth<=document.querySelector('main').clientWidth,
          controls.every(b=>b.offsetWidth>=32&&b.offsetHeight>=32),css.fontSize,css.fontWeight,css.lineHeight]})()`);
      assert.deepEqual(metrics,[true,true,true,'14px','600','22px']);
      for(const selector of ['[data-action=open]','time','[data-action=read]']){
        await pointAt(`li:first-child ${selector}`);
        await until(()=>js(`!!document.querySelector('li:first-child ${selector}:hover')`));
        const paint=await js(`(()=>{const row=document.querySelector('li'),open=row.querySelector('[data-action=open]');
          return [getComputedStyle(row).backgroundColor,getComputedStyle(open).backgroundColor,
            row.querySelector('[data-action=read]').getBoundingClientRect().right<=row.getBoundingClientRect().right];})()`);
        assert.notEqual(paint[0],'rgba(0, 0, 0, 0)','hover covers the notification and its actions');
        assert.deepEqual(paint.slice(1),['rgba(0, 0, 0, 0)',true]);
      }
      const ratio=await js(`(${contrast})()`);assert.ok(ratio>=4.5,`contrast ${ratio}`);
      const image=await win.webContents.capturePage();assert.ok(!image.isEmpty());
      fs.writeFileSync(path.join(dir,`center-${width}-${dark?'dark':'light'}.png`),image.toPNG());
    }
  }
  for(const type of ['keyDown','keyUp'])win.webContents.sendInputEvent({type,keyCode:'Tab'});
  await until(()=>js(`!!document.querySelector('button:focus-visible')`));
  await pointAt('header h1');
  await js(`document.querySelector('li [data-action=open]').focus()`);
  for(const type of ['keyDown','keyUp'])win.webContents.sendInputEvent({type,keyCode:'Tab'});
  await until(()=>js(`!!document.querySelector('li [data-action=read]:focus-visible')`));
  assert.ok(await js(`getComputedStyle(document.activeElement.closest('li')).backgroundColor!=='rgba(0, 0, 0, 0)'`));
  fs.writeFileSync(path.join(dir,'row-keyboard.png'),(await win.webContents.capturePage()).toPNG());
  await click('[data-scope=here]');await rows(2);await click('[data-action=readAll]');await rows(2);
  assert.deepEqual(b.reads,[{all:true,through:'same'}]);assert.deepEqual(a.reads,[]);assert.equal(center.unread(b.origin),1);
  await click('[data-filter=pending]');await rows(1);await click('li [data-action=open]');
  assert.equal(visited.at(-1).origin,b.origin);assert.equal(visited.at(-1).row.interactionId,'ask');
  await until(()=>!win.isVisible());center.show(b.origin);await rows(4);
  await click('[data-scope=here]');await click('[data-filter=pending]');await rows(1);
  b.items[0].read=true;center.refresh();await until(()=>center.unread(b.origin)===0);await rows(1);
  b.items[0].resolved=true;b.items[0].pending=false;center.refresh();await rows(0);
  await click('[data-filter=read]');await rows(2);assert.ok(await js(`!!document.querySelector('li.resolved')`));
  await click('li.resolved [data-action=open]');await until(()=>!win.isVisible());
  assert.ok(visited.at(-1).row.resolved);assert.ok(!Object.hasOwn(visited.at(-1).row,'interactionId'));
  center.show(a.origin);await rows(4);
  a.name='加长的日常主控别名测试';a.items[0].title='<img src="bad">'.repeat(15);center.refresh();
  await until(()=>js(`document.querySelector('li strong').textContent.startsWith('<img')`));
  assert.equal(await js('document.querySelectorAll("li img").length'),0);
  const visits=visited.length;
  await click('[data-action=read]');await until(()=>center.unread(a.origin)===0);
  assert.equal(visited.length,visits);assert.ok(win.isVisible());
  assert.deepEqual(a.reads,[{id:'same'}]);
  center.detach(b.origin);await rows(2);await click('[data-action=settings]');
  assert.equal(visited.at(-1).origin,a.origin);assert.equal(visited.at(-1).row.path,'/settings?section=notification-management');
  a.items.unshift(item('left-unread'));center.refresh();await rows(3);
  await click('[data-action=close]');await until(()=>win.isDestroyed());
  assert.equal(center.unread(a.origin),1);assert.equal(a.reads.length,1);

  // Existing sources pin the opening range. Take the first successful snapshot
  // for a source still loading; one attached after opening waits for a reopen.
  const c=room('older',[item('old'),item('prompt',{pending:true,type:'waiting'})]);
  c.noBoundary=true;c.error=503;center.attach(c);await tick();center.show(a.origin);
  await until(()=>win.isVisible()&&win.isFocused());await rows(3);
  c.error=null;center.refresh();await rows(5);
  const d=room('added',[item('other')]);center.attach(d);await rows(6);
  prefs.state.completed=false;
  a.items.unshift(item('new',{type:'cron_completed',explicitTarget:true}));c.items.unshift(item('late'));
  center.refresh();await rows(8);
  assert.ok(alerts.queue.some(r=>r.replace.id==='new'));
  assert.ok(!alerts.queue.some(r=>r.replace.id==='late'));
  await click('[data-action=readAll]');
  assert.deepEqual(a.reads.at(-1),{all:true,through:'left-unread'});
  assert.deepEqual(c.reads,[{id:'old'}]);assert.deepEqual(d.reads,[]);
  assert.deepEqual([a,c,d].map(r=>center.unread(r.origin)),[1,2,1]);
  assert.ok(await js(`document.querySelector('[data-action=readAll]').disabled`));
  assert.ok(alerts.queue.some(r=>r.replace.id==='new'),'newer desktop alert must not be retracted');
  await click('[data-action=close]');await until(()=>win.isDestroyed());
  center.show(a.origin);await until(()=>win.isVisible()&&win.isFocused());await rows(8);
  await click('[data-action=readAll]');
  assert.deepEqual(a.reads.at(-1),{all:true,through:'new'});
  assert.deepEqual(c.reads,[{id:'old'},{id:'late'}]);assert.deepEqual(d.reads,[{all:true,through:'other'}]);
  assert.deepEqual([a,c,d].map(r=>center.unread(r.origin)),[0,1,0]);
  center.close();
  console.log('隔离 Electron：本机通知中心深浅色、三档宽度、可信点击、过滤、同步、已读及退出通过');
}
if(process.versions.electron){
  const electron=require('electron'),{app}=electron,dir=process.env.OBD_FIXTURE_DIR;
  if(!dir||!path.isAbsolute(dir)||fs.readdirSync(dir).length)throw Error('Use a new, empty OBD_FIXTURE_DIR');
  const profile=path.join(dir,'profile');fs.mkdirSync(profile);
  for(const key of ['appData','userData','sessionData'])app.setPath(key,profile);
  app.on('window-all-closed',()=>{});
  app.whenReady().then(()=>ui(electron,dir)).then(()=>app.exit(),error=>{console.error(error);app.exit(1)});
}else replay().catch(error=>{console.error(error);process.exitCode=1});
