// node test/install-win.cjs; on a Windows x64 test host add --windows-fixture
// to exercise PowerShell itself with fake registry entries, processes and setup.
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path').win32;
const vm=require('node:vm');
const {createHash}=require('node:crypto');
const {EventEmitter,once}=require('node:events');
const source=fs.readFileSync(require.resolve('../src/install-win.cjs'),'utf8');
const suffix='win-x64.exe';
const version='1.2.3-dev.4';
const payload=Buffer.alloc(1<<20,42); // deliberately not a PE file
const hash=data=>createHash('sha256').update(data).digest('hex');
const user=String.raw`C:\Profiles\A & B's 用户\OpenBear Desktop`;
const exe=String.raw`D:\Custom Apps\OpenBear Desktop\OpenBear Desktop.exe`;
function plan(home=user,program=exe,pid=123){
  const dir=path.join(home,'installers','update-123abc');
  return {file:path.join(dir,`OBd-${version}-${suffix}`),dir,resultPath:path.join(dir,'result.json'),
    exe:program,pid,version,suffix,sha256:hash(payload),bytes:payload.length,coreSha256:hash('new factory'),previousFactory:hash('old factory'),relaunch:false};
}
function fixture({home=user,packaged=true,proc={},cp,probeError,output='/currentuser',earlyExit=false}={}){
  const probes=[],starts=[];
  const fake={
    execFile(file,args,options,callback){probes.push({file,args,options});callback(probeError,output)},
    spawn(file,args,options){
      const child=new EventEmitter();child.pid=789;child.unref=()=>child.unreferenced=true;
      starts.push({file,args,options,child});
      if(earlyExit)queueMicrotask(()=>child.emit('exit',0));
      return child;
    },
  };
  const signals=[];
  const context={module:{},isolated,Date,setTimeout,clearTimeout,process:{platform:'win32',arch:'x64',execPath:exe,pid:123,env:{SystemRoot:'C:\\Windows'},
    argv:[exe,'--obd-autostart','--delete-app-data'],...proc},require(name){
    if(name==='electron')return {app:{isPackaged:packaged,getPath:key=>{assert.equal(key,'userData');return home}}};
    if(name==='node:child_process')return cp||fake;
    if(name==='node:fs')return cp?fs:{existsSync:()=>!earlyExit,writeFileSync:file=>signals.push(file)};
    assert.equal(name,'node:path');return require(name);
  }};
  vm.runInNewContext(source+';module.exports.text=handoff;',context);
  return {...context.module.exports,probes,starts,signals};
}
async function contracts(){
  const f=fixture();assert.equal(await f.detect(),suffix);
  assert.equal(f.probes.length,1);assert.equal(f.starts.length,0);
  assert.equal(f.probes[0].options.windowsHide,true);
  const silent=fixture({earlyExit:true});
  await assert.rejects(silent.prepare(plan()),/原地更新/,'exit 0 without a ready marker is not a handoff');
  assert.deepEqual(silent.signals,[]);
  const interrupted=fixture(),confirm=await interrupted.prepare(plan());
  interrupted.starts[0].child.emit('exit',1);assert.throws(confirm,/原地更新/);
  assert.deepEqual(interrupted.signals,[]);
  for(const options of [{packaged:false},{proc:{arch:'ia32'}},{proc:{platform:'linux'}},
    {proc:{execPath:exe.replace('Custom',"O'Brien")}},{proc:{execPath:'OpenBear Desktop.exe'}},
    {proc:{env:{SystemRoot:'..'}}},{home:path.dirname(exe)}]){
    const bad=fixture(options);assert.equal(await bad.detect(),'');assert.equal(bad.probes.length,0);
  }
  for(const options of [{probeError:Error('denied')},{output:''},{output:'/allusers /D=C:\\Other'}]){
    const bad=fixture(options);assert.equal(await bad.detect(),'');await assert.rejects(bad.prepare(plan()));
    assert.equal(bad.starts.length,0);
  }
  const p=plan();
  for(const bad of [{exe:exe.replace('D:','C:')},{pid:99},{sha256:'a'},{coreSha256:''},{previousFactory:''},{relaunch:'false'},
    {suffix:'win-ia32.exe'},{bytes:0},{bytes:(512<<20)+1},{version:'1.0.0 --force-run'},
    {file:p.file+'.cmd'},{file:p.file+':x.exe'},{file:p.dir+'\\..\\bad.exe'},{file:p.dir+'2\\x.exe'},
    {resultPath:p.dir+'\\..\\bad'},{resultPath:'bad'},{dir:'\\\\other\\share'}]){
    await assert.rejects(f.prepare({...p,...bad}),/原地更新/,JSON.stringify(bad));
  }
  assert.equal(f.probes.length,1);assert.equal(f.starts.length,0);
  let sourceText;
  for(const scope of ['/currentuser','/allusers'])for(const relaunch of [false,true]){
    const current=fixture({output:scope}),input={...p,relaunch,scope:'ignored',args:['--delete-app-data']};
    const launch=await current.prepare(input);
    assert.equal(current.probes.length,1);assert.equal(current.starts.length,1);assert.deepEqual(current.signals,[]);
    input.relaunch=!relaunch;input.file='modified';
    assert.equal(launch(),789);launch();assert.equal(current.starts.length,1);
    assert.deepEqual(current.signals,[path.join(p.dir,'install')]);
    const {child,options,args,file}=current.starts[0];
    assert.equal(file,String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
    assert.equal(current.probes[0].file,file);
    assert.equal(options.detached,false);assert.equal(options.windowsHide,true);
    assert.equal(options.stdio,'ignore');assert.ok(!options.shell&&!options.windowsVerbatimArguments);
    assert.ok(child.unreferenced);child.emit('error',Error('blocked'));
    assert.deepEqual(Array.from(args.slice(0,-1)),['-NoProfile','-NonInteractive','-Command']);
    const {dir,suffix,...expected}=p;
    assert.deepEqual(JSON.parse(options.env.OBD_WIN_INSTALL),{...expected,relaunch,scope});
    assert.ok(!args.join(' ').includes(user)&&!args.join(' ').includes(exe));
    assert.equal(args.at(-1),current.text);
    if(sourceText)assert.equal(sourceText,current.text);
    sourceText=current.text;
  }
  // Also guard the Windows-only part on Unix CI. The opt-in fixture below
  // exercises these branches, rather than just inspecting the invocation.
  isolated(f.probes[0].args);isolated([sourceText]);
  const body=sourceText.replace(/#.*$/gm,'');
  assert.doesNotMatch(body,/--force-run|--delete-app-data|\/D=|Stop-Process|taskkill|ExecutionPolicy|RunAs/i);
  assert.match(body,/\$here -or \$removeHere -or \$machine -ine \$root[\s\S]*?!\$session\.split -and !\(Test-AdminGroup\)[\s\S]*?ConsentPromptBehaviorAdmin DWord\) -notin 0,2,4,5[\s\S]*?\$scope = '\/allusers'/);
  assert.match(body,/!\$session\.desktop -or \(\$session\.elevated -and \$p\.relaunch\)/);
  assert.match(body,/Wait-ForExit[\s\S]*?Exit not confirmed[\s\S]*?Check-Download[\s\S]*?-InputStream \$package -Algorithm SHA256\)\.Hash -ine \$p\.sha256[\s\S]*?Check-Idle\s+\$scope = Check-Installation\s+\$setup = Start-Process/);
  assert.match(body,/Start-Process -FilePath \$p\.file -ArgumentList '\/S','--updated',\$scope -Wait -PassThru/);
  assert.match(body,/\$setup\.ExitCode -ne 0[\s\S]*?DisplayVersion[\s\S]*?\$p\.coreSha256[\s\S]*?if \(!\$ok\) \{ exit 1 \}\s+if \(\$p\.relaunch\) \{ Start-Process -FilePath \$p\.exe -ArgumentList '--updated'/);
  console.log('PASS: Windows eligibility, validation, isolated one-shot handoff and restart contract');
}

// Used by --windows-fixture. Replace system boundaries before
// invoking Windows PowerShell. No real app, installer, registry or process list.
function isolated(args){
  const script=args.at(-1).replace(/function Read-Entry\([\s\S]*?\n\}/,'')
    .replace(/function Get-SessionInfo \{[\s\S]*?\n\}/,'')
    .replace(/function Test-AdminGroup \{[\s\S]*?\n\}/,'')
    .replaceAll('Get-CimInstance','Get-FixtureProcesses').replaceAll('Start-Process','Start-Fixture')
    .replace('if (!$parent.WaitForExit(',"[IO.File]::WriteAllText($test.waiting,'ready')\n    if (!$parent.WaitForExit(");
  assert.doesNotMatch(script,/Registry|Mutex|WindowsIdentity|whoami|HKCU:|HKLM:|Start-Process|Get-CimInstance|Stop-Process|taskkill/i);
  const fake=String.raw`
$test = ConvertFrom-Json -InputObject $env:OBD_WIN_TEST
function Get-SessionInfo {
  return [pscustomobject]@{
    desktop = ($test.mode -ne 'system')
    elevated = ($test.mode -like 'elevated-*')
    split = ($test.mode -notin 'standard','groups-restart')
  }
}
function Test-AdminGroup { return $test.mode -eq 'groups-restart' }
function Read-Entry($hive,$key,$name,$kind='String') {
  if ($hive -eq 'LocalMachine' -and $key -eq $test.policy -and $kind -eq 'DWord') {
    if ($name -eq 'EnableLUA') { return 1 }
    if ($name -eq 'ConsentPromptBehaviorAdmin') { return $test.consent }
  }
  if ($hive -eq 'LocalMachine' -and $name -eq 'StubPath') {
    if ($test.mode -eq 'active') { return 'other setup' }; return
  }
  if ($hive -ne $test.hive) {
    if ($test.mode -eq 'dual' -or ($test.mode -eq 'late-conflict' -and $p.scope)) { return $test.other }
    if ($name -eq 'DisplayVersion') { throw 'Wrong hive' }
    return
  }
  if ($name -eq 'InstallLocation' -and $key -eq $test.installKey) { return $test.location }
  if ($name -eq 'UninstallString' -and $key -eq $test.removeKey) { return $test.remove }
  if ($name -eq 'DisplayVersion' -and $key -eq $test.removeKey) { return $test.version }
  throw 'Unexpected lookup'
}
function Get-FixtureProcesses {
  if ($test.mode -eq 'busy') { [pscustomobject]@{Name='helper.exe';ExecutablePath=($root + ' sibling\helper.exe')} }
}
function Start-Fixture([string]$FilePath,[string[]]$ArgumentList,[switch]$Wait,[switch]$PassThru,$WorkingDirectory) {
  if ($FilePath -ceq $test.file -and $Wait -and $PassThru) {
    $writer = $null
    try { $writer = [IO.File]::Open($FilePath,'Open','Write','ReadWrite') } catch [IO.IOException] {}
    if ($writer) { $writer.Dispose(); throw 'Package not locked' }
    [IO.File]::AppendAllText($test.installed,($ArgumentList -join '|'))
    if ($test.mode -eq 'cancel') { return [pscustomobject]@{ExitCode=1223} }
    if ($test.mode -eq 'error') { throw 'Setup blocked' }
    if ($test.mode -notin 'unchanged','version') { [IO.File]::WriteAllText($test.factory,'new factory') }
    return [pscustomobject]@{ExitCode=0}
  }
  if ($FilePath -ceq $test.exe -and $WorkingDirectory -ceq $test.location) {
    [IO.File]::AppendAllText($test.started,($ArgumentList -join '|'))
    return
  }
  throw 'Unexpected start'
}
`;
  return [...args.slice(0,-1),fake+script];
}
async function windows(){
  assert.equal(process.platform,'win32');assert.equal(process.arch,'x64');
  const cp=require('node:child_process');
  const base=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'OBD check 测试 '));
  try{
    const unavailable=['wrong','dual','uninstall','system','standard','credentials','active'];
    const entitled=['user-exit','user-restart','exit','restart','groups-restart','consent-exit','elevated-exit','elevated-restart'];
    for(const mode of [...unavailable,...entitled,'digest','size','error','cancel','unchanged','version','busy','late-conflict','replaced','no-confirm']){
      const root=path.join(base,mode,'Custom apps','OpenBear Desktop');
      const home=path.join(base,mode,"A & B's data");
      const program=path.join(root,'OpenBear Desktop.exe'),remove=path.join(root,'Uninstall OpenBear Desktop.exe');
      const factory=path.join(root,'resources','factory','core.asar');
      fs.mkdirSync(path.dirname(factory),{recursive:true});
      fs.writeFileSync(factory,'old factory');fs.writeFileSync(program,'not executable');fs.writeFileSync(remove,'not executable');
      const parent=cp.spawn(process.execPath,['-e','process.stdin.resume()'],{stdio:['pipe','ignore','ignore']});
      const closed=once(parent,'close');
      let child,done;
      try{
        const scope=mode.startsWith('user-')?'/currentuser':'/allusers';
        const p=plan(home,program,parent.pid);p.relaunch=!mode.endsWith('exit');
        if(mode==='version')p.coreSha256=hash('old factory'); // matching hash alone is insufficient
        fs.mkdirSync(p.dir,{recursive:true});fs.writeFileSync(p.file,payload);
        const guid='c95ff28b-299b-5d24-970b-2f07119a246e';
        const test={mode,factory,file:p.file,exe:program,installKey:'Software\\'+guid,
          removeKey:'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\'+guid,
          policy:'Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System',
          consent:({exit:0,restart:0,credentials:1,'consent-exit':2,'groups-restart':4})[mode]??5,
          hive:scope==='/allusers'?'LocalMachine':'CurrentUser',
          location:mode==='wrong'?home:root,other:home,version:mode==='version'?'0.0.1':version,
          remove:`"${mode==='uninstall'?program:remove}" ${scope}`,
          started:path.join(p.dir,'started.txt'),installed:path.join(p.dir,'installed.txt'),waiting:path.join(p.dir,'waiting.txt')};
        const env={...process.env,SystemRoot:process.env.SystemRoot,OBD_WIN_TEST:JSON.stringify(test)};
        const w=fixture({home,proc:{execPath:program,pid:parent.pid,env},
          cp:{execFile:(file,args,opts,cb)=>cp.execFile(file,isolated(args),opts,cb),
            spawn(file,args,opts){child=cp.spawn(file,isolated(args),opts);done=once(child,'close');return child}}});
        if(unavailable.includes(mode)){
          assert.equal(await w.detect(),'',mode);assert.equal(child,undefined);continue;
        }
        if(mode==='exit')assert.equal(await w.detect(),suffix);
        if(mode==='elevated-restart'){
          await assert.rejects(w.prepare(p));assert.equal(child,undefined);continue;
        }
        const launch=await w.prepare(p);
        if(mode!=='no-confirm')launch();
        child.ref();
        // Exercise both a parent that has already exited, and an actual wait.
        if(mode==='restart'||mode==='digest'){
          const until=Date.now()+20000;
          while(!fs.existsSync(test.waiting)&&child.exitCode===null&&Date.now()<until)await new Promise(r=>setTimeout(r,50));
          assert.ok(fs.existsSync(test.waiting)&&!fs.existsSync(p.resultPath),'helper must wait for its parent');
        }
        if(mode==='digest')fs.writeFileSync(p.file,Buffer.alloc(p.bytes,43));
        if(mode==='size')fs.truncateSync(p.file,128);
        if(mode==='replaced')fs.writeFileSync(factory,'newer factory');
        assert.ok(!fs.existsSync(test.installed));parent.stdin.end();
        const [code]=await done,ok=mode.endsWith('exit')||mode.endsWith('restart');
        assert.equal(code,ok?0:1,mode);assert.deepEqual(JSON.parse(fs.readFileSync(p.resultPath)),{ok},mode);
        const log=file=>fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';
        assert.equal(log(test.installed),['digest','size','busy','late-conflict','replaced','no-confirm'].includes(mode)?'':'/S|--updated|'+scope,mode);
        assert.equal(log(test.started),mode.endsWith('restart')?'--updated':'',mode);
        if(!ok)assert.equal(log(factory),mode==='replaced'?'newer factory':'old factory',mode);
      }finally{
        if(!parent.stdin.writableEnded)parent.stdin.end();
        await closed;await done;
      }
    }
  }finally{fs.rmSync(base,{recursive:true,force:true})}
  console.log('PASS: isolated Windows PowerShell handoff, hash checks, cancellation, upgrade and restart');
}
contracts().then(()=>process.argv.includes('--windows-fixture')?windows():undefined)
  .catch(error=>{console.error(error);process.exitCode=1});
