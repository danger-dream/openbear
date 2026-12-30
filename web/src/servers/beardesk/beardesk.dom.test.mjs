import '../../domTestEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { h, nextTick, ref } from 'vue';
import 'element-plus';
import { registerVueLoader } from '../../testing/vueLoader.mjs';

registerVueLoader({
  stubs: {
    '../views/consoleView/contextEditor/CodeEditor.vue': new URL('../testing/fileEditorFake.mjs', import.meta.url).href,
  },
});

const { mountApp } = await import('../../testing/mountApp.mjs');
const { waitUntil } = await import('../../testing/domPage.mjs');
const { Api } = await import('../../api.js');
const { pageSession, endPageSession } = await import('../../sessionBoundary.js');
const BearDesk = (await import('./BearDesk.vue')).default;
const DeskFiles = (await import('./DeskFiles.vue')).default;

const enc = new TextEncoder();
const dec = new TextDecoder();

async function makePeerCrypto(ticket, nonce, direction) {
  const key = await crypto.subtle.importKey('raw', enc.encode(ticket), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bits = await crypto.subtle.sign('HMAC', key, enc.encode(`BearDesk/1/${direction}/${nonce}`));
  const encrypt = direction === 'out';
  const aes = await crypto.subtle.importKey('raw', bits, 'AES-GCM', false, [encrypt ? 'encrypt' : 'decrypt']);
  let seq = 0n;
  return async data => {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, ++seq);
    if (!encrypt) return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aes, data.subarray(12)));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, data);
    const out = new Uint8Array(12 + ct.byteLength);
    out.set(iv);
    out.set(new Uint8Array(ct), 12);
    return out;
  };
}

function installWebCodecsMock(t) {
  t.mock.method(window.HTMLCanvasElement.prototype, 'getContext', kind => kind === '2d' ? { drawImage() {} } : null);
  const decoders = [];
  class FakeEncodedVideoChunk {
    constructor(init) { Object.assign(this, init); }
  }
  class FakeVideoDecoder {
    constructor({ output, error }) {
      this._output = output;
      this._error = error;
      this.state = 'unconfigured';
      this.decodeQueueSize = 0;
      decoders.push(this);
    }
    configure() { this.state = 'configured'; }
    decode(chunk) {
      queueMicrotask(() => {
        if (this.state === 'closed') return;
        this._output({
          displayWidth: 1280,
          displayHeight: 720,
          timestamp: chunk.timestamp,
          close() {},
        });
      });
    }
    close() { this.state = 'closed'; }
  }
  const prevSecure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
  const prevDec = window.VideoDecoder;
  const prevChunk = window.EncodedVideoChunk;
  window.VideoDecoder = globalThis.VideoDecoder = FakeVideoDecoder;
  window.EncodedVideoChunk = globalThis.EncodedVideoChunk = FakeEncodedVideoChunk;
  t.after(() => {
    if (prevSecure) Object.defineProperty(window, 'isSecureContext', prevSecure);
    window.VideoDecoder = globalThis.VideoDecoder = prevDec;
    window.EncodedVideoChunk = globalThis.EncodedVideoChunk = prevChunk;
  });
  return decoders;
}

function installFakeNativeWS(t) {
  const sockets = [];
  const OrigWS = window.WebSocket;
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.binaryType = '';
      this.sent = [];
      this.closed = false;
      this._listeners = new Map();
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    addEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      list.push(fn);
      this._listeners.set(type, list);
    }
    send(data) { this.sent.push(data); }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      for (const fn of this._listeners.get('close') || []) fn();
    }
    deliver(data) { this.onmessage?.({ data }); }
  }
  window.WebSocket = globalThis.WebSocket = FakeWS;
  t.after(() => { window.WebSocket = globalThis.WebSocket = OrigWS; });
  return sockets;
}

async function completeHandshake(sock, { control = true, platform = 'windows', name = '测试主机', hello, monitors, displayIds = false, clipIds } = {}) {
  const ticket = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_';
  const nonce = 'n1';
  const seal = await makePeerCrypto(ticket, nonce, 'out');
  const open = await makePeerCrypto(ticket, nonce, 'in');
  const received = [];

  await waitUntil(() => sock.sent.length >= 1);
  const openMsg = JSON.parse(sock.sent[0]);
  sock.deliver(JSON.stringify({ t: 'hello', ticket, nonce, rtc: false, ...hello }));
  await waitUntil(() => sock.sent.length >= 2);
  await open(sock.sent[1]); // consume 'start'

  const sendHostJson = async obj => {
    const raw = enc.encode(JSON.stringify(obj));
    const pkt = new Uint8Array(1 + raw.length);
    pkt[0] = 3;
    pkt.set(raw, 1);
    sock.deliver((await seal(pkt)).buffer);
  };
  const sendKeyFrame = async (id = 0) => {
    const idr = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 0, 1, 0x68, 0xce, 0x38, 0x80, 0, 0, 0, 1, 0x65, 0x88]);
    const pkt = new Uint8Array((id ? 5 : 1) + idr.length);
    pkt[0] = id ? 6 : 1;
    if (id) new DataView(pkt.buffer).setUint32(1, id);
    pkt.set(idr, id ? 5 : 1);
    sock.deliver((await seal(pkt)).buffer);
  };
  const drainClient = async () => {
    while (sock.sent.length > 2 + received.length) {
      const idx = 2 + received.length;
      const plain = dec.decode(await open(sock.sent[idx]));
      received.push(JSON.parse(plain));
    }
    return received;
  };

  await sendHostJson({ t: 'policy', name, platform, control, displayIds, clipIds });
  await sendHostJson({ t: 'display', monitors: monitors || [{ name: 'Main', width: 1280, height: 720 }], monitor: 0, width: 1280, height: 720, encoder: 'H264', audio: true, control, displayId: displayIds ? 1 : undefined });
  await sendKeyFrame(displayIds ? 1 : 0);
  return { openMsg, sendHostJson, sendKeyFrame, drainClient, ticket };
}

test('BearDesk defaults to control when authorized, preserves explicit view-only across reconnect, and opens DeskFiles', async t => {
  installWebCodecsMock(t);
  const sockets = installFakeNativeWS(t);
  t.mock.method(Api, 'serverFiles', async () => ({
    ok: true,
    path: '/',
    entries: [{ name: 'notes.txt', type: 'file', size: 128, mtime: 1700000000, mode: '0644' }],
    truncated: false,
  }));

  const { page, unmount } = mountApp(t, {
    render: () => h(BearDesk, { serverId: 'srv-win', name: '公司工作机', platform: 'windows', files: true }),
  }, { width: 1440, height: 900 });

  await waitUntil(() => sockets.length === 1);
  const hs = await completeHandshake(sockets[0], { control: true, platform: 'windows', name: '公司工作机' });
  assert.deepEqual(hs.openMsg, { t: 'open', control: true });

  // Wait for first frame and verify default control active
  await waitUntil(() => document.querySelector('.bd-control-btn')?.getAttribute('aria-pressed') === 'true');
  // Never store ticket in localStorage/sessionStorage
  assert.equal(JSON.stringify(window.localStorage).includes(hs.ticket), false);
  assert.equal(JSON.stringify(window.sessionStorage).includes(hs.ticket), false);

  // Open DeskFiles via top toolbar button
  await page.locator('button[aria-label="文件"]').click();
  await waitUntil(() => document.querySelector('.bdf-drawer') !== null);
  await waitUntil(() => document.querySelector('.fb-name')?.textContent === 'notes.txt');
  await page.locator('.bdf-close').click();
  await waitUntil(() => document.querySelector('.bdf-drawer') === null);

  // Explicitly switch to view-only -> reconnect must NOT silently re-enable control
  await page.locator('.bd-segment button').first().click();
  await waitUntil(() => document.querySelector('.bd-control-btn')?.getAttribute('aria-pressed') === 'false');
  assert.equal(document.querySelector('button[aria-label="文件"]')?.disabled, true);

  // Disconnect & manually reconnect
  await page.locator('button[aria-label="断开连接"]').click();
  await waitUntil(() => document.querySelector('.bd-actions .bd-primary') !== null);
  await page.locator('.bd-actions .bd-primary').click();
  await waitUntil(() => sockets.length === 2);
  const hs2 = await completeHandshake(sockets[1], { control: true, platform: 'windows', name: '公司工作机' });
  assert.deepEqual(hs2.openMsg, { t: 'open', control: false });
  await waitUntil(() => document.querySelector('.bd-control-btn')?.getAttribute('aria-pressed') === 'false');

  await unmount();
  assert.equal(sockets[1].closed, true);
});

test('policy.control=false forces view-only and disables control, keyboard, clipboard, and files', async t => {
  installWebCodecsMock(t);
  const sockets = installFakeNativeWS(t);

  const { unmount } = mountApp(t, {
    render: () => h(BearDesk, { serverId: 'srv-ro', name: '只读桌面', platform: 'linux', files: true }),
  }, { width: 1440, height: 900 });

  await waitUntil(() => sockets.length === 1);
  await completeHandshake(sockets[0], { control: false, platform: 'linux', name: '只读桌面' });
  await waitUntil(() => !document.querySelector('.bd-surface')?.hidden);

  assert.equal(document.querySelector('.bd-control-btn')?.disabled, true);
  assert.equal(document.querySelector('.bd-control-btn')?.getAttribute('aria-pressed'), 'false');
  assert.equal(document.querySelector('button[aria-label="快捷键"]')?.disabled, true);
  assert.equal(document.querySelector('button[aria-label="剪贴板"]')?.disabled, true);
  assert.equal(document.querySelector('button[aria-label="文件"]')?.disabled, true);
  await unmount();
});

test('server {t:error, code:not_ready} stops immediately, offers explicit legacy switch on Win/Mac, emits back/legacy', async t => {
  installWebCodecsMock(t);
  const sockets = installFakeNativeWS(t);
  const events = [];

  const { page, unmount } = mountApp(t, {
    render: () => h(BearDesk, {
      serverId: 'srv-mac',
      name: 'Mac mini',
      platform: 'darwin',
      files: false,
      onLegacy: () => events.push('legacy'),
      onBack: () => events.push('back'),
    }),
  });

  await waitUntil(() => sockets.length === 1);
  await waitUntil(() => sockets[0].sent.length >= 1);
  sockets[0].deliver(JSON.stringify({ t: 'error', message: '目标机器尚未开启桌面共享', code: 'not_ready' }));

  await waitUntil(() => document.querySelector('.bd-caption')?.textContent?.includes('目标机器尚未开启桌面共享'));
  assert.equal(events.length, 0, 'must never silently emit legacy');

  await page.locator('.bd-secondary').click();
  await page.locator('.bd-ghost').click();
  assert.deepEqual(events, ['legacy', 'back']);
  await unmount();
});

test('session boundary end immediately tears down active native desktop socket', async t => {
  installWebCodecsMock(t);
  const sockets = installFakeNativeWS(t);
  const prevMode = pageSession.mode;
  const prevBlocked = pageSession.blocked;
  const prevToken = pageSession.contextToken;
  pageSession.mode = 'gateway';
  pageSession.blocked = false;
  pageSession.contextToken = 'ctx-1';
  t.after(() => {
    pageSession.mode = prevMode;
    pageSession.blocked = prevBlocked;
    pageSession.contextToken = prevToken;
  });

  const { unmount } = mountApp(t, {
    render: () => h(BearDesk, { serverId: 'srv-gw', name: '网关桌面', platform: 'linux', files: false }),
  });

  await waitUntil(() => sockets.length === 1);
  endPageSession({ reason: 'changed' });
  await nextTick();
  assert.equal(sockets[0].closed, true);
  await unmount();
});

test('DeskFiles restores each server’s last successful folder and retries the denied target after Mac guidance', async t => {
  const server = ref('folder-a'), open = ref(true), panel = ref(null), calls = [], guides = [];
  let allowed = false, deleted = false;
  const downloads = '/Users/guest/Downloads';
  t.mock.method(Api, 'serverFiles', async (id, path) => {
    calls.push([id, path]);
    if (path === downloads && (!allowed || deleted)) {
      throw {response:{status:deleted ? 404 : 403, data:{error:deleted ? 'not_found' : 'permission_denied'}}};
    }
    const name = path === '/Users' ? 'guest' : path === downloads ? 'done.txt' : 'Downloads';
    return {ok:true, path, entries:[{name, type:'dir', dir:true, mode:'0755', mtime:1}]};
  });
  const {page, unmount} = mountApp(t, {
    render: () => h(DeskFiles, {ref:panel, modelValue:open.value, serverId:server.value, platform:'darwin', 'onUpdate:modelValue':v=>{open.value=v;}}),
  });
  const check = async path => {
    await waitUntil(() => document.querySelector('.fb-path')?.value === path && document.querySelector('.fb-name'));
    assert.deepEqual(calls.at(-1), [server.value,path]);
  };
  const reopen = async () => { open.value=false; await nextTick(); open.value=true; await nextTick(); };
  await check('/Users'); await page.locator('.fb-row').click(); await check('/Users/guest');
  await reopen(); await check('/Users/guest');
  await page.locator('.fb-row').click(); await page.getByText('完全磁盘访问权限', {exact:false}).waitFor();
  await reopen(); await check('/Users/guest');
  t.mock.method(Api, 'serverFileAccessGuide', async id => { guides.push(id); return {ok:true,opened:true}; });
  await page.locator('.fb-row').click(); await page.getByText('完全磁盘访问权限', {exact:false}).waitFor();
  assert.deepEqual(guides, []);
  await page.locator('.fb-open-guide').click(); await waitUntil(() => panel.value?.guidedPath === downloads);
  assert.deepEqual(guides,['folder-a']);
  allowed = true; panel.value.retryAccess(); await check(downloads);
  server.value='folder-b'; await check('/Users'); server.value='folder-a'; await check(downloads);
  deleted=true; await reopen(); await check('/Users');
  assert.deepEqual(calls.slice(-2), [['folder-a', downloads], ['folder-a','/Users']]);
  await unmount();
});

test('DeskFiles standalone v-model contract works independently for legacy pages', async t => {
  t.mock.method(Api, 'serverFiles', async () => ({
    ok: true,
    path: '/home',
    entries: [{ name: 'demo.pdf', type: 'file', size: 2048, mtime: 1700000000, mode: '0644' }],
    truncated: false,
  }));
  let open = true;
  const { page, unmount } = mountApp(t, {
    render: () => h(DeskFiles, {
      modelValue: open,
      serverId: 'srv-legacy',
      platform: 'windows',
      'onUpdate:modelValue': v => { open = v; },
    }),
  });
  await waitUntil(() => document.querySelector('.fb-name')?.textContent === 'demo.pdf');
  await page.locator('.bdf-close').click();
  assert.equal(open, false);
  await unmount();
});

test('Windows SAS button and multi-session banner (attach without disconnecting RDP, console with confirm)', async t => {
  installWebCodecsMock(t);
  const sockets = installFakeNativeWS(t);

  const { page, unmount } = mountApp(t, {
    render: () => h(BearDesk, { serverId: 'srv-dev-win', name: '公司-开发Windows', platform: 'windows', files: false }),
  }, { width: 1440, height: 900 });

  await waitUntil(() => sockets.length === 1);
  const hs = await completeHandshake(sockets[0], { control: true, platform: 'windows', name: '公司-开发Windows' });
  await waitUntil(() => document.querySelector('.bd-control-btn')?.getAttribute('aria-pressed') === 'true');

  // Deliver Windows sessions state with an active RDP session 'zy' on Session 1
  await hs.sendHostJson({
    t: 'sessions',
    consoleId: 3,
    currentId: 3,
    desktop: 'Winlogon',
    items: [
      { id: 1, user: 'zy', station: 'RDP-Tcp#12', state: 'active', console: false, locked: false, active: true, detached: false },
      { id: 3, user: '', station: 'Console', state: 'connected', console: true, locked: false, active: false, detached: false },
    ],
  });

  await waitUntil(() => document.querySelector('.bd-session-bar') !== null);
  assert.ok(document.querySelector('.bd-session-info')?.textContent?.includes('zy'));

  // Clicking Ctrl + Alt + Del sends { t: 'sas' }
  const barButtons = [...document.querySelectorAll('.bd-session-btn')];
  const sasBtn = barButtons.find(b => b.textContent?.includes('Ctrl + Alt + Del'));
  assert.ok(sasBtn, 'Winlogon banner should expose Ctrl + Alt + Del button');
  sasBtn.click();
  await waitUntil(async () => (await hs.drainClient()).some(m => m.t === 'sas'));

  // Clicking "同屏查看 zy（不断开 RDP）" sends sessionAction attach without modal
  const attachBtn = barButtons.find(b => b.textContent?.includes('同屏查看 zy'));
  assert.ok(attachBtn, 'banner should offer shadow attach');
  attachBtn.click();
  await waitUntil(async () => (await hs.drainClient()).some(m => m.t === 'sessionAction' && m.action === 'attach' && m.sessionId === 1));

  // Clicking "接回本机屏幕（会断开 RDP）" opens confirmation modal and does NOT send console until confirmed
  const consoleBtn = barButtons.find(b => b.textContent?.includes('接回本机屏幕'));
  assert.ok(consoleBtn, 'banner should offer console takeover with confirmation');
  consoleBtn.click();
  await waitUntil(() => document.querySelector('.bd-confirm-backdrop') !== null);
  let sent = await hs.drainClient();
  assert.equal(sent.some(m => m.t === 'sessionAction' && m.action === 'console'), false, 'must not send console before confirmation');

  // Cancel closes modal without sending console
  document.querySelector('.bd-confirm-actions button:first-child').click();
  await waitUntil(() => document.querySelector('.bd-confirm-backdrop') === null);
  sent = await hs.drainClient();
  assert.equal(sent.some(m => m.t === 'sessionAction' && m.action === 'console'), false);

  // Confirming sends console takeover
  consoleBtn.click();
  await waitUntil(() => document.querySelector('.bd-confirm-ok') !== null);
  document.querySelector('.bd-confirm-ok').click();
  await waitUntil(async () => (await hs.drainClient()).some(m => m.t === 'sessionAction' && m.action === 'console' && m.sessionId === 1));

  // When shadowing RDP session (currentId !== consoleId), banner shows "切回本机屏幕"
  await hs.sendHostJson({
    t: 'sessions',
    consoleId: 3,
    currentId: 1,
    desktop: 'Default',
    items: [
      { id: 1, user: 'zy', station: 'RDP-Tcp#12', state: 'active', console: false, locked: false, active: true, detached: false },
    ],
  });
  await waitUntil(() => document.querySelector('.bd-session-info')?.textContent?.includes('正在同屏查看 RDP 会话 zy'));
  const backBtn = [...document.querySelectorAll('.bd-session-btn')].find(b => b.textContent?.includes('切回本机屏幕'));
  assert.ok(backBtn);
  backBtn.click();
  await waitUntil(async () => (await hs.drainClient()).some(m => m.t === 'sessionAction' && m.action === 'default' && m.sessionId === 0));

  await unmount();
});

for (const configured of [false, true]) {
  test(`the controller relay suggests enabling traversal only when there is no TURN entry (configured=${configured})`, async t => {
    installWebCodecsMock(t);
    const sockets = installFakeNativeWS(t);
    const original = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
    globalThis.RTCPeerConnection = class {
      createDataChannel() { return {}; }
      async createOffer() { throw new Error('ice'); }
      close() {}
    };
    t.after(() => original ? Object.defineProperty(globalThis, 'RTCPeerConnection', original) : delete globalThis.RTCPeerConnection);
    const { page, unmount } = mountApp(t, {
      render: () => h(BearDesk, { serverId: 'srv-win', name: '公司工作机', platform: 'windows' }),
    }, { width: 1440, height: 900 });
    await waitUntil(() => sockets.length === 1);
    await completeHandshake(sockets[0], { hello: { rtc: true, turn: configured ? [{ urls: 'turn:one:51999' }] : [] } });
    await waitUntil(() => document.querySelector('.bd-metrics')?.textContent.includes('经主控中继'));
    await page.locator('.bd-peer').click();
    await waitUntil(() => document.querySelector('.bd-dl'));
    assert.equal(document.querySelector('.bd-root').textContent.includes('打开「穿透服务」'), !configured);
    await unmount();
  });
}

const twinDisplays = ['Main', 'Side'].map(name => ({ name, width: 1280, height: 720 }));
const displayStatus = (monitor, displayId) => ({
  t: 'display', monitor, displayId, monitors: twinDisplays, control: true, width: 1280, height: 720, audio: true,
});

function saveSecondDisplay(t) {
  const key = 'openbear.obd.display.native.twins';
  localStorage.setItem(key, JSON.stringify({ monitor: 1 }));
  const bridge = window.obdDesktop;
  window.obdDesktop = { reportSize() {} };
  t.after(() => { localStorage.removeItem(key); window.obdDesktop = bridge; });
}

test('restored monitor ignores the discovery frame and late media until the selected picture is presented', async t => {
  const decoders = installWebCodecsMock(t);
  const sockets = installFakeNativeWS(t);
  saveSecondDisplay(t);
  const { unmount } = mountApp(t, { render: () => h(BearDesk, { serverId: 'twins' }) });
  await waitUntil(() => sockets.length === 1);
  const { sendHostJson, sendKeyFrame, drainClient } = await completeHandshake(sockets[0], { monitors: twinDisplays });
  await waitUntil(async () => (await drainClient()).some(m => m.t === 'config' && m.monitor === 1));
  await sendHostJson(displayStatus(0)); // A delayed update about the original display.
  await sendKeyFrame();
  await sendHostJson(displayStatus(1));
  await sendHostJson({ t: 'displayWarning', message: 'ready' });
  await waitUntil(() => document.querySelector('.bd-session-info')?.textContent === 'ready');
  const disabled = () => document.querySelector('.bd-control-btn').disabled;
  assert.equal(disabled(), true);
  assert.equal(document.querySelector('.bd-surface').hidden, true);
  assert.equal(decoders.length, 0);
  await sendKeyFrame();
  await waitUntil(() => !disabled());
  await sendHostJson({ t: 'displayProgress', message: 'recovering' });
  await sendKeyFrame();
  await sendHostJson({ t: 'displayWarning', message: 'busy' });
  await waitUntil(() => document.querySelector('.bd-session-info')?.textContent === 'busy');
  assert.equal(document.querySelector('.bd-waiting')?.textContent, 'recovering');
  assert.equal(disabled(), true);
  // Resynchronize old transports too, even without a user changing settings.
  await sendHostJson({ ...displayStatus(0), monitors: twinDisplays.slice(0, 1) });
  await sendKeyFrame();
  await waitUntil(() => !disabled());
  await waitUntil(async () => (await drainClient()).filter(m => m.t === 'config').at(-1)?.monitor === 0,
    { timeout: 1000, message: 'still configured for the unplugged secondary' });
  await unmount();
});

test('display ids reject an old same-size keyframe and a pending decoder callback after recovery', async t => {
  const decoders = installWebCodecsMock(t);
  const sockets = installFakeNativeWS(t);
  const { unmount } = mountApp(t, { render: () => h(BearDesk, { serverId: 'ids' }) });
  await waitUntil(() => sockets.length === 1);
  const { sendHostJson, sendKeyFrame, drainClient } = await completeHandshake(sockets[0], { monitors: twinDisplays, displayIds: true });
  await waitUntil(async () => (await drainClient()).some(m => m.t === 'config'));
  assert.equal((await drainClient()).find(m => m.t === 'config').displayIds, true);
  await waitUntil(() => !document.querySelector('.bd-waiting'));
  const old = decoders[0];
  await sendHostJson({ t: 'displayProgress', message: 'changing' });
  await sendHostJson(displayStatus(0, 2));
  await sendKeyFrame(1);
  await sendHostJson({ t: 'displayWarning', message: 'next' });
  await waitUntil(() => document.querySelector('.bd-session-info')?.textContent === 'next');
  old._output({ displayWidth: 1280, displayHeight: 720, close() {} });
  await nextTick();
  assert.equal(document.querySelector('.bd-control-btn').disabled, true);
  assert.equal(decoders.length, 1);
  await sendKeyFrame(2);
  await waitUntil(() => !document.querySelector('.bd-control-btn').disabled);
  // Progress can also arrive after decode has started but before any frame was painted.
  await sendHostJson({ t: 'displayProgress' });
  await sendHostJson(displayStatus(0, 3));
  let pending;
  t.mock.method(window.VideoDecoder.prototype, 'decode', function () { pending = this; });
  await sendKeyFrame(3);
  await waitUntil(() => pending);
  await sendHostJson({ t: 'displayProgress', message: 'paused' });
  await waitUntil(() => document.querySelector('.bd-waiting')?.textContent === 'paused');
  pending._output({ displayWidth: 1280, displayHeight: 720, close() {} });
  await nextTick();
  assert.equal(document.querySelector('.bd-control-btn').disabled, true);
  await unmount();
});

test('reconnect probes display zero before restoring a secondary and falls back when unplugged', async t => {
  installWebCodecsMock(t);
  const sockets = installFakeNativeWS(t);
  saveSecondDisplay(t);
  const { page, unmount } = mountApp(t, { render: () => h(BearDesk, { serverId: 'twins' }) });
  for (let i = 0; i < 3; i++) {
    await waitUntil(() => sockets.length > i);
    const hs = await completeHandshake(sockets[i], { monitors: i === 2 ? undefined : twinDisplays });
    const configs = async () => (await hs.drainClient()).filter(m => m.t === 'config');
    await waitUntil(async () => (await configs()).length > 0);
    assert.equal((await configs())[0].monitor, 0);
    if (i === 2) {
      await waitUntil(() => !document.querySelector('.bd-waiting'));
      assert.ok((await configs()).every(m => m.monitor === 0));
      break;
    }
    await waitUntil(async () => (await configs()).some(m => m.monitor === 1));
    await hs.sendHostJson(displayStatus(1));
    await hs.sendKeyFrame();
    await waitUntil(() => !document.querySelector('.bd-waiting'));
    await page.locator('button[aria-label="断开连接"]').click();
    await page.locator('.bd-actions .bd-primary').click();
  }
  await unmount();
});

test('Windows recovery replaces a stale picture, keeps the driver error and waits for explicit retry', async t => {
  installWebCodecsMock(t);
  const sockets = installFakeNativeWS(t);
  const { page, unmount } = mountApp(t, {render: () => h(BearDesk, {serverId: 'headless', platform: 'windows'})});
  await waitUntil(() => sockets.length === 1);
  const {sendHostJson} = await completeHandshake(sockets[0]);
  await waitUntil(() => !document.querySelector('.bd-waiting'));
  await sendHostJson({t: 'displayProgress', message: '正在启用临时显示器…'});
  await waitUntil(() => document.querySelector('.bd-waiting')?.textContent === '正在启用临时显示器…');
  await sendHostJson({t: 'error', message: '无法离线验证显示驱动签名'});
  await sendHostJson({t: 'stop'});
  await waitUntil(() => document.querySelector('.bd-caption')?.textContent.includes('无法离线验证显示驱动签名'));
  assert.equal(sockets.length, 1);
  await page.locator('.bd-actions .bd-primary').click();
  await waitUntil(() => sockets.length === 2);
  await unmount();
});

for (const [platform, clipIds, deadline] of [
  ['linux', true, 12000], ['linux', undefined, 12000], ['windows', true, 5000], ['darwin', undefined, 5000],
]) test(`clipboard deadline and reply matching: ${platform} (${clipIds ? 'tagged' : 'legacy'})`, async t => {
  installWebCodecsMock(t);
  const sockets = installFakeNativeWS(t);
  const {page} = mountApp(t, {render: () => h(BearDesk, {serverId:'desk', name:'Desk', platform})}, {width:1440,height:900});
  await waitUntil(() => sockets.length === 1);
  const hs = await completeHandshake(sockets[0], {platform, clipIds});
  await waitUntil(() => document.querySelector('.bd-control-btn')?.getAttribute('aria-pressed') === 'true');
  await page.locator('button[aria-label="剪贴板"]').click();
  const read = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '读取远端');
  const field = document.querySelector('.bd-clip-status').closest('section').querySelector('textarea');
  const req = async n => {
    read.click();
    let ids;
    await waitUntil(async () => { ids = (await hs.drainClient()).filter(m => m.t === 'clipGet'); return ids.length === n; });
    return ids.at(-1).clipId;
  };
  const id = await req(1);
  await hs.sendHostJson({t:'clip',clipId:clipIds ? id : undefined,text:'first'});
  await waitUntil(() => field.value === 'first');
  const realTimer = globalThis.setTimeout;
  let timeout;
  const timer = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 12000 || ms === 5000) { timeout = {fn, ms}; return 42; }
    return realTimer(fn, ms, ...args);
  });
  const late = await req(2);
  timer.mock.restore();
  assert.equal(timeout?.ms, deadline);
  timeout.fn();
  await nextTick();
  const next = await req(3);
  await hs.sendHostJson({t:'clip',clipId:late,message:'stale error'});
  await hs.sendHostJson({t:'clip',clipId:late,text:'stale'});
  await hs.sendHostJson({t:'clip',clipId:next,text:'fresh'});
  await waitUntil(() => !read.disabled);
  assert.equal(field.value, 'fresh');
  assert.notEqual(next, id);
});
