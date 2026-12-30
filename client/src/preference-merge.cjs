'use strict';
const {isDeepStrictEqual:equal}=require('node:util');
const workspace=['sites','navigation','layout'];
const fields={appearance:['appearance'],general:['closeMode','rememberMain','rememberAux','rememberDesktop'],
  keys:['toggle','newChat','settings'],notifications:['completed','failed','waiting','position','duration']};
const groups=[...workspace,...Object.keys(fields)];
const pick=(obj,keys)=>Object.fromEntries(keys.map(k=>[k,obj[k]]));
const siteId=/^site-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const page=k=>typeof k==='string'&&(k.startsWith('site-')?siteId.test(k):/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(k));
const list=(a,n,valid)=>Array.isArray(a)&&a.length<=n&&a.every(valid)&&new Set(a).size===a.length;
function publicSite(site){
  if(!site||!siteId.test(site.key)||typeof site.url!=='string'||site.url.length>4096||/[\\\x00-\x1f]/.test(site.url)||
    typeof site.label!=='string'||!site.label.trim()||site.label.length>255||/[\x00-\x1f]/.test(site.label)||
    typeof site.keep!=='boolean'||typeof site.external!=='boolean'||!['auto','globe','feather','compass','shield'].includes(site.icon))return false;
  try{
    const url=new URL(site.url);
    if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.pathname==='/inner-app-share')return false;
    for(const part of [url.search,url.hash]){
      const decoded=decodeURIComponent(decodeURIComponent(part));
      for(const item of decoded.split(/[?&#;]/)){
        const name=item.split('=',1)[0].trim().toLowerCase();
        if(name.startsWith('_ob_')||/^(auth|authorization|session|sessionid|sig|pwd)$|(?:token|apikey|password|secret|signature)$/.test(name.replace(/[_-]/g,'')))return false;
      }
    }
    return true;
  }catch{return false}
}
function webGroup(name,value){
  if(name==='sites'&&Array.isArray(value)&&list(value.map(s=>s?.key),200,k=>typeof k==='string'&&siteId.test(k))&&value.every(publicSite))
    return value.map(row=>pick(row,['key','url','label','icon','external','keep']));
  if(name==='layout'&&['recent','folders'].includes(value?.sidebar)&&typeof value.collapsed==='boolean'&&
    list(value.folded,4,k=>['tasks','notes','files','memory'].includes(k)))return pick(value,['sidebar','collapsed','folded']);
  if(name==='navigation'&&list(value?.order,512,page)&&value.order.includes('console')&&
    list(value.more,512,k=>k!=='console'&&value.order.includes(k)))return pick(value,['order','more']);
}
function nativeGroups(state,theme){
  return {appearance:{appearance:state.appearance||theme||'auto'},general:pick(state,fields.general),
    keys:pick(state.keys,fields.keys),notifications:pick(state,fields.notifications)};
}
// A concurrent change to the same field keeps the first committed value. A missing
// object is a deletion only if the device actually saw it in its last common snapshot.
function mergeFields(base,local,remote){
  if(!remote)return local;
  if(!base)return remote;
  const result={...remote};
  for(const key of Object.keys(local))if(!equal(local[key],base[key])&&equal(remote[key],base[key]))result[key]=local[key];
  return result;
}
// The local key also identifies a live WebContents and its storage partition.
// Translate wire keys at the sync boundary, never rename or erase the partition.
function siteKeys(aliases,base,local,remote){
  if(!local||!remote)return aliases;
  const known=new Set((base||[]).map(s=>s.key));
  const result={};
  for(const row of remote){
    const key=aliases[row.key];
    if(key&&!remote.some(s=>s.key===key))result[row.key]=key;
  }
  const used=new Set([...Object.values(result),...remote.map(s=>s.key)]);
  for(const row of remote){
    if(result[row.key]||known.has(row.key))continue;
    const same=local.find(s=>s.url===row.url&&!known.has(s.key)&&!used.has(s.key));
    if(same){result[row.key]=same.key;used.add(same.key)}
  }
  return result;
}
function translate(data,aliases){
  if(!Object.keys(aliases).length)return data;
  const result={...data};
  const key=k=>Object.hasOwn(aliases,k)?aliases[k]:k;
  const rename=keys=>[...new Set(keys.map(key))];
  if(data.sites)result.sites=data.sites.map(row=>({...row,key:key(row.key)}));
  if(data.navigation)result.navigation={order:rename(data.navigation.order),more:rename(data.navigation.more)};
  return result;
}
function mergeSites(base,local,remote,aliases){
  const byKey=sites=>new Map(sites.map(item=>[item.key,item]));
  const known=byKey(base||[]),here=byKey(local),there=byKey(remote);
  const merged=[];
  for(const row of remote){
    const before=known.get(row.key),ours=here.get(row.key);
    if(before&&!ours)continue;
    const item=before?mergeFields(before,ours,row):row;
    merged.push(item.external&&item.keep?{...item,keep:false}:item);
  }
  for(const item of local){
    if(known.has(item.key)||there.has(item.key))continue;
    const same=remote.find(r=>!known.has(r.key)&&r.url===item.url&&!here.has(r.key)&&merged.some(s=>s.key===r.key));
    if(same)aliases.set(item.key,same.key);
    else merged.push(item);
  }
  return merged;
}
function reorder(base,local,remote){
  const common=base.filter(k=>local.includes(k)&&remote.includes(k));
  const project=a=>a.filter(k=>common.includes(k));
  const changed=!equal(common,project(local))&&equal(common,project(remote));
  const result=changed?[...local]:[...remote];
  // A new group member has no position in the common subsequence. Keep its
  // insertion point relative to the next surviving item, even on a clean sync.
  const other=changed?remote:local;
  let before;
  for(let i=other.length-1;i>=0;i--){
    const key=other[i];
    if(!result.includes(key))result.splice(before===undefined?result.length:result.indexOf(before),0,key);
    before=key;
  }
  return result;
}
function navigation(base,local,remote,sites,aliases){
  const allowed=key=>!key.startsWith('site-')||!sites||sites.some(s=>s.key===key);
  const rename=a=>[...new Set(a.map(k=>aliases.get(k)||k))].filter(allowed);
  const here={order:rename(local.order),more:rename(local.more)};
  const there=remote||here;
  const order=reorder(base?.order||[],here.order,there.order).filter(allowed);
  for(const site of sites||[])if(!order.includes(site.key))order.push(site.key);
  const show=key=>{
    if(!base||!base.order.includes(key))return (there.order.includes(key)?there:here).more.includes(key);
    const was=base.more.includes(key),mine=here.order.includes(key)?here.more.includes(key):was;
    return mine!==was?mine:there.more.includes(key);
  };
  const more=reorder(base?.more||[],here.more,there.more).filter(k=>order.includes(k)&&show(k));
  return {order,more};
}
function merge(active,base,local,remote){
  const result={},aliases=new Map();
  for(const key of active){
    const value=local[key];if(!value)continue;
    if(key==='sites')result.sites=base.sites===null&&remote.sites?remote.sites:mergeSites(base.sites,value,remote.sites||[],aliases);
    else if(key==='navigation'){
      // Do not advertise private shortcut identifiers when only the rail is shared.
      const orderable=result.sites||remote.sites||(remote.navigation?.order||[]).filter(k=>siteId.test(k)).map(key=>({key}));
      result.navigation=navigation(base.navigation,value,remote.navigation,orderable,aliases);
    }else{
      result[key]=mergeFields(base[key],value,remote[key]);
      if(key==='layout'&&base.layout&&remote.layout){
        const before=base.layout.folded,now=value.folded;
        result.layout.folded=[...new Set([...remote.layout.folded,...now.filter(k=>!before.includes(k))])]
          .filter(k=>!before.includes(k)||now.includes(k));
      }
    }
  }
  return result;
}
module.exports={siteKeys,translate,workspace,fields,groups,webGroup,nativeGroups,merge};
