'use strict';
const {execFile,spawn}=require('node:child_process');
const path=require('node:path').win32;
const fs=require('node:fs');
const suffix='win-x64.exe';
const local=p=>typeof p==='string'&&p.length<260&&/^[a-z]:\\/i.test(p)&&
  p.slice(3).split('\\').every(s=>s&&!/[\x00-\x1f<>:"/|?*]|[ .]$/.test(s)&&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s));
const inside=(file,dir)=>file.toLowerCase().startsWith(dir.toLowerCase()+'\\');
const digest=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const unavailable=()=>new Error('无法安全地原地更新，请使用完整安装包手动更新。');

function installation(){
  if(process.platform!=='win32'||process.arch!=='x64'||!local(process.env.SystemRoot))throw unavailable();
  const {app}=require('electron');
  const exe=process.execPath,root=path.dirname(exe),user=app.getPath('userData');
  // The builder's own CHECK_APP_RUNNING embeds INSTDIR in a PowerShell single-quoted
  // string. Its uninstaller also parses switches from the full command line.
  if(!app.isPackaged||!local(exe)||!local(root)||!local(user)||path.basename(exe)!=='OpenBear Desktop.exe'||
      /['\u2018-\u201b]|--/u.test(root)||user.toLowerCase().startsWith(root.toLowerCase())||inside(exe,user))throw unavailable();
  return {exe,user};
}

// Inline, invariant PowerShell from the signed core, not an editable helper in the
// download directory. Paths are data, never PowerShell source or command switches.
// UUID.v5('de.openbear.desktop', electron-builder's ELECTRON_BUILDER_NS_UUID).
const checks=String.raw`
$ErrorActionPreference = 'Stop'
$p = ConvertFrom-Json -InputObject $env:OBD_WIN_INSTALL
$env:OBD_WIN_INSTALL = $null
$root = [IO.Path]::GetDirectoryName($p.exe)
$factory = $root + '\resources\factory\core.asar'
$guid = 'c95ff28b-299b-5d24-970b-2f07119a246e'
$installKey = 'Software\' + $guid
$removeKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\' + $guid
function Read-Entry($hive,$key,$name,$kind='String') {
  $registry = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive,'Registry64')
  try {
    $entry = $registry.OpenSubKey($key)
    if (!$entry) { return }
    try {
      if ($entry.GetValueKind($name) -ne $kind) { throw 'Unexpected registry value' }
      return $entry.GetValue($name)
    } finally { $entry.Dispose() }
  } finally { $registry.Dispose() }
}
function Get-SessionInfo {
  $activeSetup = $null
  if ([Threading.Mutex]::TryOpenExisting($guid,[ref]$activeSetup)) {
    $activeSetup.Dispose()
    throw 'Installer is already active'
  }
  $user = [Security.Principal.WindowsIdentity]::GetCurrent()
  try {
    $principal = [Security.Principal.WindowsPrincipal]::new($user)
    try { $split = $user.HasClaim([Security.Claims.ClaimTypes]::DenyOnlySid,'S-1-5-32-544') }
    catch { $split = $false }
    return [pscustomobject]@{
      desktop = !$user.IsSystem -and [Diagnostics.Process]::GetCurrentProcess().SessionId -ne 0
      elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
      split = $split
    }
  } finally { $user.Dispose() }
}
function Test-AdminGroup {
  # Filtered tokens can omit deny-only groups from .NET claims. The SID column
  # of the current token's group list is independent of the Windows language.
  $whoami = [IO.Path]::Combine([Environment]::SystemDirectory,'whoami.exe')
  $groups = & $whoami /groups /fo csv /nh | ConvertFrom-Csv -Header Name,Type,Sid,Attributes
  return $LASTEXITCODE -eq 0 -and $groups.Sid -contains 'S-1-5-32-544'
}
function Check-Path($file) {
  if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($file)).DriveType -ne 'Fixed') { throw 'Non-local drive' }
  while ($file) {
    if ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected path' }
    $file = [IO.Path]::GetDirectoryName($file)
  }
}
function Check-Installation {
  if (![Environment]::Is64BitProcess -or $PSVersionTable.PSVersion.Major -lt 5) { throw 'Unsupported host' }
  $null = Get-Command Get-CimInstance
  $session = Get-SessionInfo
  # Only an ordinary desktop process can launch the new client. A client
  # already running as administrator may install on exit, not relaunch high.
  if (!$session.desktop -or ($session.elevated -and $p.relaunch)) { throw 'Not a normal desktop restart' }
  $here = Read-Entry CurrentUser $installKey InstallLocation
  $removeHere = Read-Entry CurrentUser $removeKey UninstallString
  $machine = Read-Entry LocalMachine $installKey InstallLocation
  $removeMachine = Read-Entry LocalMachine $removeKey UninstallString
  $remove = $root + '\Uninstall OpenBear Desktop.exe'
  $quoted = [string][char]34 + $remove + [char]34
  if ($machine -or $removeMachine) {
    # Assisted /allusers also checks the elevated account's HKCU for an old
    # installation. Require one registration and same-account UAC, not a
    # standard user entering another administrator's credentials. Whether to
    # prompt (2/4/5) or not (0) is solely the existing system policy.
    if ($here -or $removeHere -or $machine -ine $root -or $removeMachine -ine ($quoted + ' /allusers')) { throw 'Conflicting registration' }
    if (!$session.elevated) {
      $policy = 'Software\Microsoft\Windows\CurrentVersion\Policies\System'
      if ((!$session.split -and !(Test-AdminGroup)) -or (Read-Entry LocalMachine $policy EnableLUA DWord) -ne 1 -or
          (Read-Entry LocalMachine $policy ConsentPromptBehaviorAdmin DWord) -notin 0,2,4,5) { throw 'Unsafe machine upgrade' }
    }
    # This builder does not register Windows Active Setup. A separate per-login
    # installer for the product would make its ownership ambiguous.
    $active = 'Software\Microsoft\Active Setup\Installed Components\'
    if ((Read-Entry LocalMachine ($active + $guid) StubPath) -or
        (Read-Entry LocalMachine ($active + '{' + $guid + '}') StubPath)) { throw 'Active Setup conflict' }
    $scope = '/allusers'
  } else {
    if ($session.elevated -or $here -ine $root -or $removeHere -ine ($quoted + ' /currentuser')) { throw 'Not the active installation' }
    $scope = '/currentuser'
  }
  if ($p.scope -and $p.scope -cne $scope) { throw 'Installation scope changed' }
  foreach ($item in $p.exe,$remove,$factory) {
    if (![IO.File]::Exists($item)) { throw 'Incomplete installation' }
    Check-Path $item
  }
  return $scope
}
# The updater uninstaller recursively moves everything in the application
# directory. Refuse junctions and other links before it can follow them.
function Check-Tree($folder) {
  foreach ($item in $folder.EnumerateFileSystemInfos()) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected installation' }
    if ($item.Attributes -band [IO.FileAttributes]::Directory) { Check-Tree $item }
  }
}
function Check-Download {
  Check-Path $p.file
  Check-Path ([IO.Path]::GetDirectoryName($p.resultPath))
  if ([IO.FileInfo]::new($p.file).Length -ne $p.bytes -or [IO.File]::Exists($p.resultPath)) { throw 'Invalid staging' }
  Check-Path $root
  Check-Tree ([IO.DirectoryInfo]::new($root))
}
`;
const probe=checks+String.raw`
$scope = Check-Installation
if ($p.file) { Check-Download }
[Console]::Write($scope)
`;
const handoff=checks+String.raw`
function Wait-ForExit {
  try { $parent = [Diagnostics.Process]::GetProcessById($p.pid) }
  catch [ArgumentException] { return }
  try {
    if (!$parent.WaitForExit(120000)) { throw 'Still running' }
  } finally { $parent.Dispose() }
}
function Check-Idle {
  # NSIS may close *all* processes with this path prefix, or fall back to
  # matching image names. Wait for helpers to leave; never request a stop.
  for ($i = 0; $i -lt 10; $i++) {
    $busy = Get-CimInstance -ClassName Win32_Process -Property Name,ExecutablePath | Where-Object {
      $_.Name -ieq 'OpenBear Desktop.exe' -or
      ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($root,[StringComparison]::CurrentCultureIgnoreCase))
    }
    if (!$busy) { return }
    Start-Sleep -Milliseconds 500
  }
  throw 'Conflicting process'
}
function Install {
  $dir = [IO.Path]::GetDirectoryName($p.resultPath)
  $ready = [IO.File]::Open(($dir + '\ready'),'CreateNew','Write','None')
  $ready.Dispose()
  Wait-ForExit
  if (![IO.File]::Exists($dir + '\install')) { throw 'Exit not confirmed' }
  Check-Download
  # Keep writes and replacement denied from verification through installer exit.
  $package = [IO.File]::Open($p.file,'Open','Read','Read')
  try {
    if ($package.Length -ne $p.bytes -or (Get-FileHash -InputStream $package -Algorithm SHA256).Hash -ine $p.sha256) { throw 'Invalid package' }
    Check-Idle
    $scope = Check-Installation
    # NSIS reads the verified HKLM/HKCU InstallLocation. Its /allusers branch
    # requests UAC itself. Never elevate this helper or restart via --force-run.
    $setup = Start-Process -FilePath $p.file -ArgumentList '/S','--updated',$scope -Wait -PassThru
    if ($setup.ExitCode -ne 0) { throw 'Installer failed' }
  } finally { $package.Dispose() }
  # The NSIS UAC wrapper can Quit on cancellation without propagating 1223.
  $null = Check-Installation
  $hive = if ($scope -eq '/allusers') { 'LocalMachine' } else { 'CurrentUser' }
  if ((Read-Entry $hive $removeKey DisplayVersion) -cne $p.version -or
      (Get-FileHash -LiteralPath $factory -Algorithm SHA256).Hash -ine $p.coreSha256) { throw 'Not updated' }
}
$ok = $false
try { Install; $ok = $true } catch {}
try {
  Check-Path ([IO.Path]::GetDirectoryName($p.resultPath))
  $result = [IO.File]::Open($p.resultPath,'CreateNew','Write','None')
  try {
    $bytes = [Text.Encoding]::ASCII.GetBytes((ConvertTo-Json -Compress -InputObject @{ok=$ok}))
    $result.Write($bytes,0,$bytes.Length)
  } finally { $result.Dispose() }
} catch {}
if (!$ok) { exit 1 }
if ($p.relaunch) { Start-Process -FilePath $p.exe -ArgumentList '--updated' -WorkingDirectory $root }
`;

function command(script,data){
  const cwd=path.join(process.env.SystemRoot,'System32');
  return [path.join(cwd,'WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',script],
    {cwd,windowsHide:true,env:{...process.env,OBD_WIN_INSTALL:JSON.stringify(data)}}];
}
function inspect(data){
  return new Promise((resolve,reject)=>execFile(...command(probe,data),
    (error,text)=>error||!['/currentuser','/allusers'].includes(text)?reject(unavailable()):resolve(text)));
}
async function detect(){
  try{
    const {exe}=installation();
    await inspect({exe});
    return suffix;
  }catch{return ''}
}
// Windows PowerShell 5.1 can exit 0 without executing anything in a detached
// console. Use the system command processor to create its console, with a
// fixed command line. Paths and plan data remain outside both interpreters.
function commandLine(script){
  let text='';
  for(const row of script.split('\n')){
    const line=row.trim();
    if(!line||line.startsWith('#'))continue;
    const join=/(?:\{|\||-or|-and)$/.test(text)||/^(?:catch|finally|else|\})/.test(line);
    text+=(text?(join?' ':'; '):'')+line;
  }
  if(text.length>7950||/["%\r\n]/.test(text))throw unavailable();
  return `"WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -NonInteractive -Command "${text}""`;
}
function start(data,dir){
  const cwd=path.join(process.env.SystemRoot,'System32');
  const args=['/d','/v:off','/s','/c',commandLine(handoff)];
  const options={cwd,windowsVerbatimArguments:true,windowsHide:true,env:{...process.env,OBD_WIN_INSTALL:JSON.stringify(data)},
    detached:true,stdio:'ignore'};
  return new Promise((resolve,reject)=>{
    const child=spawn(path.join(cwd,'cmd.exe'),args,options);
    const deadline=Date.now()+15000;
    let timer,finished=false;
    function fail(){
      finished=true;clearTimeout(timer);reject(unavailable());
    }
    function check(){
      if(finished)return;
      if(!child.pid||Date.now()>=deadline)return fail();
      if(!fs.existsSync(path.join(dir,'ready'))){timer=setTimeout(check,60);return}
      child.unref();
      let launched=false;
      resolve(()=>{
        if(launched)return;
        if(finished)throw unavailable();
        fs.writeFileSync(path.join(dir,'install'),'',{flag:'wx'});
        launched=true;
      });
    }
    child.once('error',fail);
    child.once('exit',fail);
    check();
  });
}
async function prepare(plan){
  const {exe,user}=installation();
  const {file,dir,resultPath,sha256,bytes,version,coreSha256,pid,relaunch}=plan;
  if(plan.suffix!==suffix||plan.exe!==exe||pid!==process.pid||typeof relaunch!=='boolean'||
      !digest(sha256)||!digest(coreSha256)||!Number.isSafeInteger(bytes)||bytes<(1<<20)||bytes>(512<<20)||
      typeof version!=='string'||!/^\d+\.\d+\.\d+(?:-(?:dev|beta|rc)\.\d+)?$/.test(version)||
      !local(file)||!local(dir)||!local(resultPath)||!inside(dir,user)||!inside(file,dir)||
      !/\.exe$/i.test(file)||!inside(resultPath,dir))throw unavailable();
  const data={file,resultPath,sha256,bytes,version,coreSha256,exe,pid,relaunch};
  data.scope=await inspect(data);
  return start(data,dir);
}
module.exports={detect,prepare};
