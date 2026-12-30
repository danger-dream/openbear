'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');
const {generateKeyPairSync,sign}=require('node:crypto');
const {compare,digest}=require('../runtime/verify.cjs');
const source=fs.readFileSync(require.resolve('../src/updates.cjs'),'utf8');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'obd updater '));
const keys=[0,1].map(()=>generateKeyPairSync('ed25519'));
const pub=keys.map(k=>Buffer.from(k.publicKey.export({format:'jwk'}).x,'base64url'));
const suffix='win-x64.exe',bytes=Buffer.alloc(1<<20,37);
const target={version:'2.1.1',runtimeVersion:'2.1.0',runtimeHash:digest('new'),runtime:2,sha256:digest('new asar')};
const file={sha256:digest(bytes),bytes:bytes.length};
function signed(patch={},index=0){
  const manifest=JSON.stringify({schema:1,kind:'openbear-installers',keyId:digest(pub[index]),version:'2.1.0',runtime:2,
    runtimeHash:target.runtimeHash,coreSha256:digest('factory'),files:{[suffix]:file},...patch})+'\n';
  return {manifest,signature:sign(null,Buffer.from(manifest),keys[index].privateKey).toString('base64')};
}
function fixture({installer=signed(),auto=true,data=bytes,dev=false,release=target,osSuffix=suffix,folder,broken=false,
    origin='https://test.invalid',factory=digest('old core'),devKeyId,canDev=dev}={}){
  const profile=folder||fs.mkdtempSync(path.join(root,'user-'));
  let plan,launched=0,timer,staged,reply={state:'runtime',target:{...release},installer,devKeyId};
  const states=[],urls=[];
  const runtime={compare,canDev,running:{version:'1.0.1',runtimeHash:digest('old'),runtime:1,sha256:digest('running')},
    trust:{keys:pub.map(b=>b.toString('base64')),factory,runtime:1},state:{auto,dev},
    configure(k,v){this.state[k]=v},receive:()=>false,identity:()=>null,get:id=>id?{version:'2.1.1'}:null,
    stage(v){staged=v;this.state.pending='asar'}};
  const platform={detect:async()=>osSuffix,prepare:async p=>{
    if(broken===true)throw Error();
    plan=p;return ()=>{if(broken==='launch')throw Error();launched++};
  }};
  const app={getPath:()=>profile,isPackaged:true};
  let selected=origin;
  runtime.updateOrigin=()=>selected;
  const conn={origin:selected,request:async name=>{urls.push(name);return reply},session:{fetch:async(url,init)=>{
    urls.push(url);assert.equal(new URL(url).origin,selected);assert.equal(init.redirect,'error');assert.equal(init.credentials,'include');
    return new Response(new ReadableStream({start(c){c.enqueue(data.subarray(0,32));c.enqueue(data.subarray(32));c.close()}}),
      {headers:{'Content-Length':String(data.length)}});
  }}};
  const context={module:{},__obdRuntime:runtime,require:n=>{
    if(n==='electron')return {app};
    if(n.startsWith('./install-'))return platform;
    return n.startsWith('./')?require('../src/'+n.slice(2)):require(n);
  },process,AbortSignal,AbortController,Buffer,URL,URLSearchParams,
  setInterval:()=>1,clearInterval(){},clearTimeout(){},setTimeout:fn=>(timer=fn)};
  vm.runInNewContext(source,context);
  const updates=context.module.exports;
  updates.subscribe(x=>states.push(x));updates.connect(conn);
  return {profile,states,urls,updates,runtime,conn,select:value=>{selected=value},setReply:r=>{reply=r},run:()=>timer(),
    inspect:()=>require('../src/installer.cjs').installer(app,runtime,platform),
    get plan(){return plan},get launched(){return launched},get staged(){return staged}};
}
async function requestPackage(f){
  await f.updates.action('check');
  assert.equal(f.urls.length,1,'a manual check must not start a second action');
  const available=f.updates.snapshot();
  assert.ok(available.canInstall&&!available.pending);
  await f.updates.action('download');
  return f;
}
function payload(f){
  const root=path.join(f.profile,'installers');
  const dir=fs.readdirSync(root).find(item=>item.startsWith('update-'));
  return path.join(root,dir,`OBd-${target.runtimeVersion}-${suffix}`);
}
async function resume(mode){
  const cut=12345,first=fixture();
  first.conn.session.fetch=async()=>new Response(bytes.subarray(0,cut),{headers:{'Content-Length':String(bytes.length)}});
  await requestPackage(first);
  assert.equal(first.updates.snapshot().state,'error');
  assert.equal(fs.statSync(payload(first)).size,cut);
  if(mode==='corrupt')fs.writeFileSync(payload(first),Buffer.alloc(cut));
  const next=fixture({folder:first.profile,origin:mode==='other'?'https://other.invalid':undefined});
  const requests=[];
  next.conn.session.fetch=async(_,init)=>{
    requests.push(init.headers);
    if(mode==='old'||mode==='other')return new Response(bytes,{status:200});
    const start=mode==='invalid'?cut-1:cut;
    return new Response(bytes.subarray(cut),{status:206,headers:{'Content-Length':String(bytes.length-cut),
      'Content-Range':`bytes ${start}-${bytes.length-1}/${bytes.length}`}});
  };
  await requestPackage(next);
  assert.equal(requests.length,1,'do not repeat a full response from an N-1 controller');
  assert.equal(requests[0].Range,mode==='other'?undefined:`bytes=${cut}-`);
  assert.equal(requests[0]['If-Range'],mode==='other'?undefined:`"${file.sha256}"`);
  if(mode==='corrupt'||mode==='invalid'){
    assert.equal(next.updates.snapshot().state,'error');assert.equal(await next.updates.prepareQuit(false),null);
  }else{
    assert.equal(next.updates.snapshot().pending,target.runtimeVersion);
    await next.updates.prepareQuit(false);assert.deepEqual(fs.readFileSync(next.plan.file),bytes);
  }
}
async function recovery(){
  const first=await requestPackage(fixture({broken:true})),folder=first.profile;
  await assert.rejects(first.updates.prepareQuit(true));
  const otherBytes=Buffer.alloc(bytes.length,33),otherFile={sha256:digest(otherBytes),bytes:bytes.length};
  const other=await requestPackage(fixture({folder,data:otherBytes,installer:signed({files:{[suffix]:otherFile}})}));
  assert.equal(other.urls.length,2,'another digest must not consume the first package');
  (await other.updates.prepareQuit(false))();
  fs.writeFileSync(other.plan.resultPath,JSON.stringify({ok:false}));
  const failed=other.inspect();
  assert.ok(failed.failedFor(file.sha256)&&failed.failedFor(otherFile.sha256));
  const again=await requestPackage(fixture({folder}));
  assert.equal(again.urls.length,1);
  (await again.updates.prepareQuit(true))();
  const during=again.inspect();assert.ok(during.finishing);
  fs.writeFileSync(again.plan.resultPath,JSON.stringify({ok:true}));
  assert.ok(during.finishing,'old process must not turn a successful installation into a failure');
  assert.ok(fs.existsSync(again.plan.file));
  const installed=fixture({folder,factory:again.plan.coreSha256}).inspect();
  assert.ok(!installed.finishing&&!installed.failedFor(file.sha256));
  assert.ok(installed.failedFor(otherFile.sha256),'success must not clear another package failure');
  const crash=await requestPackage(fixture());
  await crash.updates.prepareQuit(false); // No will-quit callback: still just cached bytes.
  const before=await requestPackage(fixture({folder:crash.profile,broken:'launch'}));
  assert.equal(before.urls.length,1);
  assert.throws(await before.updates.prepareQuit(true));
  assert.ok(before.inspect().failedFor(file.sha256));
  const untrusted=fixture({folder:crash.profile});await untrusted.run();
  untrusted.runtime.trust.keys[0]=pub[1].toString('base64');
  await untrusted.updates.action('download');
  assert.ok(!untrusted.updates.snapshot().pending,'cached bytes require a currently trusted signature');
  fs.writeFileSync(payload(before),Buffer.alloc(bytes.length));
  const repaired=await requestPackage(fixture({folder:crash.profile}));
  assert.equal(repaired.urls.length,2,'a corrupt complete cache must be replaced, not installed');
  assert.deepEqual(fs.readFileSync(payload(repaired)),bytes);
  const abandoned=await requestPackage(fixture());
  (await abandoned.updates.prepareQuit(false))();
  const receipt=path.join(abandoned.plan.dir,'install.json');
  const stale=JSON.parse(fs.readFileSync(receipt,'utf8'));stale.time-=301000;
  fs.writeFileSync(receipt,JSON.stringify(stale));
  const helper=path.join(abandoned.plan.dir,'helper.json');
  fs.writeFileSync(helper,JSON.stringify({pid:456}));
  const ctx={module:{},require,process:{versions:{},pid:123,kill:(pid,signal)=>{
    assert.equal(pid,456);assert.equal(signal,0);
  }}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/installer.cjs'),'utf8'),ctx);
  const active=ctx.module.exports.installer({getPath:()=>abandoned.profile},abandoned.runtime,{});
  assert.ok(active.finishing&&fs.existsSync(abandoned.plan.file),'authorization may take longer than five minutes');
  fs.rmSync(helper);
  assert.ok(abandoned.inspect().failedFor(file.sha256));
  const recovered=await requestPackage(fixture({folder:abandoned.profile}));
  assert.equal(recovered.urls.length,1,'reuse the file after an interrupted helper');
  fs.writeFileSync(path.join(recovered.profile,'installers','failed.json'),JSON.stringify({sha256:otherFile.sha256}));
  const legacy=recovered.inspect();
  assert.ok(legacy.failedFor(otherFile.sha256)&&legacy.failedFor(file.sha256),'honor N-1 failure alongside new receipts');
}
async function automatic(){
  for(const osSuffix of require('../src/installer.cjs').formats){
    for(const dev of [false,true]){
      const version=dev?'2.1.0-dev.3':'2.1.0';
      const release=dev?{...target,version,runtimeVersion:version,sha256:digest('factory')}:target;
      const installer=signed({version,files:{[osSuffix]:file}},dev?1:0);
      const f=fixture({dev,release,installer,osSuffix,devKeyId:dev?digest(pub[1]):undefined});
      await f.run();
      assert.equal(f.updates.snapshot().pending,version,`auto ${osSuffix}, dev=${dev}`);
      assert.equal(f.urls.length,2);assert.equal(f.launched,0);
      await f.run();assert.equal(f.urls.length,3,'queued package is not fetched again');
      const launch=await f.updates.prepareQuit(false);assert.equal(f.launched,0);
      launch();assert.equal(f.launched,1);assert.equal(f.plan.suffix,osSuffix);
    }
  }
  for(const dev of [false,true]){
    const mixed=fixture({canDev:true,dev});await mixed.run();
    assert.equal(mixed.urls.length,1);assert.equal(mixed.updates.snapshot().changesTrust,true);
    assert.equal(await mixed.updates.prepareQuit(false),null);
    await mixed.updates.action('auto',true);assert.equal(mixed.urls.length,1);
    await mixed.updates.action('download',file.sha256);assert.equal(mixed.updates.snapshot().pending,target.runtimeVersion);
  }
  const off=fixture({auto:false});await off.run();assert.equal(off.urls.length,1);
  await off.updates.action('auto',true);assert.equal(off.updates.snapshot().pending,target.runtimeVersion);
  await off.updates.action('auto',false);assert.equal(await off.updates.prepareQuit(false),null);
  const trial=fixture();trial.runtime.state.trial='trial';await trial.run();assert.equal(trial.urls.length,1);
  const cancelled=fixture();await cancelled.run();await cancelled.updates.action('cancel',file.sha256);
  await cancelled.run();assert.equal(cancelled.urls.length,3,'do not fetch the cancelled file again');
  const next=fixture({folder:cancelled.profile});await next.run();assert.equal(next.urls.length,1);
  await next.updates.action('download',file.sha256);assert.equal(next.updates.snapshot().pending,target.runtimeVersion);
}
async function run(){
  await automatic();
  for(const mode of ['range','old','other','invalid','corrupt'])await resume(mode);
  await recovery();
  for(const cancel of [false,true]){
    const paused=fixture({auto:false});await paused.run();
    let entered;
    const waiting=new Promise(resolve=>{entered=resolve});
    paused.updates.subscribe(state=>{
      if(entered&&state.received===32&&!state.paused&&!state.verifying){
        const resolve=entered;entered=null;void paused.updates.action('pause');resolve();
      }
    });
    const download=paused.updates.action('download');
    await Promise.race([waiting,download]);await new Promise(resolve=>setImmediate(resolve));
    assert.equal(paused.updates.snapshot().paused,true);assert.equal(paused.updates.canChangeSource(),false);
    assert(!paused.updates.snapshot().pending);
    if(cancel)paused.updates.disconnect();
    else await paused.updates.action('resume');
    await download;
    assert.equal(paused.updates.snapshot().paused,false);
    if(cancel){
      assert.equal(fs.statSync(payload(paused)).size,32);
      assert.equal(await paused.updates.prepareQuit(false),null);
    }
    else assert.equal(paused.updates.snapshot().pending,'2.1.0');
  }
  const f=await requestPackage(fixture());
  assert.equal(f.updates.snapshot().pending,'2.1.0','explicit confirmation queues the matching base');
  assert.ok(f.urls[0].includes('installer='+suffix));assert.ok(f.urls[1].includes('/api/client/installer/'+file.sha256+'?'));
  assert.ok(f.states.some(x=>x.received===32&&x.total===bytes.length));assert.ok(f.states.some(x=>x.verifying));
  assert.equal(f.launched,0);assert.equal(f.plan,undefined);
  assert.equal(f.updates.canChangeSource(),false,'full installer queued');
  const handoff=await f.updates.prepareQuit(true);
  assert.equal(f.updates.canChangeSource(),false,'handing off to installer');
  assert.equal(f.launched,0);assert.equal(f.plan.relaunch,true);assert.deepEqual(fs.readFileSync(f.plan.file),bytes);
  assert.equal(fs.existsSync(path.join(f.plan.dir,'install.json')),false,'not committed until will-quit');
  handoff();handoff();assert.equal(f.launched,1);
  const during=fixture({folder:f.profile});await during.run();assert.equal(during.urls.length,0);
  assert.equal(during.updates.canChangeSource(),false,'OS approval pending');
  assert.ok(fs.existsSync(f.plan.file),'do not remove a package while the OS is waiting for approval');
  fs.writeFileSync(f.plan.resultPath,JSON.stringify({ok:false}));
  const retry=fixture({folder:f.profile});await retry.run();assert.equal(retry.urls.length,1,'failed package must not loop');
  assert.ok(retry.updates.snapshot().message);await retry.updates.action('download');
  assert.equal(retry.updates.snapshot().pending,'2.1.0');
  assert.equal(retry.urls.length,1,'OS rejection must not require another download');
  const cancelled=await requestPackage(fixture());
  assert.equal(cancelled.updates.snapshot().canCancel,true);
  await cancelled.updates.action('cancel',digest('stale'));assert.ok(cancelled.updates.snapshot().pending);
  await cancelled.updates.action('cancel',cancelled.updates.snapshot().pendingId);
  assert.equal(await cancelled.updates.prepareQuit(false),null);
  assert.ok(cancelled.updates.canChangeSource());assert.ok(!fs.readdirSync(path.join(cancelled.profile,'installers')).some(n=>n.startsWith('update-')));
  const manual=fixture({auto:false});await manual.run();assert.equal(manual.urls.length,1);assert.ok(manual.updates.snapshot().canInstall);
  await manual.updates.action('download');await manual.updates.prepareQuit(false);assert.equal(manual.plan.relaunch,false);
  const repacked=fixture({installer:signed({runtime:1}),release:{...target,runtime:1}});
  await requestPackage(repacked);assert.equal(repacked.updates.snapshot().pending,'2.1.0','same runtime level, new launcher hash requires full package');
  const tests=[{osSuffix:''},{installer:null},{installer:signed({kind:'core'})},{installer:signed({},1)},
    {installer:signed({runtimeHash:digest('wrong')})},{installer:signed({files:{'mac-arm64.dmg':file}})},
    {installer:signed({version:'0.9.0'}),release:{...target,runtimeVersion:'0.9.0'}},
    {installer:signed({files:{[suffix]:{...file,bytes:1}}})},{installer:{...signed(),signature:'invalid'}},
    {release:{...target,version:'2.1.0'}},{release:{...target,runtime:1}}];
  for(const options of tests){const x=fixture(options);await x.run();assert.equal(x.urls.length,1);assert.ok(!x.updates.snapshot().pending)}
  for(const data of [Buffer.alloc(bytes.length),bytes.subarray(0,200),Buffer.alloc(bytes.length+1)]){
    const x=await requestPackage(fixture({data}));assert.equal(x.updates.snapshot().state,'error');assert.ok(!x.updates.snapshot().pending);
  }
  const v='2.1.0-dev.3',devKeyId=digest(pub[1]);
  const development=fixture({dev:true,devKeyId,installer:signed({version:v,coreSha256:target.sha256},1),release:{...target,version:v,runtimeVersion:v}});
  await requestPackage(development);assert.equal(development.updates.snapshot().pending,v);
  assert.equal(new URL(development.urls[1]).searchParams.get('devKeyId'),devKeyId);
  await development.updates.action('dev',false);assert.ok(!development.updates.snapshot().pending);
  const bad=await requestPackage(fixture({broken:true}));await assert.rejects(bad.updates.prepareQuit(true));assert.equal(bad.launched,0);
  assert.equal(await bad.updates.prepareQuit(false),null);
  const again=await requestPackage(fixture({folder:bad.profile}));
  assert.equal(again.urls.length,1,'re-verify the prepared file without fetching it');
  assert.equal(typeof await again.updates.prepareQuit(false),'function');
  const changed=await requestPackage(fixture());changed.setReply({state:'withdrawn'});await changed.updates.action('check');
  assert.equal(changed.updates.snapshot().state,'withdrawn');assert.ok(!changed.updates.snapshot().pending);
  assert.equal(changed.updates.canChangeSource(),true);
  const other='https://other.invalid';
  const offered=fixture({auto:false});await offered.run();offered.select(other);
  await offered.updates.action('download');assert.equal(offered.urls.length,1,'never use a stale installer offer');
  const queued=await requestPackage(fixture());queued.select('');
  assert.equal(await queued.updates.prepareQuit(false),null);assert.equal(queued.plan,undefined);
  assert.deepEqual(fs.readdirSync(path.join(queued.profile,'installers')),[]);
  const preparing=await requestPackage(fixture());const work=preparing.updates.prepareQuit(false);
  preparing.select(other);await assert.rejects(work);assert.equal(preparing.plan,undefined);
  const ready=await requestPackage(fixture());const launch=await ready.updates.prepareQuit(true);
  ready.select(other);assert.throws(launch);assert.equal(ready.launched,0);
  const core=Buffer.from(JSON.stringify({ok:true,manifest:JSON.stringify({version:target.version}),core:'x'.repeat(1024)}));
  const normal=fixture({data:core});normal.setReply({state:'available',target});await normal.run();
  assert.ok(normal.staged);assert.equal(normal.urls.length,2);assert.ok(normal.states.some(x=>!x.packageUpdate&&x.received===32&&x.total===core.length));
  console.log('PASS automatic signed packages, trust changes, resume, cache, cancellation and quit handoff');
}
run().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>fs.rmSync(root,{recursive:true,force:true}));
