import test from 'node:test';
import assert from 'node:assert/strict';
import { connectNative, nativeDesktopWsUrl } from './link.js';
import { createFrameCadence, extractTiming, inspectAccessUnit } from './media.js';

const enc = new TextEncoder();

async function makePeerCrypto(ticket, nonce, direction) {
  const key = await crypto.subtle.importKey('raw', enc.encode(ticket), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bits = await crypto.subtle.sign('HMAC', key, enc.encode(`BearDesk/1/${direction}/${nonce}`));
  const encrypt = direction === 'out'; // server encrypts 'out', decrypts 'in'
  const aes = await crypto.subtle.importKey('raw', bits, 'AES-GCM', false, [encrypt ? 'encrypt' : 'decrypt']);
  let seq = 0n;
  return async data => {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, ++seq);
    if (!encrypt) {
      return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aes, data.subarray(12)));
    }
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, data);
    const out = new Uint8Array(12 + ct.byteLength);
    out.set(iv);
    out.set(new Uint8Array(ct), 12);
    return out;
  };
}

function fakeSocketFactory() {
  const created = [];
  const createSocket = url => {
    const sock = {
      url,
      readyState: 1,
      binaryType: '',
      sent: [],
      closed: false,
      send(data) { this.sent.push(data); },
      close() { this.closed = true; this.readyState = 3; },
      fireOpen() { this.onopen?.(); },
      fireMessage(data) { this.onmessage?.({ data }); },
    };
    created.push(sock);
    return sock;
  };
  return { created, createSocket };
}

test('nativeDesktopWsUrl uses same-origin encoded path', () => {
  assert.equal(
    nativeDesktopWsUrl('srv/1 a', { protocol: 'https:', host: 'ob.example:8443' }),
    'wss://ob.example:8443/api/servers/srv%2F1%20a/desktop/native',
  );
  assert.equal(
    nativeDesktopWsUrl('srv-2', { protocol: 'http:', host: '127.0.0.1:8080' }),
    'ws://127.0.0.1:8080/api/servers/srv-2/desktop/native',
  );
});

test('connectNative sends {t:open, control:true}, uses ephemeral hello ticket, and forwards sas/sessionAction/sessions', async () => {
  const { created, createSocket } = fakeSocketFactory();
  const states = [];
  const messages = [];
  const ticket = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_';
  const nonce = 'nonce-test-01';

  const handle = connectNative({
    serverId: 'srv-1',
    control: true,
    rtc: false,
    createSocket,
    onState: s => states.push(s),
    onMessage: m => messages.push(m),
  });

  await Promise.resolve();
  assert.equal(created.length, 1);
  const sock = created[0];
  sock.fireOpen();
  assert.deepEqual(JSON.parse(sock.sent[0]), { t: 'open', control: true });

  const serverSeal = await makePeerCrypto(ticket, nonce, 'out');
  const serverOpen = await makePeerCrypto(ticket, nonce, 'in');

  sock.fireMessage(JSON.stringify({ t: 'hello', ticket, nonce, rtc: false }));
  // Wait for async WebCrypto negotiate + 'start' frame
  await new Promise(r => setTimeout(r, 30));
  assert.equal(sock.sent.length, 2);
  const startPlain = new TextDecoder().decode(await serverOpen(sock.sent[1]));
  assert.equal(startPlain, 'start');

  // Server sends policy packet (kind=3 + JSON)
  const policyBytes = enc.encode(JSON.stringify({ t: 'policy', name: 'Work PC', platform: 'windows', control: true }));
  const pkt = new Uint8Array(1 + policyBytes.length);
  pkt[0] = 3;
  pkt.set(policyBytes, 1);
  sock.fireMessage((await serverSeal(pkt)).buffer);
  await new Promise(r => setTimeout(r, 20));

  assert.equal(states.at(-1).state, 'open');
  assert.equal(messages.at(-1).t, 'policy');

  // SAS & sessionAction outbound commands must be forwarded over the encrypted link
  const countBefore = sock.sent.length;
  handle.send({ t: 'sas' });
  handle.send({ t: 'sessionAction', action: 'attach', sessionId: 1 });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(sock.sent.length, countBefore + 2);
  const dec1 = JSON.parse(new TextDecoder().decode(await serverOpen(sock.sent[countBefore])));
  const dec2 = JSON.parse(new TextDecoder().decode(await serverOpen(sock.sent[countBefore + 1])));
  assert.deepEqual(dec1, { t: 'sas' });
  assert.deepEqual(dec2, { t: 'sessionAction', action: 'attach', sessionId: 1 });

  // Inbound sessions list must be delivered to the UI
  const sessionsBytes = enc.encode(JSON.stringify({ t: 'sessions', consoleId: 3, currentId: 3, items: [{ id: 1, user: 'zy' }] }));
  const spkt = new Uint8Array(1 + sessionsBytes.length);
  spkt[0] = 3;
  spkt.set(sessionsBytes, 1);
  sock.fireMessage((await serverSeal(spkt)).buffer);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(messages.some(m => m.t === 'sessions' && m.items?.[0]?.user === 'zy'), true);

  handle.close();
  assert.equal(sock.closed, true);
});

test('connectNative stops immediately on server {t:error, message, code} without silent retry', async () => {
  const { created, createSocket } = fakeSocketFactory();
  const states = [];
  const handle = connectNative({
    serverId: 'srv-win',
    control: true,
    createSocket,
    onState: s => states.push(s),
  });
  await Promise.resolve();
  const sock = created[0];
  sock.fireOpen();
  sock.fireMessage(JSON.stringify({ t: 'error', message: '目标桌面尚未就绪', code: 'not_ready' }));

  const last = states.at(-1);
  assert.equal(last.state, 'error');
  assert.equal(last.detail, '目标桌面尚未就绪');
  assert.equal(last.code, 'not_ready');
  assert.equal(sock.closed, true);

  await new Promise(r => setTimeout(r, 30));
  assert.equal(created.length, 1, 'must not auto-retry after explicit server error');
  handle.close();
});

test('a session the controller reports ended reconnects instead of stopping, while a takeover stops it', async () => {
  const { created, createSocket } = fakeSocketFactory();
  const states = [];
  const ticket = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_';
  const nonce = 'nonce-test-02';
  const handle = connectNative({ serverId: 'srv-1', rtc: false, createSocket, onState: s => states.push(s) });
  await Promise.resolve();
  created[0].fireOpen();
  created[0].fireMessage(JSON.stringify({ t: 'hello', ticket, nonce, rtc: false }));
  await new Promise(r => setTimeout(r, 30));
  created[0].fireMessage(JSON.stringify({ t: 'error', code: 'ended', message: '远程桌面会话已结束或设备已离线。' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(created[0].closed, true);
  assert.equal(states.at(-1).state, 'connecting');
  await new Promise(r => setTimeout(r, 1100));
  assert.equal(created.length, 2, 'a new session is opened');

  const sock = created[1];
  sock.fireOpen();
  sock.fireMessage(JSON.stringify({ t: 'hello', ticket, nonce, rtc: false }));
  await new Promise(r => setTimeout(r, 30));
  const serverSeal = await makePeerCrypto(ticket, nonce, 'out');
  const replaced = enc.encode(JSON.stringify({ t: 'error', code: 'replaced', message: '已在别的窗口打开了这台设备的远程桌面，这里的连接已断开。' }));
  const pkt = new Uint8Array(1 + replaced.length);
  pkt[0] = 3;
  pkt.set(replaced, 1);
  sock.fireMessage((await serverSeal(pkt)).buffer);
  sock.fireMessage(JSON.stringify({ t: 'error', code: 'ended' }));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(states.at(-1).state, 'error');
  assert.equal(states.at(-1).code, 'replaced');
  await new Promise(r => setTimeout(r, 1100));
  assert.equal(created.length, 2, 'no reconnect after a takeover');
  handle.close();
});

test('createFrameCadence deduplicates multiple paints within a single display refresh cycle', () => {
  const callbacks = [];
  const cadence = createFrameCadence({
    raf: fn => { callbacks.push(fn); return callbacks.length; },
    cancelRaf: () => {},
  });
  cadence.start();
  // 4 writes inside refresh epoch 1 -> only 1 presented frame, 3 overwritten
  cadence.markPresented(1);
  cadence.markPresented(1);
  cadence.markPresented(1);
  cadence.markPresented(1);
  // Advance display refresh cycle
  callbacks.shift()();
  cadence.markPresented(1);
  callbacks.shift()();
  cadence.markPresented(1);

  const sample = cadence.sample(1);
  assert.equal(sample.fps, 3);
  assert.equal(sample.rawFps, 6);
  assert.equal(sample.overwritten, 3);
  cadence.reset();
});

test('inspectAccessUnit and extractTiming parse H.264 IDR + BearDeskTiming01 SEI', () => {
  const payload = enc.encode('BearDeskTiming01' + JSON.stringify({ id: 7, cap: 120, conv: 0, enc: 4100 }));
  const sei = new Uint8Array([0, 0, 0, 1, 0x06, 5, payload.length, ...payload, 0x80]);
  const sps = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f]);
  const pps = new Uint8Array([0, 0, 0, 1, 0x68, 0xce, 0x38, 0x80]);
  const idr = new Uint8Array([0, 0, 0, 1, 0x65, 0x88]);
  const au = new Uint8Array([...sei, ...sps, ...pps, ...idr]);

  assert.equal(inspectAccessUnit(au), 'avc1.42e01f');
  assert.deepEqual(extractTiming(au), { id: 7, cap: 120, conv: 0, enc: 4100 });
});

test('waiting state tolerates brief session startup without duplicating open, then fails cleanly on timeout', async t => {
  const {created, createSocket} = fakeSocketFactory();
  const states = [];
  let clock = 0, beat;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(globalThis, 'setInterval', fn => { beat = fn; return undefined; });
  const link = connectNative({serverId: 'device', createSocket, onState: s => states.push(s)});
  t.after(() => link.close());
  await Promise.resolve();
  const [socket] = created;
  socket.fireOpen();
  socket.fireMessage(JSON.stringify({t: 'waiting'}));
  clock = 10000;
  beat();
  assert.equal(socket.closed, false);
  assert.match(states.at(-1).detail, /正在启动远程桌面会话/);
  assert.equal(socket.sent.filter(p => JSON.parse(p).t === 'open').length, 1);
  clock = 25000;
  beat();
  assert.equal(states.at(-1).state, 'error');
  assert.equal(socket.closed, true);
});

const realTimeout = setTimeout;
async function waitForPacket(ready) {
  for (let i = 0; i < 200 && !ready(); i++) await new Promise(resolve => realTimeout(resolve, 5));
  assert.ok(ready(), 'packet was not processed');
}

test('relay acknowledges consumed video bytes, including display tags but not audio or status', async t => {
  const {created, createSocket} = fakeSocketFactory();
  const link = connectNative({serverId:'desk', rtc:false, createSocket});
  t.after(() => link.close());
  await Promise.resolve();
  const [sock] = created;
  const ticket = 'A'.repeat(43), nonce = 'relay-progress';
  const seal = await makePeerCrypto(ticket, nonce, 'out');
  const open = await makePeerCrypto(ticket, nonce, 'in');
  sock.fireOpen();
  sock.fireMessage(JSON.stringify({t:'hello', ticket, nonce}));
  const wait = n => waitForPacket(() => sock.sent.length >= n);
  await wait(2);
  await open(sock.sent[1]);
  for (const bytes of [[3,...enc.encode('{"t":"policy","relayAck":true}')], [1,9,8], [3,...enc.encode('{"t":"stats"}')], [6,0,0,0,1,4,5]]) {
    sock.fireMessage((await seal(Uint8Array.from(bytes))).buffer);
  }
  await wait(5);
  for (const [i,received] of [0,3,10].entries()) {
    const data = JSON.parse(new TextDecoder().decode(await open(sock.sent[i+2])));
    assert.deepEqual(data, {t:'relayAck', received});
  }
});

test('reconnect waits through an offline device and stops on revocation', async t => {
  const { created, createSocket } = fakeSocketFactory();
  const states = [];
  const link = connectNative({ serverId: 'test', rtc: false, createSocket, onState: s => states.push(s) });
  t.after(() => link.close());
  await Promise.resolve();
  created[0].fireOpen();
  const ticket = 'B'.repeat(43), nonce = 'back';
  created[0].fireMessage(JSON.stringify({ t: 'hello', ticket, nonce }));
  const seal = await makePeerCrypto(ticket, nonce, 'out');
  await waitForPacket(() => created[0].sent.length >= 2);
  created[0].fireMessage((await seal(Uint8Array.from([3, ...enc.encode('{"t":"policy"}')]))).buffer);
  await waitForPacket(() => states.at(-1).state === 'open');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [code, delay] of [['ended', 400], ['not_ready', 800], ['recovering', 1600], ['recovering', 2000]]) {
    const count = created.length;
    created.at(-1).fireMessage(JSON.stringify({ t: 'error', code }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(states.at(-1).state, 'connecting');
    if (code !== 'ended') assert.match(states.at(-1).detail, /等待设备恢复/);
    t.mock.timers.tick(delay - 1);
    assert.equal(created.length, count);
    t.mock.timers.tick(1);
    assert.equal(created.length, count + 1);
    created.at(-1).fireOpen();
  }
  created.at(-1).fireMessage(JSON.stringify({ t: 'error', code: 'expired' }));
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(90000);
  assert.equal(created.length, 5);
  assert.equal(states.at(-1).code, 'expired');
});

test('startup recovery is bounded and a manual close cancels scheduled attempts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const cancel of [false, true]) {
    const { created, createSocket } = fakeSocketFactory();
    const states = [];
    const link = connectNative({ serverId: 'test', rtc: false, createSocket, onState: s => states.push(s) });
    await Promise.resolve();
    for (let i = 0; i < 24; i++) {
      const sock = created.at(-1);
      sock.fireOpen();
      sock.fireMessage(JSON.stringify({ t: 'error', code: 'recovering' }));
      if (cancel) link.close();
      t.mock.timers.tick(2000);
      if (created.at(-1) === sock) break;
    }
    assert.equal(created.length, cancel ? 1 : 18);
    if (!cancel) assert.equal(states.at(-1).state, 'error');
    link.close();
  }
});

async function slowRelay(t) {
  const {created, createSocket} = fakeSocketFactory();
  const states = [], frames = [];
  const ticket = 'A'.repeat(43), nonce = 'handoff';
  let ready, directPacket, attempts = 0, displays = 0;
  const oldTransport = globalThis.WebTransport;
  t.after(() => { if (oldTransport) globalThis.WebTransport = oldTransport; else delete globalThis.WebTransport; });
  globalThis.WebTransport = class {
    constructor() {
      attempts++;
      this.closed = new Promise(resolve => { this.close = resolve; });
      this.ready = new Promise(resolve => { ready = resolve; });
    }
    createBidirectionalStream() {
      let echo;
      const readable = new ReadableStream({start(c) { echo = directPacket = b => c.enqueue(b); }});
      const writable = new WritableStream({write(b) { echo?.(b); echo = null; }});
      return {readable, writable};
    }
  };
  t.mock.timers.enable({apis:['setTimeout', 'setInterval', 'Date']});
  const link = connectNative({serverId:'desk', rtc:false, createSocket, onState:s => states.push(s), onPacket:(k,b) => frames.push(b.length),
    onMessage:m => { if (m.t === 'display') displays++; }});
  t.after(() => link.close());
  await Promise.resolve();
  const hello = JSON.stringify({t:'hello', handoff:true, ticket, nonce, lan:[{url:'fake', pin:'A'.repeat(43)}]});
  async function connect() {
    const sock = created.at(-1), expected = attempts || 1;
    sock.fireOpen(); sock.fireMessage(hello);
    const seal = await makePeerCrypto(ticket, nonce, 'out');
    const open = await makePeerCrypto(ticket, nonce, 'in');
    const host = async obj => sock.fireMessage((await seal(Uint8Array.of(3,...enc.encode(JSON.stringify(obj))))).buffer);
    if (sock === created[0]) {
      await waitForPacket(() => ready);
      t.mock.timers.tick(500);
    }
    await waitForPacket(() => sock.sent.length >= 2 || attempts > expected);
    assert.equal(attempts, expected, 'do not redial during reconnect');
    await open(sock.sent[1]);
    async function display() {
      const prior = displays;
      await host({t:'display'});
      await waitForPacket(() => displays > prior);
    }
    await host({t:'policy'});
    await display();
    assert.equal(states.at(-1).route, 'relay');
    async function video(packet = Uint8Array.of(1,9)) {
      const count = frames.length;
      const data = await seal(packet);
      if (states.at(-1).route === 'lan') {
        const frame = new Uint8Array(4 + data.length);
        new DataView(frame.buffer).setUint32(0, data.length);
        frame.set(data, 4);
        directPacket(frame);
      } else sock.fireMessage(data.buffer);
      await waitForPacket(() => frames.length > count);
    }
    async function switchRequest() {
      ready();
      for (let i = 2; ; i++) {
        await waitForPacket(() => sock.sent.length > i);
        const msg = JSON.parse(new TextDecoder().decode(await open(sock.sent[i])));
        if (msg.t === 'ping') continue;
        assert.equal(msg.t, 'switch');
        return msg;
      }
    }
    return {sock, host, display, video, switchRequest};
  }
  const first = await connect();
  const change = await first.switchRequest();
  const reconnect = async () => {
    const sock = created.at(-1);
    t.mock.timers.tick(5500);
    assert.ok(sock.closed);
    t.mock.timers.tick(400);
    assert.notEqual(created.at(-1), sock, 'video resets the reconnect budget');
    return connect();
  };
  return {first, change, reconnect, created, states, frames, attempts: () => attempts};
}

test('slow relay handoff: drain the last frame', async t => {
  const {first, change, states, frames} = await slowRelay(t);
  t.mock.timers.tick(3200);
  assert.equal(first.sock.closed, false);
  const last = new Uint8Array(300005); last.set([6,0,0,0,1,0,0,1,0x65]);
  await first.video(last);
  await first.host({t:'switchReady',code:change.code});
  await waitForPacket(() => states.at(-1).route === 'lan');
  assert.deepEqual(frames, [300000]);
});

test('slow relay handoff: back off the failed path without resetting on display metadata', async t => {
  const {reconnect, created, attempts} = await slowRelay(t);
  const second = await reconnect();
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(4000);
    await second.display();
  }
  assert.equal(attempts(), 1, 'display alone must not arm another handoff');
  second.sock.fireMessage(JSON.stringify({t:'error',code:'recovering'}));
  t.mock.timers.tick(799);
  assert.equal(created.length, 2, 'metadata alone must not reset the retry budget');
  t.mock.timers.tick(1);
  assert.equal(created.length, 3);
});

test('slow relay handoff: switchReady without direct video still backs off on loss', async t => {
  const {first, change, states, reconnect, attempts} = await slowRelay(t);
  await first.host({t:'switchReady',code:change.code});
  await waitForPacket(() => states.at(-1).route === 'lan');
  const relay = await reconnect();
  await relay.video();
  t.mock.timers.tick(4000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts(), 1);
});

test('slow relay handoff: keep showing video, back off across failures, then upgrade without a wake', async t => {
  const {reconnect, states, attempts} = await slowRelay(t);
  let relay, change;
  for (const delay of [15000, 30000, 60000]) {
    relay = await reconnect();
    const before = attempts();
    // Maintain real in-band video and the normal heartbeat throughout the cooldown.
    for (let left = delay - 1; left > 0; left -= 4000) {
      await relay.video();
      t.mock.timers.tick(Math.min(left, 4000));
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(relay.sock.closed, false);
    assert.equal(attempts(), before, 'a bad handoff must not immediately interrupt the restored relay');
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts(), before + 1, 'a healthy relay must retry automatically');
    change = await relay.switchRequest();
  }
  await relay.host({t:'switchReady',code:change.code});
  await waitForPacket(() => states.at(-1).route === 'lan');
  await relay.video();
  // Once video has arrived over LAN, a later drop gets normal LAN retries.
  const before = attempts();
  const next = await reconnect();
  await next.video();
  t.mock.timers.tick(500);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts(), before + 1);
});
