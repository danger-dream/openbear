'use strict';
const fs=require('node:fs');
const assert=require('node:assert/strict');
const path=require('node:path');
const os=require('node:os');
const {generateKeyPairSync,sign}=require('node:crypto');
const {store}=require('../runtime/store.cjs');
const {digest,compare}=require('../runtime/verify.cjs');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'obd-core-check-'));
const factory=path.join(temp,'builtin');
const user=path.join(temp,'user');
const keys=[0,1].map(()=>generateKeyPairSync('ed25519'));
const trust={runtime:1,runtimeHash:digest('test'),keys:keys.map(k=>k.publicKey.export({format:'jwk'}).x).map(v=>Buffer.from(v,'base64url').toString('base64'))};
function make(version,body=version,index=1,patch={}){
  const core=Buffer.from(body);
  const meta={schema:1,version,keyId:digest(Buffer.from(trust.keys[index],'base64')),runtime:trust.runtime,
    runtimeHash:trust.runtimeHash,runtimeVersion:'0.1.0-dev.1',bytes:core.length,sha256:digest(core),...patch};
  const manifest=JSON.stringify(meta)+'\n';
  return {core:core.toString('base64'),manifest,signature:sign(null,Buffer.from(manifest),keys[index].privateKey).toString('base64')};
}
function start(){const s=store(user,factory,trust);s.choose();return s}
function install(pkg){
  fs.writeFileSync(path.join(factory,'core.asar'),Buffer.from(pkg.core,'base64'));
  fs.writeFileSync(path.join(factory,'manifest.json'),pkg.manifest);
  fs.writeFileSync(path.join(factory,'manifest.sig'),pkg.signature);
  trust.factory=JSON.parse(pkg.manifest).sha256;
}
try{
  const first=make('0.1.0-dev.1'),second=make('0.1.0-dev.2');
  fs.mkdirSync(factory);
  install(first);
  let s=start();s.healthy();
  assert.equal(s.running.version,'0.1.0-dev.1');
  assert.throws(()=>s.stage({...second,core:first.core}));
  assert.throws(()=>s.stage({...second,signature:first.signature}));
  assert.throws(()=>s.stage({...second,manifest:second.manifest.trim()}));
  assert.throws(()=>s.stage(second,digest('different build')));
  assert.throws(()=>s.stage(make('0.1.0','wrong signing channel')));
  assert.throws(()=>s.stage(make('0.1.0-dev.2','wrong runtime',1,{runtime:2})));
  assert.throws(()=>s.stage(make('0.1.0-dev.2','wrong hash',1,{runtimeHash:digest('older')})));
  assert.equal(s.state.pending,'');
  s.configure('dev',false);
  assert.throws(()=>s.stage(second));s.configure('dev',true);
  s.stage(second);assert.equal(s.running.version,'0.1.0-dev.1');
  s=start();assert.equal(s.running.version,'0.1.0-dev.2');
  s=start();assert.equal(s.running.version,'0.1.0-dev.1');
  assert.throws(()=>s.stage(second));
  s.stage(second,'',true);s=start();s.healthy();
  assert.equal(s.running.version,'0.1.0-dev.2');
  assert.throws(()=>s.stage(first));
  const old=s.running.sha256;
  s.stage(make('0.1.0-dev.2','other build'));s=start();s.healthy();
  assert.notEqual(s.running.sha256,old);
  s.rollback();s=start();s.healthy();assert.equal(s.running.sha256,old);
  const identity=s.identity({serverId:'server',enrolledAtMs:123});
  assert.ok(s.state.blocked);
  const marker=JSON.parse(fs.readFileSync(path.join(user,'client-identity.json')));
  assert.deepEqual(Object.keys(marker).sort(),['dev','enrolledAtMs','installId','keys','runtime','runtimeHash','serverId','sha256','version']);
  const inbox=path.join(user,'core-inbox.json');
  const third=make('0.1.0-dev.3');
  fs.writeFileSync(inbox,JSON.stringify({...identity,...third,installId:'0'.repeat(32)}));
  s=start();assert.equal(s.running.sha256,old);
  fs.writeFileSync(inbox,JSON.stringify({...identity,...third}));
  s=start();assert.equal(s.running.version,'0.1.0-dev.3');s.healthy();
  fs.writeFileSync(s.running.filename,'corrupt');s=start();assert.equal(s.running.sha256,old);
  fs.writeFileSync(s.running.filename,'corrupt');s=start();assert.equal(s.running.sha256,trust.factory);
  s.identity(null);assert.equal(fs.existsSync(path.join(user,'client-identity.json')),false);
  assert.ok(compare('0.1.0-dev.99','0.1.0-beta.1')<0&&compare('0.1.0-rc.1','0.1.0')<0);
  assert.throws(()=>compare('0.1.0-rc.0','0.1.0'));
  s.stage(make('0.1.0-beta.1','beta',0,{runtimeVersion:'0.1.0-beta.1'}));
  s=start();assert.equal(s.running.version,'0.1.0-beta.1');s.healthy();
  const firstBoot=[];
  for(const scenario of ['pending','rolledBack','newer','failed']){
    fs.rmSync(user,{recursive:true,force:true});
    install(make('1.0.0-beta.1','base',0));
    s=start();s.healthy();
    s.stage(make(scenario==='newer'?'1.0.1':'1.0.0-beta.2','candidate',0));
    if(scenario==='rolledBack'){
      s=start();s.healthy();s.rollback();s=start();s.healthy();
      assert.equal(s.running.version,'1.0.0-beta.1');assert.equal(s.state.blocked,digest('candidate'));
    }
    if(scenario==='failed')s=start(); // unacknowledged trial
    install(make('1.0.0','release',0));
    s=start();firstBoot.push(s.running.version);s.healthy();
    assert.equal(s.state.pending,'');
    if(scenario==='failed')assert.equal(s.state.blocked,digest('candidate'));
  }
  assert.deepEqual(firstBoot,['1.0.0','1.0.0','1.0.1','1.0.0']);
  console.error('OBd: signature, activation, inbox, rollback, fallback and replacement installer OK');
}finally{fs.rmSync(temp,{recursive:true,force:true})}
