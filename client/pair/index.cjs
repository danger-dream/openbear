'use strict';

// Main process only, after explicit native consent. No IPC from the page and
// no TCP listener: the privileged installer talks once to a private local
// socket/pipe. Only this process has the authenticated controller session.
const {execFile} = require('node:child_process');
const {createHash, createPublicKey, randomBytes, verify} = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const {controllerOrigin} = require('../src/policy.cjs');

const errors = {
  feature_disabled: "请先在主控设置中开启主机功能。",
  10: '本机已有其他主控的节点，不能替换。请先核对主控地址。',
  11: '现有节点配置无法安全核验。请检查配置、权限和上次配对使用的地址。',
  12: '发现已有节点程序、服务或不完整配置，不能覆盖。请先在服务器页核对安装状态。',
  13: '缺少可用的系统服务管理器或配对工具。Linux 需要 systemd、pkexec 和支持本地套接字的 curl。',
  14: '未获得管理员授权，未完成配对。',
  15: '节点服务尚未成功安装或启动。请检查系统服务状态，再重试以继续安装。',
  16: '配对通信已中断，请重新授权后重试。',
  17: '节点程序或配对资源不可用，请重新安装完整的 OBd。',
  obd_unknown_node: '本机已有节点，但当前账号找不到对应的注册记录。请核对主控、账号和服务器列表，未重新注册。',
  obd_identity_conflict: '本机节点与主控保存的身份不一致，不能覆盖或重新注册。',
  obd_challenge_expired: '本次配对已过期，请重新授权后重试。',
  feature_disabled: '主控尚未开启主机功能。',
  node_removal_active: '此节点正在卸载或等待卸载，请先在服务器页处理。',
  node_protocol_outdated: '节点协议过旧，请更新 OBd 后再试。',
  controller_protocol_outdated: '主控协议过旧，请先更新主控。',
};
class PairError extends Error {}
function fail(message) { throw new PairError(message); }
function check(test) { if (!test) fail('主控身份或配对响应核验失败，请检查地址及主控版本。'); }
const id = /^[a-zA-Z0-9_-]{1,128}$/;
const base64Key = /^[a-zA-Z0-9+/]{43}=$/;
const base64Signature = /^[a-zA-Z0-9+/]{86}==$/;

async function exchange(request) {
  const post = async (step, body) => {
    try {
      return await request('/api/servers/obd-pair/' + step, {method: 'POST', body: JSON.stringify(body)});
    } catch (e) {
      if (typeof e.code === 'string' && Object.hasOwn(errors, e.code)) fail(errors[e.code]);
      if (e.status === 401 || e.status === 403) fail('登录已失效或没有服务器权限，请重新登录后重试。');
      if (e.status === 404 || e.status === 405) fail('主控暂不支持 OBd 配对，请先更新主控。');
      if (e.status === 429) fail('配对请求过于频繁，请稍后重试。');
      fail('无法完成主控配对请求，请检查网络和主控状态后重试。');
    }
  };
  const nonce = randomBytes(32).toString('hex');
  const begin = await post('begin', {nonce});
  check(base64Key.test(begin?.controllerKey) && /^[a-f0-9]{64}$/.test(begin?.challenge));
  const {controllerKey, challenge} = begin;
  const raw = Buffer.from(controllerKey, 'base64');
  const fingerprint = createHash('sha256').update(raw).digest('hex');
  const key = createPublicKey({format: 'jwk', key: {kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url')}});
  const signed = (signature, role, ...fields) => {
    const payload = Buffer.from(`openbear-obd-v1/${role}\n${fields.join('\n')}`);
    check(base64Signature.test(signature) && verify(null, payload, key, Buffer.from(signature, 'base64')));
  };
  signed(begin.signature, 'controller', nonce, challenge);
  return {
    fingerprint, identity: `${controllerKey} ${challenge}`,
    async finish(proof) {
      if (proof?.error === 'other_controller') fail(errors[10]);
      check(id.test(proof?.nodeId) && base64Signature.test(proof?.signature));
      const reply = await post('finish', {...proof, challenge});
      const {nodeId, serverId, name, reused} = reply;
      check(typeof nodeId === 'string' && id.test(nodeId) && nodeId !== 'obd-pending' &&
        typeof serverId === 'string' && id.test(serverId) && typeof name === 'string' &&
        reused === (proof.nodeId !== 'obd-pending') && (!reused || nodeId === proof.nodeId));
      signed(reply.signature, 'accepted', challenge, proof.signature, nodeId, serverId);
      return {nodeId, result: {serverId, name, reused}, pending: reply.joinPending === true};
    },
  };
}

const appleScript = `on run argv
  set cmd to "/bin/sh"
  repeat with a in argv
    set cmd to cmd & " " & quoted form of (contents of a)
  end repeat
  try
    do shell script cmd with administrator privileges
    return 0
  on error number n
    return n
  end try
end run`;

// AppImage mounts are normally visible only to their mounting user. Carry
// both assets across the OS consent boundary as data, never as shell input.
// The small fixed bootstrap checks root-private copies against the hashes of
// the mounted package *before* interpreting the script or executing the node.
const imageBootstrap = `set -eu
PATH=/usr/bin:/bin
export PATH
umask 077
d=$(mktemp -d /var/tmp/obd-XXXXXXXX) || exit 17
trap 'rm -f "$d/install.sh" "$d/node"; rmdir "$d"' 0
trap 'exit 16' HUP INT TERM
copy() {
  [ -f "$1" ] && [ ! -L "$1" ] && cat "$1" > "$2" || exit 17
  [ "$(sha256sum < "$2")" = "$3  -" ] || exit 17
}
copy "$1" "$d/install.sh" "$3"
copy "$2" "$d/node" "$4"
chmod 700 "$d/node" || exit 17
/bin/sh "$d/install.sh" "$d/node" "$5" "$6" "$7"`;

async function stageAsset(source, target) {
  const data = await fs.readFile(source);
  await fs.writeFile(target, data, {flag: 'wx', mode: 0o600});
  return createHash('sha256').update(data).digest('hex');
}

async function install({origin, binary, resources}, socket, fingerprint) {
  const win = process.platform === 'win32';
  const mac = process.platform === 'darwin';
  const script = path.join(resources, 'pair', win ? 'install.ps1' : 'install.sh');
  for (const file of [script, binary]) {
    if (!path.isAbsolute(file) || !(await fs.lstat(file).catch(() => null))?.isFile()) fail(errors[17]);
  }
  const args = [script, binary, origin, socket, fingerprint];
  let program;
  if (win) {
    program = path.win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    args.unshift('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File');
  } else if (mac) {
    program = '/usr/bin/osascript';
    args.unshift('-e', appleScript, '--');
  } else {
    program = '/usr/bin/pkexec';
    if (process.env.APPIMAGE) {
      const dir = path.dirname(socket);
      const sh = path.join(dir, 'install.sh'), node = path.join(dir, 'node');
      const shHash = await stageAsset(script, sh);
      const nodeHash = await stageAsset(binary, node);
      args.splice(0, 2, '/bin/sh', '-c', imageBootstrap, 'obd-install', sh, node, shHash, nodeHash);
    } else args.unshift('/bin/sh');
  }
  // Never bubble up a spawn error, argv, script output or a server-supplied message.
  return new Promise(resolve => {
    execFile(program, args, {timeout: 230000, windowsHide: true, maxBuffer: 8192}, (err, out) => {
      const code = err ? err.code : mac ? Number(out.trim()) : 0;
      if ([-128, 126, 127].includes(code)) return resolve(14);
      if (code === 'ENOENT') return resolve(13);
      resolve(Number.isInteger(code) ? code : 16);
    });
  });
}

async function run(options) {
  const session = await exchange(options.request);
  const win = process.platform === 'win32';
  // Use /tmp for the short AF_UNIX path on macOS. mkdtemp creates mode 0700.
  const dir = win ? null : await fs.mkdtemp('/tmp/obd-');
  const socket = win ? `\\\\.\\pipe\\obd-${randomBytes(24).toString('hex')}` : path.join(dir, 'pair');
  let started = false, spent = false, completed, failure;
  const server = http.createServer(async (req, res) => {
    res.setHeader('Connection', 'close');
    const reject = () => res.writeHead(400).end();
    if (req.method !== 'POST' || req.headers.origin || spent) return reject();
    if (req.url === '/identity' && !started) {
      started = true;
      return res.end(session.identity);
    }
    if (req.url !== '/proof' || !started) return reject();
    spent = true;
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 16384) fail(errors[11]);
      }
      completed = await session.finish(JSON.parse(body));
      res.end(completed.nodeId);
    } catch (err) {
      failure = err instanceof PairError ? err : new PairError(errors[11]);
      reject();
    }
  });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(socket, resolve));
    const code = await install(options, socket, session.fingerprint);
    if (failure) throw failure;
    if (code !== 0) fail(errors[code] || errors[15]);
    if (!completed) fail(errors[16]);
    if (completed.pending) fail('该节点与已有服务器相似，未自动接管。请在服务器页确认保留或接管，再重试配对。');
    return completed.result;
  } finally {
    server.close();
    server.closeAllConnections();
    if (dir) {
      for (const file of ['install.sh', 'node']) await fs.unlink(path.join(dir, file)).catch(() => {});
      await fs.rmdir(dir).catch(() => {});
    }
  }
}

let busy = false;
async function pair({origin, request, binary, resources, parent}) {
  if (busy) fail('正在配对，请等待本次操作完成。');
  if (!['win32-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64'].includes(`${process.platform}-${process.arch}`)) {
    fail('当前系统或处理器不支持本机节点。');
  }
  busy = true;
  try {
    if (controllerOrigin(origin) !== origin || parent?.isDestroyed?.()) fail('请重新打开主控后再试。');
    return await run({origin, request, binary, resources});
  } catch (err) {
    if (err instanceof PairError) throw err;
    fail('本机配对失败，请检查主控地址和安装权限后重试。');
  } finally {
    busy = false;
  }
}

module.exports = {pair};
