// Exercise the real Electron updater with a deterministic clock, simulated controller and no I/O.
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../src/updates.cjs'),'utf8');
const day=86400000,retry=300000;
const origin='https://ob.invalid',other='https://other.invalid';
function fixture({blocked='',dev=false,legacy=false}={}){
  const sent=[],queries=[],replies=[],identities=[];
  const marker=Object.freeze({version:'1.0.0',sha256:'a'.repeat(64),runtime:1,runtimeHash:'f'.repeat(64),pending:''});
  let selected=origin;
  const runtime={state:{blocked,dev,auto:false},running:marker,trust:{runtime:1},updateOrigin:()=>selected,
    get:()=>null,receive:()=>false,identity:device=>{identities.push(device);return device?marker:null}};
  if(legacy)delete runtime.updateOrigin;
  let refresh;
  const context={module:{},require:name=>{if(name==='node:crypto')return require(name);assert.equal(name,'electron');return {app:{}}},__obdRuntime:runtime,
    URLSearchParams,AbortSignal,AbortController,URL,Buffer,
    setInterval:()=>1,clearInterval:()=>{},
    setTimeout:(fn,delay)=>(refresh={fn,delay}),clearTimeout:()=>{refresh=null}};
  vm.runInNewContext(source,context);
  const updates=context.module.exports;
  const conn={origin,device:{serverId:'ob',enrolledAtMs:123},request:async(url,options)=>{
    if(url==='/api/client/report')sent.push(JSON.parse(options.body));else queries.push(url);
    const reply=replies.shift();if(reply instanceof Error)throw reply;
    return reply||{ok:true};
  }};
  const tick=()=>new Promise(r=>setImmediate(r));
  return {updates,conn,runtime,marker,sent,queries,replies,identities,tick,select:value=>{selected=value},delay:()=>refresh?.delay,async run(){refresh.fn();await tick()}};
}
function developmentDownloads(){
  const {updates,runtime}=fixture({dev:true});
  assert.equal(updates.developmentKey(),'');
  runtime.canDev=true;
  const publicKey=Buffer.alloc(32,41);
  runtime.trust.keys=['',publicKey.toString('base64')];
  assert.equal(updates.developmentKey(),require('node:crypto').createHash('sha256').update(publicKey).digest('hex'));
  runtime.state.dev=false;
  assert.equal(updates.developmentKey(),'');
}
developmentDownloads();
async function timers(){
  const f=fixture();f.updates.connect(f.conn);await f.tick();assert.equal(f.delay(),3500);
  const delays=[];
  for(const reply of [{state:'unavailable',retryAfterSeconds:300},new Error('offline'),Object.assign(Error(),{status:503}),
      {state:'available',target:{version:'1.0.1',sha256:'b'.repeat(64)}},{state:'unavailable'},Object.assign(Error(),{status:404})]){
    f.replies.push(reply);await f.run();delays.push(f.delay());
    if(reply.retryAfterSeconds)assert.match(f.updates.snapshot().message,/5 分钟/);
    if(reply.state==='available')assert.equal(f.updates.snapshot().state,'available','auto-off must not download');
  }
  assert.deepEqual(delays,[retry,retry,retry,day,day,day]);
  assert.equal(f.queries.length,6);assert.ok(f.queries.every(q=>q.includes('check=0')));
  assert.equal(f.sent.length,1);assert.deepEqual(f.sent[0],f.marker);
  f.replies.push({state:'current'});await f.updates.action('check');
  assert.ok(f.queries.at(-1).includes('check=1'));assert.equal(f.delay(),day);
  f.updates.disconnect();assert.equal(f.delay(),undefined);
  const dev=fixture({dev:true});dev.updates.connect(dev.conn);dev.replies.push({state:'current'});await dev.run();
  assert.equal(dev.delay(),retry);dev.updates.disconnect();
}
async function reports(){
  const blocked='b'.repeat(64);
  for(const code of ['','invalid_client_report','server_not_found']){
    const f=fixture({blocked});
    if(code)f.replies.push(Object.assign(Error(),{code,status:400}));
    f.updates.connect(f.conn);await f.tick();
    assert.deepEqual(f.sent[0],{...f.marker,blockedSha256:blocked});
    assert.equal('blockedSha256' in f.marker,false);
    if(code==='invalid_client_report')assert.deepEqual(f.sent[1],f.marker);
    else assert.equal(f.sent.length,1);
    f.updates.disconnect();
  }
}
async function legacyLauncher(){
  const f=fixture({legacy:true});
  let received=0;f.runtime.receive=()=>received++;
  f.updates.connect(f.conn);await f.updates.action('check');await f.updates.action('download');
  assert.deepEqual(f.identities,[null]);assert.equal(received,0);
  assert.equal(f.sent.length+f.queries.length,0);assert.equal(f.delay(),undefined);
  assert.equal(f.updates.snapshot().state,'offline');assert.match(f.updates.snapshot().message,/启动器.*完整安装包/);
  f.updates.disconnect();assert.match(f.updates.snapshot().message,/完整安装包/);
}
async function pinning(){
  const f=fixture(),{updates,conn,runtime}=f;
  const foreign={...conn,origin:other};
  const offer={state:'available',target:{version:'1.0.1',sha256:'b'.repeat(64)}};
  updates.connect(foreign);await updates.action('check');
  assert.equal(f.sent.length+f.queries.length,0);assert.equal(f.delay(),undefined);
  f.select('');updates.connect(conn);assert.equal(f.sent.length,0);
  f.select(origin);updates.connect(conn);await f.tick();
  assert.equal(updates.canChangeSource(),true);
  updates.connect(foreign);assert.equal(f.sent.length,1);
  f.replies.push(Error('offline'));await f.run();assert.equal(f.delay(),retry);
  updates.connect(foreign);assert.equal(f.sent.length,1,'offline must not switch sources');
  let resolve;f.replies.push(new Promise(r=>resolve=r));
  let enabled;updates.subscribe(()=>{enabled=updates.canChangeSource()});
  const check=updates.action('check');assert.equal(updates.canChangeSource(),false);assert.equal(enabled,false);
  updates.disconnect();f.select(other);updates.connect(foreign);
  resolve(offer);await check;assert.equal(updates.snapshot().state,'idle','ignore stale checks');
  assert.equal(updates.canChangeSource(),true);
  f.replies.push(offer);await updates.action('check');assert.equal(updates.snapshot().state,'available');
  assert.equal(enabled,true,'settings must be notified when a check finishes');
  let fetched=0;foreign.session={fetch:async()=>{fetched++}};
  f.select(origin);await updates.action('download');assert.equal(fetched,0);
  assert.equal(updates.snapshot().state,'offline');assert.equal(updates.snapshot().target,'');
  runtime.state.trial='trial';assert.equal(updates.canChangeSource(),false);runtime.state.trial='';
  runtime.rollback=()=>{runtime.state.pending='previous'};
  await updates.action('rollback');assert.equal(updates.canChangeSource(),false);
}
async function nodeSource(){
  const {updates,conn,runtime,sent,tick}=fixture();
  const calls=[];
  runtime.identity=(device,source)=>{calls.push(['identity',device,source]);return null};
  runtime.receive=()=>calls.push(['receive']);
  conn.deferred=true;updates.connect(conn);await tick();assert.deepEqual(calls,[]);
  conn.deferred=false;updates.connect(conn);await tick();
  assert.deepEqual(calls,[['identity',conn.device,origin]],'unverified device must not claim the inbox');
  assert.equal(sent.length,0);
  runtime.identity=()=>({pending:runtime.state.pending||''});
  runtime.receive=()=>{runtime.state.pending='2.0.0';return true};
  updates.connect(conn);await tick();assert.deepEqual(sent,[{pending:'2.0.0'}]);
  assert.equal(updates.snapshot().state,'pending');assert.equal(updates.canChangeSource(),false);
}
Promise.allSettled([timers(),reports(),legacyLauncher(),pinning(),nodeSource(),pauseTransfer(false),pauseTransfer(true)]).then(results=>{
  for(const result of results)if(result.status==='rejected'){console.error(result.reason);process.exitCode=1}
  if(!process.exitCode)console.log('PASS: pinned source, paused transfer, retry cadence and blocked core reports (including N-1)');
});

async function pauseTransfer(change){
  const f=fixture();
  let release,reads=0,staged=0;
  const first=new Promise(r=>release=r);
  const marker=Buffer.from(JSON.stringify({ok:true,manifest:JSON.stringify({version:'1.0.1'})}));
  const stream={getReader:()=>({read:async()=>{
    if(++reads===1){await first;return {value:marker}}
    return {done:true};
  }})};
  f.conn.session={fetch:async url=>{
    assert.equal(new URL(url).origin,origin);return {ok:true,headers:new Headers(),body:stream};
  }};
  f.updates.connect(f.conn);await f.tick();
  f.replies.push({state:'available',target:{version:'1.0.1',sha256:'b'.repeat(64)}});
  await f.updates.action('check');
  f.runtime.stage=(_data,_sha,_manual,source)=>{assert.equal(source,origin);staged++;f.runtime.state.pending='next'};
  const work=f.updates.action('download');await f.tick();
  await f.updates.action('pause');release();await f.tick();
  assert.equal(f.updates.snapshot().paused,true);assert.equal(reads,1);assert.equal(staged,0);
  assert.equal(f.updates.canChangeSource(),false);
  if(change)f.select(other);
  await f.updates.action('resume');await work;
  assert.equal(staged,change?0:1);assert.equal(f.updates.snapshot().paused,false);
  assert.equal(f.updates.canChangeSource(),change);
  f.updates.disconnect();
}
