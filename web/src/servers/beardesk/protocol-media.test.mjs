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
