'use strict';
const {randomUUID}=require('node:crypto');
const {hostname}=require('node:os');
const {isDeepStrictEqual:equal}=require('node:util');
const {partitionFor}=require('./policy.cjs');
const {siteKeys,translate,workspace,fields,groups,webGroup,nativeGroups,merge}=require('./preference-merge.cjs');
const defaults=Object.fromEntries(groups.map(k=>[k,k!=='notifications']));
const deviceName=hostname().trim().slice(0,80)||'OpenBear Desktop';
const time=()=>new Date().toLocaleTimeString('zh-CN',{hour12:false});
const off='已关闭 · 可先选择本机同步内容';
function preferenceSync({prefs,notify,send,apply,live}){
  const sessions=new Map();
  const source=()=>prefs.state.syncSource;
  const saved=()=>prefs.state.syncProfiles||{};
  function attach(room){
    const account=room.chatId,id=partitionFor(room.origin,account);
    const record=()=>saved()[id]||{};
    const selected=()=>source()===id||!source()&&!Object.values(saved()).some(p=>p.enabled);
    const enabled=()=>record().enabled===true;
    const options=()=>({...defaults,...record().groups});
    const participating=()=>groups.filter(k=>options()[k]&&(workspace.includes(k)||selected()));
    const active=()=>live(room)&&!room.expired&&sessions.get(id)===api;
    const web={},rejected=new Set();
    let privateSites=[],devices=[],status='off',message=off,timer,inFlight,again=false,change=0,retry=1000,epoch=0;
    function persist(changes,extra={}){
      prefs.save({syncProfiles:{...saved(),[id]:{...record(),...changes}},...extra});
    }
    function display(next,text){
      status=next;message=text;notify();
    }
    function snapshot(){
      const sourceRoom=prefs.state.workspaces.find(item=>prefs.state.accounts[partitionFor(item.origin)]?.last===source());
      return {name:room.name,deviceName,deviceId:record().deviceId||'',enabled:enabled(),groups:options(),devices,
        source:selected(),sourceName:selected()?room.name:sourceRoom?.name||'其他主控账号',multiple:prefs.state.workspaces.length>1,status,message};
    }
    function schedule(delay=200){
      if(!active()||!enabled()&&!record().retire?.length)return;
      clearTimeout(timer);
      timer=setTimeout(()=>void flush(),delay);timer.unref?.();
    }
    function local(){return {...web,...nativeGroups(prefs.state,room.status?.theme)}}
    function dirty(){change++;schedule()}
    function packet(packet){
      if(!active())return;
      if(packet?.type==='wake'){schedule(70);return}
      if(!['snapshot','changed'].includes(packet?.type)||!packet.data)return;
      let changed=false;
      for(const name of workspace){
        if(!Object.hasOwn(packet.data,name))continue;
        let raw=packet.data[name];
        if(name==='sites'&&Array.isArray(raw)){
          const shared=raw.filter(site=>webGroup('sites',[site]));
          const blocked=raw.filter(site=>!shared.includes(site));
          if(!equal(blocked,privateSites)){privateSites=blocked;changed=true}
          raw=shared;
        }
        const value=webGroup(name,raw);
        if(!value){if(!rejected.has(name))changed=true;rejected.add(name);delete web[name];continue}
        rejected.delete(name);
        if(!equal(web[name],value)){web[name]=value;changed=true}
      }
      if(changed)dirty();
    }
    function request(action,details={},deviceId=record().deviceId){
      return room.request('/api/client/preferences',{method:'POST',body:JSON.stringify({action,deviceId,account,...details})});
    }
    function disable(stopped){
      const {deviceId,retire=[]}=record();
      persist({enabled:false,joining:false,deviceId:'',receipts:{},base:record().base?.sites!==undefined?{sites:null}:{},retire:!stopped&&deviceId?[...retire,deviceId]:retire});
      epoch++;clearTimeout(timer);devices=[];
      display('off',stopped?'已由其他设备停止同步，设置仍保留在本机。':off);
      schedule(0);
    }
    async function synchronize(){
      if(!active())return;
      if(room.suspended){schedule(30000);return}
      for(const old of record().retire||[]){
        try{await request('stop',{targetId:old},old)}catch(e){if(e.code!=='sync_stopped')throw e}
        if(!active())return;
        persist({retire:record().retire.filter(k=>k!==old)});
      }
      if(!enabled())return;
      const generation=epoch,valid=()=>active()&&generation===epoch&&enabled();
      const categories=participating();
      if(record().joining||!devices.length)display('busy','正在同步…');
      let result;
      if(record().joining){
        result=await request('join',{name:deviceName,platform:process.platform,groups:categories});
        if(!valid())return;
        persist({joining:false});
      }
      for(let attempt=0;attempt<4;attempt++){
        if(!result)result=await request('read',{groups:categories});
        if(!valid())return;
        const stamp=change,here=local(),base=record().base||{};
        const supported=categories.filter(k=>here[k]!==undefined);
        const missing=categories.filter(k=>!supported.includes(k));
        const aliases=siteKeys(record().aliases||{},base.sites,here.sites,result.data.sites);
        const wire=Object.fromEntries(Object.entries(aliases).map(([k,v])=>[v,k]));
        result.data=translate(result.data,aliases);
        // A disconnected patch can be committed without a reply. Resolve each
        // group against the exact snapshot we submitted, not an older baseline.
        const receipts={...record().receipts},common={...base};
        for(const key of supported){
          const receipt=receipts[key];
          if(receipt&&result.revision>receipt.revision&&equal(result.data[key],receipt.sent))common[key]=receipt.local;
          delete receipts[key];
        }
        const next=merge(supported,common,here,result.data);
        const changes=Object.fromEntries(Object.entries(next).filter(([key,value])=>!equal(value,result.data[key])));
        if(Object.keys(changes).length){
          const journal={...receipts};
          for(const [key,sent] of Object.entries(changes))journal[key]={revision:result.revision,local:here[key],sent};
          persist({receipts:journal,aliases});
          try{
            result=await request('patch',{changes:translate(changes,wire),revision:result.revision});
            result.data=translate(result.data,aliases);
          }
          catch(e){if(e.code!=='sync_conflict'||!valid())throw e;result=null;continue}
        }
        if(!valid())return;
        // An edit made while the patch was in flight is newer than our own
        // receipt. Rebase it on that receipt, keeping peer-only additions.
        const pending=stamp!==change,latest=pending?local():here;
        const values=pending?merge(supported,here,latest,result.data):result.data;
        if(pending)again=true;
        devices=result.devices;
        const applied={...base},toWeb={};
        let warning='';
        for(const key of supported){
          const value=values[key];
          if(value===undefined)continue;
          if(workspace.includes(key)){
            const safe=webGroup(key,value);
            if(!safe)throw Error('Invalid workspace settings');
            if(!equal(safe,latest[key]))toWeb[key]=safe;
          }else if(!equal(value,latest[key])){
            const error=apply(room,key,value,fields[key]);
            if(error){warning=error;continue}
          }
          applied[key]=result.data[key];
        }
        if(Object.keys(toWeb).length){
          Object.assign(web,toWeb);
          if(toWeb.sites&&privateSites.length)toWeb.sites=[...toWeb.sites.filter(s=>!privateSites.some(p=>p.key===s.key)),...privateSites];
          send(room,'preferences',{data:toWeb});
        }
        if(privateSites.length&&categories.includes('sites'))warning='部分网址可能含登录信息或格式不受支持，已仅保留在本机。';
        if(!equal(base,applied)||!equal(record().aliases||{},aliases)||!equal(record().receipts||{},receipts))
          persist({base:applied,aliases,receipts});
        if(missing.some(k=>rejected.has(k)))warning='部分快捷栏或布局内容无法同步，请检查站点网址与数量。';
        else if(missing.length){send(room,'preferences-request');warning='正在等待工作区提供快捷栏和布局，请打开或刷新工作区。'}
        if(!pending)display(warning?'warning':'ok',warning||'已同步 · '+time());
        retry=1000;schedule(60000);return;
      }
      schedule(500);
    }
    function flush(){
      clearTimeout(timer);
      if(inFlight){again=true;return inFlight}
      const start=epoch;
      inFlight=synchronize().catch(error=>{
        if(!active()||start!==epoch)return;
        if(error.code==='sync_stopped'){disable(true);return}
        const detail=error.status===404?'当前主控尚不支持设置同步。':error.status===401?'请重新登录主控。':
          error.status===400||error.status===413?'主控未接受这次修改，请检查同步内容。':
          error.status===403?'请检查当前主控账号。':'暂时无法同步，连接恢复后自动重试。';
        display('warning',enabled()?detail:'本机已停止同步，联网后更新设备列表。');
        schedule(retry);retry=Math.min(60000,retry*2);
      }).finally(()=>{inFlight=null;if(again){again=false;schedule(0)}});
      return inFlight;
    }
    function resetSource(){
      const base={...record().base},receipts={...record().receipts};
      for(const key of Object.keys(fields)){delete base[key];delete receipts[key]}
      if(enabled()){persist({base,receipts});epoch++;schedule(0)}
    }
    async function action(input){
      const invalid={error:'当前同步设置不可用。'};
      if(!active())return invalid;
      const name=input?.action;
      if(name==='enable'&&typeof input.enabled==='boolean'){
        if(input.enabled===enabled())return;
        if(!input.enabled)return disable(false);
        const choose=!source()&&selected();
        persist({enabled:true,joining:true,deviceId:randomUUID()},choose?{syncSource:id}:{});
        epoch++;display('busy','正在连接主控…');schedule(0);
      }else if(name==='category'&&groups.includes(input.group)&&typeof input.enabled==='boolean'){
        const key=input.group;
        if(!workspace.includes(key)&&!selected())return invalid;
        if(options()[key]===input.enabled)return;
        const base={...record().base},receipts={...record().receipts};
        delete receipts[key];
        if(key==='sites'&&base.sites!==undefined)base.sites=null;else delete base[key];
        persist({groups:{...options(),[key]:input.enabled},base,receipts});epoch++;schedule(0);notify();
      }else if(name==='now'&&enabled()){
        display('busy','正在同步…');schedule(0);
      }else if(name==='source'){
        prefs.save({syncSource:id});
        for(const other of sessions.values())other.resetSource();
        notify();
      }else if(name==='stop'&&enabled()&&input.targetId!==record().deviceId&&devices.some(d=>d.id===input.targetId)){
        try{
          const generation=epoch,result=await request('stop',{targetId:input.targetId});
          if(active()&&epoch===generation){devices=result.devices;notify();schedule(0)}
        }catch{schedule(0);return {error:'未确认设备是否已停止，请连接主控后核对。'}}
      }else return invalid;
    }
    const api={snapshot,packet,action,resetSource,flush,dirty,detach(){epoch++;clearTimeout(timer);sessions.delete(id)},
      resetWeb(){change++;privateSites=[];for(const key of workspace)delete web[key];rejected.clear()}};
    sessions.set(id,api);
    if(enabled()){status='busy';message='正在同步…'}
    schedule();return api;
  }
  return {attach,changed(){sessions.get(source())?.dirty()}};
}
module.exports={preferenceSync};
