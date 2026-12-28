const {randomUUID} = require('node:crypto');
const {controllerOrigin, partitionFor, requestFor} = require('./policy.cjs');

class Login {
  constructor(getSession, resume = partitionFor) {
    this.getSession = getSession;
    this.resume = resume;
    this.pending = null;
    this.serial = 0;
  }
  cancel() {
    if(this.pending)void this.pending.session.clearData?.().catch(()=>{});
    this.pending = null; this.serial++;
  }
  async start(raw, interactive) {
    if (this.pending) throw new Error('正在等待确认');
    const serial = ++this.serial;
    const origin = controllerOrigin(raw);
    const partition=this.resume(origin);
    if(!partition&&!interactive)return {login:true};
    const fresh=()=>this.getSession('obd-login-'+randomUUID());
    let session=partition?this.getSession(partition):fresh();
    let request=requestFor(session,origin);
    if ((await request('/api/auth/mode')).mode !== 'controller') throw new Error('请填写 OpenBear 主控地址，而不是网关或子实例地址。');
    if(partition)try {
      const state = await request('/api/auth/session');
      if (state.mode === 'controller') return {connected:{origin,session,request,serial,chatId:state.chatId}};
    } catch (e) { if (e.status !== 401) throw e; }
    if (!interactive || serial !== this.serial) return {login: true};
    // A cancelled approval must not set cookies in a later login's session.
    if(partition){session=fresh();request=requestFor(session,origin)}
    let result;
    try {
      result = await request('/api/auth/login/start', {method: 'POST',body:'{}'});
    } catch (e) {
      if (e.status === 403 && e.code === 'bad_secret') throw new Error('当前主控使用旧版登录方式。请先在网页版升级主控。');
      throw e;
    }
    if (serial !== this.serial) return {login:true};
    if (!/^[A-Z0-9]{4}$/.test(result.confirmCode) || !result.requestUuid) throw new Error('主控没有返回有效确认码，请检查主控版本。');
    this.pending = {origin,session,request,serial,fresh:true,id: encodeURIComponent(result.requestUuid), deadline: Date.now() + (result.expiresIn || 180) * 1000};
    return {code: result.confirmCode};
  }
  async poll() {
    const pending = this.pending;
    if (!pending || pending.serial !== this.serial || Date.now() >= pending.deadline) throw new Error('本次登录已过期');
    if (!pending.consumed) {
      const result = await pending.request('/api/auth/login/status/' + pending.id);
      if (result.status === 'pending') return {waiting:true};
      if (result.status !== 'approved' || pending !== this.pending) throw new Error(['denied','rejected'].includes(result.status) ? '已拒绝登录' : '确认已失效，请重新登录');
      pending.consumed = true;
      // An interrupted consume may already have set the session cookie. Never replay it.
      try { await pending.request('/api/auth/login/consume/' + pending.id, {method:'POST',body:'{}'}); }
      catch (e) { if (e.status) throw e; }
    }
    const state = await pending.request('/api/auth/session');
    if (pending !== this.pending || state.mode !== 'controller') throw new Error('未能确认登录状态');
    this.pending = null;
    return {connected:{...pending,chatId:state.chatId}};
  }
}
module.exports = {Login};
