'use strict';
const {controllerOrigin,partitionFor}=require('./policy.cjs');
const {accountPartition}=require('./accounts.cjs');
const icons=['briefcase','home','flask','layers','server'];
const segments=new Intl.Segmenter(undefined,{granularity:'grapheme'});
const characters=value=>[...segments.segment(value)].map(part=>part.segment);
const key=value=>value.normalize('NFKC').toLocaleLowerCase();
function profile(origin,options,items){
  const used=name=>items.some(row=>row.origin!==origin&&key(row.name)===key(name));
  let name=options?.name;
  if(name===undefined){
    name=characters(new URL(origin).hostname).slice(0,16).join('');
    if(characters(name).length<2)name='主控';
    const prefix=characters(name).slice(0,11).join('');
    for(let i=2;used(name);i++)name=prefix+' '+i;
  }
  name=typeof name==='string'?name.trim().normalize('NFC'):'';
  if(name.length>128||/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(name)||characters(name).length>16||
    characters(name).filter(x=>/[^\s\p{Cf}\p{M}]/u.test(x)).length<2)throw Error('主控名称请填写 2–16 个可见字符。');
  if(used(name))throw Error('主控名称已使用，请换一个名称。');
  return {origin,name,icon:icons.includes(options?.icon)?options.icon:icons[items.length%icons.length],
    autoConnect:options?.autoConnect!==false,keepAlive:options?.keepAlive!==false};
}
function workspacePreferences(config){
  const workspaces=[];
  const list=Array.isArray(config.workspaces)?config.workspaces:config.origin?[{origin:config.origin}]:[];
  for(const row of list){
    try{
      const origin=controllerOrigin(row.origin);
      if(!workspaces.some(w=>w.origin===origin))workspaces.push(profile(origin,row,workspaces));
    }catch{}
  }
  const known=origin=>workspaces.some(w=>w.origin===origin)?origin:'';
  const origin=known(config.origin)||workspaces[0]?.origin||'';
  return {workspaces,origin,updateOrigin:known(config.updateOrigin??origin),deviceOrigin:config.device?known(config.deviceOrigin??origin):'',
    noticeDevices:config.noticeDevices||{},downloadsOwner:config.downloadsOwner??(config.origin?accountPartition(config.accounts||{},config.origin):'')};
}
function scopedPreferences(prefs,origin){
  const prefix=accountPartition(prefs.state.accounts,origin)+':';
  const state=Object.create(prefs.state,{
    desktopSizes:{get:()=>prefs.state.workspaceSizes?.[prefix]||
      (prefs.state.downloadsOwner+':'===prefix?prefs.state.desktopSizes:{})},
    windowLayouts:{get:()=>prefs.state.workspaceLayouts?.[prefix]||prefs.state.windowLayouts},
  });
  return {state,refreshStartup:prefs.refreshStartup,get startHint(){return prefs.startHint},save(values){
    const data={...values};
    for(const [field,bucket] of [['desktopSizes','workspaceSizes'],['windowLayouts','workspaceLayouts']])if(data[field]){
      data[bucket]={...prefs.state[bucket],[prefix]:data[field]};delete data[field];
    }
    prefs.save(data);
  }};
}
module.exports={profile,workspacePreferences,scopedPreferences};
