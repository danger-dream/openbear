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
function preferences(app){
  const file=path.join(app.getPath('userData'),'desktop.json');
  let config={};
  try { config=JSON.parse(fs.readFileSync(file,'utf8'))||{}; } catch {}
  const rules=surface.rules('preferences');
  const state={...localPreferences(config,rules),appearance:themes.has(config.appearance)?config.appearance:rules.defaults.appearance,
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
    const data={...state,...values};
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file+'.new',JSON.stringify(data),{mode:0o600});
    fs.renameSync(file+'.new',file);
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
