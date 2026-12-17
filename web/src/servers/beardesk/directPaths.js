import { connectWithin, localNetworkPermission } from './localNetwork.js';

const unbase = s => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), ch => ch.charCodeAt(0));

async function transportPath(endpoint, receive, fail, signal) {
  const wt = new WebTransport(endpoint.url, {
    serverCertificateHashes: [{ algorithm: 'sha-256', value: unbase(endpoint.pin) }],
  });
  const close = () => { try { wt.close(); } catch {} };
  signal.addEventListener('abort', close, { once: true });
  wt.closed.then(fail, fail);
  await wt.ready;
  if (signal.aborted) throw new Error('cancel');
  const stream = await wt.createBidirectionalStream();
  const w = stream.writable.getWriter();
  const r = stream.readable.getReader();
  (async () => {
    let buf = new Uint8Array(16384);
    let start = 0;
    let end = 0;
    while (!signal.aborted) {
      const { value, done } = await r.read();
      if (done) break;
      if (end + value.length > buf.length) {
        const needed = end - start + value.length;
        if (needed > 14 * 1024 * 1024) throw new Error('size');
        if (needed > buf.length) {
          const b = new Uint8Array(Math.max(needed, buf.length * 2));
          b.set(buf.subarray(start, end));
          buf = b;
        } else {
          buf.copyWithin(0, start, end);
        }
        end -= start;
        start = 0;
      }
      buf.set(value, end);
      end += value.length;
      while (end - start >= 4) {
        const n = new DataView(buf.buffer).getUint32(start);
        if (n > 12 * 1024 * 1024 + 64 || n < 29) throw new Error('size');
        if (end - start < 4 + n) break;
        receive(buf.slice(start + 4, start + 4 + n));
        start += 4 + n;
      }
      if (start === end) start = end = 0;
    }
    fail();
  })().catch(fail);
  return async b => {
    const p = new Uint8Array(4 + b.length);
    new DataView(p.buffer).setUint32(0, b.length);
    p.set(b, 4);
    await w.write(p);
  };
}

async function rtcPath(hello, sock, receive, fail, signal, attempt) {
  const peer = new RTCPeerConnection({ iceServers: hello.stun ? [{ urls: hello.stun }] : [] });
  signal.addEventListener('abort', () => peer.close(), { once: true });
  const ch = peer.createDataChannel('desk', { ordered: true });
  ch.binaryType = 'arraybuffer';
  const ready = new Promise((res, rej) => {
    ch.onopen = res;
    ch.onerror = rej;
    attempt.reject = rej;
  });
  ready.catch(() => {});
  attempt.answer = sdp => peer.setRemoteDescription({ type: 'answer', sdp }).catch(attempt.reject);
  ch.onclose = fail;
  peer.onconnectionstatechange = () => { if (peer.connectionState === 'failed') fail(); };
  let parts = [];
  let size = 0;
  ch.onmessage = ({ data }) => {
    const b = new Uint8Array(data);
    size += b.length - 1;
    if (b.length < 2 || size > 12 * 1024 * 1024 + 64) { fail(); return; }
    parts.push(b.subarray(1));
    if (!b[0]) return;
    const all = new Uint8Array(size);
    let pos = 0;
    for (const q of parts) { all.set(q, pos); pos += q.length; }
    size = 0;
    parts = [];
    receive(all);
  };
  await peer.setLocalDescription(await peer.createOffer());
  if (peer.iceGatheringState !== 'complete') {
    await new Promise(res => {
      const t = setTimeout(res, 1500);
      peer.onicegatheringstatechange = () => {
        if (peer.iceGatheringState === 'complete') { clearTimeout(t); res(); }
      };
    });
  }
  if (signal.aborted) throw new Error('cancel');
  sock.send(JSON.stringify({ t: 'offer', sdp: peer.localDescription.sdp, attempt: attempt.id }));
  await ready;
  ch.onerror = fail;
  return b => {
    for (let i = 0; i < b.length; i += 16000) {
      const x = b.subarray(i, i + 16000);
      const frag = new Uint8Array(x.length + 1);
      frag[0] = +(i + x.length === b.length);
      frag.set(x, 1);
      ch.send(frag);
    }
  };
}

const probe = new TextEncoder().encode('OBDesk/1 verify direct channel\n');

// Keep a candidate isolated until it has proven both directions. A losing
// stream must never feed packets into the current session's sequence space.
function candidate(via, receive, lost, parent) {
  const ctl = new AbortController();
  const close = () => ctl.abort();
  parent.addEventListener('abort', close, { once: true });
  let active = false;
  let echo;
  let reject;
  const failed = new Promise((_, no) => { reject = no; });
  ctl.signal.addEventListener('abort', () => {
    parent.removeEventListener('abort', close);
    reject(new Error('closed'));
  }, { once: true });
  const channel = {
    via, close,
    get closed() { return ctl.signal.aborted; },
    activate() { active = true; },
    async open(create, verify) {
      const read = data => {
        if (ctl.signal.aborted) return;
        if (active) receive(data);
        else if (data.length === probe.length && probe.every((v, i) => data[i] === v)) echo?.();
      };
      const fail = () => {
        if (ctl.signal.aborted) return;
        close();
        if (active) lost();
      };
      const run = async () => {
        channel.write = await create(read, fail, ctl.signal);
        if (verify) {
          const checked = new Promise(resolve => { echo = resolve; });
          await channel.write(probe);
          await checked;
        }
        return channel;
      };
      return Promise.race([failed, run()]);
    },
  };
  return channel;
}

export function directPaths({ lan = [], mesh, pin, rtc, stun, handoff }, { sock, signal, receive, lost, show }) {
  let permission;
  let attempt;
  let seq = 0;
  const addresses = Array.isArray(lan) ? lan.slice(0, 4) : [];
  const meshEndpoint = mesh && pin ? { url: mesh, pin } : null;
  const canDial = globalThis.WebTransport && (addresses.length || meshEndpoint);
  const canRTC = rtc && globalThis.RTCPeerConnection;

  async function dial(local, overlay, background) {
    const channels = [];
    let delay, winner, afterPrompt;
    const start = (via, endpoint) => {
      if (signal.aborted) throw new Error('closed');
      const channel = candidate(via, receive, lost, signal);
      channels.push(channel);
      return channel.open((...args) => transportPath(endpoint, ...args), handoff);
    };
    const race = () => {
      const choices = local.map(addr => start('lan', addr));
      if (overlay) {
        // Give the physical LAN a head start without blocking on stale NICs.
        if (choices.length) choices.push(new Promise((resolve, reject) => {
          afterPrompt = () => {
            if (permission?.state === 'prompt') return;
            clearTimeout(delay);
            delay = setTimeout(() => {
              if (signal.aborted) return reject(new Error('closed'));
              resolve(start('mesh', overlay));
            }, 250);
          };
          permission?.addEventListener('change', afterPrompt);
          afterPrompt();
        }));
        else choices.push(start('mesh', overlay));
      }
      return Promise.any(choices);
    };
    try {
      winner = await connectWithin(race, {
        permission, signal, timeout: 3300, promptTimeout: background ? 0 : (handoff ? 90000 : 6000),
        onPrompt: () => show('', '如浏览器询问，请允许访问本地网络以便直连。'),
      });
      return winner;
    } finally {
      clearTimeout(delay);
      if (afterPrompt) permission?.removeEventListener('change', afterPrompt);
      for (const channel of channels) if (channel !== winner) channel.close();
    }
  }

  async function choose(skip, background = false) {
    const local = skip.has('lan') ? [] : addresses;
    const overlay = !skip.has('mesh') && meshEndpoint;
    if (canDial && (local.length || overlay)) {
      permission ??= await localNetworkPermission();
      if (signal.aborted) return;
      if (permission?.state !== 'denied' && !(background && permission?.state === 'prompt')) {
        if (!background) {
          if (local.length) show('lan', '正在尝试局域网直连…');
          else show('mesh', '正在通过组网直连…');
        }
        try { return await dial(local, overlay, background); } catch {}
      }
    }
    if (!signal.aborted && canRTC && !skip.has('rtc')) {
      if (!background) show('rtc', '正在尝试 WebRTC 直连…');
      const channel = candidate('rtc', receive, lost, signal);
      attempt = { id: ++seq };
      try {
        return await connectWithin(() => channel.open((read, fail, stop) =>
          rtcPath({ stun }, sock, read, fail, stop, attempt), handoff), { signal, timeout: 6800 });
      } catch {
        channel.close();
      } finally {
        attempt = null;
      }
    }
  }

  function watch(promote) {
    if (!handoff || (!canDial && !canRTC) || signal.aborted) return;
    let timer, busy = false, stopped = false, delay = 5000;
    const schedule = ms => {
      clearTimeout(timer);
      if (!stopped) timer = setTimeout(check, ms);
    };
    const wake = () => { if (!busy) schedule(100); };
    const granted = () => { if (permission.state === 'granted') wake(); };
    function stop() {
      stopped = true;
      clearTimeout(timer);
      permission?.removeEventListener('change', granted);
      globalThis.removeEventListener?.('online', wake);
    }
    async function check() {
      if (busy || stopped) return;
      busy = true;
      const next = await choose(new Set(), true);
      if (stopped) return next?.close();
      if (next && !next.closed && await promote(next)) return stop();
      busy = false;
      delay = Math.min(delay * 2, 30000);
      schedule(delay);
    }
    signal.addEventListener('abort', stop, { once: true });
    permission?.addEventListener('change', granted);
    globalThis.addEventListener?.('online', wake);
    schedule(delay);
  }

  return {
    choose, watch,
    signal(msg) {
      if (!attempt || (handoff && msg.attempt !== attempt.id)) return;
      if (msg.t === 'answer') attempt.answer?.(msg.sdp);
      else attempt.reject?.();
    },
  };
}
