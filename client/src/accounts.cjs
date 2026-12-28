'use strict';
const {partitionFor,requestFor}=require('./policy.cjs');

// The legacy origin-only partition can be attributed only when the controller
// confirms its *existing* login. Never let the next owner claim expired data.
function accountPartition(accounts,origin){
  const base=partitionFor(origin),profile=accounts[base];
  return profile?.last&&profile.last!==profile.legacy?profile.last:base;
}
function resumePartition(accounts,origin){
  return accounts[partitionFor(origin)]?.signedOut?null:accountPartition(accounts,origin);
}
async function clearAccount(ses,erase=false){
  // For controller logins authentication is cookie-only. IndexedDB and local
  // storage are private to this account (unsent File objects and text drafts).
  await ses.clearData(erase?{}:{dataTypes:['cookies','cache','serviceWorkers','backgroundFetch']});
  await ses.cookies.flushStore();
  await ses.clearAuthCache();
}
async function openAccount(conn,accounts,getSession){
  const {origin,chatId}=conn;
  if(!Number.isSafeInteger(chatId)||!chatId)throw Error('无法核对主控账号，请更新主控后重试。');
  const base=partitionFor(origin),last=partitionFor(origin,chatId),old=accounts[base];
  if(!conn.fresh&&old?.last&&old.last!==last){
    await clearAccount(conn.session);
    throw Error('主控账号已改变，请重新确认登录。');
  }
  const legacy=!old&&!conn.fresh?last:old?.legacy;
  if(conn.fresh){
    // Only a just-approved login in a disposable Chromium session may enter
    // a persistent profile. Do not copy a nonce or retain credentials in prefs.
    const source=conn.session;
    const ses=getSession(last===legacy?base:last);
    const request=requestFor(ses,origin);
    try{
      const [cookie]=await source.cookies.get({url:origin,name:'openbear_web_session'});
      if(!cookie?.httpOnly)throw Error();
      await clearAccount(ses);
      const {name,value,httpOnly,secure,sameSite,expirationDate}=cookie;
      await ses.cookies.set({url:origin,path:'/',name,value,httpOnly,secure,sameSite,expirationDate});
      const verified=await request('/api/auth/session');
      if(verified.mode!=='controller'||verified.chatId!==chatId)throw Error();
      await ses.cookies.flushStore();
      Object.assign(conn,{session:ses,request});
    }catch{
      await clearAccount(ses);
      throw Error('未能确认本机登录状态，请重新登录。');
    }finally{await source.clearData()}
  }
  return {...accounts,[base]:{last,legacy}};
}
module.exports={accountPartition,resumePartition,openAccount,clearAccount};
