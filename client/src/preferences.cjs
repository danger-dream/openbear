const fs=require('node:fs');
const path=require('node:path');
const shortcuts=require('./shortcuts.cjs');
const {workspacePreferences}=require('./workspaces.cjs');
const surface=require('./surface.cjs');
const launchFlag='--obd-autostart';
// The UI supplies defaults and choices, not the set of desktop.json fields it may read or change.
const fields={notices:'boolean',start:'boolean',background:'boolean',closeMode:'string',rememberMain:'boolean',rememberAux:'boolean',
  rememberDesktop:'boolean',completed:'boolean',failed:'boolean',waiting:'boolean',display:'string',position:'string',duration:'number'};
const themes={has:value=>typeof value==='string'&&surface.rules('preferences').themes.includes(value)};
function validPreference(name,value,rules=surface.rules('preferences')){
  if(typeof name!=='string'||!Object.hasOwn(fields,name)||typeof value!==fields[name])return false;
  if(typeof value==='boolean')return true;
  // Retain a disconnected monitor's ID so it can be used again when reattached.
  if(name==='display'&&/^-?\d{1,16}$/.test(value))return true;
  return rules.options[name].some(([id])=>id===value);
}
function localPreferences(config,rules=surface.rules('preferences')){
  return Object.fromEntries(Object.keys(fields).map(key=>[key,validPreference(key,config[key],rules)?config[key]:rules.defaults[key]]));
}
const desktopLimit=4<<20;
const validSlot=slot=>slot===0||slot===1;
function write(file,json,flush=true){
  const temp=file+'.new';
  try{
    fs.writeFileSync(temp,json,{mode:0o600,flush});
    fs.renameSync(temp,file);
  }catch(error){
    try{fs.unlinkSync(temp)}catch{}
    throw error;
  }
}
function preferences(app){
  const directory=app.getPath('userData'),file=path.join(directory,'desktop.json');
  const snapshots=slot=>path.join(directory,`sync-snapshots-${slot}.json`);
  let config={},size=0;
  try{const data=fs.readFileSync(file);config=JSON.parse(data)||{};size=data.length}catch{}
  // dev.11 owns sync-profiles-{0,1}.json. Never reuse those names: a
  // rollback through that core may move our inline records into either slot.
  const legacySlot=config.syncProfilesSlot;
  let legacy=!Object.hasOwn(config,'syncProfiles')&&validSlot(legacySlot)
    ?path.join(directory,`sync-profiles-${legacySlot}.json`):null;
  delete config.syncProfilesSlot;
  let slot,inline=config.syncProfiles||{},unreadable,repack=false;
  try{
    if(legacy)inline=JSON.parse(fs.readFileSync(legacy));
    let extra;
    config.syncProfiles=Object.fromEntries(Object.entries(inline).map(([id,record])=>{
      if(!validSlot(record?.snapshotSlot))return [id,record];
      const {snapshotSlot,...settings}=record;
      slot??=snapshotSlot;
      extra??=JSON.parse(fs.readFileSync(snapshots(slot)));
      // Restore only explicitly referenced accounts, not deleted records or
      // stray slots left behind by a failed write. Older edits take priority.
      if(slot!==snapshotSlot||!Object.hasOwn(extra,id))throw Error('Incomplete sync snapshot');
      const saved=extra[id];
      // An old sync pass can supersede the stored baseline. Its predecessor's
      // patch receipts no longer describe that account's current state.
      if(Object.hasOwn(settings,'base')){delete saved.receipts;repack=true}
      return [id,{...saved,...settings}];
    }));
    // An older core may have erased an account without touching our file.
    if(extra&&Object.keys(extra).some(id=>inline[id]?.snapshotSlot!==slot))repack=true;
  }catch(error){unreadable=error;config.syncProfiles={}}
  let migrate=!unreadable&&(!!legacy||repack||size>desktopLimit);
  function persist({syncProfiles,...desktop},changed){
    if(unreadable&&changed)throw unreadable;
    let next=changed?undefined:slot,records=changed?syncProfiles:inline,extra;
    if(unreadable&&legacy){desktop.syncProfilesSlot=legacySlot;records=undefined}
    let json=JSON.stringify({...desktop,syncProfiles:records});
    if(!unreadable&&next===undefined&&Buffer.byteLength(json)>desktopLimit){
      // dev.9 discards new top-level fields but preserves each account's
      // record. Keep its choices inline and move only the bulky snapshots.
      next=slot===0?1:0;
      extra=Object.create(null);
      records=Object.fromEntries(Object.entries(syncProfiles).map(([id,record])=>{
        const {deviceId,enabled,joining,groups,retire,...saved}=record;
        extra[id]=saved;
        return [id,{deviceId,enabled,joining,groups,retire,snapshotSlot:next}];
      }));
      json=JSON.stringify({...desktop,syncProfiles:records});
    }
    if(Buffer.byteLength(json)>desktopLimit)throw Error('Desktop preferences exceed launcher limit');
    fs.mkdirSync(directory,{recursive:true});
    if(extra)write(snapshots(next),JSON.stringify(extra));
    // Commit the new references, account removals and syncSource together.
    try{write(file,json,changed||next!==slot)}
    catch(error){
      if(extra)try{fs.unlinkSync(snapshots(next))}catch{}
      throw error;
    }
    if(unreadable)return;
    if(legacy)try{fs.unlinkSync(legacy)}catch{}
    if(next!==slot&&slot!==undefined)try{fs.unlinkSync(snapshots(slot))}catch{}
    inline=records;slot=next;legacy=null;migrate=false;
  }
  // Restore rollback compatibility before the first edit. On a failed
  // migration the old desktop and its referenced files remain authoritative.
  if(migrate)try{persist(config,true)}catch{}
  const rules=surface.rules('preferences');
  const state={...localPreferences(config,rules),appearance:themes.has(config.appearance)?config.appearance:rules.defaults.appearance,
    syncSource:typeof config.syncSource==='string'?config.syncSource:'',syncProfiles:config.syncProfiles||{},
    ...workspacePreferences(config),device:config.device||null,accounts:config.accounts||{},desktopSizes:config.desktopSizes||{},
    workspaceSizes:config.workspaceSizes||{},workspaceLayouts:config.workspaceLayouts||{},
    layout:config.layout||null,windowLayouts:config.windowLayouts||{},keys:shortcuts.validKeys(config.keys)?config.keys:{...shortcuts.defaults}};
  let startHint='';
  function refreshStartup(){
    if(!app.isPackaged)return false;
    const previous=state.start,hint=startHint;
    try{
      const result=readStartup(app);
      state.start=result.enabled;startHint=result.hint||'';
    }catch{startHint='无法读取系统登录项，请检查本机权限。'}
    return previous!==state.start||hint!==startHint;
  }
  refreshStartup();
  return {state,refreshStartup,get startHint(){return startHint},save(values){
    persist({...state,...values},migrate||Object.hasOwn(values,'syncProfiles'));
    Object.assign(state,values);
  }};
}
function readStartup(app,platform=process.platform){
  if(platform==='linux'){
    const file=path.join(app.getPath('appData'),'autostart','openbear-desktop.desktop');
    let entry;
    try{entry=fs.readFileSync(file,'utf8')}catch(e){if(e.code==='ENOENT')return {enabled:false};throw e}
    return {enabled:/^Exec=\S/m.test(entry)&&!/^(Hidden=true|X-GNOME-Autostart-enabled=false)\s*$/mi.test(entry)};
  }
  if(platform==='win32'){
    const item=app.getLoginItemSettings({args:[launchFlag]});
    // Includes older no-argument entries, but excludes ones disabled in Task Manager.
    return {enabled:item.executableWillLaunchAtLogin??item.openAtLogin};
  }
  const item=app.getLoginItemSettings();
  if(item.status==='requires-approval')return {enabled:false,hint:'请在系统设置的「登录项」中允许 OpenBear 启动。'};
  return {enabled:item.openAtLogin};
}
function startup(app,on,platform=process.platform){
  if(platform!=='linux')return app.setLoginItemSettings({openAtLogin:on,...(platform==='win32'?{args:[launchFlag]}:{})});
  const dir=path.join(app.getPath('appData'),'autostart');
  const file=path.join(dir,'openbear-desktop.desktop');
  if(!on)return fs.rmSync(file,{force:true});
  const executable=process.env.APPIMAGE||process.execPath;
  if(/[\r\n]/.test(executable))throw new Error('应用路径无效');
  const escaped=executable.replace(/["`$\\]/g,'\\$&').replace(/%/g,'%%');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(file,`[Desktop Entry]\nType=Application\nName=OpenBear Desktop\nExec="${escaped}" ${launchFlag}\nTerminal=false\n`,{mode:0o600});
}
function backgroundLaunch(app,state,argv=process.argv,platform=process.platform){
  if(!state.start||!state.background)return false;
  if(platform!=='darwin')return argv.includes(launchFlag);
  try{return app.getLoginItemSettings().wasOpenedAtLogin===true}catch{return false}
}
module.exports={preferences,startup,readStartup,backgroundLaunch,localPreferences,validPreference,themes};
