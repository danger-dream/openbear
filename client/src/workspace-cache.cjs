'use strict';
const {accountPartition}=require('./accounts.cjs');
const surface=require('./surface.cjs');

function cacheManager({app,session,rooms,prefs,changed}){
  const directory=app.getPath('userData');
  let sizes=new Map(),publicSize=null,revision=0;
  function entries(){
    return prefs.state.workspaces.map(({origin})=>{
      const partition=accountPartition(prefs.state.accounts,origin);
      return {origin,partition,ses:rooms.get(origin)?.session||session.fromPartition(partition)};
    });
  }
  async function measure(){
    const ticket=++revision;
    const [records,total]=await Promise.all([
      Promise.all(entries().map(async({partition,ses})=>[partition,await ses.getCacheSize().catch(()=>null)])),
      surface.cacheBytes(directory).catch(()=>null),
    ]);
    if(ticket!==revision)return;
    sizes=new Map(records);publicSize=total;changed();
  }
  async function clear(origin){
    revision++;
    // Chromium's HTTP cache does not include cookie storage, IndexedDB or the service worker's data.
    for(const item of entries()){
      if(origin&&origin!==item.origin)continue;
      const room=rooms.get(item.origin);
      if(room)for(const wc of [room.main?.webContents,room.settings.contents?.(),...[...room.children].map(win=>win.webContents)]){
        if(wc&&!wc.isDestroyed())void wc.executeJavaScriptInIsolatedWorld(1001,[{code:"window.dispatchEvent(new Event('obd:clear-cache'))"}]).catch(()=>{});
      }
      await item.ses.clearCache();
    }
    if(!origin)await surface.clearCache(directory);
    await measure();
  }
  return {measure,clear,bytes:origin=>sizes.get(accountPartition(prefs.state.accounts,origin))??null,publicBytes:()=>publicSize};
}
module.exports={cacheManager};
