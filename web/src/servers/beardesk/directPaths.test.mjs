import assert from 'node:assert/strict';
import test from 'node:test';
import { connectWithin, localNetworkPermission } from './localNetwork.js';
import { directPaths, failureText, ignoredText, portsVary, selectedRelay } from './directPaths.js';

function status(state) {
  const permission = new EventTarget();
  permission.state = state;
  permission.set = value => {
    permission.state = value;
    permission.dispatchEvent(new Event('change'));
  };
  return permission;
}

function replace(t, key, value) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true });
  t.after(() => saved ? Object.defineProperty(globalThis, key, saved) : delete globalThis[key]);
}

test('the network deadline starts on grant, not when the browser opens a permission prompt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const permission = status('prompt');
  const signal = new AbortController().signal;
  let finish;
  const pending = connectWithin(() => new Promise(resolve => { finish = resolve; }), {
    signal, permission, timeout: 3300, promptTimeout: 90000,
  });
  await Promise.resolve();
  t.mock.timers.tick(21000);
  permission.set('granted');
  t.mock.timers.tick(3200);
  finish('connected');
  assert.equal(await pending, 'connected');
  const stalled = connectWithin(() => new Promise(() => {}), { signal, permission, timeout: 3300 });
  t.mock.timers.tick(3301);
  await assert.rejects(stalled, /timeout/);
});

test('denial and close cancel pending attempts; browsers without Permissions still have a deadline', async t => {
  replace(t, 'navigator', { permissions: { query: async () => { throw new TypeError(); } } });
  assert.equal(await localNetworkPermission(), null);
  for (const state of ['denied', 'cancel', 'timeout']) {
    const ctl = new AbortController();
    const permission = state === 'timeout' ? null : status('prompt');
    const wait = connectWithin(() => new Promise(() => {}), { permission, signal: ctl.signal, timeout: 10, promptTimeout: 4000 });
    if (state === 'denied') permission.set('denied');
    if (state === 'cancel') ctl.abort();
    await assert.rejects(wait, new RegExp(state));
  }
});

function fixture(t, permission, create, hello = {}, extra = {}) {
  replace(t, 'navigator', { permissions: { query: async () => permission } });
  replace(t, 'WebTransport', class {
    constructor(url) {
      this.url = url;
      this.closed = new Promise(resolve => { this.close = resolve; });
      this.ready = create(url);
    }
    async createBidirectionalStream() {
      let push;
      const readable = new ReadableStream({ start(controller) { push = b => controller.enqueue(b); } });
      const writable = new WritableStream({ write: push });
      return { readable, writable };
    }
  });
  const ctl = new AbortController();
  const pin = 'A'.repeat(43);
  const reports = [];
  const paths = directPaths({ handoff: true, lan: [{ url: 'first', pin }, { url: 'second', pin }], mesh: 'overlay', pin, ...hello }, {
    signal: ctl.signal, receive: assert.fail, lost: assert.fail, report: items => reports.push(items), ...extra,
  });
  t.after(() => ctl.abort());
  return { paths, ctl, reports };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('every route starts at once and the best one ready within the grace wins', async t => {
  const calls = [];
  const { paths, reports } = fixture(t, status('granted'), async url => {
    calls.push(url);
    if (url === 'first') throw new Error('unavailable');
    if (url === 'overlay') await sleep(5);
  });
  const first = await paths.start(500);
  assert.equal(first.via, 'lan');
  assert.deepEqual(calls.sort(), ['first', 'overlay', 'second']);
  assert.deepEqual(reports.at(-1).find(r => r.via === 'lan'), { via: 'lan', state: 'ok', reason: '' });
});

test('WebRTC the device declines because the session is on another direct route says so', async t => {
  replace(t, 'RTCPeerConnection', class {
    constructor() { this.iceGatheringState = 'complete'; this.localDescription = { sdp: 'v=0' }; }
    createDataChannel() { return { binaryType: 'arraybuffer' }; }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription() {}
    close() {}
  });
  const sent = [];
  const { paths, reports } = fixture(t, status('granted'), async () => {}, { mesh: undefined, rtc: true },
    { sock: { send: s => sent.push(JSON.parse(s)) } });
  assert.equal((await paths.start(500)).via, 'lan');
  await sleep(5);
  paths.signal({ t: 'skip', attempt: sent[0].attempt });
  await sleep(5);
  assert.deepEqual(reports.at(-1).find(r => r.via === 'rtc'), { via: 'rtc', state: 'failed', reason: '没有用上，已经有更快的直连' });
  assert.equal(failureText('rtc', new Error('skip')), '设备这次没有应答', 'with no other route up it is still that');
});

test('a failed WebRTC attempt says why: no answer, no public address on the device, or ports that vary here', async t => {
  const srflx = (ip, port) => `a=candidate:1 1 udp 1686052607 ${ip} ${port} typ srflx raddr 0.0.0.0 rport 0\r\n`;
  const varying = `v=0\r\n${srflx('192.0.2.10', 40001)}${srflx('192.0.2.10', 40002)}`;
  assert.equal(portsVary(varying), true);
  assert.equal(portsVary(`v=0\r\n${srflx('192.0.2.10', 40001)}${srflx('192.0.2.10', 40001)}`), false);
  assert.equal(portsVary(`v=0\r\n${srflx('192.0.2.10', 40001)}${srflx('192.0.2.11', 40002)}`), false);
  let peer;
  replace(t, 'RTCPeerConnection', class {
    constructor() { peer = this; this.iceGatheringState = 'complete'; this.localDescription = { sdp: varying }; }
    createDataChannel() { return { binaryType: 'arraybuffer' }; }
    async createOffer() { return { type: 'offer', sdp: varying }; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  });
  const sent = [];
  const { paths, reports } = fixture(t, status('granted'), async () => { throw new Error('Opening handshake failed.'); },
    { mesh: undefined, rtc: true }, { sock: { send: s => sent.push(JSON.parse(s)) } });
  const started = paths.start(500);
  await sleep(5);
  paths.signal({ t: 'answer', sdp: `v=0\r\n${srflx('198.51.100.20', 47123)}`, attempt: sent[0].attempt });
  peer.connectionState = 'failed';
  peer.onconnectionstatechange();
  assert.equal(await started, null);
  assert.equal(reports.at(-1).find(r => r.via === 'rtc').reason, '找不到能互通的网络路径，本机网络每连一个新地址就换一个端口，和对方的网络打不通');
  const rtc = { answered: true, remotePublic: true, varies: false };
  assert.equal(failureText('rtc', Object.assign(new Error('timeout'), { rtc: { ...rtc, answered: false } })), '超时没连通，设备的应答没有及时传回来');
  assert.equal(failureText('rtc', Object.assign(new Error('timeout'), { rtc: { ...rtc, remotePublic: false } })), '超时没连通，设备那边没有拿到公网地址');
  assert.equal(failureText('rtc', Object.assign(new Error('timeout'), { rtc })), '超时没连通');
});

test('past the grace the session starts relayed, and a route ready later is promoted once it can switch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let lanReady;
  const { paths, reports } = fixture(t, status('granted'), async url => {
    if (url === 'overlay') throw new Error('Opening handshake failed.');
    await new Promise(resolve => { lanReady = resolve; });
  });
  const start = paths.start(20);
  await flush();
  t.mock.timers.tick(20);
  assert.equal(await start, null);
  assert.equal(reports.at(-1).find(r => r.via === 'mesh').state, 'trying');
  t.mock.timers.tick(120);
  await flush();
  assert.deepEqual(reports.at(-1).find(r => r.via === 'mesh'), { via: 'mesh', state: 'failed', reason: '握手没成功，对方没回应或拒绝了连接' });
  lanReady();
  await flush();
  const promoted = new Promise(resolve => paths.upgrade(async channel => { resolve(channel); return true; }));
  assert.equal((await promoted).via, 'lan');
});

test('the relay does not prompt in the background, retries on grant and stops on disconnect', async t => {
  const permission = status('denied');
  const calls = [];
  const { paths, ctl, reports } = fixture(t, permission, async url => calls.push(url), { mesh: undefined });
  assert.equal(await paths.start(500), null);
  assert.equal(reports.at(-1)[0].reason, '浏览器没有允许访问本地网络');
  permission.set('prompt');
  const next = new Promise(resolve => paths.upgrade(async channel => { resolve(channel); return true; }));
  await sleep(50);
  assert.deepEqual(calls, []);
  permission.set('granted');
  assert.equal((await next).via, 'lan');
  ctl.abort();
  permission.set('granted');
  await sleep(300);
  assert.deepEqual(calls, ['first', 'second']);
});

test('failure reasons name what went wrong', () => {
  assert.equal(failureText('mesh', new Error('timeout')), '连接超时，设备没有回应');
  assert.equal(failureText('rtc', new Error('ice')), '找不到能互通的网络路径');
  assert.equal(failureText('lan', new Error('local network denied')), '浏览器没有允许访问本地网络');
});

test('addresses the controller left out of a WebRTC answer show on its row', async t => {
  replace(t, 'RTCPeerConnection', class {
    constructor() { this.iceGatheringState = 'complete'; this.localDescription = { sdp: 'v=0' }; }
    createDataChannel() { return { binaryType: 'arraybuffer' }; }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  });
  const sent = [];
  const reports = [];
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const p = directPaths({ handoff: true, rtc: true }, {
    sock: { send: s => sent.push(JSON.parse(s)) }, signal: ctl.signal, receive: assert.fail, lost: assert.fail,
    report: items => reports.push(items),
  });
  p.start(50);
  await sleep(5);
  const ignored = { local: ['203.0.113.50'], remote: ['203.0.113.60', 7] };
  p.signal({ t: 'answer', sdp: 'v=0', attempt: sent[0].attempt, ignored });
  const note = '已忽略经代理的 STUN 地址：本机 203.0.113.50，设备 203.0.113.60';
  assert.equal(ignoredText(ignored), note);
  assert.deepEqual(reports.at(-1).find(r => r.via === 'rtc'), { via: 'rtc', state: 'trying', reason: '', note });
  assert.equal(ignoredText({ local: [] }), '');
  assert.equal(ignoredText(undefined), '');
});

const flush = () => new Promise(resolve => setImmediate(resolve));

test('an isolated opening handshake failure can recover inside the original grace', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const { paths } = fixture(t, status('granted'), async () => {
    if (++calls === 1) throw new Error('Opening handshake failed.');
  }, { lan: [{ url: 'one', pin: 'A'.repeat(43) }], mesh: undefined });
  const start = paths.start(500);
  await flush();
  t.mock.timers.tick(200);
  await flush();
  assert.equal(calls, 2);
  assert.equal((await start)?.via, 'lan');
});

for (const problem of ['timeout', 'Opening handshake failed.']) {
  test(`a temporary LAN ${problem} while relaying recovers promptly, without a page or network change`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let available = false;
    const { paths } = fixture(t, status('granted'), async () => {
      if (available) return;
      if (problem === 'timeout') return new Promise(() => {});
      throw new Error(problem);
    }, { lan: [{ url: 'one', pin: 'A'.repeat(43) }], mesh: undefined });
    const start = paths.start(500);
    await flush();
    t.mock.timers.tick(200);
    await flush();
    t.mock.timers.tick(300);
    assert.equal(await start, null);
    const promoted = [];
    paths.upgrade(async ch => { promoted.push(ch.via); return true; });
    if (problem === 'timeout') {
      t.mock.timers.tick(4500);
      await flush();
    }
    available = true;
    t.mock.timers.tick(1500);
    await flush();
    assert.deepEqual(promoted, ['lan']);
    t.mock.timers.tick(120000);
    await flush();
    assert.deepEqual(promoted, ['lan']);
  });
}

test('a failed handoff keeps probing at a capped interval; online and visible wake it early', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const doc = new EventTarget(), win = new EventTarget();
  replace(t, 'document', doc);
  for (const name of ['addEventListener', 'removeEventListener']) replace(t, name, win[name].bind(win));
  let attempts = 0;
  const { paths, ctl } = fixture(t, status('granted'), async () => {
    attempts++;
    throw new Error('timeout');
  }, { lan: [{ url: 'one', pin: 'A'.repeat(43) }], mesh: undefined }, { failedHandoffs: new Map([['lan', 15000]]) });
  assert.equal(await paths.start(500), null);
  paths.upgrade(assert.fail);
  paths.relayVideo();
  const advance = async (ms, expected) => {
    t.mock.timers.tick(ms);
    await flush();
    assert.equal(attempts, expected);
  };
  for (const [i, delay] of [15000, 30000, 60000, 120000, 240000, 300000, 300000].entries()) {
    await advance(delay - 1, i);
    await advance(1, i + 1);
  }
  win.dispatchEvent(new Event('online'));
  await advance(250, 8);
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  await advance(600000, 8);
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  await advance(250, 9);
  ctl.abort();
  await advance(600000, 9);
});

test('a persistently unreachable private network stops after a bounded recovery window; hidden or closed pages stay quiet', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const doc = new EventTarget();
  replace(t, 'document', doc);
  const win = new EventTarget();
  for (const name of ['addEventListener', 'removeEventListener']) replace(t, name, win[name].bind(win));
  let lan = 0, mesh = 0;
  const { paths, ctl } = fixture(t, status('granted'), async url => {
    if (url === 'overlay') mesh++;
    else lan++;
    throw new Error('Opening handshake failed.');
  }, { lan: [{ url: 'one', pin: 'A'.repeat(43) }] });
  const start = paths.start(500);
  await flush();
  t.mock.timers.tick(200);
  await flush();
  t.mock.timers.tick(300);
  assert.equal(await start, null);
  paths.upgrade(assert.fail);
  for (let i = 0; i < 120; i++) { t.mock.timers.tick(1000); await flush(); }
  assert.ok(lan >= 3 && lan <= 7 && mesh === lan);
  const done = lan;
  t.mock.timers.tick(120000);
  await flush();
  assert.deepEqual([lan, mesh], [done, done]);
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  win.dispatchEvent(new Event('online'));
  t.mock.timers.tick(61000);
  await flush();
  assert.deepEqual([lan, mesh], [done, done]);
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  win.dispatchEvent(new Event('online'));
  t.mock.timers.tick(300);
  await flush();
  assert.deepEqual([lan, mesh], [done + 1, done + 1]);
  ctl.abort();
  win.dispatchEvent(new Event('online'));
  t.mock.timers.tick(65000);
  await flush();
  assert.deepEqual([lan, mesh], [done + 1, done + 1]);
});

for (const withRelay of [false, true]) {
  test(`a failed exchange with varying ports retries only with a relay (relay=${withRelay})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const sdp = [1, 2].map(p => `a=candidate:1 1 udp 123 198.51.100.1 ${p} typ srflx\r\n`).join('');
    let peer, offers = 0;
    replace(t, 'RTCPeerConnection', class {
      constructor() { peer = this; this.iceGatheringState = 'complete'; this.localDescription = { sdp }; }
      createDataChannel() { return {}; }
      async createOffer() { return { type: 'offer', sdp }; }
      async setLocalDescription() {}
      async setRemoteDescription() {}
      close() {}
    });
    const ctl = new AbortController();
    t.after(() => ctl.abort());
    const turn = withRelay ? [{ urls: 'turn:example.org:3478', username: 'user', credential: 'temp' }] : [];
    const paths = directPaths({ handoff: true, rtc: true, turn }, {
      sock: { send() { offers++; } }, signal: ctl.signal, receive: assert.fail, lost: assert.fail,
    });
    const start = paths.start(500);
    await flush();
    paths.signal({ t: 'answer', sdp, attempt: 1 });
    peer.connectionState = 'failed';
    peer.onconnectionstatechange();
    assert.equal(await start, null);
    paths.upgrade(assert.fail);
    t.mock.timers.tick(61000);
    await flush();
    assert.equal(offers, withRelay ? 2 : 1);
  });
}

test('the selected ICE pair, not an unused relay candidate, identifies the transit node', () => {
  const turn = [{ urls: 'turn:one:51999', name: 'One', address: '100.100.0.1' }, { urls: 'turn:two:51999', name: 'Two', address: '100.100.0.2' }];
  const stats = new Map([
    ['t', { type: 'transport', selectedCandidatePairId: 'used' }],
    ['old', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'relay' }],
    ['used', { type: 'candidate-pair', localCandidateId: 'a', remoteCandidateId: 'b' }],
    ['relay', { candidateType: 'relay', url: 'turn:one:51999?transport=udp' }],
    ['a', { candidateType: 'host' }], ['b', { candidateType: 'srflx' }],
  ]);
  assert.equal(selectedRelay(stats, turn), '');
  stats.set('b', { candidateType: 'relay', address: '100.100.0.2' });
  assert.equal(selectedRelay(stats, turn), 'Two');
  stats.get('used').localCandidateId = 'relay';
  assert.equal(selectedRelay(stats, turn), 'One');
});

test('a change in bandwidth alone does not restart failed LAN handshakes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const connection = Object.assign(new EventTarget(), { type: 'wifi' });
  let calls = 0;
  replace(t, 'navigator', { connection });
  replace(t, 'WebTransport', class {
    constructor() {
      calls++;
      this.ready = Promise.reject(new Error('Opening handshake failed.'));
      this.closed = new Promise(() => {});
    }
    close() {}
  });
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const paths = directPaths({ handoff: true, lan: [{ url: 'one', pin: 'A'.repeat(43) }] }, {
    signal: ctl.signal, receive: assert.fail, lost: assert.fail,
  });
  const begin = paths.start(500);
  await flush();
  t.mock.timers.tick(200);
  await flush();
  t.mock.timers.tick(300);
  assert.equal(await begin, null);
  paths.upgrade(assert.fail);
  const before = calls;
  connection.dispatchEvent(new Event('change'));
  t.mock.timers.tick(300);
  await flush();
  assert.equal(calls, before);
  connection.type = 'cellular';
  connection.dispatchEvent(new Event('change'));
  t.mock.timers.tick(300);
  await flush();
  assert.equal(calls, before + 1);
});

test('Chrome keeps the TURN URL and protocol when gateway SNAT makes the selected candidate peer-reflexive', () => {
  const turn = [{ urls: 'turn:one:51999', name: 'One' }, { urls: 'turn:two:51999', name: 'Two' }];
  const stats = new Map([
    ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
    ['p', { type: 'candidate-pair', localCandidateId: 'a', remoteCandidateId: 'b' }],
    ['a', { type: 'local-candidate', candidateType: 'prflx', address: '', ip: '', relayProtocol: 'udp', url: 'turn:two:51999?transport=udp' }],
    ['b', { type: 'remote-candidate', candidateType: 'host', address: '10.22.1.42' }],
  ]);
  assert.equal(selectedRelay(stats, turn), 'Two');
  delete stats.get('a').relayProtocol;
  assert.equal(selectedRelay(stats, turn), 'Two');
  stats.set('a', { candidateType: 'prflx' });
  stats.set('b', { candidateType: 'prflx', relayProtocol: 'udp' });
  assert.equal(selectedRelay(stats, turn), '组网节点');
  stats.set('b', { candidateType: 'srflx', url: 'stun:one:51999' });
  assert.equal(selectedRelay(stats, turn), '');
  stats.delete('b');
  assert.equal(selectedRelay(stats, turn), undefined);
});

test('missing ICE stats at data-channel open are not a direct route, and are read again without another offer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0, offers = 0;
  replace(t, 'RTCPeerConnection', class {
    constructor() { this.iceGatheringState = 'complete'; this.localDescription = { sdp: 'v=0' }; }
    createDataChannel() { const ch = {}; queueMicrotask(() => ch.onopen()); return ch; }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription() {}
    async getStats() {
      if (++reads === 1) return new Map();
      return new Map([
        ['p', { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'a', remoteCandidateId: 'b' }],
        ['a', { candidateType: 'host' }], ['b', { candidateType: 'relay', address: '100.96.0.9' }],
      ]);
    }
    close() {}
  });
  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const reports = [];
  const paths = directPaths({ rtc: true, turn: [{ urls: 'turn:one:51999', name: 'One', address: '100.96.0.9' }] }, {
    sock: { send() { offers++; } }, signal: ctl.signal, receive: assert.fail, lost: assert.fail, report: rows => reports.push(rows[0]),
  });
  assert.equal((await paths.start(500)).via, 'rtc');
  assert.equal(reports.at(-1).identifying, true);
  t.mock.timers.tick(500);
  await flush();
  assert.equal(reports.at(-1).relay, 'One');
  t.mock.timers.tick(60000);
  await flush();
  assert.deepEqual([offers, reads], [1, 2]);
});

test('a late TURN candidate is sent and a slow answer still leaves time for connectivity checks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let peer, ch, offers = 0;
  replace(t, 'RTCPeerConnection', class {
    constructor() { peer = this; this.iceGatheringState = 'gathering'; this.localDescription = { sdp: 'v=0' }; }
    createDataChannel() { ch = { send: b => queueMicrotask(() => ch.onmessage({ data: b })) }; return ch; }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  });
  const { paths, reports } = fixture(t, status('granted'), assert.fail,
    { lan: [], mesh: undefined, rtc: true, turn: [{ urls: 'turn:one:51999' }] }, { sock: { send() { offers++; } } });
  const start = paths.start(500);
  await flush();
  t.mock.timers.tick(500);
  assert.equal(await start, null);
  const promoted = [];
  paths.upgrade(async c => { promoted.push(c.via); return true; });
  t.mock.timers.tick(1200);
  await flush();
  assert.equal(offers, 0, 'do not cut gathering off before the first TURN allocation');
  peer.localDescription.sdp += '\r\na=candidate:1 1 udp 123 100.96.0.14 2222 typ relay\r\n';
  peer.iceGatheringState = 'complete';
  peer.onicegatheringstatechange();
  await flush();
  assert.equal(offers, 1);
  t.mock.timers.tick(7800);
  paths.signal({ t: 'answer', sdp: 'v=0', attempt: 1 });
  await flush();
  t.mock.timers.tick(3000);
  await flush();
  assert.equal(reports.at(-1)[0].state, 'trying');
  ch.onopen();
  await flush();
  assert.deepEqual(promoted, ['rtc']);
});

test('an answered TURN exchange distinguishes a missing local allocation and backs off between retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const offers = [];
  replace(t, 'RTCPeerConnection', class {
    constructor() { this.iceGatheringState = 'complete'; this.localDescription = { sdp: 'v=0' }; }
    createDataChannel() { return {}; }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  });
  const { paths, reports } = fixture(t, status('granted'), assert.fail,
    { lan: [], mesh: undefined, rtc: true, turn: [{ urls: 'turn:one:51999' }] }, { sock: { send: s => offers.push(JSON.parse(s).attempt) } });
  const start = paths.start(500);
  await flush();
  t.mock.timers.tick(500);
  assert.equal(await start, null);
  paths.upgrade(assert.fail);
  paths.signal({ t: 'answer', sdp: 'v=0', attempt: 1 });
  await flush();
  t.mock.timers.tick(12000);
  await flush();
  assert.match(reports.at(-1)[0].reason, /本机没有拿到中转地址/);
  t.mock.timers.tick(6000);
  await flush();
  assert.deepEqual(offers, [1, 2]);
  paths.signal({ t: 'answer', sdp: 'v=0', attempt: 2 });
  t.mock.timers.tick(15000);
  await flush();
  t.mock.timers.tick(3499);
  await flush();
  assert.equal(offers.length, 2);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(offers, [1, 2, 3]);
});

test('trickle sends the offer without waiting, queues early candidates and keeps media fragments separate', async t => {
  const channels = {}, sent = [], seen = [], received = [];
  let pc;
  replace(t, 'RTCPeerConnection', class {
    constructor() { pc = this; this.iceGatheringState = 'gathering'; }
    createDataChannel(label) {
      return channels[label] = { send: data => queueMicrotask(() => channels[label].onmessage({ data })) };
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription(o) { this.localDescription = o; this.onicecandidate?.({ candidate: { candidate: 'candidate:early' } }); }
    async setRemoteDescription() { seen.push('answer'); }
    async addIceCandidate({ candidate }) { seen.push(candidate); }
    close() {}
  });
  const { paths } = fixture(t, status('granted'), assert.fail,
    { lan: [], mesh: undefined, rtc: true, split: true, trickle: true },
    { sock: { send: s => sent.push(JSON.parse(s)) }, receive: (b, media) => received.push([[...b], media]) });
  const start = paths.start(500);
  await flush();
  assert.deepEqual(sent.map(m => m.t), ['offer', 'candidate']);
  assert.ok(sent[0].split && sent[0].trickle);
  pc.onicecandidate({ candidate: null });
  assert.equal(sent.at(-1).candidate, '');
  paths.signal({ t: 'candidate', attempt: 2, candidate: 'stale' });
  paths.signal({ t: 'candidate', attempt: 1, candidate: 'right' });
  paths.signal({ t: 'answer', attempt: 1, sdp: 'v=0' });
  await flush();
  assert.deepEqual(seen, ['answer', 'right']);
  channels.media.onopen();
  channels.desk.onopen();
  const chosen = await start;
  chosen.activate();
  channels.media.onmessage({ data: Uint8Array.of(0, 1) });
  channels.desk.onmessage({ data: Uint8Array.of(1, 2) });
  channels.media.onmessage({ data: Uint8Array.of(1, 3) });
  assert.deepEqual(received, [[[2], false], [[1, 3], true]]);
});

test('a dropped RTC route tries again one second into relay, with no duplicate exchange', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const offers = [];
  replace(t, 'RTCPeerConnection', class {
    constructor() { this.iceGatheringState = 'complete'; this.localDescription = { sdp: 'v=0' }; }
    createDataChannel() { return {}; }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription() {}
    close() {}
  });
  const { paths, ctl } = fixture(t, status('granted'), assert.fail, { lan: [], mesh: undefined, rtc: true },
    { sock: { send: s => offers.push(JSON.parse(s).attempt) } });
  assert.equal(await paths.start(500, new Set(['rtc'])), null);
  paths.upgrade(assert.fail);
  const advance = async (ms, expected) => {
    t.mock.timers.tick(ms);
    await flush();
    assert.deepEqual(offers, expected);
  };
  await advance(999, []);
  await advance(1, [1]);
  paths.signal({ t: 'skip', attempt: 1 });
  await flush();
  await advance(5199, [1]);
  await advance(1, [1, 2]);
  ctl.abort();
  await advance(60000, [1, 2]);
});
