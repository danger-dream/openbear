'use strict';
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {preferenceSync}=require('../src/preference-sync.cjs');
const {webGroup,merge,nativeGroups,groups}=require('../src/preference-merge.cjs');
const site=(label)=>({key:'site-'+randomUUID(),label,url:`https://${label}.example/`,external:false,keep:true,icon:'auto'});
const a=site('parrot'),b=site('sinan'),c=site('xuanwu');
const layout={sidebar:'recent',collapsed:false,folded:[]};
const nav=sites=>({order:['console','skills','mcp',...sites.map(x=>x.key)],more:[]});
const cloud=(sites=[])=>({sites,layout,navigation:nav(sites)});
function server(){
  const db={revision:0,data:{},devices:[],patches:0};
  async function request(path,{body}){
    assert.equal(path,'/api/client/preferences');
    const {deviceId:id,action,groups,changes,revision,targetId,account}=JSON.parse(body);
    assert.equal(account,123);
    if(action==='join')db.devices.push({id,groups});
    const member=db.devices.find(d=>d.id===id);
    if(!member)throw Object.assign(Error(),{code:'sync_stopped'});
    if(groups)member.groups=groups;
    if(action==='stop')db.devices=db.devices.filter(d=>d.id!==targetId);
    if(action==='patch'){
      for(const key of Object.keys(changes))assert.ok(member.groups.includes(key));
      if(revision!==db.revision)throw Object.assign(Error(),{code:'sync_conflict'});
      db.patches++;db.revision++;Object.assign(db.data,changes);
    }
    const data=Object.fromEntries(Object.entries(db.data).filter(([key])=>member.groups.includes(key)));
    return structuredClone({ok:true,revision:db.revision,data,devices:db.devices});
  }
  return {db,request};
}
const initial=()=>({workspaces:[],accounts:{},appearance:'dark',start:true,notices:true,display:'12',closeMode:'hide',rememberMain:true,
  rememberAux:true,rememberDesktop:true,completed:true,waiting:true,failed:true,position:'top-left',duration:8500,
  keys:{settings:'CommandOrControl+,',newChat:'CommandOrControl+N',toggle:'Alt+Space'}});
function device(hub,web,state=initial()){
  const room={name:'OB',origin:'https://ob.invalid',request:hub.request,chatId:123};
  const prefs={state,save:values=>Object.assign(state,values)};
  const service=preferenceSync({prefs,notify(){},live:()=>true,send:(_,name,packet)=>{if(name==='preferences')Object.assign(web,packet.data)},
    apply(_,key,value){if(key==='keys')state.keys=value;else Object.assign(state,value)}});
  const sync=service.attach(room);
  sync.packet({type:'snapshot',data:structuredClone(web)});
  return {sync,state,room,web,service,enable:(enabled=true)=>sync.action({action:'enable',enabled}),category:(group,enabled)=>sync.action({action:'category',group,enabled}),
    update(data){Object.assign(web,data);sync.packet({type:'changed',data:structuredClone(data)})},flush:()=>sync.flush()};
}
module.exports=async function checkPreferenceSync(){
  const safe=nativeGroups(initial());
  for(const field of ['start','notices','display','workspaces','accounts','device'])assert(!Object.values(safe).some(g=>Object.hasOwn(g,field)));
  for(const url of ['javascript:1','https://name:pass@example.org','https://example.org/?API_Key=private','https://example.org/#route?access_token=private'])
    assert.equal(webGroup('sites',[{...a,url}]),undefined);
  const navOnly={navigation:{...nav([a]),more:[a.key]}};
  assert.deepEqual(merge(['navigation'],navOnly,navOnly,navOnly),navOnly,'unselected site group must not erase existing positions');
  const duplicate=site('parrot');
  const first=merge(groups,{},cloud([duplicate,b]),cloud([a]));
  assert.deepEqual(first.sites,[a,b]);assert.deepEqual(first.navigation,nav([a,b]));
  const both=merge(['sites'],{sites:[a,b]},{sites:[{...a,label:'new'},b,c]},{sites:[{...a,keep:false}]});
  assert.deepEqual(both.sites,[{...a,label:'new',keep:false},c]);
  const fold=folded=>({layout:{...layout,folded}});
  assert.deepEqual(merge(['layout'],fold([]),fold(['notes']),fold(['tasks'])).layout.folded,['tasks','notes']);
  const navBase={order:['console','skills','mcp','docs'],more:['skills','docs']};
  const moved={...navBase,more:['mcp','skills','docs']};
  const ordered={...navBase,order:['console',a.key,'skills','mcp','docs']};
  for(const position of [moved,ordered]){
    const base={navigation:navBase,sites:[]},state={sites:position===ordered?[a]:[],navigation:position};
    assert.deepEqual(merge(['sites','navigation'],base,state,base).navigation,position);
  }
  const join=server(),original=device(join,cloud([a])),mine=device(join,cloud([duplicate]));
  await original.enable();await original.flush();await mine.enable();await mine.flush();
  assert.equal(mine.web.sites[0].key,duplicate.key,'a shared URL retains this device’s existing site partition');
  assert.deepEqual(mine.web.navigation,nav([duplicate]));
  mine.sync.detach();const fresh=device(join,mine.web,mine.state);
  fresh.update({sites:[{...duplicate,label:'changed'}]});await fresh.flush();await original.flush();
  assert.deepEqual(original.web.sites,[{...a,label:'changed'}]);assert.equal(join.db.data.sites.length,1);
  original.update({sites:[]});await original.flush();await fresh.flush();assert.deepEqual(fresh.web.sites,[]);
  fresh.sync.detach();original.sync.detach();
  for(const mode of ['disconnect','switch','during','restore']){
    const source=server(),desk=device(source,cloud([a]));
    await desk.enable();await desk.flush();
    desk.room.request=async(path,options)=>{
      const result=await source.request(path,options);
      if(JSON.parse(options.body).action==='patch'){
        desk.update({sites:[{...a,label:'third'}]});
        if(mode==='switch')await desk.category('layout',false);
        if(mode!=='during'&&mode!=='switch')throw Error('reply lost');
      }
      return result;
    };
    desk.update({sites:[{...a,label:'second'}]});await desk.flush();
    desk.room.request=source.request;
    let current=desk;
    if(mode==='restore'){desk.sync.detach();current=device(source,desk.web,structuredClone(desk.state))}
    await current.flush();await current.flush();
    assert.equal(source.db.data.sites[0].label,'third',mode);
    assert.equal(current.web.sites[0].label,'third');
    assert.equal(current.sync.snapshot().status,'ok');current.sync.detach();
  }
  const network=server(),fast=device(network,cloud([a]));
  await fast.enable();await fast.flush();
  fast.room.request=async(path,options)=>{
    const result=await network.request(path,options);
    if(JSON.parse(options.body).action==='patch')fast.update({sites:[{...a,label:'final'}]});
    return result;
  };
  fast.update({sites:[{...a,label:'first'}]});await fast.flush();await fast.flush();
  assert.equal(network.db.data.sites[0].label,'final','late receipt must not undo a later edit');
  fast.room.request=network.request;
  const secret={...b,url:'https://example.invalid/?token=private'};
  fast.update({sites:[secret,...fast.web.sites]});await fast.flush();
  assert(!JSON.stringify(network.db.data).includes('private'));
  network.db.data.sites.push(c);await fast.flush();
  assert(fast.web.sites.some(s=>s.key===secret.key));assert(fast.web.sites.some(s=>s.key===c.key));
  fast.sync.detach();
  const hub=server(),home=device(hub,cloud([a,b])),office=device(hub,{...cloud([c]),layout:{...layout,collapsed:true}});
  const {db}=hub;
  await office.category('layout',false);await office.flush();assert.equal(db.devices.length,0);
  await home.enable();await home.flush();await office.enable();await office.flush();await home.flush();
  assert.deepEqual(home.web.sites,[a,b,c]);assert.deepEqual(office.web.sites,[a,b,c]);assert.equal(office.web.layout.collapsed,true);
  office.update({layout:{...layout,sidebar:'folders'},navigation:{...nav([a,b,c]),more:['skills','mcp']}});
  home.update({sites:[a,c]});await Promise.all([home.flush(),office.flush()]);await home.flush();await office.flush();
  assert.deepEqual(db.data.layout,layout);assert.deepEqual(home.web.navigation.more,['skills','mcp']);assert.deepEqual(office.web.sites,[a,c]);
  const patches=db.patches;await office.flush();await home.flush();assert.equal(db.patches,patches);
  await office.category('sites',false);await office.flush();home.update({sites:[a]});await home.flush();await office.flush();
  assert.equal(office.web.sites.length,2);assert.equal(db.data.sites.length,1);
  await office.category('sites',true);await office.flush();assert.deepEqual(office.web.sites,[a]);
  await office.category('navigation',false);await office.flush();const order=office.web.navigation;
  home.update({navigation:nav([a]),sites:[a,b]});await home.flush();await office.flush();
  assert.deepEqual(office.web.navigation,order);assert.deepEqual(office.web.sites,[a,b]);
  office.room.request=async()=>{throw Error('offline')};office.update({sites:[{...a,label:'A'},b]});await office.flush();
  assert.equal(office.sync.snapshot().status,'warning');home.update({sites:[{...a,keep:false}]});await home.flush();
  office.sync.detach();const restored=device(hub,office.web,office.state);await restored.flush();await home.flush();
  assert.deepEqual(home.web.sites,[{...a,label:'A',keep:false}]);assert.equal(restored.sync.snapshot().groups.layout,false);
  await restored.category('layout',true);await restored.flush();assert.deepEqual(restored.web.layout,layout);
  await restored.category('notifications',true);restored.state.completed=false;await restored.flush();await home.flush();
  assert.equal(home.state.completed,true);assert.equal(db.data.notifications.completed,false);
  const second=server(),other=home.service.attach({...home.room,origin:'https://second.invalid',request:second.request});
  other.packet({type:'snapshot',data:cloud([])});await other.action({action:'enable',enabled:true});await other.flush();
  assert.deepEqual(Object.keys(second.db.data).sort(),['layout','navigation','sites']);
  await other.action({action:'source'});await other.flush();await home.flush();assert.ok(second.db.data.general);assert.ok(!home.sync.snapshot().source);
  await home.sync.action({action:'stop',targetId:restored.sync.snapshot().deviceId});await restored.flush();assert.equal(restored.sync.snapshot().enabled,false);
  await home.enable(false);await home.flush();assert.equal(db.devices.length,0);
  home.sync.detach();restored.sync.detach();other.detach();
  console.log('PASS: OBd account sync, independent device groups, first merge, conflict retry, offline deletion, source switch and stop');
};
