const {createHash} = require('node:crypto');
const {isIP} = require('node:net');

function controllerOrigin(value) {
  const raw = String(value || '').trim();
  if (!raw) throw new Error('请输入主控域名或 HTTPS 地址。');
  if (/[\s\\?#@]/.test(raw)) throw new Error('地址格式不正确，请检查空格、路径和特殊字符。');
  let url;
  try { url = new URL(raw.includes('://') ? raw : `https://${raw}`); }
  catch { throw new Error('主控地址格式错误'); }
  const host = url.hostname;
  const local = ['localhost', '[::1]'].includes(host) || (isIP(host) === 4 && /^127\./.test(host));
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('请使用主控的 HTTPS 地址');
  if (url.pathname !== '/' || url.username || url.password) throw new Error('只需输入主控地址，不要包含页面路径或账号');
  return url.origin;
}
function partitionFor(origin,chatId) {
  const key=chatId===undefined?origin:JSON.stringify([origin,chatId]);
  return 'persist:obd-' + createHash('sha256').update(key).digest('hex');
}
function isControllerPage(raw, origin) {
  try {
    const u = new URL(raw);
    return u.origin === origin && !u.username && !u.password && ['http:', 'https:'].includes(u.protocol)
      && !/^\/(?:api|assets|share|guest)(?:\/|$)/i.test(u.pathname);
  } catch { return false; }
}
function requestFor(session, origin) {
  return async function request(path, options = {}) {
    const url = new URL(path, origin);
    if (!path.startsWith('/api/') || url.origin !== origin || !url.pathname.startsWith('/api/')) throw new Error('请求地址无效');
    const headers = new Headers(options.headers);
    headers.set('Origin', origin);
    if (options.body) headers.set('Content-Type','application/json');
    let response;
    try {
      response = await session.fetch(url.href, {...options, headers, credentials: 'include', redirect: 'error', cache: 'no-store',
        signal: options.signal || AbortSignal.timeout(18000)});
    } catch { throw new Error('无法连接主控，请检查网络、HTTPS 证书和地址。'); }
    const body = await response.json().catch(() => null);
    if (!response.ok || !body || body.ok === false) {
      const code = body?.error;
      const reason = response.status === 429 ? '请求过于频繁，稍后再试' : response.status === 401 ? '登录已失效，请重新登录' :
        code === 'telegram_unavailable' ? 'Telegram 暂时无法发送确认消息' : '主控未能完成请求，请检查服务状态与版本';
      throw Object.assign(new Error(reason), {status: response.status, code});
    }
    return body;
  };
}
module.exports = {controllerOrigin, partitionFor, isControllerPage, requestFor};
