// OpenBear native desktop transport client.
// Connects via same-origin contextWebSocket (/api/servers/{id}/desktop/native), requests an
// ephemeral per-connection ticket from the server hello, keeps it strictly in closure memory,
// and negotiates pinned LAN/mesh WebTransport, WebRTC or the encrypted relay.
import { contextWebSocket } from '../../sessionBoundary.js';
import { unpackAudio } from './audio.js';
import { directPaths } from './directPaths.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
// How long direct routes get before the session starts on the relay; the
// rest of them carry on and the session switches when one is ready.
const DIRECT_GRACE = 500;
// Short intervals for a link flap, with a bounded window for a waking host.
const MAX_RETRIES = 18;
const RETRY_WINDOW = 35000;
const encode = s => enc.encode(s);
export function nativeDesktopWsUrl(serverId, loc = typeof location !== 'undefined' ? location : { protocol: 'https:', host: 'localhost' }) {
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${loc.host}/api/servers/${encodeURIComponent(serverId)}/desktop/native`;
}

async function makeCrypto(ticket, nonce, direction) {
  const key = await crypto.subtle.importKey('raw', encode(ticket), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bits = await crypto.subtle.sign('HMAC', key, encode(`BearDesk/1/${direction}/${nonce}`));
  const encrypt = direction === 'in';
  const aes = await crypto.subtle.importKey('raw', bits, 'AES-GCM', false, [encrypt ? 'encrypt' : 'decrypt']);
  let seq = 0n;
  return async data => {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, ++seq);
    const options = { name: 'AES-GCM', iv };
    if (!encrypt) {
      if (iv.some((v, i) => v !== data[i])) throw new Error('sequence');
      return new Uint8Array(await crypto.subtle.decrypt(options, aes, data.subarray(12)));
    }
    const payload = await crypto.subtle.encrypt(options, aes, data);
    const out = new Uint8Array(12 + payload.byteLength);
    out.set(iv);
    out.set(new Uint8Array(payload), 12);
    return out;
  };
}

export function connectNative({
  serverId,
  control = true,
  rtc = true,
  createSocket = contextWebSocket,
  onState = () => {},
  onPacket = () => {},
  onMessage = () => {},
} = {}) {
  let stopped = false;
  let timer;
  let current;
  let retries = 0;
  let retryUntil = 0;
  let connected = false;
  const skipRoutes = new Set();
  const failedHandoffs = new Map();
  let requestControl = Boolean(control);

  const emitState = (state, route = '', detail = '', code = '') => {
    if (!stopped) onState({ state, route, detail, code });
  };

  function start() {
    if (stopped) return;
    if (!globalThis.crypto?.subtle) {
      emitState('error', '', '当前浏览器环境不支持安全加密，请使用 HTTPS 或 localhost 访问。', 'insecure');
      return;
    }
    let sock;
    try {
      sock = createSocket(nativeDesktopWsUrl(serverId));
    } catch (err) {
      emitState('error', '', err?.message || '无法建立桌面会话连接。', 'session_error');
      return;
    }
    sock.binaryType = 'arraybuffer';

    const abort = new AbortController();
    let direct;
    let switching;
    let handoffVia = '';
    let choosing = false;
    let path = '';
    let write;
    let seal;
    let open;
    let openMedia;
    let goodbye = false;
    let closing;
    let mediaRx = Promise.resolve();
    let tx = Promise.resolve();
    let rx = Promise.resolve();
    let last = Date.now();
    let waiting = false;
    let rtt = 0;
    let online = false;
    let relayBytes = null;
    let ended = false;
    let beat;
    let hadError = '';
    let hadCode = '';

    const destroy = () => {
      ended = true;
      clearTimeout(closing);
      clearInterval(beat);
      abort.abort();
      switching?.finish(false);
      seal = null;
      open = openMedia = null;
      write = null;
      try { sock.close(); } catch {}
    };

    function fail(fatal = '', skip = false, code = '') {
      if (ended || stopped) return;
      // switchReady drains the relay; only video proves the new route works.
      if (handoffVia) direct.handoffFailed(handoffVia);
      destroy();
      const delay = Math.min(2000, 400 * 2 ** retries);
      if (!retryUntil) retryUntil = Date.now() + RETRY_WINDOW;
      if (fatal || retries >= MAX_RETRIES || Date.now() + delay > retryUntil) {
        emitState('error', path, fatal || hadError || '连接已断开，请检查设备后重试。', code || hadCode);
        return;
      }
      if ((skip || !online) && path && path !== 'relay') skipRoutes.add(path);
      retries++;
      emitState('connecting', '', code === 'recovering' ? '等待设备恢复，正在自动重连…' : '连接中断，正在重新协商…');
      timer = setTimeout(start, delay);
    }

    const sendRaw = p => {
      tx = tx.then(async () => {
        if (!ended && write && seal) await write(await seal(p));
      }).catch(() => fail('', true));
    };

    // Queue the cutover behind pending inputs. Until the relay acknowledges
    // its final frame nothing is sent on the candidate except the path probe.
    function promote(next) {
      const code = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
      const change = async () => {
        if (ended || !online || path !== 'relay' || next.closed) {
          next.close();
          return false;
        }
        const ack = new Promise(resolve => {
          // switchReady is behind the last queued frame; the host allows 6 s.
          const timer = setTimeout(() => fail('', true), 5500);
          handoffVia = next.via;
          switching = { code, finish(ok) { clearTimeout(timer); switching = null; resolve(ok); } };
        });
        await write(await seal(encode(JSON.stringify({ t: 'switch', action: next.via, code }))));
        if (!await ack || ended) return false;
        const resume = await seal(encode(JSON.stringify({ t: 'resume', code })));
        if (ended) return false;
        if (next.closed) {
          await write(resume);
          handoffVia = '';
          return false;
        }
        next.activate();
        path = next.via;
        write = next.write;
        rtt = 0;
        await write(resume);
        if (!ended) emitState('open', path);
        return true;
      };
      tx = tx.then(change).catch(() => { fail('', true); return false; });
      return tx;
    }

    current = {
      send(obj) {
        if (!obj) return;
        if (online && !ended) sendRaw(encode(JSON.stringify(obj)));
      },
      close() {
        if (!ended && goodbye && sock.readyState === 1) {
          try {
            sock.send('{"t":"goodbye"}');
            closing = setTimeout(destroy, 1200);
            return;
          } catch {}
        }
        destroy();
      },
    };

    function video(p) {
      if (p[0] === 1 && p.length > 1) onPacket(1, p.subarray(1), 0);
      else if (p[0] === 6 && p.length > 5) onPacket(1, p.subarray(5), new DataView(p.buffer, p.byteOffset + 1, 4).getUint32(0));
      else return false;
      // Display metadata alone is not evidence that video has resumed.
      if (retries) {
        retries = 0;
        retryUntil = 0;
      }
      if (path === 'relay') direct.relayVideo();
      else if (handoffVia) {
        failedHandoffs.delete(handoffVia);
        handoffVia = '';
      }
      if (path === 'relay' && relayBytes !== null) {
        relayBytes += p.byteLength;
        current.send({ t: 'relayAck', received: relayBytes });
      }
      return true;
    }

    function receive(b, media = false) {
      if (ended || stopped) return;
      if (media) {
        mediaRx = mediaRx.then(async () => {
          if (ended || stopped) return;
          const p = await openMedia(b);
          if (ended || stopped) return;
          last = Date.now();
          if (p[0] === 4 || p[0] === 5) onPacket(2, unpackAudio(p));
          else if (!video(p)) throw new Error('media');
        }).catch(() => fail('会话校验或数据处理失败，请重新连接。', false, 'crypto_error'));
        return;
      }
      rx = rx.then(async () => {
        if (ended || !open) return;
        const p = await open(b);
        if (ended) return;
        last = Date.now();
        if (p[0] === 4 || p[0] === 5) {
          onPacket(2, unpackAudio(p));
          return;
        }
        if (p[0] !== 3) {
          if (!video(p)) onPacket(p[0], p.subarray(1));
          return;
        }
        const m = JSON.parse(dec.decode(p.subarray(1)));
        if (m.t === 'policy' && !online) {
          online = true;
          connected = true;
          if (path === 'relay' && m.relayAck === true) {
            relayBytes = 0;
            current.send({ t: 'relayAck', received: 0 });
          }
          onMessage(m);
          emitState('open', path);
          if (path === 'relay') direct?.upgrade(promote);
          return;
        }
        if (m.t === 'switchReady') {
          if (switching && m.code === switching.code) switching.finish(true);
          return;
        }
        if (m.t === 'stop') {
          online = false;
          switching?.finish(false);
          sendRaw(encode('{"t":"stopped"}'));
          await tx;
          destroy();
          if (hadError) emitState('error', path, hadError, hadCode);
          else emitState('closed', path, '对方已停止共享');
          return;
        }
        if (m.t === 'error') {
          hadError = m.message || '桌面服务报告错误';
          hadCode = m.code || '';
          onMessage(m);
          if (m.code) {
            fail(hadError, false, hadCode);
          }
          return;
        }
        if (m.t === 'pong') {
          rtt = Math.max(0, last - m.time);
          return;
        }
        if (m.t === 'stats') m.rtt = rtt;
        if (m.t === 'display') {
          hadError = '';
          hadCode = '';
        }
        onMessage(m);
      }).catch(() => fail('会话校验或数据处理失败，请重新连接。', false, 'crypto_error'));
    }

    async function negotiate(hello) {
      const ticket = typeof hello?.ticket === 'string' ? hello.ticket : '';
      const nonce = typeof hello?.nonce === 'string' ? hello.nonce : '';
      if (!/^[-\w]{43}$/.test(ticket) || !nonce) {
        fail('会话握手参数无效，请重试。', false, 'invalid_hello');
        return;
      }
      // Keep ticket strictly ephemeral inside this connection's key derivation only.
      goodbye = hello.goodbye === true;
      const keys = hello.split ? ['in', 'out', 'media'] : ['in', 'out'];
      [seal, open, openMedia] = await Promise.all(keys.map(d => makeCrypto(ticket, nonce, d)));

      if (ended) return;
      direct = directPaths({ ...hello, rtc: rtc && hello.rtc }, {
        sock, signal: abort.signal, receive, failedHandoffs, lost: () => fail('', true),
        report: items => { if (!ended) onMessage({ t: 'paths', items }); },
      });
      emitState('connecting', '', '正在连接桌面…');
      choosing = true;
      const skip = new Set(skipRoutes);
      skipRoutes.clear();
      const selected = await direct.start(DIRECT_GRACE, skip);
      choosing = false;
      if (ended) return;
      if (selected && !selected.closed) {
        selected.activate();
        path = selected.via;
        write = selected.write;
      } else {
        path = 'relay';
        write = b => sock.send(b);
      }
      last = Date.now();
      sendRaw(encode('start'));
    }

    emitState('connecting', '', '正在验证 OpenBear 会话与设备权限…');
    sock.onopen = () => {
      if (!ended) sock.send(JSON.stringify({ t: 'open', control: requestControl }));
    };
    sock.onmessage = ({ data }) => {
      if (ended) return;
      if (typeof data !== 'string') {
        if (path === 'relay') receive(new Uint8Array(data));
        return;
      }
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (m.t === 'goodbye' && stopped) { destroy(); return; }
      if (m.t === 'error' && m.code === 'ended' && (seal || connected)) {
        // Process an earlier in-band stop/takeover before a transport close.
        rx.finally(() => fail('', true, 'ended'));
      } else if (m.t === 'error' && (m.code === 'recovering' || (connected && m.code === 'not_ready' && m.retryable !== false))) {
        hadError = m.message || '';
        fail('', false, 'recovering');
      } else if (m.t === 'error') {
        fail(m.message || '桌面暂不可用，请稍后重试。', false, m.code || 'error');
      } else if (m.t === 'denied') {
        fail(m.message || '没有远程桌面权限。', false, 'denied');
      } else if (m.t === 'unavailable') {
        if (connected) fail('', false, 'recovering');
        else fail(m.message || '设备桌面暂不可用。', false, 'not_ready');
      } else if (m.t === 'waiting' && !waiting && !seal) {
        waiting = true;
        last = Date.now();
        emitState('connecting', '', '正在启动远程桌面会话…');
      } else if (m.t === 'hello') {
        waiting = false;
        last = Date.now();
        negotiate(m).catch(() => fail('无法协商加密会话。', false, 'negotiate_failed'));
      } else if (m.t === 'candidate' || m.t === 'answer' || m.t === 'skip') {
        direct?.signal(m);
      }
    };
    sock.onclose = () => {
      rx.finally(() => waiting && !connected ? fail('共享请求已断开，请重新连接。', false, 'ended') : fail(hadError, false, hadCode));
    };
    beat = setInterval(() => {
      if (waiting && Date.now() - last > 14000) {
        if (connected) fail('', false, 'recovering');
        else fail('等待桌面服务响应超时，请重新连接。', false, 'not_ready');
        return;
      }
      if (!waiting && !choosing && !switching && Date.now() - last > (path ? 5000 : 10000)) { fail('', true); return; }
      if (sock.readyState === 1 && path !== 'relay') sock.send('{"t":"ping"}');
      if (online) current.send({ t: 'ping', time: Date.now(), rtt });
    }, 1000);
  }

  queueMicrotask(start);
  return {
    send(obj) { current?.send(obj); },
    setDesiredControl(v) { requestControl = Boolean(v); },
    close() {
      stopped = true;
      clearTimeout(timer);
      current?.close();
    },
  };
}
