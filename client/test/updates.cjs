// Exercise the real Electron updater with a deterministic clock, simulated controller and no I/O.
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../src/updates.cjs'),'utf8');
const day=86400000,retry=300000;
function fixture({blocked='',dev=false}={}){
  const sent=[],queries=[],replies=[];
  const marker=Object.freeze({version:'1.0.0',sha256:'a'.repeat(64),runtime:1,runtimeHash:'f'.repeat(64),pending:''});
  const runtime={state:{blocked,dev,auto:false},running:marker,trust:{runtime:1},get:()=>null,receive:()=>false,identity:()=>marker};
  let refresh;
  const context={module:{},require:name=>{if(name==='node:crypto')return require(name);assert.equal(name,'electron');return {app:{}}},__obdRuntime:runtime,
    URLSearchParams,AbortSignal,AbortController,URL,Buffer,
    setInterval:()=>1,clearInterval:()=>{},
    setTimeout:(fn,delay)=>(refresh={fn,delay}),clearTimeout:()=>{refresh=null}};
  vm.runInNewContext(source,context);
  const updates=context.module.exports;
  const conn={request:async(url,options)=>{
    if(url==='/api/client/report')sent.push(JSON.parse(options.body));else queries.push(url);
    const reply=replies.shift();if(reply instanceof Error)throw reply;
    return reply||{ok:true};
  }};
  const tick=()=>new Promise(r=>setImmediate(r));
  return {updates,conn,runtime,marker,sent,queries,replies,tick,delay:()=>refresh?.delay,async run(){refresh.fn();await tick()}};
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
Promise.allSettled([timers(),reports(),pauseTransfer()]).then(results=>{
  for(const result of results)if(result.status==='rejected'){console.error(result.reason);process.exitCode=1}
  if(!process.exitCode)console.log('PASS: retry cadence and blocked core reports (including N-1)');
});

async function pauseTransfer(){
  const f=fixture();
  let release,reads=0,staged=0;
  const first=new Promise(r=>release=r);
  const marker=Buffer.from(JSON.stringify({ok:true,manifest:JSON.stringify({version:'1.0.1'})}));
  const stream={getReader:()=>({read:async()=>{
    if(++reads===1){await first;return {value:marker}}
    return {done:true};
  }})};
  f.conn.session={fetch:async()=>({ok:true,headers:new Headers(),body:stream})};
  f.conn.origin='https://ob.invalid';
  f.updates.connect(f.conn);await f.tick();
  f.replies.push({state:'available',target:{version:'1.0.1',sha256:'b'.repeat(64)}});
  await f.updates.action('check');
  f.runtime.stage=()=>staged++;
  const work=f.updates.action('download');await f.tick();
  await f.updates.action('pause');release();await f.tick();
  assert.equal(f.updates.snapshot().paused,true);assert.equal(reads,1);assert.equal(staged,0);
  await f.updates.action('resume');await work;
  assert.equal(staged,1);assert.equal(f.updates.snapshot().paused,false);
  f.updates.disconnect();
}
