// Exercise the real updater with a deterministic clock, simulated controller and isolated profiles.
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'obd-updates-'));
const source=fs.readFileSync(require.resolve('../src/updates.cjs'),'utf8');
const day=86400000,retry=300000;
const origin='https://ob.invalid',other='https://other.invalid';
function fixture({blocked='',dev=false,legacy=false,store,profile=root}={}){
  const sent=[],queries=[],replies=[],identities=[];
  const marker=Object.freeze({version:'1.0.0',sha256:'a'.repeat(64),runtime:1,runtimeHash:'f'.repeat(64),pending:''});
  let selected=origin;
  const runtime=store||{state:{blocked,dev,auto:false},running:marker,trust:{runtime:1},updateOrigin:()=>selected,
    get:()=>null,receive:()=>false,identity:device=>{identities.push(device);return device?marker:null}};
  if(legacy)delete runtime.updateOrigin;
  const clocks=new Set(),refresh=()=>clocks.values().next().value;
  const context={module:{},require:name=>name==='electron'?{app:{getPath:()=>profile}}:require(name),__obdRuntime:runtime,
    URLSearchParams,AbortSignal,AbortController,URL,Buffer,
    setInterval:()=>1,clearInterval:()=>{},
    setTimeout:(fn,delay)=>{const handle={fn,delay};clocks.add(handle);return handle},clearTimeout:handle=>clocks.delete(handle)};
  vm.runInNewContext(source,context);
  const updates=context.module.exports;
  const conn={origin,device:{serverId:'ob',enrolledAtMs:123},request:async(url,options)=>{
    if(url==='/api/client/report')sent.push(JSON.parse(options.body));else queries.push(url);
    const reply=replies.shift();if(reply instanceof Error)throw reply;
    return reply||{ok:true};
  }};
  const tick=()=>new Promise(r=>setImmediate(r));
  return {updates,conn,runtime,marker,sent,queries,replies,identities,tick,select:value=>{selected=value},delay:()=>refresh()?.delay,async run(){const h=refresh();clocks.delete(h);await h.fn();await tick()}};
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
async function pendingPolicy(){
  const {runtime,updates,conn,replies,tick,queries}=fixture();
  const pending='b'.repeat(64),version='1.1.0';
  runtime.state.pending=pending;runtime.state.pendingFrom='d'.repeat(64);
  runtime.get=id=>id===pending?{version,sha256:pending}:null;
  runtime.configure=(k,v)=>{runtime.state[k]=v};
  updates.connect(conn);await tick();
  replies.push(new Error('offline'));await updates.action('check');
  assert.equal(updates.snapshot().pending,version);
  replies.push({state:'current',target:runtime.running,pendingWithdrawn:version});
  await updates.action('check');
  assert.equal(updates.snapshot().pending,'','withdrawn core must not survive a successful recheck');
  assert.equal(runtime.state.pendingFrom,'');
  assert.equal(new URL(queries.at(-1),origin).searchParams.get('pending'),version);
  assert.ok(updates.canChangeSource());
  updates.disconnect();
}
async function publisher(){
  const {runtime,updates,conn,replies,tick,queries,sent}=fixture({dev:true});
  const pub=Buffer.alloc(32,3),key=require('node:crypto').createHash('sha256').update(pub).digest('hex');
  runtime.canDev=true;runtime.trust.keys=['',pub.toString('base64')];
  updates.connect(conn);await tick();
  assert.equal(sent[0].devKeyId,key);assert.equal(runtime.running.devKeyId,undefined);
  replies.push({state:'available',target:{version:'1.2.0-dev.1',sha256:'e'.repeat(64)}});
  await updates.action('check');
  assert.equal(new URL(queries.at(-1),origin).searchParams.get('devKeyId'),key);
  updates.disconnect();
}
async function supersede(){
  const {compare,digest}=require('../runtime/verify.cjs');
  for(const mode of ['success','offline','bad','foreign','node','rollback','blocked','trial','older','equal','cross','race','manual','off','runtime','dev']){
    const f=fixture({dev:mode==='dev'}),{updates,runtime,conn,replies}=f;
    const prev='b'.repeat(64),next='c'.repeat(64),pub=Buffer.alloc(32,5);
    const waiting={...f.marker,version:mode==='dev'?'1.1.0-dev.2':'1.1.0',sha256:prev,keyId:digest(pub)};
    const target={...waiting,version:({dev:'1.1.0-dev.3',older:'1.0.1',equal:'1.1.0',cross:'1.2.0-dev.1'})[mode]||'1.2.0',sha256:next};
    if(mode==='runtime')target.runtimeHash='0'.repeat(64);
    if(mode==='dev'){runtime.canDev=true;runtime.trust.keys=['',pub.toString('base64')]}
    runtime.compare=compare;runtime.get=id=>id===prev?waiting:id===next?target:null;
    const s=runtime.state;Object.assign(s,{auto:mode!=='off',pending:prev,pendingFrom:digest(origin)});
    if(mode==='foreign')s.pendingFrom=digest(other);
    if(mode==='node')s.pendingFrom=s.binding=digest('device');
    if(mode==='rollback')Object.assign(s,{pendingFrom:'',previous:prev,blocked:s.current=f.marker.sha256});
    if(mode==='blocked')s.blocked=next;
    if(mode==='trial')s.trial=prev;
    let calls=0,stages=0;
    conn.session={fetch:async url=>{
      calls++;if(mode==='offline')throw Error();
      if(mode==='race')s.pending='d'.repeat(64);
      const manifest=url.endsWith(prev)?waiting:target;
      return new Response(JSON.stringify({ok:true,manifest:JSON.stringify(manifest)}));
    }};
    runtime.stage=(_,id,manual)=>{
      stages++;if(mode==='bad')throw Error('bad signature');
      if(!manual)assert.equal(s.pending,prev);
      s.pending=id;
    };
    updates.connect(conn);await f.tick();
    if(mode==='manual'){
      s.pending='';replies.push({state:'available',target:waiting});await updates.action('check');
      await updates.action('download');assert.equal(s.pending,prev);calls=stages=0;
    }
    replies.push({state:'available',target});await f.run();
    const success=['success','dev'].includes(mode);
    assert.equal(calls,Number(success||['bad','race','offline'].includes(mode)),mode);
    assert.equal(stages,Number(success||mode==='bad'),mode);
    assert.equal(s.pending,success?next:mode==='race'?'d'.repeat(64):prev,mode);
    assert.equal(updates.snapshot().state,'pending',mode);
    updates.disconnect();
  }
}
async function cancelAfterRollback(failed){
  const {digest}=require('../runtime/verify.cjs');
  const {store}=require('../runtime/store.cjs');
  const {generateKeyPairSync,sign}=require('node:crypto');
  const keys=generateKeyPairSync('ed25519');
  const pub=Buffer.from(keys.publicKey.export({format:'jwk'}).x,'base64url');
  const trust={runtime:1,runtimeHash:digest('runtime'),factory:digest('1.0.0'),keys:[pub.toString('base64')]};
  const profile=fs.mkdtempSync(path.join(root,'profile-'));
  const make=version=>{
    const target={schema:1,version,keyId:digest(pub),runtime:1,runtimeHash:trust.runtimeHash,
      runtimeVersion:'1.0.0',bytes:version.length,sha256:digest(version)};
    const manifest=JSON.stringify(target)+'\n';
    return {target,data:{ok:true,manifest,core:Buffer.from(version).toString('base64'),
      signature:sign(null,Buffer.from(manifest),keys.privateKey).toString('base64')}};
  };
  const first=make('1.0.0'),bad=make('1.1.0'),mid=make('1.1.1'),next=make('1.2.0'),later=make('1.3.0');
  fs.writeFileSync(path.join(profile,'desktop.json'),JSON.stringify({origin,device:{serverId:'ob',enrolledAtMs:123}}));
  fs.writeFileSync(path.join(profile,'core.asar'),Buffer.from(first.data.core,'base64'));
  fs.writeFileSync(path.join(profile,'manifest.json'),first.data.manifest);
  fs.writeFileSync(path.join(profile,'manifest.sig'),first.data.signature);
  const start=()=>{const s=store(profile,profile,trust);s.choose();return s};
  let s=start();s.stage(bad.data,'',false,origin);s=start();
  if(!failed){s.healthy();s.rollback()}
  let f,downloads=0,offered;
  function launch(){
    s=start();s.healthy();f=fixture({store:s,profile});
    f.conn.session={fetch:async()=>{downloads++;return Response.json(offered.data)}};
    f.updates.connect(f.conn);
  }
  async function check(item){offered=item;f.replies.push({state:'available',target:item.target});await f.run()}
  launch();assert.equal(s.state.blocked,bad.target.sha256);
  await check(bad);assert.equal(downloads,0);
  await check(next);assert.equal(s.state.pending,next.target.sha256);
  const configure=s.configure;s.configure=()=>{throw Error('state write interrupted')};
  await f.updates.action('cancel',next.target.sha256);
  assert.equal(s.state.pending,next.target.sha256);assert.equal(s.state.blocked,bad.target.sha256);
  s.configure=configure;
  await f.updates.action('cancel',next.target.sha256);
  assert.equal(s.state.pending,'');assert.equal(s.state.blocked,bad.target.sha256);
  assert.equal(f.sent.at(-1).blockedSha256,next.target.sha256,'the controller also needs the cancellation receipt');
  await check(bad);assert.equal(downloads,1);
  f.updates.disconnect();launch();
  await check(next);assert.equal(downloads,1);assert.ok(f.updates.snapshot().skipped);
  await f.updates.action('auto',false);await f.updates.action('auto',true);assert.equal(downloads,1);
  await check(mid);assert.equal(s.state.pending,mid.target.sha256);
  await check(next);assert.equal(s.state.pending,mid.target.sha256,'must not replace with a cancelled core');
  await check(later);assert.equal(s.state.pending,later.target.sha256,'do replace with a newer verified core');
  await f.updates.action('cancel',later.target.sha256);
  await check(next);assert.equal(downloads,3,'a second cancellation must not undo the first');
  await f.updates.action('download');assert.equal(s.state.pending,next.target.sha256);
  assert.equal(s.state.blocked,bad.target.sha256,'explicit retry must not clear an unrelated rollback');
  await f.updates.action('cancel',next.target.sha256);
  await check(bad);assert.equal(downloads,4);
  await f.updates.action('download');assert.equal(s.state.pending,bad.target.sha256);assert.equal(s.state.blocked,'');
  f.updates.disconnect();
}
Promise.allSettled([cancelAfterRollback(false),cancelAfterRollback(true),supersede(),pendingPolicy(),publisher(),timers(),reports(),
  legacyLauncher(),pinning(),nodeSource(),pauseTransfer(false),pauseTransfer(true)]).then(results=>{
  for(const result of results)if(result.status==='rejected'){console.error(result.reason);process.exitCode=1}
  if(!process.exitCode)console.log('PASS: pinned source, paused transfer, retry cadence, cancellations and blocked core reports (including N-1)');
}).finally(()=>fs.rmSync(root,{recursive:true,force:true}));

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
