// Independent, unprivileged Linux fixture: no real config, elevation or system manager.
'use strict';
const assert = require('node:assert/strict');
const child = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');

async function exercise(root, os, image=false) {
  const resources=image?root+'/.mount_fixture/resources':root;
  if(image)process.env.APPIMAGE=root+'/sample.AppImage';else delete process.env.APPIMAGE;
  const stage=[];
  let tamper=false,mountLeaked=false;
  const write = (name, body) => fs.writeFileSync(root + name, body, {mode: 0o700});
  for (const d of ['/pair', '/fake', '/etc/systemd/system', '/Library/LaunchDaemons', '/run/systemd/system', '/usr/local/bin']) {
    fs.mkdirSync(root + d, {recursive: true});
  }
  const script = fs.readFileSync(path.join(__dirname, '../pair/install.sh'), 'utf8')
    .replaceAll(/\/(etc|run|Library|usr\/local)\//g, `${root}/$1/`).replace('in /usr/local ', `in ${root}/usr/local `)
    .replace('PATH=/usr/bin', `PATH=${root}/fake:/usr/bin`);
  write('/pair/install.sh', script);
  write('/fake/id', '#!/bin/sh\necho 0\n');
  write('/fake/stat', '#!/bin/sh\necho 0:700\n');
  write('/fake/uname', `#!/bin/sh\necho ${os}\n`);
  const calls = root + '/calls';
  const manager = `#!/bin/sh\necho "$1" >>${calls}
case "$1" in
  show) echo LoadState=not-found; exit 4;;
  print) exit 1;;
  start|bootstrap) if [ -f ${root}/interrupt ]; then exit 1; fi;;
esac\n`;
  write('/fake/systemctl', manager);
  write('/fake/launchctl', manager);
  write('/node', `#!/usr/bin/node
const fs=require('node:fs');
const arg = key => process.argv[process.argv.indexOf(key)+1];
const cfg=JSON.parse(fs.readFileSync(arg('--config')));
if (process.argv[2] !== 'pair-check' || !cfg.privateKey) process.exit(1);
const proof = {nodeId:cfg.nodeId, signature:Buffer.alloc(64).toString('base64')};
if (cfg.nodeId==='obd-pending') proof.publicKey=require('node:crypto').createHash('sha256').update(cfg.privateKey).digest('base64');
console.log(JSON.stringify(cfg.controllerKey==='foreign'?{error:'other_controller'}:proof));\n`);
  if(image){
    fs.mkdirSync(resources,{recursive:true});
    fs.cpSync(root+'/pair',resources+'/pair',{recursive:true});
    fs.copyFileSync(root+'/node',resources+'/node');
  }
  const realExec = child.execFile;
  child.execFile = (file, args, opts, callback) => {
    assert.equal(file, '/usr/bin/pkexec');
    assert.equal(args[0], '/bin/sh');
    if(image){
      // Simulate the privilege boundary: no mount path may be passed to pkexec.
      if(args.some(a=>a.includes('.mount_fixture'))){mountLeaked=true;return callback({code:17})}
      assert.equal(args[1],'-c');
      assert.ok(args[2].includes('/var/tmp/obd-'));
      args[2]=args[2].replace('/var/tmp/obd-',root+'/obd-');
      const files=args.slice(4,6);
      for(const file of files){assert.equal(fs.statSync(file).mode&0o777,0o600);stage.push(file)}
      if(tamper)fs.appendFileSync(files[1],'changed');
    }else assert.equal(args[1], root + '/pair/install.sh');
    assert(!args.some(a => a.includes('privateKey') || a.includes('--code')));
    return realExec('/bin/sh', args.slice(1), opts, callback);
  };
  delete require.cache[require.resolve('../pair/index.cjs')];
  const {pair} = require('../pair/index.cjs');
  child.execFile = realExec;
  const controller = crypto.generateKeyPairSync('ed25519');
  const sign = (...values) => crypto.sign(null, Buffer.from('openbear-obd-v1/' + values.join('\n')), controller.privateKey).toString('base64');
  const keys = new Set();
  let lost = true, requests = 0;
  const options = {origin: 'https://test.invalid', resources, binary: resources + '/node', request: async (route, opts) => {
    const body = JSON.parse(opts.body);
    if (route === '/api/servers/obd-pair/begin') {
      const challenge = crypto.randomBytes(32).toString('hex');
      return {challenge, controllerKey: Buffer.from(controller.publicKey.export({format:'jwk'}).x, 'base64url').toString('base64'),
        signature: sign('controller', body.nonce, challenge)};
    }
    assert.equal(route, '/api/servers/obd-pair/finish');
    assert(!('privateKey' in body));
    requests++;
    if (body.publicKey) keys.add(body.publicKey);
    if (lost) { lost = false; throw Error('sensitive detail'); }
    return {serverId:'server', name:'fixture', reused:!body.publicKey, nodeId:'alias',
      signature:sign('accepted', body.challenge, body.signature, 'alias', 'server')};
  }};
  const cfg = root + '/etc/openbear-node/config.json';
  const pending = root + '/etc/openbear-node/.obd-pending';
  if(image){
    tamper=true;
    await assert.rejects(pair(options), /配对资源/);
    assert.equal(mountLeaked,false,'installer depends on a user FUSE path');
    assert.equal(requests,0);assert.ok(!fs.existsSync(pending));tamper=false;
  }
  await assert.rejects(pair(options), /主控配对请求/);
  assert(fs.existsSync(pending) && !fs.existsSync(cfg));
  write('/interrupt', '');
  await assert.rejects(pair(options), /服务尚未成功/);
  assert(fs.existsSync(pending) && fs.existsSync(cfg));
  assert.equal(fs.statSync(cfg).mode & 0o777, 0o600);
  const before = fs.readFileSync(cfg);
  fs.unlinkSync(root + '/interrupt');
  await pair(options);
  assert(!fs.existsSync(pending));
  assert.equal(keys.size, 1);
  const history = fs.readFileSync(calls, 'utf8');
  assert.deepEqual(await pair(options), {serverId:'server', name:'fixture', reused:true});
  assert(fs.readFileSync(cfg).equals(before));
  const saved = JSON.parse(before);
  fs.writeFileSync(cfg, JSON.stringify({...saved, controllerKey:'foreign'}));
  await assert.rejects(pair(options), /其他主控/);
  fs.writeFileSync(cfg, '{');
  await assert.rejects(pair(options), /无法安全核验/);
  assert.equal(fs.readFileSync(cfg, 'utf8'), '{');
  fs.unlinkSync(cfg);
  await assert.rejects(pair(options), /发现已有节点/);
  assert.equal(requests, 4);
  assert.equal(fs.readFileSync(calls, 'utf8'), history);
  assert.ok(stage.every(file=>!fs.existsSync(file)));
  assert.ok(!fs.readdirSync(root).some(file=>file.startsWith('obd-')));
  console.log(`${os}${image?' AppImage':''}: recovery, reuse, conflicts and no-replace OK`);
}

(async () => {
  if (process.platform !== 'linux' || !fs.existsSync('/usr/bin/node')) return;
  const temp=fsp.mkdtemp;
  for (const [system,image] of [['Linux',true],['Linux',false],['Darwin',false]]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'obd-fixture-'));
    fsp.mkdtemp=prefix=>temp(path.join(tmp,path.basename(prefix)));
    try { await exercise(tmp, system, image); }
    finally { fsp.mkdtemp=temp;fs.rmSync(tmp,{recursive:true,force:true}); }
  }
})().catch(err => {console.error(err); process.exitCode = 1;});
