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
function fixture({installer=signed(),auto=true,data=bytes,dev=false,release=target,osSuffix=suffix,folder,broken=false}={}){
  const profile=folder||fs.mkdtempSync(path.join(root,'user-'));
  let plan,launched=0,timer,staged,reply={state:'runtime',target:release,installer};
  const states=[],urls=[];
  const runtime={compare,canDev:true,running:{version:'1.0.1',runtimeHash:digest('old'),runtime:1,sha256:digest('running')},
    trust:{keys:pub.map(b=>b.toString('base64')),factory:digest('old core'),runtime:1},state:{auto,dev},
    configure(k,v){this.state[k]=v},receive:()=>false,identity:()=>null,get:id=>id?{version:'2.1.1'}:null,
    stage(v){staged=v;this.state.pending='asar'}};
  const platform={detect:async()=>osSuffix,prepare:async p=>{if(broken)throw Error();plan=p;return ()=>launched++}};
  const app={getPath:()=>profile,isPackaged:true};
  let selected='https://test.invalid';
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
  return {profile,states,urls,updates,runtime,conn,select:value=>{selected=value},setReply:r=>{reply=r},run:()=>timer(),get plan(){return plan},get launched(){return launched},get staged(){return staged}};
}
async function run(){
  for(const cancel of [false,true]){
    const paused=fixture();
    let entered;
    const waiting=new Promise(resolve=>{entered=resolve});
    paused.updates.subscribe(state=>{
      if(entered&&state.received===32&&!state.paused&&!state.verifying){
        const resolve=entered;entered=null;void paused.updates.action('pause');resolve();
      }
    });
    const download=paused.run();
    await Promise.race([waiting,download]);await new Promise(resolve=>setImmediate(resolve));
    assert.equal(paused.updates.snapshot().paused,true);assert.equal(paused.updates.canChangeSource(),false);
    assert(!paused.updates.snapshot().pending);
    if(cancel)paused.updates.disconnect();
    else await paused.updates.action('resume');
    await download;
    assert.equal(paused.updates.snapshot().paused,false);
    if(cancel)assert.deepEqual(fs.readdirSync(path.join(paused.profile,'installers')),[]);
    else assert.equal(paused.updates.snapshot().pending,'2.1.0');
  }
  const f=fixture();await f.run();
  assert.equal(f.updates.snapshot().pending,'2.1.0','automatic installation must queue the matching base');
  assert.ok(f.urls[0].includes('installer='+suffix));assert.ok(f.urls[1].includes('/api/client/installer/'+file.sha256+'?'));
  assert.ok(f.states.some(x=>x.received===32&&x.total===bytes.length));assert.ok(f.states.some(x=>x.verifying));
  assert.equal(f.launched,0);assert.equal(f.plan,undefined);
  assert.equal(f.updates.canChangeSource(),false,'full installer queued');
  const handoff=await f.updates.prepareQuit(true);
  assert.equal(f.updates.canChangeSource(),false,'handing off to installer');
  assert.equal(f.launched,0);assert.equal(f.plan.relaunch,true);assert.deepEqual(fs.readFileSync(f.plan.file),bytes);
  handoff();assert.equal(f.launched,1);
  const during=fixture({folder:f.profile});await during.run();assert.equal(during.urls.length,0);
  assert.equal(during.updates.canChangeSource(),false,'OS approval pending');
  assert.ok(fs.existsSync(f.plan.file),'do not remove a package while the OS is waiting for approval');
  fs.writeFileSync(f.plan.resultPath,JSON.stringify({ok:false}));
  const retry=fixture({folder:f.profile});await retry.run();assert.equal(retry.urls.length,1,'failed package must not loop');
  assert.ok(retry.updates.snapshot().message);await retry.updates.action('download');
  assert.equal(retry.updates.snapshot().pending,'2.1.0');
  const off=fixture();await off.run();await off.updates.action('auto',false);
  assert.ok(!off.updates.snapshot().pending);assert.equal(await off.updates.prepareQuit(false),null);
  const manual=fixture({auto:false});await manual.run();assert.equal(manual.urls.length,1);assert.ok(manual.updates.snapshot().canInstall);
  await manual.updates.action('download');await manual.updates.prepareQuit(false);assert.equal(manual.plan.relaunch,false);
  const repacked=fixture({installer:signed({runtime:1}),release:{...target,runtime:1}});
  await repacked.run();assert.equal(repacked.updates.snapshot().pending,'2.1.0','same runtime level, new launcher hash requires full package');
  const tests=[{osSuffix:''},{installer:null},{installer:signed({kind:'core'})},{installer:signed({},1)},
    {installer:signed({runtimeHash:digest('wrong')})},{installer:signed({files:{'mac-arm64.dmg':file}})},
    {installer:signed({version:'0.9.0'}),release:{...target,runtimeVersion:'0.9.0'}},
    {installer:signed({files:{[suffix]:{...file,bytes:1}}})},{installer:{...signed(),signature:'invalid'}},
    {release:{...target,version:'2.1.0'}},{release:{...target,runtime:1}}];
  for(const options of tests){const x=fixture(options);await x.run();assert.equal(x.urls.length,1);assert.ok(!x.updates.snapshot().pending)}
  for(const data of [Buffer.alloc(bytes.length),bytes.subarray(0,200),Buffer.alloc(bytes.length+1)]){
    const x=fixture({data});await x.run();assert.equal(x.updates.snapshot().state,'error');assert.ok(!x.updates.snapshot().pending);
  }
  const v='2.1.0-dev.3',development=fixture({dev:true,installer:signed({version:v,coreSha256:target.sha256},1),release:{...target,version:v,runtimeVersion:v}});
  await development.run();assert.equal(development.updates.snapshot().pending,v);
  await development.updates.action('dev',false);assert.ok(!development.updates.snapshot().pending);
  const bad=fixture({broken:true});await bad.run();await assert.rejects(bad.updates.prepareQuit(true));assert.equal(bad.launched,0);
  const changed=fixture();await changed.run();changed.setReply({state:'withdrawn'});await changed.updates.action('check');
  assert.equal(changed.updates.snapshot().state,'withdrawn');assert.ok(!changed.updates.snapshot().pending);
  assert.equal(changed.updates.canChangeSource(),true);
  const other='https://other.invalid';
  const offered=fixture({auto:false});await offered.run();offered.select(other);
  await offered.updates.action('download');assert.equal(offered.urls.length,1,'never use a stale installer offer');
  const queued=fixture();await queued.run();queued.select('');
  assert.equal(await queued.updates.prepareQuit(false),null);assert.equal(queued.plan,undefined);
  assert.deepEqual(fs.readdirSync(path.join(queued.profile,'installers')),[]);
  const preparing=fixture();await preparing.run();const work=preparing.updates.prepareQuit(false);
  preparing.select(other);await assert.rejects(work);assert.equal(preparing.plan,undefined);
  const ready=fixture();await ready.run();const launch=await ready.updates.prepareQuit(true);
  ready.select(other);assert.throws(launch);assert.equal(ready.launched,0);
  const core=Buffer.from(JSON.stringify({ok:true,manifest:JSON.stringify({version:target.version}),core:'x'.repeat(1024)}));
  const normal=fixture({data:core});normal.setReply({state:'available',target});await normal.run();
  assert.ok(normal.staged);assert.equal(normal.urls.length,2);assert.ok(normal.states.some(x=>!x.packageUpdate&&x.received===32&&x.total===core.length));
  console.log('PASS signed full updates, ASAR progress, platform, channel, failure, withdrawal and quit handoff');
}
run().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>fs.rmSync(root,{recursive:true,force:true}));
