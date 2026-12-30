import { connectWithin, localNetworkPermission } from './localNetwork.js';

// STUN lets WebRTC punch through NAT where no LAN or mesh address reaches the
// device; the node asks the same servers.
export const STUN = ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'];

// Routes in the order they are preferred.
const ROUTES = ['lan', 'mesh', 'rtc'];
const DIAL_TIMEOUT = 5000;
const RTC_TIMEOUT = 8000;
const RTC_ANSWER_TIMEOUT = 12000;
const RTC_RETRIES = [1000, 1500, 3500, 7000, 12000];
const LOCAL_RETRIES = [500, 1250, 3000, 6000, 10000];
const hasRelay = sdp => / typ relay\b/i.test(sdp);

const unbase = s => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), ch => ch.charCodeAt(0));

async function transportPath(endpoint, receive, fail, signal, split) {
  const wt = new WebTransport(endpoint.url, {
    serverCertificateHashes: [{ algorithm: 'sha-256', value: unbase(endpoint.pin) }],
  });
  const close = () => { try { wt.close(); } catch {} };
  signal.addEventListener('abort', close, { once: true });
  // Until it is ready its own rejection says why it failed.
  wt.closed.catch(() => {});
  await wt.ready;
  wt.closed.then(fail, fail);
  if (signal.aborted) throw new Error('cancel');
  const stream = await wt.createBidirectionalStream();
  const w = stream.writable.getWriter();
  const read = async (r, media) => {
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
        receive(buf.slice(start + 4, start + 4 + n), media);
        start += 4 + n;
      }
      if (start === end) start = end = 0;
    }
    fail();
  };
  read(stream.readable.getReader(), false).catch(fail);
  if (split) {
    wt.incomingUnidirectionalStreams.getReader().read().then(({ value, done }) => {
      if (done) return fail();
      return read(value.getReader(), true);
    }).catch(fail);
  }
  return async b => {
    const p = new Uint8Array(4 + b.length);
    new DataView(p.buffer).setUint32(0, b.length);
    p.set(b, 4);
    await w.write(p);
  };
}

export function selectedRelay(stats, turn) {
  const rows = [...stats.values()];
  const id = rows.find(r => r.type === 'transport' && r.selectedCandidatePairId)?.selectedCandidatePairId;
  const pair = stats.get(id) || rows.find(r => r.type === 'candidate-pair' && r.selected)
    || rows.find(r => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded');
  if (!pair) return;
  const candidates = [stats.get(pair.localCandidateId), stats.get(pair.remoteCandidateId)];
  for (const c of candidates) {
    // After a mesh gateway rewrites the source, Chrome reports prflx and
    // hides the address, but keeps the TURN URL and relay protocol.
    const url = c?.url?.split('?')[0];
    if (c?.candidateType !== 'relay' && !c?.relayProtocol && !/^turns?:/i.test(url)) continue;
    const address = c.address || c.ip;
    const match = turn.find(t => url && t.urls.split('?')[0] === url) || turn.find(t => address && t.address === address);
    return match?.name || (turn.length === 1 ? turn[0].name : '') || '组网节点';
  }
  if (candidates.every(c => ['host', 'srflx', 'prflx'].includes(c?.candidateType))) return '';
}

async function rtcPath(stun, turn, sock, receive, fail, signal, attempt, split, trickle) {
  const iceServers = stun.length ? [{ urls: stun }] : [];
  for (const { urls, username, credential } of turn) iceServers.push({ urls, username, credential });
  const peer = new RTCPeerConnection({ iceServers });
  let routeRead = 0;
  let routeTimer;
  const updateRoute = async (retry = 0) => {
    if (!turn.length || !peer.getStats || signal.aborted) return;
    clearTimeout(routeTimer);
    const read = ++routeRead;
    let name;
    try { name = selectedRelay(await peer.getStats(), turn); } catch {}
    if (signal.aborted || read !== routeRead) return;
    if (name !== undefined) attempt.route(name);
    else if (retry < 3) routeTimer = setTimeout(() => updateRoute(retry + 1), 250 * 2 ** retry);
  };
  signal.addEventListener('abort', () => { clearTimeout(routeTimer); peer.close(); }, { once: true });
  const ch = peer.createDataChannel('desk', { ordered: true });
  const channels = [ch];
  if (split) channels.push(peer.createDataChannel('media', { ordered: true }));
  let opened = false;
  const ready = new Promise((resolve, reject) => {
    let remaining = channels.length;
    attempt.reject = reject;
    for (const channel of channels) {
      channel.binaryType = 'arraybuffer';
      channel.onopen = () => { if (!--remaining) { opened = true; resolve(); } };
      channel.onclose = fail;
      channel.onerror = () => opened ? fail() : reject(new Error('closed'));
      let parts = [];
      let size = 0;
      channel.onmessage = ({ data }) => {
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
        receive(all, channel !== ch);
      };
    }
  });
  ready.catch(() => {});
  let remote;
  const pending = [];
  attempt.answer = sdp => {
    if (attempt.remote !== undefined) return;
    attempt.checks();
    attempt.remote = String(sdp || '');
    remote = peer.setRemoteDescription({ type: 'answer', sdp }).catch(attempt.reject);
    for (const candidate of pending.splice(0)) attempt.candidate(candidate);
  };
  peer.onconnectionstatechange = () => {
    if (peer.connectionState !== 'failed') return;
    if (opened) fail();
    else attempt.reject(new Error('ice'));
  };
  const early = [];
  let sent = false;
  const sendCandidate = candidate => {
    if (signal.aborted || sock.readyState > 1) return;
    if (!sent) { early.push(candidate); return; }
    if (candidate) attempt.local += `a=${candidate}\r\n`;
    sock.send(JSON.stringify({ t: 'candidate', candidate, attempt: attempt.id }));
  };
  if (trickle) {
    peer.onicecandidate = e => sendCandidate(e.candidate?.candidate || '');
    attempt.candidate = candidate => {
      if (typeof candidate !== 'string' || candidate.length > 1024) return;
      if (!remote) { if (pending.length < 64) pending.push(candidate); return; }
      if (candidate) attempt.remote += `a=${candidate}\r\n`;
      remote = remote.then(() => {
        if (!signal.aborted) return peer.addIceCandidate({ candidate, sdpMLineIndex: 0 });
      }).catch(() => {});
    };
  }
  const offer = await peer.createOffer();
  await peer.setLocalDescription(offer);
  if (!trickle && peer.iceGatheringState !== 'complete') {
    await new Promise(res => {
      // Offers are sent once, without trickling late candidates to the node.
      const finish = () => {
        clearTimeout(timer);
        peer.onicegatheringstatechange = peer.onicecandidate = null;
        signal.removeEventListener('abort', finish);
        res();
      };
      let timer = setTimeout(() => {
        if (!turn.length || hasRelay(peer.localDescription.sdp)) return finish();
        peer.onicecandidate = e => { if (e.candidate?.type === 'relay') finish(); };
        timer = setTimeout(finish, 2000);
      }, 1500);
      signal.addEventListener('abort', finish, { once: true });
      peer.onicegatheringstatechange = () => {
        if (peer.iceGatheringState === 'complete') finish();
      };
    });
  }
  if (signal.aborted) throw new Error('cancel');
  attempt.offered();
  attempt.local = trickle ? offer.sdp : peer.localDescription.sdp;
  sock.send(JSON.stringify({ t: 'offer', sdp: attempt.local, attempt: attempt.id,
    ...(trickle && { trickle: true }), ...(split && { split: true }) }));
  sent = true;
  for (const candidate of early) sendCandidate(candidate);
  await ready;
  const ice = peer.sctp?.transport?.iceTransport;
  ice?.addEventListener?.('selectedcandidatepairchange', () => updateRoute());
  updateRoute();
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

const splitProbe = new TextEncoder().encode('OBDesk/1 verify split channels\n');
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
    async open(create, verify, split) {
      const check = split ? splitProbe : probe;
      const read = (data, media = false) => {
        if (ctl.signal.aborted) return;
        if (active) receive(data, media);
        else if (!media && data.length === check.length && check.every((v, i) => data[i] === v)) echo?.();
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
          await channel.write(check);
          await checked;
        }
        return channel;
      };
      return Promise.race([failed, run()]);
    },
  };
  return channel;
}

// portsVary tells whether STUN servers saw one public IPv4 address of this
// machine at different ports: its NAT maps each destination apart, which a NAT
// letting in only what it sent to cannot be punched through.
export function portsVary(sdp) {
  const seen = new Map();
  for (const m of String(sdp || '').matchAll(/^a=candidate:\S+ \d+ udp \d+ (\d+\.\d+\.\d+\.\d+) (\d+) typ srflx/gim)) {
    seen.set(m[1], (seen.get(m[1]) || new Set()).add(m[2]));
  }
  return [...seen.values()].some(ports => ports.size > 1);
}

// Why a route did not connect, for the viewer.
export function failureText(via, err) {
  const m = String(err?.message || err || '');
  if (/local network denied/.test(m)) return '浏览器没有允许访问本地网络';
  if (via === 'rtc' && err?.rtc && (m === 'timeout' || m === 'ice')) {
    const base = m === 'timeout' ? '超时没连通' : '找不到能互通的网络路径';
    if (!err.rtc.answered) return `${base}，设备的应答没有及时传回来`;
    if (err.rtc.turn && !err.rtc.allocated) return `${base}，本机没有拿到中转地址`;
    if (err.rtc.turn) return `${base}，直连和节点中转都没连上`;
    if (!err.rtc.remotePublic) return `${base}，设备那边没有拿到公网地址`;
    if (err.rtc.varies) return `${base}，本机网络每连一个新地址就换一个端口，和对方的网络打不通`;
    return base;
  }
  if (m === 'timeout') return via === 'rtc' ? '超时没连通' : '连接超时，设备没有回应';
  if (m === 'ice') return '找不到能互通的网络路径';
  if (m === 'skip') return '设备这次没有应答';
  if (/handshake/i.test(m)) return '握手没成功，对方没回应或拒绝了连接';
  if (m === 'closed' || m === 'cancel') return '连接中途断开';
  return m ? `连接失败（${m}）` : '连接失败';
}

// What the controller left out of a WebRTC exchange: addresses STUN answered
// through a proxy, beside one this side is known to have.
export function ignoredText(ignored) {
  const list = key => (Array.isArray(ignored?.[key]) ? ignored[key].filter(a => typeof a === 'string').slice(0, 4) : []);
  const parts = [['本机', list('local')], ['设备', list('remote')]].filter(([, a]) => a.length).map(([who, a]) => `${who} ${a.join('、')}`);
  return parts.length ? `已忽略经代理的 STUN 地址：${parts.join('，')}` : '';
}

// directPaths tries every direct route of hello at once. start resolves with
// the best one verified within grace, or null for the relay; one verified
// later, or by the retries that follow while the session is relayed, goes to
// the promote that upgrade registers. report gets each route's state.
export function directPaths({ lan = [], mesh, pin, rtc, stun, turn = [], handoff, split = false, trickle = false },
  { sock, signal, receive, lost, report = () => {}, failedHandoffs = new Map() }) {
  split = !!handoff && split;
  const addresses = Array.isArray(lan) ? lan.slice(0, 4) : [];
  const dialable = {
    lan: globalThis.WebTransport && addresses.length ? addresses : null,
    mesh: globalThis.WebTransport && mesh && pin ? [{ url: mesh, pin }] : null,
  };
  const canRTC = rtc && globalThis.RTCPeerConnection;
  const routes = ROUTES.filter(via => (via === 'rtc' ? canRTC : dialable[via]));
  const state = {};
  let permission;
  let attempt;
  let lastOffer = -Infinity;
  let seq = 0;
  let promote;
  let pending = null;
  let settled = false;
  let rtcNote = '';
  const timers = new Map();
  const paused = new Set();
  const failures = new Map();
  let relayReady = false;
  let relay;
  const running = new Set();

  const clearTimers = () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  };

  const set = (via, value, reason = '') => {
    state[via] = { state: value, reason };
    if (via === 'rtc') {
      if (turn.length) state.rtc.turn = true;
      if (rtcNote) state.rtc.note = rtcNote;
      if (relay) state.rtc.relay = relay;
      else if (turn.length && value === 'ok' && relay === undefined) state.rtc.identifying = true;
    }
    report(routes.filter(r => state[r]).map(r => ({ via: r, ...state[r] })));
  };

  async function dial(via, background) {
    const endpoints = dialable[via];
    const channels = [];
    const race = () => Promise.any(endpoints.map(endpoint => {
      const channel = candidate(via, receive, lost, signal);
      channels.push(channel);
      return channel.open((...args) => transportPath(endpoint, ...args, split), handoff, split);
    })).catch(e => { throw e.errors?.find(x => x?.message !== 'closed') || e.errors?.[0] || e; });
    const open = () => connectWithin(race, {
      permission, signal, timeout: DIAL_TIMEOUT, promptTimeout: background ? 0 : 90000,
      onPrompt: () => set(via, 'trying', '等你允许浏览器访问本地网络'),
    });
    let winner;
    try {
      try {
        winner = await open();
      } catch (e) {
        // A single rejected QUIC handshake need not cost a relay round trip.
        if (background || settled || !/handshake/i.test(e?.message)) throw e;
        for (const c of channels.splice(0)) c.close();
        await new Promise(resolve => setTimeout(resolve, 120));
        if (settled || signal.aborted || globalThis.document?.hidden || permission?.state === 'prompt') throw e;
        winner = await open();
      }
      return winner;
    } finally {
      for (const c of channels) if (c !== winner) c.close();
    }
  }

  async function call() {
    const channel = candidate('rtc', receive, lost, signal);
    const current = attempt = { id: ++seq, offered() { lastOffer = Date.now(); }, route(name) {
      if (current.id !== seq || relay === name || signal.aborted) return;
      relay = name;
      set('rtc', state.rtc.state, state.rtc.reason);
    } };
    try {
      return await connectWithin(reset => {
        current.checks = () => reset(RTC_TIMEOUT);
        return channel.open((read, fail, stop) =>
          rtcPath(Array.isArray(stun) ? stun : STUN, turn, sock, read, fail, stop, current, split, trickle), handoff, split);
      }, { signal, timeout: RTC_ANSWER_TIMEOUT });
    } catch (e) {
      channel.close();
      if (current.local && e instanceof Error) {
        e.rtc = { turn: turn.length > 0, allocated: hasRelay(current.local), answered: current.remote !== undefined,
          remotePublic: / typ srflx/.test(current.remote || ''), varies: portsVary(current.local) };
      }
      throw e;
    } finally {
      attempt = null;
    }
  }

  // A handoff can cost the live session. Keep its per-route delay across
  // reconnects, doubling up to five minutes until that route delivers video.
  function handoffFailed(via) {
    const delay = failedHandoffs.get(via);
    failedHandoffs.set(via, delay ? Math.min(2 * delay, 300000) : 15000);
  }

  // try runs one attempt of via; what it finds goes to found.
  function tryRoute(via, background, found) {
    if (running.has(via) || signal.aborted) return;
    if (via !== 'rtc' && (permission?.state === 'denied' || (background && permission?.state === 'prompt'))) {
      set(via, 'failed', permission.state === 'denied' ? '浏览器没有允许访问本地网络' : '等你允许浏览器访问本地网络');
      return;
    }
    running.add(via);
    if (via === 'rtc') { relay = undefined; rtcNote = ''; }
    set(via, 'trying');
    (via === 'rtc' ? call() : dial(via, background)).then(channel => {
      running.delete(via);
      set(via, 'ok');
      found(channel);
    }, e => {
      running.delete(via);
      if (signal.aborted) return;
      // The device declines WebRTC once the session is on another direct route.
      const direct = e?.message === 'skip' && routes.some(r => r !== via && state[r]?.state === 'ok');
      if (e?.message === 'local network denied') paused.add(via);
      else if (failedHandoffs.has(via)) handoffFailed(via);
      else {
        const count = (failures.get(via) || 0) + 1;
        failures.set(via, count);
        if (via !== 'rtc' && count > LOCAL_RETRIES.length) paused.add(via);
        if (!turn.length && e?.rtc?.answered && e.rtc.varies && ['timeout', 'ice'].includes(e.message)) paused.add(via);
      }
      set(via, 'failed', direct ? '没有用上，已经有更快的直连' : failureText(via, e));
      found(null, via);
    });
  }

  // offer takes what an attempt after the grace found: a channel waits for
  // the session to be able to switch, nothing schedules a retry for that route.
  function offer(channel, failedVia) {
    if (!channel) {
      if (failedVia) scheduleRoute(failedVia);
      else scheduleAll();
      return;
    }
    if (settled) {
      channel.close();
      return;
    }
    if (!promote) {
      if (pending && ROUTES.indexOf(pending.via) <= ROUTES.indexOf(channel.via)) channel.close();
      else {
        pending?.close();
        pending = channel;
      }
      return;
    }
    settled = true;
    clearTimers();
    promote(channel).then(ok => {
      if (ok || signal.aborted) return;
      channel.close();
      handoffFailed(channel.via);
      set(channel.via, 'failed', '切换没有成功');
      settled = false;
      scheduleAll();
    });
  }

  function scheduleRoute(via, immediateDelay) {
    if (settled || !promote || !handoff || signal.aborted || running.has(via) || state[via]?.state === 'ok') return;
    if (paused.has(via) || globalThis.document?.hidden) return;
    const cooldown = failedHandoffs.get(via);
    if (cooldown && !relayReady) return;
    if (timers.has(via)) clearTimeout(timers.get(via));
    const count = failures.get(via) || 0;
    // A fresh relay after a path loss has not sent any offer. For repeat
    // offers on this same session only, respect the node's five-second gate.
    const retry = via === 'rtc' ? RTC_RETRIES[Math.min(count, RTC_RETRIES.length - 1)] : LOCAL_RETRIES[Math.max(0, count - 1)];
    const floor = via === 'rtc' ? Math.min(5200, 5200 - (Date.now() - lastOffer)) : 0;
    const wait = Math.max(immediateDelay ?? cooldown ?? retry, floor);
    timers.set(via, setTimeout(() => {
      timers.delete(via);
      if (!settled && promote && !signal.aborted && state[via]?.state !== 'ok') tryRoute(via, true, offer);
    }, wait));
  }

  function scheduleAll(immediateDelay) {
    for (const via of routes) scheduleRoute(via, immediateDelay);
  }

  const wake = () => {
    if (settled) return;
    paused.clear();
    failures.clear();
    scheduleAll(250);
  };
  const visible = () => globalThis.document?.hidden ? clearTimers() : wake();
  const connection = globalThis.navigator?.connection;
  // NetworkInformation also fires on every estimated bandwidth or RTT change.
  let networkType = connection?.type;
  const changed = () => {
    if (networkType === connection.type) return;
    networkType = connection.type;
    wake();
  };
  const granted = () => { if (permission?.state === 'granted') wake(); };
  signal.addEventListener('abort', () => {
    clearTimers();
    permission?.removeEventListener('change', granted);
    globalThis.removeEventListener?.('online', wake);
    globalThis.document?.removeEventListener?.('visibilitychange', visible);
    connection?.removeEventListener?.('change', changed);
  }, { once: true });

  return {
    async start(grace, skip = new Set()) {
      if (!routes.length) return null;
      for (const via of routes) {
        if (failedHandoffs.has(via)) set(via, 'failed', '上次切换未完成，暂时使用其他线路');
      }
      const blocked = via => failedHandoffs.has(via) || skip.has(via);
      if (routes.some(via => via !== 'rtc')) permission ??= await localNetworkPermission();
      if (signal.aborted) return null;
      permission?.addEventListener('change', granted);
      globalThis.addEventListener?.('online', wake);
      globalThis.document?.addEventListener?.('visibilitychange', visible);
      connection?.addEventListener?.('change', changed);
      if (routes.every(blocked)) return null;
      const found = {};
      let deadline;
      const pick = resolve => {
        const best = routes.find(via => found[via]);
        if (best) resolve(found[best]);
        else resolve(null);
      };
      return new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(deadline);
          const best = routes.find(via => found[via]);
          for (const via of routes) if (found[via] && via !== best) found[via].close();
          if (best) settled = true;
          pick(resolve);
        };
        deadline = setTimeout(finish, grace);
        for (const via of routes) {
          if (blocked(via)) continue;
          tryRoute(via, false, (channel, failedVia) => {
            if (done) {
              offer(channel, failedVia);
              return;
            }
            if (channel) found[via] = channel;
            // A better route still trying is worth the rest of the grace.
            const open = routes.filter(r => !blocked(r) && (running.has(r) || found[r]));
            if (!open.length || (found[open[0]] && open[0] === routes.find(r => found[r]))) finish();
          });
        }
      });
    },
    handoffFailed,
    // Start the cooldown on the first relay frame, not on policy/display.
    relayVideo() {
      if (relayReady) return;
      relayReady = true;
      for (const via of routes) if (failedHandoffs.has(via)) scheduleRoute(via);
    },
    // upgrade: the relayed session can switch now, through promote.
    upgrade(next) {
      promote = next;
      if (!handoff) return;
      if (pending) {
        const channel = pending;
        pending = null;
        if (!channel.closed) {
          offer(channel);
          return;
        }
      }
      scheduleAll();
    },
    signal(msg) {
      if (!attempt || (handoff && msg.attempt !== attempt.id)) return;
      if (msg.t === 'candidate') { attempt.candidate?.(msg.candidate); return; }
      if (msg.t === 'answer') {
        const note = ignoredText(msg.ignored);
        if (note && note !== rtcNote) {
          rtcNote = note;
          if (state.rtc) set('rtc', state.rtc.state, state.rtc.reason);
        }
        attempt.answer?.(msg.sdp);
      } else attempt.reject?.(new Error('skip'));
    },
  };
}
